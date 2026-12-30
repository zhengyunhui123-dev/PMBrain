import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { buildContextDelta, buildContextPack } from '../src/core/context/context-pack.ts';
import { appendCheckpointManifest, getSessionContextState } from '../src/core/context/session-state.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';

const url = process.env.PMBRAIN_AMBIENT_TEST_DATABASE_URL;
if (url) assertSafeE2eDatabaseUrl(url);
const engine: BrainEngine = url ? new PostgresEngine() : new PGLiteEngine();
const sourceId = 'continuity-' + randomUUID();

beforeAll(async () => {
  await engine.connect(url ? { database_url: url } : {});
  await engine.initSchema();
  await engine.executeRaw('INSERT INTO sources (id,name) VALUES ($1,$1)', [sourceId]);
}, 60000);
afterAll(async () => engine.disconnect());

test('会话增量在同毫秒内按微秒续读，相同时间的页面和事实只交付一次', async () => {
  for (const [count, fraction] of [[105,'000001'],[50,'000002'],[51,'000999']] as const) {
    const sessionId = 'ties-' + count;
    const stamp = `2026-01-01T00:00:01.${fraction}Z`;
    await engine.executeRaw(`INSERT INTO pages (slug,source_id,type,title,compiled_truth,timeline,updated_at)
      SELECT $1::text||i,$2,'note','验收','','',$3::text::timestamptz FROM generate_series(1,$4::int) i`,[sessionId,sourceId,stamp,count]);
    await engine.executeRaw(`INSERT INTO facts (source_id,fact,kind,source,valid_from,confidence,visibility,created_at)
      SELECT $1,$2::text||i,'fact','验收纪要',$3::text::timestamptz,0.9,'world',$3::text::timestamptz FROM generate_series(1,$4::int) i`,[sourceId,sessionId,stamp,count]);
    const pages = new Set<string>(), facts = new Set<number>();
    for (let i=0; i<=Math.ceil(count/50); i++) {
      const delta = await buildContextDelta(engine,{sourceId,sessionId,since:i===0?stamp:undefined});
      const remaining = Math.max(0,count-50*i);
      expect(delta.pages).toHaveLength(Math.min(50,remaining));
      expect(delta.facts).toHaveLength(Math.min(50,remaining));
      expect(delta.overflow).toBe(remaining>50);
      if (remaining>0) {
        expect(delta.pages[0]!.updated_at).toBe(stamp);
        expect(delta.facts[0]!.created_at).toBe(stamp);
      }
      for(const page of delta.pages) pages.add(page.slug);
      for(const fact of delta.facts) facts.add(fact.id);
    }
    expect(pages.size).toBe(count);
    expect([...pages].every(slug=>slug.startsWith(sessionId))).toBe(true);
    expect(facts.size).toBe(count);
  }
},30000);

test('恢复时采用最新标题，十条失效记录不能挤掉仍有效的项目',async()=>{
  const sessionId='restore';
  const links=Array.from({length:12},(_,i)=>({slug:'notes/review-'+i,title:'旧版范围'+i}));
  await engine.executeRaw(`INSERT INTO pages (slug,source_id,type,title,compiled_truth,timeline,frontmatter)
    SELECT 'notes/review-'||i,$1,'note','北斗项目验收'||i,'','',jsonb_build_object('private',i=10)
    FROM generate_series(10,11) i`,[sourceId]);
  await appendCheckpointManifest(engine,sourceId,null,sessionId,links,'review');
  for(const excludePrivate of [true,false]){
    const pack=await buildContextPack(engine,{sourceId,sessionId,excludePrivate});
    expect(pack.checkpoints.map(row=>row.slug)).toEqual(links.slice(excludePrivate?11:10).map(row=>row.slug));
    expect(pack.text).not.toContain('旧版范围');
    const current=await buildContextPack(engine,{sourceId,sessionId,excludePrivate,query:'北斗项目什么时候验收？'});
    expect(current.text).toContain('北斗项目验收11');
  }
});

test('项目改期后上下文和增量返回同一条可查证事实，排除撤回和私有出处',async()=>{
  const { operationsByName }=await import('../src/core/operations.ts');
  const ctx={engine,sourceId,remote:true,config:{engine:engine.kind},dryRun:false,logger:{info(){},warn(){},error(){}}};
  const since='2025-02-01T00:00:00Z';
  const slug='notes/private-origin';
  await engine.putPage(slug,{type:'note',title:'内部讨论',compiled_truth:'内部',frontmatter:{private:true}},{sourceId});
  const [active]=await engine.executeRaw<{id:number}>(`INSERT INTO facts(source_id,fact,kind,source,valid_from,confidence,visibility,created_at,source_markdown_slug,expired_at)
    VALUES ($1,'天枢项目验收改到周一','fact','项目例会',$2,0.9,'world',$2,NULL,NULL),
           ($1,'天枢项目验收原定周五','fact','旧会',$2,0.9,'world',$2,NULL,now()),
           ($1,'天枢项目内部意见','fact','内部会议',$2,0.9,'world',$2,$3,NULL) RETURNING id`,[sourceId,since,slug]);
  const token='sk-'+'a'.repeat(30);
  await engine.executeRaw(`INSERT INTO facts(source_id,fact,kind,source,valid_from,confidence,visibility,created_at)
    VALUES ($1,'天枢项目维持原预算','fact',$2,$3,0.9,'world',$3)`,[sourceId,'会议 '+token,since]);
  for(const op of ['context_pack','delta']){
    const data=await operationsByName[op]!.handler(ctx,{session_id:op,query:'天枢项目什么时候验收？',since}) as {facts:Array<{fact:string;fact_id:string;provenance:string}>};
    const facts=data.facts.filter(row=>row.fact.includes('天枢项目'));
    expect(JSON.stringify(data)).not.toContain(token);
    expect(facts).toHaveLength(2);
    expect(facts.find(row=>row.fact.includes('改到'))).toMatchObject({fact:'天枢项目验收改到周一',fact_id:String(active!.id),provenance:'项目例会'});
    expect(JSON.stringify(data)).not.toContain('内部意见');
  }
},30000);

test('页面比事实晚一微秒时，会话共同进度保留较早时间',async()=>{
  const sessionId='mixed';
  const since='2099-01-01T00:00:00.000001Z';
  await engine.executeRaw(`INSERT INTO pages (slug,source_id,type,title,compiled_truth,timeline,updated_at)
    VALUES ('notes/later',$1,'note','进度','','','2099-01-01T00:00:00.000002Z')`,[sourceId]);
  const result=await buildContextDelta(engine,{sourceId,sessionId,since});
  expect(result.pages.map(row=>row.slug)).toEqual(['notes/later']);
  expect(result.facts).toHaveLength(0);
  expect((await getSessionContextState(engine,sourceId,null,sessionId))?.last_wake_at).toBe(since);
});

test('预算变更同时进入项目上下文和知识助手引用，按文档日期排序并保留提案原话',async()=>{
  const {operationsByName}=await import('../src/core/operations.ts');
  const {recallWorkbenchMemory}=await import('../src/product/workbench/memory.ts');
  const slug='projects/beidou';
  const ctx={engine,sourceId,remote:true,config:{engine:engine.kind},dryRun:false,logger:{info(){},warn(){},error(){}}};
  const [target]=await engine.executeRaw<{id:number}>(`INSERT INTO pages(source_id,slug,title,type,compiled_truth,effective_date)
    VALUES($1,$2,'北斗项目','project','北斗项目初始预算100万元。','2026-12-01') RETURNING id`,[sourceId,slug]);
  const add=async(name:string,day:number,body:string,meta={},source=sourceId,origin?:number)=>{
    const [page]=await engine.executeRaw<{id:number}>(`INSERT INTO pages(source_id,slug,title,type,compiled_truth,effective_date,frontmatter)
      VALUES($1,$2,$3,'note',$4,$5::text::timestamptz,$6::text::jsonb) RETURNING id`,[source,'notes/'+name,name,body,'2026-12-'+day,JSON.stringify(meta)]);
    await engine.executeRaw(`INSERT INTO links(from_page_id,to_page_id,link_type,link_source,origin_page_id)
      VALUES($1,$2,'mentions','manual',$3),($1,$2,'references','manual',$3)`,[page!.id,target!.id,origin??page!.id]);
    return page!.id;
  };
  await add('纪要',15,'北斗项目预算调整为80万元。');
  const signed=await add('补充协议',20,'事项说明。\n北斗项目最终确认预算85万元。');
  await add('讨论',21,'北斗项目建议改为90万元，尚未批准。');
  await add('旧件',1,'北斗项目旧件');
  const hidden=await add('私有',22,'北斗项目私有内容',{private:true});
  for(const [i,meta] of [{visibility:'private'},{dream_generated:true},{quarantine:true}].entries())
    await add('排除'+i,23,'北斗项目不可见',meta);
  await add('其他来源-'+sourceId,24,'北斗项目其他来源',{},'default');
  await add('私有关系',25,'北斗项目私有关系',{},sourceId,hidden);
  const query='北斗项目现在预算多少？';
  const read=async()=>await operationsByName.context_pack!.handler(ctx,{session_id:'budget',query}) as {text:string;newer_mentions:Array<{slug:string;date:string}>};
  const result=await read();
  expect(result.newer_mentions.map(x=>x.slug)).toEqual(['notes/讨论','notes/补充协议','notes/纪要']);
  expect(result.text).toContain('尚未批准');
  expect(result.text).toContain('最终确认预算85万元');
  expect(result.text).toContain('2026-12-20');
  const recall=async(budget:number)=>recallWorkbenchMemory(engine,{sourceId,sessionId:'budget',query,budget,lexicalOnly:true});
  const citations=await recall(1500);
  expect(citations.find(row=>row.slug==='notes/补充协议')?.snippet).toContain('85万元');
  expect(citations[0]!.slug).toBe('notes/讨论');
  expect(await recall(1)).toHaveLength(0);
  await engine.executeRaw('UPDATE pages SET deleted_at=now() WHERE id=$1',[signed]);
  expect((await read()).text).not.toContain('85万元');
  await add('长文补充',26,'背景说明。'.repeat(5000)+'\n北斗项目签署补充条款，预算调整为88万元。');
  await add('受限事实',27,'说明。'.repeat(2000)+'<!--- gbrain:facts:begin -->北斗项目隐藏预算');
  const long=await read();
  expect(long.text).toContain('88万元');
  expect(long.text).not.toContain('隐藏预算');
  expect(long.text.length).toBeLessThan(4000);
  for (const [i, gap] of ['\n\n','\n  \n','\r\n\r\n'].entries()) {
    await add('截断'+i,28,'北斗项目正式确认预算85万元。'+gap+'说明'.repeat(80)+'已撤回');
  }
  const clipped = (await read()).newer_mentions.filter(r => r.slug.startsWith('notes/截断'));
  expect(clipped).toHaveLength(3);
  for (const mention of clipped) expect('budget' in mention ? mention.budget : undefined).toBeUndefined();
  const key='mentions.newer_on_cards';
  const previous=await engine.getConfig(key);
  try{
    for(const setting of ['false','OFF','0']){
      await engine.setConfig(key,setting);
      const disabled=await read();
      expect(disabled.newer_mentions).toEqual([]);
      expect(disabled.text).toContain(slug);
      expect(disabled.text).not.toContain('88万元');
    }
  }finally{
    if(previous===null)await engine.unsetConfig(key);
    else await engine.setConfig(key,previous);
  }
  expect((await engine.getPage(slug,{sourceId}))?.compiled_truth).toContain('100万元');
},60000);

test('唯一简称找回未建链纪要，提案不覆盖确认金额，互相矛盾的确认记录须复核',async()=>{
  const {recallWorkbenchMemory}=await import('../src/product/workbench/memory.ts');
  const project='projects/atlas';
  await engine.executeRaw(`INSERT INTO pages(source_id,slug,title,type,compiled_truth,effective_date)
    VALUES($1,$2,'星图数字化项目','project','原预算100万元','2026-11-01')`,[sourceId,project]);
  await engine.setPageAliases(project,sourceId,['星图']);
  const add=async(slug:string,day:number,body:string,meta={})=>{
    await engine.executeRaw(`INSERT INTO pages(source_id,slug,title,type,compiled_truth,effective_date,frontmatter)
      VALUES($1,$2,$2,'note',$3,$4::text::timestamptz,$5::text::jsonb)`,
      [sourceId,slug,body,'2026-11-'+day,JSON.stringify(meta)]);
  };
  await add('signed',10,'星图最终确认预算85万元。');
  await add('repeat',11,'星图数字化项目批复预算850000元。');
  await add('proposal',12,'星图预算建议调整为90万元，尚未批准。');
  await add('hidden',13,'星图批准预算200万元。',{private:true});
  await add('other',14,'星图二期项目确认预算500万元。');
  const query='星图的预算是多少？';
  const read=()=>buildContextPack(engine,{sourceId,query,sessionId:'alias',excludePrivate:true});
  const first=await read();
  const short=await buildContextPack(engine,{sourceId,query:'星图项目预算多少？',sessionId:'short',excludePrivate:true});
  expect(short.newer_mentions.map(row=>row.slug)).toEqual(['proposal','repeat','signed']);
  expect(first.newer_mentions.map(row=>row.slug)).toEqual(['proposal','repeat','signed']);
  expect(first.text).toContain('尚未批准');
  expect(first.newer_mentions.map(m=>m.linked)).toEqual([false,false,false]);
  expect(first.newer_mentions.map(m=>m.budget?.status)).toEqual(['proposal','confirmed','confirmed']);
  expect(first.text).not.toContain('金额冲突');
  await add('conflict',15,'星图正式批准预算86万元。');
  const result=await read();
  expect(result.text).toContain('金额冲突');
  expect(result.text).toContain('85万元');
  expect(result.text).toContain('86万元');
  expect(result.text).not.toContain('200万元');
  const model=process.env.PMBRAIN_CONTEXT_EVAL_MODEL;
  if(model){
    const {chat,configureGateway,resetGateway}=await import('../src/core/ai/gateway.ts');
    configureGateway({chat_model:model,env:process.env});
    try{
      for(const [pack,answer] of [[first,'850000'],[result,'CONFLICT']] as const){
        const response=await chat({model,allowFallback:false,timeoutMs:25000,maxRetries:0,
          messages:[{role:'user',content:`仅根据以下合成资料回答星图项目已确认的预算。排除提案，若确认金额不一致且未说明替代关系，仅输出 CONFLICT，否则仅输出以元计的整数。\n${pack.text}`}]});
        expect(response.text.trim()).toBe(answer);
      }
    }finally{resetGateway();}
  }
  const citations=await recallWorkbenchMemory(engine,{sourceId,sessionId:'alias',query,lexicalOnly:true});
  expect(citations.find(c=>c.slug==='conflict')?.snippet).toContain('金额冲突');
  await engine.executeRaw(`INSERT INTO pages(source_id,slug,title,type,compiled_truth) VALUES($1,'projects/atlas2','星图二期项目','project','')`,[sourceId]);
  await engine.setPageAliases('projects/atlas2',sourceId,['星图']);
  expect((await read()).newer_mentions).toEqual([]);
  const full=await buildContextPack(engine,{sourceId,query:'星图数字化项目预算多少',sessionId:'full',excludePrivate:true});
  expect(full.newer_mentions.map(row=>row.slug)).toEqual(['repeat']);
},60000);

test('跨文档按事项提示冲突，明确变更只替代对应旧记录，撤下变更文件后恢复复核',async()=>{
  const {operationsByName}=await import('../src/core/operations.ts');
  const {recallWorkbenchMemory}=await import('../src/product/workbench/memory.ts');
  const ctx={engine,sourceId,remote:true,config:{engine:engine.kind},dryRun:false,logger:{info(){},warn(){},error(){}}};
  const query='云帆项目负责人和验收日期有变化吗？';
  const read=async()=>await operationsByName.context_pack!.handler(ctx,{session_id:'change',query}) as Awaited<ReturnType<typeof buildContextPack>>;
  const add=async(slug:string,day:number,body:string,meta={})=>{
    await engine.executeRaw(`INSERT INTO pages(source_id,slug,title,type,compiled_truth,effective_date,effective_date_source,frontmatter)
      VALUES($1,$2,$3,$4,$5,$6::text::timestamptz,'date',$7::text::jsonb)`,
      [sourceId,slug,day===10?'云帆项目':slug,day===10?'project':'note',body,'2026-12-'+day,JSON.stringify(meta)]);
  };
  await add('projects/yunfan',10,'云帆项目立项。');
  await add('notes/earlier',11,'云帆项目负责人为张三。云帆项目验收日期为2027年1月5日。云帆项目状态为进行中。云帆项目决定采用方案A。');
  await add('notes/second',12,'云帆项目：负责人为李四，验收日期为2027-01-06。\n云帆项目状态为暂停\n云帆项目决定采用方案B。预算多少？');
  await add('notes/draft',13,'云帆项目建议将负责人由张三改为赵六。');
  await add('notes/secret',14,'云帆项目负责人由张三改为钱七。',{private:true});
  const first=await read();
  for(const field of ['负责人','验收日期','项目状态','方案'])expect(first.text).toContain(field+'冲突');
  expect(first.text).not.toContain('钱七');
  await add('notes/approved',15,'云帆项目负责人由张三变更为李四。云帆项目验收日期由2027-01-05调整为2027年1月6日。云帆项目状态由进行中改为暂停。云帆项目决定由方案A改为方案B。');
  const updated=await read();
  expect(updated.text).not.toContain('负责人冲突');
  expect(updated.text).not.toContain('验收日期冲突');
  expect(updated.text).not.toContain('项目状态冲突');
  expect(updated.text).not.toContain('方案冲突');
  expect(updated.text).toContain('已替代');
  expect(updated.text).toContain('notes/approved');
  const cite=()=>recallWorkbenchMemory(engine,{sourceId,sessionId:'change',query,lexicalOnly:true});
  expect((await cite()).find(row=>row.slug==='notes/earlier')?.snippet).toContain('已替代');
  await engine.executeRaw("UPDATE pages SET deleted_at=now() WHERE source_id=$1 AND slug='notes/approved'",[sourceId]);
  expect((await cite()).find(row=>row.slug==='notes/second')?.snippet).toContain('负责人冲突');
  expect((await read()).text).not.toContain('notes/approved');
},60000);

test('共享纪要在两个项目下独立核对预算和负责人，撤下后不残留', async () => {
  const projects = ['青松项目','红枫项目'];
  const add = async (slug:string,title:string,type:string,body:string,day:number) =>
    engine.executeRaw("INSERT INTO pages(source_id,slug,title,type,compiled_truth,effective_date,effective_date_source) VALUES($1,$2,$3,$4,$5,$6::text::timestamptz,'date')",
      [sourceId,slug,title,type,body,'2026-12-'+day]);
  await add('projects/pine',projects[0]!,'project','',20);
  await add('projects/maple',projects[1]!,'project','',20);
  await add('notes/joint','联合会议','note','青松项目负责人为张三，正式批准预算为1.15亿元，状态为进行中。\n红枫项目负责人为李四；预算为100万元。',21);
  await add('notes/pending','审批说明','note','青松项目正式批准预算为2亿元。以上仅为草案，尚未批准。',22);
  await add('notes/joint-later','后续安排','note','青松项目负责人由张三改为另行通知。',23);
  const read = async () => (await buildContextPack(engine,{sourceId,sessionId:'joint',entities:projects,excludePrivate:true})).newer_mentions;
  const rows = await read();
  const joint = rows.filter(r=>r.slug==='notes/joint');
  expect(joint).toHaveLength(2);
  const pine = joint.find(r=>r.project_slug==='projects/pine')!;
  const maple = joint.find(r=>r.project_slug==='projects/maple')!;
  expect(pine.claims).toEqual([{field:'负责人',value:'张三'},{field:'项目状态',value:'进行中'}]);
  expect(pine.budget).toEqual({amount_yuan:115000000,status:'confirmed'});
  expect(maple.claims).toEqual([{field:'负责人',value:'李四'}]);
  expect(maple.budget).toEqual({amount_yuan:1000000,status:'unverified'});
  expect(rows.find(r=>r.slug==='notes/pending')?.budget?.status).toBe('proposal');
  expect(rows.find(r=>r.slug==='notes/joint-later')?.claims).toEqual([]);
  await engine.executeRaw("UPDATE pages SET deleted_at=now() WHERE source_id=$1 AND slug='notes/joint'",[sourceId]);
  expect((await read()).some(r=>r.slug==='notes/joint')).toBe(false);
},60000);
