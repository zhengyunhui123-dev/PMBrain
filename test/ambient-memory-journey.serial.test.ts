import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine';
import { PostgresEngine } from '../src/core/postgres-engine';
import type { BrainEngine } from '../src/core/engine';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway';
import { runAmbientWriteback, writeAmbientFact } from '../src/core/facts/ambient-writeback';
import type { ExtractedFact } from '../src/core/facts/extract';
import { findAmbientFacts } from '../src/core/facts/ambient-recall';
import { getAdminBrainFact, listAdminBrainFacts } from '../src/commands/admin-console';
import { operationsByName, type OperationContext } from '../src/core/operations';
import { bankWritebackTurn } from '../src/core/facts/writeback-bank';
import { harvestWritebackBank } from '../src/core/facts/writeback-harvest';
import { gateWritebackTurn } from '../src/core/facts/writeback-gate';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard';

const home = mkdtempSync(join(tmpdir(), 'pmbrain-ambient-journey-'));
const previousHome = process.env.PMBRAIN_HOME;
const postgres = process.env.PMBRAIN_AMBIENT_TEST_DATABASE_URL;
if (postgres) assertSafeE2eDatabaseUrl(postgres);
const engine: BrainEngine = postgres ? new PostgresEngine() : new PGLiteEngine();
const model = 'custom-openai:ambient-fixture';
const legacy = 'Claude Stop Hook / ambient writeback';
let candidates: Array<Record<string, unknown>> = [];
let requests = 0;
let lastPrompt = '';

beforeAll(async () => {
  process.env.PMBRAIN_HOME = home;
  mkdirSync(join(home, '.pmbrain'));
  writeFileSync(join(home, '.pmbrain', 'config.json'), JSON.stringify({ memory: { auto_writeback: 'all' } }));
  await engine.connect(postgres ? { database_url: postgres } : {});
  await engine.initSchema();
  await engine.setConfig('memory.auto_writeback', 'all');
  await engine.setConfig('memory.auto_writeback_transient_ttl', '1d');
  await engine.setConfig('facts.extraction_model', model);
  await engine.setConfig('facts.default_visibility', 'world');
  await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('other', '隔离资料')");
  configureGateway({ chat_model: model, env: { CUSTOM_OPENAI_API_KEY: 'fixture' } });
  __setChatTransportForTests(async opts => {
    requests++;
    lastPrompt = opts.messages.at(-1)?.content as string;
    const text = JSON.stringify({ facts: candidates });
    return { text, model, providerId: 'fixture', blocks: [{ type: 'text', text }],
      usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, stopReason: 'end' };
  });
}, 60000);

afterAll(async () => {
  await engine.disconnect();
  __setChatTransportForTests(null);
  resetGateway();
  if (previousHome === undefined) delete process.env.PMBRAIN_HOME;
  else process.env.PMBRAIN_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

const context = (): OperationContext => ({ engine, sourceId: 'default', remote: true, config: { engine: engine.kind },
  dryRun: false, logger: { info: () => {}, warn: () => {}, error: () => {} } });

test('短期计划完成后退出当前记忆，历史与同项目的独立约束仍可查询', async () => {
  const entity = 'projects/bridge';
  await engine.putPage(entity, { type: 'project', title: '桥梁项目', compiled_truth: '桥梁项目', timeline: '', frontmatter: {} }, { sourceId: 'default' });
  const previous = await engine.insertFact({ fact: '桥梁项目计划周五验收', kind: 'commitment', entity_slug: entity,
    valid_until: new Date(Date.now() + 86_400_000), source: 'PMBrain 外部会话 / Hook', visibility: 'world' }, { source_id: 'default' });
  await engine.insertFact({ fact: '桥梁项目验收必须保留原始数据', kind: 'commitment', entity_slug: entity, source: 'manual', visibility: 'world' }, { source_id: 'default' });
  const completion = '桥梁项目的验收今天已完成，所有检查通过。';
  candidates = [{ fact: completion, evidence: completion, kind: 'event', entity, notability: 'high', transient: false, supersedes: previous.id }];
  const receipt = await operationsByName.extract_facts.handler(context(), { turn_text: completion, ambient: true, session_id: 'bridge-done' }) as { superseded: number };
  expect(receipt.superseded).toBe(1);
  const available = await findAmbientFacts(engine, { sourceId: 'default', query: '桥梁项目验收进展如何？', entities: [entity] });
  expect(available.map(row => row.fact)).toEqual([completion, '桥梁项目验收必须保留原始数据']);
  expect((await listAdminBrainFacts(engine, { factScope: 'history', q: '桥梁项目' })).total).toBe(3);
});

test('外部增量上下文在分页前排除失效和旧噪声，原有历史入口仍能查证', async () => {
  const expired = await engine.insertFact({ fact: '增量夹具过期日程', kind: 'event', valid_until: new Date(Date.now() - 5000),
    source: 'PMBrain 外部会话 / Hook', visibility: 'world' }, { source_id: 'default' });
  const noise = await engine.insertFact({ fact: '用户需要反馈，说明增量夹具的事', kind: 'commitment', source: legacy,
    visibility: 'world', notability: 'low' }, { source_id: 'default' });
  const active = await engine.insertFact({ fact: '增量夹具项目已经提交验收', kind: 'event', source: 'manual', visibility: 'world' }, { source_id: 'default' });
  await engine.putPage('notes/delta-private', { type: 'note', title: '私有资料', compiled_truth: '私有资料', timeline: '', frontmatter: { visibility: 'private' } }, { sourceId: 'default' });
  const since = new Date(Date.now() - 5_000).toISOString();
  const delta = await operationsByName.delta.handler(context(), { session_id: 'delta-quality-audit', since }) as { facts: Array<{ id: number }>; pages: Array<{ slug: string }> };
  expect(delta.facts.map(row => row.id)).toContain(Number(active.id));
  expect(delta.facts.map(row => row.id)).not.toContain(Number(expired.id));
  expect(delta.facts.map(row => row.id)).not.toContain(Number(noise.id));
  expect(delta.pages.map(row => row.slug)).not.toContain('notes/delta-private');
  expect((await listAdminBrainFacts(engine, { factScope: 'history', q: '增量夹具' })).total).toBe(3);
});

test('同一旧状态已被替换时，按实际发言时间处理在途更新，重放旧回合不能倒退', async () => {
  const slug = 'projects/forest';
  await engine.putPage(slug, { type: 'project', title: '山林项目', compiled_truth: '山林项目', timeline: '', frontmatter: {} }, { sourceId: 'default' });
  await engine.insertFact({ fact: '山林项目计划周五验收', kind: 'commitment', entity_slug: slug, source: 'manual',
    visibility: 'world', valid_from: new Date(Date.now() - 6000) }, { source_id: 'default' });
  const known = await engine.listFactsByEntity('default', slug);
  const captured = Date.now();
  const update = (factText: string, offset: number) => writeAmbientFact(engine, {
    sourceId: 'default', provenance: 'PMBrain 外部会话 / Hook', validFrom: new Date(captured + offset), known,
    visibility: 'world', canWrite: async () => true,
    fact: { fact: factText, userEvidence: factText, kind: 'commitment', entity_slug: slug, source: 'fixture',
      confidence: 1, notability: 'high', embedding: null, supersedes: Number(known[0].id) } satisfies ExtractedFact,
  });
  expect((await update('山林项目验收改到周一', -3000))?.status).toBe('superseded');
  expect((await update('山林项目验收再次改到周二', -1000))?.status).toBe('superseded');
  expect(await update('山林项目验收临时改周三', -2000)).toBeUndefined();
  expect((await engine.listFactsByEntity('default', slug)).map(row => row.fact)).toEqual(['山林项目验收再次改到周二']);
  expect((await listAdminBrainFacts(engine, { factScope: 'history', q: '山林项目' })).total).toBe(3);
});

test('模型漏填实体和替换编号时，用明确的项目及里程碑原话收口原计划', async () => {
  const slug = 'projects/valley';
  await engine.putPage(slug, { type: 'project', title: '河谷项目', compiled_truth: '河谷项目', timeline: '', frontmatter: {} }, { sourceId: 'default' });
  for (const fact of ['河谷项目第一轮接口验收计划安排在下周五', '河谷项目第二轮接口验收计划安排在本月末']) {
    await engine.insertFact({ fact, kind: 'event', entity_slug: slug, source: 'PMBrain 外部会话 / Hook',
      visibility: 'world', valid_from: new Date(Date.now() - 6000) }, { source_id: 'default' });
  }
  const evidence = '河谷项目原定下周五的第一轮接口验收今天已经完成。';
  candidates = [{ fact: '河谷项目第一轮接口验收已完成。', evidence, kind: 'event', entity: null,
    notability: 'high', transient: true }];
  const receipt = await operationsByName.extract_facts.handler(context(), { turn_text: evidence, ambient: true, session_id: 'valley-complete' }) as { superseded: number };
  expect(receipt.superseded).toBe(1);
  const current = await engine.listFactsByEntity('default', slug);
  expect(current.map(row => row.fact)).toEqual(['河谷项目第一轮接口验收已完成。', '河谷项目第二轮接口验收计划安排在本月末']);
  expect(current[0].valid_until).toBeNull();
  expect((await listAdminBrainFacts(engine, { factScope: 'history', q: '河谷项目' })).total).toBe(3);
});

test('MCP 自动写入只保留高质量用户事实，明确更新保留历史且新会话能召回', async () => {
  await engine.putPage('projects/beidou', { type: 'project', title: '北斗项目', compiled_truth: '北斗项目', timeline: '', frontmatter: {} }, { sourceId: 'default' });
  const first = '北斗项目的验收定在周五，方案包括功能和治理两部分。';
  candidates = [
    { fact: first, evidence: first, kind: 'commitment', entity: 'projects/beidou', notability: 'high', transient: false },
    { fact: '海风项目已经上线', evidence: '海风项目已经上线', kind: 'event', notability: 'high', transient: false },
    { fact: '方案中有两部分', evidence: '方案包括功能和治理两部分', kind: 'fact', notability: 'medium', transient: false },
  ];
  const call = (text: string, session: string) => operationsByName.extract_facts.handler(context(), { turn_text: text, ambient: true, session_id: session }) as Promise<{ inserted: number; superseded: number; fact_ids: number[] }>;
  const original = await call(first, 'a');
  expect(original.inserted).toBe(1);
  expect((await getAdminBrainFact(engine, original.fact_ids[0]))?.context).toBe(`用户原话：${first}`);
  const next = '北斗项目验收改到下周一，方案范围维持不变。';
  candidates = [{ fact: '北斗项目验收改到下周一，方案仍包含功能和治理两部分。', evidence: next,
    entity: 'projects/beidou', kind: 'commitment', notability: 'high', transient: false, supersedes: original.fact_ids[0] }];
  const updated = await call(next, 'b');
  expect(lastPrompt).toContain(first);
  expect(updated.superseded).toBe(1);
  const prior = await operationsByName.context_pack.handler(context(), {
    session_id: 'c', entities: ['桥梁项目', '私有资料'],
  }) as { text: string };
  expect(prior.text).toContain('桥梁项目');
  expect(prior.text).not.toContain('私有资料');
  const pack = await operationsByName.context_pack.handler(context(), { session_id: 'c', query: '北斗项目什么时候验收？' }) as { text: string };
  expect(pack.text).toContain('下周一');
  expect(pack.text).not.toContain('周五');
  expect(pack.text).not.toContain('桥梁项目');
  expect(pack.text).not.toContain('增量夹具');
  expect((await listAdminBrainFacts(engine, { factScope: 'history', q: '北斗' })).rows).toHaveLength(2);
  expect((await listAdminBrainFacts(engine, { factScope: 'active', q: '北斗' })).rows).toHaveLength(1);
});

test('Hook 按捕获时间计算临时有效期，旧会话不延长有效期，操作请求不调用模型', async () => {
  const text = '今天下午要开统筹会汇报进度。';
  candidates = [{ fact: text, evidence: text, kind: 'event', notability: 'medium', transient: false }];
  const raw = gateWritebackTurn(text);
  if (!raw.ok) throw new Error(raw.reason);
  const captured = new Date();
  const capturedAt = captured.toISOString();
  const expected = new Date(captured);
  expected.setHours(24, 0, 0, 0);
  bankWritebackTurn({ dir: home, sessionId: 'meeting', normalizedTurn: raw.normalized, hash24: raw.hash24, sourceId: 'default', capturedAt });
  await harvestWritebackBank(engine, { dir: home });
  const valid = await engine.listFactsBySession('default', 'meeting');
  expect(valid).toHaveLength(1);
  expect(Math.abs((valid[0].valid_until?.getTime() ?? 0) - Math.min(expected.getTime(), captured.getTime() + 86_400_000))).toBeLessThan(1000);
  const expired = await runAmbientWriteback(engine, { text, sourceId: 'default', provenance: 'PMBrain 外部会话 / Hook', sessionId: 'expired', validFrom: new Date(Date.now() - 2 * 86_400_000) });
  expect(expired.inserted).toBe(0);
  const before = requests;
  const request = '我需要你写几句反馈，说明目前模型进展和问题。';
  const old = gateWritebackTurn(request);
  if (!old.ok) throw new Error(old.reason);
  bankWritebackTurn({ dir: home, sessionId: 'old-request', normalizedTurn: old.normalized, hash24: old.hash24, sourceId: 'default' });
  await harvestWritebackBank(engine, { dir: home });
  expect(requests).toBe(before);
});

test('近期噪声不挤走早期项目事实，历史记录和不同来源可按原有权限查阅', async () => {
  const early = await engine.insertFact({ fact: '长河项目已经完成数据评审', kind: 'event', source: 'manual', visibility: 'world' }, { source_id: 'default' });
  await engine.insertFact({ fact: '长河项目仅本机可见的资料', kind: 'fact', source: 'manual', visibility: 'private' }, { source_id: 'default' });
  await engine.insertFact({ fact: '长河项目在另一个来源已停止', kind: 'event', source: 'manual', visibility: 'world' }, { source_id: 'other' });
  await engine.executeRaw(`INSERT INTO facts (source_id, fact, kind, source, notability, visibility)
    SELECT 'default', '用户需要反馈，说明长河项目进展 '||n, 'commitment', $1, 'low', 'world' FROM generate_series(1,105) AS n`, [legacy]);
  const matches = await findAmbientFacts(engine, { sourceId: 'default', query: '长河项目进展如何？', visibility: 'world' });
  expect(matches.map(row => Number(row.id))).toContain(Number(early.id));
  expect(matches.every(row => !row.fact.includes('需要反馈') && !row.fact.includes('仅本机') && !row.fact.includes('另一个来源'))).toBe(true);
  expect((await listAdminBrainFacts(engine, { factScope: 'useful', source: 'default', q: '长河' })).total).toBe(2);
  expect((await listAdminBrainFacts(engine, { factScope: 'history', source: 'default', q: '长河' })).total).toBe(107);
});

test('整理读取限额之前排除临时对话事实，较早的稳定证据仍参与综合', async () => {
  const entity = 'projects/shallow';
  const durable = await engine.insertFact({ fact: '浅海项目已完成方案评审', kind: 'event', entity_slug: entity, source: 'manual', visibility: 'world',
    valid_from: new Date(Date.now() - 86_400_000) }, { source_id: 'default' });
  await engine.executeRaw(`INSERT INTO facts (source_id, fact, kind, entity_slug, source, visibility, valid_until)
    SELECT 'default', '浅海项目临时会议 '||n, 'event', $1, 'PMBrain 外部会话 / Hook', 'world', now()+interval '1 day'
    FROM generate_series(1,105) AS n`, [entity]);
  const options = { activeOnly: true, consolidationEligibleOnly: true, limit: 100 };
  expect((await engine.listFactsByEntity('default', entity, options)).map(row => Number(row.id))).toEqual([Number(durable.id)]);
  expect(await engine.listFactsByEntity('default', entity, { activeOnly: true, limit: 100 })).toHaveLength(100);
});

test('原话真实也不能改写金额、确认状态或项目，重复候选只处理一次', async () => {
  const amount = '星海项目预算暂定为1,200.50万元';
  const state = '星海项目尚未验收';
  const done = '星海项目已完成联调';
  const rows = [
    ['星海项目预算暂定为1200.5万元', amount], ['星海项目预算为1205万元', amount],
    ['星海项目预算暂定为1200.50亿元', amount], ['星海项目已验收', state],
    ['海风项目尚未验收', state], [state, state], [done, done], [done, done],
  ];
  candidates = rows.map(([fact, evidence]) => ({ fact, evidence, kind: 'fact', notability: 'high', transient: false }));
  const receipt = await runAmbientWriteback(engine, { sourceId: 'default', text: [amount, state, done].join('。'), provenance: 'PMBrain 外部会话 / Hook', sessionId: 'evidence' });
  const stored = await engine.listFactsBySession('default', 'evidence');
  expect(stored.map(row => row.fact).sort()).toEqual([rows[0][0], state, done].sort());
  expect(receipt.duplicate).toBe(0);
});

test('一轮比较两个项目，模型错指另一项目的旧事实时两边都保留', async () => {
  const a = '白云项目计划周一提交初稿';
  const b = '青山项目计划周三提交初稿';
  const previous = await engine.insertFact({ fact: a, kind: 'commitment', source: 'manual', visibility: 'world' }, { source_id: 'default' });
  candidates = [{ fact: b, evidence: b, kind: 'commitment', notability: 'high', transient: false, supersedes: Number(previous.id) }];
  const receipt = await runAmbientWriteback(engine, { sourceId: 'default', text: '白云项目不变。' + b, provenance: 'PMBrain 外部会话 / Hook' });
  expect(receipt.superseded).toBe(0);
  expect(receipt.inserted).toBe(1);
  expect((await findAmbientFacts(engine, {sourceId:'default', query:'白云项目'})).map(row=>row.fact)).toContain(a);
});

test('整段证据按项目核对金额与状态，错配候选不能替换旧事实或影响同批其他事实', async () => {
  const text = '白鹭项目预算1,200万元，尚未验收；松林项目预算80万元，已验收。';
  const previous = await engine.insertFact({ fact: '白鹭项目计划月底验收', kind: 'event', source: 'manual', visibility: 'world' }, { source_id: 'default' });
  const accepted = ['白鹭项目预算1200万元', '松林项目已验收', '松林项目预算800000元'];
  candidates = ['白鹭项目已验收', '松林项目预算1200万元', '白鹭项目预算80万元', ...accepted, '松林项目已验收。'].map((fact,i) =>
    ({ fact, evidence: text, kind: 'event', notability: 'high', transient: false, supersedes: i === 0 ? Number(previous.id) : null }));
  const receipt = await runAmbientWriteback(engine, { sourceId: 'default', text, provenance: 'PMBrain 外部会话 / Hook', sessionId: 'scoped-evidence' });
  const stored = await engine.listFactsBySession('default', 'scoped-evidence');
  expect(stored.map(row => row.fact).sort()).toEqual(accepted.sort());
  expect(receipt).toMatchObject({ inserted: 3, superseded: 0, duplicate: 0 });
  const original = stored.find(row => row.fact.startsWith('白鹭'));
  expect(JSON.parse(original!.context!).evidence).toBe('白鹭项目预算1,200万元，尚未验收；');
  expect((await findAmbientFacts(engine, { sourceId: 'default', query: '白鹭项目验收' })).map(row => row.fact)).toContain('白鹭项目计划月底验收');
});

test('外部上下文按完整项目编号先过滤再截断，短编号不会匹配长编号', async () => {
  const wanted = '项目R-7预算为17万元';
  await engine.insertFact({ fact: wanted, kind: 'fact', source: 'manual', visibility: 'world' }, { source_id: 'default' });
  for (let i=0; i<9; i++) await engine.insertFact({ fact: '项目R-7' + i + '预算待核对', kind: 'fact', source: 'manual', visibility: 'world' }, { source_id: 'default' });
  const pack = await operationsByName.context_pack.handler(context(), { session_id: 'code-scope', query: '项目 R-7 的预算' }) as { text: string };
  expect(pack.text).toContain(wanted);
  expect(pack.text).not.toContain('预算待核对');
  expect((await findAmbientFacts(engine, { sourceId: 'default', query: '项目R-7', limit: 1 }))[0]?.fact).toBe(wanted);
});
