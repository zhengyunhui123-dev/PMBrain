import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveAuditDir } from './audit-writer.ts';
import { redactConnectionInfo } from './redact-connection-info.ts';

export function pruneRetryFiles(featureName: 'batch-retry' | 'lock-renewal', daysToKeep: number, now: Date) {
  const dir = resolveAuditDir();
  const cutoff = now.getTime() - daysToKeep * 86400_000;
  let removed = 0;
  let kept = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      process.stderr.write(`[${featureName}-audit] prune scan failed (${(err as Error).message}); continuing\n`);
    }
    return { removed: 0, kept: 0 };
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.startsWith(`${featureName}-`) || !entry.name.endsWith('.jsonl')) continue;
    const file = path.join(dir, entry.name);
    try {
      const st = fs.statSync(file);
      if (st.mtimeMs < cutoff) {
        fs.unlinkSync(file);
        removed++;
      } else {
        kept++;
      }
    } catch (err) {
      // File raced away between readdir + stat / unlink — skip silently.
      process.stderr.write(`[${featureName}-audit] prune ${entry.name} failed (${(err as Error).message}); continuing\n`);
    }
  }
  return { removed, kept };
}

export function summarizeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const redacted = redactConnectionInfo(raw);
  return redacted.replace(/\s+/g, ' ').slice(0, 200);
}

export function extractErrorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}
