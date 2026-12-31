import { expect, test } from 'bun:test';
import type { TaskWorkerMessage } from '../src/product/tasks/types.ts';
import { TaskWorkerChannel } from '../src/product/tasks/worker-channel.ts';

type Request = Extract<TaskWorkerMessage, { type: 'rpc' }>;

function fixture() {
  const requests: Request[] = [];
  const events: TaskWorkerMessage[] = [];
  const channel = new TaskWorkerChannel(message => {
    if (message.type === 'rpc') requests.push(message);
    else events.push(message);
  });
  return { channel, requests, events };
}

test('复用线程后旧回包和旧代理不会取消新任务或发出跨轮写入', async () => {
  const { channel, requests, events } = fixture();
  const first = channel.start();
  const engine = first.engine('pglite');
  const old = engine.executeRaw('SELECT 1');
  const second = channel.start();
  await expect(old).rejects.toThrow('任务已结束');
  const active = second.rpc('getPage', ['new']);
  expect(requests[0].id).not.toBe(requests[1].id);
  channel.reply({ id: requests[0].id, error: '资源保护：磁盘空间不足' });
  expect(second.signal.aborted).toBe(false);
  expect(() => engine.executeRaw('UPDATE pages SET title = $1', ['old'])).toThrow('任务已结束');
  first.send({ type: 'log', text: 'old' });
  expect(events).toHaveLength(0);
  expect(requests).toHaveLength(2);
  channel.reply({ id: requests[1].id, value: 'new' });
  expect(await active).toBe('new');
});

test('单文件过大只拒绝该请求，资源保护中止本轮所有未完成请求', async () => {
  const { channel, requests } = fixture();
  const session = channel.start();
  const oversized = session.rpc('task.inputFile', []);
  channel.reply({ id: requests[0].id, error: '资源保护：文件过大（100 bytes）：大文件' });
  await expect(oversized).rejects.toThrow('文件过大');
  expect(session.signal.aborted).toBe(false);
  const pending = Promise.allSettled([session.rpc('put', []), session.rpc('get', [])]);
  channel.reply({ id: requests[1].id, error: '资源保护：磁盘空间不足' });
  const results = await pending;
  expect(results.map(r => r.status === 'rejected' && r.reason.message)).toEqual(['资源保护：磁盘空间不足', '资源保护：磁盘空间不足']);
  expect(session.signal.aborted).toBe(true);
});

test('发送失败和重复回包不会留下能触发资源保护的待处理请求', async () => {
  let failed = 0;
  const channel = new TaskWorkerChannel(message => {
    if (message.type === 'rpc') { failed = message.id; throw new Error('发送失败'); }
  });
  const session = channel.start();
  await expect(session.rpc('probe', [])).rejects.toThrow('发送失败');
  channel.reply({ id: failed, error: '资源保护：磁盘空间不足' });
  expect(session.signal.aborted).toBe(false);
});

test('事务代理按父子作用域提交，回滚保留最初错误，保留连接可用', async () => {
  const requests: Request[] = [];
  let next = 0;
  const channel = new TaskWorkerChannel(message => {
    if (message.type !== 'rpc') return;
    requests.push(message);
    if (message.method.endsWith('.open')) channel.reply({ id: message.id, value: ++next });
    else if (message.method === 'scope.close' && !message.args[0]) channel.reply({ id: message.id, error: '回滚错误' });
    else channel.reply({ id: message.id, value: [{ n: 1 }] });
  });
  const engine = channel.start().engine('postgres');
  await engine.transaction(async tx => {
    await tx.transaction(inner => inner.executeRaw('SELECT 1'));
  });
  await expect(engine.transaction(async () => { throw new Error('原始错误'); })).rejects.toThrow('原始错误');
  await engine.withReservedConnection(async connection => { await connection.executeRaw('SELECT 1'); });
  expect(requests.map(r => [r.method, r.scope, r.method === 'scope.close' ? r.args[0] : null])).toEqual([
    ['transaction.open', undefined, null], ['transaction.open', 1, null], ['executeRaw', 2, null],
    ['scope.close', 2, true], ['scope.close', 1, true], ['transaction.open', undefined, null],
    ['scope.close', 3, false], ['withReservedConnection.open', undefined, null], ['executeRaw', 4, null],
    ['scope.close', 4, true],
  ]);
});

test('停止进行中的事务拒绝待处理调用，不再向已取消的宿主提交', async () => {
  const { channel, requests } = fixture();
  const session = channel.start();
  const transaction = session.engine('pglite').transaction(tx => tx.executeRaw('SELECT 1'));
  channel.reply({ id: requests[0].id, value: 7 });
  await Promise.resolve();
  expect(requests[1].scope).toBe(7);
  session.cancel('user_stop: 停止');
  session.cancel('第二次停止');
  channel.reply({ id: requests[1].id, value: [] });
  await expect(transaction).rejects.toThrow('user_stop: 停止');
  expect(requests.map(r => r.method)).toEqual(['transaction.open', 'executeRaw']);
});

test('导入进度只属于当前文件，传输时去掉函数与信号但保留二进制值', async () => {
  const { channel, requests, events } = fixture();
  const session = channel.start();
  session.importFile = '测试.md';
  const bytes = new Uint8Array([1, 2]);
  const request = session.rpc('putPage', ['slug', { title: '标题', type: 'note', bytes, options: [session.signal, () => {}] }]);
  expect(requests[0].args[1]).toEqual({ title: '标题', type: 'note', bytes, options: [undefined, undefined] });
  expect(events).toEqual([
    { type: 'progress', event: { phase: 'import.write', file: '测试.md' } },
    { type: 'progress', page: { slug: 'slug', title: '标题', type: 'note' } },
  ]);
  channel.reply({ id: requests[0].id, value: true });
  await request;
  expect(channel.start().importFile).toBeUndefined();
});

test('同一线程重新分配时清除旧任务的资源设置，旧任务收尾不关闭新通道', async () => {
  const { channel, requests } = fixture();
  const first = channel.start({ ownerJobId: 1, ownerToken: 'a', backgroundDocumentOcr: true });
  channel.adjust(true);
  expect(first.constrained).toBe(true);
  const second = channel.start({ ownerJobId: 2, ownerToken: 'b' });
  channel.finish(first);
  expect(second.constrained).toBe(false);
  expect(second.backgroundDocumentOcr).toBe(false);
  expect(second.ownerJobId).toBe(2);
  expect(second.ownerToken).toBe('b');
  const request = second.rpc('getPage', ['page']);
  channel.reply({ id: requests[0].id, value: 'ok' });
  channel.reply({ id: requests[0].id, error: '资源保护：过期回包' });
  expect(await request).toBe('ok');
  expect(second.signal.aborted).toBe(false);
  channel.finish(second);
  expect(second.signal.aborted).toBe(true);
});

test('两种数据库查询入口保留参数绑定和返回结构', async () => {
  const { channel, requests } = fixture();
  const session = channel.start();
  const engine = session.engine('postgres') as unknown as {
    sql(parts: TemplateStringsArray, ...args: unknown[]): Promise<unknown>;
    db: { query(sql: string, args: unknown[]): Promise<unknown> };
  };
  const tag = engine.sql`SELECT ${12} AS id, ${'甲'} AS name`;
  const db = engine.db.query('SELECT $1 AS id', [13]);
  expect(requests.map(r => r.args)).toEqual([['SELECT $1 AS id, $2 AS name', [12, '甲']], ['SELECT $1 AS id', [13]]]);
  channel.reply({ id: requests[1].id, value: [{ id: 13 }] });
  channel.reply({ id: requests[0].id, value: [{ id: 12, name: '甲' }] });
  expect(await tag).toEqual([{ id: 12, name: '甲' }]);
  expect(await db).toEqual({ rows: [{ id: 13 }] });
});
