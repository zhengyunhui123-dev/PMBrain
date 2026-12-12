import type { BrainEngine } from '../../core/engine.ts';
import type { MinionJob } from '../../core/minions/types.ts';
import { readTaskCheckpoint } from './checkpoint.ts';
import { handoffImportVectorBatch } from './search-optimize-store.ts';

export function selectImportVectorBatch(records: Record<string, unknown>[], offset: number) {
  const slugs = new Set<string>();
  let next = offset;
  while (next < records.length) {
    const { vectorize, slug } = records[next];
    if (vectorize === true && typeof slug === 'string' && slug && !slug.includes(':')) {
      if (slugs.size === 16 && !slugs.has(slug)) break;
      slugs.add(slug);
    }
    next++;
  }
  return { offset, next, finished: next >= records.length, slugs: [...slugs] };
}

export async function handoffImportVectors(
  engine: BrainEngine,
  job: MinionJob,
  sourceId: string,
  interrupted: () => boolean,
  importedSlugs?: unknown,
) {
  const activeToken = job.status === 'active' ? job.lock_token : null;
  if (job.status === 'active' && !activeToken) return { finished: false, queued: false };
  const records = await readTaskCheckpoint(job.id);
  if (!records.length && Array.isArray(importedSlugs)) {
    for (const slug of importedSlugs) records.push({ slug, vectorize: true });
  }
  let offset = Number(job.data.importVectorOffset ?? 0);
  let queued = false;
  do {
    if (interrupted()) return { finished: false, queued };
    const batch = selectImportVectorBatch(records, offset);
    const accepted = await handoffImportVectorBatch(engine, {
      ...batch, jobId: job.id, attempt: job.attempts_started, sourceId, activeToken,
    });
    if (!accepted) return { finished: false, queued };
    queued ||= batch.slugs.length > 0;
    offset = batch.next;
  } while (offset < records.length);
  return { finished: true, queued };
}
