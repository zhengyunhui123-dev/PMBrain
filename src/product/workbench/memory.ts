import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join, toNamespacedPath } from 'node:path';
import type { BrainEngine, FactRow } from '../../core/engine';
import { loadConfigFileOnly } from '../../core/config';
import { resolveWritebackConfig } from '../../core/facts/writeback-config';
import { gateAmbientMemoryTurn, isAmbientMemoryNoise } from '../../core/facts/ambient-policy';
import { ambientKnownFacts, prepareAmbientContext, writeAmbientFact } from '../../core/facts/ambient-writeback';
import { currentMemoryPageSql } from '../../core/pmbrain-adapters/memory-projections';
import { ACTIVE_FACT_SQL, USEFUL_FACT_SQL, ambientQueryTopics, conflictsWithProject, findAmbientFacts } from '../../core/facts/ambient-recall';
import { extractFactsFromTurn, isFactsExtractionEnabled } from '../../core/facts/extract';
import { forgetFactInFence } from '../../core/facts/forget';
import { importFromContent } from '../../core/import-file';
import { extractCandidatesFromWindow, type WindowTurn } from '../../core/context/entity-salience';
import { resolveEntitiesToPointers } from '../../core/context/retrieval-reflex';
import { scanText } from '../../core/secret-scan';
import { estimateTokens } from './context';
import { isAvailable, getConfiguredEmbeddingModel } from '../../core/ai/gateway';
import { prepareLinkReconciliation } from '../../core/link-reconciliation';
import {resolveModel} from '../../core/model-config';
import type { ConsoleRun } from '../../commands/natural-lang/types';
import type { WorkbenchCitation, WorkbenchConversation, WorkbenchMemory, WorkbenchMessage } from '../../../shared/workbench';
import { WorkbenchStore } from './store';
import { memoryVersion } from './memory-identity';
import { replaceDerivedLinks } from '../../core/derived-links';
import { lockRelationPages, readRelationSnapshot } from '../../core/pmbrain-adapters/relation-writer';
import { changeLabels } from '../../core/mentions/project-changes';
import { buildContextPack } from '../../core/context/context-pack';
import { appendCheckpointManifest } from '../../core/context/session-state';
import { hybridSearch } from '../../core/search/hybrid';
import { refreshWorkbenchMemoryArchives } from './memory-lifecycle';
import type { MaintenanceCheckpoint } from '../tasks/types';
export { memoryVersion } from './memory-identity';

export interface WorkbenchMemoryTask { root: string; conversationId: string; messageId: string; hash: string; sourceId: string; retire?: boolean; timeoutMs?: number; knowledgeCheckpoint?: MaintenanceCheckpoint }

export class WorkbenchMemoryCoordinator {
  private scanning = false;
  private closed = false;
  private scanningDone = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  constructor(private engine: BrainEngine, private store: WorkbenchStore, private submit: (input: WorkbenchMemoryTask, key: string) => Promise<ConsoleRun>, private getRun: (id: string) => Promise<ConsoleRun | null>) {}
  start() { this.closed = false; if (!this.timer) { this.timer = setInterval(() => void this.scan().catch(error => console.error('[workbench memory]', error)), 15000); this.timer.unref?.(); void this.scan().catch(error => console.error('[workbench memory]', error)); } }
  close() { this.closed = true; if (this.timer) clearInterval(this.timer); this.timer = undefined; return this.scanningDone; }
  async capture(conversation: WorkbenchConversation, message: WorkbenchMessage): Promise<WorkbenchMemory> {
    const sourceId = conversation.sourceId ?? 'default';
    const wb = await resolveWritebackConfig(this.engine, loadConfigFileOnly());
    const state: WorkbenchMemory = { sourceId, hash: memoryVersion(message), capturedAt: message.memory?.capturedAt ?? message.createdAt, mode: wb.mode, visibility: wb.visibility, ttl: wb.transient_ttl, status: 'held' };
    try {
    const sources = await this.engine.executeRaw('SELECT id FROM sources WHERE id=$1 AND archived=false', [sourceId]);
    if (wb.enabled && !wb.read_error && !wb.plane_drift && wb.mode_valid && sources.length) {
      if (!gateAmbientMemoryTurn(message.text, { minChars: 2, maxChars: 32000, maxBytes: 128000 }).ok) return { ...state, status: 'complete', factIds: [] };
      await resolveModel(this.engine,{configKey:'facts.extraction_model',tier:'reasoning',fallback:conversation.model});
    }
    return { ...state,
      status: wb.read_error || !sources.length || wb.plane_drift || !wb.mode_valid ? 'held' : wb.enabled ? 'pending' : 'off',
      ...(!sources.length ? { error: '记忆知识来源不存在或已归档' } : wb.read_error ? { error: '无法读取记忆配置' } : wb.plane_drift ? { error: '文件与数据库的记忆开关不一致' } : {}) };
    } catch (error) { return { ...state, error: error instanceof Error ? error.message : String(error) }; }
  }
  settled = async (id: string) => { await this.scan(id); };
  async scan(id?: string) {
    if (this.scanning || this.closed) return;
    this.scanning = true;
    let finish!: () => void;
    this.scanningDone = new Promise<void>(resolve => { finish = resolve; });
    try {
      const conversations = id ? [this.store.get(id)] : this.store.list();
      await refreshWorkbenchMemoryArchives(this.engine, this.store, conversations.filter(row => !row.messages.some(message => message.status==='running')));
      for (const conversation of conversations) {
        if (this.closed) return;
        if (conversation.messages.some(message => message.status === 'running')) continue;
        const active = new Set(conversation.messages.filter(message => message.memory).map(message => `${message.id}:${message.memory!.hash}`));
        const retired = (conversation.revisions ?? []).flatMap(revision => revision.messages).filter(message => message.role === 'user' && message.memory?.hash && !active.has(`${message.id}:${message.memory.hash}`));
        for (const message of [...retired, ...conversation.messages]) {
          if (this.closed) return;
          let memory = message.memory;
          if (memory?.status === 'held' && message.role === 'user' && !retired.includes(message)) {
            const captured = await this.capture(conversation, message);
            memory = { ...memory, ...captured, mode: captured.status === 'held' && memory.mode !== 'off' ? memory.mode : memory.mode === 'salient' && captured.mode !== 'off' ? 'salient' : captured.mode, capturedAt: memory.capturedAt, visibility: memory.mode !== 'off' && memory.visibility === 'private' ? 'private' : captured.visibility, ttl: memory.mode !== 'off' ? memory.ttl : captured.ttl, error: captured.error };
            const latest = this.store.get(conversation.id);
            const live = latest.messages.find(row => row.id === message.id);
            if (!live || memoryVersion(live) !== memory.hash) continue;
            if (live.memory?.hash !== memory.hash) { live.memory = memory; this.store.save(latest); }
            this.store.saveMemory(conversation.id, message.id, memory);
            if (memory.status === 'held') continue;
          }
          const retire = retired.includes(message);
          if (!memory?.hash || memory.mode === 'off' || memory.status === 'off' || memory.status === 'superseded' && (!retire || memory.archiveRetired)) continue;
          if (!retire && memory.visibility === 'private') await repairWorkbenchArchiveVisibility(this.engine, conversation.id, message.id, memory);
          if (memory.taskId) {
            const task = await this.getRun(memory.taskId);
            if (task && ['queued', 'running'].includes(task.status)) continue;
            if (!retire && task?.status === 'failed') { this.store.saveMemory(conversation.id, message.id, { ...memory, status: 'failed', error: task.error ?? '记忆任务已中断，请在任务中心继续' }); continue; }
          }
          if (!retire && ['complete', 'failed'].includes(memory.status)) continue;
          const input = { root: this.store.root, conversationId: conversation.id, messageId: message.id, hash: memory.hash, sourceId: memory.sourceId, retire };
          const key = `workbench-memory:${createHash('sha256').update(JSON.stringify([input.root, input.sourceId, input.conversationId, input.messageId, input.hash, retire ? 'archive-v2' : false])).digest('hex')}`;
          const task = await this.submit(input, key);
          const latest = this.store.get(conversation.id);
          const current = [...latest.messages, ...(latest.revisions ?? []).flatMap(revision => revision.messages)].find(row => row.id === message.id && row.memory?.hash === memory.hash);
          if (current?.memory && !['complete', 'superseded'].includes(current.memory.status)) this.store.saveMemory(conversation.id, message.id, { ...current.memory, taskId: task.id, status: 'queued' });
        }
      }
    } finally { this.scanning = false; finish(); }
  }
}

async function repairWorkbenchArchiveVisibility(engine: BrainEngine, conversationId: string, messageId: string, memory: WorkbenchMemory) {
  const pages = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND slug LIKE $3 AND frontmatter->>'pmbrain_memory'='true' AND frontmatter->>'id'=$2 AND frontmatter->>'visibility' IS DISTINCT FROM 'private'", [memory.sourceId, `${messageId}-${memory.hash}`, `conversations/pmbrain/${conversationId}/%`]);
  for (const page of pages) await engine.transaction(async tx => {
    await tx.executeRaw('SELECT id FROM pages WHERE source_id=$1 AND slug=$2 FOR UPDATE', [memory.sourceId, page.slug]);
    const current = await tx.getPage(page.slug, { sourceId: memory.sourceId, includeDeleted: true });
    if (!current || current.frontmatter.pmbrain_memory !== true || current.frontmatter.id !== `${messageId}-${memory.hash}` || current.frontmatter.source_ref !== `pmbrain://conversations/${conversationId}/${messageId}` || current.frontmatter.visibility === 'private') return;
    await tx.putPage(page.slug, { ...current, frontmatter: { ...current.frontmatter, visibility: 'private' } }, { sourceId: memory.sourceId });
  });
}

type MemoryOrigin = { conversationId?: string; messageId?: string; hash?: string };

async function legacyArchiveFacts(engine: BrainEngine, sourceId: string, slugs: string[]) {
  const bySlug = new Map<string, Array<{ id: number; origin: MemoryOrigin }>>();
  if (!slugs.length) return bySlug;
  const rows = await engine.executeRaw<{ slug: string; id: number; context: string }>(
    `WITH candidates AS (
       SELECT f.id, f.context, substring(f.context FROM '"sourceSlug"[[:space:]]*:[[:space:]]*"([^"]+)"') AS slug
       FROM facts f WHERE f.source_id=$1 AND strpos(f.context, '"sourceSlug"')>0
     ), ranked AS (
       SELECT slug, id, context, row_number() OVER (PARTITION BY slug ORDER BY id DESC) AS position
       FROM candidates WHERE slug=ANY($2::text[])
     )
     SELECT slug, id, context FROM ranked WHERE position<=100 ORDER BY id DESC`, [sourceId, slugs]);
  for (const row of rows) {
    let origin: MemoryOrigin & { sourceSlug?: string };
    try { origin = JSON.parse(row.context); } catch { continue; }
    if (origin?.sourceSlug !== row.slug) continue;
    const group = bySlug.get(row.slug) ?? [];
    group.push({ id: Number(row.id), origin });
    bySlug.set(row.slug, group);
  }
  return bySlug;
}

export async function recallWorkbenchMemory(engine: BrainEngine, opts: { sourceId: string; query: string; sessionId?: string; budget?: number; window?: WindowTurn[]; lexicalOnly?: boolean }): Promise<WorkbenchCitation[]> {
  if (!opts.query.trim() || !(await engine.executeRaw('SELECT id FROM sources WHERE id=$1 AND archived=false', [opts.sourceId])).length) return [];
  const entities = extractCandidatesFromWindow(opts.window ?? [{ role: 'user', text: opts.query }]).map(item => item.query);
  const pack = opts.sessionId ? await buildContextPack(engine, { clientId: 'pmbrain:workbench', sourceId: opts.sourceId,
    sessionId: opts.sessionId, entities, query: opts.query }) : undefined;
  const pointers = pack?.pointers ?? (await resolveEntitiesToPointers(engine, opts.sourceId, entities.map(query => ({ display: query, query })), { maxPointers: 8, suppression: 'slug-only' }))?.pointers ?? [];
  const matches = opts.lexicalOnly
    ? await engine.searchKeyword(opts.query, { sourceId: opts.sourceId, limit: 12, orFallback: true })
    : await hybridSearch(engine, opts.query, { sourceId: opts.sourceId, limit: 12, expansion: false });
  const words = [...new Set([...new Intl.Segmenter('zh', { granularity: 'word' }).segment(opts.query)].filter(item => item.isWordLike && item.segment.length >= 2).map(item => item.segment))].slice(0, 8);
  if (!matches.length) for (const word of words) matches.push(...await engine.searchKeyword(word, { sourceId: opts.sourceId, limit: 12 }));
  const slugs = [...new Set([...(pack?.checkpoints.map(item => item.slug) ?? []), ...matches.filter(row => row.source_id === opts.sourceId).map(row => row.slug)])].slice(0, 22);
  const restored = [...new Set([...(pack?.checkpoints.map(item => item.slug) ?? []), ...(pack?.pointers.map(item => item.slug) ?? [])])].slice(0, 10);
  const wanted = [...new Set([...restored, ...slugs.filter(slug => slug.startsWith('conversations/pmbrain/'))])];
  const pages = wanted.length ? await engine.executeRaw<{ slug: string; title: string; frontmatter: Record<string, unknown>; snippet: string | null }>(
    `SELECT p.slug,p.title,p.frontmatter,
       CASE WHEN p.slug=ANY($3::text[]) AND NOT (p.slug LIKE 'conversations/pmbrain/%' AND p.frontmatter->'pmbrain_memory' IS NOT DISTINCT FROM 'true'::jsonb)
         THEN left(p.compiled_truth,1600)||chr(10)||left(p.timeline,1600) END AS snippet
     FROM pages p WHERE p.source_id=$1 AND p.slug=ANY($2::text[]) AND p.deleted_at IS NULL AND ${currentMemoryPageSql('p')}`,
    [opts.sourceId, wanted, restored]) : [];
  const pageBySlug = new Map(pages.map(page => [page.slug, page]));
  const restoredPages: WorkbenchCitation[] = (pack?.newer_mentions ?? []).map(row => {
    const dateLabel = row.date_source === 'updated_at' ? '更新' : '资料日期';
    const labels = [`${dateLabel} ${row.date.slice(0, 10)}`, ...changeLabels(row.claims)];
    if (row.budget?.conflict) labels.push('预算金额冲突');
    if (row.budget?.status === 'proposal') labels.push('预算提案');
    labels.push('请核对原文，提案不等于已批准');
    return { sourceId: opts.sourceId, slug: row.slug, title: row.title, snippet: `[${labels.join('，')}] ${row.preview}` };
  });
  for (const slug of restored) {
    const page = pageBySlug.get(slug);
    if (page?.snippet != null && !restoredPages.some(row => row.slug === slug)) restoredPages.push({ sourceId: opts.sourceId, slug, title: page.title, snippet: page.snippet.slice(0, 1600) });
  }
  const directFacts = await findAmbientFacts(engine, { sourceId: opts.sourceId, query: opts.query, entities: pointers.map(row => row.slug) });
  const ids = new Set(directFacts.map(row => Number(row.id)));
  const origins = new Map<number, MemoryOrigin>();
  const checkpoints: Array<{ slug: string; title: string }> = [];
  const archives = slugs.flatMap(slug => {
    const page = pageBySlug.get(slug);
    if (!page || page.frontmatter.pmbrain_memory !== true || !slug.startsWith('conversations/pmbrain/')) return [];
    const values = page.frontmatter.pmbrain_memory_fact_ids;
    const factIds = Array.isArray(values) ? values.map(Number).filter(Number.isSafeInteger) : [];
    const origin = page.frontmatter.pmbrain_memory_origin as MemoryOrigin | undefined;
    return [{ slug, title: page.title, references: factIds.map(id => ({ id, origin })) }];
  });
  const legacy = await legacyArchiveFacts(engine, opts.sourceId, archives.filter(page => !page.references.length).map(page => page.slug));
  for (const { slug, title, references } of archives) {
    const linked = references.length ? references : legacy.get(slug) ?? [];
    for (const { id, origin } of linked) {
      ids.add(id);
      if (origin && !origins.has(id)) origins.set(id, origin);
    }
    if (linked.length) checkpoints.push({ slug, title });
  }
  const rows = ids.size ? await engine.executeRaw<FactRow>(`SELECT f.* FROM facts f JOIN sources s ON s.id=f.source_id AND s.archived=false WHERE f.source_id=$1 AND f.id=ANY($2::bigint[]) AND ${ACTIVE_FACT_SQL} AND ${USEFUL_FACT_SQL} AND f.source IS DISTINCT FROM 'cli:extract-conversation-facts:terminal'`, [opts.sourceId, [...ids]]) : [];
  const order = new Map([...ids].map((id, index) => [id, index]));
  rows.sort((a, b) => order.get(Number(a.id))! - order.get(Number(b.id))!);
  let used = 0;
  const result: WorkbenchCitation[] = [];
  const topics = ambientQueryTopics(opts.query.slice(0, 240));
  for (const row of rows) {
    if (conflictsWithProject(topics, row.fact) || scanText(row.fact).length) continue;
    const cost = estimateTokens(row.fact) + 80;
    if (used + cost > (opts.budget ?? 1500) || result.length >= 10) continue;
    let origin: MemoryOrigin = {};
    if (row.context) { try { origin = JSON.parse(row.context); } catch {} }
    origin = origins.get(Number(row.id)) ?? origin;
    const kinds:Record<string,string>={event:'事件',preference:'偏好',commitment:'决定',belief:'观点',fact:'事实',idea:'想法'};
    result.push({ sourceId: opts.sourceId, slug: `memory/fact-${row.id}`, title: `${origin.conversationId?'对话记忆':'已保存事实'} · ${kinds[row.kind]??'事实'}`, snippet: row.fact, kind: 'memory', factId: Number(row.id), entitySlug: row.entity_slug, conversationId:origin.conversationId, messageId:origin.messageId, memoryHash:origin.hash });
    used += cost;
  }
  for (const page of restoredPages) {
    if (scanText(page.snippet).length) continue;
    const cost = estimateTokens(page.snippet) + 80;
    if (used + cost > (opts.budget ?? 1500) || result.length >= 10) continue;
    result.push(page); used += cost;
  }
  if (opts.sessionId && result.length && checkpoints.length) await appendCheckpointManifest(engine, opts.sourceId, 'pmbrain:workbench', opts.sessionId, checkpoints.slice(0, 3), createHash('sha256').update(opts.query).digest('hex'));
  return result;
}

export async function runWorkbenchMemoryTask(engine: BrainEngine, input: WorkbenchMemoryTask, signal: AbortSignal, deps: { extract?: typeof extractFactsFromTurn; organize?: (path: string, sourceId: string) => Promise<unknown>; ownerJobId?:number|null; ownerToken?:string } = {}): Promise<Record<string, unknown>> {
  const store = new WorkbenchStore(input.root);
  let conversation: WorkbenchConversation;
  try { conversation = store.get(input.conversationId); } catch (error) { if (error instanceof Error && error.message === '会话不存在') return { status: 'cancelled' }; throw error; }
  const message = (input.retire ? (conversation.revisions ?? []).flatMap(row => row.messages) : conversation.messages).find(row => row.id === input.messageId && row.memory?.hash === input.hash);
  if (!message?.memory || message.role !== 'user' || message.memory.sourceId !== input.sourceId) return { status: 'cancelled' };
  let state = { ...message.memory };
  const leaseValid=async(scoped:BrainEngine)=>!deps.ownerJobId||!deps.ownerToken||(await scoped.executeRaw('SELECT id FROM minion_jobs WHERE id=$1 AND status=$2 AND lock_token=$3 AND lock_until>now()',[deps.ownerJobId,'active',deps.ownerToken])).length>0;
  if(!await leaseValid(engine))throw new Error('记忆任务执行租约已失效');
  if(deps.ownerJobId&&deps.ownerToken){state.taskId=`task-${deps.ownerJobId}`;state.epoch=createHash('sha256').update(deps.ownerToken).digest('hex');store.saveMemory(input.conversationId,message.id,state,true);}
  if (input.retire) {
    const current = conversation.messages.some(row => row.id === input.messageId && row.memory?.hash === input.hash);
    if (current) return { status: 'cancelled' };
    const remaining=new Set(store.list().flatMap(row=>row.messages.flatMap(item=>item.memory?.sourceId===input.sourceId&&(row.id!==input.conversationId||item.id!==input.messageId||item.memory.hash!==input.hash)?item.memory.factIds??[]:[])));
    for (const id of state.factIds ?? []) {
      signal.throwIfAborted();
      if(remaining.has(id))continue;
      const rows = await engine.executeRaw<{context:string|null}>('SELECT context FROM facts WHERE id=$1 AND source_id=$2', [id, input.sourceId]);
      let owned=false;
      try{const origin=JSON.parse(rows[0]?.context??'null');const original=store.get(origin.conversationId);owned=[...original.messages,...(original.revisions??[]).flatMap(row=>row.messages)].some(row=>row.id===origin.messageId&&row.memory?.sourceId===input.sourceId&&row.memory.hash===origin.hash);}catch{}
      if (owned) await forgetFactInFence(engine, id, { sourceId: input.sourceId, reason: '用户编辑会话，原分支已被替换' });
    }
    const archives = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id=$1 AND slug LIKE $3 AND frontmatter->>'pmbrain_memory'='true' AND frontmatter->>'id'=$2", [input.sourceId, `${message.id}-${input.hash}`, `conversations/pmbrain/${conversation.id}/%`]);
    for (const archive of archives) {
      signal.throwIfAborted();
      await engine.transaction(async tx => {
        await lockRelationPages(tx, [{ sourceId: input.sourceId, slug: archive.slug }]);
        const snapshot = await readRelationSnapshot(tx, archive.slug, input.sourceId);
        if (!snapshot || snapshot.page.deleted_at || snapshot.page.frontmatter.pmbrain_memory !== true || snapshot.page.frontmatter.id !== `${message.id}-${input.hash}` || snapshot.page.frontmatter.source_ref !== `pmbrain://conversations/${conversation.id}/${message.id}`) return;
        if (!await leaseValid(tx)) throw new Error('记忆任务执行租约已失效');
        await replaceDerivedLinks(tx, { slug: archive.slug, sourceId: input.sourceId, expectedRevision: snapshot.revision, sourceIncarnation: snapshot.sourceIncarnation }, [], { includeFrontmatter: true, wanted: { producers: ['body', 'frontmatter'], rows: [] } });
        await tx.softDeletePage(archive.slug, { sourceId: input.sourceId });
        signal.throwIfAborted();
      });
    }
    const corpus = toNamespacedPath(join(input.root, 'memory', conversation.id, `${createHash('sha256').update(`${message.id}:${input.hash}`).digest('hex')}.md`));
    try { unlinkSync(corpus); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    store.saveMemory(input.conversationId, message.id, { ...state, status: 'superseded', archiveRetired: true });
    return { status: 'completed', retired: state.factIds?.length ?? 0 };
  }
  if (state.status === 'complete' || state.mode === 'off' || state.status === 'off') return { status: 'completed', factIds: state.factIds ?? [] };
  const captureMode = state.mode;
  const canWrite = async (scoped: BrainEngine = engine) => {
    signal.throwIfAborted();
    const live = store.get(input.conversationId).messages.find(row => row.id === message.id);
    if(scoped!==engine)await scoped.executeRaw("SELECT key FROM config WHERE key IN ('memory.auto_writeback','facts.default_visibility','facts.extraction_enabled') FOR SHARE");
    const config = await resolveWritebackConfig(scoped, loadConfigFileOnly());
    const sources = await scoped.executeRaw('SELECT id FROM sources WHERE id=$1 AND archived=false FOR SHARE', [input.sourceId]);
    return live?.memory?.hash === input.hash && memoryVersion(live) === input.hash && config.enabled && !(config.visibility==='private'&&state.visibility==='world') && sources.length > 0 && await leaseValid(scoped) && await isFactsExtractionEnabled(scoped);
  };
  if (!await canWrite()) throw new Error('记忆写入已停止：配置关闭、来源不可用或会话已改变');
  const gated = gateAmbientMemoryTurn(message.text, { minChars: 2, maxChars: 32000, maxBytes: 128000 });
  if (!gated.ok) { store.saveMemory(input.conversationId, message.id, { ...state, status: 'complete', factIds: [],error:undefined }); return { status: 'completed', skipped: gated.reason }; }
  state = { ...state, status: 'running', error:undefined,factIds: state.factIds ?? [], completedParts: state.completedParts ?? [] };
  store.saveMemory(input.conversationId, message.id, state);
  let archiveSlug = `conversations/pmbrain/${conversation.id}/${message.id}-${input.hash.slice(0, 12)}`;
  try {
    const { known, entityHints } = await prepareAmbientContext(engine, { sourceId: input.sourceId, text: gated.normalized,
      sessionId: conversation.id, visibility: state.visibility });
    const context = conversation.messages.slice(0, conversation.messages.findIndex(row => row.id === message.id))
      .filter(row => row.role === 'user').slice(-4).flatMap(row => {
        const gated = gateAmbientMemoryTurn(row.text, { minChars: 2 });
        return gated.ok ? [gated.normalized.slice(0, 500)] : [];
      });
    const validFrom = new Date(state.capturedAt);
    const provenance = `PMBrain 知识助手 / ${conversation.id} / ${message.id} / ${input.hash} / ${state.capturedAt}`;
    const selectedModel=await resolveModel(engine,{configKey:'facts.extraction_model',tier:'reasoning',fallback:conversation.model});
    const extractionModel=selectedModel.includes(':')?selectedModel:`anthropic:${selectedModel}`;
    if(!deps.extract&&!isAvailable('chat',extractionModel))throw new Error('未配置可用模型，无法提炼对话记忆');
    const parts = gated.normalized.match(/[\s\S]{1,7000}/g) ?? [];
    for (let index = 0; index < parts.length; index++) {
      if (state.completedParts!.includes(index)) continue;
      if (!await canWrite()) throw new Error('记忆写入已停止：配置关闭或会话已改变');
      const facts = await (deps.extract ?? extractFactsFromTurn)({ turnText: parts[index], source: provenance, sessionId: conversation.id,
        engine, entityHints, maxFactsPerTurn: 8, model: extractionModel, transientTtl: state.ttl, validFrom,
        knownFacts: ambientKnownFacts(known), ambient: { mode: captureMode, context }, abortSignal: signal, throwOnError: true });
      for (const fact of facts) {
        const wb = await resolveWritebackConfig(engine, loadConfigFileOnly());
        if(wb.visibility==='private')state.visibility='private';
        if ((state.mode === 'salient' || wb.mode === 'salient') && fact.notability === 'low') continue;
        if (scanText(fact.fact).length || isAmbientMemoryNoise(fact.fact)) continue;
        const written = await writeAmbientFact(engine, { sourceId: input.sourceId, fact, provenance,
          sessionId: conversation.id, context: { conversationId: conversation.id, messageId: message.id, hash: input.hash, sourceSlug: archiveSlug },
          visibility: state.visibility, validFrom: fact.valid_from ?? validFrom, known, canWrite });
        if (!written) continue;
        if (!state.factIds!.includes(written.id)) state.factIds!.push(written.id);
        store.saveMemory(input.conversationId, message.id, state);
      }
      state.completedParts!.push(index);
      store.saveMemory(input.conversationId, message.id, state);
    }
    if (!await canWrite()) throw new Error('记忆写入已停止：配置关闭或会话已改变');
    const facts = state.factIds!.length ? await engine.executeRaw<{ fact: string; entity_slug: string | null; valid_until:Date|null;visibility:string }>('SELECT fact, entity_slug,valid_until,visibility FROM facts WHERE source_id=$1 AND id=ANY($2::bigint[]) AND expired_at IS NULL AND (valid_until IS NULL OR valid_until>now())', [input.sourceId, state.factIds]) : [];
    if (facts.length) {
      const content = `---\nid: ${message.id}-${input.hash}\nsource_ref: pmbrain://conversations/${conversation.id}/${message.id}\ntitle: 对话记忆 ${state.capturedAt.slice(0, 10)}\ntype: conversation\ndream_generated: true\npmbrain_memory: true\npmbrain_memory_fact_ids: ${JSON.stringify(state.factIds)}\npmbrain_memory_origin: ${JSON.stringify({ conversationId: conversation.id, messageId: message.id, hash: input.hash })}\nvisibility: ${state.visibility}\nprivate: ${state.visibility === 'private'}\n---\n\n[对话出处](pmbrain://conversations/${conversation.id}/${message.id}?hash=${input.hash})\n\n${facts.map(row => `- ${row.fact}${row.entity_slug ? ` [[${row.entity_slug}]]` : ''}`).join('\n')}\n`;
      const imported=await importFromContent(engine, archiveSlug, content, { sourceId: input.sourceId, noEmbed: !getConfiguredEmbeddingModel(), source_kind: 'workbench-memory', source_uri: `pmbrain://conversations/${conversation.id}/${message.id}`, ingested_via: 'workbench:memory' });
      if(imported.error)throw new Error(imported.error);
      archiveSlug=imported.slug;
      state.archiveSlug = archiveSlug;
      store.saveMemory(input.conversationId, message.id, state);
      const reconcile=await prepareLinkReconciliation(engine);
      await reconcile(archiveSlug,input.sourceId,{includeFrontmatter:true});
      const stable=facts.filter(row=>row.valid_until===null&&row.visibility==='world');
      if (deps.organize&&state.visibility==='world'&&stable.length) {
        const dir = join(input.root, 'memory', conversation.id); mkdirSync(dir, { recursive: true, mode: 0o700 });
        const path = toNamespacedPath(join(dir, `${createHash('sha256').update(`${message.id}:${input.hash}`).digest('hex')}.md`));
        writeFileSync(`${path}.tmp`, `# 对话记忆 ${state.capturedAt}\n\n${stable.map(row=>`- ${row.fact}${row.entity_slug?` [[${row.entity_slug}]]`:''}`).join('\n')}\n`, { mode: 0o600 }); renameSync(`${path}.tmp`, path);
        await deps.organize(path, input.sourceId);
      }
    }
    store.saveMemory(input.conversationId, message.id, { ...state, status: 'complete', error: undefined });
    await refreshWorkbenchMemoryArchives(engine, store, store.list(), input.sourceId);
    return { status: 'completed', factIds: state.factIds, archiveSlug: facts.length ? archiveSlug : undefined };
  } catch (error) {
    store.saveMemory(input.conversationId, message.id, { ...state, status: 'failed', error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}
