/**
 * Batch-retry audit JSONL primitive (v0.41.18.0).
 *
 * Records every batch-retry event from the engine-level retry wrap so silent
 * connection-blip recoveries (and the cases that lose rows when retries
 * exhaust) become observable. Doctor's `batch_retry_health` check reads
 * these to surface sustained breaker incidents.
 *
 * Schema is intentionally narrow: SITE label + ATTEMPT count + OUTCOME +
 * delay + error message summary. We NEVER log row contents, slugs, or page
 * IDs — the audit answers "is the retry path healthy?" not "what got
 * retried?". Mirrors `shell-audit.ts` privacy posture from v0.20+.
 *
 * File: `~/.gbrain/audit/batch-retry-YYYY-Www.jsonl` (ISO-week rotation,
 * honors `GBRAIN_AUDIT_DIR` via the shared `resolveAuditDir()` helper).
 *
 * Pruning (codex H-8): `pruneOldBatchRetryAuditFiles(30)` deletes files
 * older than 30 days. Called from `gbrain dream --phase purge` (the cycle's
 * 9th GC phase that already prunes op_checkpoints).
 */

import { createAuditWriter, readWeeklyEvents } from './audit-writer.ts';
import { pruneRetryFiles, summarizeError, extractErrorCode } from './retry-audit.ts';
import type { BatchAuditSite } from '../retry.ts';

export interface BatchRetryAuditEvent {
  ts: string;
  /** Where the retry fired (from the typed BATCH_AUDIT_SITES enum). */
  site: BatchAuditSite;
  /** Number of rows in the batch when the retry attempt fired. */
  batch_size: number;
  /** 1-based attempt count (1 = first retry, 2 = second, etc.). */
  attempt: number;
  /**
   * 'success' = a retry attempt succeeded and the batch completed.
   * 'exhausted' = all retries failed; batch rows were lost.
   */
  outcome: 'success' | 'exhausted';
  /** Computed delay in ms before this retry attempt. */
  delay_ms: number;
  /** First 200 chars of the error message (privacy posture). */
  error_message_summary: string;
  /** Optional Postgres SQLSTATE code if present. */
  error_code?: string;
}

const FEATURE_NAME = 'batch-retry';

const writer = createAuditWriter<BatchRetryAuditEvent>({
  featureName: FEATURE_NAME,
  errorLabel: 'batch-retry-audit',
  errorTrailer: '; continuing',
});

/**
 * Log a successful retry recovery (retries fired but the batch eventually
 * completed). Best-effort write; never throws.
 */
export function logBatchRetry(
  site: BatchAuditSite,
  batchSize: number,
  attempt: number,
  delayMs: number,
  err: unknown,
): void {
  writer.log({
    site,
    batch_size: batchSize,
    attempt,
    outcome: 'success',
    delay_ms: delayMs,
    error_message_summary: summarizeError(err),
    error_code: extractErrorCode(err),
  });
}

/**
 * Log an exhausted-retry event (all attempts failed; rows lost). This is
 * the high-signal case that drives doctor warnings.
 */
export function logBatchExhausted(
  site: BatchAuditSite,
  batchSize: number,
  totalAttempts: number,
  err: unknown,
): void {
  writer.log({
    site,
    batch_size: batchSize,
    attempt: totalAttempts,
    outcome: 'exhausted',
    delay_ms: 0,
    error_message_summary: summarizeError(err),
    error_code: extractErrorCode(err),
  });
}

/**
 * Read recent batch-retry events plus a corrupted-line count.
 *
 * `corrupted_lines` is the codex-H-9 finding: doctor needs to surface
 * truncated/malformed audit data instead of silently skipping it. Default
 * window is 24h (NOT 7d) because doctor uses these for "is the breaker
 * hot RIGHT NOW" detection — week-old blips are noise.
 */
export interface ReadBatchRetryResult {
  events: BatchRetryAuditEvent[];
  corrupted_lines: number;
  files_scanned: number;
  files_unreadable: number;
}

export function readRecentBatchRetryEvents(
  hours = 24,
  now: Date = new Date(),
): ReadBatchRetryResult {
  return readWeeklyEvents<BatchRetryAuditEvent>(FEATURE_NAME, now, now.getTime() - hours * 3_600_000);
}

/**
 * Delete batch-retry audit files older than `daysToKeep`. Called from the
 * dream cycle's `purge` phase (9th, runs after `orphans`). Returns the
 * number of files removed. Best-effort — never throws, logs to stderr on
 * unexpected failure.
 *
 * Codex H-8: the v0.41.17 plan said "30-day pruning is convention" without
 * actually implementing it. This is the real pruning.
 */
export function pruneOldBatchRetryAuditFiles(
  daysToKeep = 30,
  now: Date = new Date(),
): { removed: number; kept: number } {
  return pruneRetryFiles(FEATURE_NAME, daysToKeep, now);
}

// Re-export for test-side helpers and future doctor wiring.
export { FEATURE_NAME as BATCH_RETRY_FEATURE_NAME };
