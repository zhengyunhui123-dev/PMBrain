import type { SearchOpts, SearchResult } from '../types.ts';
import { clampSearchLimit } from '../engine.ts';
import { hasCJK, expandCjkSearchTerms } from '../cjk.ts';
import { rowToSearchResult } from '../utils.ts';
import { contentEventDateExpr } from './content-date-sql.ts';
import { resolveBoostMap, resolveHardExcludes } from './source-boost.ts';
import { buildSourceFactorCase, buildHardExcludeClause, buildVisibilityClause, buildOrFallbackWebsearchQuery } from './sql-ranking.ts';

export function keywordFilters(params: unknown[], opts: SearchOpts | undefined, cjk: boolean) {
  let extraFilter = '';
  if (cjk && opts?.type) {
    params.push(opts.type);
    extraFilter += ` AND p.type = $${params.length}`;
  }
  if (opts?.types?.length) {
    params.push(opts.types);
    extraFilter += ` AND p.type = ANY($${params.length}::text[])`;
  }
  if (cjk && opts?.exclude_slugs?.length) {
    params.push(opts.exclude_slugs);
    extraFilter += ` AND p.slug != ALL($${params.length}::text[])`;
  }
  if (opts?.language) {
    params.push(opts.language);
    extraFilter += ` AND cc.language = $${params.length}`;
  }
  if (opts?.symbolKind) {
    params.push(opts.symbolKind);
    extraFilter += ` AND cc.symbol_type = $${params.length}`;
  }
  if (opts?.afterDate) {
    params.push(opts.afterDate);
    extraFilter += ` AND ${contentEventDateExpr('p')} > $${params.length}::timestamptz`;
  }
  if (opts?.beforeDate) {
    params.push(opts.beforeDate);
    extraFilter += ` AND ${contentEventDateExpr('p')} < $${params.length}::timestamptz`;
  }
  // v0.34.1 (#861 — P0 leak seal): source-isolation on the CJK fallback path.
  if (opts?.sourceIds && opts.sourceIds.length > 0) {
    params.push(opts.sourceIds);
    extraFilter += ` AND p.source_id = ANY($${params.length}::text[])`;
  } else if (opts?.sourceId) {
    params.push(opts.sourceId);
    extraFilter += ` AND p.source_id = $${params.length}`;
  }

  return extraFilter;
}

type Hit = { page_id: number; chunk_id: number; chunk_index: number; score: number; arms: number; frequency: number };
type Read = <T>(sql: string, params: unknown[]) => Promise<T[]>;
const byScore = (a: Hit, b: Hit) => b.score - a.score || a.page_id - b.page_id || a.chunk_id - b.chunk_id;

export async function taskKeywordSearch(read: Read, query: string, opts: SearchOpts = {}): Promise<SearchResult[]> {
  const cjk = hasCJK(query);
  const limit = clampSearchLimit(opts.limit);
  const offset = opts.offset || 0;
  const innerLimit = limit * 3;
  const cap = Math.min(Math.max(innerLimit * 20, 500), 5000);
  const factor = buildSourceFactorCase('p.slug', resolveBoostMap(), opts.detail);
  const visible = buildVisibilityClause('p', 's', { excludePrivate: opts.excludePrivate === true });
  const exclude = buildHardExcludeClause('p.slug', resolveHardExcludes(opts.exclude_slug_prefixes, opts.include_slug_prefixes));
  const filters = (params: unknown[]) => `${keywordFilters(params, opts, cjk)} ${exclude} ${visible}
    AND cc.modality='text' ${opts.detail === 'low' ? "AND cc.chunk_source='compiled_truth'" : ''}`;
  const [end] = await read<Pick<Hit, 'page_id' | 'chunk_index'>>(
    'SELECT page_id,chunk_index FROM content_chunks ORDER BY page_id DESC,chunk_index DESC LIMIT 1', []);
  if (!end) return [];
  const params: unknown[] = [0, -1, query];
  if (cjk) params.push(expandCjkSearchTerms(query).filter(Boolean).map(term => `%${term}%`));
  const where = filters(params);
  const endPage = params.push(end.page_id);
  const endChunk = params.push(end.chunk_index);
  const sql = `WITH batch AS MATERIALIZED (
      SELECT page_id, chunk_index, id, chunk_source, language, symbol_type, modality, ${cjk ? 'chunk_text' : 'search_vector'}
      FROM content_chunks WHERE (page_id,chunk_index)>($1,$2)
        AND (page_id,chunk_index)<=($${endPage},$${endChunk})
      ORDER BY page_id,chunk_index LIMIT 512
    ), eligible AS MATERIALIZED (
      SELECT cc.id, cc.page_id, cc.chunk_index, ${factor} AS boost,
        ${cjk ? "cc.chunk_text" : "ts_rank(cc.search_vector,websearch_to_tsquery('english',$3)) AS rank"}
      FROM batch cc JOIN LATERAL (SELECT * FROM pages WHERE id=cc.page_id OFFSET 0) p ON true
      JOIN sources s ON s.id=p.source_id WHERE true ${where}
      ${cjk ? '' : "AND cc.search_vector @@ websearch_to_tsquery('english',$3)"}
    ), ${cjk ? `page_hits AS MATERIALIZED (
      SELECT p.id, (p.title ILIKE ANY($4::text[]))::int*8 + (p.slug ILIKE ANY($4::text[]))::int*4
        + (p.compiled_truth ILIKE ANY($4::text[]))::int*2 AS flags
      FROM (SELECT DISTINCT page_id FROM eligible) e
      JOIN LATERAL (SELECT * FROM pages WHERE id=e.page_id OFFSET 0) p ON true
    ), matches AS MATERIALIZED (
      SELECT e.*, h.flags + (e.chunk_text ILIKE ANY($4::text[]))::int AS arms,
        length(e.chunk_text)-length(replace(e.chunk_text,$3,'')) AS frequency
      FROM eligible e JOIN page_hits h ON h.id=e.page_id
    ),` : ''}
    hits AS (
      ${cjk ? `SELECT page_id,chunk_index,id AS chunk_id,arms,frequency,
        ((arms & 8) + (arms & 4)/4*6 + (arms & 2) + (arms & 1)*4 + frequency/length($3)::real)*boost AS score
        FROM matches WHERE arms<>0` : `SELECT page_id,chunk_index,id AS chunk_id,0 AS arms,0 AS frequency,rank*boost AS score FROM eligible`}
    )
    SELECT * FROM hits UNION ALL
    (SELECT page_id,chunk_index,NULL,0,0,0 FROM batch ORDER BY page_id DESC,chunk_index DESC LIMIT 1)
    ORDER BY page_id,chunk_index,chunk_id NULLS LAST`;
  const pools = [1,2,4,8].map(mask => ({ mask, pages: new Map<number,Hit>() }));
  const ranked: Hit[] = [];
  for (;;) {
    const rows = await read<Hit>(sql, params);
    const last = rows.pop();
    if (!last) break;
    params[0] = last.page_id;
    params[1] = last.chunk_index;
    if (cjk) {
      for (const hit of rows) for (const {mask,pages} of pools) {
        if (!(hit.arms & mask)) continue;
        const old = pages.get(hit.page_id);
        if (!old && pages.size >= cap) continue;
        if (old && (old.frequency > hit.frequency || (old.frequency === hit.frequency && old.chunk_id <= hit.chunk_id))) continue;
        pages.set(hit.page_id, hit);
      }
      if (pools.every(({pages}) => pages.size === cap && !pages.has(last.page_id))) break;
    } else {
      ranked.push(...rows);
      ranked.sort(byScore).splice(innerLimit);
    }
    if (last.page_id === end.page_id && last.chunk_index === end.chunk_index) break;
  }
  if (cjk) {
    for (const {pages} of pools) ranked.push(...pages.values());
    ranked.sort(byScore);
  }
  const best = new Map<number,Hit>();
  for (const hit of ranked) if (!best.has(hit.page_id)) best.set(hit.page_id,hit);
  const selected = [...best.values()].slice(offset,offset+limit);
  if (!selected.length) {
    const relaxed = !cjk && opts.orFallback && buildOrFallbackWebsearchQuery(query);
    return relaxed ? (await taskKeywordSearch(read,relaxed,{...opts,orFallback:false})).map(hit=>({...hit,keyword_relaxed:true})) : [];
  }
  const ids: unknown[] = [selected.map(hit=>hit.chunk_id)];
  const rows = await read<Record<string,unknown>>(`SELECT p.slug,p.id AS page_id,p.title,p.type,p.source_id,
    p.effective_date,p.effective_date_source,cc.id AS chunk_id,cc.chunk_index,cc.chunk_text,cc.chunk_source,
    COALESCE(p.updated_at < (SELECT MAX(te.created_at) FROM timeline_entries te WHERE te.page_id=p.id),false) AS stale
    FROM content_chunks cc JOIN pages p ON p.id=cc.page_id JOIN sources s ON s.id=p.source_id
    WHERE cc.id=ANY($1::int[]) ${filters(ids)} ORDER BY array_position($1::int[],cc.id)`,ids);
  return rows.map(row=>rowToSearchResult({...row,score:best.get(Number(row.page_id))?.score}));
}
