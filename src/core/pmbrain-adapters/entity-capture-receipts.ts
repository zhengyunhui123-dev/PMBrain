import { currentMemoryPageSql } from './memory-projections.ts';
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { finalizeEntityIngest,type EntityIngestContext } from './entity-ingest-workflow.ts';
import { UnrecoverableError } from '../minions/types.ts';
import { parseLlmJson } from '../llm-json.ts';

export type CaptureOrigin = Pick<EntityIngestContext,'sourceId'|'slug'|'pageId'|'sourceIncarnation'|'chunkBody'> & {body?:string;bodyHash?:string};
type EntityReference={slug:string;sourceId:string};
interface EntityProof extends EntityReference {id:number;title:string;type:string;aliases:string;revision:string;lines:string[]}
export interface CaptureReceipt {result?:string;ingest_entities?:EntityReference[];capture_proof?:EntityProof[];graph_reconciled?:boolean}
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const aliases=(value:unknown)=>JSON.stringify(Array.isArray(value)?[...value].sort():[]);

export function quickCaptureReceipt(receipt:CaptureReceipt,sourceId:string):CaptureReceipt|null{
  if(!Array.isArray(receipt.capture_proof)||typeof receipt.result!=='string')return null;
  const parsed=parseLlmJson<{entities:unknown;relations:unknown;no_entities?:boolean}>(receipt.result);
  if(!parsed||!Array.isArray(parsed.entities)||!parsed.entities.every(ref=>typeof ref==='string')||!Array.isArray(parsed.relations))return null;
  const proofs=receipt.capture_proof;
  const resolve=(reference:string)=>{
    const at=reference.indexOf(':'),slug=at<0?reference:reference.slice(at+1),source=at<0?null:reference.slice(0,at);
    const matches=proofs.filter(proof=>proof.slug===slug&&(!source||proof.sourceId===source));
    return matches.find(proof=>proof.sourceId===sourceId)??matches.find(proof=>proof.sourceId==='default');
  };
  const resolved=parsed.entities.map(reference=>({reference,proof:resolve(reference)}));
  if(resolved.some(item=>!item.proof)||proofs.some(proof=>!resolved.some(item=>item.proof===proof)))return null;
  const allowed=resolved.filter(item=>['person','company','organization','project'].includes(item.proof!.type));
  const selected=new Set(allowed.map(item=>`${item.proof!.sourceId}:${item.proof!.slug}`));
  const relations=parsed.relations.filter(relation=>{
    if(!relation||typeof relation!=='object')return false;
    const value=relation as {from?:unknown;to?:unknown};
    if(typeof value.from!=='string'||typeof value.to!=='string')return false;
    const from=resolve(value.from),to=resolve(value.to);
    return !!from&&!!to&&selected.has(`${from.sourceId}:${from.slug}`)&&selected.has(`${to.sourceId}:${to.slug}`);
  });
  return {...receipt,result:JSON.stringify({entities:allowed.map(item=>item.reference),relations,...(allowed.length?{}:{no_entities:true})}),
    ingest_entities:allowed.map(item=>({slug:item.proof!.slug,sourceId:item.proof!.sourceId})),capture_proof:proofs.filter(proof=>selected.has(`${proof.sourceId}:${proof.slug}`))};
}

type ProofRow = {
  id: number; source_id: string; slug: string; title: string; type: string; revision: string;
  aliases: unknown; provenance: unknown;
};

export async function captureReceiptProof(engine: BrainEngine, context: EntityIngestContext, entities: EntityReference[]): Promise<EntityProof[]> {
  if (!entities.length) return [];
  const targets = await engine.executeRaw<ProofRow>(
    `SELECT p.id,p.source_id,p.slug,p.title,p.type,p.knowledge_revision::text AS revision,
            p.frontmatter->'aliases' AS aliases,p.frontmatter->'pmbrain_ingest_provenance' AS provenance
       FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS requested(source_id,slug,ord)
       JOIN pages p ON p.source_id=requested.source_id AND p.slug=requested.slug
      WHERE p.deleted_at IS NULL ${entities.some(row=>row.slug.startsWith('conversations/pmbrain/')) ? `AND ${currentMemoryPageSql('p')}` : ''}
      ORDER BY requested.ord`, [entities.map(row=>row.sourceId),entities.map(row=>row.slug)]);
  if (targets.length !== entities.length) throw new Error('实体识别回执目标已改变');
  const chunkHash = hash(context.chunkBody);
  return targets.map((page, index) => {
    const rows = Array.isArray(page.provenance) ? page.provenance as Record<string,unknown>[] : [];
    return { ...entities[index], id:page.id, title:page.title, type:page.type, aliases:aliases(page.aliases), revision:page.revision,
      lines:rows.filter(record=>record.sourceId===context.sourceId && record.slug===context.slug && record.pageId===String(context.pageId)
        && record.chunkHash===chunkHash).map(record=>String(record.line)) };
  });
}

export async function reuseCaptureReceipt(engine:BrainEngine,context:EntityIngestContext,receipt:CaptureReceipt,duplicateOf?:CaptureOrigin):Promise<{entities:EntityReference[];links:number;rebound:boolean;unresolved?:unknown[]}|null>{
  if(!Array.isArray(receipt.capture_proof))return null;
  if(duplicateOf&&(typeof receipt.result!=='string'||duplicateOf.sourceId!==context.sourceId||duplicateOf.chunkBody!==context.chunkBody))return null;
  try{
    return await engine.transaction(async tx=>{
      let rebound=false;
      const [source]=await tx.executeRaw<{id:number;body:string;incarnation:string}>(`SELECT p.id,p.compiled_truth AS body,s.incarnation::text incarnation
        FROM pages p JOIN sources s ON s.id=p.source_id WHERE p.slug=$1 AND p.source_id=$2 AND p.deleted_at IS NULL AND NOT s.archived FOR SHARE OF p,s`,[context.slug,context.sourceId]);
      if(!source||source.id!==context.pageId||source.body!==context.body||source.incarnation!==context.sourceIncarnation)throw new Error('实体识别原文身份或内容已改变');
      const originalHash=duplicateOf && (duplicateOf.bodyHash??(typeof duplicateOf.body==='string'?hash(duplicateOf.body):undefined));
      if(duplicateOf){
        const [original]=await tx.executeRaw<{id:number;body:string;incarnation:string}>(`SELECT p.id,p.compiled_truth AS body,s.incarnation::text incarnation
          FROM pages p JOIN sources s ON s.id=p.source_id WHERE p.slug=$1 AND p.source_id=$2 AND p.deleted_at IS NULL AND NOT s.archived FOR SHARE OF p,s`,[duplicateOf.slug,duplicateOf.sourceId]);
        if(!original||original.id!==duplicateOf.pageId||hash(original.body)!==originalHash||original.incarnation!==duplicateOf.sourceIncarnation)throw new UnrecoverableError('cached original document changed');
      }
      const proofs = receipt.capture_proof!;
      if (proofs.some(proof => ![context.sourceId,'default'].includes(proof.sourceId))) throw new Error('实体识别回执越过 Source 边界');
      const chunkHash = hash(context.chunkBody);
      const bodyHash = hash(context.body);

      const grouped = new Map<number, EntityProof[]>();
      for (const proof of proofs) {
        const group = grouped.get(proof.id) ?? [];
        group.push(proof);
        grouped.set(proof.id, group);
      }
      const ordered = [...grouped.keys()].sort((a,b) => a-b);
      const batchSize = 16;
      for (let start = 0; start < ordered.length; start += batchSize) {
        const ids = ordered.slice(start, start + batchSize);
        const batch = ids.flatMap(id => grouped.get(id)!);
        const withLines = batch.filter(proof => proof.lines.length).map(proof => proof.id);
        const locked = await tx.executeRaw<Omit<ProofRow,'aliases'|'provenance'> & {
          frontmatter: Record<string,unknown>; compiled_truth: string; timeline: string;
        }>(`SELECT p.id,p.source_id,p.slug,p.title,p.type,p.knowledge_revision::text AS revision,
            CASE WHEN p.id=ANY($2::int[]) THEN p.frontmatter ELSE jsonb_build_object('aliases', p.frontmatter->'aliases') END AS frontmatter,
            CASE WHEN p.id=ANY($2::int[]) THEN p.compiled_truth END AS compiled_truth,
            CASE WHEN p.id=ANY($2::int[]) THEN p.timeline END AS timeline
          FROM pages p WHERE p.id=ANY($1::int[]) AND p.source_id=ANY($3::text[]) AND p.deleted_at IS NULL
            ${batch.some(row=>row.slug.startsWith('conversations/pmbrain/')) ? `AND ${currentMemoryPageSql('p')}` : ''}
          ORDER BY p.id FOR UPDATE OF p`,[ids,withLines,[context.sourceId,'default']]);
        const pages = new Map(locked.map(row => [row.id,row]));
        for (const proof of batch) {
          const page = pages.get(proof.id);
          if (!page || page.source_id!==proof.sourceId || page.slug!==proof.slug || page.title!==proof.title || page.type!==proof.type || aliases(page.frontmatter.aliases)!==proof.aliases) throw new UnrecoverableError('cached entity identity changed');
          if (!proof.lines.length) {
            if (page.revision!==proof.revision) throw new UnrecoverableError('cached entity revision changed');
            continue;
          }
          const lines=new Set(`${page.compiled_truth}\n${page.timeline}`.split('\n').map(hash));
          if(proof.lines.some(line=>!lines.has(line)))throw new UnrecoverableError('cached entity facts changed');
          const records=Array.isArray(page.frontmatter.pmbrain_ingest_provenance)?page.frontmatter.pmbrain_ingest_provenance as Array<Record<string,unknown>>:[];
          const next=records.map(record=>proof.lines.includes(String(record.line))&&record.sourceId===context.sourceId&&record.slug===context.slug&&record.pageId===String(context.pageId)&&record.chunkHash===chunkHash
            ? {...record,bodyHash}:record);
          if(duplicateOf)for(const record of records){
            if(!proof.lines.includes(String(record.line))||record.sourceId!==duplicateOf.sourceId||record.slug!==duplicateOf.slug||record.pageId!==String(duplicateOf.pageId)||record.bodyHash!==originalHash||record.chunkHash!==chunkHash)continue;
            if(!next.some(item=>item.line===record.line&&item.sourceId===context.sourceId&&item.slug===context.slug&&item.pageId===String(context.pageId)&&item.chunkHash===chunkHash))next.push({...record,sourceId:context.sourceId,slug:context.slug,pageId:String(context.pageId),bodyHash,chunkHash});
          }
          if(JSON.stringify(next)!==JSON.stringify(records)){
            await tx.putPage(page.slug,{type:page.type,title:page.title,compiled_truth:page.compiled_truth,timeline:page.timeline,frontmatter:{...page.frontmatter,pmbrain_ingest_provenance:next}},{sourceId:proof.sourceId});
            page.frontmatter={...page.frontmatter,pmbrain_ingest_provenance:next};
            rebound=true;
          }
        }
      }
      if(typeof receipt.result!=='string')return {entities:receipt.ingest_entities??[],links:0,rebound};
      const result=await finalizeEntityIngest(tx,context,receipt.result);
      return {entities:result.entities,links:result.linksCreated,rebound,unresolved:result.unresolved};
    });
  }catch(error){if(error instanceof UnrecoverableError)return null;throw error;}
}
