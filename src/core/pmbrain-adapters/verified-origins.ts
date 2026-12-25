import { createHash } from 'node:crypto';
import { atomTextHash16, partialAtomSourceHash } from '../cycle/extract-atoms-window.ts';
import type { BrainEngine, LinkBatchInput } from '../engine.ts';

const hash = (value:string) => createHash('sha256').update(value).digest('hex');

type Evidence = {
  id:string; slug:string; type:string; body:string; meta:Record<string,unknown>;
  origin_id:string; origin:string; original:string; original_hash:string; original_meta:Record<string,unknown>;
  proof:{chunkHash?:string;line?:string;bodyHash?:string;pageId?:string;sourceId?:string} | null;
};

function matchesWindow(row: Evidence): boolean {
  const stored = row.meta.source_hash;
  const offset = row.meta.source_quote_offset;
  const receipt = row.original_meta;
  const version = row.original_hash.slice(0,16);
  if (typeof stored !== 'string' || !Array.isArray(offset) || offset.length !== 2) return false;
  const start = Number(stored.split(':w')[1]);
  const [from,to] = offset;
  const read = receipt.atoms_read_chars;
  return Number.isSafeInteger(start) && start >= 0 && stored === partialAtomSourceHash(version,true,start)
    && receipt.atoms_window_hash === version && typeof read === 'number' && Number.isSafeInteger(read)
    && Number.isSafeInteger(from) && Number.isSafeInteger(to) && start <= from && from < to
    && to <= read && read <= row.original.length && row.original.slice(from,to) === row.meta.source_quote
    && atomTextHash16(row.original.slice(0,read)) === receipt.atoms_read_prefix_hash;
}

async function recheckChangedProof(row: Evidence, sourceId: string): Promise<boolean> {
  const proof = row.proof;
  if (!proof || proof.sourceId !== sourceId || proof.pageId !== row.origin_id
    || !proof.chunkHash || !proof.bodyHash || !/^[a-f0-9]{64}$/.test(proof.bodyHash)
    || proof.bodyHash === hash(row.original)) return false;
  const line = row.body.split('\n').find(value => hash(value) === proof.line);
  const citation = '[Source: ' + row.origin + ']';
  if (!line || !line.endsWith(citation)) return false;
  const statement = line.slice(0,-citation.length).replace(/^\s*[-*]\s+/,'').trim();
  if (statement.length < 8 || statement.includes('[Source:')) return false;
  const { splitEntityCaptureCandidate } = await import('../cycle/capture-entities.ts');
  const chunks = splitEntityCaptureCandidate({ slug:row.origin, sourceId, title:row.origin, body:row.original });
  return chunks.some(({chunkBody}) => hash(chunkBody) === proof.chunkHash && chunkBody.split('\n').some(text=>text.trim()===statement));
}

function verifiedPair(row:Evidence, sourceId:string):LinkBatchInput[] {
  const atom = row.type==='atom';
  let context='';
  if(atom) {
    const quote=row.meta.source_quote;
    if(row.meta.dream_generated!==true || row.meta.source_quote_verified!==true
      || typeof quote!=='string' || !quote.trim() || !row.original.includes(quote)
      || !row.original_hash || (row.meta.source_hash!==row.original_hash.slice(0,16) && !matchesWindow(row))) return [];
  } else {
    const proof=row.proof;
    if(!proof || proof.sourceId!==sourceId || proof.pageId!==row.origin_id || proof.bodyHash!==hash(row.original)) return [];
    const line=row.body.split('\n').find(line=>line.trim() && hash(line)===proof.line);
    if(!line) return [];
    context=line;
  }
  const common={
    from_source_id:sourceId,to_source_id:sourceId,origin_source_id:sourceId,
    origin_slug:atom?row.slug:row.origin,link_source:atom?'frontmatter':'manual',
    origin_field:atom?'source_slug':'ingest:'+sourceId+':'+row.proof!.bodyHash,context,
  };
  return [
    {...common,from_slug:row.slug,to_slug:row.origin,link_type:atom?'derives_from':'mentions'},
    {...common,from_slug:row.origin,to_slug:row.slug,link_type:atom?'evidence_of':'mentions'},
  ];
}

export async function repairVerifiedOrigins(engine:BrainEngine, sourceId:string, options:{
  deadlineAtMs?:number; onPending?:(count:number)=>void;
  entitySlugs?: readonly string[];
  allow?:ReadonlySet<string>; signal?:AbortSignal; yieldDuringPhase?:()=>Promise<void>;
}={}):Promise<number> {
  if(options.entitySlugs?.length===0)return 0;
  const entityScope=options.entitySlugs && new Set(options.entitySlugs);
  const candidates=await engine.executeRaw<{id:string}>(`
    SELECT p.id::text AS id FROM pages p JOIN sources s ON s.id=p.source_id AND NOT s.archived
    WHERE p.source_id=$1 AND p.deleted_at IS NULL
      AND ($2::text[] IS NULL OR (p.type<>'atom' AND p.slug=ANY($2::text[])))
      AND ((p.type='atom' AND p.frontmatter ? 'source_slug') OR
        (p.type IN ('project','person','company','organization','concept') AND p.frontmatter ? 'pmbrain_ingest_provenance'))
      AND NOT EXISTS (SELECT 1 FROM links l WHERE l.from_page_id=p.id)
      AND NOT EXISTS (SELECT 1 FROM links l WHERE l.to_page_id=p.id)
    ORDER BY p.id`,[sourceId,options.entitySlugs??null]);
  const allowedIds=options.allow && new Set(Array.from(options.allow,key=>key.split(':')[0]));
  const selected=allowedIds ? candidates.filter(row=>allowedIds.has(row.id)) : candidates;
  let created=0;
  for(let i=0;i<selected.length;i+=24) {
    options.signal?.throwIfAborted();
    if (Date.now() >= (options.deadlineAtMs ?? Infinity)) {
      options.onPending?.(selected.length-i);
      break;
    }
    const ids=selected.slice(i,i+24).map(row=>row.id);
    created+=await engine.transaction(async tx=>{
      const rows=await tx.executeRaw<Evidence>(`
        SELECT p.id::text AS id,p.slug,p.type,p.compiled_truth AS body,p.frontmatter AS meta,
          o.id::text AS origin_id,o.slug AS origin,o.compiled_truth AS original,o.content_hash AS original_hash,o.frontmatter AS original_meta,rec.proof
        FROM pages p JOIN sources s ON s.id=p.source_id AND NOT s.archived
        LEFT JOIN LATERAL jsonb_array_elements(CASE WHEN p.type<>'atom' AND jsonb_typeof(p.frontmatter->'pmbrain_ingest_provenance')='array'
          THEN p.frontmatter->'pmbrain_ingest_provenance' ELSE '[]'::jsonb END) AS rec(proof) ON true
        JOIN LATERAL (
          SELECT id,slug,compiled_truth,content_hash,frontmatter FROM pages original
          WHERE original.source_id=p.source_id AND original.id<>p.id AND original.deleted_at IS NULL
            AND original.slug=CASE WHEN p.type='atom' THEN p.frontmatter->>'source_slug' ELSE rec.proof->>'slug' END
          LIMIT 1 FOR SHARE
        ) o ON true
        WHERE p.source_id=$1 AND p.id=ANY($2::bigint[]) AND p.deleted_at IS NULL
          AND p.type IN ('atom','project','person','company','organization','concept')
          AND COALESCE(p.frontmatter->>'private','false')<>'true' AND COALESCE(o.frontmatter->>'private','false')<>'true'
          AND COALESCE(p.frontmatter->>'visibility','world')<>'private' AND COALESCE(o.frontmatter->>'visibility','world')<>'private'
          AND NOT EXISTS (SELECT 1 FROM links l WHERE l.from_page_id=p.id)
          AND NOT EXISTS (SELECT 1 FROM links l WHERE l.to_page_id=p.id)
        ORDER BY p.id,o.id FOR UPDATE OF p FOR SHARE OF s`,[sourceId,ids]);
      const pairs=new Map<string,LinkBatchInput[]>();
      for(const row of rows) {
        const key=row.id+':'+row.origin_id;
        if((options.allow && !options.allow.has(key)) || pairs.has(key))continue;
        if (entityScope && (!entityScope.has(row.slug) || row.type==='atom' || !row.proof ||
          !row.body.split('\n').some(line=>line.endsWith('[Source: '+row.origin+']') && hash(line)===row.proof?.line))) continue;
        if (!options.entitySlugs && !options.allow && row.proof && await recheckChangedProof(row,sourceId)) {
          const bodyHash = hash(row.original);
          const changed = await tx.executeRaw(`UPDATE pages p SET frontmatter=jsonb_set(p.frontmatter,'{pmbrain_ingest_provenance}',
            (SELECT jsonb_agg(CASE WHEN item=$2::text::jsonb THEN item || jsonb_build_object('bodyHash',$3::text)
              ELSE item END ORDER BY pos) FROM jsonb_array_elements(p.frontmatter->'pmbrain_ingest_provenance')
              WITH ORDINALITY AS entries(item,pos)))
            WHERE id=$1 AND source_id=$4 AND frontmatter->'pmbrain_ingest_provenance' @> jsonb_build_array($2::text::jsonb)
            RETURNING id`, [row.id,JSON.stringify(row.proof),bodyHash,sourceId]);
          if (!changed.length) continue;
          row.proof.bodyHash=bodyHash;
        }
        const pair=verifiedPair(row,sourceId);
        if(pair.length)pairs.set(key,pair);
      }
      options.signal?.throwIfAborted();
      const links=[...pairs.values()].flat();
      return links.length?tx.addLinksBatch(links,{auditSite:'extract.links_db'}):0;
    });
    await options.yieldDuringPhase?.();
  }
  return created;
}

export async function readHistoryCoverage(engine:BrainEngine, sourceId:string) {
  const { MENTION_EXTRACTOR_VERSION } = await import('../mentions/pass.ts');
  const { IMAGE_OCR_ENABLED_KEY,imageOcrSwitchOn } = await import('./image-ocr-policy.ts');
  const [row] = await engine.executeRaw<{history_notes:number;note_mentions_due:number;history_images:number;image_ocr_pending:number}>(`
    WITH inactive AS MATERIALIZED (
      SELECT id FROM pages WHERE deleted_at IS NOT NULL OR source_id NOT IN (SELECT id FROM sources WHERE NOT archived)
    ), edges AS MATERIALIZED (
      SELECT from_page_id,to_page_id FROM links WHERE from_page_id<>to_page_id
        AND from_page_id NOT IN (SELECT id FROM inactive) AND to_page_id NOT IN (SELECT id FROM inactive)
    )
    SELECT count(*) FILTER(WHERE p.type='note')::int AS history_notes,
      count(*) FILTER(WHERE p.type='note' AND length(trim(p.compiled_truth))>0
        AND (m.mention_revision IS DISTINCT FROM p.knowledge_revision OR m.mention_version IS DISTINCT FROM $2))::int AS note_mentions_due,
      count(*) FILTER(WHERE p.type='image')::int AS history_images,
      count(*) FILTER(WHERE p.type='image' AND (p.frontmatter->'ocr_receipt'->>'status' IS DISTINCT FROM 'complete'
        OR p.frontmatter->>'document_ocr_deferred'='true'))::int AS image_ocr_pending
    FROM pages p LEFT JOIN page_mention_state m ON m.page_id=p.id
    WHERE p.source_id=$1 AND p.type IN ('note','image') AND p.id NOT IN (SELECT id FROM inactive)
      AND COALESCE(p.frontmatter->>'private','false')<>'true' AND COALESCE(p.frontmatter->>'visibility','world')<>'private'
      AND p.id NOT IN (SELECT from_page_id FROM edges) AND p.id NOT IN (SELECT to_page_id FROM edges)`,
    [sourceId,MENTION_EXTRACTOR_VERSION]);
  return {...row,image_ocr_disabled:row.image_ocr_pending>0 && !imageOcrSwitchOn(await engine.getConfig(IMAGE_OCR_ENABLED_KEY)) ? 1 : 0};
}
