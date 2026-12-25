import { expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkerPgliteEngine } from '../src/product/database/worker-engine';
import { PostgresEngine } from '../src/core/postgres-engine';
import type { PGLiteEngine } from '../src/core/pglite-engine';
import { resetPgliteState } from './helpers/reset-pglite';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard';
import { LATEST_VERSION } from '../src/core/migrate';
import { PRODUCT_TASK_QUEUE, ProductTaskRuntime } from '../src/product/tasks/runtime';
import { SEARCH_OPTIMIZE_JOB_KEY } from '../src/product/tasks/search-optimize';
import { enqueueSearchOptimize, loadSearchOptimize, pauseSearchOptimize } from '../src/product/tasks/search-optimize-store';
import { taskArtifactPath, readTaskCheckpoint } from '../src/product/tasks/checkpoint';
import { configPath } from '../src/core/config';
import { reloadLiveGateway } from '../src/core/ai/reload-live-gateway';
import { resetGateway } from '../src/core/ai/gateway';
import type { BrainEngine } from '../src/core/engine';
import { connectLibraryFolder, createLibraryFolderScheduler, trashLibraryMaterials } from '../src/commands/admin-library-folders';

async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean, label: string,timeout=25000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (ready(value)) return value;
    await Bun.sleep(40);
  }
  throw new Error(label);
}

async function fixture(run: (ctx: {
  engine: BrainEngine; runtime: ProductTaskRuntime; directory: string; calls: string[][];
  state: { cpu: number; now: number; delay?: Promise<void>; onRequest?: () => void; fail?: boolean };
  restart: () => Promise<void>;
}) => Promise<void>) {
  const database = process.env.PMBRAIN_TASK_TEST_DATABASE_URL;
  if (database) assertSafeE2eDatabaseUrl(database);
  const dimensions = database ? 1536 : 1024;
  const keys = ['PMBRAIN_HOME', 'GBRAIN_HOME', 'DATABASE_URL', 'PMBRAIN_DATABASE_URL', 'GBRAIN_DATABASE_URL', 'PMBRAIN_TASK_TEST_DATABASE_URL', 'PMBRAIN_EMBEDDING_MODEL', 'GBRAIN_EMBEDDING_MODEL', 'PMBRAIN_EMBEDDING_DIMENSIONS', 'GBRAIN_EMBEDDING_DIMENSIONS'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const root = mkdtempSync(join(tmpdir(), 'pmbrain-background-vectors-'));
  for (const key of keys) delete process.env[key];
  process.env.PMBRAIN_HOME = root;
  process.env.GBRAIN_HOME = root;
  mkdirSync(join(root, '.pmbrain'));
  const directory = join(root, 'materials');
  mkdirSync(directory);
  const calls: string[][] = [];
  const state: { cpu: number; now: number; delay?: Promise<void>; onRequest?: () => void; fail?: boolean } = { cpu: 0.1, now: Date.now() };
  const server = Bun.serve({ port: 0, async fetch(request) {
    const body = await request.json() as { input: string[] | string };
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    calls.push(inputs);
    state.onRequest?.();
    await state.delay;
    if (state.fail) return Response.json({ error: { message: 'temporary unavailable' } }, { status: 503 });
    return Response.json({ data: inputs.map((_, index) => ({ index, embedding: Array.from({ length: dimensions }, (_, i) => i === 0 ? 1 : 0) })), model: 'background-test', usage: { prompt_tokens: inputs.length, total_tokens: inputs.length } });
  } });
  writeFileSync(configPath(), JSON.stringify({
    engine: database ? 'postgres' : 'pglite', ...(database ? { database_url: database } : { database_path: join(root, 'database') }), embedding_model: 'custom-openai:background-test', embedding_dimensions: dimensions,
    custom_openai_api_key: 'isolated-background-only', provider_base_urls: { 'custom-openai': server.url.origin + '/v1' },
    model_usage: { embedding_enabled: true, generative_enabled: false }, desktop: { knowledge_directory: root },
  }));
  const engine = (database ? new PostgresEngine() : new WorkerPgliteEngine()) as unknown as BrainEngine;
  const options = { background: { now: () => state.now, sample: () => ({ cpuBusyRatio: state.cpu, bytes: 1024 ** 3, availableBytes: 12 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, systemIdleSeconds: 120 }) } };
  let runtime: ProductTaskRuntime | undefined;
  try {
    await engine.connect(database ? { database_url: database } : { database_path: join(root, 'database') });
    await engine.initSchema();
    if (database) {
      await resetPgliteState(engine as PGLiteEngine);
      await engine.setConfig('version', String(LATEST_VERSION));
      await engine.setConfig('pmbrain.schema.version', String(LATEST_VERSION));
    }
    await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [directory, 'default']);
    await engine.setConfig('dream.entity_capture.enabled', 'false');
    await reloadLiveGateway(engine);
    runtime = new ProductTaskRuntime(engine, options);
    await runtime.start();
    const ctx = { engine, runtime, directory, calls, state, restart: async () => {
      await runtime!.close();
      runtime = new ProductTaskRuntime(engine, options);
      ctx.runtime = runtime;
      await runtime.start();
    } };
    await run(ctx);
  } finally {
    server.stop(true);
    await runtime?.close();
    await engine.disconnect();
    resetGateway();
    for (const key of keys) if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    rmSync(root, { recursive: true, force: true });
  }
}

test('忙时导入先成功，空闲才向量化；慢模型请求不占用数据库或阻塞下一次导入', async () => {
  await fixture(async ({ engine, runtime, directory, calls, state }) => {
    state.cpu = 0.95;
    const path = join(directory, 'first.md');
    writeFileSync(path, '# 第一份\n\n原始资料内容需要保留。');
    const first = await runtime.submitImport({ path });
    const imported = await until(() => runtime.getRun(first.id), row => row?.status === 'completed', '导入未先成功');
    expect(imported!.result).toMatchObject({ vectorsPending: true });
    expect(imported!.result).not.toHaveProperty('searchOptimizeAccepted');
    const queued = await until(() => runtime.listRuns(), rows => rows.some(row => row.searchOptimize && row.product?.background?.mode === 'waiting'), '没有等待空闲状态');
    const vectorTask = queued.find(row => row.searchOptimize)!;
    expect(vectorTask.status).toBe('queued');
    expect(calls).toHaveLength(0);
    expect((await engine.getChunks('first')).every(chunk => !chunk.embedded_at)).toBe(true);
    let release!: () => void;
    state.delay = new Promise<void>(resolve => { release = resolve; });
    try {
      state.cpu = 0.1; state.now += 20000;
      await until(async () => calls.length, count => count > 0, '空闲后没有启动向量模型');
      await runtime.adjustResourcePressure(true);
      const nextPath = join(directory, 'second.md');
      writeFileSync(nextPath, '# 第二份\n\n慢向量模型运行期间继续导入。');
      const next = await runtime.submitImport({ path: nextPath });
      const completed = await until(() => runtime.getRun(next.id), row => row?.status === 'completed', '向量模型堵住导入');
      expect(completed!.status).toBe('completed');
      expect((await runtime.listRuns()).filter(row => row.searchOptimize && ['queued', 'running'].includes(row.status)).map(row => row.id)).toEqual([vectorTask.id]);
      expect((await engine.getPage('second'))?.compiled_truth).toContain('慢向量模型');
      await until(() => loadSearchOptimize(engine), view => view.done + view.pending === 2, '第二份资料未交接给仍在执行的后台任务');
    } finally { state.delay = undefined; release(); await runtime.adjustResourcePressure(false); }
    await until(() => runtime.listRuns(), rows => rows.some(row => row.searchOptimize && row.status === 'completed'), '没有自动完成向量化');
    for (const slug of ['first', 'second']) {
      const chunks = await engine.getChunks(slug);
      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks.every(chunk => !!chunk.embedded_at && chunk.model === 'custom-openai:background-test')).toBe(true);
    }
    expect((await engine.getPage('first'))?.compiled_truth).toContain('原始资料内容');
  });
}, 90000);

test('同步重启后接管已退出进程的锁，其他活跃持有者保留并等待',async()=>{
  await fixture(async({engine,runtime,directory,state})=>{
    state.cpu=0.95;
    const root=join(directory,'..','锁恢复');
    mkdirSync(root);
    const source=await connectLibraryFolder(engine,root);
    const key='gbrain-sync:'+source;
    const {hostname}=await import('node:os');
    const child=Bun.spawn([process.execPath,'-e','process.exit(0)']);
    await child.exited;
    const insert=(pid:number)=>engine.executeRaw(`INSERT INTO gbrain_cycle_locks(id,holder_pid,holder_host,acquired_at,ttl_expires_at,last_refreshed_at)
      VALUES ($1,$2,$3,now()-interval '23 minutes',now()+interval '20 minutes',now()-interval '10 minutes')`,[key,pid,hostname()]);
    await insert(child.pid);
    writeFileSync(join(root,'first.md'),'# 旧进程退出后继续同步');
    const first=await runtime.submitSync(source);
    const finished=await until(()=>runtime.getRun(first.id),r=>r?.status==='completed'||r?.status==='failed','旧锁仍在阻塞同步',45000);
    expect(finished?.status).toBe('completed');
    expect(await engine.getPage('first',{sourceId:source})).toBeTruthy();
    await insert(process.pid);
    writeFileSync(join(root,'later.md'),'# 等待原任务释放');
    const next=await runtime.submitSync(source);
    const held=await until(()=>engine.executeRaw<{status:string}>("SELECT status FROM minion_jobs WHERE id=$1",[Number(next.id.replace('task-',''))]),r=>['delayed','failed','dead','completed'].includes(r[0]?.status),'未进入等待',45000);
    expect(held[0].status).toBe('delayed');
    expect((await runtime.getRun(next.id))?.product?.stage).toContain('自动继续');
    expect(await engine.getPage('later',{sourceId:source})).toBeNull();
    expect(await engine.executeRaw('DELETE FROM gbrain_cycle_locks WHERE id=$1 AND holder_pid=$2 RETURNING id',[key,process.pid])).toHaveLength(1);
    await until(()=>runtime.getRun(next.id),r=>r?.status==='completed','释放后未自动完成',45000);
    expect(await engine.getPage('later',{sourceId:source})).toBeTruthy();
  });
},150000);

test('大表保存断点后先处理其他目录，恢复后不重复入库',async()=>{
  await fixture(async({engine,runtime,directory,state,calls})=>{
    state.cpu=0.95;
    const root=join(directory,'..','批量表格'),other=join(directory,'..','其他资料');
    mkdirSync(root);mkdirSync(other);
    const source=await connectLibraryFolder(engine,root),second=await connectLibraryFolder(engine,other);
    const {default:JSZip}=await import('jszip');
    const zip=new JSZip();
    zip.file('xl/workbook.xml','<workbook><sheets><sheet name="数据" id="s"/></sheets></workbook>');
    zip.file('xl/worksheets/sheet1.xml','<worksheet><sheetData>'+Array.from({length:16000},(_,i)=>
      `<row r="${i+1}"><c r="A${i+1}" t="inlineStr"><is><t>测试行${i}-${'x'.repeat(160)}</t></is></c></row>`).join('')+'</sheetData></worksheet>');
    zip.file('xl/printerSettings/printerSettings1.bin',Buffer.alloc(64*1024**2));
    writeFileSync(join(root,'sheet.xlsx'),await zip.generateAsync({type:'nodebuffer',compression:'DEFLATE',compressionOptions:{level:1}}));
    writeFileSync(join(root,'note.md'),'# 普通资料');
    writeFileSync(join(other,'other.md'),'# 第二个目录');
    const first=await runtime.submitSync(source);
    const read=async(id:string)=>{
      const run=await runtime.getRun(id);
      if(run?.status==='failed')throw new Error(JSON.stringify(run.result)+' '+JSON.stringify((await import('../src/core/sync-failure-ledger.ts')).loadSyncFailures()));
      return run;
    };
    const saved=await until(async()=>{
      const active=await read(first.id);
      if(active?.status==='completed')throw new Error('未观察到分批写入 '+JSON.stringify(active.result));
      return engine.executeRaw<{id:number}>(`SELECT c.id FROM pages p JOIN content_chunks c ON c.page_id=p.id WHERE p.source_id=$1 AND p.frontmatter ? 'sheet_stage' LIMIT 1`,[source]);
    },rows=>rows.length===1,'未发现大表断点',90000);
    const next=await runtime.submitSync(second);
    await until(async()=>{await read(first.id);return read(next.id);},r=>r?.status==='completed','其他资料没有及时同步',90000);
    expect((await read(first.id))?.status).not.toBe('completed');
    expect(await engine.getPage('note',{sourceId:source})).toBeTruthy();
    expect(await engine.getPage('other',{sourceId:second})).toBeTruthy();
    await until(()=>read(first.id),r=>r?.status==='completed','大表未自动恢复',90000);
    const done=await runtime.getRun(first.id);
    expect(done?.status).toBe('completed');
    const rows=await engine.executeRaw<{rows:number;kept:boolean}>(`SELECT (p.frontmatter->'document_sheets'->0->>'count')::int AS rows,
      EXISTS(SELECT 1 FROM content_chunks c WHERE c.page_id=p.id AND c.id=$2) AS kept FROM pages p
      WHERE p.source_id=$1 AND p.source_path='sheet.xlsx' AND p.deleted_at IS NULL`,[source,saved[0].id]);
    expect(rows).toEqual([{rows:16000,kept:true}]);
    expect(calls).toHaveLength(0);
  });
},240000);

test('已连接目录自动同步在部分失败时交接已入库资料，原路径更新后补齐新向量', async () => {
  await fixture(async ({ engine, runtime, directory, calls, state }) => {
    const library = join(directory, '..', '已连接资料');
    mkdirSync(library);
    const sourceId = await connectLibraryFolder(engine, library);
    writeFileSync(join(library, 'report.csv'), 'project,result\nPMBrain,目录同步首次内容');
    writeFileSync(join(library, 'broken.pdf'), 'not a PDF');
    state.cpu = 0.95;
    const scan = createLibraryFolderScheduler(engine, runtime);
    await scan();
    const first = await until(() => runtime.listRuns(), runs => runs.some(run => run.kind === 'sync_all' && run.status === 'failed'), '坏文件应该单独记为同步失败');
    expect(first.find(run => run.kind === 'sync_all')?.result).toMatchObject({ results: [{ added: 1, failedFiles: 1 }] });
    const [page] = await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id=$1 AND source_path=$2', [sourceId, 'report.csv']);
    expect(page?.slug).toBeTruthy();
    await until(() => runtime.listRuns(), runs => runs.some(run => run.searchOptimize && run.status === 'queued'), '已入库资料未交给后台向量化');
    expect(calls).toHaveLength(0);
    state.cpu = 0.1;
    state.now += 20_000;
    const vectors = () => engine.getChunks(page!.slug, { sourceId });
    await until(vectors, chunks => chunks.length > 0 && chunks.every(chunk => !!chunk.embedded_at), '空闲后首次内容仍没有向量');
    expect(calls.flat().join('\n')).toContain('目录同步首次内容');

    writeFileSync(join(library, 'report.csv'), 'project,result\nPMBrain,同路径的新内容');
    await scan();
    await until(vectors, chunks => chunks.length > 0 && chunks.every(chunk => !!chunk.embedded_at) && chunks.some(chunk => chunk.chunk_text.includes('同路径的新内容')), '更新后的正文没有新向量');
    expect(calls.flat().join('\n')).toContain('同路径的新内容');
  });
}, 90_000);

test('已连接目录在向量模型配置后补齐未改动的存量资料，保留其他来源和回收站边界', async () => {
  await fixture(async ({ engine, runtime, directory, calls }) => {
    const library = join(directory, '..', '旧资料');
    mkdirSync(library);
    const sourceId = await connectLibraryFolder(engine, library);
    writeFileSync(join(library, 'legacy.md'), '# 遗留资料\n\n早已入库但没有向量。');
    await engine.putPage('removed', { title: '已移出', type: 'note', compiled_truth: '不能补回回收站资料', source_path: 'removed.md' }, { sourceId });
    await engine.upsertChunks('removed', [{ chunk_index: 0, chunk_text: '不能补回回收站资料', chunk_source: 'compiled_truth' }], { sourceId });
    await trashLibraryMaterials(engine, [{ sourceId, slug: 'removed' }]);
    await engine.putPage('legacy', { title: '其他来源', type: 'note', compiled_truth: '其他来源不应补写' });
    await engine.upsertChunks('legacy', [{ chunk_index: 0, chunk_text: '其他来源不应补写', chunk_source: 'compiled_truth' }]);
    const config = JSON.parse(readFileSync(configPath(), 'utf8'));
    writeFileSync(configPath(), JSON.stringify({ ...config, embedding_model: undefined }));
    const scan = createLibraryFolderScheduler(engine, runtime);
    await scan();
    const first = await until(() => runtime.listRuns(), rows => rows.some(row => row.kind === 'sync_all' && row.status === 'completed'), '无模型时没有先完成入库');
    expect(first.find(row => row.kind === 'sync_all')?.result).toMatchObject({ results: [{ added: 1 }] });
    expect(first.some(row => row.searchOptimize)).toBe(false);
    const chunks = () => engine.getChunks('legacy', { sourceId });
    const before = (await engine.getPage('legacy', { sourceId }))!.updated_at;
    expect((await chunks()).every(chunk => !chunk.embedded_at)).toBe(true);

    writeFileSync(configPath(), JSON.stringify(config));
    await scan();
    expect((await runtime.listRuns()).filter(row => row.kind === 'sync_all')).toHaveLength(2);
    const runs = await until(() => runtime.listRuns(), rows => rows.filter(row => row.kind === 'sync_all' && row.status === 'completed').length === 2, '已有资料补交没有完成');
    expect(runs.find(row => row.kind === 'sync_all')?.result).toMatchObject({ results: [{ added: 0, modified: 0 }] });
    await until(chunks, rows => rows.length > 0 && rows.every(row => !!row.embedded_at), '旧目录没有重新交接缺失的向量');
    expect(String((await engine.getPage('legacy', { sourceId }))!.updated_at)).toBe(String(before));
    expect((await engine.getChunks('legacy', { sourceId: 'default' })).some(chunk => !!chunk.embedded_at)).toBe(false);
    expect(await engine.getPage('removed', { sourceId })).toBeNull();
    expect(calls.flat().join('\n')).not.toContain('不能补回回收站资料');
  });
}, 90_000);

test('Ollama 旧连接失败自动复用原任务，补齐已登记和随后目录入库资料', async () => {
  await fixture(async ({ engine, runtime, directory, calls, state }) => {
    state.cpu = 0.95;
    const library = join(directory, '..', '连接恢复资料');
    mkdirSync(library);
    const sourceId = await connectLibraryFolder(engine, library);
    await engine.putPage('previous', { title: '旧资料', type: 'note', compiled_truth: '连接中断前已入库。', source_path: 'previous.md' }, { sourceId });
    await engine.upsertChunks('previous', [{ chunk_index: 0, chunk_text: '连接中断前已入库。', chunk_source: 'compiled_truth' }], { sourceId });
    const error = '[embed(ollama:qwen3-embedding:0.6b)] Cannot connect to API: Unable to connect. Is the computer able to access the url?';
    const [stored] = await engine.executeRaw<{ id: number }>(`INSERT INTO minion_jobs (name,queue,status,data,idempotency_key,error_text,finished_at)
      VALUES ('pmbrain-product-task',$1,'dead',$2::jsonb,$3,$4,now()) RETURNING id`, [PRODUCT_TASK_QUEUE, { kind: 'embed_stale', task: { type: 'embed', input: { searchOptimize: true, catchUp: true } } }, SEARCH_OPTIMIZE_JOB_KEY, error]);
    const taskId = `task-${stored!.id}`;
    await enqueueSearchOptimize(engine, sourceId, ['previous']);
    await until(() => runtime.getRun(taskId), run => run?.status === 'queued' && run.product?.stage.includes('自动重试') === true, '没有把旧连接错误恢复成等待重试');
    expect(calls).toHaveLength(0);

    writeFileSync(join(library, 'new.md'), '# 新资料\n\n连接恢复后自动入库。');
    await createLibraryFolderScheduler(engine, runtime)();
    await until(() => runtime.listRuns(), rows => rows.some(row => row.kind === 'sync_all' && row.status === 'completed'), '新资料没有完成自动同步');
    expect((await runtime.listRuns()).filter(run => run.searchOptimize).map(run => run.id)).toEqual([taskId]);
    expect((await loadSearchOptimize(engine)).pending).toBe(2);
    state.cpu = 0.1;
    state.now += 20_000;
    await engine.executeRaw('UPDATE minion_jobs SET delay_until=now() WHERE id=$1', [stored!.id]);
    await until(() => runtime.getRun(taskId), run => run?.status === 'completed', '恢复连接后没有完成原任务');
    for (const slug of ['previous', 'new']) {
      const chunks = await engine.getChunks(slug, { sourceId });
      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks.every(chunk => !!chunk.embedded_at)).toBe(true);
    }
  });
}, 90_000);

test('恢复被失效页阻塞的后台向量任务，跳过该来源的缺页和移出页后继续', async () => {
  await fixture(async ctx => {
    const { engine, directory, calls } = ctx;
    const folder = join(directory, '..', '续跑资料');
    mkdirSync(folder);
    const sourceId = await connectLibraryFolder(engine, folder);
    const missing = '旧资料/缺页.pptx';
    await engine.putPage(missing, { title: '另一来源同名资料', type: 'note', compiled_truth: '不得处理同名页' });
    await engine.upsertChunks(missing, [{ chunk_index: 0, chunk_text: '不得处理同名页', chunk_source: 'compiled_truth' }]);
    for (const [slug, body] of [['removed', '已移出资料'], ['next', '接着处理的资料']] as const) {
      await engine.putPage(slug, { title: body, type: 'note', compiled_truth: body }, { sourceId });
      await engine.upsertChunks(slug, [{ chunk_index: 0, chunk_text: body, chunk_source: 'compiled_truth' }], { sourceId });
    }
    await enqueueSearchOptimize(engine, sourceId, [missing, 'removed', 'next']);
    await engine.softDeletePages(['removed'], { sourceId });
    const [old] = await engine.executeRaw<{ id: number }>(`INSERT INTO minion_jobs (name,queue,status,data,idempotency_key,error_text,finished_at)
      VALUES ('pmbrain-product-task',$1,'dead',$2::jsonb,$3,$4,now()) RETURNING id`, [PRODUCT_TASK_QUEUE, { kind: 'embed_stale', task: { type: 'embed', input: { searchOptimize: true, catchUp: true } } }, SEARCH_OPTIMIZE_JOB_KEY, 'Page not found: ' + missing]);
    const taskId = `task-${old!.id}`;

    await ctx.restart();
    const run = await until(() => ctx.runtime.getRun(taskId), row => row?.status === 'completed', '旧任务没有自动跳过失效页并处理后续资料');
    expect(run?.result).toMatchObject({ skippedMissingPages: 2 });
    expect(await loadSearchOptimize(engine)).toMatchObject({ done: 3, pending: 0 });
    expect(calls.flat()).toEqual(['接着处理的资料']);
    expect((await engine.getChunks('next', { sourceId }))[0]?.embedded_at).toBeTruthy();
    expect(await engine.getPageIdentity('removed', { sourceId, includeDeleted: true })).not.toBeNull();
    expect((await engine.getChunks(missing, { sourceId: 'default' }))[0]?.embedded_at).toBeFalsy();
  });
}, 90_000);

test('模型请求发出后资料移出，后台向量任务继续保存下一份资料', async () => {
  await fixture(async ({ engine, runtime, calls, state }) => {
    for (const [slug, body] of [['moving', '正在移出的资料'], ['next', '随后收到的资料']] as const) {
      await engine.putPage(slug, { title: body, type: 'note', compiled_truth: body });
      await engine.upsertChunks(slug, [{ chunk_index: 0, chunk_text: body, chunk_source: 'compiled_truth' }]);
    }
    let release!: () => void;
    state.delay = new Promise<void>(resolve => { release = resolve; });
    const accepted = await runtime.acceptSearchOptimize('default', ['moving', 'next']);
    try {
      await until(async () => calls.length, count => count === 1, '向量请求没有开始');
      await engine.softDeletePages(['moving'], { sourceId: 'default' });
    } finally { state.delay = undefined; release(); }
    const run = await until(() => runtime.getRun(`task-${accepted.jobId}`), row => row?.status === 'completed', '移出单份资料后没有继续');
    expect(run?.result).toMatchObject({ skippedMissingPages: 1 });
    expect((await engine.getChunks('next', { sourceId: 'default' }))[0]?.embedded_at).toBeTruthy();
    expect(await engine.getPage('moving', { sourceId: 'default' })).toBeNull();
  });
}, 90_000);

test('半闲置每次少量处理，电脑变忙后保存本批并等待，恢复后不重复已经完成的切块', async () => {
  await fixture(async ({ engine, runtime, calls, state }) => {
    state.cpu = 0.55;
    await engine.putPage('many', { title: '很多段', type: 'note', compiled_truth: '测试原文' });
    await engine.upsertChunks('many', Array.from({ length: 12 }, (_, index) => ({ chunk_index: index, chunk_text: `第 ${index} 段原始资料`, chunk_source: 'compiled_truth' as const })));
    state.onRequest = () => { state.cpu = 0.95; };
    const accepted = await runtime.acceptSearchOptimize('default', ['many']);
    await until(() => runtime.getRun(`task-${accepted.jobId}`), row => row?.status === 'queued' && row.product?.background?.mode === 'waiting', '忙时没有让路');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(4);
    expect((await engine.getChunks('many')).filter(chunk => chunk.embedded_at)).toHaveLength(4);
    state.onRequest = undefined; state.cpu = 0.1; state.now += 20000;
    await until(() => runtime.getRun(`task-${accepted.jobId}`), row => row?.status === 'completed', '空闲后未继续');
    expect(calls.flat()).toHaveLength(12);
    expect(new Set(calls.flat()).size).toBe(12);
    expect((await engine.getChunks('many')).every(chunk => !!chunk.embedded_at)).toBe(true);
  });
}, 90000);

test('手动暂停跨重启保留，新导入仍成功但不解除暂停，继续后向量持久化', async () => {
  await fixture(async ctx => {
    const { engine, directory, calls, state } = ctx;
    state.cpu = 0.95;
    writeFileSync(join(directory, 'before.md'), '# 暂停前\n\n暂停前导入的资料。');
    const first = await ctx.runtime.submitImport({ path: join(directory, 'before.md') });
    await until(() => ctx.runtime.getRun(first.id), row => row?.status === 'completed', '导入未完成');
    const vectorRun = (await until(() => ctx.runtime.listRuns(), rows => rows.some(row => row.searchOptimize), '没有后台向量任务')).find(row => row.searchOptimize)!;
    await ctx.runtime.pauseSearchOptimize(vectorRun.id);
    await ctx.restart();
    state.cpu = 0.1; state.now += 20000;
    writeFileSync(join(directory, 'after.md'), '# 暂停后\n\n暂停后导入的资料。');
    const second = await ctx.runtime.submitImport({ path: join(directory, 'after.md') });
    await until(() => ctx.runtime.getRun(second.id), row => row?.status === 'completed', '暂停不应阻止导入');
    expect((await ctx.runtime.getRun(vectorRun.id))?.status).toBe('paused');
    expect(calls).toHaveLength(0);
    await until(() => loadSearchOptimize(engine), view => view.done + view.pending === 2, '新资料未加入已暂停的后台队列');
    await ctx.runtime.continueSearchOptimize(vectorRun.id);
    await until(() => ctx.runtime.getRun(vectorRun.id), row => row?.status === 'completed', '手动继续没有完成');
    await ctx.restart();
    for (const slug of ['before', 'after']) expect((await engine.getChunks(slug)).every(chunk => !!chunk.embedded_at)).toBe(true);
    expect((await ctx.runtime.getRun(vectorRun.id))?.status).toBe('completed');
  });
}, 90000);

test('慢模型运行中暂停立即给出反馈，当前批次保存后不再发起请求', async () => {
  await fixture(async ({ engine, runtime, calls, state }) => {
    state.cpu = 0.55;
    await engine.putPage('pause-running', { title: '运行中暂停', type: 'note', compiled_truth: '保留当前批次' });
    await engine.upsertChunks('pause-running', Array.from({ length: 8 }, (_, chunk_index) => ({ chunk_index, chunk_text: `暂停测试 ${chunk_index}`, chunk_source: 'compiled_truth' as const })));
    let release!: () => void;
    state.delay = new Promise<void>(resolve => { release = resolve; });
    const accepted = await runtime.acceptSearchOptimize('default', ['pause-running']);
    const id = `task-${accepted.jobId}`;
    try {
      await until(async () => calls.length, count => count === 1, '模型请求没有开始');
      const pausing = await runtime.pauseSearchOptimize(id);
      expect(pausing?.product?.stage).toBe('正在暂停，当前批次保存后停止');
    } finally { state.delay = undefined; release(); }
    await until(() => runtime.getRun(id), row => row?.status === 'paused', '当前批次没有完成暂停');
    expect(calls).toHaveLength(1);
    expect((await engine.getChunks('pause-running')).filter(chunk => chunk.embedded_at)).toHaveLength(4);
    await runtime.continueSearchOptimize(id);
    await until(() => runtime.getRun(id), row => row?.status === 'completed', '暂停后没有继续');
    expect(calls.flat()).toHaveLength(8);
  });
}, 90000);

test('向量服务暂时失败不影响导入成功，保留原任务并自动重试', async () => {
  await fixture(async ({ engine, runtime, directory, state }) => {
    state.fail = true;
    writeFileSync(join(directory, 'retry.md'), '# 暂时离线\n\n模型恢复以后继续向量化。');
    const imported = await runtime.submitImport({ path: join(directory, 'retry.md') });
    await until(() => runtime.getRun(imported.id), row => row?.status === 'completed', '向量服务失败不应使导入失败');
    const rows = await until(() => runtime.listRuns(), list => list.some(row => row.searchOptimize && row.product?.stage.includes('自动重试')), '没有保留自动重试状态');
    const vectors = rows.find(row => row.searchOptimize)!;
    expect(vectors.status).toBe('queued');
    expect((await engine.getPage('retry'))?.compiled_truth).toContain('模型恢复');
    state.fail = false;
    await engine.executeRaw('UPDATE minion_jobs SET delay_until=now() WHERE id=$1', [Number(vectors.id.slice(5))]);
    await until(() => runtime.getRun(vectors.id), row => row?.status === 'completed', '模型恢复后没有自动继续原任务');
    expect((await runtime.getRun(imported.id))?.status).toBe('completed');
    expect((await engine.getChunks('retry')).every(chunk => !!chunk.embedded_at)).toBe(true);
  });
}, 90000);

test('旧版数据库中断的导入从保存点继续，停止过的任务不自动复活', async () => {
  await fixture(async ctx => {
    const { engine, directory, state } = ctx;
    state.cpu = 0.95;
    writeFileSync(join(directory, 'recovered.md'), '# 已保存\n\n数据库恢复后不用重新导入。');
    const imported = await ctx.runtime.submitImport({ path: join(directory, 'recovered.md') });
    await until(() => ctx.runtime.getRun(imported.id), row => row?.status === 'completed', '初次导入未完成');
    appendFileSync(taskArtifactPath(Number(imported.id.slice(5))), '{"path":');
    await engine.executeRaw(`UPDATE minion_jobs SET status='paused',result=NULL,error_text='数据库执行曾中断，请查看已完成资料后手动继续。' WHERE id=$1`, [Number(imported.id.slice(5))]);
    await ctx.restart();
    const recovered = await until(() => ctx.runtime.getRun(imported.id), row => row?.status === 'completed', '没有自动继续被数据库恢复波及的导入');
    expect(recovered!.result).toMatchObject({ resumedFiles: 1 });
    expect((await engine.listPages({ sourceId: 'default', limit: 100 })).filter(page => page.slug === 'recovered')).toHaveLength(1);
    const vectors = (await until(() => ctx.runtime.listRuns(), rows => rows.some(row => row.searchOptimize), '没有后台向量任务')).find(row => row.searchOptimize)!;
    await ctx.runtime.pauseSearchOptimize(vectors.id);
    await ctx.restart();
    expect((await ctx.runtime.getRun(vectors.id))!.status).toBe('paused');
  });
}, 90000);

test('重启补交停止前已入库的资料，仅关键词的资料仍不生成向量', async () => {
  await fixture(async ctx => {
    const { engine, directory, calls, state } = ctx;
    state.cpu = 0.95;
    const keptPath = join(directory, 'saved-before-stop.md');
    const keywordPath = join(directory, 'keyword-only.md');
    writeFileSync(keptPath, '# 已落库\n\n重启继续交给后台的正文。');
    writeFileSync(keywordPath, '# 仅关键词\n\n不会被后台自动领走。');
    const kept = await ctx.runtime.submitImport({ path: keptPath, noEmbed: true });
    await until(() => ctx.runtime.getRun(kept.id), row => row?.status === 'completed', '已落库资料缺失');
    const keyword = await ctx.runtime.submitImport({ path: keywordPath, noEmbed: true });
    await until(() => ctx.runtime.getRun(keyword.id), row => row?.status === 'completed', '仅关键词资料缺失');
    appendFileSync(taskArtifactPath(Number(kept.id.slice(5))), '{"path":');
    await engine.executeRaw(`UPDATE minion_jobs SET status='cancelled', result=NULL,
      data=jsonb_set(data,'{task,input,noEmbed}','false'::jsonb)||'{"importVectorsPending":true}'::jsonb WHERE id=$1`, [Number(kept.id.slice(5))]);
    await ctx.restart();
    await until(() => loadSearchOptimize(engine), view => view.done + view.pending === 1, '重启没有发现尚未交接的资料');
    expect((await ctx.runtime.getRun(kept.id))?.status).toBe('cancelled');
    state.cpu = 0.1;
    state.now += 20000;
    await until(() => engine.getChunks('saved-before-stop'), chunks => chunks.length > 0 && chunks.every(chunk => !!chunk.embedded_at), '已入库资料未完成向量化');
    expect((await engine.getChunks('keyword-only')).every(chunk => !chunk.embedded_at)).toBe(true);
    expect(calls.flat()).toHaveLength(1);
    await until(() => loadSearchOptimize(engine), view => view.pending === 0 && view.done === 1, '后台队列没有保存处理结果');
    await ctx.restart();
    expect(await loadSearchOptimize(engine)).toMatchObject({ pending: 0, done: 1 });
    expect(calls.flat()).toHaveLength(1);
  });
}, 90000);

test('导入失败不会停掉知识向量化；被停止的向量任务空闲后继续，手动暂停仍然保留', async () => {
  await fixture(async ctx => {
    const { engine, directory, calls, state } = ctx;
    state.cpu = 0.95;
    writeFileSync(join(directory, 'kept.md'), '# 已保存\n\n导入失败不能带走向量化。');
    const imported = await ctx.runtime.submitImport({ path: join(directory, 'kept.md') });
    await until(() => ctx.runtime.getRun(imported.id), row => row?.status === 'completed', '导入未完成');
    const vectors = (await until(() => ctx.runtime.listRuns(), rows => rows.some(row => row.searchOptimize), '没有后台向量任务')).find(row => row.searchOptimize)!;
    await engine.executeRaw(`UPDATE minion_jobs SET status='dead', error_text='任务已停止', lock_token=NULL, lock_until=NULL, finished_at=now() WHERE id=$1`, [Number(vectors.id.slice(5))]);
    writeFileSync(join(directory, 'huge.md'), Buffer.alloc(5_000_001, 0x61));
    const failed = await ctx.runtime.submitImport({ path: join(directory, 'huge.md') });
    let failedRun = await ctx.runtime.getRun(failed.id);
    const failedDeadline = Date.now() + 25000;
    while (failedRun?.status !== 'failed' && Date.now() < failedDeadline) {
      await Bun.sleep(40);
      failedRun = await ctx.runtime.getRun(failed.id);
    }
    if (failedRun?.status !== 'failed') throw new Error(`超限导入没有按导入失败结束：${failedRun?.status ?? 'missing'} ${failedRun?.error ?? ''}`);
    expect(String(failedRun?.error)).toContain('文件过大');
    expect((await engine.getPage('kept'))?.compiled_truth).toContain('导入失败不能带走');
    state.cpu = 0.1;
    state.now += 20000;
    await until(() => ctx.runtime.getRun(vectors.id), row => row?.status === 'completed', '空闲后没有继续被停止的知识向量化');
    expect((await engine.getChunks('kept')).every(chunk => !!chunk.embedded_at)).toBe(true);
    expect((await ctx.runtime.getRun(failed.id))?.status).toBe('failed');
    state.cpu = 0.95;
    await engine.putPage('paused-page', { title: '暂停', type: 'note', compiled_truth: '手动暂停不能被空闲解除' });
    await engine.upsertChunks('paused-page', [{ chunk_index: 0, chunk_text: '手动暂停不能被空闲解除', chunk_source: 'compiled_truth' }]);
    const paused = await ctx.runtime.acceptSearchOptimize('default', ['paused-page']);
    await ctx.runtime.pauseSearchOptimize(`task-${paused.jobId}`);
    await engine.executeRaw(`UPDATE minion_jobs SET status='dead', error_text='任务已停止', lock_token=NULL, lock_until=NULL, finished_at=now() WHERE id=$1`, [paused.jobId]);
    const seen = calls.length;
    state.cpu = 0.1;
    state.now += 20000;
    await Bun.sleep(1200);
    await ctx.restart();
    state.cpu = 0.1;
    state.now += 20000;
    await Bun.sleep(300);
    expect(calls.length).toBe(seen);
    expect((await engine.getChunks('paused-page')).every(chunk => !chunk.embedded_at)).toBe(true);
  });
}, 90000);

test('暂停时混合导入新文件和仍需向量的旧文档，按完整文件回执交接', async () => {
  await fixture(async ({ engine, directory, runtime, calls, state }) => {
    state.cpu = 0.95;
    const { default: JSZip } = await import('jszip');
    const zip = new JSZip();
    zip.file('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>原来已保存的文档</w:t></w:r></w:p></w:body></w:document>');
    const office = join(directory, 'existing.docx');
    writeFileSync(office, await zip.generateAsync({ type: 'nodebuffer' }));
    writeFileSync(join(directory, 'same.md'), '# 已导入\n\n不重复创建页面。');
    const previous = await runtime.submitImport({ path: directory, noEmbed: true, documentOcr: false });
    await until(() => runtime.getRun(previous.id), row => row?.status === 'completed', '初次导入未完成');
    await pauseSearchOptimize(engine, true);
    writeFileSync(join(directory, 'added.md'), '# 新文件\n\n第二轮的新资料。');
    const current = await runtime.submitImport({ path: directory, documentOcr: false });
    const result = await until(() => runtime.getRun(current.id), row => row?.status === 'completed', '目录导入未完成');
    expect(result?.result).toMatchObject({ imported: 1, unchanged: 2 });
    const id = Number(current.id.slice(5));
    const records = await readTaskCheckpoint(id);
    expect(records).toHaveLength(3);
    const expected = records.filter(record => record.vectorize === true);
    expect(expected.find(record => record.slug === 'existing.docx')?.hash).toBe(createHash('sha256').update(readFileSync(office)).digest('hex'));
    expect(expected.map(record => record.slug)).toContain('added');
    expect((await loadSearchOptimize(engine)).pending).toBe(expected.length);
    const [row] = await engine.executeRaw<{ n: number }>("SELECT (data->>'importVectorOffset')::int n FROM minion_jobs WHERE id=$1", [id]);
    expect(row.n).toBe(records.length);
    expect(calls).toHaveLength(0);
  });
}, 90000);
