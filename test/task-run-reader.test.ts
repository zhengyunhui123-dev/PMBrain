import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { MinionJob } from '../src/core/minions/types.ts';
import type { MinionQueue } from '../src/core/minions/queue.ts';
import type { ConsoleRun } from '../src/commands/natural-lang/types.ts';
import { ProductTaskRuntime, PRODUCT_TASK_QUEUE } from '../src/product/tasks/runtime.ts';

function job(id: number, revision = 2): MinionJob {
  const now = new Date(1700000000000 + id);
  return {
    id, queue: PRODUCT_TASK_QUEUE, name: 'pmbrain-product-task', status: 'completed',
    data: { kind: 'import_path', relations: { page: true }, taskBudget: { revision, spentCny: 1, reservedCny: 0, capCny: 8 } },
    created_at: now, updated_at: now, finished_at: now, started_at: now, result: { status: 'completed' },
  } as unknown as MinionJob;
}

function fixture() {
  const runtime = new ProductTaskRuntime({ kind: 'pglite' } as BrainEngine);
  const state = runtime as unknown as {
    queue: MinionQueue;
    executions: Map<number, { run(): ConsoleRun }>;
    sessionViews: Map<number, ConsoleRun>;
    stopIntents: Set<number>;
    recoveringOwner: Promise<void> | null;
  };
  state.queue.getJobs = async options => options?.queue === PRODUCT_TASK_QUEUE ? [job(1)] : [];
  state.queue.getJob = async id => job(id);
  return { runtime, ...state, state };
}

test('列表与详情均优先显示执行中状态，补充较新费用和关系时不改写执行快照', async () => {
  const { runtime, executions } = fixture();
  const [saved] = await runtime.listRuns();
  const live: ConsoleRun = { ...saved, status: 'running', result: undefined,
    product: { ...saved.product!, relations: undefined, budget: { ...saved.product!.budget!, revision: 1 } } };
  const original = structuredClone(live);
  executions.set(1, { run: () => live });
  const detail = await runtime.getRun('task-1');
  for (const run of [runtime.cachedRuns()[0], detail]) {
    expect(run?.status).toBe('running');
    expect(run?.result).toBeUndefined();
    expect(run?.product?.budget?.revision).toBe(2);
    expect(run?.product?.relations?.total).toBe(1);
  }
  expect(live).toEqual(original);
  live.product!.budget!.revision = 3;
  expect(runtime.cachedRuns()[0].product?.budget?.revision).toBe(3);
});

test('并发查看历史只读取一轮普通任务和识图任务，下一次可重新读取', async () => {
  const { runtime, queue } = fixture();
  let reads = 0;
  queue.getJobs = async options => { reads++; return options?.queue === PRODUCT_TASK_QUEUE ? [job(1)] : []; };
  const pages = await Promise.all(Array.from({ length: 12 }, () => runtime.listRuns()));
  expect(pages.every(page => page[0].id === 'task-1')).toBe(true);
  expect(reads).toBe(2);
  await runtime.listRuns();
  expect(reads).toBe(4);
});

test('历史读取期间取得的新详情不会被迟到的旧费用覆盖', async () => {
  const { runtime, queue } = fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  queue.getJobs = async options => { await gate; return options?.queue === PRODUCT_TASK_QUEUE ? [job(1, 1), job(2)] : []; };
  const pending = runtime.listRuns();
  expect((await runtime.getRun('task-1'))?.product?.budget?.revision).toBe(2);
  release();
  const page = await pending;
  for (const rows of [page, runtime.cachedRuns()]) {
    expect(rows.find(row => row.id === 'task-1')?.product?.budget?.revision).toBe(2);
    expect(rows.some(row => row.id === 'task-2')).toBe(true);
  }
});

test('恢复期间列表和详情不读库，停止快照优先且文件子任务不进入任务列表', async () => {
  const { runtime, state, queue, executions, sessionViews, stopIntents } = fixture();
  const [run] = await runtime.listRuns();
  executions.set(1, { run: () => run });
  executions.set(2, { run: () => ({ ...run, id: 'task-2', kind: 'sync_file' }) });
  sessionViews.set(1, { ...run, status: 'running', error: '正在停止任务…' });
  stopIntents.add(1);
  state.recoveringOwner = Promise.resolve();
  queue.getJob = queue.getJobs = async () => { throw new Error('恢复期间不应发起查询'); };
  const page = await runtime.listRuns();
  expect(page.map(row => row.id)).toEqual(['task-1']);
  expect(page[0].error).toContain('正在停止');
  expect((await runtime.getRun('task-1'))?.error).toContain('正在停止');
  expect(await runtime.getRun('task-3')).toBeNull();
  expect(await runtime.files('task-3')).toBeNull();
});

test('历史读取失败原样返回，解除合并后下一轮可重试', async () => {
  const { runtime, queue } = fixture();
  const getJobs = queue.getJobs;
  queue.getJobs = async () => { throw new Error('history unavailable'); };
  const results = await Promise.allSettled([runtime.listRuns(), runtime.listRuns()]);
  expect(results.map(result => result.status === 'rejected' && result.reason.message))
    .toEqual(['history unavailable', 'history unavailable']);
  queue.getJobs = getJobs;
  expect((await runtime.listRuns())[0].id).toBe('task-1');
});

test('详情与列表读取途中开始停止，迟到的已完成记录不能覆盖停止状态', async () => {
  const { runtime, sessionViews, stopIntents } = fixture();
  const [saved] = await runtime.listRuns();
  const detail = runtime.getRun(saved.id);
  const page = runtime.listRuns();
  stopIntents.add(1);
  sessionViews.set(1, { ...saved, status: 'running', error: '正在停止任务…' });
  for (const run of [await detail, (await page)[0], runtime.cachedRuns()[0]]) {
    expect(run?.status).toBe('running');
    expect(run?.error).toContain('正在停止');
  }
});

test('恢复期间有运行中的任务，读取详情也不会发起后台数据库查询', async () => {
  const { runtime, queue, executions, state } = fixture();
  const [saved] = await runtime.listRuns();
  let reads = 0;
  queue.getJob = async () => { reads++; return null; };
  executions.set(1, { run: () => ({ ...saved, status: 'running' }) });
  state.recoveringOwner = Promise.resolve();
  expect((await runtime.getRun(saved.id))?.status).toBe('running');
  expect(reads).toBe(0);
});

test('较早发起的历史查询先返回，仍采用稍后发起的详情读取', async () => {
  const { runtime, queue } = fixture();
  const history = runtime.listRuns();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  queue.getJob = async () => { await gate; return job(1, 3); };
  const detail = runtime.getRun('task-1');
  await history;
  release();
  expect((await detail)?.product?.budget?.revision).toBe(3);
  expect(runtime.cachedRuns()[0].product?.budget?.revision).toBe(3);
});
