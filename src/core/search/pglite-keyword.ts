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
  return (await scanKeywords(read,[query],opts,hasCJK(query)))[0];
}

export async function taskKeywordBatch(read:Read, queries:string[], opts:SearchOpts={}):Promise<SearchResult[][]> {
  const results=new Map<string,SearchResult[]>();
  for(const cjk of [true,false]){
    const unique=[...new Set(queries)].filter(query=>hasCJK(query)===cjk);
    for(let i=0;i<unique.length;i+=21){
      const group=unique.slice(i,i+21);
      const rows=await scanKeywords(read,group,opts,cjk);
      group.forEach((query,index)=>results.set(query,rows[index]));
    }
  }
  return queries.map(query=>results.get(query)??[]);
}

async function scanKeywords(read:Read,queries:string[],opts:SearchOpts,cjk:boolean):Promise<SearchResult[][]>{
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
  if (!end) return queries.map(()=>[]);
  const params:unknown[]=[0,-1];
  const values=queries.map((query,index)=>{
    const raw=`$${params.push(query)}::text`;
    if(!cjk)return `(${index},websearch_to_tsquery('english',${raw}))`;
    const terms=expandCjkSearchTerms(query).filter(Boolean);
    const literal=terms.length===1&&terms[0]===query&&/^[\p{Script=Han}\p{Nd}\p{P}\p{Zs}]+$/u.test(query)&&!query.includes('_')&&!query.includes('%')&&!query.includes('\\');
    const patterns=literal?'NULL::text[]':`$${params.push(terms.map(term=>`%${term}%`))}::text[]`;
    const required=!literal&&terms.length===1&&!query.includes('\\')
      ? terms[0]!.match(/[一-鿿]+/gu)?.sort((a,b)=>b.length-a.length)[0] : undefined;
    return `(${index},${raw},${patterns},$${params.push(required??null)}::text)`;
  });
  const pageOptions={...opts,language:undefined,symbolKind:undefined};
  const where = keywordFilters(params,pageOptions,cjk)+' '+exclude+' '+visible;
  const chunkFilter=keywordFilters(params,{language:opts.language,symbolKind:opts.symbolKind},cjk)
    + (opts.detail==='low'?" AND cc.chunk_source='compiled_truth'":'');
  const match=(column:string)=>`CASE WHEN q.patterns IS NULL THEN strpos(${column},q.raw)>0 WHEN q.required IS NOT NULL AND strpos(${column},q.required)=0 THEN false ELSE ${column} ILIKE ANY(q.patterns) END`;
  const endPage = params.push(end.page_id);
  const endChunk = params.push(end.chunk_index);
  const size=params.push(512);
  const priorFlags=cjk?params.push(null):0;
  const sql = `WITH terms(idx,${cjk?'raw,patterns,required':'tsq'}) AS MATERIALIZED (VALUES ${values.join(',')}),
    batch AS MATERIALIZED (
      SELECT page_id,chunk_index,id,chunk_source,language,symbol_type,modality,${cjk?'chunk_text':'search_vector'}
      FROM content_chunks WHERE (page_id,chunk_index)>($1,$2)
        AND (page_id,chunk_index)<=($${endPage},$${endChunk})
      ORDER BY page_id,chunk_index LIMIT $${size}
    ), page_hits AS MATERIALIZED (
      SELECT p.id,${factor} AS boost,q.*,${cjk?`CASE WHEN p.id=$1 AND $${priorFlags}::int[] IS NOT NULL THEN ($${priorFlags}::int[])[q.idx+1] ELSE
        (${match('p.title')})::int*8 + (${match('p.slug')})::int*4 + (${match('p.compiled_truth')})::int*2 END`:'0'} AS flags
      FROM (SELECT DISTINCT page_id FROM batch) e
      JOIN LATERAL (SELECT * FROM pages WHERE id=e.page_id OFFSET 0) p ON true
      JOIN sources s ON s.id=p.source_id CROSS JOIN terms q WHERE true ${where}
    ), matches AS (
      SELECT cc.page_id,cc.chunk_index,cc.id,q.idx,q.boost,
        ${cjk?`q.flags + (${match('cc.chunk_text')})::int AS arms,cc.chunk_text,q.raw`:
        'ts_rank(cc.search_vector,q.tsq) AS rank'}
      FROM batch cc JOIN page_hits q ON q.id=cc.page_id
      WHERE cc.modality='text' ${chunkFilter}
      ${cjk?'':'AND cc.search_vector @@ q.tsq'}
    ), hits AS (
      ${cjk?`SELECT idx,page_id,chunk_index,id AS chunk_id,arms,frequency,
        ((arms & 8) + (arms & 4)/4*6 + (arms & 2) + (arms & 1)*4 + frequency/length(raw)::real)*boost AS score
        FROM (SELECT DISTINCT ON (idx,page_id,arms) idx,page_id,chunk_index,id,arms,boost,raw,length(chunk_text)-length(replace(chunk_text,raw,'')) AS frequency
          FROM matches WHERE arms<>0 ORDER BY idx,page_id,arms,frequency DESC,id) chosen`:
        'SELECT idx,page_id,chunk_index,id AS chunk_id,0 AS arms,0 AS frequency,rank*boost AS score FROM matches'}
    )
    SELECT *,NULL::int[] AS carry FROM hits UNION ALL
    SELECT -1,b.page_id,b.chunk_index,NULL,0,0,0,
      (SELECT array_agg(flags ORDER BY idx) FROM page_hits WHERE id=b.page_id)
    FROM (SELECT page_id,chunk_index FROM batch ORDER BY page_id DESC,chunk_index DESC LIMIT 1) b
    ORDER BY page_id,chunk_index,chunk_id NULLS LAST`;
  const states=queries.map(()=>({
    pools:[1,2,4,8].map(mask=>({mask,pages:new Map<number,Hit>()})),ranked:[] as Hit[],
  }));
  const maxBatch=Math.max(512,Math.floor(8192/Math.sqrt(queries.length)));
  for (;;) {
    const started=performance.now();
    const rows=await read<Hit & {idx:number;carry:number[]|null}>(sql,params);
    const elapsed=performance.now()-started;
    const count=Number(params[size-1]);
    params[size-1]=elapsed<250?Math.min(maxBatch,count*2):elapsed>1000?Math.max(512,Math.floor(count/2)):count;
    const last=rows.pop();
    if(!last)break;
    if(priorFlags)params[priorFlags-1]=last.carry;
    params[0]=last.page_id;
    params[1]=last.chunk_index;
    for(const hit of rows){
      const {pools,ranked}=states[hit.idx];
      if(!cjk){ranked.push(hit);continue;}
      for(const {mask,pages} of pools){
        if(!(hit.arms & mask))continue;
        const old=pages.get(hit.page_id);
        if(!old&&pages.size>=cap)continue;
        if(old&&(old.frequency>hit.frequency||old.frequency===hit.frequency&&old.chunk_id<=hit.chunk_id))continue;
        pages.set(hit.page_id,hit);
      }
    }
    if(!cjk)for(const {ranked} of states)ranked.sort(byScore).splice(innerLimit);
    if(cjk&&states.every(({pools})=>pools.every(({pages})=>pages.size===cap&&!pages.has(last.page_id))))break;
    if(last.page_id===end.page_id&&last.chunk_index===end.chunk_index)break;
  }
  const output:SearchResult[][]=[];
  for(const [index,{ranked,pools}] of states.entries()){
    if(cjk){
      for(const {pages} of pools)ranked.push(...pages.values());
      ranked.sort(byScore);
    }
    const best=new Map<number,Hit>();
    for(const hit of ranked)if(!best.has(hit.page_id))best.set(hit.page_id,hit);
    const selected=[...best.values()].slice(offset,offset+limit);
    if (!selected.length) {
      const relaxed = !cjk && opts.orFallback && buildOrFallbackWebsearchQuery(queries[index]);
      output.push(relaxed ? (await taskKeywordSearch(read,relaxed,{...opts,orFallback:false})).map(hit=>({...hit,keyword_relaxed:true})) : []);
      continue;
    }
    const ids: unknown[] = [selected.map(hit=>hit.chunk_id)];
    const rows = await read<Record<string,unknown>>(`SELECT p.slug,p.id AS page_id,p.title,p.type,p.source_id,
      p.effective_date,p.effective_date_source,cc.id AS chunk_id,cc.chunk_index,cc.chunk_text,cc.chunk_source,
      COALESCE(p.updated_at < (SELECT MAX(te.created_at) FROM timeline_entries te WHERE te.page_id=p.id),false) AS stale
      FROM content_chunks cc JOIN pages p ON p.id=cc.page_id JOIN sources s ON s.id=p.source_id
      WHERE cc.id=ANY($1::int[]) ${filters(ids)} ORDER BY array_position($1::int[],cc.id)`,ids);
    output.push(rows.map(row=>rowToSearchResult({...row,score:best.get(Number(row.page_id))?.score})));
  }
  return output;
}
