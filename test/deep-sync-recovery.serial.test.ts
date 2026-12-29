import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import JSZip from 'jszip';
import type { BrainEngine } from '../src/core/engine.ts';
import { WorkerPgliteEngine } from '../src/product/database/worker-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { ProductTaskRuntime, PRODUCT_TASK_QUEUE } from '../src/product/tasks/runtime.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { TaskProgressAdapter } from '../src/product/tasks/progress-adapter.ts';
import { SYNC_FILE_QUEUE, SyncFileQueue } from '../src/product/tasks/sync-file-queue.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { DeepOutputReceipt } from '../src/product/tasks/deep-output-receipt';
import { idleBackground } from './helpers/background-resources';
import { DEEP_ORGANIZE_STAGES, type DeepStageResult } from '../shared/deep-organize-progress';
import { pauseSearchOptimize } from '../src/product/tasks/search-optimize-store';
import { SEARCH_OPTIMIZE_CONFIG } from '../src/product/tasks/search-optimize';
import { ChatRequestTimeout } from '../src/core/ai/chat-request-runtime';
import { runPhaseExtractAtoms } from '../src/core/cycle/extract-atoms';
import { runCycle } from '../src/core/cycle';
import { planDeepRelations } from '../src/product/tasks/deep-relation-work';
import {configureGateway,resetGateway} from '../src/core/ai/gateway.ts';
import {buildGatewayConfig} from '../src/core/ai/gateway-config.ts';
import {loadConfig} from '../src/core/config.ts';

const database = process.env.PMBRAIN_TASK_TEST_DATABASE_URL;
const keys = ['PMBRAIN_HOME', 'GBRAIN_HOME', 'DATABASE_URL', 'PMBRAIN_DATABASE_URL', 'GBRAIN_DATABASE_URL'];
const saved = keys.map(key => process.env[key]);
let home: string, engine: BrainEngine;
let modelServer: ReturnType<typeof Bun.serve>;
let localRequests=0;
let captureReply: ((messages: string) => string) | undefined;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'pmbrain-deep-sync-'));
  keys.forEach(key => delete process.env[key]);
  process.env.PMBRAIN_HOME = home; process.env.GBRAIN_HOME = home;
  mkdirSync(join(home, '.pmbrain'));
  modelServer = Bun.serve({ port: 0, fetch: async request => {
    localRequests++;
    const content = captureReply?.(await request.text()) ?? JSON.stringify({ entities: [], relations: [], no_entities: true });
    return Response.json({ id: 'isolated-deep', object: 'chat.completion', model: 'isolated-capture', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } });
  } });
  writeFileSync(join(home, '.pmbrain', 'config.json'), JSON.stringify({ engine: database ? 'postgres' : 'pglite', custom_openai_api_key: 'isolated-only', provider_base_urls: { 'custom-openai': modelServer.url.origin + '/v1' }, models: { default: 'custom-openai:isolated-capture' }, model_usage: { embedding_enabled: false, generative_enabled: true } }));
  configureGateway(buildGatewayConfig(loadConfig()!));
  if (database) assertSafeE2eDatabaseUrl(database);
  engine = database ? new PostgresEngine() : new WorkerPgliteEngine() as unknown as BrainEngine;
  await engine.connect(database ? { database_url: database } : {}); await engine.initSchema();
  await engine.setConfig('pricing.overrides', JSON.stringify({ 'custom-openai:isolated-capture': { input: 1, output: 1 } }));
}, 60000);

afterAll(async () => {
  await engine?.disconnect();
  modelServer?.stop(true);
  resetGateway();
  keys.forEach((key, index) => { if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index]; });
  if (home) {
    if (!resolve(home).startsWith(resolve(tmpdir()) + sep + 'pmbrain-deep-sync-')) throw new Error('测试目录范围不正确');
    rmSync(home, { recursive: true, force: true });
  }
}, 60000);

async function ended(runtime: ProductTaskRuntime, id: string) {
  const deadline = Date.now() + 300000;
  while (Date.now() < deadline) {
    const run = await runtime.getRun(id);
    if (run && !['running', 'queued'].includes(run.status)) return run;
    await Bun.sleep(150);
  }
  throw new Error(JSON.stringify(await runtime.getRun(id)));
}

async function pendingVectors(sourceId: string) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const rows = await engine.executeRaw<{ slug: string }>(`SELECT value::jsonb->>'slug' AS slug FROM config
      WHERE key LIKE $1 AND CASE WHEN key LIKE $1 THEN value::jsonb->>'sourceId' END = $2 ORDER BY slug`,
    [`${SEARCH_OPTIMIZE_CONFIG}.pending.%`, sourceId]);
    if (rows.length) return rows.map(row => row.slug);
    await Bun.sleep(100);
  }
  return [];
}

test('深度整理冻结新旧提炼清单，时间用完不调用模型，其他知识源不参与', async () => {
  const sourceId = 'deep-round-quota';
  await engine.executeRaw("INSERT INTO sources(id,name) VALUES ($1,'提炼配额验收'),('deep-other','其他知识源')", [sourceId]);
  await engine.transaction(async tx => {
    for (const kind of ['fresh', 'older']) {
      for (let index = 0; index < 42; index++) {
        const slug = `${kind}-${index}`;
        await tx.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug}。${'隔离资料正文用于检验本轮配额和后续处理。'.repeat(32)}` }, { sourceId });
      }
    }
    await tx.putPage('other', { type: 'note', title: '其他来源', compiled_truth: '其他知识源内容。'.repeat(90) }, { sourceId: 'deep-other' });
  });
  const prioritySlugs = Array.from({ length: 42 }, (_, i) => `fresh-${i}`);
  const relations = await planDeepRelations(engine, sourceId, prioritySlugs);
  expect(relations.pending).toBe(84);
  expect(relations.slugs.filter(slug => slug.startsWith('older-'))).toHaveLength(6);
  let atomPlan: string[] = [];
  const result = await runPhaseExtractAtoms(engine, {
    sourceId, _transcripts: [], reuseDuplicateSources: true,
    _chat: async () => { throw new Error('到达软预算后仍发起模型请求'); },
    roundWork: { prioritySlugs, deadlineAtMs: 0, saveAtomPlan: async slugs => { atomPlan = slugs; } },
  });
  expect(atomPlan).toHaveLength(50);
  expect(atomPlan.slice(0, 4).every(slug => slug.startsWith('fresh-'))).toBe(true);
  expect(atomPlan.filter(slug => slug.startsWith('older-'))).toHaveLength(10);
  expect(result.details).toMatchObject({ round_fresh_processed: 0, round_older_processed: 0, round_remaining: 84, round_time_reached: true });
  const cycle = await runCycle(engine, {
    brainDir: null, sourceId, phases: ['extract_atoms'], forcePackPhases: ['extract_atoms'],
    roundWork: { prioritySlugs, deadlineAtMs: 0, atomPlan },
  });
  expect(cycle.phases).toMatchObject([{ phase: 'extract_atoms', status: 'warn', details: { round_time_reached: true } }]);
  const firstFresh = atomPlan.find(slug => slug.startsWith('fresh-'))!;
  const firstOlder = atomPlan.find(slug => slug.startsWith('older-'))!;
  const window = { prioritySlugs, atomPlan: [firstFresh, firstOlder], deadlineAtMs: Date.now() + 30_000 };
  const chat = async () => ({
    text: '[]', blocks: [], stopReason: 'end' as const,
    usage: { input_tokens: 10, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
    model: 'custom-openai:isolated-capture', providerId: 'custom-openai',
  });
  const first = await runPhaseExtractAtoms(engine, {
    sourceId, _transcripts: [], reuseDuplicateSources: true, roundWork: window,
    _chat: async () => { window.deadlineAtMs = 0; return chat(); },
  });
  expect(first.details).toMatchObject({ round_fresh_processed: 1, round_older_processed: 0, round_remaining: 83, round_time_reached: true });
  const requests: string[] = [];
  let quoteCalls = 0;
  const resumed = await runPhaseExtractAtoms(engine, {
    sourceId, _transcripts: [], reuseDuplicateSources: true, requireSourceQuotes: true,
    roundWork: { ...window, deadlineAtMs: Date.now() + 30_000 },
    _chat: async request => {
      requests.push(String(request.messages.at(-1)?.content));
      quoteCalls++;
      if (quoteCalls === 1) return { ...await chat(), text: JSON.stringify([{ title: '无原文引文', atom_type: 'insight', body: '只有在确实能从资料中逐字找到证据时，才可以保存。', source_quote: '不在原文中的句子。' }]) };
      return { ...await chat(), text: JSON.stringify({atoms:[{title:'回执验证',atom_type:'insight',body:'核查资料配额。',quote_id:2}]}) };
    },
  });
  expect(quoteCalls).toBe(2);
  expect(requests[1]).toContain('quote_id');
  const quote = '隔离资料正文用于检验本轮配额和后续处理。';
  expect(requests[1]).toContain('2 '+JSON.stringify(quote));
  expect(resumed.details.failures).toEqual([]);
  expect(resumed.details).toMatchObject({ round_fresh_processed: 0, round_older_processed: 1, round_remaining: 82 });
  const start = firstOlder.length + 1 + quote.length;
  const saved = await engine.executeRaw("SELECT frontmatter FROM pages WHERE type='atom' AND source_id=$1", [sourceId]);
  expect(saved).toMatchObject([{frontmatter:{source_slug:firstOlder,source_quote:quote,source_quote_verified:true,source_quote_offset:[start,start+quote.length]}}]);
  const stamps = await engine.executeRaw("SELECT slug FROM pages WHERE source_id=$1 AND frontmatter->>'atoms_scan_hash'=left(content_hash,16) ORDER BY slug",[sourceId]);
  expect(stamps.map(row=>row.slug)).toEqual([firstFresh,firstOlder].sort());
  const again=await runPhaseExtractAtoms(engine,{sourceId,_transcripts:[],reuseDuplicateSources:true,requireSourceQuotes:true,
    roundWork:{prioritySlugs,atomPlan:window.atomPlan},_chat:async()=>{quoteCalls++;return chat();}});
  expect(quoteCalls).toBe(2);
  expect(again.details.pages_remaining).toBe(82);
}, 120000);

test('快速维护后深度整理只处理增量，连续运行不重新排队未变的普通文档', async () => {
  const repo = join(home, 'reuse-source'); mkdirSync(repo);
  for (let index = 0; index < 4; index++) writeFileSync(join(repo, `note-${index}.md`), `# 增量资料 ${index}\n\n保持已导入资料，只有文件变化才需要重新导入。`);
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES ('deep-reuse','同步复用验收',$1,'{}'::jsonb)", [repo]);
  const runtime = new ProductTaskRuntime(engine, {
    background: idleBackground, memoryBytes:()=>1024**3, availableMemoryBytes:()=>12*1024**3, totalMemoryBytes:()=>16*1024**3,
  }); await runtime.start();
  try {
    const quick = await ended(runtime, (await runtime.submitDream({ preset: 'quick', sourceId: 'deep-reuse' })).id);
    expect(quick.status, JSON.stringify(quick)).toBe('completed');
    const filePool=(runtime as unknown as {idleFileThreads: {threadId:number}[]}).idleFileThreads;
    const initialThread=filePool[0]?.threadId;
    const startCalls=localRequests;
    const first = await ended(runtime, (await runtime.submitDream({ preset: 'full', sourceId: 'deep-reuse', maxPages: 1 })).id);
    expect(first.product?.deep?.scan.unchanged, JSON.stringify(first.product)).toBe(4);
    expect((await runtime.files(first.id))?.rows ?? []).toHaveLength(0);
    const firstCalls=localRequests;
    writeFileSync(join(repo, 'note-0.md'), '# 增量资料 0\n\n这里保存了新增内容，其他三份资料保持不变。');
    const second = await ended(runtime, (await runtime.submitDream({ preset: 'full', sourceId: 'deep-reuse', maxPages: 1 })).id);
    expect(second.product?.deep?.scan.unchanged).toBe(3);
    expect((await runtime.files(second.id))?.rows).toHaveLength(1);
    expect(second.product?.deep?.stages.find(stage=>stage.id==='sync')).toMatchObject({added:0,modified:1,imported:1});
    expect((await engine.getPage('note-0', { sourceId: 'deep-reuse' }))?.compiled_truth).toContain('新增内容');
    if(process.env.PMBRAIN_DREAM_BENCH==='1'){
      const secondCalls=localRequests;
      expect(initialThread).toBeGreaterThan(0);
      expect(filePool[0]?.threadId).toBe(initialThread);
      const third=await ended(runtime,(await runtime.submitDream({preset:'full',sourceId:'deep-reuse',maxPages:1})).id);
      expect((await runtime.files(third.id))?.rows??[]).toHaveLength(0);
      expect([firstCalls-startCalls,secondCalls-firstCalls,localRequests-secondCalls]).toEqual([4,1,0]);
      const reused=[first,second,third].map(run=>(run.result as {phases:Array<{phase:string;details:Record<string,unknown>}>}).phases
        .some(phase=>phase.phase==='sync'&&phase.details.unchanged_scan_reused===true));
      expect(reused).toEqual([true,false,true]);
      const intervening = await ended(runtime,(await runtime.submitDream({phase:'backlinks',sourceId:'deep-reuse',dryRun:true})).id);
      expect(intervening.status).toBe('completed');
      expect(filePool[0]?.threadId).toBe(initialThread);
      await runtime.adjustResourcePressure(true);
      expect(filePool).toHaveLength(0);
      await runtime.adjustResourcePressure(false);
      for(const [run,calls] of [[first,firstCalls-startCalls],[second,secondCalls-firstCalls],[third,localRequests-secondCalls]] as const){
        const stages=run.product?.deep?.stages??[];
        console.log('DREAM2_ROUND',JSON.stringify({calls,durationMs:run.durationMs,unchanged:run.product?.deep?.scan.unchanged,
          stages:stages.map(stage=>[stage.id,stage.status,stage.durationMs]),issues:stages.filter(stage=>stage.status!=='completed').map(stage=>[stage.id,stage.result,stage.detail])}));
        expect(stages).toHaveLength(7);
        expect(run.product?.deep?.stage).toBe('done');
      }
    }
  } finally { await runtime.close(); }
}, 600000);

for (const preset of ['quick', 'full'] as const) {
  test(`${preset} 固定任务提交时的资料版本，排队、复制前和复制后的原件变化留到下一轮`, async () => {
    const sourceId = `frozen-${preset}`;
    const dir = join(home, sourceId);
    mkdirSync(dir);
    const write = (name: string, content: string) => writeFileSync(join(dir, `${name}.md`), `# ${name}\n\n${content}`);
    for (const name of ['waiting', 'before-copy', 'after-copy', 'removed', 'stable']) write(name, `原始内容 ${name}`);
    write('known', '上一轮已经成功导入的资料');
    await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, dir]);
    await engine.putPage('known', { type: 'note', title: 'known', compiled_truth: '上一轮已经成功导入的资料', source_path: 'known.md', frontmatter: {} }, { sourceId });
    await engine.setConfig('sync.auto_git_commit', 'false');
    const runtime = new ProductTaskRuntime(engine, { background: idleBackground });
    const enqueue = SyncFileQueue.prototype.enqueue;
    const changed = new Set<string>();
    const hook = spyOn(SyncFileQueue.prototype, 'enqueue').mockImplementation(async function (this: SyncFileQueue, sessionId, token, file) {
      if (file.options.sourceId !== sourceId || changed.has(file.relativePath)) return enqueue.call(this, sessionId, token, file);
      changed.add(file.relativePath);
      if (file.relativePath === 'before-copy.md') {
        write('before-copy', '快照建立以前已写入的下一轮正文');
        write('new-during-import', '导入时新增的文件');
      }
      if (file.relativePath === 'removed.md') unlinkSync(join(dir, 'removed.md'));
      const result = await enqueue.call(this, sessionId, token, file);
      if (file.relativePath === 'after-copy.md' && result.childId) write('after-copy', '快照建立以后已写入的下一轮正文');
      return result;
    });
    const task = { preset, sourceId, maxPages: 1 };
    try {
      const submitted = await runtime.submitDream(task);
      await Bun.sleep(25);
      write('waiting', '排队时更新的正文');
      write('new-while-queued', '排队时新增的文件');
      unlinkSync(join(dir, 'known.md'));
      await runtime.start();
      const first = await ended(runtime, submitted.id);
      expect(first.status, JSON.stringify({ error: first.error, product: first.product })).toBe('completed');
      expect(first.product?.syncFiles).toMatchObject({ total: 2, completed: 2, failed: 0, remaining: 0 });
      const progress = first.product?.maintenance ?? first.product?.deep;
      expect(progress?.stages.find(stage => stage.id === 'sync')?.detail).toContain('4 份变化留到下一轮');
      if (preset === 'full') {
        expect((first.result as { phases: Array<{ phase: string; details: unknown }> }).phases.find(phase => phase.phase === 'lint')?.details).toMatchObject({ pages_scanned: 4 });
      }
      expect((await engine.getPage('after-copy', { sourceId }))?.compiled_truth).toContain('原始内容 after-copy');
      expect((await engine.getPage('stable', { sourceId }))?.compiled_truth).toContain('原始内容 stable');
      expect(await engine.getPage('known', { sourceId })).not.toBeNull();
      for (const name of ['waiting', 'before-copy', 'removed', 'new-while-queued', 'new-during-import']) {
        expect(await engine.getPage(name, { sourceId })).toBeNull();
      }
      hook.mockRestore();
      const second = await ended(runtime, (await runtime.submitDream(task)).id);
      expect(second.status).toBe('completed');
      expect(second.product?.syncFiles).toMatchObject({ total: 5, completed: 5, failed: 0, remaining: 0 });
      expect((await engine.getPage('after-copy', { sourceId }))?.compiled_truth).toContain('快照建立以后');
      expect((await engine.getPage('before-copy', { sourceId }))?.compiled_truth).toContain('快照建立以前');
      expect((await engine.getPage('waiting', { sourceId }))?.compiled_truth).toContain('排队时更新');
      for (const name of ['new-while-queued', 'new-during-import']) expect(await engine.getPage(name, { sourceId })).not.toBeNull();
      expect(await engine.getPage('known', { sourceId })).toBeNull();
    } finally {
      hook.mockRestore();
      await runtime.close();
    }
  }, 240000);
}

test('深度整理的同步摘要与文件明细一致，完成检查不等待后台向量', async () => {
  const repo = join(home, 'deep-file-counts'); mkdirSync(repo);
  writeFileSync(join(repo, 'valid.md'), '# 有效资料\n\n文件成功保存。');
  const declared = '---\nslug: wrong-path\n---\n# 路径不一致\n\n应按实际路径保存。';
  writeFileSync(join(repo, 'by-path.md'), declared);
  writeFileSync(join(repo, 'collision.md'), '---\nslug: wrong-path\n---\n# 路径冲突\n\n应保留目标页。');
  const utf16 = Buffer.from('\ufeff# 编码测试\n\n应保留正确文本。', 'utf16le');
  writeFileSync(join(repo, 'utf16.md'), utf16);
  writeFileSync(join(repo, 'broken.md'), '# 损坏资料\n\n含有\x00空字节。');
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES ('deep-counts','同步失败计数',$1,'{}'::jsonb)", [repo]);
  await engine.putPage('collision', { type: 'note', title: '已有知识', compiled_truth: '已有内容应保留。' }, { sourceId: 'deep-counts' });
  await pauseSearchOptimize(engine, true);
  const runtime = new ProductTaskRuntime(engine, { background: idleBackground }); await runtime.start();
  try {
    const run = await ended(runtime, (await runtime.submitDream({ preset: 'full', sourceId: 'deep-counts' })).id);
    const files = await runtime.files(run.id);
    expect(files?.rows,JSON.stringify({scan:run.product?.deep?.scan,counts:run.product?.syncFiles,files:files?.rows,summary:run.product?.deep?.stages})).toHaveLength(5);
    expect(run.product?.syncFiles).toMatchObject({ total: 5, completed: 3, failed: 2, remaining: 0 });
    expect(run.product?.deep?.stages.find(stage => stage.id === 'sync')).toMatchObject({ imported: 3, failed: 2, status: 'partial' });
    expect((await engine.getPage('utf16', { sourceId: 'deep-counts' }))?.compiled_truth).toContain('正确文本');
    expect(await engine.getPage('wrong-path', { sourceId: 'deep-counts' })).toBeNull();
    expect((await engine.getPage('collision', { sourceId: 'deep-counts' }))?.compiled_truth).toBe('已有内容应保留。');
    expect(readFileSync(join(repo, 'by-path.md'), 'utf8')).toBe(declared);
    expect(readFileSync(join(repo, 'utf16.md'))).toEqual(utf16);
    expect(run.product?.deep?.stages.map(stage => stage.id)).toEqual(DEEP_ORGANIZE_STAGES.map(stage => stage.id));
    expect(run.product?.deep?.stage).toBe('done');
    expect(await pendingVectors('deep-counts')).toEqual(['by-path', 'utf16', 'valid']);
  } finally { await runtime.close(); await pauseSearchOptimize(engine, false); }
}, 300000);

test('深度整理统计在数据库提交之后累计，失败事务不计入新建或关联', async () => {
  await engine.executeRaw("INSERT INTO sources(id,name) VALUES ('deep-metrics','成果统计验收')");
  await engine.putPage('concepts/existing', { type: 'concept', title: '已有概念', compiled_truth: '已有内容' }, { sourceId: 'deep-metrics' });
  const receipt = new DeepOutputReceipt('deep-metrics');
  const observed = receipt.observe(engine);
  await observed.transaction(async tx => {
    await tx.putPage('atoms/new', { type: 'atom', title: '新知识', compiled_truth: '有出处的知识' }, { sourceId: 'deep-metrics' });
    await tx.putPage('concepts/existing', { type: 'concept', title: '已有概念', compiled_truth: '维护后的内容' }, { sourceId: 'deep-metrics' });
    await tx.addLinksBatch([{ from_slug: 'atoms/new', to_slug: 'concepts/existing', from_source_id: 'deep-metrics', to_source_id: 'deep-metrics' }]);
  });
  let rollback: unknown;
  try { await observed.transaction(async tx => {
    await tx.putPage('patterns/rollback', { type: 'note', title: '不会保存', compiled_truth: '回滚内容' }, { sourceId: 'deep-metrics' });
    await tx.addLinksBatch([{ from_slug: 'patterns/rollback', to_slug: 'concepts/existing', from_source_id: 'deep-metrics', to_source_id: 'deep-metrics' }]);
    throw new Error('isolated rollback');
  }); } catch (error) { rollback = error; }
  expect(rollback).toBeInstanceOf(Error);
  expect((rollback as Error).message).toBe('isolated rollback');
  expect(receipt.take()).toMatchObject({ knowledge_created: 1, knowledge_maintained: 1, output_links_created: 1 });
  expect(await engine.getPage('patterns/rollback', { sourceId: 'deep-metrics' })).toBeNull();
}, 60000);

test('深度整理的同步超过快照窗口后在同一任务分批完成，并纳入工作区未提交资料', async () => {
  const repo = join(home, 'git-source'); mkdirSync(repo);
  const content = '# 提交资料\n\n分批同步保留原始资料与已提交范围。\n';
  for (const name of ['one.md', 'two.md', 'three.md']) writeFileSync(join(repo, name), content + name);
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture']);
  writeFileSync(join(repo, 'one.md'), '# 未提交修改\n\n这份修改应随深度整理进入知识库。');
  writeFileSync(join(repo, 'untracked.md'), '# 未提交新资料');
  const original = readFileSync(join(repo, 'one.md'));
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES ('deep-git','深度同步验收',$1,'{}'::jsonb)", [repo]);
  const runtime = new ProductTaskRuntime(engine, { background: idleBackground, snapshotQuotaBytes: Buffer.byteLength(content + 'three.md') * 2 });
  await runtime.start();
  try {
    const run = await runtime.submitDream({ preset: 'full', sourceId: 'deep-git', maxPages: 1 });
    const done = await ended(runtime, run.id);
    expect(done.status, JSON.stringify(done)).toBe('completed');
    expect(done.product?.deep?.log?.filter(entry => entry.stage === 'sync').map(entry => entry.event)).toEqual(['start', 'finish']);
    const files = await runtime.files(run.id);
    expect(files?.rows).toHaveLength(4);
    expect(files?.rows.every(file => file.status === 'completed')).toBe(true);
    expect((await engine.getPage('one', { sourceId: 'deep-git' }))?.compiled_truth).toContain('未提交修改');
    expect((await engine.getPage('untracked', { sourceId: 'deep-git' }))?.compiled_truth).toContain('未提交新资料');
    expect(readFileSync(join(repo, 'one.md'))).toEqual(original);
    expect(execFileSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' })).toContain('untracked.md');
    const snapshots = await engine.executeRaw<{ path: string }>("SELECT data->'task'->'input'->>'path' AS path FROM minion_jobs WHERE queue=$1 AND parent_job_id=$2", [SYNC_FILE_QUEUE, Number(run.id.slice(5))]);
    expect(snapshots.every(file => !existsSync(file.path))).toBe(true);
    expect((await runtime.listRuns()).filter(item => item.kind === 'dream_full' && item.id === run.id)).toHaveLength(1);
    expect(await engine.executeRaw("SELECT id FROM minion_jobs WHERE queue=$1 AND data->>'kind'='dream_capture_entities' AND data->'task'->'input'->>'sourceId'='deep-git'", [PRODUCT_TASK_QUEUE])).toHaveLength(0);
  } finally { await runtime.close(); }
}, 300000);

test('深度整理同步中断后继续原任务，已完成同步阶段之后的模型工作不自动重跑', async () => {
  const repo = join(home, 'resume-source'); mkdirSync(repo); writeFileSync(join(repo, 'resume.md'), '# 继续资料\n\n保持同一个任务。');
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES ('deep-resume','深度续跑验收',$1,'{}'::jsonb)", [repo]);
  const queue = new MinionQueue(engine);
  const paused = await queue.add('pmbrain-product-task', { kind: 'dream_sync', fileSession: true, task: { type: 'dream', input: { phase: 'sync', sourceId: 'deep-resume', checkpoint: { phases: {}, reports: {} } } } }, { queue: PRODUCT_TASK_QUEUE, delay: 86400000 });
  await engine.executeRaw("UPDATE minion_jobs SET status='paused',attempts_started=1 WHERE id=$1", [paused.id]);
  const uncertain = await queue.add('pmbrain-product-task', { kind: 'dream_full', fileSession: true, task: { type: 'dream', input: { preset: 'full', sourceId: 'deep-resume', checkpoint: { phases: { 'deep-resume': [{ phase: 'sync', status: 'ok', summary: '完成同步', duration_ms: 1, details: {} }] }, reports: {} } } } }, { queue: PRODUCT_TASK_QUEUE, delay: 86400000 });
  await engine.executeRaw("UPDATE minion_jobs SET status='active',lock_token='old-service',lock_until=now()-interval '1 minute' WHERE id=$1", [uncertain.id]);
  const runtime = new ProductTaskRuntime(engine, { background: idleBackground }); await runtime.start();
  try {
    expect((await queue.getJob(uncertain.id))?.status).toBe('paused');
    const retried = await runtime.retry(`task-${paused.id}`);
    expect(retried?.id).toBe(`task-${paused.id}`);
    expect((await ended(runtime, retried!.id)).status).toBe('completed');
    expect((await queue.getJob(uncertain.id))?.status).toBe('paused');
  } finally { await runtime.close(); }
}, 300000);

test('深度整理续跑保留已结束阶段和固定同步范围，只累计当前阶段的实际执行', async () => {
  const repo = join(home, 'sealed-deep-source');
  mkdirSync(repo);
  writeFileSync(join(repo, 'next-round.md'), '# 下一轮资料\n\n本轮同步已经结束。');
  const sourceId = 'sealed-deep';
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES ($1,'已完成阶段验收',$2,'{}'::jsonb)", [sourceId, repo]);
  const queue = new MinionQueue(engine);
  const stoppedAt = Date.now() - 6 * 60 * 60 * 1000;
  const startedAt = new Date(stoppedAt - 20_000).toISOString();
  const stages: DeepStageResult[] = DEEP_ORGANIZE_STAGES.slice(0, -1).map(({ id }) => ({
    id, status: ['check', 'knowledge'].includes(id) ? 'partial' : 'completed', durationMs: 31_000, result: '保留原回执', detail: '',
  }));
  const checkpoint = {
    phases: { [sourceId]: [{ phase: 'extract_atoms', status: 'warn', duration_ms: 31_000, summary: '本轮额度已用完', details: { pages_remaining: 1218 } }] },
    reports: {},
    deepProgress: {
      stage: 'review', stages, scan: { scanned: 1, unchanged: 0, total: 1, incremental: 1, complete: true },
      current: { result: '完成检查', startedAt, elapsedMs: 120_000 },
      log: [{ at: startedAt, stage: 'review', event: 'start' }],
    },
  };
  const job = await queue.add('pmbrain-product-task', { kind: 'dream_full', fileSession: true, task: { type: 'dream', input: { preset: 'full', sourceId, checkpoint } } },
    { queue: PRODUCT_TASK_QUEUE, delay: 86_400_000 });
  await engine.executeRaw("UPDATE minion_jobs SET status='failed',started_at=$2::timestamptz,finished_at=$3::timestamptz WHERE id=$1",
    [job.id, startedAt, new Date(stoppedAt).toISOString()]);
  const runtime = new ProductTaskRuntime(engine, { background: idleBackground });
  await runtime.start();
  try {
    const id = `task-${job.id}`;
    expect((await runtime.retry(id))?.id).toBe(id);
    const result = await ended(runtime, id);
    expect(result.status, result.error ?? '').toBe('completed');
    expect(result.product?.deep?.stages.slice(0, -1)).toEqual(stages);
    expect(result.product?.deep?.log?.map(entry => [entry.stage, entry.event])).toEqual([['review', 'start'], ['review', 'finish']]);
    const elapsed = result.product?.deep?.stages.find(stage => stage.id === 'review')?.durationMs ?? 0;
    expect(elapsed).toBeGreaterThanOrEqual(140_000);
    expect(elapsed).toBeLessThan(200_000);
    expect(await engine.getPage('next-round', { sourceId })).toBeNull();
    expect((result.result as { phases?: Array<{ phase: string }> })?.phases?.some(phase => phase.phase === 'extract_atoms')).toBe(true);
  } finally { await runtime.close(); }
}, 300000);

test('深度整理同步文件进度持续可见，不只显示完成了一个步骤', () => {
  const adapter = new TaskProgressAdapter('dream_full');
  adapter.plan(['lint', 'sync', 'synthesize']);
  adapter.event({ phase: 'cycle.sync', event: 'start' });
  adapter.event({ phase: 'import.files', event: 'tick', done: 12, total: 529 });
  expect(adapter.view.processed).toBe(12);
  expect(adapter.view.total).toBe(529);
  expect(adapter.view.phasePercent).toBeGreaterThan(0);
});

test('深度整理让模型纠正矛盾输出，原文无证据的分块隔离后仍完成检查', async () => {
  const repo = join(home, 'repair-capture-source'); mkdirSync(repo);
  writeFileSync(join(repo, 'fixable-capture.md'), '# 矛盾回执\n\n这份资料只有工作流程说明，供验证校验后重新输出。');
  writeFileSync(join(repo, 'bad-evidence-capture.md'), '# 无证据回执\n\n这里没有具体项目名称，只有工作流程和操作说明。');
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES ('repair-capture','实体修正验收',$1,'{}'::jsonb)", [repo]);
  const empty = JSON.stringify({ entities: [], relations: [], no_entities: true });
  let corrected = 0, badRequests = 0;
  captureReply = messages => {
    const entity = { slug: 'projects/pstack', content: '---\ntitle: pstack\ntype: project\n---\n模型错误地提出了项目。' };
    if (messages.includes('资料 slug: fixable-capture')) {
      if (messages.includes('ingest no_entities conflicts')) { corrected++; return empty; }
      return JSON.stringify({ entities: [entity], relations: [], no_entities: true });
    }
    if (messages.includes('资料 slug: bad-evidence-capture')) {
      badRequests++;
      return JSON.stringify({ entities: [entity], relations: [], no_entities: false });
    }
    return empty;
  };
  const runtime = new ProductTaskRuntime(engine, { background: idleBackground }); await runtime.start();
  try {
    const run = await ended(runtime, (await runtime.submitDream({ preset: 'full', sourceId: 'repair-capture' })).id);
    expect(corrected).toBe(1);
    expect(badRequests,JSON.stringify({scan:run.product?.deep?.scan,files:(await runtime.files(run.id))?.rows,summary:run.product?.deep?.stages})).toBe(2);
    expect(run.status, run.error ?? '').toBe('completed');
    expect((run.result as { status?: string }).status).toBe('partial');
    expect(run.product?.deep?.stage).toBe('done');
    expect(await engine.getPage('projects/pstack', { sourceId: 'repair-capture' })).toBeNull();
  } finally { captureReply = undefined; await runtime.close(); }
}, 180000);

test('旧任务从索引阶段续跑时保留已写成果并进入完成检查', async () => {
  const repo = join(home, 'legacy-index-source'); mkdirSync(repo);
  writeFileSync(join(repo, 'next-round.md'), '# 留给下一轮\n\n已封存同步。');
  const sourceId = 'legacy-index';
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES ($1,'旧索引续跑验收',$2,'{}'::jsonb)", [sourceId, repo]);
  await engine.putPage('atoms/saved', { type: 'atom', title: '已保存', compiled_truth: '续跑前已经保存的知识点。' }, { sourceId });
  await engine.upsertChunks('atoms/saved', [{ chunk_index: 0, chunk_text: '续跑前已经保存的知识点。', chunk_source: 'compiled_truth' }], { sourceId });
  const stages: DeepStageResult[] = DEEP_ORGANIZE_STAGES.slice(0, -1).map(({ id }) => ({
    id, status: 'completed', durationMs: 31_000, result: '保留原回执', detail: '',
  }));
  const checkpoint = {
    phases: { [sourceId]: [{ phase: 'extract_atoms', status: 'ok', duration_ms: 31_000, summary: '已保存', details: { knowledge_created_refs: [JSON.stringify([sourceId, 'atoms/saved'])] } }] },
    reports: {},
    deepProgress: { stage: 'index', stages, scan: { scanned: 0, unchanged: 0, complete: true } },
  };
  const queue = new MinionQueue(engine);
  const job = await queue.add('pmbrain-product-task', { kind: 'dream_full', fileSession: true, task: { type: 'dream', input: { preset: 'full', sourceId, checkpoint } } },
    { queue: PRODUCT_TASK_QUEUE, delay: 86_400_000 });
  await engine.executeRaw("UPDATE minion_jobs SET status='failed',finished_at=now() WHERE id=$1", [job.id]);
  await pauseSearchOptimize(engine, true);
  const runtime = new ProductTaskRuntime(engine, { background: idleBackground }); await runtime.start();
  try {
    const id = `task-${job.id}`;
    expect((await runtime.retry(id))?.id).toBe(id);
    const run = await ended(runtime, id);
    expect(run.product?.deep?.stages.slice(0, -1)).toEqual(stages);
    expect(run.product?.deep?.stages.at(-1)?.id).toBe('review');
    expect(run.product?.deep?.stage).toBe('done');
    expect(await engine.getPage('next-round', { sourceId })).toBeNull();
    expect(await pendingVectors(sourceId)).toEqual(['atoms/saved']);
  } finally { await runtime.close(); await pauseSearchOptimize(engine, false); }
}, 300000);

test('内容阶段累计超过三十分钟仍执行后续阶段和完成检查', async () => {
  const repo = join(home, 'spent-round-source'); mkdirSync(repo);
  const sourceId = 'spent-round';
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES ($1,'时间验收',$2,'{}'::jsonb)", [sourceId, repo]);
  const stages: DeepStageResult[] = DEEP_ORGANIZE_STAGES.slice(0, 3).map(({ id }) => ({
    id, status: 'completed', durationMs: id === 'relations' ? 5 * 60_000 : 1000, result: '保留原回执', detail: '',
  }));
  const checkpoint = {
    phases: {}, reports: {}, deepVectorHandoff: true,
    deepProgress: { stage: 'knowledge', stages, scan: { scanned: 0, unchanged: 0, complete: true }, current: { elapsedMs: 35 * 60_000 } },
  };
  const queue = new MinionQueue(engine);
  const job = await queue.add('pmbrain-product-task', { kind: 'dream_full', fileSession: true, task: { type: 'dream', input: { preset: 'full', sourceId, checkpoint } } },
    { queue: PRODUCT_TASK_QUEUE, delay: 86_400_000 });
  await engine.executeRaw("UPDATE minion_jobs SET status='failed',finished_at=now() WHERE id=$1", [job.id]);
  const runtime = new ProductTaskRuntime(engine, { background: idleBackground }); await runtime.start();
  try {
    const id = `task-${job.id}`;
    expect((await runtime.retry(id))?.id).toBe(id);
    const run = await ended(runtime, id);
    expect(run.status, run.error ?? '').toBe('completed');
    expect(run.product?.deep?.stages.slice(0, 3)).toEqual(stages);
    expect(run.product?.deep?.stages.find(stage => stage.id === 'knowledge')?.durationMs).toBeGreaterThanOrEqual(35 * 60_000);
    expect(run.product?.deep?.stages.find(stage => stage.id === 'concepts')?.detail).not.toContain('时间额度已用完');
    expect((run.result as { phases?: Array<{ phase: string; details: Record<string, unknown> }> }).phases?.some(phase => phase.phase === 'synthesize_concepts' && !phase.details.round_time_reached)).toBe(true);
    expect(run.product?.deep?.stages.at(-1)?.id).toBe('review');
    expect(run.product?.deep?.stage).toBe('done');
  } finally { await runtime.close(); }
}, 180000);

test('深度整理大文档分批写库时显示文件与提交进度，完成后内容和分块完整保留', async () => {
  const repo = join(home, 'large-source'); mkdirSync(repo);
  const zip = new JSZip();
  const paragraphs = Array.from({ length: 160 }, (_, index) => `<w:p><w:r><w:t>章节 ${index}：${'资料正文与验收说明。'.repeat(150)}</w:t></w:r></w:p>`).join('');
  zip.file('word/document.xml', `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs}</w:body></w:document>`);
  const path = join(repo, 'large.docx'); writeFileSync(path, await zip.generateAsync({ type: 'uint8array' }));
  const original = readFileSync(path);
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES ('deep-large','大文档同步验收',$1,'{}'::jsonb)", [repo]);
  const wrap = (owner: BrainEngine): BrainEngine => new Proxy(owner, { get(target, property) {
    if (property === 'transaction') return (fn: (tx: BrainEngine) => Promise<unknown>) => target.transaction(tx => fn(wrap(tx)));
    if (property === 'upsertChunks') return async (...args: Parameters<BrainEngine['upsertChunks']>) => { await Bun.sleep(150); return target.upsertChunks(...args); };
    const value = Reflect.get(target, property);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const runtime = new ProductTaskRuntime(wrap(engine), { background: idleBackground }); await runtime.start();
  try {
    const run = await runtime.submitDream({ preset: 'full', sourceId: 'deep-large', maxPages: 1 });
    let writing = false;
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const current = await runtime.getRun(run.id);
      writing ||= !!current?.product?.activeFiles?.some(file => file.path === 'large.docx' && (file.bodyWritten ?? 0) > 0 && (file.chunksTotal ?? 0) > 100);
      if (current && !['running', 'queued'].includes(current.status)) break;
      await Bun.sleep(50);
    }
    const done = await ended(runtime, run.id);
    expect(done.status, JSON.stringify(done)).toBe('completed');
    expect(writing, JSON.stringify(done.product)).toBe(true);
    const [file] = await engine.executeRaw<{ slug: string }>("SELECT result->>'slug' AS slug FROM minion_jobs WHERE queue=$1 AND parent_job_id=$2", [SYNC_FILE_QUEUE, Number(run.id.slice(5))]);
    expect((await engine.getChunks(file.slug, { sourceId: 'deep-large' })).length).toBeGreaterThan(100);
    expect((await engine.getPage(file.slug, { sourceId: 'deep-large' }))?.compiled_truth).toContain('章节 159');
    expect(readFileSync(path)).toEqual(original);
  } finally { await runtime.close(); }
}, 300000);

test('深度整理停止及服务重启后仍保持停止，确认继续时复用已完成文件与原任务', async () => {
  const repo = join(home, 'stop-source'); mkdirSync(repo);
  for (let index = 0; index < 12; index++) writeFileSync(join(repo, `file-${index}.md`), `# 停止续跑 ${index}\n\n原任务中的资料 ${index}。`);
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES ('deep-stop','停止续跑验收',$1,'{}'::jsonb)", [repo]);
  const wrap = (owner: BrainEngine): BrainEngine => new Proxy(owner, { get(target, property) {
    if (property === 'transaction') return (fn: (tx: BrainEngine) => Promise<unknown>) => target.transaction(tx => fn(wrap(tx)));
    if (property === 'upsertChunks') return async (...args: Parameters<BrainEngine['upsertChunks']>) => { await Bun.sleep(200); return target.upsertChunks(...args); };
    const value = Reflect.get(target, property); return typeof value === 'function' ? value.bind(target) : value;
  } });
  await pauseSearchOptimize(engine, true);
  let runtime = new ProductTaskRuntime(wrap(engine), { background: idleBackground }); await runtime.start();
  let id = '';
  try {
    id = (await runtime.submitDream({ preset: 'full', sourceId: 'deep-stop', maxPages: 1 })).id;
    const scanDeadline = Date.now() + 40000;
    while (Date.now() < scanDeadline) {
      if (((await runtime.getRun(id))?.product?.deep?.scan.scanned ?? 0) > 0) break;
      await Bun.sleep(50);
    }
    expect((await runtime.getRun(id))?.product?.deep?.scan.scanned ?? 0).toBeGreaterThan(0);
    const deadline = Date.now() + 40000;
    while (Date.now() < deadline) {
      if ((await runtime.getRun(id))?.product?.syncFiles?.completed) break;
      await Bun.sleep(30);
    }
    expect((await runtime.cancel(id))?.status).toBe('cancelled');
    const [before] = await engine.executeRaw<{ count: number }>("SELECT count(*)::int AS count FROM minion_jobs WHERE queue=$1 AND parent_job_id=$2 AND result->>'status'='imported'", [SYNC_FILE_QUEUE, Number(id.slice(5))]);
    expect(before.count).toBeGreaterThan(0); expect(before.count).toBeLessThan(12);
    await runtime.close(); runtime = new ProductTaskRuntime(engine, { background: idleBackground }); await runtime.start();
    expect((await runtime.getRun(id))?.status).toBe('cancelled');
    const pending = await pendingVectors('deep-stop');
    expect(pending).toHaveLength(before.count);
    expect(pending.every(slug => slug.startsWith('file-'))).toBe(true);
    expect((await runtime.retry(id))?.id).toBe(id);
    expect((await ended(runtime, id)).status).toBe('completed');
    const files = await runtime.files(id);
    expect(files?.rows).toHaveLength(12); expect(files?.rows.every(file => file.status === 'completed')).toBe(true);
  } finally { await runtime.close(); await pauseSearchOptimize(engine, false); }
}, 600000);

test('恢复空字节文件后深度整理只补缺件，第三轮不重复入库', async () => {
  const repo = join(home,'deep-repaired');
  mkdirSync(repo);
  const sourceId='deep-repaired';
  writeFileSync(join(repo,'good.md'),'# 正常页\n\n正常文件不需重新导入。');
  const broken=join(repo,'broken.md');
  writeFileSync(broken,'# 损坏页\n\n含有\x00空字节。');
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES ($1,$2,$3,'{}'::jsonb)",[sourceId,'单文件补导',repo]);
  const runtime=new ProductTaskRuntime(engine,{background:idleBackground});
  await runtime.start();
  const next=async()=>{
    const run=await ended(runtime,(await runtime.submitDream({preset:'full',sourceId})).id);
    return {sync:run.product?.deep?.stages.find(stage=>stage.id==='sync'),files:(await runtime.files(run.id))?.rows};
  };
  try {
    const first=await next();
    expect(first.sync).toMatchObject({status:'partial',imported:1,failed:1});
    expect(first.sync?.detail).toContain('broken.md');
    expect(first.sync?.detail).toContain('空字节');
    writeFileSync(broken,'# 恢复页\n\n空字节已修复。');
    const second=await next();
    expect(second.sync).toMatchObject({status:'completed',imported:1,failed:0});
    expect(second.files).toHaveLength(1);
    expect((await engine.getPage('broken',{sourceId}))?.compiled_truth).toContain('空字节已修复');
    const third=await next();
    expect(third.sync).toMatchObject({status:'completed',imported:0,failed:0});
    expect(third.files).toHaveLength(0);
  } finally { await runtime.close(); }
},300000);

test('外部会话事实与页面事实并存，真正旧数据只保护对应页面和来源',async()=>{
  const {runExtractFacts}=await import('../src/core/cycle/extract-facts.ts');
  const sourceId='fact-scope';
  const fence=['# 事实','## Facts','<!--- gbrain:facts:begin -->','| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |','|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|','| 1 | 页面证据 | fact | 1.0 | world | high | 2026-01-01 |  | doc |  |','<!--- gbrain:facts:end -->'].join('\n');
  for(const id of [sourceId,'fact-other']){
    await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}'::jsonb)",[id]);
    for(const slug of ['safe','legacy'])await engine.putPage(slug,{type:'person',title:slug,compiled_truth:fence},{sourceId:id});
  }
  const seed=(id:string,slug:string,source:string,n:number)=>engine.executeRaw("INSERT INTO facts(source_id,entity_slug,fact,kind,valid_from,source) VALUES($1,$2,$3,'fact',now(),$4)",[id,slug,'原始事实'+n,source]);
  for(let i=0;i<7;i++)await seed(sourceId,'safe',['PMBrain 外部会话 / Hook','PMBrain 外部会话 / MCP','PMBrain 知识助手 / session / message'][i%3]!,i);
  await seed('fact-other','safe','legacy-import',9);
  const first=await runExtractFacts(engine,{sourceId,slugs:['safe']});
  expect(first.guardTriggered).toBe(false);
  expect(first.factsInserted).toBe(1);
  await seed(sourceId,'legacy','legacy-import',10);
  const second=await runExtractFacts(engine,{sourceId,slugs:['safe','legacy']});
  expect(second.legacyRowsPending).toBe(1);
  expect(second.factsInserted).toBe(1);
  expect((await runExtractFacts(engine,{sourceId,slugs:[]})).guardTriggered).toBe(false);
  const rows=await engine.executeRaw<{row_num:number|null;entity_slug:string}>('SELECT row_num,entity_slug FROM facts WHERE source_id=$1',[sourceId]);
  expect(rows.filter(r=>r.row_num===null)).toHaveLength(8);
  expect(rows.filter(r=>r.row_num!=null).map(r=>r.entity_slug)).toEqual(['safe']);
},120000);

test('关联跨批处理本轮全量候选，保持私有资料隔离和二次幂等',async()=>{
  const sourceId='deep-multiple';
  const dir=join(home,sourceId);mkdirSync(dir);
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}'::jsonb)",[sourceId,dir]);
  await engine.transaction(async tx=>{
    for(let i=0;i<67;i++)await tx.putPage('note-'+i,{title:'测试'+i,type:'note',compiled_truth:i===65?'正文 [[note-0]]':i===64?'正文\n<!--- gbrain:facts:begin -->':'正文 '+i,frontmatter:i===66?{visibility:'private'}:{}},{sourceId});
  });
  const prioritySlugs=Array.from({length:35},(_,i)=>'note-'+i);
  const plan=await planDeepRelations(engine,sourceId,prioritySlugs,'all');
  expect(plan.pending).toBe(66);
  expect(new Set(plan.slugs).size).toBe(66);
  expect(plan.slugs).not.toContain('note-66');
  const report=await runCycle(engine,{brainDir:dir,sourceId,phases:['fence_repair','content_repair','extract','extract_facts'],changedSlugs:plan.slugs,roundWork:{prioritySlugs,relationPending:plan.pending},includeHistoricalMarkdownCatchUp:true,includeByMention:true,includeNer:true});
  for(const name of ['fence_repair','content_repair'])expect(report.phases.find(p=>p.phase===name)?.details.scanned).toBe(66);
  expect(report.phases.find(p=>p.phase==='extract')?.details).toMatchObject({round_remaining:0,round_fresh_processed:35,round_older_processed:31});
  expect((await engine.getLinks('note-65',{sourceId})).length).toBeGreaterThan(0);
  expect(report.phases.find(p=>p.phase==='extract_facts')?.details.warnings).toEqual([expect.stringContaining('note-64')]);
  expect((await planDeepRelations(engine,sourceId,prioritySlugs,'all')).pending).toBe(0);
},180000);

test('长期知识单页总超时先交接其他页，末尾限一次补试，仍失败不盖章',async()=>{
  for(const recover of [true,false]){
    const sourceId='deep-timeout-'+recover;
    await engine.executeRaw('INSERT INTO sources(id,name) VALUES ($1,$1)',[sourceId]);
    const slugs=['slow','normal'];
    for(const slug of slugs)await engine.putPage(slug,{type:'note',title:slug,compiled_truth:slug+'原文用于验证超时隔离。'.repeat(80)},{sourceId});
    const calls:string[]=[];
    const report=await runPhaseExtractAtoms(engine,{sourceId,_transcripts:[],reuseDuplicateSources:true,requireSourceQuotes:true,
      roundWork:{prioritySlugs:slugs,atomPlan:slugs},_chat:async request=>{
        const slow=String(request.messages.at(-1)?.content).startsWith('Source: slow');
        calls.push(slow?'slow':'normal');
        if(slow&&(!recover||calls.length===1))throw new ChatRequestTimeout('total',300000);
        return {text:'{"atoms":[]}',blocks:[],stopReason:'end',usage:{input_tokens:10,output_tokens:1,cache_read_tokens:0,cache_creation_tokens:0},model:'custom-openai:isolated-capture',providerId:'custom-openai'};
      }});
    expect(calls).toEqual(['slow','normal','slow']);
    expect(report.details).toMatchObject({pages_processed:recover?2:1,round_remaining:recover?0:1,pages_held:0});
    expect(report.details.failures).toHaveLength(recover?0:1);
    expect(report.status).toBe(recover?'ok':'warn');
    const rows=await engine.executeRaw("SELECT slug FROM pages WHERE source_id=$1 AND frontmatter ? 'atoms_scan_hash' ORDER BY slug",[sourceId]);
    expect(rows.map(r=>r.slug)).toEqual(recover?['normal','slow']:['normal']);
  }
},120000);

test('概念综合复现37组含16个缓存，跨过10个后继续，回执与关联可重读',async()=>{
  const {runPhaseSynthesizeConcepts}=await import('../src/core/cycle/synthesize-concepts');
  const sourceId='deep-concepts-round';
  await engine.executeRaw('INSERT INTO sources(id,name) VALUES ($1,$1)',[sourceId]);
  const seed=async(n:number)=>engine.transaction(async tx=>{
    for(let i=0;i<5;i++)await tx.putPage('atoms/item-'+i,{type:'atom',title:'证据'+i,compiled_truth:'概念综合的独立验收依据'+i,frontmatter:{concepts:Array.from({length:n},(_,j)=>'theme-'+j)}},{sourceId});
  });
  let calls=0;
  const chat=async()=>({text:'隔离概念综合正文 '+(++calls),blocks:[],stopReason:'end' as const,usage:{input_tokens:20,output_tokens:10,cache_creation_tokens:0,cache_read_tokens:0},model:'custom-openai:isolated-capture',providerId:'custom-openai'});
  const run=(deadlineAtMs=Infinity)=>runPhaseSynthesizeConcepts(engine,{sourceId,_chat:chat,roundWork:{prioritySlugs:[],deadlineAtMs}});
  await seed(16);
  expect((await runPhaseSynthesizeConcepts(engine,{sourceId,_chat:chat})).details.concepts_written).toBe(16);
  const cached=await run();
  expect(cached.details).toMatchObject({concepts_cached:16,concepts_written:0,round_remaining:0});
  expect(calls).toBe(16);
  await seed(37);
  const result=await run();
  expect(result.details).toMatchObject({groups_found:37,concepts_cached:16,concepts_written:21,concepts_remaining:0,round_remaining:0});
  expect(result.status).toBe('ok');
  expect(calls).toBe(37);
  const again=await run();
  expect(again.details).toMatchObject({concepts_cached:37,concepts_written:0,round_remaining:0});
  expect(calls).toBe(37);
  const [saved]=await engine.executeRaw("SELECT count(DISTINCT p.id)::int AS pages,count(*)::int AS links FROM pages p JOIN links l ON l.from_page_id=p.id WHERE p.source_id=$1 AND p.type='concept' AND l.link_type='synthesized_from'",[sourceId]);
  expect(saved).toEqual({pages:37,links:185});
  const stopped=await run(0);
  expect(stopped.status).toBe('warn');
  expect(stopped.details).toMatchObject({round_time_reached:true,round_remaining:37,concepts_remaining:37,concepts_unexamined:37});
  expect(calls).toBe(37);
  await seed(39);
  const failed=await runPhaseSynthesizeConcepts(engine,{sourceId,roundWork:{prioritySlugs:[]},_chat:async()=>{if(calls===37){calls++;throw Error('provider budget response invalid')}return chat();}});
  expect(failed.details).toMatchObject({concepts_cached:37,concepts_written:1,round_remaining:1,concepts_remaining:1,concepts_budget_deferred:0});
  expect(failed.status).toBe('warn');
  expect((await run()).details).toMatchObject({concepts_written:1,concepts_cached:38,round_remaining:0});
  expect(calls).toBe(40);
  await engine.setConfig('cycle.synthesize_concepts.budget_usd','0.0000001');
  try {
    await seed(41);
    const limited=await run();
    expect(limited.status).toBe('warn');
    expect(limited.details).toMatchObject({concepts_cached:39,concepts_written:0,concepts_budget_deferred:2,concepts_remaining:2,round_remaining:2});
    expect(calls).toBe(40);
  } finally {await engine.unsetConfig('cycle.synthesize_concepts.budget_usd');}
  expect((await run()).details).toMatchObject({concepts_cached:39,concepts_written:2,round_remaining:0});
  expect(calls).toBe(42);
  await engine.putPage('atoms/unique',{type:'atom',title:'单份证据',compiled_truth:'同一个知识点只有一票',frontmatter:{concepts:['分批综合','分批-综合','分批综合']}},{sourceId});
  const single=await run();
  expect(single.details).toMatchObject({groups_found:41,concepts_cached:41,concepts_written:0});
  expect(await engine.getPage('concepts/分批综合',{sourceId})).toBeNull();
},180000);

test('完成检查区分只有出链和无连接，证据关系重提取、补链及复跑均保留来源边界',async()=>{
  const {prepareLinkReconciliation}=await import('../src/core/link-reconciliation');
  const sourceId='review-graph';
  await engine.executeRaw("INSERT INTO sources(id,name) VALUES ($1,$1)",[sourceId]);
  const put=async(slug:string,type:string,body:string,frontmatter={})=>engine.putPage(slug,{type,title:slug,compiled_truth:body,frontmatter},{sourceId});
  const origin=await put('notes/origin','note','甲项目完成验收。');
  const meta={source_slug:origin.slug,source_hash:origin.content_hash!.slice(0,16),source_quote:'甲项目完成验收。',source_quote_verified:true,dream_generated:true};
  await put('atoms/current','atom','验收依据',meta);
  await put('atoms/old','atom','无效旧证据',{...meta,source_hash:'0000000000000000'});
  await put('atoms/private','atom','个人证据',{...meta,private:true});
  await put('atoms/false','atom','错误引用',{...meta,source_quote:'原文没有此句'});
  for(const name of ['out','in','alone','self'])await put('notes/'+name,'note',name);
  await engine.addLinksBatch([['notes/out','notes/in'],['notes/self','notes/self'],['atoms/current',origin.slug],[origin.slug,'atoms/current']].map(([from,to],i)=>({
    from_slug:from!,to_slug:to!,from_source_id:sourceId,to_source_id:sourceId,link_type:i<2?'mentions':i===2?'derives_from':'evidence_of',
    link_source:i<2?'manual':'frontmatter',...(i>=2?{origin_slug:'atoms/current',origin_source_id:sourceId,origin_field:'source_slug'}:{})
  })));
  const reconcile=await prepareLinkReconciliation(engine);
  await reconcile('atoms/current',sourceId);
  const edges=()=>engine.executeRaw("SELECT l.id FROM links l JOIN pages p ON p.id=l.origin_page_id WHERE p.source_id=$1 AND l.origin_field='source_slug'",[sourceId]);
  expect(await edges()).toHaveLength(2);
  await engine.executeRaw("DELETE FROM links WHERE origin_page_id IN (SELECT id FROM pages WHERE source_id=$1 AND slug='atoms/current')",[sourceId]);
  const phase=async()=> (await runCycle(engine,{sourceId,brainDir:null,phases:['orphans']})).phases.find(p=>p.phase==='orphans')!;
  expect((await phase()).details).toMatchObject({total_pages:9,total_linkable:5,total_orphans:4,isolated_pages:3,outgoing_only:1,excluded_isolated:4});
  expect(await edges()).toHaveLength(0);
  const {repairVerifiedOrigins}=await import('../src/core/pmbrain-adapters/verified-origins');
  expect(await repairVerifiedOrigins(engine,sourceId)).toBe(2);
  expect(await repairVerifiedOrigins(engine,sourceId)).toBe(0);
  await reconcile('atoms/current',sourceId);
  expect(await edges()).toHaveLength(2);
  expect((await phase()).details).toMatchObject({total_orphans:3,isolated_pages:2,outgoing_only:1,excluded_isolated:3});
  const {createHash}=await import('node:crypto');
  const hash=(v:string)=>createHash('sha256').update(v).digest('hex');
  const line='甲项目完成验收。[Source: notes/origin]';
  const proof={line:hash(line),bodyHash:hash(origin.compiled_truth),sourceId,slug:origin.slug,pageId:String(origin.id)};
  const project=await put('projects/check','project',line,{pmbrain_ingest_provenance:[proof]});
  await put('projects/stale','project',line,{pmbrain_ingest_provenance:[{...proof,bodyHash:hash('旧版')}]});
  await put('projects/boundary','project',line,{pmbrain_ingest_provenance:[{...proof,sourceId:'default'}]});
  expect(await repairVerifiedOrigins(engine,sourceId,{allow:new Set()})).toBe(0);
  expect(await repairVerifiedOrigins(engine,sourceId,{allow:new Set([project.id+':'+origin.id])})).toBe(2);
  expect(await repairVerifiedOrigins(engine,sourceId)).toBe(0);
  expect((await engine.getPage(project.slug,{sourceId}))?.compiled_truth).toBe(line);
  expect(await engine.executeRaw("SELECT l.id FROM links l JOIN pages p ON p.id=l.origin_page_id WHERE p.source_id=$1 AND l.origin_field LIKE 'ingest:%'",[sourceId])).toHaveLength(2);
},120000);

test('分段知识点按窗口回执恢复，过期、错位、假后缀与私有证据不补，不冒充全文完成',async()=>{
  const {repairVerifiedOrigins}=await import('../src/core/pmbrain-adapters/verified-origins');
  const {runPhaseSynthesizeConcepts}=await import('../src/core/cycle/synthesize-concepts');
  const {atomTextHash16}=await import('../src/core/cycle/extract-atoms-window');
  const fc=(await import('fast-check')).default;
  const sourceId='window-proof';
  await engine.executeRaw('INSERT INTO sources(id,name) VALUES ($1,$1)',[sourceId]);
  const starts=fc.sample(fc.integer({min:1,max:40}),{seed:1661,numRuns:4});
  for(const [i,start] of [0,...starts].entries()){
    const slug='notes/item-'+i,quote='依据😀'+i,body='甲'.repeat(start)+quote+'待继续';
    const end=start+quote.length;
    const page=await engine.putPage(slug,{type:'note',title:slug,compiled_truth:body,frontmatter:{}},{sourceId});
    const h=page.content_hash!.slice(0,16);
    await engine.executeRaw(`UPDATE pages SET frontmatter=jsonb_build_object('atoms_read_chars',$1::int,'atoms_read_prefix_hash',$2::text,'atoms_window_hash',$3::text) WHERE id=$4`,[end,atomTextHash16(body.slice(0,end)),h,page.id]);
    const meta={dream_generated:true,source_slug:slug,source_hash:h+':w'+start,source_quote_verified:true,source_quote:quote,source_quote_offset:[start,end],concepts:['窗口证据']};
    for(const [k,changes] of [{},{source_hash:h+':w-1'},{source_hash:h+':w'+(start+1)},{source_quote_offset:[start,end+1]},{private:true},{source_hash:'aaaaaaaaaaaaaaaa:w0'}].entries())
      await engine.putPage('atoms/proof-'+i+'-'+k,{type:'atom',title:'证据'+i,compiled_truth:'证据'+i,frontmatter:{...meta,...changes}},{sourceId});
  }
  expect(await repairVerifiedOrigins(engine,sourceId)).toBe(10);
  expect(await repairVerifiedOrigins(engine,sourceId)).toBe(0);
  const rows=await engine.executeRaw("SELECT slug FROM pages WHERE source_id=$1 AND frontmatter ? 'atoms_scan_hash'",[sourceId]);
  expect(rows).toHaveLength(0);
  const run=await runPhaseSynthesizeConcepts(engine,{sourceId,dryRun:true});
  expect(run.details.groups_found).toBe(1);
  const links=await engine.executeRaw("SELECT p.slug FROM links l JOIN pages p ON p.id=l.from_page_id WHERE p.source_id=$1 AND l.link_type='derives_from' ORDER BY p.slug",[sourceId]);
  expect(links.map(x=>x.slug)).toEqual([0,1,2,3,4].map(i=>'atoms/proof-'+i+'-0'));
},120000);

test('历史核验：原文尾部变化只恢复逐字匹配的完整证据块，缺失和过期证据不激活',async()=>{
  const {repairVerifiedOrigins}=await import('../src/core/pmbrain-adapters/verified-origins');
  const {createHash}=await import('node:crypto');
  const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
  const sourceId='review-recheck';
  await engine.executeRaw('INSERT INTO sources(id,name) VALUES ($1,$1)',[sourceId]);
  const fc=(await import('fast-check')).default;
  const extras=fc.sample(fc.constantFrom('追加','😀','文档更新','版本B'),{seed:166201,numRuns:8});
  const fact='甲项目已经按计划完成首次验收。',chunk=(fact+'\n').padEnd(8000,'甲');
  const original=await engine.putPage('notes/source',{type:'note',title:'来源',compiled_truth:chunk+extras.join(''),frontmatter:{}},{sourceId});
  for(const [i,value] of [fact,'甲项目已经完成全部验收。',fact,fact,...extras.map(text=>fact+text)].entries()){
    const line=value+' [Source: notes/source]';
    const proof={sourceId,slug:original.slug,pageId:String(original.id),bodyHash:hash(chunk+'旧内容'),chunkHash:hash(i===2?'改变':chunk),line:hash(line)};
    await engine.putPage('projects/r'+i,{type:i===0?'concept':'project',title:'验收',compiled_truth:line,frontmatter:{private:i===3,pmbrain_ingest_provenance:[proof]}},{sourceId});
  }
  let pending=0;
  expect(await repairVerifiedOrigins(engine,sourceId,{deadlineAtMs:0,onPending:n=>pending=n})).toBe(0);
  expect(pending).toBeGreaterThan(0);
  expect(await repairVerifiedOrigins(engine,sourceId)).toBe(2);
  expect(await repairVerifiedOrigins(engine,sourceId)).toBe(0);
  expect((await engine.getLinks('projects/r0',{sourceId})).length).toBe(1);
  expect((await engine.getPage('projects/r0',{sourceId}))!.frontmatter.pmbrain_ingest_provenance).toMatchObject([{bodyHash:hash(original.compiled_truth)}]);
},120000);

test('历史核验：笔记与识图正文即使显式链接已扫描也要检查缺失的提及回执',async()=>{
  const sourceId='review-history';
  await engine.executeRaw('INSERT INTO sources(id,name) VALUES ($1,$1)',[sourceId]);
  for(const [i,type] of ['note','image','image','note','note'].entries()){
    await engine.putPage('youdao/n'+i,{type:type as 'note'|'image',title:'历史',compiled_truth:i===4?'':'甲项目已经按计划完成首次验收。',frontmatter:{private:i===3,document_ocr_deferred:i===2}},{sourceId});
  }
  await engine.executeRaw("UPDATE pages SET links_extracted_at=now()+interval '1 day' WHERE source_id=$1",[sourceId]);
  expect((await planDeepRelations(engine,sourceId,[],'all')).slugs.sort()).toEqual(['youdao/n0','youdao/n1']);
  const dir=join(home,sourceId);mkdirSync(dir);
  for(const prioritySlugs of [[],['youdao/n0'],['youdao/n1','youdao/n0']]){
    await engine.executeRaw('UPDATE page_mention_state SET mention_revision=NULL WHERE source_id=$1',[sourceId]);
    const plan=await planDeepRelations(engine,sourceId,prioritySlugs,'all');
    const report=await runCycle(engine,{brainDir:dir,sourceId,phases:['extract'],changedSlugs:plan.slugs,roundWork:{prioritySlugs,relationPending:plan.pending},includeHistoricalMarkdownCatchUp:true,includeByMention:true,includeNer:true});
    expect(report.phases.find(p=>p.phase==='extract')?.details).toMatchObject({round_remaining:0,round_fresh_processed:prioritySlugs.length,round_older_processed:2-prioritySlugs.length});
  }
  expect((await planDeepRelations(engine,sourceId,[],'all')).pending).toBe(0);
},120000);

test('历史核验：末段向量发现同库候选、排除私有和重复分块，不能直接建链',async()=>{
  const {storedEntityNeighbors}=await import('../src/core/cycle/capture-entities');
  const sourceId='review-vectors';
  await engine.executeRaw('INSERT INTO sources(id,name) VALUES ($1,$1)',[sourceId]);
  const [info]=await engine.executeRaw<{dims:number}>("SELECT atttypmod AS dims FROM pg_attribute WHERE attrelid='content_chunks'::regclass AND attname='embedding'");
  const vector=(index:number)=>new Float32Array(Array.from({length:info.dims},(_,i)=>i===index?1:0));
  const ids:number[]=[];
  for(const [i,type] of ['note','project','project'].entries()){
    const slug='vector-'+i;
    const page=await engine.putPage(slug,{type,title:slug,compiled_truth:'证据文字',frontmatter:{private:i===2}},{sourceId});
    ids.push(page.id);
    await engine.upsertChunks(slug,[0,1,2,3].map(k=>({chunk_index:k,chunk_text:'证据'+k,chunk_source:'compiled_truth' as const,model:'isolated',embedding:vector(i===0?k:3)})),{sourceId});
  }
  expect(await storedEntityNeighbors(engine,ids[0],sourceId,['project'])).toEqual([{slug:'vector-1',source_id:sourceId}]);
  expect(await engine.getLinks('vector-0',{sourceId})).toHaveLength(0);
},120000);

test('历史核验：识图扫描识别缺路径旧图，已完成、文件已变化和私有图片不误重试',async()=>{
  const {findStaleOcrPaths}=await import('../src/commands/sync');
  const {hashOcrSource,OCR_RECEIPT_VERSION,OCR_PROMPT_VERSION}=await import('../src/core/ocr');
  const sourceId='review-ocr',root=join(home,'review-ocr');
  await engine.executeRaw('INSERT INTO sources(id,name) VALUES ($1,$1)',[sourceId]);
  mkdirSync(root,{recursive:true});
  execFileSync('git',['init','-q'],{cwd:root});
  const data=Buffer.from('isolated'),digest=hashOcrSource(data);
  for(let i=0;i<6;i++){
    const path='Test'+i+'.png';
    writeFileSync(join(root,path),i===4?'changed':data);
    const receipt={version:OCR_RECEIPT_VERSION,promptVersion:OCR_PROMPT_VERSION,sourceHash:digest,model:'isolated',status:i===1?'complete':i===2?'partial':'skipped',failed:i===2?1:0};
    await engine.putPage(path.toLowerCase(),{type:'image',title:path,compiled_truth:'',source_path:i===2?path:null,content_hash:digest,frontmatter:{ocr_receipt:receipt,private:i===3}},{sourceId});
  }
  execFileSync('git',['add','.'],{cwd:root});
  const {readHistoryCoverage}=await import('../src/core/pmbrain-adapters/verified-origins');
  expect(await readHistoryCoverage(engine,sourceId)).toMatchObject({history_images:5,image_ocr_pending:4});
  const check=()=>findStaleOcrPaths(engine,root,sourceId,'isolated',{added:[],modified:['Test5.png'],deleted:[],renamed:[]});
  expect((await check()).sort()).toEqual(['Test0.png','Test2.png']);
  const {loadQuickScanFingerprints,quickScanManifestKey}=await import('../src/product/tasks/quick-scan-index');
  const files=Array.from({length:4},(_,i)=>'Test'+i+'.png');
  const keys=files.map(name=>quickScanManifestKey(sourceId,root,name));
  for (const [i,key] of keys.entries()) await engine.setConfig(key,JSON.stringify({hash:digest,fingerprint:'fixture',slug:files[i]!.toLowerCase(),pageHash:digest,chunks:0,chunkHash:'d41d8cd98f00b204e9800998ecf8427e'}));
  for (const model of [undefined,'isolated','changed']) {
    const plan=await loadQuickScanFingerprints(engine,sourceId,root,root,files.map(name=>join(root,name)),model);
    expect(keys.map(key=>!!plan.get(key)?.refreshOcrReceipt)).toEqual([!!model,model==='changed',!!model,false]);
  }
},120000);

test('综合完成后本轮即提取摘要中的明确双链，断点恢复、重复执行、失效目标不误连',async()=>{
  const sourceId='deep-summary-proof', dir=join(home,sourceId);
  mkdirSync(dir);
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}'::jsonb)",[sourceId,dir]);
  for(const i of [0,1,2,3,4,5,6,7]){
    await engine.putPage('conversations/test-'+i,{title:'材料 '+i,type:'conversation',compiled_truth:'测试对话 '+i},{sourceId});
  }
  for(const size of [8,1,0]){
    const slug='dream-cycle-summaries/2026-12-2'+size;
    const targets=Array.from({length:size},(_,i)=>'conversations/test-'+i);
    await engine.putPage(slug,{type:'note',title:'Dream cycle',compiled_truth:[...targets,'missing-proof','missing-proof'].map(t=>'- [['+t+']]').join('\n'),frontmatter:{dream_generated:true}},{sourceId});
    for(let pass=0;pass<2;pass++){
      await runCycle(engine,{brainDir:dir,sourceId,phases:['synthesize','extract'],completedPhases:[{
        phase:'synthesize',status:'ok',summary:'',duration_ms:1,details:{summary_slug:slug,summary_written:true,written_slugs:targets}
      }],changedSlugs:[],roundWork:{prioritySlugs:[],relationPending:0},includeHistoricalMarkdownCatchUp:true});
      const rows=await engine.executeRaw<{slug:string}>('SELECT t.slug FROM links l JOIN pages f ON f.id=l.from_page_id JOIN pages t ON t.id=l.to_page_id WHERE f.slug=$1 AND f.source_id=$2 AND t.source_id=$2 ORDER BY t.slug',[slug,sourceId]);
      expect(rows.map(x=>x.slug)).toEqual(targets);
    }
  }
},120000);

test('第五阶段写入后的项目只按本批当前出处修复，旧版、私有、跨库和无关项目不补链',async()=>{
  const {repairCaptureRelations}=await import('../src/core/cycle/capture-entities');
  const {createHash}=await import('node:crypto');
  const hash=(v:string)=>createHash('sha256').update(v).digest('hex');
  const sourceId='capture-current-proof';
  await engine.executeRaw('INSERT INTO sources(id,name) VALUES ($1,$1)',[sourceId]);
  const origin=await engine.putPage('历史资料/演练纪要',{type:'note',title:'材料',compiled_truth:'原始资料完成了演练。'},{sourceId});
  const line='完成了演练。[Source: 历史资料/演练纪要]';
  const proof={sourceId,pageId:String(origin.id),slug:origin.slug,bodyHash:hash(origin.compiled_truth),line:hash(line)};
  const refs=[];
  for(const [i,patch] of [{},{bodyHash:hash('过期')},{line:hash('过期')},{sourceId:'default'},{pageId:'-1'},{},{}].entries()){
    const slug='projects/target-'+i;
    await engine.putPage(slug,{type:'project',title:'未出现名称'+i,compiled_truth:line,frontmatter:{private:i===5,pmbrain_ingest_provenance:[{...proof,...patch}]}},{sourceId});
    if(i!==6)refs.push({slug,sourceId});
  }
  const edges=()=>engine.executeRaw('SELECT f.slug AS f,t.slug AS t FROM links l JOIN pages f ON f.id=l.from_page_id JOIN pages t ON t.id=l.to_page_id WHERE (f.source_id=$1 OR t.source_id=$1) AND l.link_source=\'manual\' ORDER BY f.slug COLLATE "C"',[sourceId]);
  for(let repeat=0;repeat<2;repeat++){
    await repairCaptureRelations(engine,{sourceId,roundWork:{prioritySlugs:[]}},refs);
    expect(await edges()).toEqual([{f:origin.slug,t:refs[0]!.slug},{f:refs[0]!.slug,t:origin.slug}].sort((a,b)=>a.f<b.f?-1:1));
  }
},120000);

test('Dream2 基线 28811：概念证据与未变化复跑', async () => {
  const {runPhaseSynthesizeConcepts}=await import('../src/core/cycle/synthesize-concepts');
  const sourceId='dream2-baseline';
  const n=process.env.PMBRAIN_DREAM_BENCH==='1'?1800:90;
  await engine.executeRaw('INSERT INTO sources(id,name) VALUES ($1,$1)',[sourceId]);
  await engine.executeRaw(`INSERT INTO pages(source_id,slug,type,title,compiled_truth,content_hash)
    SELECT $1,'notes/doc-'||i,'note','资料'||i,repeat('原文证据',80),md5(i::text) FROM generate_series(1,$2::int) i`,[sourceId,n]);
  await engine.executeRaw(`INSERT INTO pages(source_id,slug,type,title,compiled_truth,frontmatter)
    SELECT $1,'atoms/item-'||i,'atom','证据'||i,repeat('可核验事实',50),
    jsonb_build_object('source_slug','notes/doc-'||i,'source_hash',CASE WHEN i%10=1 THEN 'stale' ELSE left(md5(i::text),16) END,
      'private',i%10=2,'concepts',CASE WHEN i%10=3 THEN '[]'::jsonb ELSE jsonb_build_array('theme-'||(i%10)) END)
    FROM generate_series(1,$2::int) i`,[sourceId,n]);
  let calls=0;
  const chat=async()=>({text:'隔离验证',blocks:[],stopReason:'end' as const,usage:{input_tokens:20,output_tokens:10,cache_creation_tokens:0,cache_read_tokens:0},model:'custom-openai:isolated-capture',providerId:'custom-openai'});
  const times:number[]=[];
  for(let i=0;i<(n>100?6:2);i++){
    const start=performance.now();
    const result=await runPhaseSynthesizeConcepts(engine,{sourceId,_chat:async()=>{calls++;return chat();},roundWork:{prioritySlugs:[]}});
    times.push(Math.round(performance.now()-start));
    expect(result.details).toMatchObject({groups_found:7,concepts_written:i?0:7,concepts_cached:i?7:0});
    expect(calls).toBe(7);
  }
  const rows=await engine.executeRaw<{slug:string}>(`SELECT slug FROM pages WHERE source_id=$1 AND type='concept' ORDER BY slug`,[sourceId]);
  expect(rows.map(row=>row.slug)).toEqual([0,4,5,6,7,8,9].map(i=>'concepts/theme-'+i));
  const evidence=await engine.executeRaw<{slug:string;hash:string}>(`SELECT slug,frontmatter->>'pmbrain_concept_members_hash' AS hash FROM pages WHERE source_id=$1 AND type='concept' ORDER BY slug`,[sourceId]);
  const {createHash}=await import('node:crypto');
  const digest=createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
  console.log('DREAM2_BASELINE',JSON.stringify({n,calls,times,digest}));
  const page=await engine.getPage('concepts/theme-4',{sourceId});
  const cited=(page!.frontmatter.derives_from as {slug:string}[])[0]!.slug;
  await engine.executeRaw("UPDATE pages SET compiled_truth=compiled_truth||'新增事实' WHERE source_id=$1 AND slug=$2",[sourceId,cited]);
  const revised=await runPhaseSynthesizeConcepts(engine,{sourceId,_chat:async()=>{calls++;return chat();},roundWork:{prioritySlugs:[]}});
  expect(revised.details).toMatchObject({concepts_written:1,concepts_cached:6});
  expect(calls).toBe(8);
},180000);

test('Dream2 旧版引用换序不重付，失效、跨库与正文变化不能沿用',async()=>{
  const {runPhaseSynthesizeConcepts}=await import('../src/core/cycle/synthesize-concepts');
  const sourceId='dream2-legacy-order';
  await engine.executeRaw('INSERT INTO sources(id,name) VALUES ($1,$1)',[sourceId]);
  let calls=0;
  const chat=async()=>({text:'概念综合 '+(++calls),blocks:[],stopReason:'end' as const,usage:{input_tokens:20,output_tokens:10,cache_creation_tokens:0,cache_read_tokens:0},model:'custom-openai:isolated-capture',providerId:'custom-openai'});
  const atoms=Array.from({length:16},(_,i)=>({source_id:sourceId,slug:'atoms/a'+i,title:'证据'+i,body:'原始资料'+i,concept_refs:['legacy-test']}));
  const run=(_atoms:typeof atoms)=>runPhaseSynthesizeConcepts(engine,{sourceId,_atoms,_chat:chat});
  await run([...atoms].reverse());
  for(const shift of [0,1,2,3,5,8]){
    const next=await run([...atoms.slice(shift),...atoms.slice(0,shift)]);
    expect(next.details.concepts_cached).toBe(1);
  }
  expect(calls).toBe(1);
  atoms[15]!.body+='有变化';
  expect((await run(atoms)).details.concepts_written).toBe(1);
  expect(calls).toBe(2);
  const prior=(await engine.getPage('concepts/legacy-test',{sourceId}))!.frontmatter.derives_from as {slug:string}[];
  const changed=atoms.find(a=>a.slug===prior[0]!.slug)!;
  changed.source_id='default';
  expect((await run(atoms)).details.concepts_written).toBe(1);
  expect(calls).toBe(3);
},60000);

test('Dream2 费用只在实际进入实体阶段时重算，跳过和恢复不读取历史账单',async()=>{
  const {runCycle}=await import('../src/core/cycle');
  const sourceId='dream2-phase-plan';
  await engine.executeRaw('INSERT INTO sources(id,name) VALUES ($1,$1)',[sourceId]);
  let reads=0;
  const prepareEntityBudget=async()=>({costCapCny:++reads});
  for(const active of [false,true])for(const restored of [false,true]){
    reads=0;
    const result=await runCycle(engine,{sourceId,brainDir:home,dryRun:true,phases:['capture_entities','orphans'],
      phaseWindow:active?['capture_entities']:['orphans'],prepareEntityBudget,
      completedPhases:restored?[{phase:'capture_entities',status:'ok',duration_ms:1,summary:'已完成',details:{}}]:[]});
    expect(result.status).not.toBe('failed');
    expect(reads).toBe(active&&!restored?1:0);
  }
},60000);

test('Dream3 原文理解只传递同库已提交引文，保留原文、双向证据和全分块验收',async()=>{
  const {RoundEvidence}=await import('../src/core/pmbrain-adapters/round-evidence');
  const {runPhaseExtractAtoms}=await import('../src/core/cycle/extract-atoms');
  const {runPhaseCaptureEntities}=await import('../src/core/cycle/capture-entities');
  for (const shared of [false,true]) {
  const sourceId=shared?'dream3-quality':'dream3-control';
  await engine.executeRaw('INSERT INTO sources(id,name) VALUES ($1,$1)',[sourceId]);
  const quote='明川项目由林宁负责验收。';
  const body=quote+'项目评审后决定，先保存原始验收材料，再由使用部门交叉核对，避免只看指标就宣布成功。'.repeat(32);
  const slug='notes/meeting';
  await engine.putPage(slug,{type:'note',title:'项目会议',compiled_truth:body},{sourceId});
  const evidence=new RoundEvidence();
  const roundWork={prioritySlugs:[slug],evidence:shared?evidence:undefined};
  let calls=0;
  const extracted=await runPhaseExtractAtoms(engine,{sourceId,roundWork,_transcripts:[],reuseDuplicateSources:true,requireSourceQuotes:true,
    _chat:async()=>({text:JSON.stringify([{title:'明川项目的验收责任',body:'林宁负责明川项目验收。',atom_type:'insight',source_quote:quote}]),blocks:[],stopReason:'end' as const,
      usage:{input_tokens:20,output_tokens:10,cache_creation_tokens:0,cache_read_tokens:0},model:'custom-openai:isolated-capture',providerId:'custom-openai'})});
  expect(extracted.status).toBe('ok');
  const links=async()=>engine.executeRaw<{link_type:string}>(`SELECT link_type FROM links l JOIN pages a ON a.id=l.from_page_id JOIN pages b ON b.id=l.to_page_id
    WHERE a.source_id=$1 AND b.source_id=$1 AND l.link_type IN ('derives_from','evidence_of') ORDER BY link_type`,[sourceId]);
  expect((await links()).map(x=>x.link_type)).toEqual(['derives_from','evidence_of']);
  const prompts:string[]=[];
  const capture=()=>runPhaseCaptureEntities(engine,{sourceId,roundWork,quickEntitiesOnly:true,budget:{ollama:true},handler:async ctx=>{
    calls++;prompts.push(String(ctx.data.prompt));
    return {ingest_verified:true,stop_reason:'end_turn',tokens:{in:1,out:1}};
  }});
  const first=await capture();
  expect(first.details).toMatchObject({planning_body_reads:shared?0:1,shared_source_pages:shared?1:0,shared_quote_count:shared?1:0,pages_processed:1});
  if(process.env.PMBRAIN_DREAM_BENCH==='1')console.log('DREAM2_EVIDENCE',JSON.stringify({shared,reads:first.details.planning_body_reads,quotes:first.details.shared_quote_count,links:(await links()).length,calls}));
  expect(prompts[0]).toContain(body);
  expect(prompts[0]?.includes('已核验引文')).toBe(shared);
  expect(prompts[0]).not.toContain('林宁负责明川项目验收。');
  expect((await capture()).details.pages_cached).toBe(1);
  expect(calls).toBe(1);
  expect(await links()).toHaveLength(2);
  expect((await engine.getPage(slug,{sourceId}))?.compiled_truth).toBe(body);
  await engine.putPage(slug,{type:'note',title:'更新会议',compiled_truth:'负责人待定。'+body.slice(quote.length)},{sourceId});
  expect((await capture()).details).toMatchObject({planning_body_reads:1,shared_source_pages:0,shared_quote_count:0});
  expect(prompts.at(-1)).not.toContain(quote);
  }
},120000);

test('Dream3 空队列同轮复查有时限，恢复任务与独立调用重新检查',async()=>{
  const {runCycle}=await import('../src/core/cycle');
  const scan=spyOn(MinionQueue.prototype,'reconcileOrphanedPrivateQueues');
  const check=(privateQueueRecovery?:{checkedAt?:number})=>runCycle(engine,{sourceId:'default',brainDir:null,phases:['orphans'],privateQueueRecovery});
  try {
    const round:{checkedAt?:number}={};
    await check(round);
    await check(round);
    expect(scan).toHaveBeenCalledTimes(1);
    round.checkedAt=performance.now()-31_000;
    await check(round);
    await check({});
    await check();
    expect(scan).toHaveBeenCalledTimes(4);
  } finally {scan.mockRestore();}
},60000);

test('Dream3 七阶段任务将已保存的验收依据交给实体识别',async()=>{
  const sourceId='round-real-entry';
  const repo=join(home,sourceId);
  mkdirSync(repo);
  const quote='明川项目由林宁负责验收。';
  writeFileSync(join(repo,'meeting.md'),'# 验收会议\n\n'+quote+'\n\n'+'项目评审后决定先保存原始验收材料，再由使用部门交叉核对，避免只看指标就宣布成功。'.repeat(32));
  await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES ($1,$1,$2)',[sourceId,repo]);
  const runtime=new ProductTaskRuntime(engine,{background:idleBackground});
  const seen:string[]=[];
  captureReply=messages=>{
    if(messages.includes('资料 slug: meeting')){
      seen.push(messages.includes('已核验引文')?'shared':'raw');
      return JSON.stringify({entities:[{slug:'projects/mingchuan',title:'明川项目',type:'project',facts:[quote]}],relations:[],no_entities:false});
    }
    if(messages.includes('source_quote')||messages.includes('quote_id')){
      seen.push('atom');
      return JSON.stringify({atoms:[{title:'验收责任分工',atom_type:'insight',body:'明川项目验收责任人是林宁。',source_quote:quote}]});
    }
    return JSON.stringify({entities:[],relations:[],no_entities:true});
  };
  try {
    await runtime.start();
    const run=await ended(runtime,(await runtime.submitDream({preset:'full',sourceId})).id);
    const rows=await engine.executeRaw('SELECT a.slug,l.link_type,b.slug AS target FROM links l JOIN pages a ON a.id=l.from_page_id JOIN pages b ON b.id=l.to_page_id WHERE a.source_id=$1 AND b.source_id=$1',[sourceId]);
    if(process.env.PMBRAIN_DREAM_BENCH==='1')console.log('DREAM2_ENTRY',JSON.stringify({seen,rows,stages:run.product?.deep?.stages.map(s=>[s.id,s.status,s.result])}));
    expect(run.product?.deep?.stages).toHaveLength(7);
    expect(run.product?.deep?.stages.every(s=>s.status==='completed')).toBe(true);
    expect(seen).toEqual(['atom','shared']);
    const atom=rows.find(row=>row.link_type==='evidence_of'&&row.slug==='meeting')?.target;
    expect(atom).toMatch(/^atoms\//);
    expect(rows.some(row=>row.link_type==='derives_from'&&row.slug===atom&&row.target==='meeting')).toBe(true);
    for (const [from,to] of [['projects/mingchuan','meeting'],['meeting','projects/mingchuan']]){
      expect(rows.some(row=>row.slug===from&&row.target===to&&row.link_type==='mentions')).toBe(true);
    }
  } finally {captureReply=undefined;await runtime.close();}
},180000);

test('Dream4 路径差集只返回同库缺件和新增，保留手工页面与重名文件',async()=>{
  const {syncPathDelta}=await import('../src/commands/sync');
  const sourceId='path-delta';
  await engine.executeRaw('INSERT INTO sources(id,name) VALUES ($1,$1)',[sourceId]);
  for(const id of [sourceId,'default'])for(const slug of ['keep','other','manual','old']) {
    await engine.putPage(slug,{type:'note',title:slug,compiled_truth:slug},{sourceId:id});
    if(slug!=='manual')await engine.executeRaw('UPDATE pages SET source_path=$1 WHERE source_id=$2 AND slug=$3',['笔记\\'+slug+'.md',id,slug]);
  }
  const files=['笔记/keep.md','笔记/other.md','笔记/old.md','新建/keep.md','笔记/OLD.md'];
  for(let mask=0;mask<32;mask++){
    const present=files.filter((_,i)=>mask&(1<<i));
    const delta=await syncPathDelta(engine,sourceId,new Set(present));
    expect(delta.added).toEqual(present.filter(path=>!files.slice(0,3).includes(path)));
    expect(delta.missing.map(row=>row.slug).sort()).toEqual(['keep','old','other'].filter(slug=>!present.includes('笔记/'+slug+'.md')));
  }
},60000);

test('Dream4 全部剩余文件未变时，真实删除仍要结算，后续空轮不重复改库',async()=>{
  const sourceId='dream4-missing';
  const repo=join(home,sourceId);
  mkdirSync(repo);
  for(const slug of ['keep','gone'])writeFileSync(join(repo,slug+'.md'),'# '+slug+'\n\n'+slug+' 这是隔离资料。');
  await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES ($1,$1,$2)',[sourceId,repo]);
  const runtime=new ProductTaskRuntime(engine,{background:idleBackground});
  await runtime.start();
  try{
    await ended(runtime,(await runtime.submitDream({preset:'quick',sourceId})).id);
    expect(await engine.getPage('gone',{sourceId})).toBeTruthy();
    unlinkSync(join(repo,'gone.md'));
    const run=async()=>ended(runtime,(await runtime.submitDream({preset:'full',sourceId})).id);
    const after=await run();
    expect(after.product?.deep?.scan.unchanged).toBe(1);
    expect(await engine.getPage('gone',{sourceId})).toBeFalsy();
    const read=()=>engine.executeRaw('SELECT slug,knowledge_revision FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY slug',[sourceId]);
    const before=await read();
    expect(before.map(row=>row.slug)).toContain('keep');
    const count=localRequests;
    const noop=await run();
    expect(noop.product?.deep?.stages).toHaveLength(7);
    expect(localRequests).toBe(count);
    expect(await read()).toEqual(before);
    expect((await runtime.files(noop.id))?.rows??[]).toHaveLength(0);
  }finally{await runtime.close();}
},180000);

test('内存保护在同步回执后释放线程，恢复后同一任务续跑且不重复导入',async()=>{
  const repo=join(home,'memory-pressure');mkdirSync(repo);
  writeFileSync(join(repo,'proof.md'),'# 断点验收\n\n保留这份已提交的原文。');
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES ('pressure-proof','内存保护验收',$1,'{}'::jsonb)",[repo]);
  let free=12*1024**3;
  const runtime=new ProductTaskRuntime(engine,{background:idleBackground,memoryBytes:()=>1024**3,availableMemoryBytes:()=>free,totalMemoryBytes:()=>32*1024**3,rssCheckIntervalMs:50});
  await runtime.start();
  try{
    const run=await runtime.submitDream({preset:'full',sourceId:'pressure-proof',maxPages:1});
    const id=Number(run.id.slice(5));
    const deadline=Date.now()+45000;
    let triggered=false;
    while(Date.now()<deadline){
      const [row]=await engine.executeRaw<any>("SELECT status,error_text,data->'task'->'input'->'checkpoint'->'phases'->'pressure-proof' AS phases FROM minion_jobs WHERE id=$1",[id]);
      if(!['active','waiting','delayed','waiting-children'].includes(row.status))throw Error(JSON.stringify(row).slice(0,300));
      if(row.status==='active'&&row.phases?.some((p:any)=>p.phase==='sync')&&(runtime as any).executions.has(id)){
        expect(runtime.canScheduleLibrarySync()).toBe(false);
        free=236*1024**2;
        (runtime as any).checkMemory();
        triggered=true;break;
      }
      await Bun.sleep(25);
    }
    expect(triggered).toBe(true);
    while(Date.now()<deadline&&(runtime as any).executions.size)await Bun.sleep(100);
    await Bun.sleep(500);
    const [held]=await engine.executeRaw<any>('SELECT status,lock_token,data FROM minion_jobs WHERE id=$1',[id]);
    expect(held.status).toBe('delayed');
    expect(held.lock_token).toBeNull();
    expect(held.data.task.input.checkpoint.phases['pressure-proof'].some((p:any)=>p.phase==='sync')).toBe(true);
    expect((runtime as any).idleMaintenanceThreads.length+(runtime as any).idleFileThreads.length).toBe(0);
    expect(runtime.canScheduleLibrarySync()).toBe(false);
    const before=await engine.executeRaw("SELECT id,updated_at FROM pages WHERE source_id='pressure-proof' AND slug='proof'");
    expect(before).toHaveLength(1);
    free=12*1024**3;
    await Bun.sleep(300);
    expect(runtime.canScheduleLibrarySync()).toBe(false);
    const result=await ended(runtime,run.id);
    expect(result.status,result.error??'').toBe('completed');
    expect(await engine.executeRaw("SELECT id,updated_at FROM pages WHERE source_id='pressure-proof' AND slug='proof'")).toEqual(before);
    expect(runtime.canScheduleLibrarySync()).toBe(true);
  }finally{await runtime.close();}
},100000);

test('内存保护遇到未结算请求保留费用和人工暂停，恢复后目录任务按原 ID 继续',async()=>{
  const repo=join(home,'pressure-folder');mkdirSync(repo);
  writeFileSync(join(repo,'pressure-note.md'),'# 来源隔离\n\n用于验证目录同步。');
  await engine.executeRaw(`INSERT INTO sources(id,name,local_path,config) VALUES ('pressure-folder','低内存目录',$1,'{"library_auto_sync":true}'::jsonb)`,[repo]);
  const runtime=new ProductTaskRuntime(engine,{background:idleBackground,memoryBytes:()=>1024**3,availableMemoryBytes:()=>12*1024**3,totalMemoryBytes:()=>32*1024**3,rssCheckIntervalMs:100});
  await runtime.start();
  try{
    const run=await runtime.submitDream({preset:'full',sourceId:'pressure-folder',maxPages:1});
    const id=Number(run.id.slice(5));
    const wait=async(check:()=>boolean)=>{const deadline=Date.now()+20000;while(!check()&&Date.now()<deadline)await Bun.sleep(10);expect(check()).toBe(true);};
    const active=(id:number)=>(runtime as any).executions.has(id);
    await wait(()=>active(id));
    const sync=await runtime.submitSync('pressure-folder');
    const folder=Number(sync.id.slice(5));
    await Bun.sleep(250);
    expect(active(folder)).toBe(false);
    await engine.executeRaw(`UPDATE minion_jobs SET data=jsonb_set(data,'{taskBudget}','{"reservedCny":1,"capCny":20,"spentCny":0,"usdToCny":7,"reservations":{"proof":1}}'::jsonb) WHERE id=$1`,[id]);
    runtime.stopForResourcePressure('内存不足');
    runtime.stopForResourcePressure('内存不足');
    await wait(()=>!active(id));
    await Bun.sleep(600);
    const state=async()=> (await engine.executeRaw<any>("SELECT status,data#>>'{taskBudget,reservedCny}' AS cost FROM minion_jobs WHERE id=$1",[id]))[0];
    expect(await state()).toEqual({status:'paused',cost:'1'});
    await runtime.adjustResourcePressure(false);
    await wait(()=>active(folder));
    runtime.stopForResourcePressure('目录同步中内存不足');
    await wait(()=>!active(folder));
    await Bun.sleep(600);
    expect((await engine.executeRaw<any>('SELECT status FROM minion_jobs WHERE id=$1',[folder]))[0].status).toBe('delayed');
    await runtime.adjustResourcePressure(false);
    const done=await ended(runtime,sync.id);
    expect(done.status,done.error??'').toBe('completed');
    expect(await state()).toEqual({status:'paused',cost:'1'});
    expect(await engine.executeRaw("SELECT id FROM pages WHERE source_id='pressure-folder' AND slug='pressure-note'")).toHaveLength(1);
  }finally{await runtime.close();}
},100000);

test('低内存分批缩小实体原文读取窗口，九份输入和复跑回执保持一致',async()=>{
  const {runPhaseCaptureEntities}=await import('../src/core/cycle/capture-entities');
  for(const constrained of [false,true]){
    const sourceId=constrained?'small-capture':'normal-capture';
    await engine.executeRaw('INSERT INTO sources(id,name) VALUES ($1,$1)',[sourceId]);
    const slugs=Array.from({length:9},(_,i)=>'notes/proof-'+i);
    for(const [i,slug] of slugs.entries())await engine.putPage(slug,{type:'note',title:'验收记录'+i,compiled_truth:'第'+i+'份验收原始材料，由业务负责人逐条复核本项目的资料。'.repeat(24)},{sourceId});
    const prompts:string[]=[];
    const capture=()=>runPhaseCaptureEntities(engine,{sourceId,roundWork:{prioritySlugs:slugs},quickEntitiesOnly:true,budget:{ollama:true},batchSize:32,
      memoryConstrained:()=>constrained,getConcurrency:()=>constrained?1:4,handler:async ctx=>{
        prompts.push(String(ctx.data.prompt));
        return {ingest_verified:true,stop_reason:'end_turn',tokens:{in:1,out:1}};
      }});
    const result=await capture();
    expect(result.details).toMatchObject({planning_body_reads:constrained?3:1,pages_processed:9});
    for(const slug of slugs)expect(prompts.filter(prompt=>prompt.includes(slug))).toHaveLength(1);
    expect((await capture()).details.pages_cached).toBe(9);
    expect(prompts).toHaveLength(9);
  }
},120000);
