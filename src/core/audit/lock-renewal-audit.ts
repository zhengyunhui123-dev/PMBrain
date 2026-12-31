/**
 * Lock-renewal audit JSONL primitive (v0.41.22.2).
 *
 * Records every per-job lock-renewal fault from the worker's renewal
 * timer so silent PgBouncer outages, hung connections, and the
 * v0.41.22.1 unhandledRejection crash class become observable. The
 * audit channel is the canonical operator-facing trail for the
 * lock-renewal cathedral wave (see plan
 * `~/.claude/plans/system-instruction-you-are-working-humming-nygaard.md`).
 *
 * File: `~/.gbrain/audit/lock-renewal-YYYY-Www.jsonl` (ISO-week
 * rotation, honors `GBRAIN_AUDIT_DIR` via the shared `resolveAuditDir()`
 * helper). Built on the v0.40.4.0 `audit-writer.ts` primitive — same
 * dual-week read window, same best-effort write contract.
 *
 * Four outcomes:
 *   - `failure`              — a single renewLock attempt threw; counter incremented
 *   - `success_after_failure` — renewLock recovered after >=1 failure; emits the recovery count
 *   - `gave_up`               — time-based deadline exceeded; abort fired
 *   - `executeJob_rejected`   — the SECOND unhandledRejection vector from D7;
 *                               the stored executeJob(...).finally(...) promise
 *                               itself rejected (e.g., failJob threw during
 *                               the same DB outage)
 *
 * Privacy:
 *   - NEVER logs `lock_token` (write-side fence; secret).
 *   - NEVER logs `job.data` (could contain user-supplied payloads).
 *   - NEVER logs the successful-on-first-try path (would drown disk;
 *     ~5760 events/day per active job during healthy operation).
 *   - Error summaries route through `redactConnectionInfo` BEFORE
 *     truncation so DSNs / hostnames / credentials / IPs don't leak
 *     into a JSONL that operators routinely paste into GitHub issues.
 *
 * Defense-in-depth: every appendFileSync call inside the audit-writer
 * is best-effort (writes stderr-warn on failure, never throws). The
 * worker.ts catch blocks ADDITIONALLY wrap audit calls in their own
 * inner try/catch (codex C4) so a misbehaving audit primitive can't
 * propagate up to the IIFE's surrounding catch and re-introduce the
 * unhandledRejection bug class via a new path.
 *
 * Operator surfaces: `gbrain doctor` / remote doctor expose
 * `lock_renewal_health`, dream purge prunes old files, and raw tailing
 * remains available via `tail -F ~/.gbrain/audit/lock-renewal-*.jsonl`.
 */

import { createAuditWriter, readWeeklyEvents } from './audit-writer.ts';
import { pruneRetryFiles, summarizeError, extractErrorCode } from './retry-audit.ts';

export type LockRenewalOutcome =
  | 'failure'
  | 'success_after_failure'
  | 'gave_up'
  | 'executeJob_rejected';

export interface LockRenewalAuditEvent {
  ts: string;
  /** Minion queue job id. */
  job_id: number;
  /** Minion job name (e.g. 'sync', 'embed', 'subagent'). */
  job_name: string;
  /**
   * 1-based count of consecutive renewLock failures at the moment this
   * event was emitted. For `success_after_failure`, this is the
   * recovery count (how many failures preceded the recovery). For
   * `executeJob_rejected`, this field is omitted (the rejection comes
   * from a different surface than the renewal counter).
   */
  attempt?: number;
  outcome: LockRenewalOutcome;
  /**
   * First 200 chars of the error message, redacted via
   * `redactConnectionInfo` BEFORE truncation. Omitted for
   * `success_after_failure` (no error to summarize).
   */
  error_message_summary?: string;
  /** Postgres SQLSTATE if present (e.g. '08006' for connection failure). */
  error_code?: string;
}

const FEATURE_NAME = 'lock-renewal';

const writer = createAuditWriter<LockRenewalAuditEvent>({
  featureName: FEATURE_NAME,
  errorLabel: 'lock-renewal-audit',
  errorTrailer: '; continuing',
});

/**
 * Sink interface consumed by `runLockRenewalTick`. Real implementation
 * binds the four functions below; tests inject a fake to assert calls
 * without writing to disk.
 */
export interface LockRenewalAuditSink {
  logFailure(jobId: number, jobName: string, attempt: number, err: unknown): void;
  logSuccessAfterFailure(jobId: number, jobName: string, recoveredAfterAttempts: number): void;
  logGaveUp(jobId: number, jobName: string, totalFailures: number, err: unknown): void;
  logExecuteJobRejected(jobId: number, jobName: string, err: unknown): void;
}

export const lockRenewalAudit: LockRenewalAuditSink = {
  logFailure(jobId, jobName, attempt, err) {
    writer.log({
      job_id: jobId,
      job_name: jobName,
      attempt,
      outcome: 'failure',
      error_message_summary: summarizeError(err),
      error_code: extractErrorCode(err),
    });
  },
  logSuccessAfterFailure(jobId, jobName, recoveredAfterAttempts) {
    writer.log({
      job_id: jobId,
      job_name: jobName,
      attempt: recoveredAfterAttempts,
      outcome: 'success_after_failure',
      // No error_message_summary or error_code: recovery has no error.
    });
  },
  logGaveUp(jobId, jobName, totalFailures, err) {
    writer.log({
      job_id: jobId,
      job_name: jobName,
      attempt: totalFailures,
      outcome: 'gave_up',
      error_message_summary: summarizeError(err),
      error_code: extractErrorCode(err),
    });
  },
  logExecuteJobRejected(jobId, jobName, err) {
    writer.log({
      job_id: jobId,
      job_name: jobName,
      // No `attempt` — this surface is the stored executeJob promise
      // rejection, unrelated to the per-job renewal counter.
      outcome: 'executeJob_rejected',
      error_message_summary: summarizeError(err),
      error_code: extractErrorCode(err),
    });
  },
};

/**
 * Read recent lock-renewal events plus a corrupted-line count.
 * Default window is 24h (matches batch-retry-audit's "is the breaker
 * hot RIGHT NOW" semantics).
 */
export interface ReadLockRenewalResult {
  events: LockRenewalAuditEvent[];
  corrupted_lines: number;
  files_scanned: number;
  files_unreadable: number;
}

export function readRecentLockRenewalEvents(
  hours = 24,
  now: Date = new Date(),
): ReadLockRenewalResult {
  return readWeeklyEvents<LockRenewalAuditEvent>(FEATURE_NAME, now, now.getTime() - hours * 3_600_000);
}

/**
 * Delete lock-renewal audit files older than `daysToKeep`. Called from
 * the dream cycle's `purge` phase (filed as a v0.41.22+ follow-up TODO
 * — wiring is one line at the existing purge handler).
 */
export function pruneOldLockRenewalAuditFiles(
  daysToKeep = 30,
  now: Date = new Date(),
): { removed: number; kept: number } {
  return pruneRetryFiles(FEATURE_NAME, daysToKeep, now);
}

// Re-export for tests + future doctor wiring.
export { FEATURE_NAME as LOCK_RENEWAL_FEATURE_NAME };
