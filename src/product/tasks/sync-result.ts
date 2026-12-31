import type { SyncResult } from '../../commands/sync.ts';

export function summarizeSyncResults(results: Pick<SyncResult,'status'|'failedFiles'|'skippedFiles'>[]) {
  const blocked = results.filter(row => row.status === 'blocked_by_failures' || row.status === 'partial');
  const errors = blocked.reduce((total,row) => total + (row.failedFiles ?? 0),0);
  const skipped = results.reduce((total,row) => total + (row.skippedFiles ?? 0),0);
  const status = blocked.length ? 'failed' : skipped ? 'partial' : 'completed';
  const error = errors ? `同步资料未完成，${errors} 个文件处理失败` : `${blocked.length} 个资料源未完成同步`;
  return { results, status, errors, skipped, ...(blocked.length ? {failures:[{error}]} : {}) };
}
