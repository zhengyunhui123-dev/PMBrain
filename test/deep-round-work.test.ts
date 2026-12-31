import {taskCanRetry} from '../admin/src/product/task-presentation';
import { toRun } from '../src/product/tasks/run-presentation';
import { expect, test } from 'bun:test';
import { mixRoundWork, planEntityTurns } from '../src/core/pmbrain-adapters/deep-round-work';
import { maintenanceFailure } from '../src/product/tasks/maintenance-orchestration';

test('先做新资料，给积压保留十份，空余额度可以互补', () => {
  const fresh = Array.from({ length: 65 }, (_, index) => `new-${index}`);
  const older = Array.from({ length: 60 }, (_, index) => `old-${index}`);
  const selected = mixRoundWork(fresh, older, 50);
  expect(selected).toHaveLength(50);
  expect(selected.slice(0, 5)).toEqual([...fresh.slice(0, 4), older[0]]);
  expect(selected.filter(value => value.startsWith('old-'))).toEqual(older.slice(0, 10));
  expect(mixRoundWork([], older, 50)).toEqual(older.slice(0, 50));
  expect(mixRoundWork(fresh, older.slice(0, 2), 50).filter(value => value.startsWith('new-'))).toHaveLength(48);
});

test('局部模型输出失败保留部分完成，数据库和模型故障仍报失败', () => {
  const details = { isolated_output_failures: true, stop_reason: 'ingest_validation', page_failures: [{ reason: '证据缺失' }] };
  const phase = { phase: 'capture_entities', status: 'warn', details };
  expect(maintenanceFailure({ status: 'partial', phases: [phase] })).toBeNull();
  expect(maintenanceFailure({ status: 'partial', phases: [{ ...phase, error: { message: '数据库不可用' } }] })).toContain('数据库不可用');
  expect(maintenanceFailure({ status: 'partial', phases: [{ ...phase, details: { ...details, isolated_output_failures: false } }] })).toBeNull();
  expect(maintenanceFailure({ status: 'partial', phases: [{ ...phase, details: { ...details, stop_reason: 'parse', page_failures: [{ reason: 'ingest invalid output' }] } }] })).toContain('ingest invalid output');
  expect(maintenanceFailure({ status: 'partial', phases: [{ phase: 'capture_entities', status: 'warn', error: { message: '具体错误：timeout exceeded' }, details: { stop_reason: 'failure', pages_processed: 2, pages_remaining: 1833, page_failures: [{ reason: 'timeout exceeded' }] } }] })).toBeNull();
  expect(maintenanceFailure({ status: 'partial', phases: [{ phase: 'capture_entities', status: 'warn', details: { stop_reason: 'timeout', pages_processed: 2, pages_remaining: 1833, page_failures: [{ reason: 'timeout exceeded' }] } }] })).toBeNull();
  expect(maintenanceFailure({ status: 'partial', phases: [{ phase: 'capture_entities', status: 'warn', details: { stop_reason: 'ingest_validation', pages_processed: 62, pages_remaining: 1779, page_failures: [{ reason: 'ingest invalid output: ingest ambiguous existing entity: default:projects/gbrain, default:projects/pmbrain' }] } }] })).toBeNull();
});

test('先前有成果不能掩盖后续数据库故障或网络故障', () => {
  for (const [reason, message] of [
    ['failure', 'column "missing_column" does not exist'],
    ['failure', 'connection terminated unexpectedly'],
    ['network', 'ingest_provider_network: socket disconnected'],
  ]) {
    const phase = { phase: 'capture_entities', status: 'warn', error: { message }, details: { stop_reason: reason, pages_processed: 1, pages_remaining: 2, page_failures: [{ reason: message }] } };
    expect(maintenanceFailure({ status: 'partial', phases: [phase] })).toContain(message);
  }
  const phase = { phase: 'capture_entities', status: 'warn', details: { stop_reason: 'failure', pages_processed: 1, page_failures: [{ reason: 'timeout exceeded' }, { reason: 'connection terminated unexpectedly' }] } };
  expect(maintenanceFailure({ status: 'partial', phases: [phase] })).not.toBeNull();
});

test('深度整理混合解析失败按持久化的单页结果判断，整批无成果不能报完成', () => {
  const details = { isolated_output_failures:true, fatal_failure:false, stop_reason:'parse', pages_processed:51, pages_remaining:1742,
    page_failures:['parse','ingest_validation','truncated'].map(kind=>({kind,reason:'ingest_provider_parse'})) };
  const failure = (extra:object) => maintenanceFailure({status:'partial',phases:[{phase:'capture_entities',status:'warn',details:{...details,...extra}}]});
  expect(failure({})).toBeNull();
  const result={status:'partial',phases:[{phase:'lint',status:'warn',details:{dryRun:true}},{phase:'capture_entities',status:'warn',details:{...details,pages_failed:36}}]};
  const run=toRun({id:28026,status:'failed',data:{kind:'dream_full',task:{type:'dream',input:{preset:'full'}}},result,
    progress:{product:{name:'AI 深度整理',deep:{stage:'done',stages:[]},steps:[{id:'entities',label:'识别实体',phases:['capture_entities'],status:'failed'}],metrics:[],errorReason:'旧错误'}},
    created_at:new Date(),updated_at:new Date(),finished_at:new Date(),error_text:'实体摄入失败：ingest_provider_parse: invalid JSON'} as any);
  expect(run.status).toBe('completed');
  expect(run.result).toMatchObject({status:'partial'});
  expect(taskCanRetry({...run})).toBe(true);
  expect(taskCanRetry({...run,result:undefined})).toBe(true);
  expect(run.error).toBeNull();
  expect(run.product?.stage).toContain('部分完成');
  expect(run.product?.steps.find(step=>step.phases.includes('capture_entities'))?.detail).toContain('失败 36 页');
  for(const extra of [{pages_processed:0},{fatal_failure:true},{isolated_output_failures:false},{page_failures:[...details.page_failures,{kind:'network'}]}])
    expect(failure(extra)).not.toBeNull();
});

test('Dream2 seed 16565：切换窗口和新增优先级不能丢页，单次机会也要轮转',()=>{
  let seed=16565;
  const rnd=(max:number)=>{seed=(seed*1664525+1013904223)>>>0;return seed%max;};
  for(let sample=0;sample<80;sample++){
    const pages=Array.from({length:2+rnd(30)},(_,i)=>({slug:'note-'+i,pageId:2*i+1}));
    const priority=new Set(pages.slice(0,1+rnd(pages.length-1)).map(p=>p.slug));
    let state:string|null=sample%2?'invalid':null;
    const served=new Set<string>();
    for(let i=0;i<pages.length*5;i++){
      const turn=planEntityTurns(pages,priority,state);
      expect(new Set(turn.ordered).size).toBe(pages.length);
      const current=turn.ordered[0]!;
      served.add(current.slug);
      state=turn.advance(new Set([current]));
    }
    expect(served.size).toBe(pages.length);
  }
});

import fc from 'fast-check';
import {DeepTaskPlan} from '../src/product/tasks/deep-task-plan';
import type {MaintenanceCheckpoint} from '../src/product/tasks/types';

test('Dream4 任务计划按来源隔离，已知空清单不回退，恢复时重新读取回执',async()=>{
  await fc.assert(fc.asyncProperty(fc.array(fc.integer({min:0,max:20}),{maxLength:40}),async ids=>{
    const slugs=ids.map(i=>'notes/'+i);
    let loads=0;
    const saved:MaintenanceCheckpoint={phases:{},reports:{}};
    const load=async()=>{loads++;return [...slugs.map(slug=>({sourceId:'a',slug})),{sourceId:'b',slug:'b-only'}];};
    const plan=new DeepTaskPlan(saved,load);
    saved.phases.empty=[{phase:'sync',status:'ok',duration_ms:0,summary:'',details:{pages_affected:[]}}];
    expect(await plan.priority('empty',false)).toEqual([]);
    expect(loads).toBe(0);
    const first=await plan.priority('a',false);
    first.push('local-only');
    saved.phases.a=[{phase:'extract_atoms',status:'ok',duration_ms:1,summary:'',details:{
      knowledge_created_refs:['bad',JSON.stringify(['a','atoms/new']),JSON.stringify(['b','atoms/other'])]}}];
    expect(await plan.priority('a',true)).toEqual([...new Set(slugs),'atoms/new']);
    expect(await plan.priority('a',false)).toEqual([...new Set(slugs)]);
    expect(await plan.priority('b',false)).toEqual(['b-only']);
    expect(loads).toBe(1);
    saved.phases.a=[{...saved.phases.empty[0]!,details:{pages_affected:['changed']}}];
    expect(await new DeepTaskPlan(saved,load).priority('a',false)).toEqual(['changed']);
    const state={paths:slugs,checked:slugs.length,unchanged:slugs.length,entries:[],nextRoundPaths:[]};
    expect(plan.canSeal(state)).toBe(true);
    expect(plan.canSeal({...state,checked:state.checked+1})).toBe(false);
    expect(plan.canSeal({...state,nextRoundPaths:['pending']})).toBe(false);
    expect(plan.canSeal({...state,entries:['changed']})).toBe(false);
  }),{seed:1667,numRuns:32});
});
