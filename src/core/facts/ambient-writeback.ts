import type { BrainEngine, FactRow } from '../engine.ts';
import { loadConfigFileOnly } from '../config.ts';
import { extractCandidates } from '../context/entity-salience.ts';
import { resolveEntitiesToPointers } from '../context/retrieval-reflex.ts';
import { extractFactsFromTurn, getFactsExtractionModel, isFactsExtractionEnabled, type ExtractInput, type ExtractedFact } from './extract.ts';
import { gateAmbientMemoryTurn } from './ambient-policy.ts';
import { ambientQueryTopics, conflictsWithProject, findAmbientFacts } from './ambient-recall.ts';
import { resolveWritebackConfig } from './writeback-config.ts';
import { writeSingleFact } from './write-single.ts';
import { FactWithdrawnError, MemoryRuleError } from './withdrawal.ts';
import { isAvailable } from '../ai/gateway.ts';
import { scanText } from '../secret-scan.ts';

const planned = /计划|安排|定于|定在|排在|将于|预计|约在|排期|预定|改到|改期至|改至|延至|推迟到|\b(?:planned|scheduled|due)\b/iu;
const completed = /已经(?:完成|验收|上线|交付)|已(?:完成|通过|验收|上线|交付)|验收(?:结束|完成)|\b(?:completed|delivered|launched)\b/iu;

function findCompletedPlan(known: FactRow[], fact: ExtractedFact, visibility: 'world' | 'private'): FactRow | undefined {
  if ((fact.kind !== 'event' && fact.kind !== 'fact') || !completed.test(fact.userEvidence ?? '') || !completed.test(fact.fact)) return;
  const evidence = (fact.userEvidence ?? '').toLowerCase().replace(/\s+/gu, '');
  const factText = fact.fact.toLowerCase().replace(/\s+/gu, '');
  const topics = ambientQueryTopics(evidence);
  if (topics.length !== 1 || !factText.includes(topics[0])) return;
  const topic = topics[0];
  const matches = known.filter(row => {
    if (row.visibility !== visibility || (row.kind !== 'event' && row.kind !== 'commitment') || completed.test(row.fact)) return false;
    const old = row.fact.toLowerCase().replace(/\s+/gu, '');
    const start = old.indexOf(topic);
    if (start < 0) return false;
    const detail = old.slice(start + topic.length);
    const schedule = detail.search(planned);
    if (schedule < 0) return false;
    const milestone = detail.slice(0, schedule).replace(/^[的：:，,、]+|[：:，,、]+$/gu, '');
    return milestone.length >= 4 && evidence.includes(milestone) && factText.includes(milestone);
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export function ambientKnownFacts(rows: FactRow[]): NonNullable<ExtractInput['knownFacts']> {
  return rows.map(row => ({ id: Number(row.id), fact: row.fact, kind: row.kind, validFrom: new Date(row.valid_from).toISOString() }));
}

function mayReplace(target: FactRow, fact: ExtractedFact, visibility: 'world' | 'private'): boolean {
  if (target.visibility !== visibility || !!target.entity_slug !== !!fact.entity_slug) return false;
  if (conflictsWithProject(ambientQueryTopics(fact.fact), target.fact)) return false;
  if (target.kind === fact.kind) {
    return !!target.valid_until === !!fact.valid_until || !!target.entity_slug && ['commitment', 'event', 'fact'].includes(fact.kind);
  }
  return !!target.entity_slug && target.kind === 'commitment' && fact.kind === 'event' && !fact.valid_until
    && planned.test(target.fact) && completed.test(fact.userEvidence ?? '');
}

export async function writeAmbientFact(engine: BrainEngine, input: {
  sourceId: string;
  fact: ExtractedFact;
  provenance: string;
  sessionId?: string | null;
  visibility: 'world' | 'private';
  validFrom: Date;
  context?: Record<string, string>;
  known: FactRow[];
  canWrite: (scoped?: BrainEngine) => Promise<boolean>;
}) {
  const evidenceMatch = findCompletedPlan(input.known, input.fact, input.visibility);
  const fact: ExtractedFact = evidenceMatch
    ? { ...input.fact, kind: 'event', entity_slug: evidenceMatch.entity_slug ?? input.fact.entity_slug, valid_until: null }
    : input.fact;
  if (fact.valid_until && new Date(fact.valid_until).getTime() <= Date.now()) return;
  let target = evidenceMatch ?? input.known.find(row => Number(row.id) === fact.supersedes);
  if (target && !evidenceMatch && !mayReplace(target, fact, input.visibility)) target = undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (target && new Date(target.valid_from).getTime() > input.validFrom.getTime()) return;
    try {
      return await writeSingleFact(engine, input.sourceId, {
        databaseOnly: true, exactDedup: true, explicitReplacementOnly: true, fact: fact.fact, kind: fact.kind,
        entity: fact.entity_slug, provenance: input.provenance, sessionId: input.sessionId,
        context: JSON.stringify({ ...input.context, evidence: fact.userEvidence }),
        visibility: input.visibility, confidence: fact.confidence, notability: fact.notability, validFrom: input.validFrom,
        validUntil: fact.valid_until, embedding: fact.embedding ?? null, supersedeId: target ? Number(target.id) : undefined,
        canWrite: input.canWrite,
      });
    } catch (error) {
      if (target && error instanceof MemoryRuleError && error.rule === 'target_superseded') {
        const [next] = await engine.executeRaw<FactRow>(`SELECT f.* FROM facts previous JOIN facts f ON f.id=previous.superseded_by
          AND f.source_id=previous.source_id AND f.visibility=previous.visibility AND f.entity_slug IS NOT DISTINCT FROM previous.entity_slug
          WHERE previous.id=$1 AND previous.source_id=$2`, [Number(target.id), input.sourceId]);
        if (!next || !mayReplace(next, fact, input.visibility)) return;
        target = next;
        continue;
      }
      if (error instanceof FactWithdrawnError || error instanceof MemoryRuleError) return;
      throw error;
    }
  }
}

export async function prepareAmbientContext(engine: BrainEngine, input: {
  sourceId: string; text: string; sessionId?: string | null; entityHints?: string[]; visibility: 'world' | 'private';
}) {
  const pointers = await resolveEntitiesToPointers(engine, input.sourceId, extractCandidates(input.text), { maxPointers: 4, suppression: 'slug-only' });
  const entityHints = [...new Set([...(pointers?.pointers.map(row => row.slug) ?? []), ...(input.entityHints ?? [])])].slice(0, 5);
  const known = await findAmbientFacts(engine, { sourceId: input.sourceId, query: input.text, entities: entityHints,
    sessionId: input.sessionId, visibility: input.visibility, limit: 10 });
  return { entityHints, known: known.filter(row => !scanText(row.fact).length) };
}

export async function runAmbientWriteback(engine: BrainEngine, input: {
  text: string; sourceId: string; provenance: string; sessionId?: string | null; entityHints?: string[];
  context?: string[]; validFrom?: Date; privateOnly?: boolean; remote?: boolean; signal?: AbortSignal;
}) {
  const result = { inserted: 0, duplicate: 0, superseded: 0, fact_ids: [] as number[] };
  const validFrom = input.validFrom ?? new Date();
  const gate = gateAmbientMemoryTurn(input.text);
  if (!gate.ok) return { ...result, skipped: gate.reason };
  const cfg = await resolveWritebackConfig(engine, loadConfigFileOnly());
  if (!cfg.enabled || cfg.mode === 'off' || !await isFactsExtractionEnabled(engine)) return { ...result, skipped: 'extraction_disabled' };
  const mode = cfg.mode;
  const visibility = input.privateOnly ? 'private' : cfg.visibility;
  const canWrite = async (scoped = engine) => {
    input.signal?.throwIfAborted();
    if (scoped !== engine) {
      await scoped.executeRaw("SELECT key FROM config WHERE key IN ('memory.auto_writeback','facts.default_visibility','facts.extraction_enabled') FOR SHARE");
    }
    const live = await resolveWritebackConfig(scoped, loadConfigFileOnly());
    return live.enabled && live.mode === mode && (visibility === 'private' || live.visibility === 'world')
      && await isFactsExtractionEnabled(scoped)
      && (await scoped.executeRaw('SELECT id FROM sources WHERE id=$1 AND archived=false FOR SHARE', [input.sourceId])).length > 0;
  };
  if (!await canWrite()) return { ...result, skipped: 'source_or_policy_changed' };
  const model = await getFactsExtractionModel(engine);
  if (!isAvailable('chat', model)) throw new Error('未配置可用模型，无法提炼对话记忆');
  const { entityHints, known } = await prepareAmbientContext(engine, {
    ...input, text: gate.normalized, visibility: input.remote ? 'world' : visibility,
  });
  const facts = await extractFactsFromTurn({
    turnText: gate.normalized, source: input.provenance, sessionId: input.sessionId, engine, model, entityHints,
    knownFacts: ambientKnownFacts(known), maxFactsPerTurn: 8, transientTtl: cfg.transient_ttl,
    ambient: { mode, context: input.context }, validFrom, abortSignal: input.signal, throwOnError: true,
  });
  for (const fact of facts) {
    const written = await writeAmbientFact(engine, { ...input, fact, validFrom, visibility, known, canWrite, context: { turnHash: gate.hash24 } });
    if (!written) continue;
    result[written.status]++;
    result.fact_ids.push(written.id);
  }
  return result;
}
