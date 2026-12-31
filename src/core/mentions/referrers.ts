/**
 * Pages that link to an entity, one row per referring page: the entity card's
 * `referenced_by` groups and `get_backlinks {group: "page"}` both read this
 * one helper, so a card group and its continuation agree on membership,
 * order, privacy and identity union.
 *
 * - Every link source counts (mentions included), unlike `backlink_count`.
 * - Rows are ordered by `(date DESC, source_id, slug)` where date is
 *   `COALESCE(effective_date, updated_at)`; paging is a keyset cursor.
 * - Grouping is by the referring page's pack-canonical type (stored type
 *   mapped through the pack's type aliases; untyped pages are `untyped`).
 *   A `type` filter accepts a canonical type or a stored type.
 * - Untrusted callers never see a private or derived-private referrer, nor a
 *   link whose origin page is private, in rows or counts.
 * - With `entity_identity.union` on, links to the page's identity co-members
 *   count as links to the page.
 */

import { pendingDecision, projectClaims, reconcileProjectClaims, type ProjectClaim } from './project-changes.ts';
import { budgetEvidence, markBudgetConflicts, type BudgetEvidence } from './project-budget.ts';
import type { BrainEngine } from '../engine.ts';
import { privateLinkOriginFilterFragment, privatePagesFilterFragment, privatePagesFilterFragment as privatePagesFilterFragmentFast } from '../search/private-visibility.ts';
import { isIdentityUnionEnabled, listEntityIdentities } from '../entity-identity.ts';
import { stripTakesFence } from '../takes-fence.ts';
import { stripFactsFence } from '../facts-fence.ts';
import { pageReadFilter } from '../search/read-policy-sql.ts';
import { redactFindings, scanText } from '../secret-scan.ts';
import { typeAliasPairs, type PackTypes } from './policy.ts';

export const PREVIEW_CHARS = 160;
export const GROUP_ROW_CAP = 10;
export const CARD_ROW_CAP = 50;
export const PAGE_DEFAULT_LIMIT = 50;
export const PAGE_MAX_LIMIT = 500;

export interface ReferenceRow {
  slug: string;
  source_id: string;
  title: string;
  type: string | null;
  canonical_type: string;
  date: string | null;
  /** `effective_date` provenance (event_date, date, published, filename, fallback) or `updated_at`. */
  date_source: string;
  /** First 160 characters of body text, private fences stripped and secrets redacted. Not evidence: fetch the page. */
  preview: string;
}

export interface ReferrerScope {
  /** The entity page. */
  slug: string;
  sourceId: string;
  /** Sources a referring page may live in (the caller's read scope). */
  referrerSources: string[];
  excludePrivate: boolean;
  pack: PackTypes | null;
  /** Visibility kept in previews (world only for untrusted callers). */
  keepVisibility: ('private' | 'world')[];
}

interface RawRow { id: number; slug: string; source_id: string; type: string | null; canonical_type: string;
  d: string | null; gtotal?: number }

/** The entity page plus, under `entity_identity.union`, its identity co-members. */
async function targetPages(engine: BrainEngine, scope: ReferrerScope): Promise<{ sources: string[]; slugs: string[] }> {
  const targets = [{ slug: scope.slug, source_id: scope.sourceId }];
  if (await isIdentityUnionEnabled(engine)) {
    try {
      const members = await listEntityIdentities(engine, { slug: scope.slug, slugSourceId: scope.sourceId, sourceId: scope.sourceId,
        allowedSources: scope.referrerSources, excludePrivate: scope.excludePrivate });
      for (const m of members) if (!targets.some(t => t.slug === m.slug && t.source_id === m.source_id)) targets.push({ slug: m.slug, source_id: m.source_id });
    } catch { /* the union never breaks the base read */ }
  }
  return { sources: targets.map(t => t.source_id), slugs: targets.map(t => t.slug) };
}

/**
 * The shared CTE `typed`: one row per referring page with its canonical type
 * and date. Params $1..$5 are fixed (target sources, target slugs, referrer
 * sources, stored type aliases, their canonical types; all bound as text[]).
 * The target's own privacy is checked once in `tgt`, and the referring page
 * ids are collected once in `refs`, so a hub with thousands of inbound links
 * costs one hashed membership test per candidate page.
 */
function referrersCte(scope: ReferrerScope): string {
  const targetPriv = scope.excludePrivate ? ` AND ${privatePagesFilterFragment('t')}` : '';
  const linkPriv = scope.excludePrivate ? ` AND ${privateLinkOriginFilterFragment('l')}` : '';
  const pagePriv = scope.excludePrivate ? ` AND ${privatePagesFilterFragmentFast('f')}` : '';
  return `WITH tgt AS MATERIALIZED (
      SELECT t.id FROM pages t JOIN unnest($1::text[], $2::text[]) AS k(s, g) ON t.source_id = k.s AND t.slug = k.g
       WHERE t.deleted_at IS NULL${targetPriv}
    ),
    refs AS MATERIALIZED (
      SELECT DISTINCT l.from_page_id AS id FROM links l WHERE l.to_page_id IN (SELECT id FROM tgt)${linkPriv}
    ),
    typed AS MATERIALIZED (
      SELECT f.id, f.slug, f.source_id, f.type,
             COALESCE(f.effective_date, f.updated_at) AS d,
             COALESCE(($5::text[])[array_position($4::text[], f.type)], NULLIF(f.type, ''), 'untyped') AS canonical_type
        FROM pages f
       WHERE f.id IN (SELECT id FROM refs)
         AND f.deleted_at IS NULL AND f.source_id = ANY($3::text[])
         AND f.id NOT IN (SELECT id FROM tgt)${pagePriv}
    )`;
}

/** A timestamp as UTC ISO text with microseconds (a cursor compares at full precision). */
const dateText = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

function preview(body: string | null, keep: ('private' | 'world')[], preserveLines = false): string {
  if (!body) return '';
  const clean = redactFindings(stripFactsFence(stripTakesFence(body), { keepVisibility: keep }), { highEntropy: true }).text
    .replace(/^---[\s\S]*?---\s*/, '')
    .replace(/^\s*#\s[^\n]*\n?/, '');
  const text = clean.replace(/\s+/g, gap => {
    if (!preserveLines || !gap.includes('\n')) return ' ';
    return gap.indexOf('\n') === gap.lastIndexOf('\n') ? '\n' : '\n\n';
  }).trim();
  return text.length > PREVIEW_CHARS ? text.slice(0, PREVIEW_CHARS) : text;
}

async function hydrate(engine: BrainEngine, rows: RawRow[], keep: ('private' | 'world')[]): Promise<ReferenceRow[]> {
  if (!rows.length) return [];
  const pages = new Map((await engine.executeRaw<{ id: number; title: string | null; body: string | null; date_source: string }>(
    `SELECT id, title, left(compiled_truth, 4000) AS body,
            CASE WHEN effective_date IS NULL THEN 'updated_at' ELSE COALESCE(effective_date_source, 'effective_date') END AS date_source
       FROM pages WHERE id = ANY($1::int[])`, [rows.map(r => r.id)])).map(r => [Number(r.id), r]));
  return rows.map(r => {
    const page = pages.get(Number(r.id));
    return {
      slug: r.slug, source_id: r.source_id, title: page?.title ?? r.slug, type: r.type || null, canonical_type: r.canonical_type,
      date: r.d, date_source: page?.date_source ?? 'updated_at', preview: preview(page?.body ?? null, keep),
    };
  });
}

export function encodeCursor(row: Pick<ReferenceRow, 'date' | 'source_id' | 'slug'>): string {
  return Buffer.from(JSON.stringify([row.date, row.source_id, row.slug])).toString('base64url');
}

export function decodeCursor(cursor: string): [string | null, string, string] | null {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(v) && v.length === 3 && (v[0] === null || typeof v[0] === 'string') && typeof v[1] === 'string' && typeof v[2] === 'string') {
      return v as [string | null, string, string];
    }
  } catch { /* invalid */ }
  return null;
}

/** Canonical and stored types observed among the entity's referrers (for the unknown-type error). */
export async function referrerTypes(engine: BrainEngine, scope: ReferrerScope): Promise<string[]> {
  const t = await targetPages(engine, scope);
  const pairs = typeAliasPairs(scope.pack);
  const rows = await engine.executeRaw<{ canonical_type: string; type: string | null }>(
    `${referrersCte(scope)} SELECT DISTINCT canonical_type, type FROM typed`,
    [t.sources, t.slugs, scope.referrerSources, pairs.stored, pairs.canonical]);
  return [...new Set(rows.flatMap(r => [r.canonical_type, ...(r.type ? [r.type] : [])]))].sort();
}

/** One page of referring pages (newest first), optionally of one type. */
export async function readReferrerPage(engine: BrainEngine, scope: ReferrerScope,
  opts: { type?: string; limit: number; cursor?: [string | null, string, string] | null }): Promise<{ rows: ReferenceRow[]; total: number; truncated: boolean; cursor: string | null }> {
  const t = await targetPages(engine, scope);
  const pairs = typeAliasPairs(scope.pack);
  const params: unknown[] = [t.sources, t.slugs, scope.referrerSources, pairs.stored, pairs.canonical, opts.type ?? null];
  const typeFilter = `($6::text IS NULL OR canonical_type = $6 OR type = $6)`;
  const [count] = await engine.executeRaw<{ n: number }>(`${referrersCte(scope)} SELECT count(*)::int AS n FROM typed WHERE ${typeFilter}`, params);
  let after = '';
  if (opts.cursor) {
    params.push(opts.cursor[0], opts.cursor[1], opts.cursor[2]);
    after = ` AND ((d IS NOT DISTINCT FROM $7::timestamptz AND (source_id, slug) > ($8::text, $9::text))
                OR ($7::timestamptz IS NOT NULL AND (d < $7::timestamptz OR d IS NULL)))`;
  }
  params.push(opts.limit + 1);
  const raw = await engine.executeRaw<RawRow>(
    `${referrersCte(scope)}
     SELECT id, slug, source_id, type, canonical_type, ${dateText('d')} AS d FROM typed
      WHERE ${typeFilter}${after}
      ORDER BY d DESC NULLS LAST, source_id, slug LIMIT $${params.length}`, params);
  const truncated = raw.length > opts.limit;
  const rows = await hydrate(engine, raw.slice(0, opts.limit), scope.keepVisibility);
  return { rows, total: Number(count?.n ?? 0), truncated, cursor: truncated ? encodeCursor(rows[rows.length - 1]!) : null };
}

export interface ReferenceGroup {
  canonical_type: string;
  total: number;
  rows: ReferenceRow[];
}

/**
 * The card's groups: every canonical type with its total, newest rows first,
 * at most GROUP_ROW_CAP per group and CARD_ROW_CAP across the card (spread so
 * every group shows rows before any group shows more). Groups are ordered by
 * their newest row.
 */
export async function readReferrerGroups(engine: BrainEngine, scope: ReferrerScope): Promise<{ total: number; groups: ReferenceGroup[] }> {
  const t = await targetPages(engine, scope);
  const pairs = typeAliasPairs(scope.pack);
  // Per-type totals by hash aggregate, then a bounded top-N per type (no full sort of the referrers).
  const raw = await engine.executeRaw<RawRow>(
    `${referrersCte(scope)},
     counts AS (SELECT canonical_type, count(*)::int AS n FROM typed GROUP BY canonical_type)
     SELECT x.id, x.slug, x.source_id, x.type, c.canonical_type, ${dateText('x.d')} AS d, c.n AS gtotal
       FROM counts c CROSS JOIN LATERAL (
         SELECT * FROM typed t WHERE t.canonical_type = c.canonical_type ORDER BY t.d DESC NULLS LAST, t.source_id, t.slug LIMIT $6
       ) x
      ORDER BY c.canonical_type, x.d DESC NULLS LAST, x.source_id, x.slug`,
    [t.sources, t.slugs, scope.referrerSources, pairs.stored, pairs.canonical, GROUP_ROW_CAP]);
  const byType = new Map<string, RawRow[]>();
  for (const r of raw) byType.set(r.canonical_type, [...(byType.get(r.canonical_type) ?? []), r]);
  const order = [...byType.entries()].sort(([a, x], [b, y]) => (y[0]!.d ?? '').localeCompare(x[0]!.d ?? '') || a.localeCompare(b));
  // Water-fill: raise a per-group quota until the card cap is reached.
  const quota = new Map(order.map(([type]) => [type, 0]));
  let used = 0;
  for (let level = 1; level <= GROUP_ROW_CAP && used < CARD_ROW_CAP; level++) {
    for (const [type, rows] of order) {
      if (used >= CARD_ROW_CAP) break;
      if (rows.length >= level) { quota.set(type, level); used++; }
    }
  }
  const kept = order.flatMap(([type, rows]) => rows.slice(0, quota.get(type)));
  const hydrated = await hydrate(engine, kept, scope.keepVisibility);
  const groups: ReferenceGroup[] = order.map(([type, rows]) => ({
    canonical_type: type, total: Number(rows[0]!.gtotal ?? rows.length), rows: hydrated.filter(r => r.canonical_type === type),
  }));
  return { total: groups.reduce((n, g) => n + g.total, 0), groups };
}


export interface ProjectMention {
  source_id: string;
  project_slug: string;
  budget?: BudgetEvidence;
  claims: ProjectClaim[];
  linked: boolean;
  project_date: string;
  slug: string;
  date: string;
  date_source: string;
  title: string;
  preview: string;
}

export async function newerProjectMentions(engine: BrainEngine, sourceId: string, projects: string[]): Promise<ProjectMention[]> {
  if (!projects.length) return [];
  const enabled = await engine.getConfig('mentions.newer_on_cards');
  if (enabled && ['false','0','off','no'].includes(enabled.trim().toLowerCase())) return [];
  const visible = (alias: string) => pageReadFilter(alias, { excludePrivate: true }, [], true);
  const rows = await engine.executeRaw<Omit<ProjectMention,'preview' | 'claims'> & { body: string; project_title: string }>(
    `WITH recent AS MATERIALIZED (
       SELECT id FROM pages WHERE source_id=$1 AND deleted_at IS NULL
       ORDER BY COALESCE(effective_date,updated_at) DESC,id DESC LIMIT 48
     ), targets AS MATERIALIZED (
       SELECT t.id,t.source_id,t.slug,t.title,t.updated_at,t.effective_date,
         ARRAY(SELECT a.alias_norm FROM page_aliases a
           WHERE a.source_id=t.source_id AND a.slug=t.slug AND length(a.alias_norm) BETWEEN 2 AND 48
             AND NOT EXISTS (SELECT 1 FROM page_aliases b JOIN pages q ON q.source_id=b.source_id AND q.slug=b.slug
               WHERE b.source_id=a.source_id AND b.alias_norm=a.alias_norm AND b.slug<>a.slug AND q.deleted_at IS NULL)
           ORDER BY length(a.alias_norm) DESC,a.alias_norm LIMIT 8) AS aliases
       FROM pages t WHERE t.source_id=$1 AND t.slug=ANY($2::text[]) AND t.type='project' AND ${visible('t')}
     )
     SELECT t.source_id, t.slug AS project_slug, r.name AS project_title, r.linked,
            ${dateText('COALESCE(t.effective_date,t.updated_at)')} AS project_date,
            r.slug, left(r.title,160) AS title, ${dateText('r.d')} AS date, r.date_source,
            CASE WHEN length(r.compiled_truth)<=4000 OR strpos(r.compiled_truth,'gbrain:')>0
              THEN left(r.compiled_truth,4000)
              ELSE substring(r.compiled_truth FROM greatest(1,strpos(lower(r.compiled_truth),lower(r.name))-120) FOR 640)
            END AS body
       FROM targets t
       CROSS JOIN LATERAL (
         SELECT p.slug,p.title,p.compiled_truth,hit.name,c.linked,COALESCE(p.effective_date,p.updated_at) AS d,
                CASE WHEN p.effective_date IS NULL THEN 'updated_at' ELSE COALESCE(p.effective_date_source,'effective_date') END AS date_source
           FROM (
             (SELECT f.id,true AS linked FROM pages f
               WHERE f.source_id=t.source_id AND ${visible('f')}
                 AND f.id IN (SELECT l.from_page_id FROM links l WHERE l.to_page_id=t.id
                   AND (l.origin_page_id IS NULL OR EXISTS (SELECT 1 FROM pages o
                     WHERE o.id=l.origin_page_id AND o.source_id=t.source_id AND ${visible('o')})))
               ORDER BY COALESCE(f.effective_date,f.updated_at) DESC,f.slug LIMIT 24)
             UNION ALL
             SELECT recent.id,false FROM recent WHERE NOT EXISTS (
               SELECT 1 FROM links l WHERE l.from_page_id=recent.id AND l.to_page_id=t.id)
           ) c JOIN pages p ON p.id=c.id
           CROSS JOIN LATERAL (
             SELECT n.name FROM unnest(array_prepend(t.title,t.aliases)) WITH ORDINALITY n(name,ord)
             WHERE length(n.name)>=2 AND (strpos(lower(left(p.compiled_truth,4000)),lower(n.name))>0
               OR (n.ord=1 AND c.linked AND octet_length(p.compiled_truth)>4000))
             ORDER BY n.ord LIMIT 1
           ) hit
          WHERE p.source_id=t.source_id AND p.id<>t.id
            AND COALESCE(p.effective_date,p.updated_at)>COALESCE(t.effective_date,t.updated_at)
            AND ${visible('p')}
            AND p.type NOT IN ('person','company','organization','entity','project','concept')
            AND p.slug NOT LIKE 'wiki/agents/%'
            AND p.slug NOT LIKE 'conversations/pmbrain/%'
            AND COALESCE(p.frontmatter->>'dream_generated','false')<>'true'
            AND COALESCE(p.frontmatter->>'document_ocr_deferred','false')<>'true'
          ORDER BY d DESC,p.slug LIMIT 12
       ) r
      ORDER BY r.d DESC,t.slug,r.slug`, [sourceId, projects]);
  const result: ProjectMention[] = [];
  const seen = new Set<string>();
  for (const { body, project_title, ...row } of rows) {
    const key = JSON.stringify([row.project_slug, row.slug]);
    if (seen.has(key) || !body || !project_title || scanText(row.slug).length) continue;
    const text = body.split(/<!---\s*gbrain:(?:facts|takes):begin/i, 1)[0]!;
    const at = text.toLowerCase().indexOf(project_title.toLowerCase());
    if (at < 0) continue;
    const name = text.slice(at, at + project_title.length);
    const suffix = text.slice(at + name.length);
    if (/^(?:第?[一二三四五六七八九十0-9]+期|[甲乙丙丁]方)/.test(suffix)) continue;
    if (!row.linked && /^\p{Script=Han}{1,12}项目/u.test(suffix) && !suffix.startsWith('项目')) continue;
    if (/[a-z0-9]/i.test(name.at(-1)!) && /^[a-z0-9_-]/i.test(suffix)) continue;
    if (/^[a-z0-9]/i.test(name) && at && /[a-z0-9_-]/i.test(text[at-1]!)) continue;
    let start = Math.max(0, text.lastIndexOf('\n', at) + 1, at - 40);
    if (start > 0 && text[start - 1] === '\n') {
      const previous = text.lastIndexOf('\n', start - 2) + 1;
      if (at - previous <= 40 && pendingDecision(text.slice(previous, start))) start = previous;
    }
    const lines = preview(text.slice(start).replace(/^#+\s+/, ''), ['world'], true);
    const snippet = lines.replace(/\n+/g, ' ');
    if (!snippet || !snippet.includes(name)) continue;
    seen.add(key);
    const clippedStart = start > 0 && text[start - 1] !== '\n';
    const truncated = lines.length >= PREVIEW_CHARS;
    const budget = clippedStart || truncated ? undefined : budgetEvidence(lines, name);
    const claims = clippedStart ? [] : projectClaims(lines, name, truncated);
    result.push({ ...row, budget, claims, title: redactFindings(row.title || row.slug).text, preview: snippet });
    if (result.length === 8) break;
  }
  markBudgetConflicts(result);
  reconcileProjectClaims(result);
  return result;
}
