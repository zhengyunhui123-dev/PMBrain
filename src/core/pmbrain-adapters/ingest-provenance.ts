import {createHash} from 'node:crypto';
import type {BrainEngine,LinkBatchInput} from '../engine.ts';
import {parseMarkdown,serializeMarkdown} from '../markdown.ts';
import type {EntityIngestContext} from './entity-ingest-workflow.ts';
import matter from 'gray-matter';

interface Provenance {line:string;sourceId:string;slug:string;pageId:string;bodyHash:string;chunkHash?:string}
const key='pmbrain_ingest_provenance';
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
function records(frontmatter:Record<string,unknown>):Provenance[]{
  const value=frontmatter[key];
  return Array.isArray(value)?value.filter((x):x is Provenance=>!!x&&['line','sourceId','slug','pageId','bodyHash'].every(field=>typeof x[field]==='string')):[];
}

export function ingestMentionOrigin(frontmatter:Record<string,unknown>,body:string,offset:number):Partial<LinkBatchInput>{
  const start=body.lastIndexOf('\n',Math.max(0,offset-1))+1,end=body.indexOf('\n',offset);
  const line=body.slice(start,end<0?body.length:end),lineHash=hash(line),record=records(frontmatter).find(value=>value.line===lineHash);
  return record?{origin_slug:record.slug,origin_source_id:record.sourceId,origin_field:`ingest_ner:${record.sourceId}:${record.bodyHash}`} : {};
}

function splitState(body:string):{facts:string;states:string[]}{
  const facts:string[]=[],states:string[]=[];let current:string[]|null=null;
  for(const line of body.split('\n')){
    if(/^##\s+(?:State|当前状态)(?:\s*[（(][^）)]*[）)])?\s*$/i.test(line)){
      if(current)states.push(current.join('\n'));current=[line];continue;
    }
    if(current&&/^#{1,2}\s/.test(line)){states.push(current.join('\n'));current=null;}
    if(current)current.push(line);else facts.push(line);
  }
  if(current)states.push(current.join('\n'));
  return {facts:facts.join('\n'),states};
}

function citationFact(line:string):string|null{
  if(!/\[Source:\s*[^\]\r\n]+\]/i.test(line))return null;
  return line.replace(/\[Source:\s*[^\]\r\n]+\]/gi,'').trim()||null;
}

function preserveExisting(existing:{compiled_truth:string;timeline:string}|null,body:string,timeline:string,deduplicateFacts=false):{body:string;timeline:string}{
  if(!existing)return {body,timeline};
  const old=splitState(existing.compiled_truth),current=splitState(body);
  const knownLines=new Set(old.facts.split('\n').map(line=>line.trim()).filter(Boolean));
  const knownFacts=new Set(deduplicateFacts?old.facts.split('\n').map(citationFact).filter((fact):fact is string=>!!fact):[]);
  const additions=current.facts.split(/\n\s*\n/).map(block=>block.trim())
    .filter(block=>block&&!/^#{1,6}[^\n]*$/.test(block)&&!old.facts.includes(block))
    .map(block=>block.split('\n').filter(line=>!knownLines.has(line.trim())&&(!citationFact(line)||!knownFacts.has(citationFact(line)!))).join('\n').trim()).filter(Boolean);
  const facts=[old.facts.trim(),...new Set(additions)].filter(Boolean).join('\n\n');
  const state=current.states.at(-1)??old.states.at(-1);
  const priorTimeline=existing.timeline.trim(),knownTimeline=new Set(priorTimeline.split('\n').map(line=>line.trim()));
  const timelineDelta=timeline.split('\n').filter(line=>!line.trim()||!knownTimeline.has(line.trim())).join('\n').trim();
  return {body:[facts,state?.trim()].filter(Boolean).join('\n\n'),timeline:[priorTimeline,timelineDelta].filter(Boolean).join('\n\n')};
}

function orderedMetadata(value:unknown):unknown{
  if(Array.isArray(value))return value.map(orderedMetadata);
  if(value&&typeof value==='object'&&!(value instanceof Date))return Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>[key,orderedMetadata(item)]));
  return value;
}

export async function annotateIngestContent(engine:BrainEngine,context:EntityIngestContext,reference:string,content:string):Promise<string>{
  const at=reference.indexOf(':'),sourceId=at<0?context.sourceId:reference.slice(0,at),slug=at<0?reference:reference.slice(at+1);
  const existing=await engine.getPage(slug,{sourceId});
  const [origin]=await engine.executeRaw<{id:string}>('SELECT id::text id FROM pages WHERE slug=$1 AND source_id=$2 AND deleted_at IS NULL',[context.slug,context.sourceId]);
  if(!origin)throw new Error('ingest source missing before write');
  const parsed=parseMarkdown(content,slug);
  const metadata=matter(content).data;
  const preserved=preserveExisting(existing,parsed.compiled_truth,parsed.timeline,!!context.quickEntitiesOnly);
  const previous=records(existing?.frontmatter??{});
  const lines=`${preserved.body}\n${preserved.timeline}`.split('\n');
  const retained=new Set(lines.map(hash));
  const next=previous.filter(record=>retained.has(record.line));
  const ownedLines=new Map<string,Provenance>();
  for(const record of next){
    if(record.sourceId===context.sourceId&&record.slug===context.slug&&record.pageId===origin.id&&!ownedLines.has(record.line))ownedLines.set(record.line,record);
  }
  let bodyHash:string|undefined,chunkHash:string|undefined;
  const incoming=new Set(`${parsed.compiled_truth}\n${parsed.timeline}`.split('\n').map(hash));
  const incomingFacts=new Set(context.quickEntitiesOnly?`${parsed.compiled_truth}\n${parsed.timeline}`.split('\n').filter(line=>line.includes(context.slug)).map(citationFact).filter((fact):fact is string=>!!fact):[]);
  for(const line of lines){
    if(!line.includes(context.slug)&&!(citationFact(line)&&incomingFacts.has(citationFact(line)!)))continue;
    const lineHash=hash(line);
    const owned=ownedLines.get(lineHash);
    bodyHash??=hash(context.body);
    chunkHash??=hash(context.chunkBody);
    if(owned){if((incoming.has(lineHash)||incomingFacts.has(citationFact(line)??''))&&owned.bodyHash!==bodyHash){owned.bodyHash=bodyHash;owned.chunkHash=chunkHash;}continue;}
    const record={line:lineHash,sourceId:context.sourceId,slug:context.slug,pageId:origin.id,bodyHash,chunkHash};
    next.push(record);
    ownedLines.set(lineHash,record);
  }
  const frontmatter:Record<string,unknown>={...existing?.frontmatter,...parsed.frontmatter,[key]:next};
  const aliases=[existing?.frontmatter.aliases,parsed.frontmatter.aliases].flatMap(value=>Array.isArray(value)?value.filter((name):name is string=>typeof name==='string'):[]);
  if(aliases.length)frontmatter.aliases=[...new Set(aliases)];
  if(existing?.frontmatter.private===true)frontmatter.private=true;
  if(existing?.frontmatter.visibility==='private')frontmatter.visibility='private';
  const tags=[...new Set([...(existing?await engine.getTags(slug,{sourceId}):[]),...parsed.tags])];
  const title=String(metadata.title??existing?.title??parsed.title);
  if(existing&&title!==existing.title)frontmatter.aliases=[...new Set([existing.title,...aliases])];
  return serializeMarkdown(orderedMetadata(frontmatter) as Record<string,unknown>,preserved.body,preserved.timeline,{type:(metadata.type??existing?.type??parsed.type) as typeof parsed.type,title,tags});
}

type IngestPage={compiled_truth:string|null;timeline?:string|null;frontmatter?:Record<string,unknown>};
type ActiveContent={compiled_truth:string;timeline:string;origins:Array<{slug:string;sourceId:string;revision:string}>};

export async function activeIngestContent(engine:Pick<BrainEngine,'executeRaw'>,page:IngestPage):Promise<ActiveContent>{
  return (await activeIngestBatch(engine,[page]))[0]!;
}

export async function activeIngestBatch(engine:Pick<BrainEngine,'executeRaw'>,pages:IngestPage[]):Promise<ActiveContent[]>{
  const proofs=pages.map(page=>records(page.frontmatter??{}));
  const ids=[...new Set(proofs.flatMap(list=>list.map(record=>record.pageId)))];
  type Origin={id:string;sourceId:string;slug:string;revision:string;bodyHash:string};
  const byId=new Map<string,Origin>();
  for(let offset=0;offset<ids.length;offset+=64){
    const rows=await engine.executeRaw<Origin>(`SELECT id::text AS id,source_id AS "sourceId",slug,knowledge_revision::text AS revision,
      encode(sha256(convert_to(coalesce(compiled_truth,''),'UTF8')),'hex') AS "bodyHash"
      FROM pages WHERE id=ANY($1::int[]) AND deleted_at IS NULL`,[ids.slice(offset,offset+64)]);
    for(const row of rows)byId.set(row.id,row);
  }
  return pages.map((page,index)=>{
    const provenance=proofs[index]!;
    if(!provenance.length)return {compiled_truth:page.compiled_truth??'',timeline:page.timeline??'',origins:[]};
    const invalid=new Set<string>(),valid=new Set<string>();
    const origins=new Map<string,{slug:string;sourceId:string;revision:string}>();
    for(const record of provenance){
      const origin=byId.get(record.pageId);
      if(origin&&origin.sourceId===record.sourceId&&origin.slug===record.slug&&origin.bodyHash===record.bodyHash){
        valid.add(record.line);
        origins.set(origin.id,{slug:origin.slug,sourceId:origin.sourceId,revision:origin.revision});
      }else invalid.add(record.line);
    }
    const filter=(body:string)=>body.split('\n').map(line=>{
      const digest=hash(line);
      return invalid.has(digest)&&!valid.has(digest)?'':line;
    }).join('\n');
    return {compiled_truth:filter(page.compiled_truth??''),timeline:filter(page.timeline??''),origins:[...origins.values()]};
  });
}
