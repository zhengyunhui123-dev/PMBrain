import {expect,test} from 'bun:test';
import type {BrainEngine} from '../src/core/engine.ts';
import {runPhaseCaptureEntities} from '../src/core/cycle/capture-entities.ts';

test('an empty incremental scope finishes without scanning historical pages or calling a model',async()=>{
  let queries=0;
  const engine={kind:'pglite',executeRaw:async()=>{queries++;throw new Error('empty incremental scope must not scan historical pages');}} as unknown as BrainEngine;
  const result=await runPhaseCaptureEntities(engine,{sourceId:'empty-scope',slugs:[]});
  expect(result.status).toBe('ok');expect(result.details.pages_seen).toBe(0);expect(queries).toBe(0);
});

test('增量整理跨页只读取一次每批元数据，忽略计划之外的页面', async () => {
  const slugs=Array.from({length:101},(_,i)=>'notes/'+i);
  const rows=[...slugs,'notes/unplanned'].map((slug,i)=>({slug,page_id:i+1,source_id:'team',source_incarnation:'team-v1',title:slug}));
  let reads=0;
  const engine={executeRaw:async(sql:string,args?:unknown[])=>{
    reads++;
    if(!args)return [];
    return rows.slice(Number(args[3]),Number(args[3])+Number(args[4]));
  }} as unknown as BrainEngine;
  const result=await runPhaseCaptureEntities(engine,{sourceId:'team',slugs,dryRun:true});
  expect(result.details.pages_seen).toBe(101);
  expect(reads).toBe(2);
});
