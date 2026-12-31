import {afterAll,beforeAll,expect,test} from 'bun:test';
import fc from 'fast-check';
import {mentionBrain} from './helpers/mention-brain';
import type {BrainEngine} from '../src/core/engine';
import {runExtractFacts} from '../src/core/cycle/extract-facts';

const runId=crypto.randomUUID();
let engine:BrainEngine;
beforeAll(async()=>{engine=await mentionBrain();},90000);
afterAll(async()=>{await engine.disconnect();});
const fence=(lines:string[])=>['## Facts','','<!--- gbrain:facts:begin -->',
  '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
  '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
  ...lines.map((text,i)=>`| ${i+1} | ${text} | fact | 1 | world | medium | 2026-12-30 |  | fence |  |`),
  '<!--- gbrain:facts:end -->',''].join('\n');

test('seed 30552 受保护行占用原行号时保留原记录，后续事实和其他页面可继续，重复执行不复活',async()=>{
  let seq=0;
  await fc.assert(fc.asyncProperty(fc.integer({min:1,max:4}),fc.boolean(),fc.boolean(),async(n,expired,same)=>{
    const slug='people/case-'+runId+'-'+(++seq),next=slug+'-next';
    const lines=Array.from({length:5},(_,i)=>'新的事实'+i);
    for(const page of [slug,next])await engine.putPage(page,{title:page,type:'person',compiled_truth:fence(lines),frontmatter:{}});
    const kept=same?lines[n-1]!:'原有事实';
    const seed=await engine.insertFacts([{fact:kept,entity_slug:slug,source:expired?'fence':'cli:conversation',source_markdown_slug:slug,row_num:n,visibility:'private',kind:'fact',notability:'medium',confidence:1}],{source_id:'default'});
    if(expired)await engine.executeRaw('UPDATE facts SET expired_at=now() WHERE id=$1',[seed.ids[0]]);
    for(let i=0;i<2;i++){
      const result=await runExtractFacts(engine,{slugs:[slug,next]});
      expect(result.factsInserted).toBe(9);
      expect(result.warnings.length).toBe(same?0:1);
      const rows=await engine.executeRaw<{id:number;fact:string;expired:boolean;visibility:string}>('SELECT id,fact,expired_at IS NOT NULL expired,visibility FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 ORDER BY row_num',['default',slug]);
      expect(rows.map(r=>r.fact)).toEqual(lines.map((text,j)=>j===n-1?kept:text));
      expect(Number(rows[n-1]!.id)).toBe(Number(seed.ids[0]));
      expect(rows[n-1]).toMatchObject({expired,visibility:'private'});
    }
  }),{seed:30552,numRuns:10,examples:[[1,true,false],[3,false,true],[2,false,false],[4,true,true]],endOnFailure:true});
},120000);

test('没有事实标记的资料不逐页读取或清空，已移除标记的旧索引仍清理',async()=>{
  const slugs=Array.from({length:12},(_,i)=>'notes/plain-'+runId+'-'+i);
  for(const slug of slugs)await engine.putPage(slug,{title:slug,type:'note',compiled_truth:'普通资料，没有事实表。',frontmatter:{}});
  await engine.insertFacts([{fact:'旧事实',entity_slug:slugs[0]!,source:'fence',source_markdown_slug:slugs[0]!,row_num:1,visibility:'private',kind:'fact',notability:'medium',confidence:1}],{source_id:'default'});
  let reads=0,writes=0;
  const proxy=new Proxy(engine,{get(target,key){
    if(key==='getPage')return (...args:Parameters<BrainEngine['getPage']>)=>{reads++;return engine.getPage(...args);};
    if(key==='insertFacts')return (...args:Parameters<BrainEngine['insertFacts']>)=>{writes++;return engine.insertFacts(...args);};
    const value=Reflect.get(target,key);
    return typeof value==='function'?value.bind(target):value;
  }});
  const result=await runExtractFacts(proxy,{slugs});
  expect(result.factsDeleted).toBe(1);
  expect(result.pagesScanned).toBe(12);
  expect([reads,writes]).toEqual([1,1]);
},60000);

test('对话按路径和哈希批量读取判断，缓存失效和跨批顺序与单读一致',async()=>{
  const {runTriagePass,TRIAGE_VERSION}=await import('../src/core/cycle/structured-triage');
  const items=Array.from({length:129},(_,i)=>({filePath:'test-30552/'+runId+'/'+i,contentHash:'v'+i,basename:String(i),content:'会议记录',inferredDate:null}));
  const cfg={model:'test:30552',judge:null,threshold:0.5,concurrency:2,maxMs:0,maxTokens:200,maxChars:1000};
  for(const i of [0,1,2,63,64,128]){
    const t=items[i]!;
    await engine.putDreamVerdict(t.filePath,i===1?'old':t.contentHash,{model:i===2?'old':cfg.model,triage_version:TRIAGE_VERSION,worth_processing:true,reasons:['保留'],score:0.9,entities:['项目']});
  }
  const original=await runTriagePass(engine,items,cfg);
  let calls=0;
  const proxy=new Proxy(engine,{get(target,key){
    if(key==='getDreamVerdict')return ()=>{throw new Error('逐项查询');};
    if(key==='executeRaw')return (...args:Parameters<BrainEngine['executeRaw']>)=>{calls++;return engine.executeRaw(...args);};
    return Reflect.get(target,key);
  }});
  const batch=await runTriagePass(proxy,items,{...cfg,maxJudgments:12});
  expect(batch.reports).toEqual(original.reports);
  expect(batch.cacheHits).toBe(4);
  expect(calls).toBe(3);
},60000);
