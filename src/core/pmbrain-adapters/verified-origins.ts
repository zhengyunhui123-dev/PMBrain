import { planCaptureBodies } from './entity-capture-plan.ts';
import { createHash } from 'node:crypto';
import { atomTextHash16, partialAtomSourceHash } from '../cycle/extract-atoms-window.ts';
import type { BrainEngine, LinkBatchInput } from '../engine.ts';

const hash = (value:string) => createHash('sha256').update(value).digest('hex');

type Target = {
  id:string;slug:string;type:string;meta:Record<string,unknown>;
  lines:Map<string,string>;
};

type Source = {
  origin_id:string;origin:string;original_hash:string;original_meta:Record<string,unknown>;
  digest:string;
};

type Evidence = Target & Source & {
  original:string;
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

function indexChunks(body:string){
  const chunks=new Map<string,{start:number;length:number}>();
  for(const part of planCaptureBodies(body,[]))chunks.set(hash(part.body),{start:part.start,length:part.body.length});
  return chunks;
}

function recheckChangedProof(row: Evidence, sourceId: string, chunks:()=>ReturnType<typeof indexChunks>): boolean {
  const proof = row.proof;
  if (!proof || proof.sourceId !== sourceId || proof.pageId !== row.origin_id
    || !proof.chunkHash || !proof.bodyHash || !/^[a-f0-9]{64}$/.test(proof.bodyHash)
    || proof.bodyHash === row.digest) return false;
  const line = row.lines.get(proof.line??'');
  const citation = '[Source: ' + row.origin + ']';
  if (!line || !line.endsWith(citation)) return false;
  const statement = line.slice(0,-citation.length).replace(/^\s*[-*]\s+/,'').trim();
  if (statement.length < 8 || statement.includes('[Source:')) return false;
  const chunk=chunks().get(proof.chunkHash);
  return !!chunk&&row.original.slice(chunk.start,chunk.start+chunk.length).split('\n').some(text=>text.trim()===statement);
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
    if(!proof || proof.sourceId!==sourceId || proof.pageId!==row.origin_id || proof.bodyHash!==row.digest) return [];
    const line=row.lines.get(proof.line??'');
    if(!line?.trim()) return [];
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
      const targets=await tx.executeRaw<Omit<Target,'lines'> & {body:string}>(`
        SELECT p.id::text AS id,p.slug,p.type,
          CASE WHEN p.type='atom' THEN '' ELSE p.compiled_truth END AS body,
          CASE WHEN p.type='atom' THEN p.frontmatter ELSE jsonb_build_object(
            'pmbrain_ingest_provenance',p.frontmatter->'pmbrain_ingest_provenance') END AS meta
        FROM pages p JOIN sources s ON s.id=p.source_id AND NOT s.archived
        WHERE p.source_id=$1 AND p.id=ANY($2::bigint[]) AND p.deleted_at IS NULL
          AND p.type IN ('atom','project','person','company','organization','concept')
          AND COALESCE(p.frontmatter->>'private','false')<>'true'
          AND COALESCE(p.frontmatter->>'visibility','world')<>'private'
          AND NOT EXISTS (SELECT 1 FROM links l WHERE l.from_page_id=p.id)
          AND NOT EXISTS (SELECT 1 FROM links l WHERE l.to_page_id=p.id)
        ORDER BY p.id FOR UPDATE OF p FOR SHARE OF s`,[sourceId,ids]);
      const byOrigin=new Map<string,Array<{target:Target;proof:Evidence['proof']}>>();
      for(const {body,...page} of targets){
        if(entityScope&&(!entityScope.has(page.slug)||page.type==='atom'))continue;
        const target:Target={...page,lines:new Map()};
        const records=page.meta.pmbrain_ingest_provenance;
        const proofs=page.type==='atom'?[null]:Array.isArray(records)?records:[];
        if(page.type!=='atom'){
          const wanted=new Set(proofs.map(proof=>proof?.line));
          for(const line of body.split('\n')){
            const digest=hash(line);
            if(wanted.has(digest))target.lines.set(digest,line);
          }
        }
        for(const proof of proofs){
          const slug=page.type==='atom'?page.meta.source_slug:proof?.slug;
          if(typeof slug!=='string'||slug===page.slug)continue;
          if(page.type!=='atom'&&(proof.sourceId!==sourceId||!target.lines.has(proof.line)))continue;
          if(entityScope&&!target.lines.get(proof.line)?.endsWith('[Source: '+slug+']'))continue;
          const entries=byOrigin.get(slug)??[];
          entries.push({target,proof});
          byOrigin.set(slug,entries);
        }
      }
      const pairs=new Map<string,LinkBatchInput[]>();
      const slugs=[...byOrigin.keys()].sort();
      for(let start=0;start<slugs.length;start+=64){
        options.signal?.throwIfAborted();
        const sources=await tx.executeRaw<Source>(`
          SELECT id::text AS origin_id,slug AS origin,content_hash AS original_hash,
            encode(sha256(convert_to(coalesce(compiled_truth,''),'UTF8')),'hex') AS digest,
            jsonb_build_object('atoms_read_chars',frontmatter->'atoms_read_chars',
              'atoms_window_hash',frontmatter->'atoms_window_hash',
              'atoms_read_prefix_hash',frontmatter->'atoms_read_prefix_hash') AS original_meta
          FROM pages WHERE source_id=$1 AND slug=ANY($2::text[]) AND deleted_at IS NULL
            AND COALESCE(frontmatter->>'private','false')<>'true'
            AND COALESCE(frontmatter->>'visibility','world')<>'private'
          ORDER BY id FOR SHARE`,[sourceId,slugs.slice(start,start+64)]);
        for(const source of sources){
          let original:string|undefined;
          let chunks:ReturnType<typeof indexChunks>|undefined;
          for(const {target,proof} of byOrigin.get(source.origin)!){
            const key=target.id+':'+source.origin_id;
            if((options.allow&&!options.allow.has(key))||pairs.has(key))continue;
            if(proof&&proof.pageId!==source.origin_id)continue;
            if(!proof||proof.bodyHash!==source.digest){
              if(proof&&(entityScope||options.allow||!proof.chunkHash))continue;
              if(original===undefined){
                const [page]=await tx.executeRaw<{body:string}>('SELECT compiled_truth AS body FROM pages WHERE id=$1 AND source_id=$2',[source.origin_id,sourceId]);
                if(!page)continue;
                original=page.body;
              }
            }
            const row:Evidence={...target,...source,proof,original:original??''};
            if (!options.entitySlugs && !options.allow && row.proof && recheckChangedProof(row,sourceId,()=>chunks??=indexChunks(row.original))) {
              const bodyHash = row.digest;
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
        }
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
    SELECT count(*) FILTER(WHERE p.type='note')::int AS history_notes,
      count(*) FILTER(WHERE p.type='note' AND length(trim(p.compiled_truth))>0
        AND (m.mention_revision IS DISTINCT FROM p.knowledge_revision OR m.mention_version IS DISTINCT FROM $2))::int AS note_mentions_due,
      count(*) FILTER(WHERE p.type='image')::int AS history_images,
      count(*) FILTER(WHERE p.type='image' AND (p.frontmatter->'ocr_receipt'->>'status' IS DISTINCT FROM 'complete'
        OR p.frontmatter->>'document_ocr_deferred'='true'))::int AS image_ocr_pending
    FROM pages p JOIN sources s ON s.id=p.source_id AND NOT s.archived LEFT JOIN page_mention_state m ON m.page_id=p.id
    WHERE p.source_id=$1 AND p.type IN ('note','image') AND p.deleted_at IS NULL
      AND COALESCE(p.frontmatter->>'private','false')<>'true' AND COALESCE(p.frontmatter->>'visibility','world')<>'private'
      AND NOT EXISTS (
        SELECT 1 FROM links l JOIN pages other ON other.id=l.to_page_id AND other.deleted_at IS NULL
        JOIN sources os ON os.id=other.source_id AND NOT os.archived
        WHERE l.from_page_id=p.id AND l.to_page_id<>p.id)
      AND NOT EXISTS (
        SELECT 1 FROM links l JOIN pages other ON other.id=l.from_page_id AND other.deleted_at IS NULL
        JOIN sources os ON os.id=other.source_id AND NOT os.archived
        WHERE l.to_page_id=p.id AND l.from_page_id<>p.id)`,
    [sourceId,MENTION_EXTRACTOR_VERSION]);
  return {...row,image_ocr_disabled:row.image_ocr_pending>0 && !imageOcrSwitchOn(await engine.getConfig(IMAGE_OCR_ENABLED_KEY)) ? 1 : 0};
}
