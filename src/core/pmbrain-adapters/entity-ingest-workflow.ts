import { isValidSourceId } from '../source-id.ts';
import { slugifyPath } from '../sync.ts';
import { loadIngestCandidates } from './entity-identity-decision.ts';
import { currentMemoryPageSql } from './memory-projections.ts';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrainEngine, LinkBatchInput } from '../engine.ts';
import type { ToolDef } from '../minions/types.ts';
import { makeIndexedLinkResolver, loadLinkPageMetadata, type LinkPageMetadata } from '../link-reconciliation.ts';
import { extractPageLinks, loadExtractionPack, inferLinkType } from '../link-extraction.ts';
import { inferLinkTypeFromPack } from '../schema-pack/link-inference.ts';
import { lineGrammarOptions } from '../line-grammar.ts';
import { UnrecoverableError } from '../minions/types.ts';
import type { SubagentHandlerData, SubagentResult } from '../minions/types.ts';
import { legalEntityCore } from '../cycle/entity-capture-budget.ts';

const BLOCKED_LEGAL_CORES = new Set(['系统', '项目', '模型', '平台', '方案', '功能', '问题', '数据', '内容', '工作', '研究', '产品', '用户', '技术', '公司', '大学', '银行', '科技', '信息', '网络', '国际', '中国', '发展', '建设', '投资', '控股', '集团']);
import {annotateIngestContent} from './ingest-provenance.ts';
import matter from 'gray-matter';
import {parseLlmJson} from '../llm-json.ts';
import {defaultMaxOutputTokens} from '../ai/model-compatibility.ts';
import { compileCaptureContract,sourceTimelineDates } from './entity-capture-plan.ts';
import { withCaptureWrite } from './entity-capture-window.ts';
import type { ChatBlock } from '../ai/gateway.ts';
import { captureBatchTool } from './entity-capture-batch.ts';

export interface EntityIngestContext {
  slug: string;
  sourceId: string;
  body: string;
  chunkBody: string;
  acknowledged?:string[];
  turn_entity_refs?:string[];
  compact_contract?:boolean;
  batch_capture?:boolean;
  single_pass?:boolean;
  repair_single_pass?:boolean;
  quickEntitiesOnly?:boolean;
  defer_embedding?:boolean;
  pageId?:number|string;
  sourceIncarnation?:string;
  candidatePages?:LinkPageMetadata[];
  confirmedVariant?:{slug:string;evidence:string};
}
export async function restoreCaptureBody(engine:BrainEngine,value:unknown,active?:EntityIngestContext & {bodyHash:string}){
  const input=value as (Partial<EntityIngestContext> & {bodyHash?:string}) | undefined;
  if(!input || typeof input.body==='string')return;
  const {sourceId,slug,pageId,sourceIncarnation,bodyHash,chunkBody}=input;
  if(!sourceId||!slug||!pageId||!sourceIncarnation||!bodyHash||!chunkBody)throw new UnrecoverableError('实体识别缺少原文凭据');
  if(active && active.sourceId===sourceId && active.slug===slug && active.pageId===pageId &&
    active.sourceIncarnation===sourceIncarnation && active.bodyHash===bodyHash && active.chunkBody===chunkBody){
    input.body=active.body;
    return;
  }
  const [page]=await engine.executeRaw<{body:string}>(`SELECT p.compiled_truth AS body FROM pages p
    JOIN sources s ON s.id=p.source_id WHERE p.source_id=$1 AND p.slug=$2 AND p.id=$3
    AND s.incarnation::text=$4 AND NOT s.archived AND p.deleted_at IS NULL
    AND COALESCE(p.frontmatter->>'private','false')<>'true'
    AND COALESCE(p.frontmatter->>'visibility','world')<>'private'`,[sourceId,slug,pageId,sourceIncarnation]);
  if(!page||createHash('sha256').update(page.body).digest('hex')!==bodyHash||!page.body.includes(chunkBody))
    throw new UnrecoverableError('实体识别原文身份或内容已改变');
  input.body=page.body;
}

interface EntityRef { slug: string; sourceId: string; title: string; type: string; evidence: string; names: string[] }
interface IngestRelation { from: string; to: string; link_type: string; evidence: string }
interface IngestReceipt { entities: string[]; relations: IngestRelation[]; no_entities?: boolean; capture_incomplete?: boolean }

export function locateIngestSkillsDir(): string | null {
  for(const start of [process.cwd(),dirname(fileURLToPath(import.meta.url)),dirname(process.execPath)]){
    let dir=start;
    for(let i=0;i<8;i++){
      if(existsSync(join(dir,'skills/ingest/SKILL.md')))return join(dir,'skills');
      const parent=dirname(dir);if(parent===dir)break;dir=parent;
    }
  }
  return null;
}

export function readIngestContract(skillsDir=locateIngestSkillsDir()): string {
  if(!skillsDir)throw new Error('ingest Skill not found');
  return ['ingest/SKILL.md','_brain-filing-rules.md','conventions/quality.md']
    .map(path=>readFileSync(join(skillsDir,path),'utf8')).join('\n\n')
    +'\n\n本执行器的 put_page 已由程序执行旧页读取、增量合并、版本校验和提交后验收。模型只提交本段新增事实与当前状态，不需要为完成读取契约额外 get_page 或重写整页；只有需要理解旧内容时才读取。各实体、时间线和有原文证据的关系尽量在同一轮提交，保留最终 JSON 验收清单。';
}

export function readEntityCaptureContract(skillsDir=locateIngestSkillsDir()):string{
  if(!skillsDir)throw new Error('ingest Skill not found');
  return compileCaptureContract(['ingest/SKILL.md','_brain-filing-rules.md','conventions/quality.md'].map(path=>readFileSync(join(skillsDir,path),'utf8')));
}

async function checkSourceIdentity(engine:BrainEngine,context:EntityIngestContext,pageId:number):Promise<void>{
  if(context.pageId!=null&&context.pageId!==pageId)throw new UnrecoverableError('ingest source identity changed');
  if(context.sourceIncarnation!=null){
    const [source]=await engine.executeRaw<{incarnation:string}>('SELECT incarnation::text incarnation FROM sources WHERE id=$1 AND NOT archived FOR SHARE',[context.sourceId]);
    if(source?.incarnation!==context.sourceIncarnation)throw new UnrecoverableError('ingest source incarnation changed');
  }
}

export function ingestOriginField(context:Pick<EntityIngestContext,'sourceId'|'body'>): string {
  return `ingest:${context.sourceId}:${createHash('sha256').update(context.body).digest('hex')}`;
}

function parseReceipt(text:string):IngestReceipt {
  const value=parseLlmJson<IngestReceipt>(text);
  if(!value)throw new UnrecoverableError('ingest receipt missing or invalid JSON');
  if(!Array.isArray(value.entities)||!value.entities.every(x=>typeof x==='string')||!Array.isArray(value.relations)
    ||value.relations.some(x=>!x||typeof x.from!=='string'||typeof x.to!=='string'||typeof x.link_type!=='string'||typeof x.evidence!=='string')
    ||(value.entities.length===0&&((value.no_entities!==true&&value.capture_incomplete!==true)||value.relations.length>0))){
    throw new UnrecoverableError('ingest receipt requires entities, relations and explicit no_entities for an empty result');
  }
  return value;
}

function surfaceName(value:string):string{return value.replace(/[\s"'“”‘’]/gu,'');}
function identityName(value:string):string{return value.normalize('NFKC').toLowerCase().replace(/[\s"'“”‘’()（）]/gu,'');}
function rejectedProjectIdentity(body:string,title:string):boolean{
  const name=surfaceName(title).replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const negative=new RegExp(`(?:不是(?:要|在)?(?:做|建设|开发)|不(?:做|建设|开发|叫|名为|称为)|(?:本项目|本系统|项目名称|系统名称)(?:不是|并非))[^，,。；;!?！？]{0,8}${name}(?=$|而是|而非|但是|但)`,'u');
  const clauses=body.split(/[\n，,。；;!?！？]/u).map(surfaceName);
  const targetPattern=/(?:不是(?:要|在)?(?:做|建设|开发)|不(?:做|建设|开发|叫|名为|称为)|(?:本项目|本系统|项目名称|系统名称)(?:不是|并非))([^，,。；;!?！？]{4,64}?)(?=$|而是|而非|但是|但)/gu;
  const rejected=clauses.flatMap(clause=>[...clause.matchAll(targetPattern)].map(match=>match[1]!));
  if(!clauses.some(clause=>negative.test(clause))&&!rejected.some(target=>surfaceName(title).endsWith(target)))return false;
  const affirmative=new RegExp(`(?:确定建设|决定建设|明确建设|建设|开发|正式命名为|名称为|名称是|命名为|名为|是做)[^，,。；;!?！？]{0,16}${name}|${name}(?:是|为)[^，,。；;!?！？]{0,12}(?:软件项目|建设项目|本项目)`,'u');
  return !clauses.some(clause=>!negative.test(clause)&&!/(?:不|未|没有|并非|是否|可能|待确认)[^，,。；;!?！？]{0,8}(?:建设|开发|命名|名为|名称)/u.test(clause)&&affirmative.test(clause));
}
function declaredProjectAlias(body:string,title:string,alias:string):boolean{
  const escape=(value:string)=>surfaceName(value).replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const canonical=escape(title),alternate=escape(alias);
  if(!canonical||!alternate)return false;
  const end='(?=$|[，,。；;（）()、：:!?！？])';
  const forward=`${canonical}[（(，,：:]*(?:以下简称|简称为?|别名为?|又名|又称|亦称|也称)[:：]?${alternate}${end}`;
  const reverse=`(?:^|[，,。；;（）()、：:!?！？])${alternate}(?:是|为)${canonical}(?:的)?(?:简称|别名|别称)${end}`;
  return new RegExp(`${forward}|${reverse}`,'iu').test(surfaceName(body));
}
function evidenceFor(body:string,names:string[]):string|null {
  const positions:number[]=[];let normalized='';
  for(let i=0;i<body.length;i++){if(!/[\s"'“”‘’]/u.test(body[i]!)){normalized+=body[i];positions.push(i);}}
  for(const name of names){
    if(name.trim().length<2)continue;
    const start=normalized.indexOf(surfaceName(name));if(start<0)continue;
    const at=positions[start]!,end=positions[start+surfaceName(name).length-1]!+1;
    return body.slice(Math.max(0,at-70),Math.min(body.length,end+100));
  }
  return null;
}

async function entityLookup(engine: BrainEngine, context: EntityIngestContext, references: string[]) {
  const paths = new Set<string>();
  let names = false;
  const sources = [...new Set([context.sourceId, 'default'])];
  for (const ref of references) {
    const colon = ref.indexOf(':');
    if (colon !== -1 && isValidSourceId(ref.slice(0, colon))) {
      if (!sources.includes(ref.slice(0, colon))) throw new UnrecoverableError(`ingest source boundary: ${ref}`);
      paths.add(ref.slice(colon + 1));
    } else if (ref.includes('/')) {
      paths.add(ref.trim());
      paths.add(slugifyPath(ref.trim()));
    } else names = true;
  }
  const pages = references.length ? await engine.executeRaw<LinkPageMetadata & { declared: unknown }>(
    `SELECT p.slug,p.source_id,p.type,p.title,p.knowledge_revision::text AS knowledge_revision,
            p.frontmatter->'aliases' AS declared,
            COALESCE((SELECT jsonb_agg(COALESCE(a.alias_text,a.alias_norm)) FROM page_aliases a
                      WHERE a.source_id=p.source_id AND a.slug=p.slug), p.frontmatter->'aliases') AS aliases
       FROM pages p WHERE p.deleted_at IS NULL AND p.source_id=ANY($1::text[])
         ${names ? '' : 'AND p.slug=ANY($2::text[])'}
         ${names || [...paths].some(slug=>slug.startsWith('conversations/pmbrain/')) ? `AND ${currentMemoryPageSql('p')}` : ''}`,
    names ? [sources] : [sources, [...paths]]) : [];
  const resolver = makeIndexedLinkResolver(pages, context.sourceId);
  const indexed = new Map(pages.map(page => [`${page.source_id}:${page.slug}`,page]));
  return async (reference: string): Promise<EntityRef> => {
    const resolved = await resolver.resolveTarget!(reference);
    if (!resolved) throw new UnrecoverableError(`ingest unresolved target: ${reference} (source ${context.sourceId})`);
    const page = indexed.get(`${resolved.sourceId}:${resolved.slug}`);
    if (!page || !['person','company','organization','entity','project','concept'].includes(page.type)) throw new UnrecoverableError(`ingest target is not an entity: ${reference}`);
    if (context.quickEntitiesOnly && !['person','company','organization','project'].includes(page.type)) throw new UnrecoverableError(`ingest invalid quick entity type: ${reference}`);
    const aliases = [page.declared,page.aliases].flatMap(value=>Array.isArray(value)?value.filter((x):x is string=>typeof x==='string'):[]);
    const names = [page.title,...aliases];
    const evidence = evidenceFor(context.chunkBody, names);
    if (!evidence) throw new UnrecoverableError(`ingest entity evidence missing: ${reference}`);
    return {slug:page.slug,sourceId:page.source_id,title:page.title,type:page.type,evidence,names};
  };
}

async function relationEvidence(engine:BrainEngine,context:EntityIngestContext,relation:IngestRelation,from:EntityRef,to:EntityRef):Promise<void> {
  if(from.sourceId===to.sourceId&&from.slug===to.slug)throw new UnrecoverableError('ingest self relation is not an entity-to-entity relationship');
  const evidence=relation.evidence.trim();
  if(evidence.length<4||!context.chunkBody.includes(evidence)||!from.names.some(name=>surfaceName(evidence).includes(surfaceName(name)))||!to.names.some(name=>surfaceName(evidence).includes(surfaceName(name)))){
    throw new UnrecoverableError(`ingest relation evidence missing: ${relation.from} -> ${relation.to}`);
  }
  if(!/^[a-z][a-z0-9_-]{0,63}$/.test(relation.link_type))throw new UnrecoverableError('ingest invalid relation type');
  const paired=(text:string)=>from.names.some(name=>surfaceName(text).includes(surfaceName(name)))&&to.names.some(name=>surfaceName(text).includes(surfaceName(name)));
  const segmenter=new Intl.Segmenter('zh',{granularity:'sentence'});
  const sentences=evidence.split(/[\n；;]/u).flatMap(line=>[...segmenter.segment(line)].map(part=>part.segment)).filter(paired);
  if(!sentences.length)throw new UnrecoverableError('ingest relation unsupported by same-sentence source evidence; lists and paragraph co-occurrence do not establish a relationship');
  if(relation.link_type!=='mentions'){
    const pack=await loadExtractionPack(engine,context.sourceId);
    const uncertain=/(?:[?？]|是否|能否|待确认|未确认|待核实|尚待|暂不确定)|(?:未|不|没有|并非|尚未|拟|计划|可能|预计|将|希望)[^,，。；;!?？\n]{0,12}(?:任职|就职|担任|供职|工作|上班|负责|创办|创立|创建|成立|投资|顾问|咨询)|\b(?:not|never|may|might|will|plans? to|planned to|intends? to)\b[^,，。；;!?？\n]{0,32}\b(?:work|works|working|worked|join|joined|found|founded|founder|invest|invested|advise|advises|advisor|employed)\b/iu;
    const candidates=sentences.flatMap(sentence=>{
      const clauses=sentence.split(/[，,]/u).filter(paired);
      return clauses.length?clauses:[sentence];
    });
    const supported=candidates.some(candidate=>!uncertain.test(candidate)&&((pack&&inferLinkTypeFromPack(pack,from.type,candidate,undefined,to.type,{ner:true}))
      ||inferLinkType(from.type as import('../types.ts').PageType,candidate,candidate,to.slug))===relation.link_type);
    if(!supported)throw new UnrecoverableError(`ingest relation type unsupported by affirmative same-sentence source evidence: ${relation.link_type}`);
  }
}

function managedLink(context:EntityIngestContext,from:{slug:string;sourceId:string},to:{slug:string;sourceId:string},type:string,evidence:string):LinkBatchInput{
  return {from_slug:from.slug,from_source_id:from.sourceId,to_slug:to.slug,to_source_id:to.sourceId,link_type:type,
    context:evidence,link_source:'manual',origin_slug:context.slug,origin_source_id:context.sourceId,origin_field:ingestOriginField(context)};
}

export async function validateIngestWrite(engine:BrainEngine,context:EntityIngestContext,name:string,input:Record<string,unknown>):Promise<void>{
  if(name==='put_page'){
    const reference=String(input.slug??'');const colon=reference.indexOf(':');
    const sourceId=colon<0?context.sourceId:reference.slice(0,colon);
    if(![context.sourceId,'default'].includes(sourceId))throw new UnrecoverableError(`ingest source boundary: ${reference}`);
    const slug=colon<0?reference:reference.slice(colon+1);const content=String(input.content??'');
    const {parseMarkdown}=await import('../markdown.ts');
    const parsed=parseMarkdown(content,slug);
    const metadata=matter(content).data;
    const existing=await engine.getPage(slug,{sourceId});
    if(existing&&!['person','company','organization','entity','project','concept'].includes(existing.type))throw new UnrecoverableError(`ingest cannot replace original document: ${reference}`);
    if(!existing&&(!metadata.title||!metadata.type))throw new UnrecoverableError(`ingest new entity requires YAML frontmatter title and type: ${reference}; a Markdown heading does not set the page identity`);
    const title=String(input.title??metadata.title??existing?.title??parsed.title);
    const aliases=parsed.frontmatter.aliases??existing?.frontmatter.aliases;
    const entityType=String(input.type??metadata.type??existing?.type??parsed.type);
    if(context.quickEntitiesOnly&&(!['person','company','organization','project'].includes(entityType)||existing&&entityType!==existing.type))throw new UnrecoverableError(`ingest invalid quick entity type: ${slug}`);
    if(!existing&&entityType==='project'){
      if(rejectedProjectIdentity(context.body,title))throw new UnrecoverableError(`ingest project identity rejected by the source: '${title}' is explicitly excluded as the project name or construction target; keep the affirmative identity and other evidenced entities, without changing historical pages`);
      const escaped=surfaceName(title).replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
      const declared=new RegExp(`(?:项目|系统)(?:名称为|名称是|名为|正式命名为|命名为)[:：]?${escaped}(?=$|[，,。；;（）()、：:!?！？])`,'u').test(surfaceName(context.body));
      if(!declared&&/(?:项目组|工作组|团队|project\s*team|working\s*group)$/iu.test(surfaceName(title)))throw new UnrecoverableError(`ingest entity type contradicts a named team/group: '${title}' is not supported as a project; retain the source identity and choose an evidenced organization type or omit the capture`);
      if(!declared&&/^(?:需求|会议|工作|沟通|项目|内部决策)(?:记录|纪要|分析|收集|会议)$/u.test(surfaceName(title)))throw new UnrecoverableError(`ingest project identity missing: '${title}' is a document-format name, not an evidenced project identity; retain the original document and omit this project capture`);
    }
    if(entityType==='project'||existing?.type==='project'){
      const prior=new Set([existing?.title,...(Array.isArray(existing?.frontmatter.aliases)?existing.frontmatter.aliases:[])].filter((x):x is string=>typeof x==='string').map(name=>surfaceName(name).toLowerCase()));
      for(const alias of Array.isArray(aliases)?aliases:[]){
        if(typeof alias!=='string'||prior.has(surfaceName(alias).toLowerCase())||surfaceName(alias).toLowerCase()===surfaceName(title).toLowerCase())continue;
        const canonical=existing?.title??title;
        if(!declaredProjectAlias(context.body,canonical,alias))throw new UnrecoverableError(`ingest project alias lacks explicit same-entity source evidence: '${alias}' for '${canonical}'; omit unsupported aliases, do not invent one to bypass identity evidence`);
      }
    }
    const evidence=evidenceFor(context.chunkBody,[title,...(Array.isArray(aliases)?aliases.filter((x):x is string=>typeof x==='string'):[])]);
    if(!evidence)throw new UnrecoverableError(`ingest entity evidence missing: ${slug}; title '${title}' or an established alias is not present in this source chunk. Keep the supported identity or omit this unsupported capture; do not invent an alias. Do not repeat this unchanged write.`);
    if(!content.includes('[Source:')||!content.includes(context.slug))throw new UnrecoverableError(`ingest provenance missing: ${slug}`);
    if(!['person','company','organization','entity','project','concept'].includes(String(input.type??metadata.type??existing?.type??parsed.type)))throw new UnrecoverableError(`ingest invalid entity type: ${slug}`);
    const pages = context.candidatePages ?? await loadIngestCandidates(engine,[context.sourceId,'default']);
    const compatibleType=(type:string)=>!context.quickEntitiesOnly||type===entityType||['company','organization'].includes(type)&&['company','organization'].includes(entityType);
    const matching=pages.filter(p=>['person','company','organization','entity','project','concept'].includes(p.type)&&compatibleType(p.type)&&[p.title,...(Array.isArray(p.aliases)?p.aliases:[])].some(name=>typeof name==='string'&&identityName(name)===identityName(title))&&[context.sourceId,'default'].includes(p.source_id));
    const local=matching.filter(p=>p.source_id===context.sourceId);
    const preferred=local.length?local:matching;
    const target=preferred.find(p=>p.slug===slug&&p.source_id===sourceId);
    if(preferred.length&&!target)throw new UnrecoverableError(`ingest reuse existing entity: ${preferred.map(p=>`${p.source_id}:${p.slug}`).join(', ')}`);
    if(target&&preferred.length>1){
      const uniqueAlias=(Array.isArray(target.aliases)?target.aliases:[]).some(alias=>typeof alias==='string'&&identityName(alias).length>=2&&identityName(context.chunkBody).includes(identityName(alias))&&!preferred.some(other=>other!==target&&[other.title,...(Array.isArray(other.aliases)?other.aliases:[])].some(name=>typeof name==='string'&&identityName(name)===identityName(alias))));
      const known=Array.isArray(existing?.frontmatter.pmbrain_ingest_provenance)&&existing.frontmatter.pmbrain_ingest_provenance.some((record:Record<string,unknown>)=>record.sourceId===context.sourceId&&record.slug===context.slug&&record.pageId===String(context.pageId));
      if(!uniqueAlias&&!known)throw new UnrecoverableError(`ingest ambiguous existing entity: ${preferred.map(p=>`${p.source_id}:${p.slug}`).join(', ')}`);
    }
    if(!existing){
      const name=surfaceName(title);
      const nearby=pages.filter(p=>[context.sourceId,'default'].includes(p.source_id)&&p.type===String(metadata.type)&&surfaceName(p.title)!==name&&(surfaceName(p.title).includes(name)||name.includes(surfaceName(p.title))));
      const proposedCore=(entityType==='company'||entityType==='organization')?legalEntityCore(title):'';
      const legalNearby=proposedCore&&proposedCore!==title?pages.filter(p=>[context.sourceId,'default'].includes(p.source_id)&&['company','organization'].includes(p.type)&&p.slug!==slug&&legalEntityCore(p.title??'')===proposedCore&&!BLOCKED_LEGAL_CORES.has(proposedCore)):[] ;
      const variants=[...new Map([...nearby,...legalNearby].map(p=>[`${p.source_id}:${p.slug}`,p])).values()];
      const evidenceText=context.confirmedVariant?.slug===slug?context.confirmedVariant.evidence.trim():'';
      const sameEvidence=(name:string)=>surfaceName(name)===surfaceName(evidenceText)||identityName(name)===identityName(evidenceText);
      const confirmedNew=evidenceText.length>=4&&context.chunkBody.includes(evidenceText)&&!sameEvidence(title)&&!variants.some(p=>sameEvidence(p.title??'')||(Array.isArray(p.aliases)&&p.aliases.some(alias=>typeof alias==='string'&&sameEvidence(alias))));
      if(variants.length&&!confirmedNew)throw new UnrecoverableError(`ingest verify existing entity before creating a name variant: ${variants.map(p=>`${p.source_id}:${p.slug} (${p.title})`).join(', ')}. Read these pages and reuse only a confirmed identity. New project aliases require an explicit same-entity declaration in the original source. No automatic fuzzy merge is permitted.`);
    }
  }else if(name==='add_timeline_entry'){
    const reference = String(input.slug??'');
    const resolve = await entityLookup(engine, context, [reference]);
    await resolve(reference);
    if(!String(input.source??'').includes(context.slug))throw new UnrecoverableError('ingest timeline provenance missing');
    const date=String(input.date??'');
    const parts=date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if(!parts)throw new UnrecoverableError('ingest timeline date requires YYYY-MM-DD; retain month-only facts in the entity body without inventing a day');
    if(!context.chunkBody.includes(date)&&!new RegExp(`${parts[1]}年0?${Number(parts[2])}月0?${Number(parts[3])}日`).test(context.chunkBody))throw new UnrecoverableError(`ingest timeline date has no exact source evidence: ${date}; do not invent a day from a month-only source`);
  }
}

export function entityIngestTools(tools:ToolDef[],context:EntityIngestContext):ToolDef[]{
  const dates=sourceTimelineDates(context.chunkBody);
  const canonicalInput=async(raw:unknown,engine:BrainEngine)=>{
    const input=raw&&typeof raw==='object'?raw as Record<string,unknown>:{};
    const slug=String(input.slug??'');
    if(!slug||slug.includes(':'))return input;
    for(const sourceId of [...new Set([context.sourceId,'default'])]){
      const page=await engine.getPage(slug,{sourceId});
      if(page)return {...input,slug:`${sourceId}:${slug}`};
    }
    return input;
  };
  const wrapped = tools.filter(tool=>!context.compact_contract||dates.length>0||tool.name.replace(/^brain_/,'')!=='add_timeline_entry').map((originalTool):ToolDef=>{
    const tool=context.compact_contract&&originalTool.name.replace(/^brain_/,'')==='add_timeline_entry'
      ? {...originalTool,input_schema:{...originalTool.input_schema,properties:{...(originalTool.input_schema.properties as Record<string,unknown>??{}),date:{type:'string',enum:dates}}}}
      :originalTool;
    const name=tool.name.replace(/^brain_/,'');
    const unchanged=(raw:unknown)=>{
      const reference=String((raw as Record<string,unknown>)?.slug??'');
      return context.acknowledged?.includes(reference.includes(':')?reference:`${context.sourceId}:${reference}`);
    };
    if(name==='get_page')return {...tool,async execute(raw,ctx){
      const input=await canonicalInput(raw,ctx.engine);
      if(unchanged(input))return {slug:input.slug,status:'unchanged',instruction:'This entity has already been persisted for this exact unchanged source chunk. Include it in the receipt; no reread or rewrite is needed.'};
      const output=await tool.execute(input,ctx) as Record<string,unknown>;
      if(typeof output?.slug!=='string'||typeof output.source_id!=='string')return output;
      const [page]=await ctx.engine.executeRaw<{revision:string}>('SELECT knowledge_revision::text revision FROM pages WHERE slug=$1 AND source_id=$2',[output.slug,output.source_id]);
      return {...output,ingest_revision:page?.revision};
    }};
    if(name==='search')return {...tool,description:'Find existing entity pages by name or declared alias, current Source first then shared default. Returns identities; an empty result means no matching entity, not missing original material.',async execute(raw,ctx){
      const input=raw as Record<string,unknown>;const query=String(input.query??'').trim();
      if(query.length<2)return [];
      const terms=[...new Set(query.split(/[,，、\n]/).map(name=>surfaceName(name.toLowerCase())).filter(name=>name.length>=2))];
      const pages = await loadIngestCandidates(ctx.engine,[context.sourceId,'default']);
      return pages.filter(page=>[page.title,...(Array.isArray(page.aliases)?page.aliases:[])].some(name=>typeof name==='string'&&terms.some(term=>surfaceName(name.toLowerCase()).includes(term)||term.includes(surfaceName(name.toLowerCase())))))
        .sort((a,b)=>Number(b.source_id===context.sourceId)-Number(a.source_id===context.sourceId)).slice(0,40)
        .map(page=>({slug:`${page.source_id}:${page.slug}`,title:page.title,type:page.type,source_id:page.source_id,aliases:page.aliases}));
    }};
    if(!['put_page','add_link','add_timeline_entry'].includes(name))return tool;
    return {...tool,description:name==='put_page'
      ? '提交本段关于一个实体的全部新增事实和当前状态，包含 YAML title/type 与原文出处；程序读取并保留旧事实、旧时间线和手工内容，无需先读回或重写整页。一次提交本段全部新增事实；只有需要理解旧内容时才 get_page。'
      :tool.description,async execute(raw,ctx){
      const input=name==='add_link'?(raw&&typeof raw==='object'?raw as Record<string,unknown>:{}):await canonicalInput(raw,ctx.engine);
      if(name==='put_page'&&unchanged(input))return {status:'unchanged',slug:input.slug,ingest_links_created:0,instruction:'Already persisted for this unchanged source chunk. Include in the final receipt and move to unfinished entities.'};
      if(name==='add_link'){
        try{
        const resolve = await entityLookup(ctx.engine,context,[String(input.from??''),String(input.to??'')]);
        const from=await resolve(String(input.from??''));
        const to=await resolve(String(input.to??''));
        const relation={from:String(input.from),to:String(input.to),link_type:String(input.link_type??'mentions'),evidence:String(input.context??'')};
        await relationEvidence(ctx.engine,context,relation,from,to);
        return await ctx.engine.transaction(async tx=>{
          await tx.executeRaw('SELECT id FROM pages WHERE (slug=$1 AND source_id=$2) OR(slug=$3 AND source_id=$4) OR(slug=$5 AND source_id=$6) ORDER BY id FOR SHARE',[context.slug,context.sourceId,from.slug,from.sourceId,to.slug,to.sourceId]);
          const original=await tx.getPage(context.slug,{sourceId:context.sourceId});
          if(!original||original.deleted_at||original.compiled_truth!==context.body)throw new UnrecoverableError('ingest source changed before relationship write');
          await checkSourceIdentity(tx,context,original.id);
          const created=await tx.addLinksBatch([managedLink(context,from,to,relation.link_type,relation.evidence)]);
          const output={status:'ok',from:`${from.sourceId}:${from.slug}`,to:`${to.sourceId}:${to.slug}`,origin:context.slug,evidence:relation.evidence,ingest_links_created:created};
          await ctx.persistCommit?.(tx,output);
          return output;
        });
        }catch(error){
          const reason=error instanceof Error?error.message:String(error);
          if(reason.includes('source boundary')||!(error instanceof UnrecoverableError))throw error;
          return {status:'rejected',from:input.from,to:input.to,evidence:input.context,reason,ingest_links_created:0,instruction:'Do not repeat this candidate. Include only valid relations in the final receipt; this rejection is recorded separately.'};
        }
      }
      await validateIngestWrite(ctx.engine,context,name,input);
      const reference=String(input.slug),colon=reference.indexOf(':');
      const sourceId=colon<0?context.sourceId:reference.slice(0,colon),slug=colon<0?reference:reference.slice(colon+1);
      const [observed]=await ctx.engine.executeRaw<{revision:string}>('SELECT knowledge_revision::text revision FROM pages WHERE slug=$1 AND source_id=$2',[slug,sourceId]);
      let writeInput=name==='put_page'?{...input,content:await annotateIngestContent(ctx.engine,context,reference,String(input.content))}:input;
      const preparePageImport=async(engine:BrainEngine,value:unknown)=>{
        if(name!=='put_page'||!tool.preparesPageImport)return undefined;
        let prepared:((engine:BrainEngine)=>Promise<import('../import-file.ts').ImportResult>)|undefined;
        const ready=new Error('prepared ingest import');
        try{
          await tool.execute(value,{...ctx,engine,preparePageCommit:async apply=>{prepared=apply;throw ready;}});
          throw new Error('ingest put_page did not prepare its import');
        }catch(error){if(error!==ready)throw error;}
        return prepared;
      };
      let prepared=await preparePageImport(ctx.engine,writeInput);
      return ctx.engine.transaction(async tx=>{
        if(name==='put_page')await tx.executeRaw('SELECT pg_advisory_xact_lock(hashtext($1))',[`entity-ingest:${sourceId}:${slug}`]);
        await tx.executeRaw('SELECT id FROM pages WHERE slug=$1 AND source_id=$2 FOR SHARE',[context.slug,context.sourceId]);
        const original=await tx.getPage(context.slug,{sourceId:context.sourceId});
        if(!original||original.deleted_at||original.compiled_truth!==context.body)throw new UnrecoverableError('ingest source changed before entity write');
        await checkSourceIdentity(tx,context,original.id);
        const [current]=await tx.executeRaw<{revision:string}>('SELECT knowledge_revision::text revision FROM pages WHERE slug=$1 AND source_id=$2 FOR UPDATE',[slug,sourceId]);
        if(name==='put_page'){
          const [read]=await tx.executeRaw<{revision:string}>(`SELECT o->>'ingest_revision' revision FROM
            (SELECT id,CASE WHEN jsonb_typeof(input)='string' THEN (input #>> '{}')::jsonb ELSE input END i,CASE WHEN jsonb_typeof(output)='string' THEN (output #>> '{}')::jsonb ELSE output END o
             FROM subagent_tool_executions WHERE job_id=$1 AND tool_name IN ('brain_get_page','brain_put_page') AND status='complete') x
            WHERE i->>'slug'=ANY($2::text[]) AND COALESCE(o->>'source_id',CASE WHEN strpos(o->>'slug',':')>0 THEN split_part(o->>'slug',':',1) END,CASE WHEN strpos(i->>'slug',':')>0 THEN split_part(i->>'slug',':',1) END,$3)=$4 ORDER BY id DESC LIMIT 1`,[ctx.jobId,[slug,`${sourceId}:${slug}`],context.sourceId,sourceId]);
          if(read&&(read.revision??null)!==(current?.revision??null))throw new UnrecoverableError('ingest revision conflict; read the changed entity before merging');
          if((current?.revision??null)!==(observed?.revision??null)){
            writeInput={...input,content:await annotateIngestContent(tx,context,reference,String(input.content))};
            prepared=await preparePageImport(tx,writeInput);
          }
        }
        const [before]=await tx.executeRaw<{id:number}>('SELECT COALESCE(max(id),0)::int id FROM links');
        const output=await tool.execute(writeInput,{...ctx,engine:tx,preparedPageImport:prepared});
        const [after]=await tx.executeRaw<{n:number}>('SELECT count(*)::int n FROM links WHERE id>$1',[before?.id??0]);
        const [written]=await tx.executeRaw<{revision:string}>('SELECT knowledge_revision::text revision FROM pages WHERE slug=$1 AND source_id=$2',[slug,sourceId]);
        const committed = {...output as object,slug:`${sourceId}:${slug}`,source_id:sourceId,ingest_links_created:after?.n??0,ingest_revision:written?.revision};
        await ctx.persistCommit?.(tx, committed);
        return committed;
      });
    }};
  }).map((tool):ToolDef=>{
    if(!['put_page','add_link','add_timeline_entry'].includes(tool.name.replace(/^brain_/,'')))return tool;
    return {...tool,execute:(raw,ctx)=>withCaptureWrite(ctx.engine,ctx.signal,()=>tool.execute(raw,ctx))};
  });
  if (!context.compact_contract) return wrapped;
  const registry:ToolDef[]=[...wrapped, {
    name: 'brain_complete_ingest',
    description: '本段全部实体和关系准备完成时提交验收清单。可放在同轮所有 put_page、add_link 和时间线工具之后；程序串行写入并验证清单，成功后直接结束，无需再调用模型总结。遗漏已写入实体或证据不符会失败。',
    input_schema: { type: 'object', additionalProperties: false, properties: {
      entities: { type: 'array', maxItems: 64, items: { type: 'string' } },
      relations: { type: 'array', maxItems: 128, items: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' }, link_type: { type: 'string' }, evidence: { type: 'string' } }, required: ['from', 'to', 'link_type', 'evidence'] } },
      no_entities: { type: 'boolean' },
    }, required: ['entities', 'relations'] },
    idempotent: true,
    async execute(raw, ctx) {
      ctx.signal?.throwIfAborted();
      const text = JSON.stringify(raw);
      const required = await ingestRequiredWrites(ctx.engine, { ingest_context: context }, ctx.jobId);
      await checkReceiptTargets(ctx.engine, context, text, required);
      return { status: 'ready', receipt: text };
    },
  }];
  if(!context.batch_capture)return registry;
  const put=wrapped.find(tool=>tool.name==='brain_put_page');
  if(!put)throw new Error('批量实体提取缺少共享写入工具');
  return [...registry.filter(tool=>!['brain_put_page','brain_add_link'].includes(tool.name)),captureBatchTool(put,context,{
    required:(engine,jobId)=>ingestRequiredWrites(engine,{ingest_context:context},jobId),
    validate:(engine,text,required)=>checkReceiptTargets(engine,context,text,required),
  },wrapped.find(tool=>tool.name==='brain_add_timeline_entry'))];
}

export function continueIdentityRepair(turn: number, blocks: readonly { type: string; isError?: boolean; output?: unknown }[]): boolean {
  if (turn !== 0) return false;
  return blocks.some(block => {
    if (block.type !== 'tool-result' || block.isError) return false;
    let output = block.output;
    if (typeof output === 'string') { try { output = JSON.parse(output); } catch { return false; } }
    const pending = output && typeof output === 'object' ? (output as { pending_review?: unknown }).pending_review : undefined;
    return Array.isArray(pending) && pending.length > 0;
  });
}

export async function captureToolCompletion(blocks: readonly ChatBlock[]): Promise<string | null> {
  if (blocks.some(block => block.type === 'tool-result' && block.isError)) return null;
  const last = blocks.at(-1);
  if (last?.type !== 'tool-result' || !['brain_complete_ingest','brain_capture_entities'].includes(last.toolName) || !last.output) return null;
  let output=last.output;
  if(typeof output==='string'){try{output=JSON.parse(output);}catch{return null;}}
  if(!output||typeof output!=='object')return null;
  const result = output as { status?: string; receipt?: unknown };
  return result.status === 'ready' && typeof result.receipt === 'string' ? result.receipt : null;
}

async function resolveReceipt(engine: BrainEngine, context: EntityIngestContext, receipt: IngestReceipt, required: string[], includeRelations: boolean) {
  const refs = [...new Set(receipt.entities)];
  const resolve = await entityLookup(engine, context, includeRelations ? [...refs,...receipt.relations.flatMap(row=>[row.from,row.to])] : refs);
  const entities = await Promise.all(refs.map(resolve));
  const byRef = new Map(refs.map((ref,i)=>[ref,entities[i]]));
  const identities = new Set(entities.map(entity => `${entity.sourceId}:${entity.slug}`));
  for (const reference of required) {
    const qualified = reference.includes(':') ? reference : `${context.sourceId}:${reference}`;
    if (!identities.has(qualified)) throw new UnrecoverableError(`ingest receipt omits written entity: ${reference}`);
  }
  return { entities, resolve: async (ref: string) => byRef.get(ref) ?? resolve(ref) };
}

async function checkReceiptTargets(engine: BrainEngine, context: EntityIngestContext, text: string, required: string[]): Promise<void> {
  await resolveReceipt(engine, context, parseReceipt(text), required, false);
}

export async function finalizeEntityIngest(engine:BrainEngine,context:EntityIngestContext,text:string,requiredWrites:string[]=[]){
  const receipt=parseReceipt(text);
  const { entities, resolve } = await resolveReceipt(engine, context, receipt, requiredWrites, true);
  const relations=[];
  const unresolved:Array<{sourcePage:string;sourceId:string;target:string;field:string;reason:string}>=[];
  for(const relation of receipt.relations){
    try{
    const from=await resolve(relation.from);
    const to=await resolve(relation.to);
    await relationEvidence(engine,context,relation,from,to);relations.push({relation,from,to});
    }catch(error){
      if(!(error instanceof UnrecoverableError)||error.message.includes('source boundary'))throw error;
      unresolved.push({sourcePage:relation.from,sourceId:context.sourceId,target:relation.to,field:'ingest_relation',reason:error.message});
    }
  }
  const origin={slug:context.slug,sourceId:context.sourceId};
  const rows=[...entities.flatMap(entity=>[managedLink(context,entity,origin,'mentions',entity.evidence),managedLink(context,origin,entity,'mentions',entity.evidence)]),
    ...relations.map(({relation,from,to})=>managedLink(context,from,to,relation.link_type,relation.evidence))];
  const linksCreated=await engine.transaction(async tx=>{
    await tx.executeRaw('SELECT id FROM pages WHERE slug=$1 AND source_id=$2 FOR SHARE',[context.slug,context.sourceId]);
    const source=await tx.getPage(context.slug,{sourceId:context.sourceId});
    if(!source||source.deleted_at||source.compiled_truth!==context.body)throw new UnrecoverableError('ingest source changed; retry current document');
    await checkSourceIdentity(tx,context,source.id);
    const created=rows.length?await tx.addLinksBatch(rows):0;
    if (rows.length) {
      const [invalid] = await tx.executeRaw<{ from_slug: string; to_slug: string }>(
        `SELECT expected.from_slug,expected.to_slug
           FROM jsonb_to_recordset($1::jsonb) AS expected(idx int,from_slug text,from_source_id text,to_slug text,to_source_id text,link_type text,origin_field text)
           LEFT JOIN pages f ON f.source_id=expected.from_source_id AND f.slug=expected.from_slug
           LEFT JOIN pages t ON t.source_id=expected.to_source_id AND t.slug=expected.to_slug
           LEFT JOIN links l ON l.from_page_id=f.id AND l.to_page_id=t.id AND l.link_type=expected.link_type
                            AND l.origin_field=expected.origin_field AND l.origin_page_id=$2
          GROUP BY expected.idx,expected.from_slug,expected.to_slug
         HAVING count(l.id)<>1 ORDER BY expected.idx LIMIT 1`,
        [rows.map(({from_slug,from_source_id,to_slug,to_source_id,link_type,origin_field},idx) =>
          ({idx,from_slug,from_source_id,to_slug,to_source_id,link_type,origin_field})), source.id]);
      if (invalid) throw new UnrecoverableError(`ingest relationship readback failed: ${invalid.from_slug} -> ${invalid.to_slug}`);
    }
    return created;
  });
  const metadata=entities.length ? await loadLinkPageMetadata(engine) : [];
  const targets = new Set(metadata.map(page => `${page.source_id}:${page.slug}`));
  const resolvers = new Map<string, ReturnType<typeof makeIndexedLinkResolver>>();
  const packs = new Map<string, Awaited<ReturnType<typeof loadExtractionPack>>>();
  const lineGrammar = entities.length ? await lineGrammarOptions(engine) : undefined;
  for(const entity of entities){
    const page=await engine.getPage(entity.slug,{sourceId:entity.sourceId});
    if(!page)throw new UnrecoverableError(`ingest page readback failed: ${entity.slug}`);
    if (!resolvers.has(entity.sourceId)) resolvers.set(entity.sourceId,makeIndexedLinkResolver(metadata,entity.sourceId));
    if (!packs.has(entity.sourceId)) packs.set(entity.sourceId,await loadExtractionPack(engine,entity.sourceId));
    const extracted=await extractPageLinks(page.slug,`${page.compiled_truth}\n${page.timeline}`,page.frontmatter,page.type,resolvers.get(entity.sourceId)!,{
      pack:packs.get(entity.sourceId),lineGrammar});
    for(const ref of extracted.unresolved)unresolved.push({sourcePage:page.slug,sourceId:entity.sourceId,target:ref.name,field:ref.field,reason:ref.reason??'missing_target'});
    for(const ref of extracted.candidates)if(!targets.has(`${ref.targetSourceId??entity.sourceId}:${ref.targetSlug}`))unresolved.push({sourcePage:page.slug,sourceId:entity.sourceId,target:ref.targetSlug,field:ref.linkSource??'markdown',reason:'missing_target'});
  }
  return {verified:true,entities,linksCreated,unresolved};
}

export async function pruneEntityIngestLinks(engine:BrainEngine,sourceId?:string,counts?:{created:number}):Promise<number>{
  const origins=await engine.executeRaw<{id:number|null;origin_field:string}>(`
    WITH refs AS MATERIALIZED (
      SELECT DISTINCT origin_page_id,origin_field FROM links
      WHERE ((link_source='manual' AND origin_field LIKE 'ingest:%')
        OR (link_source='mentions' AND link_kind='typed_ner' AND starts_with(origin_field,'ingest_ner:')))
        AND ($1::text IS NULL OR split_part(origin_field,':',2)=$1)
    ), current_sources AS MATERIALIZED (
      SELECT p.id,p.source_id||':'||encode(sha256(convert_to(coalesce(p.compiled_truth,''),'UTF8')),'hex') AS signature
      FROM pages p WHERE p.deleted_at IS NULL AND p.id IN (SELECT origin_page_id FROM refs)
    )
    SELECT r.origin_page_id AS id,r.origin_field FROM refs r
    LEFT JOIN current_sources s ON s.id=r.origin_page_id
    WHERE s.id IS NULL OR r.origin_field NOT IN ('ingest:'||s.signature,'ingest_ner:'||s.signature)`,[sourceId??null]);
  let removed=0;
  for(const origin of origins){
    const affected=await engine.executeRaw<{id:number;slug:string;source_id:string}>(`SELECT DISTINCT p.id,p.slug,p.source_id FROM links l JOIN pages p ON p.id IN(l.from_page_id,l.to_page_id)
      WHERE l.origin_field=$1 AND l.origin_page_id IS NOT DISTINCT FROM $2 AND p.frontmatter ? 'pmbrain_ingest_provenance'`,[origin.origin_field,origin.id]);
    const rows=await engine.executeRaw("DELETE FROM links WHERE ((link_source='manual' AND origin_field LIKE 'ingest:%') OR(link_source='mentions' AND link_kind='typed_ner' AND origin_field LIKE 'ingest_ner:%')) AND origin_field=$1 AND origin_page_id IS NOT DISTINCT FROM $2 RETURNING id",[origin.origin_field,origin.id]);
    removed+=rows.length;
    if(affected.length){
      await engine.executeRaw('UPDATE page_mention_state SET mention_revision=NULL WHERE page_id=ANY($1::int[])',[affected.map(page=>page.id)]);
      const reconcile=await (await import('../link-reconciliation.ts')).prepareLinkReconciliation(engine);
      for(const page of affected)removed+=(await reconcile(page.slug,page.source_id)).removed;
      for(const source of [...new Set(affected.map(page=>page.source_id))]){
        const mentioned=await (await import('../mentions/pass.ts')).runMentionPass(engine,{sourceId:source,slugs:affected.filter(page=>page.source_id===source).map(page=>page.slug)});
        if(mentioned.state==='failed')throw new Error(mentioned.error);
        removed+=mentioned.removed;if(counts)counts.created+=mentioned.created;
      }
    }
  }
  return removed;
}

async function ingestRequiredWrites(engine:BrainEngine,data:Pick<SubagentHandlerData,'ingest_context'>,jobId?:number):Promise<string[]>{
  const pending=jobId==null?[]:await engine.executeRaw<{slug:string}>(`SELECT i->>'slug' slug FROM
    (SELECT DISTINCT ON(COALESCE(output->>'slug',(output #>> '{}')::jsonb->>'slug',input->>'slug',(input #>> '{}')::jsonb->>'slug')) CASE WHEN jsonb_typeof(input)='string' THEN (input #>> '{}')::jsonb ELSE input END i,
      CASE WHEN jsonb_typeof(output)='string' THEN (output #>> '{}')::jsonb ELSE output END o FROM subagent_tool_executions
      WHERE job_id=$1 AND tool_name='brain_put_page' AND status='complete' ORDER BY COALESCE(output->>'slug',(output #>> '{}')::jsonb->>'slug',input->>'slug',(input #>> '{}')::jsonb->>'slug'),id DESC) x WHERE o->>'status'='merge_required'`,[jobId]);
  if(pending.length)throw new UnrecoverableError(`ingest pending entity merge: ${pending.map(row=>row.slug).join(', ')}`);
  const written=jobId==null?[]:await engine.executeRaw<{slug:string}>("SELECT DISTINCT COALESCE(output->>'slug',(output #>> '{}')::jsonb->>'slug',input->>'slug',(input #>> '{}')::jsonb->>'slug') AS slug FROM subagent_tool_executions WHERE job_id=$1 AND tool_name='brain_put_page' AND status='complete' AND COALESCE(output->>'status',(output #>> '{}')::jsonb->>'status','') NOT IN ('merge_required','unchanged')",[jobId]);
  const batches=jobId==null?[]:await engine.executeRaw<{output:unknown}>("SELECT output FROM subagent_tool_executions WHERE job_id=$1 AND tool_name='brain_capture_entities' AND output IS NOT NULL",[jobId]);
  const batchWritten=batches.flatMap(row=>{
    const output=(typeof row.output==='string'?JSON.parse(row.output):row.output) as {completed?:Record<string,{output?:{slug?:string}}>};
    return Object.values(output.completed??{}).flatMap(step=>typeof step.output?.slug==='string'?[step.output.slug]:[]);
  });
  return [...written.map(row=>row.slug),...batchWritten,...(data.ingest_context?.acknowledged??[])];
}

export async function validateIngestCompletion(engine:BrainEngine,data:SubagentHandlerData,text:string,jobId:number,canContinue:boolean):Promise<string|null>{
  if(!data.ingest_context)return null;
  const context=data.ingest_context;
  try{
    const required=await ingestRequiredWrites(engine,data,jobId);
    await checkReceiptTargets(engine,context,text,required);
    return null;
  }catch(error){
    if(!(error instanceof UnrecoverableError)||error.message.includes('source boundary'))throw error;
    if(!canContinue){
      const turns=await ingestTurnAllowance(engine,jobId,data);
      if(turns&&turns.used>=turns.limit)throw new UnrecoverableError(`ingest_turn_limit: ${turns.limit} turns exhausted; ${error.message}`);
      throw error;
    }
    const writes=await engine.executeRaw<{slug:string;status:string}>(`SELECT COALESCE(o->>'slug',i->>'slug') slug,o->>'status' status FROM
      (SELECT id,CASE WHEN jsonb_typeof(input)='string' THEN (input #>> '{}')::jsonb ELSE input END i,CASE WHEN jsonb_typeof(output)='string' THEN (output #>> '{}')::jsonb ELSE output END o
       FROM subagent_tool_executions WHERE job_id=$1 AND tool_name='brain_put_page' AND status='complete') x ORDER BY id`,[jobId]);
    return `Ingest result verification failed: ${error.message}\nPersisted entity writes: ${JSON.stringify(writes)}\nThe document is unfinished. Use the remaining tool turns to save evidence-backed entities or finish required merges, then return the JSON receipt using actual persisted identities. Never claim an unwritten target. If the source has no notable entities, explicitly return no_entities:true with empty entities and relations. Do not repeat discovery or rewrite unchanged persisted pages.`;
  }
}

export async function verifyIngestResult(engine:BrainEngine,data:SubagentHandlerData,result:SubagentResult,jobId?:number):Promise<SubagentResult>{
  if(!data.ingest_context)return result;
  if(result.stop_reason==='max_turns'){
    const turns=jobId==null?null:await ingestTurnAllowance(engine,jobId,data);
    throw new UnrecoverableError(`ingest_turn_limit: ${turns?.limit??data.max_turns??20} turns exhausted; unfinished chunk is resumable`);
  }
  if(result.stop_reason!=='end_turn')throw new UnrecoverableError(result.stop_reason==='length'?`ingest_output_truncated: output truncated${result.length_retries?' after one bounded retry':' without an available bounded retry'}`:['timeout','user_stop','service_shutdown','aborted'].includes(result.stop_reason)?`ingest_provider_${result.stop_reason}: ingest incomplete`:`ingest incomplete: ${result.stop_reason}`);
  const required=await ingestRequiredWrites(engine,data,jobId);
  const verified=await withCaptureWrite(engine,undefined,()=>finalizeEntityIngest(engine,data.ingest_context!,result.result,required));
  const rejected=jobId==null?[]:await engine.executeRaw<{from:string;to:string;reason:string}>(`SELECT DISTINCT i->>'from' AS "from",i->>'to' AS "to",o->>'reason' AS reason
    FROM (SELECT CASE WHEN jsonb_typeof(input)='string' THEN (input #>> '{}')::jsonb ELSE input END i,CASE WHEN jsonb_typeof(output)='string' THEN (output #>> '{}')::jsonb ELSE output END o FROM subagent_tool_executions WHERE job_id=$1 AND tool_name='brain_add_link') x WHERE o->>'status'='rejected'`,[jobId]);
  for(const row of rejected)verified.unresolved.push({sourcePage:row.from,sourceId:data.ingest_context.sourceId,target:row.to,field:'ingest_relation',reason:row.reason});
  const captures=jobId==null?[]:await engine.executeRaw<{output:unknown}>("SELECT output FROM subagent_tool_executions WHERE job_id=$1 AND tool_name='brain_capture_entities' AND output IS NOT NULL ORDER BY id",[jobId]);
  const saved=new Set<string>();
  const pendingItems:Array<{slug?:string;candidates?:Array<{source_id?:string;slug?:string}>}>=[];
  const failedItems:Array<{slug?:string;candidates?:Array<{source_id?:string;slug?:string}>}>=[];
  const deferred:Array<{from?:string;to?:string}>=[];
  for(const row of captures){
    const output=(typeof row.output==='string'?JSON.parse(row.output):row.output) as {completed?:Record<string,{output?:{slug?:string}}>;pending?:Record<string,{slug?:string;candidates?:Array<{source_id?:string;slug?:string}>}>;failed?:Record<string,{slug?:string;candidates?:Array<{source_id?:string;slug?:string}>}>;deferred_relations?:Array<{from?:string;to?:string}>}|null;
    if(!output)continue;
    for(const step of Object.values(output.completed??{})){
      const slug=step?.output?.slug;
      if(!slug)continue;
      saved.add(slug);
      saved.add(slug.includes(':')?slug.slice(slug.indexOf(':')+1):slug);
    }
    pendingItems.push(...Object.values(output.pending??{}));
    failedItems.push(...Object.values(output.failed??{}));
    deferred.push(...(output.deferred_relations??[]));
  }
  const settled=(item:{slug?:string;candidates?:Array<{source_id?:string;slug?:string}>})=>[item.slug,...(item.candidates??[]).flatMap(candidate=>[candidate.slug,candidate.source_id&&candidate.slug?`${candidate.source_id}:${candidate.slug}`:undefined])].some(name=>!!name&&saved.has(name));
  const known=(reference:string)=>!!reference&&(saved.has(reference)||saved.has(reference.includes(':')?reference.slice(reference.indexOf(':')+1):reference));
  const ingestPending=pendingItems.filter(item=>!settled(item)).length;
  const ingestFailed=failedItems.filter(item=>!settled(item)).length;
  for(const relation of deferred){
    if(known(String(relation.from??''))&&known(String(relation.to??'')))continue;
    verified.unresolved.push({sourcePage:String(relation.from??''),sourceId:data.ingest_context.sourceId,target:String(relation.to??''),field:'identity_pending',reason:'关系涉及待核对或未保存的实体，本轮未写入'});
  }
  return {...result,ingest_verified:verified.verified,graph_reconciled:false,ingest_entities:verified.entities,ingest_unresolved:verified.unresolved,ingest_links_created:verified.linksCreated,ingest_pending_review:ingestPending,ingest_item_failures:ingestFailed};
}

export async function ingestFinalPrompt(engine:BrainEngine,jobId:number,data:SubagentHandlerData):Promise<string>{
  const writes=await engine.executeRaw<{tool_name:string;input:Record<string,unknown>;output:unknown}>(`SELECT tool_name,CASE WHEN jsonb_typeof(input)='string' THEN (input #>> '{}')::jsonb ELSE input END input,CASE WHEN jsonb_typeof(output)='string' THEN (output #>> '{}')::jsonb ELSE output END output FROM subagent_tool_executions WHERE job_id=$1 AND output IS NOT NULL AND tool_name IN ('brain_put_page','brain_add_link','brain_add_timeline_entry','brain_capture_entities') ORDER BY id`,[jobId]);
  const persisted=writes.flatMap(row=>row.tool_name==='brain_capture_entities'
    ? Object.values((row.output as {completed?:Record<string,{output:{slug:string}}>}).completed??{}).map(step=>({tool:'brain_put_page',slug:step.output.slug,status:'persisted'}))
    :[row.tool_name==='brain_add_link'?{tool:row.tool_name,...row.output as object}:{tool:row.tool_name,slug:row.input.slug,status:(row.output as any)?.status==='merge_required'?'merge_required':'persisted'}]);
  const [feedback]=await engine.executeRaw<{content_blocks:unknown}>("SELECT content_blocks FROM subagent_messages WHERE job_id=$1 AND role='user' AND content_blocks::text LIKE '%Ingest result verification failed:%' ORDER BY message_idx DESC LIMIT 1",[jobId]);
  return `${data.prompt}\n\nDurable write ledger (all successful writes must appear in entities; rejected relations must not be reported as valid):\n${JSON.stringify(persisted)}${feedback?`\nLast verification feedback: ${JSON.stringify(feedback.content_blocks)}`:''}\nReturn the requested JSON receipt now. No tools or further writes are available. Do not invent unwritten targets.`;
}

export function ingestAbortKind(signal:AbortSignal):'timeout'|'service_shutdown'|'user_stop'|'aborted'{
  const reason=signal.reason instanceof Error?`${signal.reason.name}: ${signal.reason.message}`:String(signal.reason??'');
  if(/timeout|timed out|超时|小时上限/i.test(reason))return 'timeout';
  if(/shutdown|service.*stop|服务关闭/i.test(reason))return 'service_shutdown';
  if(/cancel|user.*stop|取消|用户停止/i.test(reason))return 'user_stop';
  return 'aborted';
}

export async function checkIngestCallBudget(engine:BrainEngine,jobId:number,data:SubagentHandlerData,system:string,messages:unknown,tools:unknown,compact=false,maxTokens=Math.min(defaultMaxOutputTokens(data.model),data.model_output_limit??Infinity,data.usage_limits?.output??Infinity),recovery:boolean|'repair'=false):Promise<number>{
  if(!data.usage_limits)return maxTokens;
  const repeated=await engine.executeRaw(`SELECT tool_name FROM subagent_tool_executions WHERE job_id=$1 AND status='failed'
    AND tool_name IN ('brain_put_page','brain_add_link','brain_add_timeline_entry','brain_capture_entities') GROUP BY tool_name,input HAVING count(*)>=2 LIMIT 1`,[jobId]);
  if(repeated.length)throw new UnrecoverableError(`ingest repeated failed write: ${repeated[0]!.tool_name}; stop and correct the recorded failure`);
  const limits=data.usage_limits;
  const [used]=await engine.executeRaw<{input:number;output:number;missing:number}>(`SELECT COALESCE(sum(tokens_in),0)::int input,COALESCE(sum(tokens_out),0)::int output,
    COALESCE(max(CASE WHEN role='assistant' AND (tokens_in IS NULL OR tokens_out IS NULL) THEN 1 ELSE 0 END),0)::int missing FROM subagent_messages WHERE job_id=$1`,[jobId]);
  const input=used?.input??0,output=used?.output??0;
  if(used?.missing&&limits.cost_cny!=null&&((limits.input_price??0)>0||(limits.output_price??0)>0)){
    if(recovery===true)return 0;
    throw new UnrecoverableError('ingest_budget_cost: provider usage unavailable; unfinished document is resumable');
  }
  const [prior]=await engine.executeRaw<{tokens_in:number;added_bytes:number}>(`SELECT m.tokens_in,
    (SELECT COALESCE(sum(octet_length(n.content_blocks::text)),0)::int FROM subagent_messages n WHERE n.job_id=m.job_id AND n.message_idx>=m.message_idx) added_bytes
    FROM subagent_messages m WHERE m.job_id=$1 AND m.tokens_in IS NOT NULL ORDER BY m.message_idx DESC LIMIT 1`,[jobId]);
  const [first]=compact?await engine.executeRaw<{prefix:number}>('SELECT (tokens_in+COALESCE(tokens_cache_read,0)+COALESCE(tokens_cache_create,0))::int prefix FROM subagent_messages WHERE job_id=$1 AND tokens_in IS NOT NULL ORDER BY message_idx LIMIT 1',[jobId]):[];
  const reservation=compact&&first?first.prefix+Math.max(0,Buffer.byteLength(JSON.stringify(messages),'utf8')-Buffer.byteLength(data.prompt,'utf8'))+2048
    :prior&&!compact?prior.tokens_in+prior.added_bytes+2048:Buffer.byteLength(system+JSON.stringify(messages)+JSON.stringify(tools),'utf8')+2048;
  if(recovery===true){
    const finalCap=compact?0:Math.min(defaultMaxOutputTokens(data.model),data.model_output_limit??Infinity);
    const inputReserve=compact?reservation:reservation*2;
    if(input+inputReserve>limits.input)return 0;
    let cap=Math.min(maxTokens,limits.output-output-finalCap);
    if(limits.cost_cny!=null&&limits.input_price!=null&&limits.output_price!=null){
      const remaining=limits.cost_cny-(input+inputReserve)*limits.input_price/1_000_000-(output+finalCap)*limits.output_price/1_000_000;
      if(remaining<0)return 0;
      if(limits.output_price>0)cap=Math.min(cap,Math.floor(remaining*1_000_000/limits.output_price));
    }
    return Math.max(0,cap);
  }
  if(recovery==='repair' && data.ingest_context?.single_pass && data.ingest_context.repair_single_pass && output<limits.output) {
    maxTokens=Math.min(maxTokens,limits.output-output);
  }
  if(input+reservation>limits.input||output+maxTokens>limits.output)throw new UnrecoverableError('ingest_budget_tokens: document token limit; unfinished document is resumable');
  if(limits.cost_cny!=null&&limits.input_price!=null&&limits.output_price!=null){
    const reservedCost=((input+reservation)*limits.input_price+(output+maxTokens)*limits.output_price)/1_000_000;
    if(reservedCost>limits.cost_cny)throw new UnrecoverableError('ingest_budget_cost: configured cost limit; unfinished document is resumable');
  }
  return maxTokens;
}

async function ingestTurnAllowance(engine:BrainEngine,jobId:number,data:SubagentHandlerData):Promise<{used:number;limit:number}|null>{
  const context=data.ingest_context;
  if(!context?.turn_entity_refs)return null;
  const entities=new Set(context.turn_entity_refs);
  const tools=await engine.executeRaw<{slug:string;source_id:string}>(`SELECT COALESCE(o->>'slug',i->>'slug') slug,COALESCE(o->>'source_id',i->>'source_id',$2) source_id FROM
    (SELECT CASE WHEN jsonb_typeof(input)='string' THEN (input #>> '{}')::jsonb ELSE input END i,
      CASE WHEN jsonb_typeof(output)='string' THEN (output #>> '{}')::jsonb ELSE output END o FROM subagent_tool_executions
      WHERE job_id=$1 AND status='complete' AND tool_name IN ('brain_put_page','brain_get_page')) x`,[jobId,context.sourceId]);
  for(const tool of tools){
    if(typeof tool.slug!=='string')continue;
    const qualified=tool.slug.includes(':')?tool.slug:`${tool.source_id}:${tool.slug}`;
    if(/^[^:]+:(?:people|companies|projects|concepts)\//.test(qualified))entities.add(qualified);
  }
  const [turns]=await engine.executeRaw<{used:number}>(`SELECT count(*)::int used FROM subagent_messages WHERE job_id=$1 AND role='assistant'
    AND NOT jsonb_path_exists(content_blocks,'$[*] ? (@.type == "text" && @.truncated == true)')`,[jobId]);
  return {used:turns?.used??0,limit:Math.min(data.max_turns??20,8+2*Math.max(0,entities.size-1))};
}

export async function finalizeBeforeIngestBudget(engine:BrainEngine,jobId:number,data:SubagentHandlerData,system:string,messages:unknown,tools:unknown):Promise<boolean>{
  const turns=await ingestTurnAllowance(engine,jobId,data);
  if(turns&&turns.used>=turns.limit-1)return true;
  const cap=Math.min(defaultMaxOutputTokens(data.model),data.model_output_limit??Infinity,data.usage_limits?.output??Infinity);
  try{
    await checkIngestCallBudget(engine,jobId,data,system,messages,tools);
    const [first]=data.usage_limits?await engine.executeRaw<{prefix:number}>('SELECT (tokens_in+COALESCE(tokens_cache_read,0)+COALESCE(tokens_cache_create,0))::int prefix FROM subagent_messages WHERE job_id=$1 AND tokens_in IS NOT NULL ORDER BY message_idx LIMIT 1',[jobId]):[];
    if(first&&data.usage_limits){
      const finalMessages=[{role:'user',content:await ingestFinalPrompt(engine,jobId,data)}];
      const reserve=first.prefix+Math.max(0,Buffer.byteLength(JSON.stringify(finalMessages),'utf8')-Buffer.byteLength(data.prompt,'utf8'))+cap;
      const limits=data.usage_limits;
      const cost=limits.cost_cny!=null&&limits.input_price!=null&&limits.output_price!=null?Math.max(0,limits.cost_cny-(reserve*limits.input_price+cap*limits.output_price)/1_000_000):limits.cost_cny;
      await checkIngestCallBudget(engine,jobId,{...data,usage_limits:{...limits,input:Math.max(0,limits.input-reserve),output:Math.max(0,limits.output-cap),cost_cny:cost}},system,messages,tools,false,cap);
    }
    return false;
  }
  catch(error){if(error instanceof UnrecoverableError&&/^ingest_budget_(?:tokens|cost):/.test(error.message))return true;throw error;}
}
