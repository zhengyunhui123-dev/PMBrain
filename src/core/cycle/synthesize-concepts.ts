// v0.41 T6 — synthesize_concepts cycle phase.
//
// Groups atoms by frontmatter concept labels. Labels that differ only by
// case, spacing, or punctuation share one group. A longer label with one
// known suffix collapses onto a unique shorter label or an existing concept
// title. Ambiguous or generic short cores stay separate. Embedding
// similarity is not used. T1 ≥10 and T2 ≥5 ask the model for a narrative;
// T3 uses a deterministic narrative. Model failures keep that narrative.
//
// Sequencing:
//   1. Query all atom-typed pages from DB (excluding imported_from
//      marker → atoms already extracted by your OpenClaw don't get
//      re-synthesized as concepts here; their original concept pages
//      come through greenfield import already).
//   2. Group by `concepts:` frontmatter field on each atom (when the
//      Haiku 3-check from extract_atoms decides "this atom is about
//      concept X", it stamps the field).
//   3. For each group with count ≥2: assign tier (T1/T2/T3/T4 by count).
//   4. For T1/T2 groups: Sonnet call to produce a 1-paragraph narrative.
//      For T3/T4: deterministic stub narrative.
//   5. Write concept-typed pages.

import type { Page } from '../types.ts';
import type { BrainEngine } from '../engine.ts';
import { createHash } from 'node:crypto';
import { readPhaseBudget } from './phase-budget.ts';
import { BudgetTracker, BudgetExhausted, loadPricingOverrides } from '../budget/budget-tracker.ts';
import type { PhaseResult } from '../cycle.ts';
import type { ProgressReporter } from '../progress.ts';
import { writeReceipt } from '../extract/receipt-writer.ts';
import { throwIfAborted } from '../abort-check.ts';
import { upsertExtractRollup } from '../extract/rollup-writer.ts';
import { chat as gatewayChat, isAvailable } from '../ai/gateway.ts';
import { importFromContent } from '../import-file.ts';
import { serializeMarkdown } from '../markdown.ts';
import {
  CONCLUSION_CURRENT,
  CONCLUSION_CURRENT_LABEL,
  CONCLUSION_PENDING,
  CONCLUSION_PENDING_LABEL,
} from '../search/conclusion-review.ts';
import { validateSlug } from '../utils.ts';
import { dreamModelDetails, resolveDreamModel } from './model-routing.ts';
import { defaultMaxOutputTokens } from '../ai/model-compatibility.ts';
import { modelTurnRequestPolicy } from '../ai/chat-request-runtime.ts';

const DEFAULT_BUDGET_USD = 1.5;
const CITED_ATOM_LIMIT = 5;
const TIER_T1_MIN = 10;
const TIER_T2_MIN = 5;
const TIER_T3_MIN = 2;
const CONCEPT_SUFFIXES = ['流程', '方法', '模式', '机制', '概念', '股份', '公司'];
const GENERIC_CONCEPT_CORES = new Set(['系统', '项目', '模型', '平台', '方案', '功能', '问题', '数据', '内容', '工作', '研究', '产品', '用户', '技术', '公司']);

export function conceptLabelKey(label: string): string {
  return label.normalize('NFKC').toLowerCase().replace(/[\s_·.。\-]+/gu, '');
}

export function collapseConceptLabels(labels: string[], existingTitles: string[] = []): Map<string, string> {
  const display = new Map<string, string>();
  const keys = new Set<string>();
  const remember = (raw: string) => {
    const trimmed = raw.normalize('NFKC').trim();
    const key = conceptLabelKey(trimmed);
    if (!key) return;
    keys.add(key);
    if (!display.has(key)) display.set(key, trimmed);
  };
  for (const label of labels) remember(label);
  for (const title of existingTitles) {
    const trimmed = title.normalize('NFKC').trim();
    const key = conceptLabelKey(trimmed);
    if (!key) continue;
    keys.add(key);
    display.set(key, trimmed);
  }
  const longerByCore = new Map<string, string[]>();
  for (const key of keys) {
    const suffix = CONCEPT_SUFFIXES.find(item => key.endsWith(item) && key.length > item.length);
    if (!suffix) continue;
    const core = key.slice(0, -suffix.length);
    if (core.length < 2 || GENERIC_CONCEPT_CORES.has(core)) continue;
    const list = longerByCore.get(core) ?? [];
    list.push(key);
    longerByCore.set(core, list);
  }
  for (const [core, longers] of longerByCore) {
    if (longers.length !== 1 || !display.has(core)) continue;
    display.set(longers[0]!, display.get(core)!);
  }
  const result = new Map<string, string>();
  for (const label of labels) {
    const key = conceptLabelKey(label.normalize('NFKC').trim());
    result.set(label, key ? display.get(key) ?? label.normalize('NFKC').trim() : label);
  }
  return result;
}

export interface SynthesizeConceptsOpts {
  roundWork?: import('../pmbrain-adapters/deep-round-work.ts').DeepRoundWork;
  brainDir?: string;
  /** Explicit cycle Source. When omitted, preserve the legacy global/default behavior. */
  sourceId?: string;
  dryRun?: boolean;
  yieldDuringPhase?: (() => Promise<void>) | undefined;
  /**
   * v0.41.19.0 (T4): progress reporter for in-phase ticks. Cycle.ts
   * passes the SAME reporter (not a child — see extract-atoms.ts for
   * the path-collision bug codex caught). Phases only call `tick()` /
   * `heartbeat()`; cycle.ts owns start/finish.
   */
  progress?: ProgressReporter;
  /** Cooperative stop from the owning Dream job. */
  signal?: AbortSignal;
  deferEmbedding?:boolean;
  since?:string;
  /** Test seam: alternative chat function. */
  _chat?: typeof gatewayChat;
  /** Test seam: skip DB query; cluster these atoms directly. */
  _atoms?: Array<{ slug: string; source_id?: string; concept_refs: string[]; body: string; title: string }>;
}

export function conceptPageSlug(label: string): string {
  const title = label.split('/').pop() ?? label;
  return validateSlug(`concepts/${title}`);
}

export function citedAtomIndexes(count: number, sourceIds: string[]): number[] {
  const picked: number[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < count && picked.length < CITED_ATOM_LIMIT; index++) {
    const source = sourceIds[index] ?? 'default';
    if (seen.has(source)) continue;
    seen.add(source);
    picked.push(index);
  }
  for (let index = 0; index < count && picked.length < CITED_ATOM_LIMIT; index++) {
    if (!picked.includes(index)) picked.push(index);
  }
  return picked;
}

function frontmatterRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { /* unreadable frontmatter still leaves the page in place */ }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

function dreamConceptEvidence(frontmatter: Record<string, unknown>): Array<{ source_id: string; slug: string }> | null {
  const synthesizedBy = frontmatter.synthesized_by;
  const generated = frontmatter.dream_generated === true
    || (typeof synthesizedBy === 'string' && synthesizedBy.startsWith('synthesize_concepts'))
    || (typeof frontmatter.pmbrain_concept_members_hash === 'string' && frontmatter.pmbrain_concept_members_hash.length > 0);
  if (!generated || !Array.isArray(frontmatter.derives_from) || frontmatter.derives_from.length === 0) return null;
  const refs: Array<{ source_id: string; slug: string }> = [];
  for (const item of frontmatter.derives_from) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const slug = (item as { slug?: unknown }).slug;
    const sourceId = (item as { source_id?: unknown }).source_id;
    if (typeof slug !== 'string' || slug.length === 0) return null;
    refs.push({ slug, source_id: typeof sourceId === 'string' && sourceId.length > 0 ? sourceId : 'default' });
  }
  return refs;
}

function conceptEvidenceIndexes(group: AtomGroup, baseline?: Record<string, unknown>): number[] {
  const refs = group.atomRefs;
  const fallback = citedAtomIndexes(refs.length, refs.map(ref => ref.source_id));
  if (!baseline || baseline.mention_count !== refs.length) return fallback;
  const previous = dreamConceptEvidence(baseline);
  if (!previous || previous.length !== fallback.length) return fallback;
  const indexes = previous.map(item => refs.findIndex(ref => ref.slug === item.slug && ref.source_id === item.source_id));
  if (indexes.includes(-1) || new Set(indexes).size !== indexes.length) return fallback;
  if (new Set(previous.map(item => item.source_id)).size !== new Set(fallback.map(i => refs[i]!.source_id)).size) return fallback;
  return indexes;
}

async function markUnsupportedConcepts(
  engine: BrainEngine,
  sourceId: string,
  currentEvidence: Map<string, Set<string>>,
  rewritingSlugs: Set<string>,
): Promise<number> {
  const rows=await engine.executeRaw<{id:number;slug:string;knowledge_revision:string;frontmatter:unknown}>(`
    SELECT id,slug,knowledge_revision,jsonb_build_object(
      'dream_generated',frontmatter->'dream_generated','synthesized_by',frontmatter->'synthesized_by',
      'pmbrain_concept_members_hash',frontmatter->'pmbrain_concept_members_hash',
      'pmbrain_review_status',frontmatter->'pmbrain_review_status','derives_from',frontmatter->'derives_from'
    ) AS frontmatter FROM pages
    WHERE type='concept' AND deleted_at IS NULL AND source_id=$1 AND jsonb_typeof(frontmatter->'derives_from')='array'`,[sourceId]);
  let marked=0;
  for(const row of rows){
    const meta=frontmatterRecord(row.frontmatter);
    const recorded=dreamConceptEvidence(meta);
    if(!recorded||meta.pmbrain_review_status===CONCLUSION_PENDING||rewritingSlugs.has(row.slug))continue;
    const current=currentEvidence.get(row.slug);
    if(recorded.every(ref=>current?.has(`${ref.source_id}:${ref.slug}`)))continue;
    if(await markConceptPending(engine,sourceId,row.slug,row,'supporting knowledge was removed or corrected'))marked++;
  }
  return marked;
}

function sameConcept(a:Page|null,b:Page|null){
  return a===b||!!a&&!!b&&a.id===b.id&&a.title===b.title&&a.type===b.type&&a.compiled_truth===b.compiled_truth
    &&a.timeline===b.timeline&&JSON.stringify(a.frontmatter)===JSON.stringify(b.frontmatter);
}

async function markConceptPending(
  engine:BrainEngine,sourceId:string,slug:string,
  expected:Page|{id:number;knowledge_revision:string}|null,reason:string,
):Promise<boolean>{
  if(!expected)return false;
  return engine.transaction(async tx=>{
    const [locked]=await tx.executeRaw<{knowledge_revision:string}>(`SELECT knowledge_revision FROM pages
      WHERE id=$1 AND source_id=$2 AND slug=$3 AND type='concept' AND deleted_at IS NULL FOR UPDATE`,[expected.id,sourceId,slug]);
    if(!locked||('knowledge_revision' in expected&&locked.knowledge_revision!==expected.knowledge_revision))return false;
    const page=await tx.getPage(slug,{sourceId});
    if(!page||('compiled_truth' in expected&&!sameConcept(page,expected)))return false;
    const meta=frontmatterRecord(page.frontmatter);
    if(!dreamConceptEvidence(meta)||meta.pmbrain_review_status===CONCLUSION_PENDING)return false;
    const tags=await tx.getTags(slug,{sourceId});
    const markdown=serializeMarkdown({
      ...meta,pmbrain_concept_complete:false,pmbrain_review_status:CONCLUSION_PENDING,
      pmbrain_review_label:CONCLUSION_PENDING_LABEL,pmbrain_review_reason:reason,
    },page.compiled_truth,page.timeline,{type:'concept',title:page.title,tags});
    await importFromContent(tx,slug,markdown,{noEmbed:true,sourceId});
    return true;
  });
}

interface AtomGroup {
  conceptSlug: string;
  atomTitles: string[];
  atomBodies: string[];
  atomRefs: Array<{ slug: string; source_id: string }>;
  tier: 'T1' | 'T2' | 'T3' | 'T4';
}

const SYNTH_PROMPT = `You write a 1-paragraph executive summary of a concept
based on multiple atom-shaped insights that reference it.

Output ONLY the summary paragraph (3-5 sentences). No headers, no JSON,
no preamble. Use the language of the source evidence. Synthesize what
the atoms collectively SAY about the concept; don't enumerate the atoms.`;

type ConceptEvidenceRow = {
  slug: string;
  source_id: string;
  title: string;
  compiled_truth: string;
  frontmatter: { concepts?: string[]; imported_from?: string };
  id:number;
  knowledge_revision:string;
  updated_at:string|Date;
};

function eligibleAtoms(selected:boolean){
  return `
           FROM pages
           JOIN sources s ON s.id=pages.source_id AND s.archived=false
           LEFT JOIN pages origin ON origin.source_id=pages.source_id AND origin.slug=pages.frontmatter->>'source_slug'
             AND origin.deleted_at IS NULL AND COALESCE(origin.frontmatter->>'visibility','world')<>'private'
             AND COALESCE(origin.frontmatter->>'private','false')<>'true'
          WHERE pages.type='atom' AND pages.deleted_at IS NULL
            AND ($1::text IS NULL OR pages.source_id=$1)
            AND pages.frontmatter->>'imported_from' IS NULL
            AND jsonb_typeof(pages.frontmatter->'concepts')='array' AND pages.frontmatter->'concepts'->0 IS NOT NULL
            AND COALESCE(pages.frontmatter->>'visibility','world')<>'private' AND COALESCE(pages.frontmatter->>'private','false')<>'true'
            AND (pages.frontmatter->>'source_slug' IS NULL OR (origin.id IS NOT NULL
                AND (pages.frontmatter->>'source_hash' IS NULL OR substring(origin.content_hash from 1 for 16)=pages.frontmatter->>'source_hash'
                  OR (pages.frontmatter->>'source_hash' ~ '^[a-f0-9]{16}:w(0|[1-9][0-9]*)$'
                    AND left(pages.frontmatter->>'source_hash',16)=left(origin.content_hash,16)
                    AND pages.frontmatter->>'source_quote_verified'='true'
                    AND length(trim(pages.frontmatter->>'source_quote'))>0
                    AND strpos(origin.compiled_truth,pages.frontmatter->>'source_quote')>0
                    AND EXISTS (SELECT 1 FROM links evidence WHERE evidence.from_page_id=pages.id
                      AND evidence.to_page_id=origin.id AND evidence.origin_page_id=pages.id
                      AND evidence.link_type='derives_from' AND evidence.link_source='frontmatter'
                      AND evidence.origin_field='source_slug')))
            ) OR (pages.id,pages.source_id) IN (
              SELECT l.from_page_id, alternate.source_id FROM links l JOIN pages alternate ON alternate.id=l.to_page_id
              WHERE l.link_type='derives_from' AND l.link_source='concept-provenance'
                ${selected?"AND l.from_page_id=ANY($2::int[])":""}
                AND l.origin_field='duplicate_source' AND l.origin_page_id=alternate.id AND l.context=alternate.content_hash
                AND ($1::text IS NULL OR alternate.source_id=$1) AND alternate.deleted_at IS NULL
                AND COALESCE(alternate.frontmatter->>'visibility','world')<>'private' AND COALESCE(alternate.frontmatter->>'private','false')<>'true'
            ))
          ${selected?"AND pages.id=ANY($2::int[])":""}`;
}

async function readCitedAtoms(engine:BrainEngine,sourceId:string|undefined,ids:number[],lock:boolean){
  return engine.executeRaw<ConceptEvidenceRow>(`
    SELECT pages.id,pages.source_id,pages.slug,pages.knowledge_revision,pages.updated_at,
      pages.title,pages.compiled_truth,pages.frontmatter
    ${eligibleAtoms(true)}
    ORDER BY pages.id ${lock?'FOR SHARE OF pages,s':''}`,[sourceId??null,ids]);
}

function evidenceSnapshot(row: ConceptEvidenceRow) {
  return JSON.stringify([row.id,row.source_id,row.slug,row.knowledge_revision,row.title,row.compiled_truth,row.frontmatter]);
}

export async function runPhaseSynthesizeConcepts(
  engine: BrainEngine,
  opts: SynthesizeConceptsOpts = {},
): Promise<PhaseResult> {
  throwIfAborted(opts.signal, '[dream] synthesize_concepts');
  const chat = opts._chat ?? gatewayChat;
  const resolvedModel = await resolveDreamModel(engine, { phase: 'synthesize_concepts' });
  const modelDetails = dreamModelDetails(resolvedModel, 'single_chat');
  const evidenceIndex=new Map<string,Pick<ConceptEvidenceRow,'id'|'knowledge_revision'>>();
  const touchedConcepts=new Set<string>();
  const freshAtoms = new Set<string>();
  const prioritySlugs = new Set(opts.roundWork?.prioritySlugs);

  // 1. Get atom pages (test seam OR DB query)
  let atoms = opts._atoms ?? [];
  if (atoms.length === 0 && opts._atoms === undefined) {
    try {
      const rows = await engine.executeRaw<Omit<ConceptEvidenceRow,'compiled_truth'>>(
        `SELECT pages.id, pages.knowledge_revision, pages.updated_at, pages.slug, pages.source_id,
                pages.title,jsonb_build_object('source_slug',pages.frontmatter->'source_slug',
                  'concepts',pages.frontmatter->'concepts') AS frontmatter
           ${eligibleAtoms(false)}
          ORDER BY pages.id`,
        [opts.sourceId ?? null],
      );
      for (const row of rows) {
        evidenceIndex.set(JSON.stringify([row.source_id,row.slug]),{id:row.id,knowledge_revision:row.knowledge_revision});
        const origin = (row.frontmatter as { source_slug?: string }).source_slug;
        if (prioritySlugs.has(row.slug) || (origin && prioritySlugs.has(origin))) freshAtoms.add(`${row.source_id}:${row.slug}`);
      }
      for(const row of rows)if(!opts.since||new Date(row.updated_at).getTime()>=Date.parse(opts.since))for(const concept of Array.isArray(row.frontmatter.concepts)?row.frontmatter.concepts:[])touchedConcepts.add(concept);
      atoms = rows
        .filter((r) => Array.isArray(r.frontmatter?.concepts) && r.frontmatter.concepts.length > 0)
        .map((r) => ({
          slug: r.slug,
          source_id: r.source_id,
          title: r.title,
          body: '',
          concept_refs: r.frontmatter!.concepts!,
        }));
    } catch(error) {
      throw error;
    }
  }
  let existingConceptTitles: string[] = [];
  const localSlugs = new Map<string, Set<string>>();
  if (opts._atoms === undefined) {
    try {
      const titles = await engine.executeRaw<{ title: string | null; slug: string; source_id: string }>(
        `SELECT title, slug, source_id FROM pages WHERE type = 'concept' AND deleted_at IS NULL AND ($1::text IS NULL OR source_id = $1 OR source_id = 'default')`,
        [opts.sourceId ?? null],
      );
      for (const row of titles) {
        if (row.source_id !== (opts.sourceId ?? 'default') || !row.slug.startsWith('concepts/')) continue;
        const key = conceptLabelKey(row.slug.slice('concepts/'.length));
        if (!key || key !== conceptLabelKey(row.title ?? '')) continue;
        const matches = localSlugs.get(key) ?? new Set<string>();
        matches.add(row.slug);
        localSlugs.set(key, matches);
      }
      existingConceptTitles = titles.map(row => row.title ?? '').filter(title => title.trim().length > 0);
    } catch { /* keep the labels already on the atoms */ }
  }
  const canonicalConcepts = collapseConceptLabels(atoms.flatMap(atom => atom.concept_refs), existingConceptTitles);
  const resolveLabel = (label: string) => {
    const canonical = canonicalConcepts.get(label) ?? label;
    const matches = localSlugs.get(conceptLabelKey(canonical));
    if (matches?.has('concepts/'+label)) return label;
    if (matches?.size === 1) return [...matches][0]!.slice('concepts/'.length);
    return canonical;
  };
  for (const atom of atoms) atom.concept_refs = [...new Set(atom.concept_refs.map(resolveLabel))];
  for (const concept of [...touchedConcepts]) touchedConcepts.add(resolveLabel(concept));

  if (atoms.length === 0) {
    const conceptsPending = !opts.dryRun && opts._atoms === undefined
      ? await markUnsupportedConcepts(engine, opts.sourceId ?? 'default', new Map(), new Set())
      : 0;
    return {
      phase: 'synthesize_concepts',
      status: 'skipped',
      duration_ms: 0,
      summary: 'synthesize_concepts: no atoms with concept refs',
      details: {
        ...modelDetails,
        reason: 'no_atoms',
        concepts_pending_verification: conceptsPending,
        concepts_new: 0,
        concepts_updated: 0,
        concepts_conflict: 0,
      },
    };
  }

  // 2. Group atoms by concept slug
  const groups = new Map<string, {
    titles: string[];
    bodies: string[];
    refs: Array<{ slug: string; source_id: string }>;
  }>();
  for (const atom of atoms) {
    for (const conceptSlug of atom.concept_refs) {
      const existing = groups.get(conceptSlug) ?? { titles: [], bodies: [], refs: [] };
      existing.titles.push(atom.title);
      existing.bodies.push(atom.body);
      existing.refs.push({ slug: atom.slug, source_id: atom.source_id ?? 'default' });
      groups.set(conceptSlug, existing);
    }
  }

  // 3. Filter to count ≥2, assign tier
  const atomGroups: AtomGroup[] = [];
  for (const [conceptSlug, data] of groups) {
    if(opts.since&&opts._atoms===undefined&&!touchedConcepts.has(conceptSlug))continue;
    const count = data.titles.length;
    if (count < TIER_T3_MIN) continue;
    const tier: AtomGroup['tier'] =
      count >= TIER_T1_MIN ? 'T1' : count >= TIER_T2_MIN ? 'T2' : 'T3';
    atomGroups.push({
      conceptSlug,
      atomTitles: data.titles,
      atomBodies: data.bodies,
      atomRefs: data.refs,
      tier,
    });
  }

  const currentEvidence = new Map<string, Set<string>>();
  for (const [label, data] of groups) {
    const pageSlug = conceptPageSlug(label);
    const keys = currentEvidence.get(pageSlug) ?? new Set<string>();
    for (const ref of data.refs) keys.add(`${ref.source_id}:${ref.slug}`);
    currentEvidence.set(pageSlug, keys);
  }
  const rewritingSlugs = new Set(atomGroups.map(group => conceptPageSlug(group.conceptSlug)));
  let conceptsPending = !opts.dryRun && opts._atoms === undefined
    ? await markUnsupportedConcepts(engine, opts.sourceId ?? 'default', currentEvidence, rewritingSlugs)
    : 0;
  let conceptsRewriteHeld = 0;

  if (atomGroups.length === 0) {
    return {
      phase: 'synthesize_concepts',
      status: 'skipped',
      duration_ms: 0,
      summary: `synthesize_concepts: no concept groups with ≥${TIER_T3_MIN} atoms`,
      details: {
        ...modelDetails,
        reason: 'no_groups_above_threshold',
        atoms_seen: atoms.length,
        concepts_pending_verification: conceptsPending,
        concepts_new: 0,
        concepts_updated: 0,
        concepts_conflict: 0,
      },
    };
  }

  // 4. Per group: synthesize narrative (LLM for T1/T2, deterministic for T3+)
  let conceptsWritten = 0;
  let conceptsNew = 0;
  let conceptsUpdated = 0;
  const conceptSlugs: string[] = [];
  let estimatedSpendUsd = 0;
  const budgetCap = await readPhaseBudget(engine,'cycle.synthesize_concepts.budget_usd',DEFAULT_BUDGET_USD);
  const failures: Array<{ concept: string; error: string }> = [];
  const tierCounts = { T1: 0, T2: 0, T3: 0, T4: 0 };
  let cachedConcepts=0;
  let llmConcepts=0,deterministicConcepts=0,deferredConcepts=0;
  let freshProcessed = 0, examined = 0;
  let roundTimeReached = false;
  const isFresh = (group: AtomGroup) => group.atomRefs.some(ref => freshAtoms.has(`${ref.source_id}:${ref.slug}`));
  const orderedGroups = opts.roundWork ? (await import('../pmbrain-adapters/deep-round-work.ts')).orderRoundWork(atomGroups, isFresh, atomGroups.length) : atomGroups;
  const budgetTracker=new BudgetTracker({maxCostUsd:budgetCap,label:'cycle.synthesize_concepts',pricingOverrides:await loadPricingOverrides(engine)});

  // v0.41.19.0 (T3): throttled yield helper. Fires `opts.yieldDuringPhase`
  // every 30s — cycle.ts threads `buildYieldDuringPhase(lock, outer)` so
  // each fire refreshes the cycle DB lock + the existing external hook.
  // Pre-v0.41.19 the bare `if (opts.yieldDuringPhase) await ...()` at
  // every iteration fired hundreds of times per phase; the 30s throttle
  // matches the actual lock-refresh budget.
  let lastYieldMs = Date.now();
  async function maybeYield(): Promise<void> {
    if (!opts.yieldDuringPhase) return;
    const now = Date.now();
    if (now - lastYieldMs < 30_000) return;
    lastYieldMs = now;
    try {
      await opts.yieldDuringPhase();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[synthesize_concepts] yieldDuringPhase failed (non-fatal): ${msg}`);
    }
  }

  for (const group of orderedGroups) {
    throwIfAborted(opts.signal, '[dream] synthesize_concepts');
    await maybeYield();
    if (opts.roundWork && Date.now() >= (opts.roundWork.deadlineAtMs ?? Infinity)) {
      roundTimeReached = true;
      break;
    }
    examined++;
    const title=group.conceptSlug.split('/').pop()??group.conceptSlug;
    const outputSlug = validateSlug(`concepts/${title}`);
    const outputSourceId=opts.sourceId??'default';
    const baseline=await engine.getPage(outputSlug,{sourceId:outputSourceId});
    const cited = conceptEvidenceIndexes(group, baseline?.frontmatter).map(index => ({
      slug: group.atomRefs[index]!.slug,
      source_id: group.atomRefs[index]!.source_id,
      title: group.atomTitles[index] ?? '',
      body: group.atomBodies[index] ?? '',
    }));
    const expected:ConceptEvidenceRow[]=[];
    if(opts._atoms===undefined){
      const selected=cited.map(ref=>evidenceIndex.get(JSON.stringify([ref.source_id,ref.slug]))!);
      const evidence=await readCitedAtoms(engine,opts.sourceId,selected.map(row=>row.id),false);
      const byId=new Map(evidence.map(row=>[row.id,row]));
      for(const [index,ref] of cited.entries()){
        const snapshot=selected[index]!;
        const row=byId.get(snapshot.id);
        if(!row||row.knowledge_revision!==snapshot.knowledge_revision||row.slug!==ref.slug||row.source_id!==ref.source_id)
          throw new Error('concept_evidence_conflict: atom changed during synthesis');
        ref.body=row.compiled_truth;
        expected.push(row);
      }
    }
    const membersHash=createHash('sha256').update(JSON.stringify(['dream-concept-v2',group.tier,cited.map(item => [item.source_id, item.slug, item.title, item.body]).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))])).digest('hex');
    if(baseline?.frontmatter.pmbrain_concept_members_hash===membersHash&&baseline.frontmatter.mention_count===group.atomRefs.length&&baseline.frontmatter.pmbrain_concept_complete!==false){cachedConcepts++;continue;}
    const retryKey=`dream.concepts.retry.${createHash('sha256').update(JSON.stringify([outputSourceId,outputSlug])).digest('hex')}`;
    const retryHash=createHash('sha256').update(JSON.stringify([membersHash,resolvedModel.model])).digest('hex');
    let retry:{hash?:string;attempts?:number}={};
    try{const value:unknown=JSON.parse((await engine.getConfig(retryKey))??'{}');if(value&&typeof value==='object'&&!Array.isArray(value))retry=value as typeof retry;}catch{}
    if((group.tier==='T1'||group.tier==='T2')&&retry.hash===retryHash&&Number(retry.attempts)>=3){
      failures.push({concept:group.conceptSlug,error:'concept_retry_held: unchanged evidence and model failed repeatedly'});
      if(!opts.dryRun&&await markConceptPending(engine,outputSourceId,outputSlug,baseline,'concept_retry_held')){conceptsPending++;conceptsRewriteHeld++;}
      continue;
    }
    tierCounts[group.tier]++;
    let narrative: string;
    let complete=true;
    if (group.tier === 'T1' || group.tier === 'T2') {
      if (estimatedSpendUsd >= budgetCap) {
        narrative = deterministicNarrative(group, cited.map(item => item.title));
        complete=false;deferredConcepts++;
      } else {
        try {
          const maxTokens = defaultMaxOutputTokens(resolvedModel.model);
          budgetTracker.reserve({modelId:resolvedModel.model,estimatedInputTokens:Math.ceil(cited.reduce((length,item)=>length+item.body.length,0)/3)+300,maxOutputTokens:maxTokens,kind:'chat'});
          const result = await chat({
            model: resolvedModel.model,
            system: SYNTH_PROMPT,
            messages: [
              {
                role: 'user',
                content:
                  `Concept slug: ${group.conceptSlug}\n` +
                  `Showing ${cited.length} of ${group.atomTitles.length} supporting fragments. Use only these fragments as evidence.\n\n` +
                  `Sample atom titles:\n${cited.map(item => `  - ${item.title}`).join('\n')}\n\n` +
                  `Sample atom bodies:\n${cited
                    .map((item, index) => `${index + 1}. ${item.body.slice(0, 500)}`)
                    .join('\n\n')}`,
              },
            ],
            maxTokens,
            disableReasoning: true,
            retryLength: true,
            requestPolicy: modelTurnRequestPolicy(resolvedModel.model, 300_000),
            abortSignal: opts.signal,
          });
          // Post-await yield (T3): the LLM call is the main TTL hazard
          // codex flagged. Throttle inside maybeYield bounds the actual
          // refresh rate.
          await maybeYield();
          budgetTracker.record({modelId:result.model??resolvedModel.model,inputTokens:result.usage.input_tokens,outputTokens:result.usage.output_tokens});
          estimatedSpendUsd=budgetTracker.totalSpent;
          if(result.stopReason==='length'||result.stopReason==='refusal'||result.stopReason==='content_filter')throw new Error(`concept_${result.stopReason}`);
          if(!result.text.trim())throw new Error('empty_concept_response');
          narrative = result.text.trim();
          llmConcepts++;
          if(!opts.dryRun&&retry.hash)await engine.unsetConfig(retryKey);
        } catch (err) {
          throwIfAborted(opts.signal, '[dream] synthesize_concepts');
          complete=false;
          if(err instanceof BudgetExhausted)deferredConcepts++;
          else {
            const message=err instanceof Error ? err.message : String(err);
            failures.push({concept:group.conceptSlug,error:message});
            if(!opts.dryRun&&/empty|truncat|length|schema|parse|invalid|refusal|content.?filter/i.test(message))await engine.setConfig(retryKey,JSON.stringify({sourceId:outputSourceId,slug:outputSlug,hash:retryHash,attempts:retry.hash===retryHash?Number(retry.attempts??0)+1:1}));
          }
          narrative = deterministicNarrative(group, cited.map(item => item.title));
        }
      }
    } else {
      narrative = deterministicNarrative(group, cited.map(item => item.title));
      deterministicConcepts++;
    }

    if(!complete){
      if(!opts.dryRun&&await markConceptPending(engine,outputSourceId,outputSlug,baseline,'concept_rewrite_failed')){conceptsPending++;conceptsRewriteHeld++;}
      continue;
    }

    if (!opts.dryRun) {
      const section='\n\n## 知识综合\n\n';
      const previousNarrative=baseline?.frontmatter.pmbrain_concept_narrative;
      let original=baseline?.compiled_truth??'';
      if(typeof previousNarrative==='string'){
        if(original===previousNarrative)original='';
        else if(original.endsWith(section+previousNarrative))original=original.slice(0,-(section+previousNarrative).length);
        else{failures.push({concept:group.conceptSlug,error:'concept_preservation_hold: generated section was edited; existing page preserved'});continue;}
      }
      const compiled=original?original+section+narrative:narrative;
      // Concept pages are user-facing Dream output and must participate in
      // the same chunk/search pipeline as imported knowledge. A bare putPage
      // only wrote the pages row, so reuse the canonical import path while
      // retaining the existing global-source and relationship semantics.
      const conceptFrontmatter: Record<string, unknown> = {
        ...baseline?.frontmatter,
        ...(!baseline?{dream_generated:true}:{}),
        tier: group.tier,
        mention_count: group.atomTitles.length,
        pmbrain_concept_cited_count: cited.length,
        composite_score: group.atomTitles.length,
        synthesized_at: new Date().toISOString(),
        synthesized_by: 'synthesize_concepts-v0.41',
        pmbrain_concept_members_hash:membersHash,
        pmbrain_concept_narrative:narrative,
        pmbrain_concept_complete:complete,
        pmbrain_review_status: CONCLUSION_CURRENT,
        pmbrain_review_label: CONCLUSION_CURRENT_LABEL,
        derives_from: cited.map(ref => ({
          slug: ref.slug,
          source_id: ref.source_id,
        })),
      };
      delete conceptFrontmatter.pmbrain_review_reason;
      await engine.transaction(async tx=>{
      if (expected.length) {
        const currentRows=await readCitedAtoms(tx,opts.sourceId,expected.map(row=>row.id),true);
        const actual = new Map(currentRows.map(row => [row.id, row]));
        for (const row of expected) {
          const current = actual.get(row.id);
          if (!current || evidenceSnapshot(current) !== evidenceSnapshot(row))
            throw new Error('concept_evidence_conflict: atom changed during synthesis');
        }
      }
      const [locked]=await tx.executeRaw<{deleted_at:unknown}>('SELECT deleted_at FROM pages WHERE source_id=$1 AND slug=$2 FOR UPDATE',[outputSourceId,outputSlug]);
      const current=await tx.getPage(outputSlug,{sourceId:outputSourceId});
      if(locked?.deleted_at||!sameConcept(current,baseline))throw new Error('concept_revision_conflict: page changed during synthesis');
      const markdown = serializeMarkdown(
        conceptFrontmatter,
        compiled,
        baseline?.timeline??'',
        { type: 'concept', title: baseline?.title??title.replace(/-/g, ' '), tags: baseline?await tx.getTags(outputSlug,{sourceId:outputSourceId}):[] },
      );
      await importFromContent(tx, outputSlug, markdown, {
        noEmbed: opts.deferEmbedding||!isAvailable('embedding'),
        sourceId: outputSourceId,
      });
      const relationshipRows = cited.flatMap(ref => [
        {
          from_slug: outputSlug,
          to_slug: ref.slug,
          link_type: 'derives_from',
          context: `Dream concept synthesis: ${outputSlug} derives from ${ref.slug}`,
          link_source: 'frontmatter',
          origin_slug: outputSlug,
          origin_field: 'derives_from',
          from_source_id: outputSourceId,
          to_source_id: ref.source_id,
          origin_source_id: outputSourceId,
          resolution_type: 'qualified' as const,
        },
        {
          from_slug: ref.slug,
          to_slug: outputSlug,
          link_type: 'evidence_of',
          context: `Dream concept evidence: ${ref.slug} supports ${outputSlug}`,
          link_source: 'frontmatter',
          origin_slug: outputSlug,
          origin_field: 'derives_from',
          from_source_id: ref.source_id,
          to_source_id: outputSourceId,
          origin_source_id: outputSourceId,
          resolution_type: 'qualified' as const,
        },
      ]);
      const provenanceLinks = cited.flatMap(ref => [
        {
          from_slug: outputSlug,
          to_slug: ref.slug,
          link_type: 'synthesized_from',
          context: 'member atom',
          link_source: 'concept-provenance',
          from_source_id: outputSourceId,
          to_source_id: ref.source_id,
        },
        {
          from_slug: ref.slug,
          to_slug: outputSlug,
          link_type: 'synthesizes',
          context: 'concept synthesized from this atom',
          link_source: 'concept-provenance',
          from_source_id: ref.source_id,
          to_source_id: outputSourceId,
        },
      ]);
      await tx.addLinksBatch(relationshipRows, { auditSite: 'extract.links_db' }); // gbrain-allow-direct-insert: Dream concept evidence is written inside the cycle reconcile path.
        await tx.addLinksBatch(provenanceLinks, { auditSite: 'cycle.synthesize_concepts.provenance' }); // gbrain-allow-direct-insert: Dream concept provenance is written inside the cycle reconcile path.
      });
      conceptSlugs.push(outputSlug);
      if (baseline) conceptsUpdated++;
      else conceptsNew++;
    }
    conceptsWritten++;
    if (isFresh(group)) freshProcessed++;
    // v0.41.19.0 (T4): one tick per concept group with running count.
    opts.progress?.tick(1, `${conceptsWritten} concepts`);

    // v0.41.19.0 (T3): replaced bare per-iteration fire with throttled
    // helper. Same hook, same cycle-lock refresh effect, just at the
    // right cadence (30s instead of every-group).
    await maybeYield();
  }

  // v0.42 Wave B3: receipt + rollup for synthesize_concepts. Brain-global
  // phase — uses 'default' source_id because concepts span sources. Receipt
  // only fires when concepts were actually written; rollup always fires so
  // doctor sees the phase ran.
  if (!opts.dryRun && conceptsWritten > 0) {
    const runId = `concepts-${Date.now().toString(36)}`;
    try {
      await writeReceipt(engine, {
        kind: 'concepts',
        source_id: opts.sourceId ?? 'default',
        run_id: runId,
        round: 'single',
        extracted_at: new Date().toISOString(),
        total_rows: conceptsWritten,
        cost_usd: estimatedSpendUsd,
        summary:
          `Synthesized ${conceptsWritten} concepts ` +
          `(T1=${tierCounts.T1} T2=${tierCounts.T2} T3=${tierCounts.T3}) ` +
          `from ${atomGroups.length} groups across ${atoms.length} atoms.`,
      });
    } catch (err) {
      console.error(`[synthesize_concepts] receipt write failed: ${(err as Error).message}`);
    }
  }
  const unexamined = orderedGroups.length - examined;
  const remaining = unexamined + deferredConcepts + failures.length;
  let unresolvedLinks: Array<{ slug: string; targets: string[] }> = [];
  let unlinkedPages: string[] = [];
  if (!opts.dryRun && conceptSlugs.length) {
    try {
      const audit = await (await import('./dream-link-audit.ts')).auditDreamLinks(engine, opts.sourceId ?? 'default', conceptSlugs.map(slug => `${opts.sourceId ?? 'default'}:${slug}`));
      unresolvedLinks = audit.unresolved;
      unlinkedPages = audit.unlinked;
    } catch { /* a link check must not discard concept pages already written */ }
  }
  const conceptStatus = remaining > 0 || unresolvedLinks.length > 0 ? 'warn' : 'ok';
  if (!opts.dryRun) {
    await upsertExtractRollup(engine, {
      kind: 'concepts',
      source_id: opts.sourceId ?? 'default',
      cost_delta: estimatedSpendUsd,
      round_completed_delta: conceptStatus === 'ok' ? 1 : 0,
      halt_delta: conceptStatus === 'warn' ? 1 : 0,
    });
  }

  return {
    phase: 'synthesize_concepts',
    status: conceptStatus,
    duration_ms: 0,
    summary:
      `synthesize_concepts: ${conceptsWritten} concepts ` +
      `(T1=${tierCounts.T1} T2=${tierCounts.T2} T3=${tierCounts.T3})` +
      (failures.length > 0 ? ` (${failures.length} failed; existing content preserved)` : ''),
    details: {
      ...modelDetails,
      concepts_written: conceptsWritten,
      concepts_new: conceptsNew,
      concepts_updated: conceptsUpdated,
      concepts_pending_verification: conceptsPending,
      concepts_rewrite_held: conceptsRewriteHeld,
      concepts_conflict: failures.filter(row => /conflict|preservation_hold/.test(row.error)).length,
      ...(opts.roundWork && { round_fresh_processed: freshProcessed, round_older_processed: conceptsWritten - freshProcessed, round_remaining: remaining, round_time_reached: roundTimeReached }),
      concepts_cached:cachedConcepts,
      concepts_llm:llmConcepts,
      concepts_deterministic:deterministicConcepts,
      concepts_remaining: remaining,
      concepts_unexamined: unexamined,
      concepts_budget_deferred: deferredConcepts,
      concept_slugs: conceptSlugs,
      unresolved_links: unresolvedLinks,
      new_orphans: unlinkedPages,
      tier_counts: tierCounts,
      groups_found: atomGroups.length,
      atoms_seen: atoms.length,
      failures,
      estimated_spend_usd: estimatedSpendUsd,
      budget_usd: budgetCap,
      dry_run: opts.dryRun ?? false,
    },
  };
}

/**
 * Deterministic fallback narrative for T3/T4 concepts and budget-exhausted
 * T1/T2 groups. No LLM call. v0.41 minimal shape — v0.42 enriches with
 * dominant themes, time spread, breadth.
 */
function deterministicNarrative(group: AtomGroup, citedTitles: string[]): string {
  const tier = group.tier;
  const count = group.atomTitles.length;
  return (
    `${tier} concept. ${count} atom${count === 1 ? '' : 's'} reference this. ` +
    `Cited evidence:\n${citedTitles
      .map((t) => `  - ${t}`)
      .join('\n')}`
  );
}
