import fc from 'fast-check';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ProductTaskRuntime } from '../src/product/tasks/runtime';
import { taskArtifactPath } from '../src/product/tasks/checkpoint';
import { configPath } from '../src/core/config';
import type { BrainEngine } from '../src/core/engine';
import { WorkerPgliteEngine } from '../src/product/database/worker-engine';
import { MinionQueue } from '../src/core/minions/queue';
import { configureGateway, resetGateway } from '../src/core/ai/gateway';

const keys = ['PMBRAIN_HOME', 'GBRAIN_HOME', 'DATABASE_URL', 'PMBRAIN_DATABASE_URL', 'GBRAIN_DATABASE_URL'];
const saved = keys.map(key => process.env[key]);
let home: string;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'pmbrain-stop-control-'));
  for (const key of keys) delete process.env[key];
  process.env.PMBRAIN_HOME = home;
  process.env.GBRAIN_HOME = home;
  mkdirSync(join(home, '.pmbrain'));
  writeFileSync(configPath(), JSON.stringify({ engine: 'pglite', database_path: join(home, 'test.pglite') }));
});
afterAll(() => {
  for (const [index, key] of keys.entries()) {
    if (saved[index] === undefined) delete process.env[key];
    else process.env[key] = saved[index];
  }
  rmSync(home, { recursive: true, force: true });
});

for (const [index, kind] of ['dream_full', 'dream_capture_entities', 'import_path'].entries()) {
  test(`${kind} 数据库读取阻塞时先取消执行并保存停止意图，重复点击不重复停止`, async () => {
    const id = index + 1;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let reads = 0;
    let cancels = 0;
    const run = { id: `task-${id}`, kind, status: 'running', startedAt: new Date().toISOString(), error: null };
    const runtime = new ProductTaskRuntime({ kind: 'pglite', executeRaw: async () => { await gate; return []; } } as unknown as BrainEngine) as any;
    runtime.queue = {
      getJob: async () => { reads++; await gate; return null; },
      cancelJob: async () => { await gate; return null; },
      reconcilePrivateQueue: async () => [],
    };
    runtime.fileQueue = { pause: async () => {}, cleanupStoppedSnapshots: async () => {} };
    runtime.hydrateFiles = async () => {};
    runtime.fileProjection.flush = async () => {};
    runtime.executions.set(id, { cancel: () => { cancels++; }, done: gate, run: () => run });
    try {
      const start = performance.now();
      const stopping = await runtime.requestCancel(run.id);
      expect(performance.now() - start).toBeLessThan(1000);
      expect(stopping.error).toContain('正在停止');
      expect(cancels).toBe(1);
      expect(reads).toBe(0);
      expect(runtime.stopIntents.has(id)).toBe(true);
      expect(existsSync(taskArtifactPath(id, 'stop.json'))).toBe(true);
      expect(JSON.parse(readFileSync(taskArtifactPath(id, 'stop.json'), 'utf8')).id).toBe(id);
      await runtime.requestCancel(run.id);
      expect(cancels).toBe(1);
    } finally {
      release();
      await runtime.stoppingSessions.get(id);
    }
    expect(runtime.sessionViews.get(id)?.completedAt).toBe(JSON.parse(readFileSync(taskArtifactPath(id, 'stop.json'), 'utf8')).requestedAt);
  });
}

test('启动恢复读取所有任务类型的停止命令，不让主动停止的实体任务复活', async () => {
  const seen: unknown[][] = [];
  const runtime = new ProductTaskRuntime({ kind: 'pglite', executeRaw: async (...args: unknown[]) => { seen.push(args); return []; } } as unknown as BrainEngine) as any;
  runtime.fileQueue = { pause: async () => {} };
  for (const id of [1, 2, 3]) {
    const path = taskArtifactPath(id, 'stop.json');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ id, requestedAt: '2026-10-28T00:00:00.000Z' }));
  }
  await runtime.loadStopIntents();
  expect([...runtime.stopIntents].sort()).toEqual([1, 2, 3]);
  expect(seen).toHaveLength(3);
  expect(seen.every(([sql]) => String(sql).includes('resumeOnRestart'))).toBe(true);
});

test('独立实体任务的同步 SQL 卡死后可停止恢复，提交保留并连续三十次原任务继续', async () => {
  configureGateway({ env: {} });
  const owner = new WorkerPgliteEngine();
  const engine = owner as unknown as BrainEngine;
  const runtime = new ProductTaskRuntime(engine) as any;
  let sql: Promise<unknown> | undefined;
  try {
    await engine.connect({ database_path: join(home, 'stop-recovery.pglite') });
    await engine.initSchema();
    await engine.putPage('committed', { type: 'note', title: '保留', compiled_truth: '停止前已经提交的资料' });
    const queue = new MinionQueue(engine);
    const job = await queue.add('pmbrain-product-task', { kind: 'dream_capture_entities', task: { type: 'dream', input: { phase: 'capture_entities' } } }, { queue: 'pmbrain-product' });
    await engine.executeRaw("UPDATE minion_jobs SET status='active',lock_token='stop-test',lock_until=now()+interval '1 hour' WHERE id=$1", [job.id]);
    const run = (await runtime.getRun(`task-${job.id}`))!;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    sql = engine.transaction(async tx => {
      await tx.putPage('uncommitted', { type: 'note', title: '回滚', compiled_truth: '停止时必须回滚的资料' });
      entered();
      await tx.executeRaw('DO $$ BEGIN LOOP PERFORM 1; END LOOP; END $$');
    });
    const settled = sql.then(() => undefined, () => undefined);
    runtime.executions.set(job.id, { cancel: () => {}, done: settled, run: () => run });
    await started;
    await Bun.sleep(80);
    const begin = performance.now();
    expect((await runtime.requestCancel(run.id)).error).toContain('正在停止');
    expect(performance.now() - begin).toBeLessThan(1000);
    expect((await runtime.cancel(run.id)).status).toBe('cancelled');
    expect(performance.now() - begin).toBeLessThan(15000);
    runtime.executions.delete(job.id);
    expect((await engine.getPage('committed'))?.compiled_truth).toContain('已经提交');
    expect(await engine.getPage('uncommitted')).toBeNull();
    for (let index = 0; index < 30; index++) {
      const resumed = await runtime.retry(run.id);
      expect(resumed.id).toBe(run.id);
      expect(resumed.status).toBe('queued');
      expect(existsSync(taskArtifactPath(job.id, 'stop.json'))).toBe(false);
      expect((await runtime.cancel(run.id)).status).toBe('cancelled');
    }
    expect((await queue.getJobs({ queue: 'pmbrain-product', limit: 100 })).filter(row => row.data.kind === 'dream_capture_entities')).toHaveLength(1);
  } finally {
    await runtime.close();
    await owner.disconnect();
    await sql?.catch(() => {});
    resetGateway();
  }
}, 60000);

test('深度整理跨批检索让出连接，重启后按停止回执固定失败时间', async () => {
  const { withDatabaseRequest } = await import('../src/product/database/request-context');
  configureGateway({ env: {} });
  const engine = new WorkerPgliteEngine() as unknown as BrainEngine;
  try {
    await engine.connect({ database_path: join(home, 'keyword-recovery.pglite') });
    await engine.initSchema();
    const runtime = new ProductTaskRuntime(engine) as any;
    const queue = new MinionQueue(engine);
    const job = await queue.add('pmbrain-product-task', {kind:'dream_full', task:{type:'dream',input:{preset:'full'}}}, {queue:'pmbrain-product'});
    const start = Date.now() - 24 * 60 * 60_000;
    const requestedAt = new Date(start + 4_078_786).toISOString();
    await engine.executeRaw("UPDATE minion_jobs SET status='failed',started_at=$2,created_at=$2,finished_at=now() WHERE id=$1",[job.id,new Date(start).toISOString()]);
    const path = taskArtifactPath(job.id,'stop.json');
    mkdirSync(dirname(path), { recursive:true });
    writeFileSync(path,JSON.stringify({id:job.id, requestedAt,reason:'数据库请求超时：searchKeyword'}));
    for (let i=0;i<2;i++) {
      await runtime.loadStopIntents();
      expect((await queue.getJob(job.id))?.finished_at?.toISOString()).toBe(requestedAt);
      expect((await runtime.getRun(`task-${job.id}`))?.durationMs).toBe(4_078_786);
    }
    await fc.assert(fc.asyncProperty(fc.integer({min:1,max:86_000_000}),async ms=>{
      const iso=new Date(start+ms).toISOString();
      await runtime.applyStop(job.id,'模拟超时',iso);
      await runtime.applyStop(job.id,'模拟超时','invalid');
      expect((await queue.getJob(job.id))?.finished_at?.toISOString()).toBe(iso);
    }),{numRuns:8,seed:444});
    await engine.executeRaw(`INSERT INTO pages(slug,type,title,compiled_truth)
      SELECT 'batch/'||i,'note',CASE WHEN i%3=0 THEN '会议' ELSE '其他' END,CASE WHEN i%4=0 THEN '会议' ELSE '其他' END FROM generate_series(1,620) i`);
    await engine.executeRaw(`INSERT INTO content_chunks(page_id,chunk_index,chunk_text)
      SELECT p.id,i,CASE WHEN i=700 THEN repeat('会议',20) WHEN i=0 THEN '会议' ELSE '其他' END FROM pages p
      CROSS JOIN LATERAL generate_series(0,CASE WHEN p.slug='batch/1' THEN 700 ELSE 1 END) i WHERE slug LIKE 'batch/%'`);
    await engine.executeRaw("INSERT INTO sources (id,name) VALUES ('other','隔离资料')");
    await engine.executeRaw("INSERT INTO pages(source_id,slug,type,title) VALUES ('other','batch/1','note','会议')");
    await engine.executeRaw("INSERT INTO content_chunks(page_id,chunk_index,chunk_text) SELECT id,0,repeat('会议',100) FROM pages WHERE source_id='other'");
    await engine.executeRaw("UPDATE content_chunks SET chunk_text='quartz meeting' WHERE page_id=(SELECT id FROM pages WHERE slug='batch/620') AND chunk_index=1");
    await engine.executeRaw("UPDATE minion_jobs SET status='active',lock_token='test',lock_until=now()+interval '1 minute' WHERE id=$1",[job.id]);
    const opts = {sourceId:'default',limit:6,offset:1};
    const expected = await engine.searchKeyword('会议',opts);
    let batches=0;
    const controller = new AbortController();
    const context = {taskId:job.id,token:'test',signal:controller.signal,onTimeout:(error:Error)=>controller.abort(error),onComplete:()=>{batches++;}};
    let started!: () => void;
    const scanning = new Promise<void>(resolve => { started = resolve; });
    const pending = withDatabaseRequest({...context,onComplete:()=>{ if (++batches === 1) started(); }},()=>engine.searchKeyword('会议',opts));
    await scanning;
    expect(await queue.renewLock(job.id,'test',60000)).toBe(true);
    const atRenewal = batches;
    const actual = await pending;
    expect(atRenewal).toBeGreaterThan(0);
    expect(atRenewal).toBeLessThan(batches);
    expect(actual).toEqual(expected);
    expect(batches).toBeGreaterThan(2);
    for (const [query,options] of [
      ['会议',{sourceId:'default',limit:6}],
      ['会议',{sourceIds:['other'],limit:1}],
      ['会议',{sourceId:'default',exclude_slugs:['batch/1'],types:['note'],detail:'low',limit:10}],
      ['quartz',{sourceId:'default'}],
      ['quartz absent',{sourceId:'default',orFallback:true}],
    ] as const) {
      const search = {...options} as Parameters<BrainEngine['searchKeyword']>[1];
      const baseline = await engine.searchKeyword(query,search);
      expect(baseline.length).toBeGreaterThan(0);
      expect(await withDatabaseRequest(context,()=>engine.searchKeyword(query,search))).toEqual(baseline);
    }
    await fc.assert(fc.asyncProperty(fc.integer({min:1,max:20}),fc.nat(10),fc.constantFrom('default','other'),fc.integer({min:1,max:3}),async(limit,offset,sourceId,stop)=>{
      const search={sourceId,limit,offset};
      const baseline=await engine.searchKeyword('会议',search);
      expect(await withDatabaseRequest(context,()=>engine.searchKeyword('会议',search))).toEqual(baseline);
      const cancel=new AbortController();
      let count=0;
      const aborted=withDatabaseRequest({...context,signal:cancel.signal,onComplete:()=>{
        if(++count===stop)cancel.abort(new Error('停止检索'));
      }},()=>engine.searchKeyword('会议',opts));
      expect(await aborted.catch(error=>error.message)).toBe('停止检索');
      expect(count).toBe(stop);
    }),{numRuns:6,seed:445});
    await engine.executeRaw("INSERT INTO content_chunks(page_id,chunk_index,chunk_text) SELECT id,i,CASE WHEN i=8499 THEN '跨批尾部' ELSE '重复正文' END FROM pages CROSS JOIN generate_series(701,8500)i WHERE slug='batch/1' AND source_id='default'");
    await fc.assert(fc.asyncProperty(fc.constantFrom('跨批尾部','重复正文','会议','Meeting会议','AI%会议','会议\\_记录','AI不存在的项目','没有匹配'),fc.integer({min:1,max:8}),async(query,limit)=>{
      const options={sourceId:'default',limit};
      const reference=await engine.searchKeyword(query,options);
      let reads=0;
      const results=await withDatabaseRequest({...context,onComplete:()=>{reads++;}},()=>engine.searchKeyword(query,options));
      expect(results).toEqual(reference);
      expect(reads).toBeLessThan(16);
    }),{numRuns:5,seed:448});
    await engine.executeRaw("UPDATE content_chunks SET chunk_text='会议。第3次，AI会议；12月24号' WHERE page_id=(SELECT id FROM pages WHERE slug='batch/618' AND source_id='default') AND chunk_index=1");
    const terms=['会议。第3次','会议。第_次','会议。第%次','ai会议','12月24日','跨批尾部','重复正文','会议','Meeting会议','AI%会议','会议\\_记录','AI不存在的项目','没有匹配','quartz','absent'];
    const reference=await Promise.all(terms.map(q=>engine.searchKeyword(q,opts)));
    await fc.assert(fc.asyncProperty(fc.shuffledSubarray(terms,{minLength:terms.length-1}),async queries=>{
      let reads=0;
      const results=await withDatabaseRequest({...context,onComplete:()=>{reads++;}},()=>engine.searchKeywordBatch!([...queries,queries[0]],opts));
      expect(results).toEqual([...queries,queries[0]].map(q=>reference[terms.indexOf(q)]));
      expect(reads).toBeLessThan(36);
    }),{numRuns:3,seed:548});
    batches=0;
    const cancelled = await withDatabaseRequest({...context,onComplete:()=>{if (++batches===2) controller.abort(new Error('批间取消'));}},()=>engine.searchKeyword('会议',opts)).catch(error=>error.message);
    expect(cancelled).toBe('批间取消');
    expect(batches).toBe(2);
    expect(await engine.executeRaw('SELECT 1 AS ok')).toEqual([{ok:1}]);
  } finally {
    await engine.disconnect();
    resetGateway();
  }
},60000);
