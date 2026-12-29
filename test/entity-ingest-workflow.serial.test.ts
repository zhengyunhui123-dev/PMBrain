import { expectRejection } from './helpers/await-rejection.ts';
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { entityIngestTools,finalizeEntityIngest, ingestOriginField, pruneEntityIngestLinks, readIngestContract, validateIngestWrite,finalizeBeforeIngestBudget,checkIngestCallBudget } from '../src/core/pmbrain-adapters/entity-ingest-workflow.ts';
import type {ToolDef,ToolCtx} from '../src/core/minions/types.ts';
import {annotateIngestContent,activeIngestContent,ingestMentionOrigin} from '../src/core/pmbrain-adapters/ingest-provenance.ts';
import {parseMarkdown} from '../src/core/markdown.ts';
import {requestImportedEntityCapture} from '../src/core/pmbrain-adapters/entity-capture-request.ts';
import {enqueueImportedEntityCapture} from '../src/core/pmbrain-adapters/imported-entity-capture.ts';

process.env.PMBRAIN_HOME=mkdtempSync(join(tmpdir(),'pmbrain-ingest-contract-'));
let engine:BrainEngine;
const url=process.env.PMBRAIN_RELATION_TEST_DATABASE_URL;
const context={slug:'申报.xlsx',sourceId:'vault',body:'四川省商务厅牵头川商出海项目，并组织企业参加广交会。张三负责川商出海项目。',chunkBody:'四川省商务厅牵头川商出海项目，并组织企业参加广交会。张三负责川商出海项目。'};
const receipt={entities:['companies/四川省商务厅','projects/川商出海','concepts/广交会'],relations:[{from:'companies/四川省商务厅',to:'projects/川商出海',link_type:'mentions',evidence:'四川省商务厅牵头川商出海项目'}]};

test('快速维护只允许四类实体，同时仍可为新对象建页',async()=>{
  const body='张三、星河公司、星河团队和星河项目采用晨会方法。';
  const input={...context,body,chunkBody:body,quickEntitiesOnly:true};
  for(const [slug,title,type] of [['people/张三','张三','person'],['companies/星河公司','星河公司','company'],['companies/星河团队','星河团队','organization'],['projects/星河项目','星河项目','project']]){
    await validateIngestWrite(engine,input,'put_page',{slug,content:`---\ntitle: ${title}\ntype: ${type}\n---\n${title}。[Source: 申报.xlsx]`});
  }
  await expectRejection(validateIngestWrite(engine,input,'put_page',{slug:'concepts/晨会方法',content:'---\ntitle: 晨会方法\ntype: concept\n---\n晨会方法。[Source: 申报.xlsx]'}),'type');
});

test('实体查重只读取相关来源的实体，仍拒绝同名重复并允许其他来源独立对象',async()=>{
  for(let i=0;i<30;i++)await page(`notes/irrelevant-${i}`,'note',`普通资料${i}`,'普通资料正文。');
  await page('companies/other-source','company','独立公司','其他来源的对象。','other');
  const original=engine.executeRaw;
  const descriptor=Object.getOwnPropertyDescriptor(engine,'executeRaw');
  let inspected=-1;
  (engine as any).executeRaw=async(sql:string,params?:unknown[])=>{
    const rows=await original.call(engine,sql,params);
    if(sql.includes('page_aliases'))inspected=rows.length;
    return rows;
  };
  try{
    const [search] = entityIngestTools([{ name: 'brain_search', description: '', input_schema: {}, idempotent: true, async execute() { throw new Error('unexpected'); } }], context);
    expect(await search.execute({query:'独立公司'}, {engine} as ToolCtx)).toEqual([]);
    expect(inspected).toBeGreaterThanOrEqual(0);
    expect(inspected).toBeLessThanOrEqual(3);
    inspected = -1;
    const body='独立公司开始参与本地项目。';
    await validateIngestWrite(engine,{...context,body,chunkBody:body,quickEntitiesOnly:true},'put_page',{slug:'companies/local-company',content:'---\ntitle: 独立公司\ntype: company\n---\n独立公司参与项目。[Source: 申报.xlsx]'});
    expect(inspected).toBeGreaterThanOrEqual(0);expect(inspected).toBeLessThanOrEqual(3);
    const existing='四川省商务厅继续负责项目。';
    await expectRejection(validateIngestWrite(engine,{...context,body:existing,chunkBody:existing,quickEntitiesOnly:true},'put_page',{slug:'companies/duplicate',content:'---\ntitle: 四川省商务厅\ntype: organization\n---\n四川省商务厅负责项目。[Source: 申报.xlsx]'}),'existing');
  }finally{if(descriptor)Object.defineProperty(engine,'executeRaw',descriptor);else delete (engine as any).executeRaw;}
});

test('快速维护不把同名概念或公司当成项目，仍可创建有证据的新项目',async()=>{
  await page('concepts/晨光','concept','晨光平台','原有概念。');
  await page('companies/晨光','company','晨光平台','同名公司。');
  const body='晨光平台是已批准建设的软件项目。';
  const input={...context,body,chunkBody:body,quickEntitiesOnly:true};
  await validateIngestWrite(engine,input,'put_page',{slug:'projects/晨光',content:'---\ntitle: 晨光平台\ntype: project\n---\n晨光平台是软件项目。[Source: 申报.xlsx]'});
});

test('已有同名页面仍可更新，不允许用大小写或空格新建重复实体',async()=>{
  await page('companies/existing-a','company','Northwind Demo Company','原来的公司资料。');
  await page('companies/existing-b','company','Northwind Demo Company','另一个同名公司资料。');
  await engine.putPage('companies/existing-a',{type:'company',title:'Northwind Demo Company',compiled_truth:'原来的公司资料。',frontmatter:{aliases:['北风一号']}},{sourceId:'vault'});
  const body='Northwind Demo Company（北风一号）发布了新资料。';
  const input={...context,body,chunkBody:body,quickEntitiesOnly:true};
  await validateIngestWrite(engine,input,'put_page',{slug:'companies/existing-a',content:'Northwind Demo Company 发布了新资料。[Source: 申报.xlsx]'});
  const ambiguous='Northwind Demo Company 发布了新资料。';
  await expectRejection(validateIngestWrite(engine,{...input,body:ambiguous,chunkBody:ambiguous},'put_page',{slug:'companies/existing-b',content:'Northwind Demo Company 发布了新资料。[Source: 申报.xlsx]'}),'ambiguous');
  const lower='northwind demo company 发布了新资料。';
  await expectRejection(validateIngestWrite(engine,{...input,body:lower,chunkBody:lower},'put_page',{slug:'companies/new-variant',content:'---\ntitle: northwind demo company\ntype: company\n---\nnorthwind demo company 发布了新资料。[Source: 申报.xlsx]'}),'existing');
});

test('新资料重复同一事实时复用旧事实并保留新来源，同时追加不同事实',async()=>{
  const old='川商出海新增验收负责人。[Source: 申报.xlsx]';
  const first=await annotateIngestContent(engine,{...context,quickEntitiesOnly:true},'projects/川商出海',`---\ntitle: 川商出海\ntype: project\n---\n${old}`);
  await engine.putPage('projects/川商出海',parseMarkdown(first,'projects/川商出海'),{sourceId:'vault'});
  const body='川商出海新增验收负责人，项目将在六月复核。';
  await page('第二份.md','note','第二份资料',body);
  const input={...context,slug:'第二份.md',body,chunkBody:body,quickEntitiesOnly:true};
  const second=await annotateIngestContent(engine,input,'projects/川商出海','---\ntitle: 川商出海\ntype: project\n---\n川商出海新增验收负责人。[Source: 第二份.md]\n\n项目将在六月复核。[Source: 第二份.md]');
  await engine.putPage('projects/川商出海',parseMarkdown(second,'projects/川商出海'),{sourceId:'vault'});
  const saved=(await engine.getPage('projects/川商出海',{sourceId:'vault'}))!;
  expect(saved.compiled_truth.match(/川商出海新增验收负责人。/g)).toHaveLength(1);
  expect(saved.compiled_truth).toContain('项目将在六月复核。');
  expect((await activeIngestContent(engine,saved)).origins.map(origin=>origin.slug).sort()).toEqual(['申报.xlsx','第二份.md'].sort());
});

test('新项目名不能采用原文明确否定的建设对象，肯定对象继续保留',async()=>{
  const body='与赵经理中转站管理系统沟通结果：不是做中转站管理系统，是做一个应急时期的供销存管理系统。';
  const input={...context,body,chunkBody:body};
  const content=(title:string)=>`---\ntitle: ${title}\ntype: project\n---\n${title}。[Source: 申报.xlsx]`;
  await expectRejection(validateIngestWrite(engine,input,'put_page',{slug:'projects/中转站管理系统',content:content('中转站管理系统')}),'identity');
  await expectRejection(validateIngestWrite(engine,input,'put_page',{slug:'projects/赵经理中转站管理系统',content:content('赵经理中转站管理系统')}),'identity');
  await validateIngestWrite(engine,input,'put_page',{slug:'projects/供销存管理系统',content:content('供销存管理系统')});
});

test('否定的不是对象身份时仍保留项目，后文明确命名可确立同名项目',async()=>{
  const content='---\ntitle: 甲系统\ntype: project\n---\n甲系统。[Source: 申报.xlsx]';
  for(const body of ['甲系统尚未上线，计划六月启动。','甲系统不是乙系统。','此前不是做甲系统，本次确定建设甲系统。','甲系统已立项，本次不是做甲系统的财务模块。'])await validateIngestWrite(engine,{...context,body,chunkBody:body},'put_page',{slug:'projects/甲系统',content});
});

test('被否定的名称不能靠伪造正式命名说明放行，旧项目身份不被清理',async()=>{
  const body='本项目名称不是需求记录，而是需求归集系统。';
  await expectRejection(validateIngestWrite(engine,{...context,body,chunkBody:body},'put_page',{slug:'projects/需求记录',content:'---\ntitle: 需求记录\ntype: project\n---\n需求记录。[Source: 申报.xlsx]'}),'identity');
  await page('projects/中转站管理系统','project','中转站管理系统','人工保留的历史项目。');
  const negative='不是做中转站管理系统，是做供销存管理系统。';
  await validateIngestWrite(engine,{...context,body:negative,chunkBody:negative},'put_page',{slug:'projects/中转站管理系统',content:'---\ntitle: 中转站管理系统\ntype: project\n---\n否定说明。[Source: 申报.xlsx]'});
  expect((await engine.getPage('projects/中转站管理系统',{sourceId:'vault'}))?.compiled_truth).toBe('人工保留的历史项目。');
});

test('自动新建项目不能直接使用文档格式名，原文明示软件正式名称时允许',async()=>{
  const body='驾驶舱的需求记录。';const input={...context,body,chunkBody:body};
  const content='---\ntitle: 需求记录\ntype: project\n---\n需求记录。[Source: 申报.xlsx]';
  await expectRejection(validateIngestWrite(engine,input,'put_page',{slug:'projects/需求记录',content}),'identity');
  const declared='软件项目正式命名为“需求记录”，用于归集需求。';
  await validateIngestWrite(engine,{...context,body:declared,chunkBody:declared},'put_page',{slug:'projects/需求记录',content});
});

test('已有人工项目组页面继续保留，校验不改写历史类型',async()=>{
  const body='旧项目组本周补充了一项交付说明。';await page('projects/旧项目组','project','旧项目组','人工保留事实。');
  const before=await engine.getPage('projects/旧项目组',{sourceId:'vault'});
  await validateIngestWrite(engine,{...context,body,chunkBody:body},'put_page',{slug:'projects/旧项目组',content:'---\ntitle: 旧项目组\ntype: project\n---\n旧项目组补充交付说明。[Source: 申报.xlsx]'});
  expect(await engine.getPage('projects/旧项目组',{sourceId:'vault'})).toEqual(before);
});

test('同名实体自连与列表共现不形成语义边，真实来源回链继续保留',async()=>{
  for(const [body,from,to] of [['从驾驶舱出发，驾驶舱需要什么。','concepts/驾驶舱','concepts/驾驶舱'],['合同建设相关\na.站务系统\nb.中央数据库','projects/站务系统','projects/中央数据库']]){
    const input={...context,body:body!,chunkBody:body!};await page(input.slug,'note','原文',body!);
    for(const slug of new Set([from!,to!]))await page(slug,slug.startsWith('concepts/')?'concept':'project',slug.split('/').at(-1)!,`${slug.split('/').at(-1)} 原有说明。`);
    const result=await finalizeEntityIngest(engine,input,JSON.stringify({entities:[...new Set([from,to])],relations:[{from,to,link_type:'mentions',evidence:body}]}));
    expect(result.unresolved).toHaveLength(1);
    const rows=await engine.executeRaw<{from_slug:string;to_slug:string}>('SELECT f.slug AS from_slug,t.slug AS to_slug FROM links l JOIN pages f ON f.id=l.from_page_id JOIN pages t ON t.id=l.to_page_id');
    expect(rows.some(row=>row.from_slug===from&&row.to_slug===to)).toBe(false);expect(rows.some(row=>row.from_slug===input.slug&&row.to_slug===from)).toBe(true);
  }
});

test('自动新建实体不能把明确的项目组记成项目，组织类型和软件项目名称继续接受',async()=>{
  const body='家政项目组负责提供业务字段。项目组协作系统是待建设的软件项目。';const input={...context,body,chunkBody:body};
  await expectRejection(validateIngestWrite(engine,input,'put_page',{slug:'projects/家政项目组',content:'---\ntitle: 家政项目组\ntype: project\n---\n家政项目组负责提供业务字段。[Source: 申报.xlsx]'}),'entity type');
  await validateIngestWrite(engine,input,'put_page',{slug:'companies/家政项目组',content:'---\ntitle: 家政项目组\ntype: organization\n---\n家政项目组负责提供业务字段。[Source: 申报.xlsx]'});
  await validateIngestWrite(engine,input,'put_page',{slug:'projects/项目组协作系统',content:'---\ntitle: 项目组协作系统\ntype: project\n---\n项目组协作系统是待建设的软件项目。[Source: 申报.xlsx]'});
});

for(const evidence of ['张三未就职于甲公司。','张三可能就职于甲公司。','张三计划任职于甲公司。','张三是否就职于甲公司？','张三 never worked at 甲公司.','张三就职于乙公司。李四就职于甲公司。'])test(`具体任职关系不能由否定、猜测或跨句主体拼接得到：${evidence}`,async()=>{
  const input={...context,body:evidence,chunkBody:evidence};
  await page(input.slug,'note','任职原文',evidence);await page('people/张三','person','张三','张三。');await page('companies/甲公司','company','甲公司','甲公司。');
  const result=await finalizeEntityIngest(engine,input,JSON.stringify({entities:['people/张三','companies/甲公司'],relations:[{from:'people/张三',to:'companies/甲公司',link_type:'works_at',evidence}]}));
  expect(result.unresolved).toHaveLength(1);expect(await engine.executeRaw("SELECT id FROM links WHERE link_type='works_at'")).toHaveLength(0);
  expect(await engine.executeRaw("SELECT id FROM links WHERE link_type='mentions'")).toHaveLength(4);
});

test('肯定任职事实继续形成关系，另一分句的否定不影响该事实',async()=>{
  const evidence='张三就职于甲公司，但不负责预算。';const input={...context,body:evidence,chunkBody:evidence};
  await page(input.slug,'note','任职原文',evidence);await page('people/张三','person','张三','张三。');await page('companies/甲公司','company','甲公司','甲公司。');
  const result=await finalizeEntityIngest(engine,input,JSON.stringify({entities:['people/张三','companies/甲公司'],relations:[{from:'people/张三',to:'companies/甲公司',link_type:'works_at',evidence}]}));
  expect(result.unresolved).toHaveLength(0);expect(await engine.executeRaw("SELECT id FROM links WHERE link_type='works_at'")).toHaveLength(1);
});
async function page(slug:string,type:string,title:string,body:string,sourceId='vault'){
  await engine.putPage(slug,{type:type as any,title,compiled_truth:body,timeline:'',frontmatter:{}},{sourceId});
}
beforeAll(async()=>{
  if(url)assertSafeE2eDatabaseUrl(url);
  engine=url?new PostgresEngine():new PGLiteEngine();
  await engine.connect(url?{database_url:url}:{});await engine.initSchema();
},60_000);
beforeEach(async()=>{
  await resetPgliteState(engine as PGLiteEngine);
  await engine.executeRaw("INSERT INTO sources(id,name) VALUES('vault','Vault'),('other','Other') ON CONFLICT DO NOTHING");
  await page(context.slug,'note','申报',context.body);
  for(const [slug,type,title] of [['companies/四川省商务厅','organization','四川省商务厅'],['projects/川商出海','project','川商出海'],['concepts/广交会','concept','广交会']]){
    await page(slug!,type!,title!,`${title}。[Source: 申报.xlsx]`);
  }
});
afterAll(async()=>{await engine.disconnect();},60_000);

test('实际读取完整上游 ingest 契约，包含来源、回链、关系、时间线和状态规则',()=>{
  const contract=readIngestContract();
  for(const text of ['Create cross-reference links','Back-link all entities','Timeline merge','Notability Gate','State sections'])expect(contract).toContain(text);
});

test('项目和概念只按模型明确识别的原文证据入链，完成前读回每条关系，重复不增加',async()=>{
  const first=await finalizeEntityIngest(engine,context,JSON.stringify(receipt));
  expect(first.verified).toBe(true);expect(first.entities).toHaveLength(3);
  const pairs=await engine.executeRaw<{f:string;t:string}>(`SELECT f.slug f,t.slug t FROM links l JOIN pages f ON f.id=l.from_page_id JOIN pages t ON t.id=l.to_page_id WHERE l.origin_field=$1`,[ingestOriginField(context)]);
  expect(pairs.some(x=>x.f===context.slug&&x.t==='concepts/广交会')).toBe(true);
  expect(pairs.some(x=>x.f==='projects/川商出海'&&x.t===context.slug)).toBe(true);
  const again=await finalizeEntityIngest(engine,context,JSON.stringify(receipt));
  expect(again.linksCreated).toBe(0);
  expect(await engine.executeRaw('SELECT id FROM links')).toHaveLength(pairs.length);
});

test('原文引号和空白不会拒绝真实项目名称，名称字符不符仍拒绝',async()=>{
  const quoted={...context,body:'省商务厅启动“川商出海”应用场景。',chunkBody:'省商务厅启动“川商出海”应用场景。'};
  await validateIngestWrite(engine,quoted,'put_page',{slug:'projects/川商出海',content:'---\ntitle: 川商出海应用场景\ntype: project\n---\n项目。[Source: 申报.xlsx]'});
  await expectRejection(validateIngestWrite(engine,quoted,'put_page',{slug:'projects/海',content:'---\ntitle: 川企出海应用场景\ntype: project\n---\n项目。[Source: 申报.xlsx]'}), 'evidence');
});

test('更新没有重复 frontmatter 时继承实体身份，不能把英文 slug 当中文标题重建',async()=>{
  await validateIngestWrite(engine,context,'put_page',{slug:'projects/川商出海',content:'增加项目事实。[Source: 申报.xlsx]'});
  const content=await annotateIngestContent(engine,context,'projects/川商出海','增加项目事实。[Source: 申报.xlsx]');
  expect(parseMarkdown(content,'projects/川商出海').title).toBe('川商出海');
});

test.each([
  '晨星平台（简称“晨星”）发布新版。',
  '晨星平台，以下简称晨星。',
  '晨星是晨星平台的简称。',
])('自动项目别名接受原文明确的同名说明：%s',async body=>{
  await validateIngestWrite(engine,{...context,body,chunkBody:'晨星平台发布新版。'},'put_page',{slug:'projects/morning',content:'---\ntitle: 晨星平台\ntype: project\naliases: [晨星]\n---\n发布新版。[Source: 申报.xlsx]'});
});

test.each([
  '晨星平台包含驾驶舱模块。',
  '晨星平台包含驾驶舱，模块简称驾驶舱。',
  '晨星平台（简称驾驶舱管理系统）已启动。',
  '另一个平台简称驾驶舱。晨星平台启动。',
  '驾驶舱完成升级。',
])('自动项目别名不能用模块词或局部匹配绕过身份依据：%s',async body=>{
  await expectRejection(validateIngestWrite(engine,{...context,body,chunkBody:body},'put_page',{slug:'projects/morning',content:'---\ntitle: 晨星平台\ntype: project\naliases: [驾驶舱]\n---\n晨星平台简称驾驶舱。[Source: 申报.xlsx]'}),'alias');
});

test('自动补充保留已有手动别名，拒绝新增泛称且不落库，改类型也不能绕过',async()=>{
  const old=(await engine.getPage('projects/川商出海',{sourceId:'vault'}))!;
  await engine.putPage(old.slug,{...old,frontmatter:{aliases:['驾驶舱']}},{sourceId:'vault'});
  const onlyAlias={...context,body:'驾驶舱已启用。',chunkBody:'驾驶舱已启用。'};
  await validateIngestWrite(engine,onlyAlias,'put_page',{slug:old.slug,content:'新增事实。[Source: 申报.xlsx]'});
  await validateIngestWrite(engine,onlyAlias,'put_page',{slug:old.slug,content:'---\ntitle: 川商出海\ntype: project\naliases: [驾驶舱]\n---\n新增事实。[Source: 申报.xlsx]'});
  const before=await engine.getPage(old.slug,{sourceId:'vault'});let executed=false;
  const [tool]=entityIngestTools([{name:'put_page',description:'write',input_schema:{},idempotent:true,async execute(){executed=true;return {};}}],context);
  await expectRejection(tool!.execute({slug:old.slug,content:'---\ntitle: 川商出海\ntype: concept\naliases: [驾驶舱, 广交会]\n---\n新增事实。[Source: 申报.xlsx]'},{engine,jobId:1} as ToolCtx),'alias');
  expect(executed).toBe(false);expect(await engine.getPage(old.slug,{sourceId:'vault'})).toEqual(before);
});

test('新增别名的证据必须对应已有项目身份，不能先改标题再借用模块简称',async()=>{
  const body='川商出海包含驾驶舱模块。驾驶舱（简称看板）已经启用。';
  await expectRejection(validateIngestWrite(engine,{...context,body,chunkBody:body},'put_page',{slug:'projects/川商出海',content:'---\ntitle: 驾驶舱\ntype: project\naliases: [看板]\n---\n新增事实。[Source: 申报.xlsx]'}),'alias');
});

test('更新保留既有事实与时间线，只有当前状态被当前状态取代',async()=>{
  const old=await engine.getPage('projects/川商出海',{sourceId:'vault'});
  await engine.putPage('projects/川商出海',{...old!,compiled_truth:'人工事实，不能丢失。\n\n## State\n\n旧状态。',timeline:'2026-01-01 历史事项。'},{sourceId:'vault'});
  const updated=parseMarkdown(await annotateIngestContent(engine,context,'projects/川商出海','---\ntitle: 川商出海\ntype: project\n---\n新事实。[Source: 申报.xlsx]\n\n## State\n\n新状态。[Source: 申报.xlsx]'),'projects/川商出海');
  expect(updated.compiled_truth).toContain('人工事实，不能丢失。');expect(updated.compiled_truth).not.toContain('旧状态。');
  expect(updated.compiled_truth).toContain('新状态。');expect(updated.timeline).toContain('历史事项');
});

test('更新保留老别名、标签和隐私边界，不能覆盖原始资料页',async()=>{
  const old=await engine.getPage('projects/川商出海',{sourceId:'vault'});
  await engine.putPage('projects/川商出海',{...old!,frontmatter:{aliases:['出海项目'],private:true}},{sourceId:'vault'});
  await engine.addTag('projects/川商出海','已核实',{sourceId:'vault'});
  const updated=parseMarkdown(await annotateIngestContent(engine,context,'projects/川商出海','---\ntitle: 川商出海\ntype: project\nprivate: false\naliases: [川商项目]\n---\n补充事实。[Source: 申报.xlsx]'),'projects/川商出海');
  expect(updated.frontmatter.aliases).toEqual(['出海项目','川商项目']);expect(updated.frontmatter.private).toBe(true);expect(updated.tags).toContain('已核实');
  await expectRejection(validateIngestWrite(engine,context,'put_page',{slug:context.slug,content:'---\ntitle: 川商出海\ntype: project\n---\n假更新。[Source: 申报.xlsx]'}), 'original document');
});

test('导入请求合并确切资料并能在重启后入队，旧无范围请求保留且不会隐式整库扫描',async()=>{
  const key='dream.entity_capture.pending.vault';
  await engine.setConfig('version','134');
  await engine.setConfig(key,'legacy-uuid');
  expect(await enqueueImportedEntityCapture(engine,async()=>true)).toEqual([]);
  expect(await engine.getConfig(key)).toBe('legacy-uuid');
  for(const slug of ['新增.md','修改.md','新增.md'])await engine.transaction(tx=>requestImportedEntityCapture(tx,'vault',{slug,type:'note',compiled_truth:'四川省商务厅工作材料。',frontmatter:{}}));
  expect(JSON.parse((await engine.getConfig(key))!).slugs).toEqual(['新增.md','修改.md']);
  const jobs=await enqueueImportedEntityCapture(engine,async()=>true);
  const [row]=await engine.executeRaw<{slugs:string[]}>('SELECT data->\'task\'->\'input\'->\'slugs\' slugs FROM minion_jobs WHERE id=$1',[jobs[0]]);
  expect(row?.slugs).toEqual(['新增.md','修改.md']);
  expect(await engine.getConfig(key)).toBeNull();
});

test('假实体、无原文证据和错目标不能落库，也不能把缺少结果的子任务当作完成',async()=>{
  await expectRejection(finalizeEntityIngest(engine,context,'整理完成'), 'receipt');
  await expectRejection(finalizeEntityIngest(engine,context,'{"entities":[],"relations":[],"no_entities":true}',['projects/川商出海']), 'omits');
  await expectRejection(finalizeEntityIngest(engine,context,JSON.stringify({...receipt,entities:['projects/不存在']})));
  await expectRejection(validateIngestWrite(engine,context,'put_page',{slug:'people/虚构人物',content:'---\ntitle: 虚构人物\ntype: person\n---\n[Source: 申报.xlsx]'}), 'evidence');
  expect(await engine.executeRaw('SELECT id FROM links')).toHaveLength(0);
});

test('新实体缺少 YAML 身份明确报错，显式更新尊重中文标题和类型并保留旧名',async()=>{
  await expectRejection(validateIngestWrite(engine,context,'put_page',{slug:'people/zhang-san',content:'# 张三\n[Source: 申报.xlsx]'}), 'YAML frontmatter title and type');
  const updated=parseMarkdown(await annotateIngestContent(engine,context,'projects/川商出海','---\ntitle: 川商出海项目\ntype: project\n---\n新增事实。[Source: 申报.xlsx]'),'projects/川商出海');
  expect(updated.title).toBe('川商出海项目');expect(updated.type).toBe('project');expect(updated.frontmatter.aliases).toContain('川商出海');
});

test('同一未变化分块的实体重试不会重读或重写，仍须列入完整验收回执',async()=>{
  let calls=0;
  const base:ToolDef={name:'brain_get_page',description:'read',input_schema:{},idempotent:true,async execute(){calls++;return {status:'ok'};}};
  const acknowledged={...context,acknowledged:['vault:projects/川商出海']};
  const wrapped=entityIngestTools([base,{...base,name:'brain_put_page'}],acknowledged);
  const ctx={engine,jobId:1} as ToolCtx;
  expect(await wrapped[0]!.execute({slug:'projects/川商出海'},ctx)).toMatchObject({status:'unchanged'});
  expect(await wrapped[1]!.execute({slug:'vault:projects/川商出海',content:'不能写入'},ctx)).toMatchObject({status:'unchanged',ingest_links_created:0});
  expect(calls).toBe(0);
  await expectRejection(finalizeEntityIngest(engine,acknowledged,JSON.stringify({entities:['companies/四川省商务厅'],relations:[]}),acknowledged.acknowledged), 'omits');
});

test('批量查重逐个名称返回实体身份，近似名称提示核对而不自动合并或创建重复页',async()=>{
  const base:ToolDef={name:'brain_search',description:'search',input_schema:{},idempotent:true,async execute(){throw new Error('不应使用原始全文搜索');}};
  const [search]=entityIngestTools([base],context);
  const found=await search!.execute({query:'商务厅,川商出海,广交会'},{engine,jobId:1} as ToolCtx) as Array<{slug:string}>;
  expect(found.map(row=>row.slug)).toContain('vault:companies/四川省商务厅');expect(found.map(row=>row.slug)).toContain('vault:projects/川商出海');
  await expectRejection(validateIngestWrite(engine,context,'put_page',{slug:'projects/new-name',content:'---\ntitle: 川商出海项目\ntype: project\n---\n新事实。[Source: 申报.xlsx]'}), 'verify existing entity');
  expect(await engine.getPage('projects/new-name',{sourceId:'vault'})).toBeNull();
});

test('共享默认实体的确切路径由程序解析，读写和时间线复用同一 Source，当前 Source 仍优先',async()=>{
  await page('people/张三','person','张三','张三负责川商出海。','default');
  const calls:Array<Record<string,unknown>>=[];
  const base:ToolDef={name:'brain_get_page',description:'read',input_schema:{},idempotent:true,async execute(input){calls.push(input as Record<string,unknown>);return {slug:'people/张三',source_id:'default'};}};
  const wrapped=entityIngestTools([base,{...base,name:'brain_add_timeline_entry'}],{...context,chunkBody:context.chunkBody+'2026-10-09 张三负责川商出海项目。'});
  const ctx={engine,jobId:1} as ToolCtx;
  expect(await wrapped[0]!.execute({slug:'people/张三'},ctx)).toMatchObject({source_id:'default'});
  expect(calls[0]?.slug).toBe('default:people/张三');
  await wrapped[1]!.execute({slug:'people/张三',date:'2026-10-09',summary:'张三负责川商出海项目。',source:context.slug},ctx);
  expect(calls[1]?.slug).toBe('default:people/张三');
  await page('people/张三','person','张三','张三负责川商出海。');
  await wrapped[0]!.execute({slug:'people/张三'},ctx);expect(calls[2]?.slug).toBe('vault:people/张三');
});

test('预算必须同时留出下一轮和最终回执，不能把最后的验收 Token 花掉',async()=>{
  const [job]=await engine.executeRaw<{id:number}>("INSERT INTO minion_jobs(name,queue,status,data) VALUES('subagent','test','active','{}') RETURNING id");
  await engine.executeRaw("INSERT INTO subagent_messages(job_id,message_idx,role,content_blocks,tokens_in,tokens_out) VALUES($1,0,'assistant','[]',30000,100)",[job!.id]);
  const data:any={prompt:'原文',ingest_context:context,usage_limits:{input:70000,output:20000,cost_cny:null,input_price:null,output_price:null}};
  await checkIngestCallBudget(engine,job!.id,data,'ingest',[],[]);
  expect(await finalizeBeforeIngestBudget(engine,job!.id,data,'ingest',[],[])).toBe(true);
  await checkIngestCallBudget(engine,job!.id,data,'ingest',[{role:'user',content:'原文和结果'}],[],true);
});

test('无证据的候选关系单独记录原因，不能阻止有效来源关联或伪造关系类型',async()=>{
  const result=await finalizeEntityIngest(engine,context,JSON.stringify({...receipt,relations:[{...receipt.relations[0],link_type:'owns'}]}));
  expect(result.unresolved[0]?.reason).toContain('unsupported');
  expect(await engine.executeRaw("SELECT id FROM links WHERE link_type='owns'")).toHaveLength(0);
  expect(await engine.executeRaw("SELECT id FROM links WHERE link_type='mentions'")).toHaveLength(6);
});

test('Source 优先当前再 default，不能借同名实体写到另一个 Source',async()=>{
  await page('people/张三','person','张三','其他来源资料。','other');
  await expectRejection(finalizeEntityIngest(engine,context,JSON.stringify({entities:['other:people/张三'],relations:[]})), 'source');
  await page('people/张三','person','张三','共享人物。','default');
  const result=await finalizeEntityIngest(engine,context,JSON.stringify({entities:['people/张三'],relations:[]}));
  expect(result.entities[0]?.sourceId).toBe('default');
  const rows=await engine.executeRaw<{source:string}>(`SELECT t.source_id source FROM links l JOIN pages f ON f.id=l.from_page_id JOIN pages t ON t.id=l.to_page_id WHERE f.slug=$1 AND f.source_id='vault'`,[context.slug]);
  expect(rows.map(x=>x.source)).toEqual(['default']);
});

test('资料修改和删除清理其自动关系，原文、其他 Source 与人工关系保留',async()=>{
  await finalizeEntityIngest(engine,context,JSON.stringify(receipt));
  await engine.addLink('companies/四川省商务厅','projects/川商出海','人工核实','owns','manual',undefined,undefined,{fromSourceId:'vault',toSourceId:'vault'});
  await page(context.slug,'note','申报','只提到四川省商务厅，原来的项目关系已删除。');
  await pruneEntityIngestLinks(engine,'vault');
  const left=await engine.executeRaw<{origin_field:string|null}>('SELECT origin_field FROM links');
  expect(left).toHaveLength(1);expect(left[0]?.origin_field).toBeNull();
  await page(context.slug,'note','申报',context.body);
  await finalizeEntityIngest(engine,context,JSON.stringify(receipt));
  await engine.softDeletePage(context.slug,{sourceId:'vault'});await pruneEntityIngestLinks(engine,'vault');
  expect(await engine.executeRaw('SELECT id FROM links')).toHaveLength(1);
  expect((await engine.getPage(context.slug,{sourceId:'vault',includeDeleted:true}))?.compiled_truth).toBe(context.body);
});

test('来源变化后旧生成事实保留在实体正文，但不再派生有效关系；用户后改的事实保留',async()=>{
  const markdown=await annotateIngestContent(engine,context,'projects/川商出海','---\ntitle: 川商出海\ntype: project\n---\n四川省商务厅牵头 [[companies/四川省商务厅]]。[Source: 申报.xlsx]\n人工确认另有 [[concepts/广交会]]。');
  const parsed=parseMarkdown(markdown,'projects/川商出海');
  await engine.putPage('projects/川商出海',parsed,{sourceId:'vault'});
  const {prepareLinkReconciliation}=await import('../src/core/link-reconciliation.ts');
  await (await prepareLinkReconciliation(engine))('projects/川商出海','vault');
  await page(context.slug,'note','申报','本项目已改为另一个单位牵头。');
  const stored=await engine.getPage('projects/川商出海',{sourceId:'vault'});
  const active=await activeIngestContent(engine,stored!);
  expect(stored?.compiled_truth).toContain('四川省商务厅');expect(active.compiled_truth).not.toContain('四川省商务厅');
  expect(active.compiled_truth).toContain('人工确认');
  await (await prepareLinkReconciliation(engine))('projects/川商出海','vault');
  const links=await engine.getLinks('projects/川商出海',{sourceId:'vault'});
  expect(links.some(link=>link.to_slug==='companies/四川省商务厅')).toBe(false);
  expect(links.some(link=>link.to_slug==='concepts/广交会')).toBe(true);
});

test('清理一份资料仅删除有该来源凭据的 NER，其他资料的正文提及和历史 typed NER 保留',async()=>{
  await page('companies/shared','organization','共享单位','张三和李四负责历史项目。','default');
  await page('people/张三','person','张三','张三的历史档案。','default');
  await page('people/李四','person','李四','李四的历史档案。','default');
  const content='---\ntitle: 共享单位\ntype: organization\n---\n张三和李四负责历史项目。\n四川省商务厅牵头川商出海。[Source: 申报.xlsx]';
  const parsed=parseMarkdown(await annotateIngestContent(engine,context,'default:companies/shared',content),'companies/shared');
  await engine.putPage('companies/shared',parsed,{sourceId:'default'});
  await engine.addLinksBatch([
    {from_slug:'companies/shared',from_source_id:'default',to_slug:'people/李四',to_source_id:'default',link_type:'mentions',link_source:'mentions',link_kind:'plain'},
    {from_slug:'companies/shared',from_source_id:'default',to_slug:'people/张三',to_source_id:'default',link_type:'works_at',link_source:'mentions',link_kind:'typed_ner'},
    {from_slug:'companies/shared',from_source_id:'default',to_slug:'companies/四川省商务厅',to_source_id:'vault',link_type:'works_at',link_source:'mentions',link_kind:'typed_ner',...ingestMentionOrigin(parsed.frontmatter,parsed.compiled_truth,parsed.compiled_truth.indexOf('四川省商务厅'))},
  ]);
  await page(context.slug,'note','申报','这份资料不再提供原来的项目与单位关系。');
  await pruneEntityIngestLinks(engine,'vault');
  const rows=await engine.executeRaw<{to_slug:string;link_kind:string}>("SELECT t.slug to_slug,l.link_kind FROM links l JOIN pages f ON f.id=l.from_page_id JOIN pages t ON t.id=l.to_page_id WHERE f.source_id='default' AND f.slug='companies/shared'");
  expect(rows.some(row=>row.to_slug==='people/张三'&&row.link_kind==='typed_ner')).toBe(true);
  expect(rows.some(row=>row.to_slug==='people/李四'&&(row.link_kind==='plain'||row.link_kind==null))).toBe(true);
  expect(rows.some(row=>row.to_slug==='companies/四川省商务厅')).toBe(false);
  expect((await engine.getPage('companies/shared',{sourceId:'default'}))?.compiled_truth).toContain('四川省商务厅');
});

test('修改资料重新确认的同一条事实更新来源版本，不会因旧凭据继续被隐藏',async()=>{
  const content='---\ntitle: 川商出海\ntype: project\n---\n四川省商务厅牵头 [[companies/四川省商务厅]]。[Source: 申报.xlsx]';
  await engine.putPage('projects/川商出海',parseMarkdown(await annotateIngestContent(engine,context,'projects/川商出海',content),'projects/川商出海'),{sourceId:'vault'});
  const changed={...context,body:context.body+'补充当前工作说明。',chunkBody:context.chunkBody+'补充当前工作说明。'};
  await page(context.slug,'note','申报',changed.body);
  await engine.putPage('projects/川商出海',parseMarkdown(await annotateIngestContent(engine,changed,'projects/川商出海',content),'projects/川商出海'),{sourceId:'vault'});
  const active=await activeIngestContent(engine,(await engine.getPage('projects/川商出海',{sourceId:'vault'}))!);
  expect(active.compiled_truth).toContain('四川省商务厅');expect(active.origins).toHaveLength(1);
});

test('真实 NER 抽取给新生成事实记录原文归属，原文变化后只清理这条关系',async()=>{
  const source={slug:'ner.txt',sourceId:'vault',body:'Dana works at Acme Example.',chunkBody:'Dana works at Acme Example.'};
  await page(source.slug,'note','原始任职资料',source.body);
  await page('companies/acme','company','Acme Example','Acme Example 的历史档案。');
  const content='---\ntitle: Dana\ntype: person\n---\nDana works at Acme Example. [Source: ner.txt]';
  await engine.putPage('people/dana',parseMarkdown(await annotateIngestContent(engine,source,'people/dana',content),'people/dana'),{sourceId:'vault'});
  await engine.setConfig('schema_pack','gbrain-base');
  const {extractNerLinks}=await import('../src/core/extract-ner.ts');
  expect((await extractNerLinks(engine,{sourceIdFilter:'vault',slugs:['people/dana']})).created).toBe(1);
  const rows=await engine.executeRaw<{origin_field:string}>("SELECT l.origin_field FROM links l JOIN pages f ON f.id=l.from_page_id WHERE f.slug='people/dana' AND l.link_kind='typed_ner'");
  expect(rows[0]?.origin_field).toStartWith('ingest_ner:vault:');
  await page(source.slug,'note','原始任职资料','Dana 的任职信息已移除。');
  await pruneEntityIngestLinks(engine,'vault');
  expect(await engine.executeRaw("SELECT l.id FROM links l JOIN pages f ON f.id=l.from_page_id WHERE f.slug='people/dana' AND l.link_kind='typed_ner'")).toHaveLength(0);
});

test('同一份清单批量解析实体和核对关系，缺一条就回滚，重放不重复写入', async () => {
  const counted = Object.create(engine) as BrainEngine;
  let catalogs = 0, checks = 0, omit = true;
  counted.executeRaw = (async (sql: string, args?: unknown[]) => {
    if (sql.includes('page_aliases')) catalogs++;
    return engine.executeRaw(sql, args);
  }) as BrainEngine['executeRaw'];
  counted.transaction = run => engine.transaction(tx => run(new Proxy(tx, {
    get(target, key) {
      if (key === 'addLinksBatch') return (rows: Parameters<BrainEngine['addLinksBatch']>[0]) => target.addLinksBatch(omit ? rows.slice(0,-1) : rows);
      if (key === 'executeRaw') return (sql: string, args?: unknown[]) => {
        if (/\b(?:FROM|JOIN) links l\b/.test(sql)) checks++;
        return target.executeRaw(sql, args);
      };
      return Reflect.get(target, key);
    },
  })));
  const text = JSON.stringify(receipt);
  await expectRejection(finalizeEntityIngest(counted, context, text), 'relationship readback failed');
  expect(await engine.executeRaw('SELECT id FROM links WHERE origin_field=$1',[ingestOriginField(context)])).toHaveLength(0);
  omit = false;
  catalogs = checks = 0;
  const first = await finalizeEntityIngest(counted, context, text);
  expect(first.entities).toHaveLength(3);
  expect(first.linksCreated).toBe(7);
  console.log('LINK_READS',engine.kind,catalogs,checks);
  expect(catalogs).toBeLessThanOrEqual(2);
  expect(checks).toBe(1);
  await finalizeEntityIngest(counted, context, text);
  expect(await engine.executeRaw('SELECT id FROM links WHERE origin_field=$1',[ingestOriginField(context)])).toHaveLength(7);
}, 60000);

test('清理关联只返回失效来源，长文和有效来源不进入应用层，旧版本仅清一次',async()=>{
  const original=engine.executeRaw.bind(engine);
  const slug='notes/provenance';
  const body='独立长文。'.repeat(20000);
  await page(slug,'note','来源',body);
  const link={from_slug:'companies/四川省商务厅',to_slug:'projects/川商出海',from_source_id:'vault',to_source_id:'vault',origin_source_id:'vault',origin_slug:slug,link_source:'manual' as const};
  for(const [index,text] of [body,body+'变更一',body+'变更二'].entries()){
    await engine.addLinksBatch([{...link,link_type:'proof'+index,origin_field:ingestOriginField({sourceId:'vault',body:text})}]);
  }
  const sizes:number[]=[];
  const measured=Object.create(engine) as BrainEngine;
  measured.executeRaw=async <T>(sql:string,params?:unknown[])=>{
    const rows=await original<T>(sql,params);
    sizes.push(Buffer.byteLength(JSON.stringify(rows)));
    return rows;
  };
  expect(await pruneEntityIngestLinks(measured,'other')).toBe(0);
  expect(await pruneEntityIngestLinks(measured,'vault')).toBe(2);
  expect(await pruneEntityIngestLinks(measured,'vault')).toBe(0);
  expect((await original("SELECT link_type FROM links WHERE link_type LIKE 'proof%'"))).toEqual([{link_type:'proof0'}]);
  console.log('prune peak response',Math.max(...sizes));
  expect(Math.max(...sizes)).toBeLessThan(1024);
});

test('原文在识别期间转为私有时拒绝实体写入和回执结算',async()=>{
  let writes=0;
  const tool:ToolDef={name:'brain_put_page',description:'',input_schema:{},idempotent:true,async execute(){writes++;return {status:'ok'};}};
  const [write]=entityIngestTools([tool],context);
  for(const privacy of [{private:true},{visibility:'private'}]){
    await engine.putPage(context.slug,{type:'note',title:'申报',compiled_truth:context.body,frontmatter:privacy},{sourceId:context.sourceId});
    expect((await engine.getPage(context.slug,{sourceId:context.sourceId}))?.frontmatter).toMatchObject(privacy);
    await expectRejection(write!.execute({slug:'people/张三',content:'---\ntitle: 张三\ntype: person\n---\n张三负责川商出海项目。[Source: 申报.xlsx]'},{engine,jobId:1} as ToolCtx),'source changed');
    expect(writes).toBe(0);
    await expectRejection(finalizeEntityIngest(engine,context,JSON.stringify(receipt)),'source changed');
  }
});
