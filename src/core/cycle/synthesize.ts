/**
 * Synthesize phase (v0.23) — conversation-to-brain pipeline.
 *
 * Reads transcripts from the configured corpus dir, runs a cheap Haiku
 * "is this worth processing?" verdict (cached in `dream_verdicts`), then
 * fans out one Sonnet subagent per worth-processing transcript with the
 * trusted-workspace `allowed_slug_prefixes` list. After children resolve,
 * the orchestrator queries `subagent_tool_executions` for the put_page
 * slugs each child wrote (codex finding #2: NOT a time-windowed pages
 * query — picks up unrelated writes), reverse-renders each new page from
 * DB to disk, and writes a deterministic summary index.
 *
 * Hard guarantees:
 *   - Subagent never gets fs-write access. Orchestrator holds the dual-write.
 *   - Allow-list is sourced from `skills/_brain-filing-rules.json` (single
 *     source of truth) and threaded as handler data; PROTECTED_JOB_NAMES
 *     prevents MCP from submitting `subagent` jobs, so the field is trusted.
 *   - Cooldown via `dream.synthesize.last_completion_ts` config key —
 *     written ONLY on success (codex finding #5 deferral: no auto git commit
 *     in v1).
 *   - Idempotency via `dream:synth:<file_path>:<content_hash>` job key.
 *   - Edited transcripts produce slugs with content-hash suffix → no overwrite.
 *
 * NOT in v1:
 *   - git auto-commit / push (deferred to v1.1, codex finding #5).
 *   - Daily token budget cap (cooldown bounds spend at v1 scale).
 */

import type Anthropic from '@anthropic-ai/sdk';
import { randomUUID } from 'node:crypto';
import { resolveCycleDate } from './cycle-date.ts';
import { verifyAndRepairDreamPages } from './synthesize-verify.ts';
import { writeFileSync, mkdirSync, statSync } from 'node:fs';
import { chat as gatewayChat, type ChatResult } from '../ai/gateway.ts';
import {defaultMaxOutputTokens,isThinkingModel} from '../ai/model-compatibility.ts';
import { resolveRecipe } from '../ai/model-resolver.ts';
import { AIConfigError } from '../ai/errors.ts';
import { loadConfig } from '../config.ts';
import { conversationPagesOptedIn, withConversationPages } from './transcript-discovery.ts';
import { basename, join, dirname, isAbsolute, resolve } from 'node:path';
import { resolveDreamOutputRoot } from './dream-output.ts';
export { resolveDreamOutputRoot } from './dream-output.ts';
import type { BrainEngine, DreamVerdict } from '../engine.ts';
import type { PhaseResult, PhaseError } from '../cycle.ts';
import { DEFAULT_PRIVATE_QUEUE_LEASE_MS, MinionQueue } from '../minions/queue.ts';
import { waitForCompletion, TimeoutError } from '../minions/wait-for-completion.ts';
import type { MinionJobInput, SubagentHandlerData } from '../minions/types.ts';
import { discoverTranscripts, type DiscoveredTranscript } from './transcript-discovery.ts';
import { loadAllowedSlugPrefixes } from './allowed-slug-prefixes.ts';
import { serializeMarkdown, serializePageToMarkdown } from '../markdown.ts';
import type { Page, PageType } from '../types.ts';
import { validateSourceId } from '../utils.ts';
import { safeSplitIndex } from '../text-safe.ts';
import type { ResolvedModel } from '../model-config.ts';
import {
  dreamModelDetails,
  resolveDreamModel,
} from './model-routing.ts';
import {
  buildLinkManifest,
  prepareManifestSearch,
  buildManifestContext,
  type ManifestContext,
} from './link-manifest.ts';
import { runSubagentsInline } from './inline-drain.ts';
import { CYCLE_DEADLINE_RESERVE_MS } from './base-phase.ts';
import { combineAbortSignals, throwIfAborted } from '../abort-check.ts';
import {
  buildTriageMapBlock as buildStructuredTriageMapBlock,
  DEFAULT_TRIAGE_THRESHOLD,
  VerdictTimeoutError,
  runTriagePass as runStructuredTriagePass,
} from './structured-triage.ts';
export {
  buildTriageMapBlock,
  judgeSignificance,
  runTriagePass,
  TRIAGE_VERSION,
} from './structured-triage.ts';
export type { TriagePassCfg } from './structured-triage.ts';

// Slug regex from validatePageSlug — kept in sync.
// Used for the orchestrator-written summary index slug.
const SUMMARY_SLUG_RE = /^[a-z0-9][a-z0-9\-]*(\/[a-z0-9][a-z0-9\-]*)*$/;

// ── Model context budget (D1, D5, D7, D9) ─────────────────────────────

/**
 * Anthropic model id → input context window (tokens).
 * Unknown id (non-Anthropic alias, custom string) → safe 200K-token fallback
 * via `computeChunkCharBudget`. Codex finding #4: `resolveModel()` does not
 * canonicalize to Anthropic-only; this map keys on the exact strings the
 * resolver returns for known Anthropic aliases.
 */
const MODEL_CONTEXT_TOKENS: Record<string, number> = {
  'claude-opus-4-7': 1_000_000,
  'claude-opus-4-6': 1_000_000,
  'claude-sonnet-4-6': 200_000,
  'claude-sonnet-4-5': 200_000,
  'claude-haiku-4-5-20251001': 200_000,
};

/** Token-to-char ratio. 3.5 matches PR #748; conservative for English text. */
const CHARS_PER_TOKEN = 3.5;
/** Reserve 10% of context window for system prompt + tool defs + output. */
const HEADROOM_RATIO = 0.9;
/** Floor on user-overridable max_prompt_tokens (matches PR #748 minimum). */
const MIN_PROMPT_TOKENS = 100_000;
/** Default chunk-count cap; operator-configurable via dream.synthesize.max_chunks_per_transcript. */
const DEFAULT_MAX_CHUNKS = 24;
/** Conservative default budget when model is unknown (200K × HEADROOM_RATIO). */
const UNKNOWN_MODEL_BUDGET_TOKENS = 180_000;
/** Bound the cheap verdict probe so a slow chat provider cannot stall discovery. */
const VERDICT_TIMEOUT_MS = 15_000;

/**
 * Compute per-chunk character budget for the resolved model + config override.
 *
 * Resolution:
 *   - configMaxPromptTokens (already floored at MIN_PROMPT_TOKENS) wins when set.
 *   - Else the model's MODEL_CONTEXT_TOKENS entry × HEADROOM_RATIO.
 *   - Else (non-Anthropic alias / custom id) UNKNOWN_MODEL_BUDGET_TOKENS, with
 *     a once-per-process stderr warning.
 *
 * D7 scope: this bounds the INITIAL prompt size only. Tool-loop turn-N
 * accumulation is out of scope for v0.30.2 (terminal-error classification
 * catches turn-N blowups; per-turn budget guard is a v0.31+ follow-up).
 */
function computeChunkCharBudget(
  model: string,
  configMaxPromptTokens: number | null,
): number {
  if (configMaxPromptTokens !== null) {
    return Math.floor(configMaxPromptTokens * CHARS_PER_TOKEN);
  }
  const ctx = resolveModelContextTokens(model);
  if (ctx === undefined) {
    warnUnknownModelOnce(model);
    return Math.floor(UNKNOWN_MODEL_BUDGET_TOKENS * CHARS_PER_TOKEN);
  }
  return Math.floor(ctx * HEADROOM_RATIO * CHARS_PER_TOKEN);
}

function resolveModelContextTokens(model: string): number | undefined {
  const direct = MODEL_CONTEXT_TOKENS[model];
  if (direct !== undefined) return direct;
  const normalized = model.includes(':')
    ? model
    : model.toLowerCase().startsWith('claude-')
      ? `anthropic:${model}`
      : model;
  try {
    const { recipe } = resolveRecipe(normalized);
    return recipe.touchpoints.chat?.max_context_tokens;
  } catch {
    return undefined;
  }
}

const _unknownModelWarned = new Set<string>();
function warnUnknownModelOnce(model: string): void {
  if (_unknownModelWarned.has(model)) return;
  _unknownModelWarned.add(model);
  process.stderr.write(
    `[dream] model "${model}" is not in MODEL_CONTEXT_TOKENS; ` +
    `using ${UNKNOWN_MODEL_BUDGET_TOKENS}-token fallback budget. ` +
    `Set dream.synthesize.max_prompt_tokens to override.\n`,
  );
}

// ── Hash-deterministic transcript chunker (D9) ────────────────────────

/**
 * Split content into chunks at most maxChars long, picking boundaries via a
 * 3-tier ladder lifted from PR #748:
 *   1. `## Topic:` separators (matches the daily-aggregated transcript shape)
 *   2. `---` markdown HR markers
 *   3. nearest `\n` newline
 *
 * D9 stable chunk identity: the back-half-of-budget search window is seeded
 * with a deterministic offset derived from contentHash so the same
 * (content, contentHash, maxChars) triple always produces identical chunks.
 * Closes the partial-progress ambiguity: chunk 2 of a transcript that
 * previously failed terminally produces byte-identical content on retry,
 * so the per-chunk idempotency key is durable across runs.
 *
 * The hash-derived offset jitters the search start within
 * [0.5×budget, 0.6×budget] so the back-half rule still holds.
 *
 * If no boundary fits, hard-split at maxChars (also deterministic in the
 * inputs).
 *
 * Pure function. Tested by `test/cycle/synthesize-chunker.test.ts`.
 */
export function splitTranscriptByBudget(
  content: string,
  contentHash: string,
  maxChars: number,
): string[] {
  if (maxChars <= 0) {
    throw new Error(`splitTranscriptByBudget: maxChars must be > 0, got ${maxChars}`);
  }
  if (content.length <= maxChars) return [content];

  const hashInt = parseHashOffset(contentHash);
  // Jitter window is the next 10% of budget after the 50% midpoint.
  const jitterRange = Math.max(1, Math.floor(maxChars * 0.1));
  const searchStart = Math.floor(maxChars * 0.5) + (hashInt % jitterRange);

  const out: string[] = [];
  let remaining = content;
  while (remaining.length > maxChars) {
    const split = findBoundary(remaining, maxChars, searchStart);
    out.push(remaining.slice(0, split));
    remaining = remaining.slice(split);
  }
  if (remaining.length > 0) out.push(remaining);
  return out;
}

function parseHashOffset(contentHash: string): number {
  // First 8 hex chars = 32 bits; plenty of entropy for the offset jitter.
  const hex = contentHash.slice(0, 8);
  const n = parseInt(hex, 16);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function findBoundary(text: string, maxChars: number, searchStart: number): number {
  const window = text.slice(searchStart, maxChars);
  // Tier 1: "\n## Topic:" — last occurrence inside the search window.
  const topicIdx = window.lastIndexOf('\n## Topic:');
  if (topicIdx >= 0) return searchStart + topicIdx;
  // Tier 2: "\n---\n" markdown HR.
  const hrIdx = window.lastIndexOf('\n---\n');
  if (hrIdx >= 0) return searchStart + hrIdx;
  // Tier 3: any newline.
  const nlIdx = window.lastIndexOf('\n');
  if (nlIdx >= 0) return searchStart + nlIdx;
  // No boundary fits; hard-split at maxChars (deterministic).
  // v0.42.0.0: route through safeSplitIndex so a hard-split that lands
  // between a UTF-16 surrogate pair (emoji / non-BMP CJK / mathematical
  // alphanumerics) doesn't orphan the high surrogate — that would change
  // chunk byte-content vs the source and break the D9 stable-chunk-identity
  // invariant on the next retry.
  return safeSplitIndex(text, maxChars);
}

/**
 * D6: orchestrator-side deterministic slug rewrite. Zero Sonnet trust.
 *
 * Expected shape from `buildSynthesisPrompt` for a chunked child is already
 * `<base>-<hash6>-c<idx>`, but if Sonnet drops the chunk suffix this rewrite
 * enforces uniqueness post-hoc. Same hash AND same chunk idx → idempotent.
 *
 * Pure function. Cases:
 *   - already correctly suffixed (`...-<hash6>-c<idx>`) → return unchanged.
 *   - bare hash suffix (`...-<hash6>`) → append `-c<idx>`.
 *   - some other shape → pass through (orchestrator can't safely guess
 *     where to inject the chunk index; e2e test pins this).
 */
export function rewriteChunkedSlug(slug: string, hash6: string, idx: number): string {
  if (!slug) return slug;
  const expected = `${hash6}-c${idx}`;
  // Already correctly chunk-suffixed.
  if (slug === expected) return slug;
  if (slug.endsWith(`-${expected}`) || slug.endsWith(`/${expected}`)) return slug;
  // Bare hash6 at end of last path segment: rewrite.
  // Match either at start-of-slug, after a "/" path separator, or after a "-".
  const re = new RegExp(`(^|[/-])${hash6}$`);
  if (re.test(slug)) return `${slug}-c${idx}`;
  // Unknown shape — pass through; collision risk is now bounded by Sonnet's
  // per-chunk-prompt guidance and the existing slug-prefix allow-list.
  return slug;
}

// ── Public entry ──────────────────────────────────────────────────────

export interface SynthesizePhaseOpts {
  since?:string;
  syncCutoffAt?: number;
  brainDir: string;
  dryRun: boolean;
  /** Generic in-cycle keepalive for cycle-lock TTL renewal during long waits. */
  yieldDuringPhase?: () => Promise<void>;
  /**
   * Override the corpus directory and other tunables. Primarily for the
   * `gbrain dream --input <file>` ad-hoc path; bypasses config reads.
   */
  inputFile?: string;
  date?: string;
  from?: string;
  to?: string;
  /**
   * Disable the self-consumption guard. Wired from the
   * `--unsafe-bypass-dream-guard` CLI flag. NOT auto-applied for `--input`
   * because that would allow any dream-generated page to silently re-enter
   * the synthesize loop. Caller must opt in explicitly.
   */
  bypassDreamGuard?: boolean;
  /** Source resolved by the cycle; keeps child writes and summary source-local. */
  sourceId?: string;
  signal?: AbortSignal;
  deadlineAtMs?: number | null;
  privateQueueOwnerJobId?: number | null;
  changedSlugs?: string[];
  roundWork?: import('../pmbrain-adapters/deep-round-work.ts').DeepRoundWork;
}

export async function loadDreamWriteSettings(
  engine: BrainEngine,
  brainDir: string,
): Promise<{ outputRoot: string; dualWrite: boolean }> {
  const [configuredOutputDir, configuredDualWrite] = await Promise.all([
    engine.getConfig('dream.synthesize.output_dir'),
    engine.getConfig('dream.synthesize.dual_write'),
  ]);
  return {
    outputRoot: resolveDreamOutputRoot(brainDir, configuredOutputDir),
    dualWrite: configuredDualWrite !== 'false',
  };
}

export async function runPhaseSynthesize(
  engine: BrainEngine,
  opts: SynthesizePhaseOpts,
): Promise<PhaseResult> {
  const start = Date.now();
  let ownedPrivateQueue: { queue: MinionQueue; name: string } | null = null;
  // Normalize brainDir to an absolute path BEFORE any reverse-write. Without
  // this, a relative or empty brainDir flows down to writeReversePages →
  // `join(brainDir, '${slug}.md')` → relative path → resolves against cwd at
  // writeFileSync time, spilling synthesize output into whatever directory
  // the cycle ran from (e.g., `companies/novamind.md` at the repo root).
  // Surfaced by the warm-narwhal wave when E2E test cleanup found orphan
  // synthesize pages at repo root from a `runCycle({brainDir: '.'})` call
  // chain. Throw on empty (silent cwd-resolution is worse than a loud
  // failure); resolve if relative (`.` / `./brain` / `../sibling` all valid
  // inputs but must canonicalize before the write).
  if (!opts.brainDir || opts.brainDir.trim() === '') {
    return failed(makeError('InternalError', 'BRAINDIR_EMPTY',
      'opts.brainDir is empty; refusing to run synthesize. Pass an absolute path.'));
  }
  if (!isAbsolute(opts.brainDir)) {
    opts.brainDir = resolve(opts.brainDir);
  }
  try {
    throwIfAborted(opts.signal, '[dream] synthesize');
    const config = await loadSynthConfig(engine);
    const summaryDate = await resolveCycleDate(engine, { explicitDate: opts.date });
    const { outputRoot, dualWrite } = await loadDreamWriteSettings(engine, opts.brainDir);
    const synthesisModelDetails = dreamModelDetails(config.resolvedModel, 'gateway_tool_loop');
    const verdictModelDetails = dreamModelDetails(config.resolvedVerdictModel, 'verdict_chat');
    const modelDetails = {
      ...synthesisModelDetails,
      verdict_model_id: config.resolvedVerdictModel.model,
      verdict_model_tier: config.resolvedVerdictModel.tier ?? null,
      verdict_model_source: config.resolvedVerdictModel.source,
      verdict_provider_id: config.resolvedVerdictModel.provider_id,
      verdict_fallback_used: config.resolvedVerdictModel.fallback_used,
    };

    // Allow ad-hoc --input to run even when config is disabled.
    if (!opts.inputFile && !config.corpusDir && !(await conversationPagesOptedIn(engine))) {
      return skipped('not_configured',
        'dream.synthesize.session_corpus_dir is unset', modelDetails);
    }
    if (!opts.inputFile && !config.enabled) {
      return skipped('not_configured',
        'dream.synthesize.enabled is explicitly false', modelDetails);
    }

    // Cooldown check (skipped for explicit --input / --date / --from / --to runs).
    const explicitTarget = opts.inputFile || opts.date || opts.from || opts.to;
    if (!explicitTarget) {
      const cooldown = await checkCooldown(engine, config.cooldownHours);
      if (cooldown.active) {
        return skipped('cooldown_active',
          `synthesize cooled down until ${cooldown.expires_at} (${config.cooldownHours}h cooldown)`,
          { ...modelDetails, cooldown_until: cooldown.expires_at });
      }
    }

    if (opts.bypassDreamGuard) {
      process.stderr.write(
        '[dream] WARNING: --unsafe-bypass-dream-guard set; self-consumption guard disabled. ' +
        'Re-ingestion of dream output will incur Sonnet costs forever.\n',
      );
    }

    // v0.32.6 M2: pre-fetch prior contradictions from the most recent probe
    // run (if any). Surfaced as an informational block to the synthesize
    // subagent so it knows which slugs it should reconcile if it writes to
    // them. Best-effort — a probe that's never run is a normal early state.
    const priorContradictionsBlock = await loadPriorContradictionsBlock(engine);

    const explicitInputIsDirectory = opts.inputFile
      ? statSync(opts.inputFile, { throwIfNoEntry: opts.syncCutoffAt === undefined })?.isDirectory() === true : false;

    // Discover.
    const rawTranscripts = await withConversationPages(engine,opts,config,opts.inputFile
      ? loadAdHocTranscript(opts.inputFile, config.minChars, config.excludePatterns, opts.bypassDreamGuard, opts.syncCutoffAt)
      : !config.corpusDir ? [] : discoverTranscripts({
          corpusDir: config.corpusDir!,
          since:opts.since,
          syncCutoffAt: opts.syncCutoffAt,
          meetingTranscriptsDir: config.meetingTranscriptsDir ?? undefined,
          minChars: config.minChars,
          excludePatterns: config.excludePatterns,
          date: opts.date,
          from: opts.from,
          to: opts.to,
          bypassGuard: opts.bypassDreamGuard,
        }));
    const deduped = explicitInputIsDirectory
      ? dedupeExplicitInputTranscripts(rawTranscripts)
      : { transcripts: rawTranscripts, duplicateInputSkips: [] };
    const duplicateInputSkips = deduped.duplicateInputSkips;
    const scope = opts.roundWork?.prioritySlugs ?? opts.changedSlugs;
    const wanted = new Set(scope?.map(slug => slug.replace(/\\/g, '/').toLowerCase()));
    const isFresh = (transcript: DiscoveredTranscript) => {
      const path = transcript.filePath.replace(/\\/g, '/').toLowerCase();
      for (const slug of wanted) if (path.endsWith('/' + slug) || path.endsWith('/' + slug + '.md') || path.endsWith('/' + slug + '.txt') || path.includes('/' + slug + '.') || path.endsWith(slug)) return true;
      return false;
    };
    const orderRoundWork = opts.roundWork ? (await import('../pmbrain-adapters/deep-round-work.ts')).orderRoundWork : undefined;
    const successfulKeys = opts.roundWork ? await loadSuccessfulLegacySynthesisKeys(engine, opts.sourceId ?? 'default') : undefined;
    const pending = successfulKeys ? deduped.transcripts.filter(t => !findLegacyCompletion(successfulKeys, t.filePath, t.contentHash.slice(0, 16))) : deduped.transcripts;
    const transcripts = orderRoundWork ? orderRoundWork(pending, isFresh, pending.length) : scope === undefined ? pending : pending.filter(isFresh);

    if (transcripts.length === 0) {
      return ok('no transcripts to process', {
        ...modelDetails,
        transcripts_discovered: rawTranscripts.length,
        transcripts_unique: transcripts.length,
        transcripts_processed: 0,
        pages_written: 0,
        duplicate_skips: duplicateInputSkips,
      });
    }

    // Expiry is enforced on reads; housekeeping is best-effort so a sweep
    // outage cannot block otherwise valid Dream synthesis work.
    try {
      const swept = await engine.sweepDreamVerdicts();
      if (swept > 0) process.stderr.write(`[dream] swept ${swept} expired verdict cache row(s)\n`);
    } catch (e) {
      process.stderr.write(
        `[dream] warning: verdict cache sweep failed: ${e instanceof Error ? e.message : String(e)}\n`,
      );
    }

    // Structured significance triage (cached only when the cheap-model
    // response is complete and parseable). Legacy boolean-only rows are
    // deliberately re-judged so the expensive pass can consume segments,
    // entities and content type instead of re-scanning from scratch.
    const worthProcessing: DiscoveredTranscript[] = [];
    let verdicts: Array<{
      filePath: string;
      worth: boolean;
      score: number | null;
      content_type: string | null;
      reasons: string[];
      cached: boolean;
      unreliable?: string;
      deferred?: boolean;
    }> = [];
    const structuredVerdicts = new Map<string, DreamVerdict>();
    const triageStart=performance.now();
    let triageTimeouts = 0;
    let triageStats = { judged: 0, cacheHits: 0, unreliable: 0, deferred: 0 };
    // Provider-aware judge client routes through gateway.chat, so any
    // configured provider works (Anthropic, DeepSeek, OpenRouter, Voyage,
    // Ollama, llama-server, etc.). Returns null when the resolved verdict
    // model has no reachable provider (legacy "no API key" branch preserved
    // as the cheap pre-flight check).
    if (explicitInputIsDirectory) {
      for (const t of transcripts) {
        verdicts.push({
          filePath: t.filePath,
          worth: true,
          score: null,
          content_type: null,
          reasons: ['explicit input folder selected'],
          cached: false,
        });
        worthProcessing.push(t);
      }
    } else {
      const triage = await runStructuredTriagePass(engine, transcripts, {
        model: config.verdictModel,
        maxChars: config.triage.maxChars,
        maxTokens: config.triage.maxTokens,
        threshold: config.triage.threshold,
        rescue: await engine.getConfig('dream.synthesize.triage_rescue') === 'true' ? undefined : { floor: 0.30, minSegments: 0, contentTypes: [] },
        concurrency: config.triage.concurrency,
        maxMs: opts.roundWork ? Math.max(1, Math.min(config.triage.maxMs || Infinity, (opts.roundWork.deadlineAtMs ?? Infinity) - Date.now())) : config.triage.maxMs,
        maxJudgments: opts.roundWork ? 12 : undefined,
        deferVerdictTimeout: !!opts.roundWork,
        judge: makeJudgeClient(config.verdictModel, opts.signal,{timeoutMs:config.triage.requestTimeoutMs}),
      }, opts.yieldDuringPhase);
      verdicts = triage.reports;
      triageTimeouts = triage.reports.filter(item => item.timeout).length;
      triage.byPath.forEach((verdict, path) => structuredVerdicts.set(path, verdict));
      triageStats = {
        judged: triage.judged,
        cacheHits: triage.cacheHits,
        unreliable: triage.unreliable,
        deferred: triage.deferred,
      };
      for (let i = 0; i < transcripts.length; i++) {
        if (triage.reports[i]?.worth) worthProcessing.push(transcripts[i]);
      }
    }

    // Dry-run stops here: significance filter ran (Haiku verdicts cached),
    // but no Sonnet synthesis. Codex finding #8: --dry-run does NOT mean
    // "zero LLM calls"; it means "skip Sonnet."
    if (opts.dryRun) {
      return ok(`dry-run: ${worthProcessing.length} of ${rawTranscripts.length} transcripts would synthesize`, {
        ...modelDetails,
        verdict_execution: verdictModelDetails,
        formal_synthesis_called: false,
        transcripts_discovered: rawTranscripts.length,
        transcripts_unique: transcripts.length,
        transcripts_processed: 0,
        pages_written: 0,
        verdicts,
        triage: triageStats,
        duplicate_skips: duplicateInputSkips,
        dryRun: true,
      });
    }

    if (worthProcessing.length === 0) {
      // Even with verdicts, the cooldown timestamp is updated only on a
      // real successful run — not on "nothing worth processing." Lets a
      // re-run pick up if a new transcript lands later.
      const result = ok('all transcripts skipped by significance filter', {
        ...modelDetails,
        transcripts_discovered: rawTranscripts.length,
        transcripts_unique: transcripts.length,
        transcripts_processed: 0,
        pages_written: 0,
        verdicts,
        triage: triageStats,
        duplicate_skips: duplicateInputSkips,
      });
      if (opts.roundWork && triageStats.deferred) {
        result.status = 'warn';
        result.details.round_synthesis_remaining = triageStats.deferred;
        if (triageTimeouts) {
          result.summary = 'conversation triage timed out for ' + triageTimeouts + ' transcript(s)';
          result.details.round_synthesis_timeouts = triageTimeouts;
        }
      }
      return result;
    }

    // Fan-out: submit one subagent per worth-processing transcript (or one
    // per chunk for transcripts that exceed the model's per-prompt budget).
    const triageMs=Math.round(performance.now()-triageStart);
    const allowedSlugPrefixes = await loadAllowedSlugPrefixes();
    if (allowedSlugPrefixes.length === 0) {
      return failed(makeError('InternalError', 'NO_ALLOWLIST',
        'skills/_brain-filing-rules.json missing dream_synthesize_paths.globs'));
    }

    // Build one Source-scoped, zero-Embedding candidate index for the phase.
    const manifestSourceId = opts.sourceId ?? 'default';
    let manifestCtx: ManifestContext | null = null;
    if (config.linkManifest) {
      try {
        manifestCtx = await buildManifestContext(engine, manifestSourceId);
      } catch (e) {
        process.stderr.write(
          `[dream] manifest context build failed (continuing without manifests): ${e instanceof Error ? e.message : String(e)}\n`,
        );
      }
    }

    const queue = new MinionQueue(engine);
    const childQueueName = `dream-inline-${Date.now()}-${randomUUID().slice(0, 8)}`;
    ownedPrivateQueue = { queue, name: childQueueName };
    const privateQueueOwnerToken = randomUUID();
    const renewPrivateQueueLease = queue.makeThrottledLeaseRenewer(
      childQueueName,
      privateQueueOwnerToken,
      opts.yieldDuringPhase,
    );
    const remainingMs = opts.deadlineAtMs == null
      ? 35 * 60 * 1000
      : Math.max(0, opts.deadlineAtMs - CYCLE_DEADLINE_RESERVE_MS - Date.now());
    if (remainingMs < 2 * 60 * 1000) {
      return skipped('insufficient_cycle_budget', 'synthesize deferred: not enough parent job time remains');
    }
    const childIds: number[] = [];
    /** Map child job_id → chunk metadata for D6 orchestrator-side slug rewrite. */
    const chunkInfo = new Map<number, { idx: number; hash6: string }>();
    /** Skip reasons for the cycle report (D5 cap hits, D8 legacy-key skips). */
    const skipReports: Array<{ filePath: string; reason: string }> = [];

    const maxCharsPerChunk = computeChunkCharBudget(config.model, config.maxPromptTokens);
    const successfulLegacyKeys = successfulKeys ?? await loadSuccessfulLegacySynthesisKeys(
      engine,
      opts.sourceId ?? 'default',
    );

    const batch = orderRoundWork ? orderRoundWork(worthProcessing, isFresh, 6, 2) : worthProcessing;
    const searchStart = performance.now();
    const prepared = new Map<DiscoveredTranscript, ReturnType<typeof splitTranscriptByBudget>>();
    if (manifestCtx && opts.roundWork && engine.kind === 'pglite') {
      for (const t of batch) {
        throwIfAborted(opts.signal, '[dream] synthesize manifest');
        if (Date.now() >= (opts.roundWork.deadlineAtMs ?? Infinity)) break;
        if (findLegacyCompletion(successfulLegacyKeys, t.filePath, t.contentHash.slice(0, 16))) continue;
        const chunks = splitTranscriptByBudget(t.content, t.contentHash, maxCharsPerChunk);
        if (chunks.length <= config.maxChunksPerTranscript) prepared.set(t, chunks);
      }
    }
    const search = prepared.size > 1 ? await prepareManifestSearch(engine,
      Array.from(prepared.keys(), t => ({ verdict: structuredVerdicts.get(t.filePath), basename: t.basename })),
      manifestSourceId) : undefined;
    let manifestMs = performance.now() - searchStart;
    const transcriptJobs = new Map<DiscoveredTranscript, number[]>();
    let attempted = 0;
    for (const t of batch) {
      throwIfAborted(opts.signal, '[dream] synthesize submission');
      if (opts.roundWork && (Date.now() >= (opts.roundWork.deadlineAtMs ?? Infinity) || childIds.length >= 8)) break;
      attempted++;
      const hash16 = t.contentHash.slice(0, 16);
      const hash6 = t.contentHash.slice(0, 6);

      // D8: single→multi-chunk migration safety. If a completed legacy
      // single-chunk job exists for this content_hash, treat as already-
      // synthesized and skip. Prevents duplicate writes when a transcript
      // that was previously single-chunk now multi-chunks (because budget
      // shrank or model changed).
      const legacyCompletion = findLegacyCompletion(
        successfulLegacyKeys,
        t.filePath,
        hash16,
      );
      if (legacyCompletion) {
        skipReports.push({
          filePath: t.filePath,
          reason: legacyCompletion === 'chunked'
            ? 'already_synthesized_legacy_chunked'
            : 'already_synthesized_legacy_single_chunk',
        });
        continue;
      }

      const chunks = prepared.get(t) ?? splitTranscriptByBudget(t.content, t.contentHash, maxCharsPerChunk);

      // D5 cap hit: log + skip; do NOT write to dream_verdicts. Closes the
      // poison-pill class — next cycle re-attempts under whatever budget
      // is then current.
      if (chunks.length > config.maxChunksPerTranscript) {
        process.stderr.write(
          `[dream] transcript ${t.basename} produced ${chunks.length} chunks at ` +
          `${maxCharsPerChunk}-char budget (cap=${config.maxChunksPerTranscript}); skipping. ` +
          `Increase dream.synthesize.max_chunks_per_transcript or use a larger-context model.\n`,
        );
        skipReports.push({
          filePath: t.filePath,
          reason: `oversize_after_split: ${chunks.length}/${config.maxChunksPerTranscript}`,
        });
        continue;
      }

      const isChunked = chunks.length > 1;
      const jobsForTranscript: number[] = [];
      // queue.add subagent validator (classifyCapabilities → resolveRecipe)
      // requires `provider:model`. resolveModel can return a bare id when
      // TIER_DEFAULTS / DEFAULT_ALIASES carry a bare value; ensure the
      // anthropic: prefix is present for known claude-* ids before passing
      // to the queue. Non-anthropic providers must already declare a colon.
      const subagentModel = config.model.includes(':')
        ? config.model
        : config.model.toLowerCase().startsWith('claude-')
          ? `anthropic:${config.model}`
          : config.model;
      const manifestStart=performance.now();
      const manifestBlock = manifestCtx
        ? (await buildLinkManifest(
            engine,
            manifestCtx,
            structuredVerdicts.get(t.filePath),
            t.basename,
            { outputRoot: 'wiki', sourceId: manifestSourceId, search },
          )).block
        : '';
      manifestMs+=performance.now()-manifestStart;
      for (let i = 0; i < chunks.length; i++) {
        throwIfAborted(opts.signal, '[dream] synthesize submission');
        const triageMapBlock = buildStructuredTriageMapBlock(
          structuredVerdicts.get(t.filePath),
          chunks[i],
          chunks.length,
        );
        const childData: SubagentHandlerData = {
          prompt: buildSynthesisPrompt(
            t,
            chunks[i],
            i,
            chunks.length,
            priorContradictionsBlock,
            triageMapBlock,
            manifestBlock,
          ),
          model: subagentModel,
          max_turns: 30,
          turn_timeout_ms: 300_000,
          allowed_slug_prefixes: allowedSlugPrefixes,
          ...(opts.sourceId ? { source_id: opts.sourceId } : {}),
        };
        // Keep producer identity stable when the corpus directory moves.
        const synthesisKey =
          `dream:synth-v2:${encodeURIComponent(opts.sourceId ?? 'default')}` +
          `:filename:${encodeURIComponent(basename(t.filePath))}:${hash16}`;
        const baseIdempotencyKey = isChunked
          ? `${synthesisKey}:c${i}of${chunks.length}`
          : synthesisKey;
        const idempotency_key = await retryableSynthesisIdempotencyKey(
          engine,
          baseIdempotencyKey,
          start,
        );
        const submitOpts: Partial<MinionJobInput> = {
          max_attempts: 1,
          max_stalled: 3,
          on_child_fail: 'continue',
          idempotency_key,
          timeout_ms: Math.min(30 * 60 * 1000, remainingMs),
          queue: childQueueName,
          private_queue_owner_job_id: opts.privateQueueOwnerJobId ?? null,
          private_queue_owner_token: privateQueueOwnerToken,
          private_queue_lease_ms: DEFAULT_PRIVATE_QUEUE_LEASE_MS,
        };
        const child = await queue.add(
          'subagent',
          childData as unknown as Record<string, unknown>,
          submitOpts,
          { allowProtectedSubmit: true },
        );
        childIds.push(child.id);
        jobsForTranscript.push(child.id);
        if (isChunked) {
          chunkInfo.set(child.id, { idx: i, hash6 });
        }
      }
      transcriptJobs.set(t, jobsForTranscript);
      if (opts.roundWork) {
        await runSubagentsInline(engine, queue, childQueueName, renewPrivateQueueLease, undefined, undefined, opts.signal);
      }
    }

    throwIfAborted(opts.signal, '[dream] synthesize children');
    if (!opts.roundWork) await runSubagentsInline(
      engine,
      queue,
      childQueueName,
      renewPrivateQueueLease,
      undefined,
      undefined,
      opts.signal,
    );

    // Wait for every child to reach a terminal state. Tick yieldDuringPhase
    // every 5 min so the cycle lock TTL refreshes.
    const childOutcomes: Array<{ jobId: number; status: string; error?: string }> = [];
    for (const jobId of childIds) {
      try {
        const job = await waitForCompletion(queue, jobId, {
          timeoutMs: remainingMs,
          pollMs: 5 * 1000,
          signal: opts.signal,
          onPoll: renewPrivateQueueLease,
        });
        throwIfAborted(opts.signal, '[dream] synthesize completion');
        childOutcomes.push({ jobId, status: job.status, ...(job.error_text ? { error: job.error_text } : {}) });
      } catch (e) {
        if (e instanceof TimeoutError) {
          childOutcomes.push({ jobId, status: 'timeout' });
        } else {
          throw e;
        }
      }
      // After each child terminal, give the cycle lock + worker job lock a chance.
      if (opts.yieldDuringPhase) {
        try { await opts.yieldDuringPhase(); } catch { /* best-effort */ }
      }
    }

    // Collect slugs from put_page tool executions across the children
    // (codex finding #2: deterministic provenance, NOT pages.updated_at).
    // D6 orchestrator slug rewrite: chunkInfo drives post-hoc rewrite of
    // bare-hash slugs to `<hash6>-c<idx>` so chunked siblings can't collide
    // even if Sonnet drops the chunk suffix.
    // v0.32.8: refs carry source_id so reverseWriteRefs picks the correct
    // (source, slug) row (currently always 'default' from subagent put_page).
    const cycleSourceId = opts.sourceId ?? 'default';
    throwIfAborted(opts.signal, '[dream] synthesize output');
    const writtenRefs = await collectChildPutPageSlugs(engine, childIds, chunkInfo, cycleSourceId);
    if (await engine.getConfig('dream.synthesize.quote_verify') === 'true') {
      const transcriptsByPath = new Map(worthProcessing.map(t => [t.filePath, { content: t.content, hash6: t.contentHash.slice(0, 6) }]));
      const verifiedRefs = writtenRefs.map(ref => {
        const candidates = worthProcessing.filter(t => ref.slug.includes(`-${t.contentHash.slice(0, 6)}`));
        return { ...ref, raw_source: candidates.length === 1 ? candidates[0].filePath : undefined };
      });
      const createdRefs = await engine.executeRaw<{ slug: string; source_id: string }>(
        `SELECT p.slug, p.source_id FROM pages p
         JOIN unnest($1::text[], $2::text[]) AS r(slug, source_id) ON p.slug = r.slug AND p.source_id = r.source_id
         WHERE p.created_at >= $3::timestamptz AND p.deleted_at IS NULL`,
        [verifiedRefs.map(r => r.slug), verifiedRefs.map(r => r.source_id), new Date(start).toISOString()],
      );
      const createdKeys = new Set(createdRefs.map(r => JSON.stringify([r.source_id, r.slug])));
      await verifyAndRepairDreamPages(engine, verifiedRefs.filter(r => createdKeys.has(JSON.stringify([r.source_id, r.slug]))), transcriptsByPath, { signal: opts.signal });
    }
    await stampDreamProvenance(engine, writtenRefs, summaryDate);

    // Dual-write: reverse-render each DB row → markdown file.
    const reverseWriteCount = dualWrite
      ? await reverseWriteRefs(engine, outputRoot, writtenRefs, cycleSourceId)
      : 0;

    // Summary index page (deterministic; orchestrator-written via direct
    // engine.putPage so no allow-list path needed).
    const summarySlug = `dream-cycle-summaries/${summaryDate}`;
    // Back-compat: writeSummaryPage takes string[] for display; map refs back to slugs.
    const writtenSlugs = writtenRefs.map(r => r.slug);
    const completedJobs = new Set(childOutcomes.filter(item => item.status === 'completed').map(item => item.jobId));
    const summaryWritten = SUMMARY_SLUG_RE.test(summarySlug) && (!opts.roundWork || completedJobs.size > 0);
    if (summaryWritten) {
      await writeSummaryPage(
        engine,
        outputRoot,
        summarySlug,
        summaryDate,
        writtenSlugs,
        childOutcomes,
        dualWrite,
        cycleSourceId,
      );
    }

    const ms = Date.now() - start;
    const submittedTranscripts = attempted - skipReports.length;
    const completedTranscripts = [...transcriptJobs].filter(([, jobs]) => jobs.length > 0 && jobs.every(id => completedJobs.has(id))).map(([transcript]) => transcript);
    const newTranscripts = completedTranscripts.filter(isFresh).length;
    const roundRemaining = worthProcessing.length - attempted + triageStats.deferred + transcriptJobs.size - completedTranscripts.length
      + skipReports.filter(item => item.reason.startsWith('oversize_after_split:')).length;
    await recordSynthesisCompletion(engine, childIds.length, completedJobs.size, roundRemaining);
    const report = ok(`${completedTranscripts.length}/${submittedTranscripts} transcript(s) synthesized in ${(ms / 1000).toFixed(1)}s`, {
      ...modelDetails,
      transcripts_discovered: rawTranscripts.length,
      transcripts_unique: transcripts.length,
      transcripts_processed: completedTranscripts.length,
      ...(opts.roundWork && {
        round_synthesis_remaining: roundRemaining,
        ...(triageTimeouts ? {round_synthesis_timeouts: triageTimeouts} : {}),
        round_synthesis_fresh: newTranscripts,
        round_synthesis_older: completedTranscripts.length - newTranscripts,
        round_time_reached: Date.now() >= (opts.roundWork.deadlineAtMs ?? Infinity),
      }),
      pages_written: writtenSlugs.length,
      // v0.29: emit the slug list so the recompute_emotional_weight phase can
      // union with sync's pagesAffected and recompute weights for every page
      // synthesize wrote in this cycle.
      written_slugs: writtenSlugs,
      reverse_write_count: reverseWriteCount,
      dual_write_enabled: dualWrite,
      output_dir: outputRoot,
      child_outcomes: childOutcomes,
      // Children submitted (one per chunk for chunked transcripts; one per
      // transcript for single-chunk). Differs from transcripts_processed
      // when chunking is in play.
      children_submitted: childIds.length,
      triage_ms:triageMs,link_manifest_ms:Math.round(manifestMs),manifest_unique_queries:search?.size,
      // D5 cap hits + D8 legacy-key skips. Empty when nothing skipped.
      skips: skipReports,
      duplicate_skips: duplicateInputSkips,
      summary_slug: summarySlug,
      summary_written: summaryWritten,
      verdicts,
    });
    if (opts.roundWork && roundRemaining) report.status = 'warn';
    const failedChild = childOutcomes.find(item => item.status !== 'completed');
    if (failedChild) {
      report.status = 'warn';
      report.error = makeError('InternalError', 'SYNTH_CHILD_FAIL', failedChild.error ?? `synthesis job ${failedChild.jobId}: ${failedChild.status}`);
      report.details.stop_reason = 'failure';
    }
    return report;
  } catch (e) {
    return failed(makeError('InternalError', 'SYNTH_PHASE_FAIL',
      e instanceof Error ? (e.message || 'synthesize phase threw') : String(e)));
  } finally {
    if (ownedPrivateQueue) {
      try {
        await ownedPrivateQueue.queue.reconcilePrivateQueue(
          ownedPrivateQueue.name,
          'synthesize phase ended',
        );
      } catch (cleanupError) {
        process.stderr.write(
          `[dream] synthesize private-queue cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}\n`,
        );
      }
    }
  }
}

// ── Config ────────────────────────────────────────────────────────────

async function retryableSynthesisIdempotencyKey(
  engine: BrainEngine,
  baseKey: string,
  runNonce: number,
): Promise<string> {
  const rows = await engine.executeRaw<{ status: string }>(
    `SELECT status FROM minion_jobs WHERE idempotency_key = $1 LIMIT 1`,
    [baseKey],
  );
  const status = rows[0]?.status;
  if (status === 'failed' || status === 'dead' || status === 'cancelled') {
    return `${baseKey}:retry:${runNonce}`;
  }
  return baseKey;
}

interface SynthConfig {
  enabled: boolean;
  corpusDir: string | null;
  meetingTranscriptsDir: string | null;
  minChars: number;
  excludePatterns: string[];
  model: string;
  verdictModel: string;
  resolvedModel: ResolvedModel;
  resolvedVerdictModel: ResolvedModel;
  cooldownHours: number;
  /**
   * D1: Override the per-chunk token budget (model_context × HEADROOM_RATIO
   * by default). Floor MIN_PROMPT_TOKENS, no upper cap (model context wins).
   * Surface name follows PR #748: `dream.synthesize.max_prompt_tokens`.
   * `null` means use the model-context lookup.
   */
  maxPromptTokens: number | null;
  /**
   * D5/D10: Cap on chunks produced from a single transcript. On cap hit, the
   * transcript is logged + skipped (NOT cached in dream_verdicts — closes the
   * cache-poisoning class). Operator override:
   * `dream.synthesize.max_chunks_per_transcript`.
   */
  maxChunksPerTranscript: number;
  /** Pre-resolved, Source-scoped wikilink candidates; default enabled. */
  linkManifest: boolean;
  triage: {
    requestTimeoutMs:number;
    threshold: number;
    maxChars: number;
    maxTokens: number;
    maxMs: number;
    concurrency: number;
  };
}

async function loadSynthConfig(engine: BrainEngine): Promise<SynthConfig> {
  const enabledRaw = await engine.getConfig('dream.synthesize.enabled');
  const corpusDir = await engine.getConfig('dream.synthesize.session_corpus_dir');
  // v2: enabled defaults to true when corpus dir is configured, false otherwise.
  // Explicit enabled=false still wins for pausing synthesis without removing corpus config.
  const enabled = enabledRaw === 'false' ? false : (enabledRaw === 'true' || !!corpusDir || await conversationPagesOptedIn(engine));
  const meetingTranscriptsDir = await engine.getConfig('dream.synthesize.meeting_transcripts_dir');
  const minCharsStr = await engine.getConfig('dream.synthesize.min_chars');
  const excludeStr = await engine.getConfig('dream.synthesize.exclude_patterns');
  const resolvedModel = await resolveDreamModel(engine, { phase: 'synthesize' });
  const resolvedVerdictModel = await resolveDreamModel(engine, { phase: 'synthesize_verdict' });
  const model = resolvedModel.model;
  const verdictModel = resolvedVerdictModel.model;
  const cooldownHoursStr = await engine.getConfig('dream.synthesize.cooldown_hours');
  const maxPromptTokensStr = await engine.getConfig('dream.synthesize.max_prompt_tokens');
  const maxChunksStr = await engine.getConfig('dream.synthesize.max_chunks_per_transcript');
  const linkManifestRaw = (await engine.getConfig('dream.synthesize.link_manifest'))
    ?.trim()
    .toLowerCase();
  const triageThresholdRaw = await engine.getConfig('dream.synthesize.triage_threshold');
  const triageMaxCharsRaw = await engine.getConfig('dream.synthesize.triage_max_chars');
  const triageMaxTokensRaw = await engine.getConfig('dream.synthesize.triage_max_tokens');
  const triageMaxMsRaw = await engine.getConfig('dream.synthesize.triage_max_ms');
  const triageConcurrencyRaw = await engine.getConfig('dream.synthesize.triage_concurrency');
  const verdictTimeoutRaw=await engine.getConfig('dream.synthesize.verdict_timeout_ms');
  const verdictTimeout=verdictTimeoutRaw===null?(await engine.getConfig('dream.knowledge.enabled')==='true'?120_000:VERDICT_TIMEOUT_MS):Number(verdictTimeoutRaw);
  if(!Number.isSafeInteger(verdictTimeout)||verdictTimeout<=0||verdictTimeout>2_147_483_647)throw new Error('invalid_verdict_timeout: expected a positive request timeout');

  const finiteNumber = (raw: string | null, fallback: number): number => {
    if (raw === null || raw.trim() === '') return fallback;
    const value = Number(raw);
    return Number.isFinite(value) ? value : fallback;
  };

  let excludePatterns: string[] = ['medical', 'therapy'];
  if (excludeStr) {
    try {
      const parsed = JSON.parse(excludeStr);
      if (Array.isArray(parsed)) excludePatterns = parsed.filter(p => typeof p === 'string');
    } catch { /* keep default */ }
  }

  // D1: max_prompt_tokens floored at MIN_PROMPT_TOKENS; null → use model lookup.
  let maxPromptTokens: number | null = null;
  if (maxPromptTokensStr) {
    const parsed = parseInt(maxPromptTokensStr, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      maxPromptTokens = Math.max(MIN_PROMPT_TOKENS, parsed);
    }
  }
  // D10: max_chunks default 24, floor 1.
  let maxChunksPerTranscript = DEFAULT_MAX_CHUNKS;
  if (maxChunksStr) {
    const parsed = parseInt(maxChunksStr, 10);
    if (Number.isFinite(parsed) && parsed >= 1) {
      maxChunksPerTranscript = parsed;
    }
  }

  return {
    enabled,
    corpusDir: corpusDir ?? null,
    meetingTranscriptsDir: meetingTranscriptsDir ?? null,
    minChars: minCharsStr ? Math.max(0, parseInt(minCharsStr, 10) || 2000) : 2000,
    excludePatterns,
    model,
    verdictModel,
    resolvedModel,
    resolvedVerdictModel,
    cooldownHours: Math.max(0, finiteNumber(cooldownHoursStr, 12)),
    maxPromptTokens,
    maxChunksPerTranscript,
    linkManifest: !(
      linkManifestRaw === 'false' ||
      linkManifestRaw === '0' ||
      linkManifestRaw === 'off'
    ),
    triage: {
      requestTimeoutMs:verdictTimeout,
      threshold: Math.max(0, Math.min(1, finiteNumber(triageThresholdRaw, DEFAULT_TRIAGE_THRESHOLD))),
      maxChars: Math.max(1000, Math.floor(finiteNumber(triageMaxCharsRaw, 24_000))),
      maxTokens: Math.max(128, Math.floor(finiteNumber(triageMaxTokensRaw, 2048))),
      maxMs: Math.max(0, Math.floor(finiteNumber(triageMaxMsRaw, 5 * 60 * 1000))),
      concurrency: Math.max(1, Math.min(16, Math.floor(finiteNumber(triageConcurrencyRaw, 4)))),
    },
  };
}

export async function recordSynthesisCompletion(
  engine: Pick<BrainEngine, 'setConfig'>, submitted: number, completed: number, remaining: number,
): Promise<void> {
  if (submitted > 0 && completed === submitted && remaining === 0) {
    await engine.setConfig('dream.synthesize.last_completion_ts', new Date().toISOString());
  }
}

async function checkCooldown(
  engine: BrainEngine,
  hours: number,
): Promise<{ active: boolean; expires_at?: string }> {
  if (hours <= 0) return { active: false };
  const last = await engine.getConfig('dream.synthesize.last_completion_ts');
  if (!last) return { active: false };
  const lastMs = Date.parse(last);
  if (Number.isNaN(lastMs)) return { active: false };
  const expiresMs = lastMs + hours * 60 * 60 * 1000;
  if (Date.now() >= expiresMs) return { active: false };
  return { active: true, expires_at: new Date(expiresMs).toISOString() };
}

// ── Allow-list source of truth ───────────────────────────────────────

// ── Significance judge (gateway-routed; provider-agnostic) ──────────────
//
// The JudgeClient interface is unchanged for test-seam stability — existing
// tests that pass a mock client to judgeSignificance keep working byte-
// identically. Only the construction path moved from `new Anthropic()` to
// `gateway.chat()` so any provider with a registered recipe (Anthropic,
// DeepSeek, OpenRouter, Voyage, Ollama, llama-server, etc.) is reachable
// via `gbrain config set models.dream.synthesize_verdict <provider>:<model>`.
//
// This mirrors v0.35.5.0's `tryBuildGatewayClient` in src/core/think/index.ts
// (which closed #952 for runThink). Same pattern, same trade-offs:
// construction-time provider/key probe returns null on a clear miss (cheap
// pre-flight), and the verdict loop wraps the actual chat call in try/catch
// for AIConfigError surfacing mid-run.

export interface JudgeClient {
  create: (params: Anthropic.MessageCreateParamsNonStreaming) => Promise<Anthropic.Message>;
}

/**
 * Build a gateway-routed JudgeClient for the resolved verdict model.
 * Returns null when no chat provider is reachable for `verdictModel`:
 *   - Unknown provider id (resolveRecipe throws AIConfigError).
 *   - Anthropic provider with no key (env or config) — preserves the legacy
 *     "no ANTHROPIC_API_KEY" cheap-skip semantics.
 * On null, the verdict loop short-circuits each transcript with an explicit
 * "no configured provider" reason and continues the phase.
 *
 * For non-Anthropic providers (deepseek, openrouter, voyage, ollama,
 * llama-server, ...), we delegate auth probing to the gateway's own
 * recipe `auth_env.required` machinery — AIConfigError at gateway.chat()
 * time is caught by the verdict loop and surfaced per-transcript.
 */
export function makeJudgeClient(verdictModel: string, signal?: AbortSignal,options?:{timeoutMs?:number}): JudgeClient | null {
  // Normalize: ensure provider:model shape. resolveModel returns bare
  // anthropic ids (e.g. `claude-haiku-4-5-20251001`); gateway.chat needs
  // `anthropic:...`.
  const modelStr = verdictModel.includes(':') ? verdictModel : `anthropic:${verdictModel}`;

  // Availability probe: resolveRecipe throws AIConfigError on unknown provider.
  let providerId: string;
  try {
    const { parsed } = resolveRecipe(modelStr);
    providerId = parsed.providerId;
  } catch (e) {
    if (e instanceof AIConfigError) return null;
    throw e;
  }

  // Anthropic key probe (legacy behavior preserved). Other providers'
  // key checks happen lazily at chat call time and surface as
  // AIConfigError, which the verdict loop catches per-transcript.
  if (providerId === 'anthropic' && !hasAnthropicKey()) return null;

  return {
    create: async (params): Promise<Anthropic.Message> => {
      // Map Anthropic.MessageCreateParamsNonStreaming → gateway.ChatOpts.
      // `judgeSignificance` always sends string content + string system,
      // and the adapter only TEXT-flattens the array-of-blocks shape —
      // `tool_use`, `tool_result`, image, and other non-text blocks become
      // empty strings. If a future caller wires tool-use or image content
      // through this client, extend the mapping instead of relying on the
      // current silent drop. Same pattern as think/index.ts:607-615.
      const messages = params.messages.map(m => ({
        role: m.role,
        content: typeof m.content === 'string'
          ? m.content
          : (Array.isArray(m.content)
              ? m.content.map(b => ('text' in b ? b.text : '')).join('')
              : ''),
      }));
      const system = typeof params.system === 'string'
        ? params.system
        : (Array.isArray(params.system)
            ? params.system.map(b => ('text' in b ? b.text : '')).join('')
            : undefined);

      const controller = new AbortController();
      const timeoutMs=options?.timeoutMs??VERDICT_TIMEOUT_MS;
      const timeout = setTimeout(() => controller.abort(new Error('verdict timed out')), timeoutMs);
      let result: ChatResult;
      try {
        result = await gatewayChat({
          model: modelStr,
          system,
          messages,
          maxTokens: isThinkingModel(modelStr)?defaultMaxOutputTokens(modelStr):params.max_tokens,
          disableReasoning:true,
          retryLength:true,
          abortSignal: combineAbortSignals(controller.signal, signal),
        });
      }catch(error){
        if(controller.signal.aborted&&!signal?.aborted)throw new VerdictTimeoutError(`verdict_timeout: conversation triage exceeded ${timeoutMs}ms`,{cause:error});
        throw error;
      } finally {
        clearTimeout(timeout);
      }

      // Map gateway.ChatResult → Anthropic.Message shape. judgeSignificance
      // reads `.content[0].type === 'text'` and `.content[0].text`; other
      // fields are best-effort for downstream telemetry parity.
      const stopReason = result.stopReason === 'length'
        ? 'max_tokens'
        : (result.stopReason === 'refusal' || result.stopReason === 'content_filter')
          ? 'refusal'
          : result.stopReason === 'tool_calls'
            ? 'tool_use'
            : 'end_turn';
      return {
        id: '',
        type: 'message',
        role: 'assistant',
        model: modelStr,
        content: [{ type: 'text', text: result.text }],
        stop_reason: stopReason as Anthropic.Message['stop_reason'],
        stop_sequence: null,
        usage: {
          input_tokens: result.usage.input_tokens,
          output_tokens: result.usage.output_tokens,
        },
      } as unknown as Anthropic.Message;
    },
  };
}

/**
 * Anthropic key availability probe. Reads BOTH env (`ANTHROPIC_API_KEY`)
 * AND the gbrain config file (`anthropic_api_key` set via
 * `gbrain config set`) so stdio MCP launches that don't inherit shell env
 * keep working (mirrors `hasAnthropicKey()` in src/core/think/index.ts).
 */
function hasAnthropicKey(): boolean {
  if (process.env.ANTHROPIC_API_KEY) return true;
  try {
    const cfg = loadConfig();
    if (cfg?.anthropic_api_key) return true;
  } catch {
    // loadConfig may throw on first-run installs; treat as no key.
  }
  return false;
}

// ── Subagent prompt ──────────────────────────────────────────────────

/**
 * Build the prompt for one subagent. When `chunkTotal > 1`, the slug seed
 * gains a `-c<idx>` suffix and the prompt names which chunk this is.
 *
 * D6 enforcement is orchestrator-side (rewriteChunkedSlug runs at slug-
 * collection time). Sonnet still gets the chunked seed via the prompt's
 * `USE THIS in slugs` rule for the happy path.
 */
/**
 * v0.32.6 M2 — Load prior probe findings into an informational block.
 * Returns '' if no probe runs exist or the engine doesn't know how (pre-v33
 * brain that hasn't applied migrations). Best-effort and silent on failure.
 */
async function loadPriorContradictionsBlock(engine: BrainEngine): Promise<string> {
  try {
    const rows = await engine.loadContradictionsTrend(30);
    if (!rows || rows.length === 0) return '';
    const latest = rows[0];
    const report = latest.report_json as Record<string, unknown> | null;
    const perQuery = (report?.per_query as Array<{
      contradictions: Array<{
        severity: 'low' | 'medium' | 'high';
        axis: string;
        a: { slug: string };
        b: { slug: string };
      }>;
    }> | undefined) ?? [];
    const findings: Array<{ severity: string; axis: string; a: string; b: string }> = [];
    for (const q of perQuery) {
      for (const c of q.contradictions) {
        findings.push({ severity: c.severity, axis: c.axis, a: c.a.slug, b: c.b.slug });
      }
    }
    if (findings.length === 0) return '';
    // Sort by severity DESC (high first); take top 5 to keep prompt bounded.
    const rank: Record<string, number> = { high: 3, medium: 2, low: 1 };
    findings.sort((x, y) => (rank[y.severity] ?? 0) - (rank[x.severity] ?? 0));
    const top = findings.slice(0, 5);
    const lines = top.map((f) => `  - [${f.severity}] ${f.a} vs ${f.b}${f.axis ? ' — ' + f.axis : ''}`);
    return [
      '',
      'PRIOR DETECTED CONTRADICTIONS (latest probe run, severity DESC, top 5):',
      ...lines,
      '',
      'If your synthesis writes to any of these slugs, reconcile the contradiction',
      'in the compiled_truth instead of recreating it. Either update to the newer/',
      'correct value, mark the older claim as historical, or note the conflict',
      'explicitly. Ignore findings irrelevant to what this transcript covers.',
    ].join('\n');
  } catch {
    return '';
  }
}

function buildSynthesisPrompt(
  t: DiscoveredTranscript,
  chunkText: string,
  chunkIdx: number,
  chunkTotal: number,
  priorContradictionsBlock = '',
  triageMapBlock = '',
  linkManifestBlock = '',
): string {
  const dateHint = t.inferredDate ?? today();
  const baseSlugSegment = sanitizeForSlug(t.basename) || `session-${dateHint}`;
  const isChunked = chunkTotal > 1;
  const hashSuffix = isChunked
    ? `${t.contentHash.slice(0, 6)}-c${chunkIdx}`
    : t.contentHash.slice(0, 6);
  const chunkBanner = isChunked
    ? `\n- This is CHUNK ${chunkIdx + 1} of ${chunkTotal} from the same transcript. Different chunks process different sections; do not assume continuity with other chunks.`
    : '';
  const transcriptHeader = isChunked
    ? `${t.filePath} (chunk ${chunkIdx + 1}/${chunkTotal})`
    : t.filePath;
  const crossRefRule = linkManifestBlock
    ? 'Cross-reference compulsively: every new page MUST contain at least one wikilink (e.g., `[ref](people/jane-doe)` or `[[people/jane-doe]]`) to existing brain content. Pick targets from LINK CANDIDATES first; use search only when no candidate fits.'
    : 'Cross-reference compulsively: every new page MUST contain at least one wikilink (e.g., `[ref](people/jane-doe)` or `[[people/jane-doe]]`) to existing brain content. Use the search tool to find existing pages first.';
  return `You are synthesizing a conversation transcript into the user's personal knowledge brain.

CONTEXT
- Today's date: ${dateHint}
- Transcript hash suffix (USE THIS in slugs): ${hashSuffix}
- Source file basename: ${baseSlugSegment}${chunkBanner}${priorContradictionsBlock}${triageMapBlock}${linkManifestBlock}

OUTPUT POLICY (ALL of these are required)
1. Quote the user verbatim. Do not paraphrase memorable phrasings.
2. ${crossRefRule}
3. Do NOT write to any path outside the allow-list shown in the put_page schema.
4. Slug discipline: lowercase alphanumeric and hyphens only, slash-separated segments. NO underscores, NO file extensions.

TASKS
A. Meeting records (meeting minutes, decisions, tasks, participants):
   If the transcript is a meeting record, write one meeting page first.
   slug: \`wiki/meetings/${dateHint}-<meeting-topic-slug>-${hashSuffix}\`
   Include concise sections for purpose, participants if known, decisions, action items, open questions, and follow-up risks.
   This meeting page is required for meeting transcripts even when you also write idea/reflection pages.

B. AI/session conversations (Codex, ChatGPT, Claude, agent logs, long assistant chats):
   If the transcript is an AI or assistant conversation/session, write one conversation page first.
   slug: \`wiki/conversations/${dateHint}-<conversation-topic-slug>-${hashSuffix}\`
   Include concise sections for context, user intent, decisions made, useful outputs, unresolved follow-ups, and reusable lessons.
   This conversation page is required for AI/session transcripts even when you also write idea/reflection pages.

C. Reflections (self-knowledge, pattern recognition, emotional processing):
   slug: \`wiki/personal/reflections/${dateHint}-<topic-slug>-${hashSuffix}\`

D. Originals (new ideas, frames, theses, mental models):
   slug: \`wiki/originals/ideas/${dateHint}-<idea-slug>-${hashSuffix}\`

E. People mentions: search first; if a page exists, do not put_page over it (the orchestrator handles people enrichment via timeline entries; your job is the meeting/conversation/reflection/original synthesis, NOT modifying existing person pages).

F. If this is not a meeting or AI/session transcript and nothing in it meets the bar (significance filter already passed but the content is still routine), return without writing anything.

TRANSCRIPT (${transcriptHeader})
---
${chunkText}
---

When done, briefly list the slugs you wrote in your final message so the orchestrator can audit.`;
}

function sanitizeForSlug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

// ── Slug collection from child put_page calls (codex #2 + D6) ────────

/**
 * D6 (orchestrator-side deterministic slug rewrite, zero Sonnet trust):
 * two-stage path — raw fetch (no DISTINCT, preserves duplicate evidence) →
 * in-memory chunk-suffix rewrite via `rewriteChunkedSlug` for chunked
 * children → return distinct rewritten set.
 *
 * Closes Codex finding #2 ("collision detection via SELECT DISTINCT was
 * fake"): we no longer need detection because the rewrite enforces
 * uniqueness at slug-write time.
 *
 * `chunkInfo` maps child job_id → { chunk_index, hash6 }. Single-chunk
 * children are absent from the map and pass through unchanged.
 */
async function collectChildPutPageSlugs(
  engine: BrainEngine,
  childIds: number[],
  chunkInfo: Map<number, { idx: number; hash6: string }>,
  sourceId = 'default',
): Promise<Array<{ slug: string; source_id: string }>> {
  if (childIds.length === 0) return [];
  // Raw fetch — NO SELECT DISTINCT. Preserves per-child slug duplicates so
  // the orchestrator sees what each child wrote. COALESCE handles both
  // properly-stored jsonb objects (input->>'slug') and double-encoded jsonb
  // strings from pre-fix data ((input #>> '{}')::jsonb->>'slug').
  //
  // v0.32.8: returns Array<{slug, source_id}> instead of string[]. Subagent
  // put_page tool schema doesn't expose source_id (subagents are scoped to
  // a single source); default to 'default' for the current dream-cycle
  // product behavior. Threading the source_id through reverseWriteRefs
  // guarantees getPage targets the correct (source, slug) row instead of
  // the first DB match.
  const rows = await engine.executeRaw<{ job_id: number | bigint; slug: string }>(
    `SELECT job_id,
            COALESCE(input->>'slug', (input #>> '{}')::jsonb->>'slug') AS slug
       FROM subagent_tool_executions
      WHERE job_id = ANY($1::int[])
        AND tool_name = 'brain_put_page'
        AND status = 'complete'`,
    [childIds],
  );
  const rewritten = new Set<string>();
  for (const r of rows) {
    if (typeof r.slug !== 'string' || r.slug.length === 0) continue;
    const ci = chunkInfo.get(Number(r.job_id));
    rewritten.add(ci ? rewriteChunkedSlug(r.slug, ci.hash6, ci.idx) : r.slug);
  }
  return Array.from(rewritten).sort().map(slug => ({ slug, source_id: sourceId }));
}

/**
 * D8: query for any `completed` legacy single-chunk job at the canonical
 * idempotency key shape `dream:synth:<filePath>:<hash16>`. Used at fan-out
 * time to detect transcripts that were synthesized under the pre-chunking
 * code path; those should NOT be re-submitted under chunked keys.
 *
 * Reuses the existing `minion_jobs.idempotency_key` index — no schema
 * additions. One indexed lookup per worth-processing transcript.
 */
async function loadSuccessfulLegacySynthesisKeys(
  engine: BrainEngine,
  sourceId: string,
): Promise<string[]> {
  const rows = await engine.executeRaw<{ idempotency_key: string }>(
    `SELECT idempotency_key
       FROM minion_jobs
      WHERE name = 'subagent'
        AND status = 'completed'
        AND COALESCE(NULLIF(data->>'source_id', ''), 'default') = $1
        AND idempotency_key LIKE 'dream:synth:%'`,
    [sourceId],
  );
  return rows.map(row => row.idempotency_key);
}

function findLegacyCompletion(
  successfulKeys: string[],
  filePath: string,
  hash16: string,
): 'single' | 'chunked' | null {
  // Legacy keys may contain paths written on a different OS. Normalize
  // separators before basename() so Windows paths still match on Linux/macOS.
  const filename = basename(filePath.replace(/\\/g, '/'));
  const hashSuffix = `:${hash16}`;
  const chunkSets = new Map<number, Set<number>>();
  for (const key of successfulKeys) {
    const chunk = /:c(\d+)of(\d+)$/.exec(key);
    const base = chunk ? key.slice(0, -chunk[0].length) : key;
    if (!base.endsWith(hashSuffix)) continue;
    const historicalPath = base.slice('dream:synth:'.length, -hashSuffix.length);
    if (basename(historicalPath.replace(/\\/g, '/')) !== filename) continue;
    if (!chunk) return 'single';
    const index = Number(chunk[1]);
    const count = Number(chunk[2]);
    if (count < 1 || index < 0 || index >= count) continue;
    let seen = chunkSets.get(count);
    if (!seen) chunkSets.set(count, seen = new Set());
    seen.add(index);
  }
  for (const [count, seen] of chunkSets) {
    if (seen.size === count) return 'chunked';
  }
  return null;
}

// ── Reverse-write DB rows → markdown files ───────────────────────────

async function stampDreamProvenance(
  engine: BrainEngine,
  refs: Array<{ slug: string; source_id: string }>,
  cycleDate: string,
): Promise<void> {
  if (refs.length === 0) return;
  const { executeRawJsonb } = await import('../sql-query.ts');
  for (const { slug, source_id } of refs) {
    try {
      await executeRawJsonb(
        engine,
        `UPDATE pages
            SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || $3::jsonb || jsonb_build_object(
              'dream_cycle_date', COALESCE(NULLIF(frontmatter->>'dream_created_cycle_date', ''), NULLIF(frontmatter->>'dream_cycle_date', ''), $3::jsonb->>'dream_cycle_date'),
              'dream_created_cycle_date', COALESCE(NULLIF(frontmatter->>'dream_created_cycle_date', ''), NULLIF(frontmatter->>'dream_cycle_date', ''), $3::jsonb->>'dream_cycle_date'))
          WHERE slug = $1 AND source_id = $2`,
        [slug, source_id],
        [{ dream_generated: true, dream_cycle_date: cycleDate }],
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[dream] provenance stamp ${slug}@${source_id} failed: ${message}\n`);
    }
  }
}

async function reverseWriteRefs(
  engine: BrainEngine,
  outputRoot: string,
  refs: Array<{ slug: string; source_id: string }>,
  nativeSourceId = 'default',
): Promise<number> {
  let count = 0;
  for (const { slug, source_id } of refs) {
    // v0.32.8 F6: validate source_id is filesystem-safe before any join().
    validateSourceId(source_id);
    const page = await engine.getPage(slug, { sourceId: source_id });
    if (!page) continue;
    const tags = await engine.getTags(slug, { sourceId: source_id });
    try {
      const md = renderPageToMarkdown(page, tags);
      // v0.32.8 F6: non-default sources land at outputRoot/.sources/<id>/<slug>.md
      // so same-slug-different-source pages don't collide. Default-source
      // pages stay at outputRoot/<slug>.md so each configured Dream output tree
      // keeps the same source-safe layout.
      const filePath = source_id === nativeSourceId
        ? join(outputRoot, `${slug}.md`)
        : join(outputRoot, '.sources', source_id, `${slug}.md`);
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, md, 'utf8');
      count++;
    } catch (e) {
      // Per-slug failures are non-fatal — phase continues.
      const msg = e instanceof Error ? e.message : String(e);
      process.stderr.write(`[dream] reverse-write ${slug}@${source_id} failed: ${msg}\n`);
    }
  }
  return count;
}

/**
 * Render a Page to markdown, stamping the dream-output identity marker into
 * frontmatter. This stamp is the explicit identity surface checked by
 * `isDreamOutput` in transcript-discovery.ts. Stamping at render time covers
 * every reverse-write path (subagent reflections + originals + summary) with
 * one funnel; the prior content-pattern guard could miss real output because
 * `serializeMarkdown` does not embed the page slug in the body.
 */
export function renderPageToMarkdown(page: Page, tags: string[]): string {
  // v0.38 DRY: the dream-output identity stamp (dream_generated +
  // dream_cycle_date) is the ONLY thing that differs from the v0.38
  // put_page write-through renderer. Both call the shared
  // serializePageToMarkdown helper in markdown.ts; this wrapper passes
  // the dream-specific overrides. Future markdown-shape changes happen
  // in one place.
  return serializePageToMarkdown(page, tags, {
    frontmatterOverrides: {
      dream_generated: true,
      dream_cycle_date: page.frontmatter?.dream_created_cycle_date || page.frontmatter?.dream_cycle_date || today(),
      dream_created_cycle_date: page.frontmatter?.dream_created_cycle_date || page.frontmatter?.dream_cycle_date || today(),
    },
  });
}

// ── Summary index page ───────────────────────────────────────────────

async function writeSummaryPage(
  engine: BrainEngine,
  outputRoot: string,
  summarySlug: string,
  summaryDate: string,
  writtenSlugs: string[],
  childOutcomes: Array<{ jobId: number; status: string }>,
  dualWrite: boolean,
  sourceId = 'default',
): Promise<void> {
  const completed = childOutcomes.filter(c => c.status === 'completed').length;
  const failed = childOutcomes.length - completed;

  const lines: string[] = [];
  lines.push(`# Dream cycle ${summaryDate}`);
  lines.push('');
  lines.push(`**Children:** ${completed} completed, ${failed} failed/timeout.`);
  lines.push(`**Pages written:** ${writtenSlugs.length}.`);
  lines.push('');
  if (writtenSlugs.length > 0) {
    lines.push('## Pages');
    lines.push('');
    for (const s of writtenSlugs) {
      lines.push(`- [[${s}]]`);
    }
    lines.push('');
  }

  const body = lines.join('\n');
  // Stamp the dream-output identity marker into the summary's frontmatter.
  // parseMarkdown below round-trips it into the DB-stored frontmatter, so the
  // marker survives any later reverse-render of the summary page.
  const fullMarkdown = serializeMarkdown(
    { dream_generated: true, dream_cycle_date: summaryDate } as Record<string, unknown>,
    body,
    '',
    { type: 'note' as string, title: `Dream cycle ${summaryDate}`, tags: ['dream-cycle'] },
  );

  // Direct engine.putPage — orchestrator write, no subagent context, no
  // allow-list check (server-side viaSubagent=false). The summary slug is
  // pre-validated against SUMMARY_SLUG_RE in the caller.
  // Importing put_page via operations.ts would re-run namespace logic
  // unnecessarily; we go straight to the engine.
  const { parseMarkdown } = await import('../markdown.ts');
  const parsed = parseMarkdown(fullMarkdown);
  await engine.putPage(summarySlug, {
    type: parsed.type,
    title: parsed.title,
    compiled_truth: parsed.compiled_truth,
    timeline: parsed.timeline,
    frontmatter: parsed.frontmatter,
  }, { sourceId });

  // Also write to disk when orchestrator dual-write is enabled.
  if (!dualWrite) return;
  try {
    const filePath = join(outputRoot, `${summarySlug}.md`);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, fullMarkdown, 'utf8');
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    process.stderr.write(`[dream] summary file-write failed: ${msg}\n`);
  }
}

// ── Helpers ──────────────────────────────────────────────────────────

function loadAdHocTranscript(
  filePath: string,
  minChars: number,
  excludePatterns: string[],
  bypassGuard?: boolean,
  syncCutoffAt?: number,
): DiscoveredTranscript[] {
  const info = statSync(filePath, { throwIfNoEntry: syncCutoffAt === undefined });
  if (!info) return [];
  if (info.isDirectory()) {
    const { discoverTranscripts } = require('./transcript-discovery.ts') as typeof import('./transcript-discovery.ts');
    return discoverTranscripts({
      corpusDir: filePath,
      minChars,
      excludePatterns,
      bypassGuard,
      syncCutoffAt,
    });
  }
  const { readSingleTranscript } = require('./transcript-discovery.ts') as typeof import('./transcript-discovery.ts');
  const t = readSingleTranscript(filePath, { minChars, excludePatterns, bypassGuard, syncCutoffAt });
  return t ? [t] : [];
}

function dedupeExplicitInputTranscripts(transcripts: DiscoveredTranscript[]): {
  transcripts: DiscoveredTranscript[];
  duplicateInputSkips: Array<{ filePath: string; duplicateOf: string }>;
} {
  const seen = new Map<string, DiscoveredTranscript>();
  const unique: DiscoveredTranscript[] = [];
  const duplicateInputSkips: Array<{ filePath: string; duplicateOf: string }> = [];
  for (const t of transcripts) {
    const prior = seen.get(t.contentHash);
    if (prior) {
      duplicateInputSkips.push({ filePath: t.filePath, duplicateOf: prior.filePath });
      continue;
    }
    seen.set(t.contentHash, t);
    unique.push(t);
  }
  return { transcripts: unique, duplicateInputSkips };
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function ok(summary: string, details: Record<string, unknown> = {}): PhaseResult {
  return { phase: 'synthesize', status: 'ok', duration_ms: 0, summary, details };
}

function skipped(reason: string, summary: string, details: Record<string, unknown> = {}): PhaseResult {
  return {
    phase: 'synthesize',
    status: 'skipped',
    duration_ms: 0,
    summary,
    details: { ...details, reason },
  };
}

function failed(error: PhaseError): PhaseResult {
  return {
    phase: 'synthesize',
    status: 'fail',
    duration_ms: 0,
    summary: 'synthesize phase failed',
    details: {},
    error,
  };
}

function makeError(cls: string, code: string, message: string, hint?: string): PhaseError {
  return hint ? { class: cls, code, message, hint } : { class: cls, code, message };
}

// ── Test-only export ───────────────────────────────────────
// `__testing` re-exports otherwise-private helpers so unit tests can pin
// behavior at function granularity (e.g., #745 collectChildPutPageSlugs
// double-encoded jsonb regression). Not part of the runtime contract.
export const __testing = {
  buildSynthesisPrompt,
  collectChildPutPageSlugs,
  findLegacyCompletion,
  stampDreamProvenance,
  reverseWriteRefs,
};
