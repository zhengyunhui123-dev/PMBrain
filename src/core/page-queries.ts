import type { BrainEngine } from './engine.ts';
import { PAGE_SORT_SQL, type PageFilters, type StalePageRow } from './types.ts';
import { memoryPageFilterForSchema } from './pmbrain-adapters/memory-projections.ts';
import { privatePagesFilterFragment } from './search/private-visibility.ts';
import { rowToStalePage, isUndefinedColumnError } from './utils.ts';

type QueryEngine = Pick<BrainEngine, 'executeRaw'>;

function buildStalePagesWhere(opts?: { sourceId?: string; versionTs?: string; excludePathPattern?: string; slugs?: string[] }): { where: string; params: unknown[] } {
  const conds: string[] = ['deleted_at IS NULL'];
  const params: unknown[] = [];
  if (opts?.versionTs) {
    params.push(opts.versionTs);
    conds.push(`(links_extracted_at IS NULL OR links_extracted_at < $${params.length}::timestamptz OR updated_at > links_extracted_at)`);
  } else {
    conds.push('(links_extracted_at IS NULL OR updated_at > links_extracted_at)');
  }
  const freshness=conds.pop()!;
  conds.push(`(${freshness} OR id IN (SELECT w.origin_page_id FROM wanted_links w JOIN pages t ON (t.source_id=w.target_source_id OR (t.source_id='default' AND w.target_source_id=w.source_id))
AND t.deleted_at IS NULL AND (t.slug=w.target_ref OR (w.ref_kind='name' AND (regexp_replace(t.slug,'^.*/','')=w.target_ref OR lower(t.title)=w.target_ref OR EXISTS(SELECT 1 FROM page_aliases a WHERE a.slug=t.slug AND a.source_id=t.source_id AND a.alias_norm=w.target_ref)))) WHERE t.updated_at>w.checked_at))`);
  if (opts?.sourceId) {
    params.push(opts.sourceId);
    conds.push(`source_id = $${params.length}`);
  }
  if (opts?.excludePathPattern) {
    params.push(opts.excludePathPattern);
    conds.push(`slug !~* $${params.length} AND replace(COALESCE(source_path, ''), chr(92), '/') !~* $${params.length}`);
  }
  if (opts?.slugs) {
    params.push(opts.slugs);
    conds.push(`slug = ANY($${params.length}::text[])`);
  }
  return { where: conds.join(' AND '), params };
}

export async function countStalePagesForExtraction(engine: QueryEngine, opts?: { sourceId?: string; versionTs?: string; excludePathPattern?: string; slugs?: string[] }): Promise<number> {
  try {
    const { where, params } = buildStalePagesWhere(opts);
    const rows = await engine.executeRaw<{ count: number }>(
      `SELECT count(*)::int AS count FROM pages WHERE ${where}`,
      params,
    );
    return rows[0]?.count ?? 0;
  } catch (error) {
    if (isUndefinedColumnError(error, 'links_extracted_at')) return 0;
    throw error;
  }
}

export async function listStalePagesForExtraction(engine: QueryEngine, opts: {
  batchSize: number;
  afterPageId?: number;
  sourceId?: string;
  versionTs?: string;
  excludePathPattern?: string;
  slugs?: string[];
}): Promise<StalePageRow[]> {
  const { where, params } = buildStalePagesWhere(opts);
  let afterClause = '';
  if (opts.afterPageId != null) {
    params.push(opts.afterPageId);
    afterClause = ` AND id > $${params.length}`;
  }
  params.push(opts.batchSize);
  const limitIdx = params.length;
  const rows = await engine.executeRaw(
    `SELECT id, slug, source_id, type, title, compiled_truth, timeline, frontmatter, updated_at,
            to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_iso
       FROM pages
       WHERE ${where}${afterClause}
       ORDER BY id
       LIMIT $${limitIdx}`,
    params,
  );
  return rows.map(rowToStalePage);
}

export async function markPagesExtractedBatch(engine: QueryEngine,
  refs: Array<{ slug: string; source_id: string; extractedAt?: string }>,
  defaultExtractedAt: string,
): Promise<void> {
  if (refs.length === 0) return;
  const slugs = refs.map(r => r.slug);
  const srcs = refs.map(r => r.source_id);
  const tss = refs.map(r => r.extractedAt ?? defaultExtractedAt);
  await engine.executeRaw(
    `UPDATE pages p SET links_extracted_at = v.ts::timestamptz
       FROM unnest($1::text[], $2::text[], $3::text[]) AS v(slug, source_id, ts)
       WHERE p.slug = v.slug AND p.source_id = v.source_id`,
    [slugs, srcs, tss],
  );
}

export async function readPageRows(engine: BrainEngine, filters?: PageFilters, idsOnly = false): Promise<Record<string, unknown>[]> {
  const limit = filters?.limit || 100;
  const offset = filters?.offset || 0;

  const where: string[] = [];
  const params: unknown[] = [];
  const tagJoin = filters?.tag ? 'JOIN tags t ON t.page_id = p.id' : '';
  if (filters?.pageIds) {
    params.push(filters.pageIds);
    where.push(`p.id = ANY($${params.length}::int[])`);
  }

  if (filters?.type) {
    params.push(filters.type);
    where.push(`p.type = $${params.length}`);
  }
  if (filters?.tag) {
    params.push(filters.tag);
    where.push(`t.tag = $${params.length}`);
  }
  if (filters?.updated_after) {
    params.push(filters.updated_after);
    where.push(`p.updated_at > $${params.length}::timestamptz`);
  }
  // slugPrefix uses the (source_id, slug) UNIQUE btree for index range scans.
  // Escape LIKE metacharacters so the user prefix is treated as a literal.
  if (filters?.slugPrefix) {
    const escaped = filters.slugPrefix.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
    params.push(escaped);
    where.push(`p.slug LIKE $${params.length} ESCAPE '\\'`);
  }
  // v0.31.12 + v0.34.1 (#876, D9): scope to a single source OR an array
  // of sources. Array form wins (federated subsumes scalar).
  if (filters?.sourceIds && filters.sourceIds.length > 0) {
    params.push(filters.sourceIds);
    where.push(`p.source_id = ANY($${params.length}::text[])`);
  } else if (filters?.sourceId) {
    params.push(filters.sourceId);
    where.push(`p.source_id = $${params.length}`);
  }
  // v0.26.5: hide soft-deleted by default; opt in via filters.includeDeleted.
  if (filters?.includeDeleted !== true) {
    where.push('p.deleted_at IS NULL');
    where.push(await memoryPageFilterForSchema(engine, 'p'));
  }
  if (filters?.excludePrivate === true) {
    where.push(privatePagesFilterFragment('p'));
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  params.push(limit, offset);
  const limitSql = `LIMIT $${params.length - 1} OFFSET $${params.length}`;

  // v0.29: ORDER BY threading via PAGE_SORT_SQL whitelist (no SQL injection).
  const sortKey = filters?.sort && PAGE_SORT_SQL[filters.sort] ? filters.sort : 'updated_desc';
  const orderBy = PAGE_SORT_SQL[sortKey];

  return engine.executeRaw(
    `SELECT ${idsOnly ? 'p.id' : 'p.*'} FROM pages p ${tagJoin} ${whereSql}
     ORDER BY ${orderBy} ${limitSql}`,
    params
  );
}

export async function getAllSlugs(engine: QueryEngine, opts?: { sourceId?: string }) {
  const rows = await engine.executeRaw<{slug: string}>(
    opts?.sourceId ? 'SELECT slug FROM pages WHERE source_id = $1' : 'SELECT slug FROM pages',
    opts?.sourceId ? [opts.sourceId] : [],
  );
  return new Set(rows.map(row => row.slug));
}

export async function listAllPageRefs(engine: QueryEngine) {
  const rows = await engine.executeRaw<{slug: string; source_id: string}>(
    'SELECT slug, source_id FROM pages WHERE deleted_at IS NULL ORDER BY source_id, slug',
  );
  return rows.map(({ slug, source_id }) => ({ slug, source_id }));
}
