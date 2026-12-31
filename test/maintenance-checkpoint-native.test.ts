import { summarizeDeepStage } from '../shared/deep-organize-progress';
import fc from 'fast-check';
import { expect, test } from 'bun:test';
import {maintenanceFailure} from '../src/product/tasks/maintenance-orchestration.ts';
import { resumeDeepOrganizeCheckpoint, retireAutomaticCapture, resumeMaintenanceCheckpoint } from '../src/product/tasks/checkpoint.ts';
import type { MaintenanceCheckpoint } from '../src/product/tasks/types.ts';
import type { PhaseResult } from '../src/core/cycle.ts';
import { parseTaskTimeout } from '../src/product/tasks/timeout.ts';

test('legacy capture failure is archived while native completed phases survive retry and serialization',()=>{
  const phase=(name:PhaseResult['phase'],status:PhaseResult['status']):PhaseResult=>({phase:name,status,summary:name,duration_ms:12,details:{}});
  const lint=phase('lint','warn'),sync=phase('sync','ok'),capture=phase('capture_entities','warn');
  const report={status:'partial',phases:[lint,sync,capture]};
  const checkpoint:MaintenanceCheckpoint={phases:{one:[lint,sync,capture]},reports:{one:report},captureRequests:{one:['notes/a']},captureWindows:{one:capture}};
  retireAutomaticCapture(checkpoint);resumeMaintenanceCheckpoint(checkpoint,true,true);
  expect(checkpoint.phases.one).toEqual([lint,sync]);
  expect(checkpoint.reports.one).toBeUndefined();
  expect(checkpoint.retiredCapture?.one.report).toEqual(report);
  expect(checkpoint.retiredCapture?.one.phases).toContainEqual(capture);
  expect(checkpoint.captureRequests?.one).toEqual(['notes/a']);
  expect(checkpoint.captureWindows?.one).toBeUndefined();
  const saved=JSON.parse(JSON.stringify(checkpoint));retireAutomaticCapture(saved);
  expect(saved).toEqual(checkpoint);
  saved.phases.one.push(phase('embed','fail'));resumeMaintenanceCheckpoint(saved,true,true);
  expect(saved.phases.one).toEqual([lint,sync]);
});

test('实体处理中断保留原计划，已结束轮次重新领取时清空计划',()=>{
  const checkpoint:MaintenanceCheckpoint={
    phases:{default:[]},reports:{},deepEntityPlans:{default:['notes/a']},
    deepProgress:{stage:'entities',stages:[],scan:{scanned:1,unchanged:0,complete:true}},
  };
  resumeDeepOrganizeCheckpoint(checkpoint,Date.now());
  expect(checkpoint.deepEntityPlans?.default).toEqual(['notes/a']);
  checkpoint.deepProgress!.stage='done';
  checkpoint.phases.default=[{phase:'capture_entities',status:'warn',summary:'',duration_ms:1,details:{pages_remaining:3}}];
  resumeDeepOrganizeCheckpoint(checkpoint,Date.now());
  expect(checkpoint.deepProgress).toMatchObject({stage:'entities'});
  expect(checkpoint.deepEntityPlans).toBeUndefined();
});

test('a finished deep organize reopens the earliest stage that still has pending knowledge',()=>{
  const sync:PhaseResult={phase:'sync',status:'ok',summary:'已同步',duration_ms:1,details:{}};
  const extract:PhaseResult={phase:'extract_atoms',status:'warn',summary:'引用无法核对',duration_ms:1,details:{pages_remaining:1,failures:[{error:'atom_evidence_unverified'}]}};
  const review:PhaseResult={phase:'orphans',status:'ok',summary:'完成',duration_ms:1,details:{}};
  const checkpoint:MaintenanceCheckpoint={
    phases:{default:[sync,extract,review]},reports:{default:{status:'partial'}},deepAtomPlans:{default:['notes/invalid-evidence']},
    deepProgress:{stage:'done',stages:[
      {id:'check',status:'completed',durationMs:1,result:'',detail:''},
      {id:'knowledge',status:'partial',durationMs:1,result:'',detail:''},
      {id:'review',status:'completed',durationMs:1,result:'',detail:''},
    ],scan:{scanned:1,unchanged:0,complete:true}},
  };
  resumeDeepOrganizeCheckpoint(checkpoint,Date.now());
  expect(checkpoint.deepProgress?.stage).toBe('knowledge');
  expect(checkpoint.deepProgress?.stages.map(stage=>stage.id)).toEqual(['check']);
  expect(checkpoint.phases.default).toEqual([sync]);
  expect(checkpoint.deepAtomPlans).toBeUndefined();
  expect(checkpoint.reports.default).toBeUndefined();
});

test('an interrupted deep organize keeps earlier pending knowledge closed',()=>{
  const extract:PhaseResult={phase:'extract_atoms',status:'warn',summary:'额度已用完',duration_ms:1,details:{pages_remaining:1218}};
  const checkpoint:MaintenanceCheckpoint={
    phases:{default:[extract]},reports:{},
    deepProgress:{stage:'review',stages:[{id:'knowledge',status:'partial',durationMs:1,result:'保留原回执',detail:''}],scan:{scanned:1,unchanged:0,complete:true},current:{elapsedMs:120_000,startedAt:new Date().toISOString()}},
  };
  resumeDeepOrganizeCheckpoint(checkpoint,Date.now());
  expect(checkpoint.deepProgress?.stage).toBe('review');
  expect(checkpoint.phases.default).toEqual([extract]);
});

test('task timeout rejects invalid and overflowing timer values',()=>{
  for(const value of [null,undefined,'',0,-1,1.5,NaN,Infinity,2147483648,'wrong'])expect(parseTaskTimeout(value)).toBeNull();
  expect(parseTaskTimeout('420000')).toBe(420000);
});

test('retry reopens a saved report with failed files and keeps completed source reports',()=>{
  const sync:PhaseResult={phase:'sync',status:'warn',summary:'一份资料未完成',duration_ms:1,details:{failedFiles:1}};
  const finished={status:'partial',phases:[]};
  const checkpoint:MaintenanceCheckpoint={phases:{one:[sync],done:[]},reports:{one:{status:'partial',phases:[sync]},done:finished}};
  resumeMaintenanceCheckpoint(checkpoint,false,true);
  expect(checkpoint.reports.one).toBeUndefined();
  expect(checkpoint.phases.one).toEqual([]);
  expect(checkpoint.reports.done).toBe(finished);
});

test('retry preserves informational warnings but reruns errors and incomplete stages',()=>{
  const lint:PhaseResult={phase:'lint',status:'warn',summary:'格式提示',duration_ms:1,details:{issues:1}};
  const sync:PhaseResult={phase:'sync',status:'ok',summary:'已同步',duration_ms:1,details:{}};
  for(const details of [{ner_error:'temporary error'},{by_mention_error:'temporary error'},{relation_backfill_error:'temporary error'},{pages_remaining:2}]){
    const extract:PhaseResult={phase:'extract',status:'warn',summary:'未完成',duration_ms:1,details};
    if(!('pages_remaining' in details))expect(maintenanceFailure({status:'partial',phases:[lint,sync,extract]})).toBe('实体摄入失败：temporary error');
    expect(maintenanceFailure({status:'failed',phases:[{phase:'extract_facts',status:'fail',error:{message:'new row for relation "facts" violates check constraint "facts_kind_check"'}}]})).toBe('提炼事实失败：new row for relation "facts" violates check constraint "facts_kind_check"');
    expect(maintenanceFailure({status:'partial',phases:[lint,sync]})).toBeNull();
    const checkpoint:MaintenanceCheckpoint={phases:{one:[lint,sync,extract]},reports:{one:{status:'partial'}}};
    resumeMaintenanceCheckpoint(checkpoint,true,true);
    expect(checkpoint.phases.one).toEqual([lint,sync]);
  }
});

test('恢复第三阶段撤下过期失败快照，已结束的超时会话也能重新打开',()=>{
  fc.assert(fc.property(fc.boolean(),fc.integer({min:1,max:12}),(done,pending)=>{
    const checkpoint:MaintenanceCheckpoint={
      phases:{default:[{phase:'synthesize',status:done?'warn':'fail',summary:'timeout',details:{round_synthesis_remaining:pending},duration_ms:123}]},
      reports:{},deepProgress:{stage:done?'done':'relations',stages:[
        {id:'sync',status:'completed',durationMs:5,result:'',detail:''},
        {id:'relations',status:done?'partial':'failed',durationMs:123,result:'',detail:''},
      ],scan:{scanned:10,unchanged:9,complete:true}},
    };
    resumeDeepOrganizeCheckpoint(checkpoint,Date.now());
    expect(checkpoint.deepProgress?.stage).toBe('relations');
    expect(checkpoint.deepProgress?.stages.map(x=>x.id)).toEqual(['sync']);
    expect(checkpoint.phases.default).toEqual([]);
  }),{seed:28811,examples:[[false,1],[true,1]]});
});

test('综合超时后重新计划不清零先前关联回执，多次读同一检查点不重复累计',()=>{
  fc.assert(fc.property(fc.nat(1000),fc.nat(3000),fc.nat(90),(fresh,older,links)=>{
    const checkpoint:MaintenanceCheckpoint={
      phases:{default:[
        {phase:'synthesize',status:'fail',summary:'timeout',details:{},duration_ms:123},
        {phase:'extract',status:'ok',summary:'',details:{round_fresh_processed:fresh,round_older_processed:older,linksCreated:links,output_links_created:links},duration_ms:45},
      ]},reports:{},deepProgress:{stage:'relations',stages:[],scan:{scanned:10,unchanged:9,complete:true}},
    };
    for(let i=0;i<2;i++)resumeDeepOrganizeCheckpoint(checkpoint,Date.now());
    const summary=summarizeDeepStage('relations',[{phase:'extract',status:'ok',details:{round_fresh_processed:0,round_older_processed:0,linksCreated:2}}],undefined,checkpoint.priorRelations);
    expect(summary.links).toBe(links+2);
    expect(summary.detail).toContain('续跑前已处理新增或变更 '+fresh+' 份、历史 '+older+' 份');
  }),{seed:28811,examples:[[164,1655,8]]});
});
