import {expect,test} from 'bun:test';
import {summarizeSyncResults} from '../src/product/tasks/sync-result.ts';
import {TaskProgressAdapter,finishTaskProgress} from '../src/product/tasks/progress-adapter.ts';

test('counts files across sources and distinguishes an interrupted scan',()=>{
  const result=summarizeSyncResults([{status:'blocked_by_failures',failedFiles:21},{status:'blocked_by_failures',failedFiles:2}]);
  expect(result.errors).toBe(23);
  const view=new TaskProgressAdapter('sync_all').view;
  expect(finishTaskProgress(view,'failed',result,null).metrics).toContainEqual({label:'失败文件',value:23});
  const interrupted=summarizeSyncResults([{status:'partial'}]);
  expect(interrupted.status).toBe('failed');
  expect(interrupted.errors).toBe(0);
});

test('skipped files stay visible only after the sync finishes',()=>{
  const result=summarizeSyncResults([{status:'first_sync',skippedFiles:8},{status:'up_to_date'}]);
  expect(result.status).toBe('partial');
  expect(result.errors).toBe(0);
  const view=new TaskProgressAdapter('sync_all').view;
  const done=finishTaskProgress(view,'completed',result,null);
  expect(done.stage).toContain('8');
  expect(done.metrics).toContainEqual({label:'跳过资料',value:8});
  expect(finishTaskProgress(view,'queued',result,null).metrics).toEqual([]);
  expect(summarizeSyncResults([{status:'first_sync'}]).status).toBe('completed');
});

test('sync shows committed Excel rows instead of staying at preparation or mixing them with file totals',()=>{
  const adapter=new TaskProgressAdapter('sync_all');
  const send=(event:object)=>adapter.write(JSON.stringify(event)+'\n');
  send({phase:'import.files',event:'start',total:21,done:0});
  send({phase:'import.process',event:'tick',file:'docs\\large.xlsx',stage:'已保存工作表 sheet1 至第 179069 行',done:179069,unit:'行'});
  expect(adapter.view.stage).toContain('179069');
  expect(adapter.view.file).toBe('large.xlsx');
  expect(adapter.view.steps[0].status).toBe('running');
  expect(adapter.view.phaseProgress).toMatchObject({unit:'行',completed:179069,total:null});
  const started=adapter.view.phaseProgress?.startedAt;
  send({phase:'import.process',event:'tick',file:'docs\\large.xlsx',done:179370,unit:'行',ts:'2026-12-20T10:00:00.000Z'});
  expect(adapter.view.phaseProgress?.startedAt).toBe(started);
  send({phase:'import.files',event:'tick',done:4,total:21});
  expect(adapter.view.phaseProgress).toMatchObject({unit:'份资料',completed:4,total:21});
  expect(adapter.view.stage).not.toContain('179069');
});
