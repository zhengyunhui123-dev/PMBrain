// admin-console.ts — Facade entry point for the admin dashboard backend.
//
// This file re-exports the natural-language task module and retains the
// Dashboard / knowledge-base browsing and configuration helpers.
//
// New feature modules should be placed under ./<module-name>/ and re-exported
// here so that serve-http.ts imports remain stable.

import type { BrainEngine } from '../core/engine.ts';
import type { GBrainConfig } from '../core/config.ts';
import { isSensitiveConfigKey, redactConfigValue } from './config.ts';
import { loadAllSources, isSourceFederated } from '../core/sources-load.ts';
import { resolveMainSourceId } from '../core/source-resolver.ts';
import { getSourceGitStatus, isSourceGitRepository } from '../core/source-git.ts';
import { SOFT_DELETE_TTL_HOURS } from '../core/destructive-guard.ts';
import { ALL_PHASES } from '../core/cycle.ts';
import { getProviderStatus, listRuns } from './natural-lang/index.ts';
import { inspectAdminSupervisorStatus } from './admin-supervisor.ts';
import { adminKnowledgeViewFilter } from './admin-knowledge-view.ts';
import { ACTIVE_FACT_SQL, USEFUL_FACT_SQL } from '../core/facts/ambient-recall.ts';

export async function getSupervisorStatus() {
  return inspectAdminSupervisorStatus();
}

// ---------------------------------------------------------------------------
// Facade: re-export natural-language task module
// ---------------------------------------------------------------------------

export * from './natural-lang/index.ts';
export * from './admin-knowledge-graph.ts';

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function asBool(value: unknown): boolean {
  return value === true || value === 't' || value === 'true' || value === 1 || value === '1';
}

export function coveragePercent(embedded: number, chunks: number): number {
  return chunks > 0 ? Math.round((embedded / chunks) * 1000) / 10 : 100;
}

export function coverageDeltaPoints(
  current: number,
  previousEmbedded: number,
  previousChunks: number,
): number | null {
  if (!Number.isFinite(previousChunks) || previousChunks <= 0) return null;
  const previous = coveragePercent(previousEmbedded, previousChunks);
  return Math.round((current - previous) * 10) / 10;
}

export function laterIso(...values: Array<string | null | undefined>): string | null {
  let best: string | null = null;
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (!value) continue;
    const ms = new Date(value).getTime();
    if (!Number.isFinite(ms) || ms < bestMs) continue;
    best = value;
    bestMs = ms;
  }
  return best;
}

export function startOfLocalDayIso(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  date.setHours(0, 0, 0, 0);
  return date.toISOString();
}

/** Postgres.js returns BIGSERIAL as string; PGLite may return t/f for booleans. */
export function normalizeAdminFactRow<T extends Record<string, unknown>>(row: T): T {
  const id = asFiniteNumber(row.id);
  const confidence = row.confidence == null ? undefined : asFiniteNumber(row.confidence);
  return {
    ...row,
    id: id == null ? row.id : Math.trunc(id),
    embedded: asBool(row.embedded),
    ...(confidence !== undefined ? { confidence } : {}),
  };
}

// ---------------------------------------------------------------------------
// Dashboard / knowledge-base browsing
// ---------------------------------------------------------------------------

function redactedConfig(config: GBrainConfig | null): Record<string, unknown> {
  if (!config) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    if (typeof value === 'string') {
      out[key] = redactConfigValue(key, value);
    } else if (isSensitiveConfigKey(key)) {
      out[key] = '***';
    } else {
      out[key] = value;
    }
  }
  return out;
}

export async function getAdminBrainOverview(
  engine: BrainEngine,
  config: GBrainConfig | null,
  version: string,
  options: { inspectSourceGit?: boolean } = {},
) {
  const [stats, sources, mainSourceId] = await Promise.all([
    engine.getStats(),
    loadAllSources(engine, { includeArchived: true }),
    resolveMainSourceId(engine),
  ]);

  const sourceRows = await Promise.all(sources.map(async (source) => {
    const [count] = await engine.executeRaw<{ page_count: number }>(
      `SELECT COUNT(*)::int AS page_count
         FROM pages
        WHERE source_id = $1
          AND deleted_at IS NULL`,
      [source.id],
    );
    const [archive] = await engine.executeRaw<{ archived_at: string | null; archive_expires_at: string | null }>(
      `SELECT archived_at::text, archive_expires_at::text FROM sources WHERE id = $1`,
      [source.id],
    );
    let gitRepo = false;
    let gitHasChanges: boolean | null = false;
    let lastGitCommitAt: string | null = null;
    if (source.local_path) {
      gitRepo = isSourceGitRepository(source.local_path);
      gitHasChanges = gitRepo ? null : false;
      if (gitRepo && options.inspectSourceGit) {
        try {
          const gitStatus = getSourceGitStatus(source.local_path);
          gitHasChanges = gitStatus.hasChanges;
          lastGitCommitAt = gitStatus.lastCommitAt;
        } catch {
          // Keep the action available when Git status cannot be inspected;
          // the existing commit path will return the actionable native error.
          gitHasChanges = null;
        }
      }
    }
    return {
      id: source.id,
      name: source.name,
      local_path: source.local_path,
      git_repo: gitRepo,
      git_has_changes: gitHasChanges,
      federated: isSourceFederated(source.config),
      page_count: count?.page_count ?? 0,
      last_sync_at: source.last_sync_at ? new Date(source.last_sync_at).toISOString() : null,
      last_git_commit_at: lastGitCommitAt,
      archived: source.archived === true,
      archived_at: archive?.archived_at ?? null,
      archive_expires_at: archive?.archive_expires_at ?? null,
    };
  }));

  const [recentWrite] = await engine.executeRaw<{ updated_at: string | null }>(
    `SELECT MAX(updated_at)::text AS updated_at
       FROM pages
      WHERE deleted_at IS NULL`,
  );
  const [pendingEmbed] = await engine.executeRaw<{ pending: number }>(
    `SELECT COUNT(*)::int AS pending
       FROM content_chunks c
       JOIN pages p ON p.id = c.page_id
      WHERE c.embedding IS NULL
        AND p.deleted_at IS NULL`,
  );
  const factCounts = await optionalOne<{ fact_count: number; active_fact_count: number }>(
    engine,
    `SELECT COUNT(*)::int AS fact_count,
            COUNT(*) FILTER (WHERE expired_at IS NULL)::int AS active_fact_count
       FROM facts`,
  );
  const changeBounds = await optionalOne<{ last_deleted_at: string | null; last_embedded_at: string | null }>(
    engine,
    `SELECT
        (SELECT MAX(deleted_at)::text FROM pages) AS last_deleted_at,
        (SELECT MAX(c.embedded_at)::text
           FROM content_chunks c
           JOIN pages p ON p.id = c.page_id) AS last_embedded_at`,
  );
  const pageDayStart = startOfLocalDayIso(laterIso(recentWrite?.updated_at, changeBounds?.last_deleted_at));
  const coverageDayStart = startOfLocalDayIso(laterIso(
    recentWrite?.updated_at,
    changeBounds?.last_deleted_at,
    changeBounds?.last_embedded_at,
  ));
  const change = pageDayStart && coverageDayStart
    ? await optionalOne<{
        pages_added: number;
        pages_removed: number;
        previous_chunks: number;
        previous_embedded: number;
      }>(
        engine,
        `SELECT
            (SELECT COUNT(*)::int FROM pages WHERE deleted_at IS NULL AND created_at >= $1::timestamptz) AS pages_added,
            (SELECT COUNT(*)::int FROM pages WHERE deleted_at IS NOT NULL AND deleted_at >= $1::timestamptz) AS pages_removed,
            (SELECT COUNT(*)::int
               FROM content_chunks c
               JOIN pages p ON p.id = c.page_id
              WHERE c.created_at < $2::timestamptz
                AND p.created_at < $2::timestamptz
                AND (p.deleted_at IS NULL OR p.deleted_at >= $2::timestamptz)) AS previous_chunks,
            (SELECT COUNT(*)::int
               FROM content_chunks c
               JOIN pages p ON p.id = c.page_id
              WHERE c.created_at < $2::timestamptz
                AND p.created_at < $2::timestamptz
                AND (p.deleted_at IS NULL OR p.deleted_at >= $2::timestamptz)
                AND c.embedding IS NOT NULL
                AND (c.embedded_at IS NULL OR c.embedded_at < $2::timestamptz)) AS previous_embedded`,
        [pageDayStart, coverageDayStart],
      )
    : null;

  const embedded = stats.embedded_count ?? 0;
  const chunks = stats.chunk_count ?? 0;
  const coverage = coveragePercent(embedded, chunks);
  const coverageDelta = coverageDeltaPoints(
    coverage,
    Number(change?.previous_embedded ?? 0),
    Number(change?.previous_chunks ?? 0),
  );
  const providerStatus = getProviderStatus(config);
  const { isGenerativeModelEnabled } = await import('../core/model-usage.ts');
  const generativeEnabled = isGenerativeModelEnabled(config);
  const chatConfigured = providerStatus.chat.enabled;

  return {
    version,
    engine: config?.engine ?? 'unknown',
    schema_pack: config?.schema_pack ?? 'gbrain-base',
    chat_model: config?.chat_model ?? null,
    embedding_model: config?.embedding_model ?? null,
    embedding_dimensions: config?.embedding_dimensions ?? null,
    expansion_model: config?.expansion_model ?? null,
    stats: {
      ...stats,
      fact_count: factCounts?.fact_count ?? 0,
      active_fact_count: factCounts?.active_fact_count ?? 0,
    },
    embedding_coverage: coverage,
    pending_embeddings: pendingEmbed?.pending ?? Math.max(0, chunks - embedded),
    pages_added_last_update: Number(change?.pages_added ?? 0),
    pages_removed_last_update: Number(change?.pages_removed ?? 0),
    embedding_coverage_delta: coverageDelta,
    recent_write_at: recentWrite?.updated_at ?? null,
    sources: sourceRows,
    main_source_id: mainSourceId,
    federated_source_count: sourceRows.filter(s => s.federated).length,
    provider_status: providerStatus,
    llm_enabled: chatConfigured && generativeEnabled,
    llm_configured: chatConfigured,
    generative_enabled: generativeEnabled,
    llm_status_label: !chatConfigured
      ? '未配置'
      : generativeEnabled
        ? '已配置'
        : '已配置，但全局禁用',
    config: redactedConfig(config),
  };
}
export async function listAdminBrainPages(
  engine: BrainEngine,
  query: { source?: string; type?: string; view?: string; q?: string; embedded?: string; page?: string; limit?: string; compact?: boolean },
) {
  const page = Math.max(1, Number.parseInt(query.page ?? '1', 10) || 1);
  const requestedLimit = Number.parseInt(query.limit ?? '10', 10) || 10;
  const limit = [10, 20, 40].includes(requestedLimit) ? requestedLimit : 10;
  const offset = (page - 1) * limit;
  const isTrash = query.view === 'trash';
  // Desktop deliberately does not start Autopilot for PGLite. Reuse the
  // existing core purge primitive when the recycle bin is read so the UI does
  // not depend on an opt-in background worker for the 72-hour retention rule.
  if (isTrash) {
    await engine.purgeDeletedPages(SOFT_DELETE_TTL_HOURS);
  }
  const filters: string[] = [isTrash ? 'p.deleted_at IS NOT NULL' : 'p.deleted_at IS NULL'];
  const params: (string | number)[] = [];

  if (query.source && query.source !== 'all') {
    params.push(query.source);
    filters.push(`p.source_id = $${params.length}`);
  }
  if (query.type && query.type !== 'all') {
    params.push(query.type);
    filters.push(`p.type = $${params.length}`);
  }
  const viewFilter = adminKnowledgeViewFilter(query.view, params);
  if (viewFilter) filters.push(viewFilter);
  if (query.q) {
    params.push(`%${query.q}%`);
    filters.push(`(p.slug ILIKE $${params.length} OR p.title ILIKE $${params.length})`);
  }
  if (query.embedded === 'yes') {
    filters.push(`COALESCE(cc.embedded_chunks, 0) = COALESCE(cc.chunk_count, 0) AND COALESCE(cc.chunk_count, 0) > 0`);
  } else if (query.embedded === 'no') {
    filters.push(`COALESCE(cc.embedded_chunks, 0) < COALESCE(cc.chunk_count, 0)`);
  }

  const where = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';
  const filterEmbedding = query.embedded === 'yes' || query.embedded === 'no';
  const baseSql = `FROM pages p ${filterEmbedding ? `LEFT JOIN (
      SELECT page_id,
             COUNT(*)::int AS chunk_count,
             COUNT(*) FILTER (WHERE embedding IS NOT NULL)::int AS embedded_chunks
        FROM content_chunks
       GROUP BY page_id
    ) cc ON cc.page_id = p.id` : ''} ${where}`;
  const order = `ORDER BY ${isTrash ? 'p.deleted_at' : 'p.updated_at'} DESC, p.id DESC`;
  const pagination = `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
  const pageSql = filterEmbedding ? `${baseSql} ${order} ${pagination}` : `
    FROM (SELECT p.id ${baseSql} ${order} ${pagination}) visible
    JOIN pages p ON p.id = visible.id
    CROSS JOIN LATERAL (
      SELECT COUNT(*)::int AS chunk_count, COUNT(embedding)::int AS embedded_chunks
      FROM content_chunks WHERE page_id = p.id
    ) cc ${order}`;

  const rows = await engine.executeRaw<{
    id: number;
    slug: string;
    title: string | null;
    source_id: string;
    type: string;
    updated_at: string;
    deleted_at: string | null;
    chunk_count: number;
    embedded_chunks: number;
    tag_count: number;
    frontmatter: unknown;
    preview: string;
  }>(
    `SELECT p.id, p.slug, p.title, p.source_id, p.type, p.updated_at::text AS updated_at,
            p.deleted_at::text AS deleted_at,
            COALESCE(cc.chunk_count, 0)::int AS chunk_count,
            COALESCE(cc.embedded_chunks, 0)::int AS embedded_chunks,
            (SELECT COUNT(*)::int FROM tags t WHERE t.page_id = p.id) AS tag_count,
            ${query.compact ? 'NULL' : 'p.frontmatter'} AS frontmatter,
            LEFT(p.compiled_truth, ${query.compact ? 1024 : 8000}) AS preview
       ${pageSql}`,
    [...params, limit, offset],
  );
  const [count] = await engine.executeRaw<{ total: number }>(
    `SELECT COUNT(*)::int AS total ${baseSql}`,
    params,
  );

  return {
    rows,
    total: count?.total ?? 0,
    page,
    limit,
    pages: Math.max(1, Math.ceil((count?.total ?? 0) / limit)),
  };
}

export async function getAdminBrainBrowse(engine: BrainEngine) {
  const sources = await loadAllSources(engine, { includeArchived: true });
  const types = await engine.executeRaw<{ type: string }>('SELECT DISTINCT type FROM pages WHERE deleted_at IS NULL ORDER BY type');
  return {
    sources: sources.map(({ id, name, local_path, archived }) => ({ id, name, local_path, archived })),
    types: types.map(({ type }) => type),
  };
}

export async function listAdminBrainFacts(
  engine: BrainEngine,
  query: { source?: string; type?: string; q?: string; embedded?: string; page?: string; limit?: string; includeExpired?: string; factScope?: string },
) {
  const page = Math.max(1, Number.parseInt(query.page ?? '1', 10) || 1);
  const requestedLimit = Number.parseInt(query.limit ?? '10', 10) || 10;
  const limit = [10, 20, 40].includes(requestedLimit) ? requestedLimit : 10;
  const offset = (page - 1) * limit;
  const includeExpired = query.includeExpired === '1' || query.includeExpired === 'true';
  const filters: string[] = includeExpired || query.factScope === 'history' ? [] : [ACTIVE_FACT_SQL];
  if (query.factScope === 'useful') filters.push(USEFUL_FACT_SQL);
  const params: (string | number)[] = [];

  if (query.source && query.source !== 'all') {
    params.push(query.source);
    filters.push(`f.source_id = $${params.length}`);
  }
  if (query.type && query.type !== 'all') {
    params.push(query.type);
    filters.push(`f.kind = $${params.length}`);
  }
  if (query.q) {
    params.push(`%${query.q}%`);
    filters.push(`(f.fact ILIKE $${params.length} OR COALESCE(f.entity_slug, '') ILIKE $${params.length} OR COALESCE(f.source, '') ILIKE $${params.length})`);
  }
  if (query.embedded === 'yes') {
    filters.push(`f.embedding IS NOT NULL`);
  } else if (query.embedded === 'no') {
    filters.push(`f.embedding IS NULL`);
  }

  const where = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';
  const rows = await engine.executeRaw<{
    id: number;
    fact: string;
    kind: string;
    source_id: string;
    entity_slug: string | null;
    visibility: string;
    notability: string;
    source: string;
    source_markdown_slug: string | null;
    event_type: string | null;
    confidence: number;
    embedded: boolean;
    expired_at: string | null;
    valid_until: string | null;
    created_at: string;
    updated_at: string;
  }>(
    `SELECT f.id,
            f.fact,
            f.kind,
            f.source_id,
            f.entity_slug,
            f.visibility,
            f.notability,
            f.source,
            f.source_markdown_slug,
            f.event_type,
            f.confidence,
            (f.embedding IS NOT NULL) AS embedded,
            f.expired_at::text AS expired_at,
            f.valid_until::text AS valid_until,
            f.created_at::text AS created_at,
            COALESCE(f.embedded_at, f.created_at)::text AS updated_at
       FROM facts f
       ${where}
      ORDER BY COALESCE(f.embedded_at, f.created_at) DESC, f.id DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset],
  );
  const [count] = await engine.executeRaw<{ total: number }>(
    `SELECT COUNT(*)::int AS total FROM facts f ${where}`,
    params,
  );

  const total = asFiniteNumber(count?.total) ?? 0;
  return {
    rows: rows.map(row => normalizeAdminFactRow(row as Record<string, unknown>)) as typeof rows,
    total,
    page,
    limit,
    pages: Math.max(1, Math.ceil(total / limit)),
  };
}

export async function getAdminBrainFact(engine: BrainEngine, id: number) {
  const rows = await engine.executeRaw<{
    id: number;
    fact: string;
    kind: string;
    source_id: string;
    entity_slug: string | null;
    visibility: string;
    notability: string;
    source: string;
    source_markdown_slug: string | null;
    source_session: string | null;
    event_type: string | null;
    confidence: number;
    context: string | null;
    embedded: boolean;
    valid_from: string;
    valid_until: string | null;
    expired_at: string | null;
    created_at: string;
  }>(
    `SELECT id, fact, kind, source_id, entity_slug, visibility, notability, source,
            source_markdown_slug, source_session, event_type, confidence, context,
            (embedding IS NOT NULL) AS embedded,
            valid_from::text AS valid_from,
            valid_until::text AS valid_until,
            expired_at::text AS expired_at,
            created_at::text AS created_at
       FROM facts
      WHERE id = $1
      LIMIT 1`,
    [id],
  );
  const row = rows[0];
  if (row?.context && (row.source.startsWith('PMBrain 知识助手 / ') || row.source.startsWith('PMBrain 外部会话 / '))) {
    try {
      const origin = JSON.parse(row.context);
      if (typeof origin.evidence === 'string' && origin.evidence.trim()) row.context = `用户原话：${origin.evidence}`;
    } catch {}
  }
  return row ? normalizeAdminFactRow(row as Record<string, unknown>) as typeof row : null;
}

export async function getAdminBrainPageDetail(engine: BrainEngine, sourceId: string, slug: string, includeDeleted = false) {
  const rows = await engine.executeRaw<{
    id: number;
    slug: string;
    title: string;
    source_id: string;
    source_name: string | null;
    source_path: string | null;
    type: string;
    page_kind: string;
    compiled_truth: string;
    timeline: string;
    frontmatter: unknown;
    source_kind: string | null;
    source_uri: string | null;
    created_at: string;
    updated_at: string;
  }>(
    `SELECT p.id, p.slug, p.title, p.source_id, s.name AS source_name, s.local_path AS source_path,
            p.type, p.page_kind, p.compiled_truth, p.timeline, p.frontmatter,
            p.source_kind, p.source_uri, p.created_at::text AS created_at, p.updated_at::text AS updated_at
       FROM pages p
       JOIN sources s ON s.id = p.source_id
      WHERE p.source_id = $1 AND p.slug = $2 ${includeDeleted ? '' : 'AND p.deleted_at IS NULL'}
      LIMIT 1`,
    [sourceId, slug],
  );
  const page = rows[0];
  if (!page) return null;
  const takes = await engine.executeRaw<{
    row_num: number;
    claim: string;
    kind: string;
    holder: string;
    weight: number;
    source: string | null;
  }>(
    `SELECT row_num::int AS row_num, claim, kind, holder, weight, source
       FROM takes
      WHERE page_id = $1 AND active = TRUE
      ORDER BY row_num ASC`,
    [page.id],
  );
  const facts = await optionalRows<{
    id: number;
    fact: string;
    kind: string;
    visibility: string;
    notability: string;
    entity_slug: string | null;
    source: string;
    source_markdown_slug: string | null;
    event_type: string | null;
    confidence: number;
    expired_at: string | null;
    created_at: string;
  }>(
    engine,
    `SELECT id, fact, kind, visibility, notability, entity_slug, source, source_markdown_slug,
            event_type, confidence, expired_at::text AS expired_at, created_at::text AS created_at
       FROM facts
      WHERE source_id = $1
        AND expired_at IS NULL
        AND (source_markdown_slug = $2 OR entity_slug = $2)
      ORDER BY created_at DESC, id DESC`,
    [sourceId, slug],
  );
  return {
    ...page,
    takes,
    facts: facts.map(row => normalizeAdminFactRow(row as Record<string, unknown>)) as typeof facts,
  };
}

export async function getAdminBrainPageChunks(engine: BrainEngine, sourceId: string, slug: string, includeDeleted = false) {
  const rows = await engine.executeRaw<{
    id: number;
    chunk_index: number;
    chunk_text: string;
    chunk_source: string;
    token_count: number | null;
    embedded: boolean;
  }>(
    `SELECT c.id,
            c.chunk_index::int AS chunk_index,
            c.chunk_text,
            c.chunk_source,
            c.token_count::int AS token_count,
            (c.embedding IS NOT NULL) AS embedded
       FROM pages p
       JOIN content_chunks c ON c.page_id = p.id
      WHERE p.source_id = $1
        AND p.slug = $2
        ${includeDeleted ? '' : 'AND p.deleted_at IS NULL'}
      ORDER BY c.chunk_index ASC`,
    [sourceId, slug],
  );

  return { rows };
}

// ---------------------------------------------------------------------------
// Dream workbench aggregate
// ---------------------------------------------------------------------------

async function optionalRows<T>(
  engine: BrainEngine,
  sql: string,
  params: Array<string | number | boolean | null> = [],
): Promise<T[]> {
  try {
    return await engine.executeRaw<T>(sql, params);
  } catch {
    return [];
  }
}

async function optionalOne<T>(
  engine: BrainEngine,
  sql: string,
  params: Array<string | number | boolean | null> = [],
): Promise<T | null> {
  const rows = await optionalRows<T>(engine, sql, params);
  return rows[0] ?? null;
}

export async function getAdminDreamOverview(engine: BrainEngine, config: GBrainConfig | null, version: string) {
  const [overview, healthResult] = await Promise.allSettled([
    getAdminBrainOverview(engine, config, version),
    engine.getHealth(),
  ]);
  const overviewValue = overview.status === 'fulfilled' ? overview.value : null;
  const health = healthResult.status === 'fulfilled' ? healthResult.value : null;

  const [
    locks,
    proposalStatus,
    takeSummary,
    gradeSummary,
    latestCalibration,
    calibrationHistory,
    embeddingBySource,
    topWeightedPages,
    knowledgeTypes,
    ingestSummary,
    lifecycleSummary,
    recentJobs,
    jobStatus,
    subagentStatus,
    stalledQueue,
    supervisorStatus,
    qualityRuns,
    contradictionRuns,
  ] = await Promise.all([
    optionalRows(engine, `
      SELECT id,
             holder_pid::int AS holder_pid,
             holder_host,
             acquired_at::text AS acquired_at,
             ttl_expires_at::text AS ttl_expires_at,
             last_refreshed_at::text AS last_refreshed_at,
             (ttl_expires_at > now()) AS active
        FROM gbrain_cycle_locks
       ORDER BY ttl_expires_at DESC
       LIMIT 5
    `),
    optionalRows(engine, `
      SELECT status, COUNT(*)::int AS count
        FROM take_proposals
       GROUP BY status
       ORDER BY status
    `),
    optionalOne(engine, `
      SELECT COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE active)::int AS active,
             COUNT(*) FILTER (WHERE active AND resolved_at IS NOT NULL)::int AS resolved,
             COUNT(*) FILTER (WHERE active AND resolved_at IS NULL)::int AS unresolved,
             COUNT(*) FILTER (WHERE active AND embedding IS NOT NULL)::int AS embedded,
             COALESCE(AVG(weight) FILTER (WHERE active), 0)::float AS avg_weight,
             COALESCE(MAX(weight) FILTER (WHERE active), 0)::float AS max_weight
        FROM takes
    `),
    optionalOne(engine, `
      SELECT COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE applied)::int AS applied,
             COALESCE(AVG(confidence), 0)::float AS avg_confidence,
             MAX(graded_at)::text AS latest_graded_at
        FROM take_grade_cache
    `),
    optionalOne(engine, `
      SELECT source_id,
             holder,
             generated_at::text AS generated_at,
             total_resolved::int AS total_resolved,
             brier,
             accuracy,
             partial_rate,
             grade_completion,
             active_bias_tags,
             voice_gate_passed,
             voice_gate_attempts::int AS voice_gate_attempts,
             model_id
        FROM calibration_profiles
       ORDER BY generated_at DESC
       LIMIT 1
    `),
    optionalRows(engine, `
      SELECT id::int AS id,
             source_id,
             holder,
             generated_at::text AS generated_at,
             total_resolved::int AS total_resolved,
             brier,
             accuracy,
             grade_completion
        FROM calibration_profiles
       ORDER BY generated_at DESC
       LIMIT 8
    `),
    optionalRows(engine, `
      SELECT p.source_id,
             COUNT(c.id)::int AS chunks,
             COUNT(c.id) FILTER (WHERE c.embedding IS NOT NULL)::int AS embedded,
             COUNT(c.id) FILTER (WHERE c.embedding IS NULL)::int AS pending
        FROM pages p
        LEFT JOIN content_chunks c ON c.page_id = p.id
       WHERE p.deleted_at IS NULL
       GROUP BY p.source_id
       ORDER BY pending DESC, chunks DESC
       LIMIT 20
    `),
    optionalRows(engine, `
      SELECT source_id,
             slug,
             title,
             type,
             emotional_weight,
             updated_at::text AS updated_at
        FROM pages
       WHERE deleted_at IS NULL
       ORDER BY emotional_weight DESC, updated_at DESC
       LIMIT 12
    `),
    optionalRows(engine, `
      SELECT type, COUNT(*)::int AS count
        FROM pages
       WHERE deleted_at IS NULL
       GROUP BY type
       ORDER BY count DESC
       LIMIT 24
    `),
    optionalOne(engine, `
      SELECT COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE created_at > now() - interval '24 hours')::int AS last_24h,
             MAX(created_at)::text AS latest_at
        FROM ingest_log
    `),
    optionalOne(engine, `
      SELECT COUNT(*) FILTER (WHERE deleted_at IS NOT NULL)::int AS soft_deleted_pages,
             COUNT(*) FILTER (WHERE deleted_at IS NOT NULL AND deleted_at < now() - interval '72 hours')::int AS purge_ready_pages,
             (SELECT COUNT(*)::int FROM sources WHERE archived = true) AS archived_sources,
             (SELECT COUNT(*)::int FROM links l LEFT JOIN pages p ON p.id = l.to_page_id WHERE p.id IS NULL) AS dead_links
        FROM pages
    `),
    optionalRows(engine, `
      SELECT id::int AS id,
             name,
             queue,
             status,
             attempts_made::int AS attempts_made,
             max_attempts::int AS max_attempts,
             created_at::text AS created_at,
             updated_at::text AS updated_at,
             error_text
        FROM minion_jobs
       WHERE name IN ('subagent','autopilot-cycle','embed-backfill','sync','extract','project-health','risk-detect','report-gen')
          OR name LIKE '%dream%'
          OR name LIKE '%project%'
          OR name LIKE '%risk%'
       ORDER BY updated_at DESC, id DESC
       LIMIT 20
    `),
    optionalRows(engine, `
      SELECT status, COUNT(*)::int AS count
        FROM minion_jobs
       GROUP BY status
       ORDER BY status
    `),
    optionalRows(engine, `
      SELECT status, COUNT(*)::int AS count
        FROM minion_jobs
       WHERE name = 'subagent'
       GROUP BY status
       ORDER BY status
    `),
    optionalOne(engine, `
      SELECT COUNT(*) FILTER (WHERE status = 'active' AND lock_until < now())::int AS stalled_active,
             COUNT(*) FILTER (WHERE status = 'waiting')::int AS waiting,
             COUNT(*) FILTER (WHERE status = 'active')::int AS active
        FROM minion_jobs
       WHERE name = 'subagent'
    `),
    getSupervisorStatus().catch(() => ({ running: false, supervisor_pid: null, pid_file: '' })),
    optionalRows(engine, `
      SELECT id::int AS id,
             verdict,
             overall_score,
             cost_usd,
             created_at::text AS created_at
        FROM eval_takes_quality_runs
       ORDER BY created_at DESC, id DESC
       LIMIT 6
    `),
    optionalRows(engine, `
      SELECT run_id,
             ran_at::text AS ran_at,
             queries_evaluated::int AS queries_evaluated,
             queries_with_contradiction::int AS queries_with_contradiction,
             total_contradictions_flagged::int AS total_contradictions_flagged,
             judge_errors_total::int AS judge_errors_total
        FROM eval_contradictions_runs
       ORDER BY ran_at DESC, run_id DESC
       LIMIT 6
    `),
  ]);

  const runs = listRuns()
    .filter(row => row.kind.startsWith('dream_') || row.kind === 'embed_stale' || row.kind === 'sync_all' || row.kind === 'doctor_check')
    .slice(0, 20);

  const { getPhaseCapabilities, isGenerativeModelEnabled, generativeCapabilitySummary } = await import('../core/model-usage.ts');
  return {
    phase_catalog: ALL_PHASES,
    phase_capabilities: getPhaseCapabilities(),
    generative_usage: generativeCapabilitySummary(config),
    generative_enabled: isGenerativeModelEnabled(config),
    overview: overviewValue,
    health,
    locks,
    runs,
    proposals: proposalStatus,
    takes: takeSummary,
    grades: gradeSummary,
    calibration: {
      latest: latestCalibration,
      history: calibrationHistory,
    },
    embeddings: {
      by_source: embeddingBySource,
      coverage: overviewValue?.embedding_coverage ?? health?.embed_coverage ?? null,
      pending: overviewValue?.pending_embeddings ?? health?.missing_embeddings ?? null,
    },
    weights: {
      top_pages: topWeightedPages,
    },
    knowledge: {
      types: knowledgeTypes,
      ingest: ingestSummary,
    },
    lifecycle: lifecycleSummary,
    jobs: {
      recent: recentJobs,
      status: jobStatus,
      subagent_status: subagentStatus,
      subagent_queue: stalledQueue,
    },
    supervisor: supervisorStatus,
    quality: {
      takes_quality_runs: qualityRuns,
      contradiction_runs: contradictionRuns,
    },
  };
}
