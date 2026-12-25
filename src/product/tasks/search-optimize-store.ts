import { createHash } from 'node:crypto';
import type { BrainEngine } from '../../core/engine.ts';
import { SEARCH_OPTIMIZE_CONFIG, readSearchOptimize, searchOptimizeKey, searchOptimizeRevisions, type SearchOptimizeItem } from './search-optimize.ts';

interface QueueMeta {
  version: 2;
  paused: boolean;
  done: number;
  pending: number;
  sequence: number;
  skippedMissingPages?: number;
  migration?: number;
}

interface QueuePage {
  sourceId: string;
  slug: string;
  authorized: boolean;
  pendingKey?: string;
}

export interface SearchOptimizeView {
  paused: boolean;
  done: number;
  pending: number;
  items: SearchOptimizeItem[];
  skippedMissingPages?: number;
}

const pendingPrefix = `${SEARCH_OPTIMIZE_CONFIG}.pending.`;
const legacyKey = `${SEARCH_OPTIMIZE_CONFIG}.legacy`;
const migrations = new WeakMap<BrainEngine, Promise<void>>();
const cleanSlugs = (slugs: string[]) => [...new Set(slugs.filter(slug => slug.length > 0 && !slug.includes(':')))];
const pageDigest = (sourceId: string, slug: string) => createHash('sha256').update(searchOptimizeKey(sourceId, slug)).digest('hex');
const pageKey = (sourceId: string, slug: string) => `${SEARCH_OPTIMIZE_CONFIG}.page.${pageDigest(sourceId, slug)}`;
const decode = <T>(raw: string | null): T | null => { try { return JSON.parse(raw ?? 'null') as T | null; } catch { return null; } };

async function locked<T>(engine: BrainEngine, run: (tx: BrainEngine) => Promise<T>): Promise<T> {
  return engine.transaction(async tx => {
    await tx.executeRaw('SELECT pg_advisory_xact_lock(hashtext($1))', [SEARCH_OPTIMIZE_CONFIG]);
    return run(tx);
  });
}

function assignPendingKey(meta: QueueMeta, page: QueuePage, authorize: boolean): string {
  page.authorized ||= authorize;
  if (!page.pendingKey) {
    page.pendingKey = `${pendingPrefix}${String(++meta.sequence).padStart(16, '0')}`;
    meta.pending++;
  }
  return page.pendingKey;
}

async function putPending(tx: BrainEngine, meta: QueueMeta, item: SearchOptimizeItem, authorize: boolean) {
  const key = pageKey(item.sourceId, item.slug);
  const page = decode<QueuePage>(await tx.getConfig(key)) ?? { sourceId: item.sourceId, slug: item.slug, authorized: false };
  if (page.pendingKey && !item.revision) {
    const previous = decode<SearchOptimizeItem>(await tx.getConfig(page.pendingKey));
    if (previous?.revision) item = { ...item, revision: previous.revision };
  }
  await tx.setConfig(assignPendingKey(meta, page, authorize), JSON.stringify(item));
  await tx.setConfig(key, JSON.stringify(page));
}

async function migrate(engine: BrainEngine): Promise<void> {
  let meta = decode<QueueMeta>(await engine.getConfig(SEARCH_OPTIMIZE_CONFIG));
  if (meta?.version === 2 && meta.migration === undefined) return;
  if (meta?.version !== 2) {
    await locked(engine, async tx => {
      const raw = await tx.getConfig(SEARCH_OPTIMIZE_CONFIG);
      if (decode<QueueMeta>(raw)?.version === 2) return;
      const legacy = readSearchOptimize(raw);
      await tx.setConfig(legacyKey, JSON.stringify(legacy));
      await tx.setConfig(SEARCH_OPTIMIZE_CONFIG, JSON.stringify({ version: 2, paused: legacy.paused, done: legacy.done, pending: 0, sequence: 0, migration: 0 } satisfies QueueMeta));
    });
  }
  const legacy = readSearchOptimize(await engine.getConfig(legacyKey));
  const total = legacy.authorized.length + legacy.items.length;
  for (;;) {
    const finished = await locked(engine, async tx => {
      meta = decode<QueueMeta>(await tx.getConfig(SEARCH_OPTIMIZE_CONFIG))!;
      if (meta.migration === undefined) return true;
      const end = Math.min(total, meta.migration + 16);
      for (let index = meta.migration; index < end; index++) {
        if (index < legacy.authorized.length) {
          const key = legacy.authorized[index];
          const split = key.indexOf('\n');
          const sourceId = key.slice(0, split), slug = key.slice(split + 1);
          if (!sourceId || !cleanSlugs([slug]).length) continue;
          const storedKey = pageKey(sourceId, slug);
          const page = decode<QueuePage>(await tx.getConfig(storedKey)) ?? { sourceId, slug, authorized: true };
          await tx.setConfig(storedKey, JSON.stringify({ ...page, authorized: true }));
        } else {
          await putPending(tx, meta, legacy.items[index - legacy.authorized.length], false);
        }
      }
      if (end === total) {
        delete meta.migration;
        await tx.executeRaw('DELETE FROM config WHERE key=$1', [legacyKey]);
      } else meta.migration = end;
      await tx.setConfig(SEARCH_OPTIMIZE_CONFIG, JSON.stringify(meta));
      return end === total;
    });
    if (finished) return;
  }
}

async function ready(engine: BrainEngine): Promise<void> {
  let migration = migrations.get(engine);
  if (!migration) {
    migration = migrate(engine).finally(() => { migrations.delete(engine); });
    migrations.set(engine, migration);
  }
  await migration;
}

async function readQueueHead(engine: BrainEngine) {
  const [row] = await engine.executeRaw<{ meta: string; item: string | null }>(`SELECT value AS meta,
    (SELECT value FROM config WHERE key>=$2 AND key<=$3 AND left(key,length($4))=$4 ORDER BY key LIMIT 1) AS item FROM config WHERE key=$1`,
  [SEARCH_OPTIMIZE_CONFIG, `${pendingPrefix}0000000000000000`, `${pendingPrefix}9999999999999999`, pendingPrefix]);
  return row;
}

export async function loadSearchOptimize(engine: BrainEngine): Promise<SearchOptimizeView> {
  let row = await readQueueHead(engine);
  let meta = decode<QueueMeta>(row?.meta);
  if (meta?.version !== 2 || meta.migration !== undefined) {
    await ready(engine);
    row = await readQueueHead(engine);
    meta = decode<QueueMeta>(row.meta)!;
  }
  const item = decode<SearchOptimizeItem>(row.item);
  return { paused: meta.paused, done: meta.done, pending: meta.pending, items: item ? [item] : [], skippedMissingPages: meta.skippedMissingPages };
}

async function putPendingSlugs(tx: BrainEngine, sourceId: string, slugs: string[]): Promise<void> {
  const keys = slugs.map(slug => pageKey(sourceId, slug));
  const stored = await tx.executeRaw<{ key: string; value: string }>(
    'SELECT key,value FROM config WHERE key=ANY($1::text[])', [[SEARCH_OPTIMIZE_CONFIG, ...keys]]);
  const values = new Map(stored.map(row => [row.key, row.value]));
  const meta = decode<QueueMeta>(values.get(SEARCH_OPTIMIZE_CONFIG) ?? null)!;
  if (!meta.pending) {
    meta.done = 0;
    delete meta.skippedMissingPages;
  }
  const revisions = await searchOptimizeRevisions(tx, sourceId, slugs);
  const pages = keys.map(key => decode<QueuePage>(values.get(key) ?? null));
  const missing = pages.flatMap((page, i) => page?.pendingKey && !revisions[slugs[i]] ? [page.pendingKey] : []);
  if (missing.length) {
    const pending = await tx.executeRaw<{ key: string; value: string }>(
      'SELECT key,value FROM config WHERE key=ANY($1::text[])', [missing]);
    for (const row of pending) values.set(row.key, row.value);
  }
  const updates: Array<{ key: string; value: string }> = [];
  for (const [i, slug] of slugs.entries()) {
    const page = pages[i] ?? { sourceId, slug, authorized: false };
    const previous = page.pendingKey ? decode<SearchOptimizeItem>(values.get(page.pendingKey) ?? null) : null;
    const revision = revisions[slug] ?? previous?.revision;
    const item = { sourceId, slug, ...(revision && { revision }) };
    const pendingKey = assignPendingKey(meta, page, true);
    updates.push({ key: pendingKey, value: JSON.stringify(item) }, { key: keys[i], value: JSON.stringify(page) });
  }
  updates.push({ key: SEARCH_OPTIMIZE_CONFIG, value: JSON.stringify(meta) });
  await tx.executeRaw(`INSERT INTO config(key,value)
    SELECT key,value FROM jsonb_to_recordset($1::jsonb) AS records(key text,value text)
    ON CONFLICT (key) DO UPDATE SET value=excluded.value WHERE config.value IS DISTINCT FROM excluded.value`, [updates]);
}

export async function enqueueSearchOptimize(engine: BrainEngine, sourceId: string, slugs: string[]): Promise<SearchOptimizeView> {
  await ready(engine);
  const clean = cleanSlugs(slugs);
  for (let start = 0; start < clean.length; start += 16) {
    const batch = clean.slice(start, start + 16);
    await locked(engine, tx => putPendingSlugs(tx, sourceId, batch));
  }
  return loadSearchOptimize(engine);
}

export async function handoffImportVectorBatch(engine: BrainEngine, batch: {
  jobId: number; attempt: number; sourceId: string; offset: number; next: number; finished: boolean; slugs: string[];
  activeToken?: string | null;
}): Promise<boolean> {
  await ready(engine);
  return locked(engine, async tx => {
    const [job] = await tx.executeRaw<{ id: number }>(`SELECT id FROM minion_jobs WHERE id=$1
      AND (($4::text IS NULL AND status IN ('completed','failed','dead','cancelled','paused'))
        OR (status='active' AND lock_token=$4 AND lock_until>now()))
      AND data->>'importVectorsPending'='true'
      AND COALESCE((data->>'importVectorOffset')::int,0)=$2 AND attempts_started=$3 FOR UPDATE`,
    [batch.jobId, batch.offset, batch.attempt, batch.activeToken ?? null]);
    if (!job) return false;
    const slugs = cleanSlugs(batch.slugs);
    if (slugs.length) await putPendingSlugs(tx, batch.sourceId, slugs);
    await tx.executeRaw(`UPDATE minion_jobs SET data=data || $2::jsonb WHERE id=$1`,
      [batch.jobId, { importVectorOffset: batch.next, importVectorsPending: !batch.finished }]);
    return true;
  });
}

const deepVectorPrefix = 'pmbrain.deep.vector-handoff.';
const deepVectorPattern = `${deepVectorPrefix}%`;

export async function recordDeepVectorPages(tx: Pick<BrainEngine, 'executeRaw'>, ownerId: number, pages: { sourceId: string; slug: string }[]): Promise<void> {
  const records = pages.filter(({ slug }) => slug && !slug.includes(':')).map(({ sourceId, slug }) => ({
    key: `${deepVectorPrefix}${ownerId}.${pageDigest(sourceId, slug)}`,
    value: JSON.stringify({ ownerId, sourceId, slug }),
  }));
  if (!records.length) return;
  await tx.executeRaw(`INSERT INTO config(key, value)
    SELECT DISTINCT key, value FROM jsonb_to_recordset($1::jsonb) AS records(key text, value text)
    ON CONFLICT (key) DO UPDATE SET value=excluded.value WHERE config.value IS DISTINCT FROM excluded.value`, [records]);
}

export async function handoffDeepVectorBatch(engine: BrainEngine): Promise<number> {
  const pending = await engine.executeRaw(`SELECT 1 FROM config WHERE key LIKE $1 LIMIT 1`, [deepVectorPattern]);
  if (!pending.length) return 0;
  await ready(engine);
  return locked(engine, async tx => {
    const rows = await tx.executeRaw<{ key: string; sourceId: string; slug: string; stale: boolean }>(`
      SELECT c.key, v."sourceId", v.slug, EXISTS (
        SELECT 1 FROM pages p JOIN sources s ON s.id=p.source_id JOIN content_chunks cc ON cc.page_id=p.id
        WHERE p.source_id=v."sourceId" AND p.slug=v.slug AND p.deleted_at IS NULL AND NOT s.archived
          AND COALESCE(p.chunker_version, 0) >= 0
          AND (cc.embedding IS NULL OR cc.embedded_at IS NULL)
      ) AS stale
      FROM config c
      CROSS JOIN LATERAL jsonb_to_record(CASE WHEN c.key LIKE $1 THEN c.value::jsonb END) v("ownerId" bigint, "sourceId" text, slug text)
      LEFT JOIN minion_jobs j ON j.id=v."ownerId"
      WHERE c.key LIKE $1 AND (j.id IS NULL OR j.status IN ('completed','failed','dead','cancelled','paused'))
      ORDER BY c.key LIMIT 16 FOR UPDATE OF c SKIP LOCKED`, [deepVectorPattern]);
    if (!rows.length) return 0;
    for (const sourceId of new Set(rows.map(row => row.sourceId))) {
      const slugs = rows.filter(row => row.sourceId === sourceId && row.stale).map(row => row.slug);
      if (slugs.length) await putPendingSlugs(tx, sourceId, [...new Set(slugs)]);
    }
    await tx.executeRaw('DELETE FROM config WHERE key=ANY($1::text[])', [rows.map(row => row.key)]);
    return rows.length;
  });
}

async function settleSearchOptimizeItem(engine: BrainEngine, sourceId: string, slug: string, revision: string | undefined, missing: boolean): Promise<boolean> {
  await ready(engine);
  return locked(engine, async tx => {
    const key = pageKey(sourceId, slug);
    const page = decode<QueuePage>(await tx.getConfig(key));
    if (!page?.pendingKey) return false;
    const item = decode<SearchOptimizeItem>(await tx.getConfig(page.pendingKey));
    if (!item || (revision && item.revision && revision !== item.revision)) return false;
    if (missing && (revision !== item.revision || await tx.getPageIdentity(slug, { sourceId }))) return false;
    const meta = decode<QueueMeta>(await tx.getConfig(SEARCH_OPTIMIZE_CONFIG))!;
    await tx.executeRaw('DELETE FROM config WHERE key=$1', [page.pendingKey]);
    delete page.pendingKey;
    meta.pending--;
    meta.done++;
    if (missing) meta.skippedMissingPages = (meta.skippedMissingPages ?? 0) + 1;
    await tx.setConfig(key, JSON.stringify(page));
    await tx.setConfig(SEARCH_OPTIMIZE_CONFIG, JSON.stringify(meta));
    return true;
  });
}

export async function completeSearchOptimize(engine: BrainEngine, sourceId: string, slug: string, revision?: string): Promise<SearchOptimizeView> {
  await settleSearchOptimizeItem(engine, sourceId, slug, revision, false);
  return loadSearchOptimize(engine);
}

export function skipMissingSearchOptimize(engine: BrainEngine, sourceId: string, slug: string, revision?: string): Promise<boolean> {
  return settleSearchOptimizeItem(engine, sourceId, slug, revision, true);
}

export async function pauseSearchOptimize(engine: BrainEngine, paused: boolean): Promise<void> {
  await ready(engine);
  await locked(engine, async tx => {
    const meta = decode<QueueMeta>(await tx.getConfig(SEARCH_OPTIMIZE_CONFIG))!;
    await tx.setConfig(SEARCH_OPTIMIZE_CONFIG, JSON.stringify({ ...meta, paused }));
  });
}

export async function enqueueCapturedSearchOptimize(engine: BrainEngine, sourceId: string, writtenSlugs: string[], sourceSlugs: string[]): Promise<SearchOptimizeView> {
  await ready(engine);
  const sources = cleanSlugs(sourceSlugs);
  if (!sources.length) return loadSearchOptimize(engine);
  for (let start = 0; start < sources.length; start += 256) {
    const keys = sources.slice(start, start + 256).map(slug => pageKey(sourceId, slug));
    const rows = await engine.executeRaw<{ key: string; value: string }>(
      'SELECT key,value FROM config WHERE key=ANY($1::text[])', [keys]);
    const authorized = new Set(rows.filter(row => decode<QueuePage>(row.value)?.authorized).map(row => row.key));
    if (!keys.every(key => authorized.has(key))) return loadSearchOptimize(engine);
  }
  return enqueueSearchOptimize(engine, sourceId, writtenSlugs);
}
