import { lstat } from 'node:fs/promises';
import type { ImportOptions, RunImportResult } from '../../commands/import.ts';
import { importOutcome } from '../../../shared/import-outcome.ts';
import { readTaskCheckpoint, taskModelFingerprint } from './checkpoint.ts';
import { isOversizedImportError } from './resource-guard.ts';
import type { ImportTaskInput } from './types.ts';
import type { TaskWorkerSession } from './worker-channel.ts';

type FileReceipt = {
  absolutePath: string;
  size?: number;
  mtimeMs?: number;
  hash?: string;
  modelFingerprint?: string;
};

export async function createImportSession(input: ImportTaskInput, session: Pick<TaskWorkerSession, 'signal' | 'send' | 'rpc' | 'importFile'>) {
  const { signal, send, rpc } = session;
  const previous = new Map<string, Record<string, unknown>>();
  if (input.resumeCheckpointId) {
    for (const row of await readTaskCheckpoint(input.resumeCheckpointId, true)) {
      if (typeof row.absolutePath === 'string') previous.set(row.absolutePath, row);
    }
  }
  let snapshot: FileReceipt;
  let resumedFiles = 0;
  let vectorsPending = false;

  const runtime: NonNullable<ImportOptions['runtime']> = {
    signal,
    async beforeFile(path) {
      signal.throwIfAborted();
      session.importFile = path;
      send({ type: 'progress', event: { phase: 'import.process', file: path } });
      const file: FileReceipt = { absolutePath: path };
      snapshot = file;
      const info = await lstat(path).catch(error => {
        if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return String(error.message);
        throw error;
      });
      if (typeof info === 'string') return info;
      if (info.isSymbolicLink()) return 'Skipping symlink: ' + path;
      if (!info.isFile()) return '只支持导入普通文件：' + path;
      file.size = info.size;
      file.mtimeMs = info.mtimeMs;
      try {
        await rpc('task.inputFile', [{ path, size: info.size, mtimeMs: info.mtimeMs }]);
      } catch (error) {
        if (!isOversizedImportError(error)) throw error;
        return error instanceof Error ? error.message : String(error);
      }
      file.modelFingerprint = taskModelFingerprint();
      return { onRawFileHash(hash) { file.hash = hash; } };
    },
    async onFile(progress, unchanged) {
      const old = previous.get(snapshot.absolutePath);
      if (unchanged && progress.completed === true && old?.completed === true && old.path === progress.path
        && snapshot.hash && old.hash === snapshot.hash && old.size === snapshot.size
        && old.modelFingerprint === snapshot.modelFingerprint) resumedFiles++;
      previous.delete(snapshot.absolutePath);
      const outcome = importOutcome(progress);
      if (outcome) send({ type: 'import-counts', value: {
        processed: outcome.processed,
        imported: Math.max(0, outcome.processed - outcome.failed - outcome.partial - outcome.unchanged),
        unchanged: outcome.unchanged, failed: outcome.failed, partial: outcome.partial,
      } });
      send({ type: 'progress', event: { phase: 'import.files', done: Number(progress.processed) } });
      session.importFile = undefined;
      const slug = progress.slug;
      if (input.noEmbed !== true && progress.vectorize === true && typeof slug === 'string' && slug && !slug.includes(':')) vectorsPending = true;
      await rpc('task.checkpoint', [{ ...progress, ...snapshot }]);
    },
  };

  return {
    runtime,
    finish(imported: RunImportResult) {
      return { ...imported, resumedFiles, ...(vectorsPending ? { vectorsPending: true } : {}) };
    },
  };
}
