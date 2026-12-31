import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { EntityCaptureCandidate } from '../cycle/capture-entities.ts';
import { captureScopeKey } from './entity-capture-plan.ts';

type Proof = { id: number; revision: string; lines: string[]; title: string; type: string; aliases: string };
type Options = { model: string; contract: string; proofs?: Proof[]; receiptIds?:number[]; unresolved?:unknown[]; onCached?:(page:EntityCaptureCandidate,manifest:Manifest)=>void };
type Metadata = { id: number; source_id: string; slug: string; revision: string; incarnation: string };
type Target = Metadata & { proofs?:Proof[] };
type Manifest = { version: 1; scope: string; revision: string; graph: string; chunks: number; targets: Target[];receiptIds?:number[];unresolved?:unknown[] };
const key = (page: EntityCaptureCandidate) => `dream.entity_capture.manifest.${createHash('sha256').update(JSON.stringify([page.sourceId, page.pageId, page.sourceIncarnation])).digest('hex')}`;
const scope = (page: EntityCaptureCandidate, options: Options) => captureScopeKey({ ...page, ...options,contract:JSON.stringify([options.contract,page.policySignature??null]) });

async function metadata(engine: BrainEngine, ids: number[]): Promise<Map<number, Metadata>> {
  if (!ids.length) return new Map();
  const rows = await engine.executeRaw<Metadata>(`SELECT p.id,p.source_id,p.slug,p.knowledge_revision::text revision,s.incarnation::text incarnation
    FROM pages p JOIN sources s ON s.id=p.source_id WHERE p.id=ANY($1::int[]) AND p.deleted_at IS NULL AND NOT s.archived`, [ids]);
  return new Map(rows.map(row => [row.id, row]));
}

async function graphs(engine: BrainEngine, ids: number[]): Promise<Map<number, string>> {
  const result = new Map<number, string>();
  const unique = [...new Set(ids)];
  for (let offset = 0; offset < unique.length; offset += 200) {
    const rows = await engine.executeRaw<{ page_id: number; signature: string }>(`SELECT page_id,md5(string_agg(signature,',' ORDER BY edge_id,direction)) signature FROM (
      SELECT from_page_id page_id,id edge_id,'from' direction,'from:'||id::text||':'||to_page_id::text||':'||md5(jsonb_build_array(link_type,context,link_source,link_kind,origin_field,origin_page_id,resolution_type)::text) signature FROM links WHERE from_page_id=ANY($1::int[])
      UNION ALL
      SELECT to_page_id page_id,id edge_id,'to' direction,'to:'||id::text||':'||from_page_id::text||':'||md5(jsonb_build_array(link_type,context,link_source,link_kind,origin_field,origin_page_id,resolution_type)::text) signature FROM links WHERE to_page_id=ANY($1::int[])
      UNION ALL
      SELECT origin_page_id page_id,id edge_id,'origin' direction,'origin:'||id::text||':'||from_page_id::text||':'||to_page_id::text||':'||md5(jsonb_build_array(link_type,context,link_source,link_kind,origin_field,origin_page_id,resolution_type)::text) signature FROM links WHERE origin_page_id=ANY($1::int[])
    ) selected GROUP BY page_id`, [unique.slice(offset, offset + 200)]);
    for (const row of rows) result.set(row.page_id, row.signature);
  }
  return result;
}

export async function pendingCaptureCandidates(engine: BrainEngine, pages: EntityCaptureCandidate[], options: Options): Promise<EntityCaptureCandidate[]> {
  const pending: EntityCaptureCandidate[] = [];
  const facts=new Map<number,{revision:string;title:string;type:string;aliases:string;lines:Set<string>;known:Set<string>}>();
  for (let offset = 0; offset < pages.length; offset += 100) {
    const batch = pages.slice(offset, offset + 100);
    const rows = await engine.executeRaw<{ key: string; value: string }>('SELECT key,value FROM config WHERE key=ANY($1::text[])', [batch.map(key)]);
    const manifests = new Map(rows.map(row => [row.key, JSON.parse(row.value) as Manifest]));
    const receiptIds = [...new Set([...manifests.values()].flatMap(manifest => manifest.receiptIds ?? []))];
    const unfinished = receiptIds.length ? await engine.executeRaw<{id:number}>(`SELECT id FROM minion_jobs WHERE id=ANY($1::int[])
      AND (status<>'completed' OR result->>'ingest_verified' IS DISTINCT FROM 'true' OR result->>'graph_reconciled' IS DISTINCT FROM 'true')`, [receiptIds]) : [];
    const unfinishedIds = new Set(unfinished.map(row => row.id));
    const legacyScopes = batch.filter(page => {
      const manifest = manifests.get(key(page));
      return manifest && !Array.isArray(manifest.receiptIds);
    }).map(page => captureScopeKey({ ...page, ...options }));
    const unfinishedLegacy = legacyScopes.length ? await engine.executeRaw<{scope:string}>(`SELECT wanted.scope FROM unnest($1::text[]) wanted(scope) WHERE EXISTS (
      SELECT 1 FROM minion_jobs j WHERE j.status='completed' AND j.result->>'ingest_verified'='true'
      AND j.idempotency_key >= wanted.scope||':0' AND j.idempotency_key < wanted.scope||':g' AND j.idempotency_key LIKE wanted.scope||':%'
      AND j.result->>'graph_reconciled' IS DISTINCT FROM 'true')`, [legacyScopes]) : [];
    const unfinishedLegacyScopes = new Set(unfinishedLegacy.map(row => row.scope));
    const eligible = batch.filter(page => {
      const manifest = manifests.get(key(page));
      if (!page.revision || manifest?.version !== 1 || manifest.revision !== page.revision || manifest.scope !== scope(page, options) || !Array.isArray(manifest.targets) || manifest.receiptIds?.some(id => unfinishedIds.has(id)) || unfinishedLegacyScopes.has(captureScopeKey({ ...page, ...options }))) {
        pending.push(page); return false;
      }
      return true;
    });
    const targets = await metadata(engine, [...new Set(eligible.flatMap(page => manifests.get(key(page))!.targets.map(target => target.id)))]);
    const needed=new Map<number,Set<string>>();
    for(const page of eligible)for(const target of manifests.get(key(page))!.targets){
      const current=targets.get(target.id),saved=facts.get(target.id);
      if(current&&current.revision!==target.revision)for(const proof of target.proofs??[])for(const line of proof.lines){
        if(saved?.revision===current.revision&&saved.known.has(line))continue;
        const lines=needed.get(target.id)??new Set<string>();lines.add(line);needed.set(target.id,lines);
      }
    }
    const changed=[...needed.keys()];
    for(let start=0;start<changed.length;start+=100){
      const ids=changed.slice(start,start+100),wanted=[...new Set(ids.flatMap(id=>[...needed.get(id)!]))];
      const rows=await engine.executeRaw<{id:number;revision:string;title:string;type:string;aliases:string;lines:string[]}>(`SELECT id,knowledge_revision::text revision,title,type,COALESCE(frontmatter->'aliases','[]'::jsonb)::text aliases,
        ARRAY(SELECT encode(sha256(convert_to(line,'UTF8')),'hex') FROM regexp_split_to_table(COALESCE(compiled_truth,'')||chr(10)||COALESCE(timeline,''),chr(10)) line WHERE encode(sha256(convert_to(line,'UTF8')),'hex')=ANY($2::text[])) lines
        FROM pages WHERE id=ANY($1::int[]) AND deleted_at IS NULL`,[ids,wanted]);
      for(const row of rows){
        const aliases=JSON.parse(row.aliases),saved=facts.get(row.id),prior=saved?.revision===row.revision?saved:undefined,wanted=needed.get(row.id)!;
        facts.set(row.id,{...row,aliases:JSON.stringify(Array.isArray(aliases)?aliases.sort():[]),lines:new Set([...(prior?.lines??[]),...row.lines.filter(line=>wanted.has(line))]),known:new Set([...(prior?.known??[]),...wanted])});
      }
    }
    const unchanged = eligible.filter(page => {
      const valid = manifests.get(key(page))!.targets.every(target => {
        const current = targets.get(target.id);
        if(!current||![page.sourceId,'default'].includes(current.source_id)||current.slug!==target.slug||current.source_id!==target.source_id||current.incarnation!==target.incarnation)return false;
        if(current.revision===target.revision)return true;
        const snapshot=facts.get(target.id);
        return snapshot?.revision===current.revision&&!!target.proofs?.length&&target.proofs.every(proof=>proof.lines.length>0&&proof.title===snapshot.title&&proof.type===snapshot.type&&proof.aliases===snapshot.aliases&&proof.lines.every(line=>snapshot.lines.has(line)));
      });
      if (!valid) pending.push(page);
      return valid;
    });
    const signatures = await graphs(engine, unchanged.map(page => Number(page.pageId)));
    for (const page of unchanged) {
      const manifest = manifests.get(key(page))!;
      if ((signatures.get(Number(page.pageId)) ?? '') !== manifest.graph) pending.push(page);
      else options.onCached?.(page,manifest);
    }
  }
  const selected = new Set(pending);
  return pages.filter(page => selected.has(page));
}

export type CaptureManifestEntry = {
  page: EntityCaptureCandidate;
  entities: Array<{slug:string; sourceId:string}>;
  chunks: number;
  options: Options;
};

type PublishControl = {signal?:AbortSignal; yieldDuringPhase?:()=>Promise<void>};
type TargetBody = {id:number; title:string; type:string; compiled_truth:string; timeline:string; frontmatter:Record<string,unknown>};
const refKey = (source:string, slug:string) => JSON.stringify([source,slug]);

async function publishBatch(tx:BrainEngine, entries:CaptureManifestEntry[], signal?:AbortSignal):Promise<number> {
  const sources = await tx.executeRaw<Metadata>(`SELECT p.id,p.slug,p.source_id,p.knowledge_revision::text revision,s.incarnation::text incarnation
    FROM pages p JOIN sources s ON s.id=p.source_id WHERE p.id=ANY($1::int[]) AND p.deleted_at IS NULL AND NOT s.archived
    ORDER BY p.id FOR SHARE OF p,s`,[entries.map(entry=>Number(entry.page.pageId))]);
  const sourceById = new Map(sources.map(row=>[row.id,row]));
  const eligible = entries.filter(({page})=>{
    const row=sourceById.get(Number(page.pageId));
    return row && row.source_id===page.sourceId && row.slug===page.slug && row.revision===page.revision && row.incarnation===page.sourceIncarnation;
  });
  if (!eligible.length) return 0;
  const refs = new Map(eligible.flatMap(item=>item.entities.map(ref=>[refKey(ref.sourceId,ref.slug),ref] as const)));
  const wanted = [...refs.values()];
  const targets = wanted.length ? await tx.executeRaw<Metadata>(`SELECT p.id,p.source_id,p.slug,p.knowledge_revision::text revision,s.incarnation::text incarnation
    FROM unnest($1::text[],$2::text[]) AS wanted(source_id,slug)
    JOIN pages p ON p.source_id=wanted.source_id AND p.slug=wanted.slug JOIN sources s ON s.id=p.source_id
    WHERE p.deleted_at IS NULL AND NOT s.archived ORDER BY p.id FOR SHARE OF p,s`,
    [wanted.map(ref=>ref.sourceId),wanted.map(ref=>ref.slug)]) : [];
  const byRef = new Map(targets.map(row=>[refKey(row.source_id,row.slug),row]));
  const proofIds = new Set<number>();
  for (const item of eligible) if(item.options.proofs) for(const ref of item.entities){
    const target=byRef.get(refKey(ref.sourceId,ref.slug));
    if(target)proofIds.add(target.id);
  }
  const facts = new Map<number,{title:string;type:string;aliases:string;lines:Set<string>}>();
  const ids = [...proofIds];
  for(let offset=0;offset<ids.length;offset+=16){
    signal?.throwIfAborted();
    const rows=await tx.executeRaw<TargetBody>('SELECT id,title,type,compiled_truth,timeline,frontmatter FROM pages WHERE id=ANY($1::int[])',[ids.slice(offset,offset+16)]);
    for(const row of rows) facts.set(row.id,{
      title:row.title,type:row.type,
      aliases:JSON.stringify(Array.isArray(row.frontmatter.aliases)?[...row.frontmatter.aliases].sort():[]),
      lines:new Set(`${row.compiled_truth}\n${row.timeline}`.split('\n').map(line=>createHash('sha256').update(line).digest('hex'))),
    });
  }
  const signatures=await graphs(tx,eligible.map(entry=>Number(entry.page.pageId)));
  const writes=new Map<string,string>();
  for(const {page,entities,chunks,options} of eligible){
    const references=[...new Set(entities.map(ref=>refKey(ref.sourceId,ref.slug)))];
    const verified:Target[]=[];
    for(const reference of references){
      const target=byRef.get(reference);
      if(!target || ![page.sourceId,'default'].includes(target.source_id)) break;
      const proofs=options.proofs?.filter(proof=>proof.id===target.id);
      if(proofs){
        const current=facts.get(target.id);
        if(!current || !proofs.length || proofs.some(proof=>proof.title!==current.title || proof.type!==current.type || proof.aliases!==current.aliases
          || proof.lines.some(line=>!current.lines.has(line)) || (!proof.lines.length && proof.revision!==target.revision))) break;
      }
      verified.push({...target,proofs});
    }
    if(verified.length!==references.length) continue;
    const manifest:Manifest={version:1,scope:scope(page,options),revision:page.revision!,graph:signatures.get(Number(page.pageId))??'',chunks,
      targets:verified,receiptIds:options.receiptIds??[],unresolved:options.unresolved??[]};
    writes.set(key(page),JSON.stringify(manifest));
  }
  signal?.throwIfAborted();
  if(writes.size) await tx.executeRaw(`INSERT INTO config(key,value) SELECT * FROM unnest($1::text[],$2::text[]) ORDER BY 1
    ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`,[[...writes.keys()],[...writes.values()]]);
  return writes.size;
}

export async function publishCaptureManifests(engine:BrainEngine, entries:CaptureManifestEntry[], control:PublishControl={}):Promise<number>{
  let written=0;
  for(let offset=0;offset<entries.length;offset+=32){
    control.signal?.throwIfAborted();
    const batch=entries.slice(offset,offset+32).filter(({page})=>page.revision && page.pageId && page.sourceIncarnation);
    if(batch.length) written+=await engine.transaction(tx=>publishBatch(tx,batch,control.signal));
    if(offset+32<entries.length) await control.yieldDuringPhase?.();
  }
  return written;
}

export async function publishCaptureManifest(engine:BrainEngine,page:EntityCaptureCandidate,entities:CaptureManifestEntry['entities'],chunks:number,options:Options):Promise<void>{
  await publishCaptureManifests(engine,[{page,entities,chunks,options}]);
}
