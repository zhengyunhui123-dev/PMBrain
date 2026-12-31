import fc from 'fast-check';
import { describe, expect, test } from 'bun:test';
import { TaskProgressAdapter, finishTaskProgress, taskRunSummary, taskErrorReason } from '../src/product/tasks/progress-adapter.ts';
import { resumeMaintenanceCheckpoint } from '../src/product/tasks/checkpoint.ts';
import {taskCanRetry,taskLiveStage,taskStatus,taskPhaseSummary,quickVectorSummary} from '../admin/src/product/task-presentation.ts';
import type {ConsoleRun} from '../shared/contracts/common.ts';
import type { MaintenanceCheckpoint } from '../src/product/tasks/types.ts';

describe('任务的产品进度', () => {
  test('快速维护完成与后台向量状态分别展示', () => {
    const quick = { id: 'task-1', kind: 'dream_quick', status: 'completed', result: { status: 'ok', quickVector: { taskId: 'task-2', pages: 1 } } } as ConsoleRun;
    const vector = { id: 'task-2', kind: 'embed_stale', status: 'running' } as ConsoleRun;
    expect(taskStatus(quick)).toBe('本轮已完成');
    expect(quickVectorSummary(quick, [vector])).toContain('后台');
    expect(quickVectorSummary(quick, [{ ...vector, status: 'completed' }])).toContain('向量化已完成');
    expect(quickVectorSummary(quick, [{ ...vector, status: 'failed', error: '向量模型未配置' }])).toContain('向量模型未配置');
    expect(taskStatus(quick)).toBe('本轮已完成');
  });
  test('未定价模型的任务说明实际费用未知，已核算费用仍单独保留',()=>{
    const adapter=new TaskProgressAdapter('dream_quick');
    const view=finishTaskProgress(adapter.view,'completed',{budget:{capCny:5,spentCny:0.2,reservedCny:0,usdToCny:7,calls:2,unpricedCostUnknown:true}},null);
    expect(view.detail).toContain('部分模型未设置价格');expect(view.detail).toContain('不受费用上限限制');
    expect(view.metrics).toContainEqual({label:'已核算费用（元）',value:0.2});
  });
  test('资料已保存就显示导入成功，待识图和识图失败在详情中保留',()=>{
    const adapter=new TaskProgressAdapter('import_path'),result={imported:1,skipped:0,errors:0,ocrPending:3};
    const pending={id:'task-1',kind:'import_path',status:'completed',result,product:finishTaskProgress(adapter.view,'completed',result,null)} as ConsoleRun;
    expect(taskStatus(pending)).toBe('导入成功');expect(pending.product!.stage).toContain('导入成功');expect(pending.product!.stage).toContain('后台补齐');
    const failedOcr={...result,ocrFailed:1};
    expect(taskStatus({...pending,result:failedOcr})).toBe('导入成功');expect(finishTaskProgress(adapter.view,'completed',failedOcr,null).stage).toContain('识图未完成');
    expect(taskStatus({...pending,result:{...result,ocrPending:0}})).toBe('导入成功');
  });
  test('导入切换文件及逐图识别时保留整批文件计数，识图进度单独更新', () => {
    const adapter = new TaskProgressAdapter('import_path');
    adapter.plan(['collect', 'process', 'write']);
    adapter.write('{"event":"start","phase":"import.files","total":177}\n');
    expect(adapter.view.processed).toBe(0); expect(adapter.view.total).toBe(177);
    adapter.event({ phase: 'import.process', file: 'one.docx' });
    adapter.event({ phase: 'import.files', done: 17 });
    adapter.event({ phase: 'import.write', file: 'one.docx' });
    adapter.event({ phase: 'import.process', file: 'two.docx' });
    expect(adapter.view.total).toBe(177); expect(adapter.view.processed).toBe(17);
    adapter.event({ phase: 'import.process.ocr', event: 'tick', done: 2, total: 34, unit: '张图片', stage: '图片识别' });
    expect(adapter.view.processed).toBe(17); expect(adapter.view.total).toBe(177);
    expect(adapter.view.phaseProgress?.completed).toBe(2); expect(adapter.view.phaseProgress?.total).toBe(34);
    expect(adapter.view.stage).toContain('图片识别');
    const run = {kind: 'import_path', status: 'running', product: adapter.view} as ConsoleRun;
    expect(taskPhaseSummary(run).count).toBe('17 / 177 份资料');
    expect(taskPhaseSummary(run).remaining).toBe('160 个');
    adapter.event({ phase: 'import.process', file: 'three.docx' });
    expect(adapter.view.phaseProgress?.completed).toBeNull();
    expect(adapter.view.phaseProgress?.total).toBeNull();
  });
  test('整批处理结束但三份失败时显示部分完成，不把最后的写入步骤标成整批故障', () => {
    const adapter = new TaskProgressAdapter('import_path');
    adapter.event({ phase: 'import.files', done: 9, total: 9 });
    adapter.event({ phase: 'import.write', file: '最后成功.docx' });
    const result = { imported: 5, skipped: 4, errors: 3, chunksCreated: 683, processed: 9, total: 9, failures: [{ path: '扫描件.pdf', error: 'OCR 请求被拒绝' }] };
    const view = finishTaskProgress(adapter.view, 'failed', result, 'OCR 请求被拒绝');
    expect(view.stage).toBe('部分完成');
    expect(view.percent).toBe(100);
    expect(view.steps).toEqual([]);
    expect(view.file).toBeNull();
    expect(view.metrics).toContainEqual({ label: '跳过资料', value: 1 });
    expect(view.metrics).toContainEqual({ label: '失败文件', value: 3 });
    expect(taskStatus({ id: 'task-1', kind: 'import_path', status: 'failed', result, product: view } as ConsoleRun)).toBe('部分完成');
    expect(taskCanRetry({ id: 'task-1', kind: 'import_path', status: 'failed', result, product: view } as ConsoleRun)).toBe(true);
    expect(taskStatus({ id: 'task-1', kind: 'import_path', status: 'running', result, product: view } as ConsoleRun)).toBe('执行中');
    expect(taskLiveStage({ id: 'task-1', kind: 'import_path', status: 'running', result, product: view } as ConsoleRun)).toBe('执行中');
    expect(taskStatus({ id: 'task-1', kind: 'import_path', status: 'queued', result, product: view } as ConsoleRun)).toBe('排队中');
    expect(taskLiveStage({ id: 'task-1', kind: 'import_path', status: 'queued', result, product: view } as ConsoleRun)).toBe('排队中');
  });

  test('全部文档失败时仍然显示失败，处理数完成不代表导入成功', () => {
    const adapter = new TaskProgressAdapter('import_path');
    adapter.event({ phase: 'import.files', done: 3, total: 3 });
    const view = finishTaskProgress(adapter.view, 'failed', { imported: 0, skipped: 3, errors: 3, processed: 3, total: 3 }, '未提取到文字');
    expect(view.stage).toBe('导入失败');
    expect(view.percent).toBe(100);
    expect(view.steps).toEqual([]);
  });
  test('任务时长和数据库等待超时分别说明原因，模型网络超时保留模型提示', () => {
    expect(taskErrorReason('wall-clock timeout exceeded')).toBe('达到任务时限上限，已保留完成结果，可以继续未完成部分。');
    expect(taskErrorReason('timeout exceeded')).toBe('达到任务时限上限，已保留完成结果，可以继续未完成部分。');
    expect(taskErrorReason('aborted: timeout')).toBe('达到任务时限上限，已保留完成结果，可以继续未完成部分。');
    expect(taskErrorReason('达到 8 小时上限')).toContain('达到 8 小时上限');
    expect(taskErrorReason('aborted: 达到 6 小时上限')).toBe('达到 6 小时上限，已保留完成结果，可以继续未完成部分。');
    expect(taskErrorReason('因休眠中断，点继续')).toBe('因休眠中断，点继续');
    expect(taskErrorReason('原整理任务已停止，未提交后台识图')).toBe('原整理任务已停止，未提交后台识图');
    expect(taskErrorReason('数据库请求超时：@transaction.open，60000 毫秒内未完成')).toContain('数据库');
    expect(taskErrorReason('database request timeout')).toContain('数据库');
    expect(taskErrorReason('fetch failed: timed out')).toContain('模型调用失败');
  });
  test('费用停止的导入和实体任务仍可继续原任务，完成的导入不可重复继续',()=>{
    for(const kind of ['import_path','dream_capture_entities','dream_quick']){
      const run={id:'task-155',kind,status:'completed',result:{status:'partial'}} as ConsoleRun;
      expect(taskCanRetry(run)).toBe(true);
      expect(taskCanRetry({...run,result:undefined,product:{stage:'部分完成，请查看未完成步骤'}} as ConsoleRun)).toBe(true);
      if(kind==='import_path')expect(taskStatus(run)).toBe('部分完成');
      expect(taskCanRetry({...run,result:{status:'clean'}})).toBe(false);
      expect(taskCanRetry({...run,status:'running'})).toBe(false);
      expect(taskCanRetry({...run,status:'failed'})).toBe(true);
    }
  });
  test('零份资料通过验收时不能显示100%，未知价格明确说明费用上限无法核算',()=>{
    const adapter=new TaskProgressAdapter('dream_full');adapter.plan(['capture_entities','extract']);
    const result={status:'partial',phases:[{phase:'capture_entities',status:'warn',details:{pages_processed:0,pages_remaining:1482,stop_reason:'tokens',cost_cny:null,cost_cap_cny:5,cost_cap_enforced:false,unresolved_references:[{target:'missing'}]}}]};
    const view=finishTaskProgress(adapter.view,'completed',result,null);
    expect(view.percent).toBe(0);expect(view.processed).toBe(0);expect(view.total).toBe(1482);
    expect(view.stage).toContain('部分完成');expect(view.metrics).toContainEqual({label:'配置费用上限（无法核算）',value:5});
    expect(view.metrics).toContainEqual({label:'未解析引用',value:1});
  });
  test('深度整理保存观点产出、长期判断和未完成页，旧结果重读仍能显示',()=>{
    const adapter=new TaskProgressAdapter('dream_full');adapter.plan(['propose_takes','consolidate']);
    const result={status:'partial',totals:{pages_added:0,proposals_inserted:374,consolidate_takes_written:8,facts_consolidated:16},phases:[
      {phase:'propose_takes',status:'warn',details:{pages_processed:99,pages_failed:1,remaining:2220,proposals_inserted:374}},
      {phase:'consolidate',status:'ok',details:{takes_written:8,facts_consolidated:16}},
    ]};
    const view=finishTaskProgress(adapter.view,'completed',result,null);
    expect(view.metrics).toContainEqual({label:'候选观点',value:374});
    expect(view.metrics).toContainEqual({label:'长期判断',value:8});
    expect(view.metrics).toContainEqual({label:'合并事实',value:16});
    expect(view.metrics).toContainEqual({label:'观点失败页',value:1});
    expect(view.metrics).toContainEqual({label:'待提炼页',value:2220});
    expect(view.stage).toContain('部分完成');
    expect(finishTaskProgress({...adapter.view,metrics:[{label:'新增资料',value:0}]},'completed',result,null).metrics).toEqual(view.metrics);
    const quick=new TaskProgressAdapter('dream_quick');
    expect(finishTaskProgress(quick.view,'completed',result,null).metrics.some(row=>row.label==='候选观点')).toBe(false);
  });
  test('继续保留完成的知识源和阶段，仅重跑未完成的部分', () => {
    const phase=(name:string,status='ok')=>({phase:name,status,duration_ms:0,summary:'test',details:{}}) as any;
    const checkpoint:MaintenanceCheckpoint={phases:{first:[phase('sync'),phase('extract')],second:[phase('lint'),phase('sync'),phase('extract','fail'),phase('embed')]},
      reports:{first:{status:'clean'},second:{status:'partial'}}};
    resumeMaintenanceCheckpoint(checkpoint,true);
    expect(checkpoint.reports).toEqual({first:{status:'clean'}});
    expect(checkpoint.phases.first.map(item=>item.phase)).toEqual(['sync','extract']);
    expect(checkpoint.phases.second.map(item=>item.phase)).toEqual(['lint','sync']);
    const stopped:MaintenanceCheckpoint={phases:{first:[phase('lint','warn')],second:[phase('lint','warn'),phase('sync')]},reports:{first:{status:'partial'}}};
    resumeMaintenanceCheckpoint(stopped);
    expect(stopped.reports.first.status).toBe('partial');
    expect(stopped.phases.second.map(item=>item.phase)).toEqual(['lint','sync']);
  });
  test('扫描显示独立计数与当前文件，换知识源清除旧文件和阶段百分比', () => {
    const adapter=new TaskProgressAdapter('dream_quick');
    adapter.plan(['lint','sync','extract']);
    adapter.view.file='旧的大文件.md';adapter.view.processed=20;adapter.view.total=6693;adapter.view.phasePercent=64;
    adapter.view.syncScan={scanned:6693,unchanged:0};
    adapter.scope({name:'第二个源',index:1,total:3});
    expect(adapter.view.file).toBeNull();expect(adapter.view.phasePercent).toBeNull();expect(adapter.view.syncScan).toBeUndefined();
    expect(adapter.view.processed).toBeNull();expect(adapter.view.total).toBeNull();
    adapter.event({phase:'cycle.sync',event:'start'});
    adapter.write('{"event":"start","phase":"import.files","total":6693}\n');
    adapter.scan({scanned:1862,unchanged:9,path:'正在检查.md',bytes:1000,updatedAt:new Date().toISOString(),active:true});
    expect(adapter.view.stage).toBe('检查待同步资料');expect(adapter.view.file).toBe('正在检查.md');
    expect(adapter.view.syncScan?.total).toBe(6693);expect(adapter.view.phasePercent).toBe(27.8);
  });
  test('分段日志只更新真实事件，不把扫描和未知总量编成百分比', () => {
    const adapter = new TaskProgressAdapter('import_path');
    adapter.write('[pmbrain phase] import.collect_files start target=test\n');
    expect(adapter.view.percent).toBeNull();
    adapter.write('{"event":"start","phase":"import.files","total":4}\n{"event":"ti');
    adapter.write('ck","phase":"import.files","done":1,"total":4}\n');
    expect(adapter.view.percent).toBe(25);
    adapter.event({ phase: 'import.process' });
    adapter.event({ phase: 'import.vector', file: '示例.xlsx' });
    expect(adapter.view.stage).toBe('生成向量');
    expect(adapter.view.file).toBe('示例.xlsx');
    expect(adapter.view.steps.find(step => step.id === 'process')?.status).toBe('completed');
  });
  test('快速维护按实际步骤推进，新的阶段不沿用上一步百分比', () => {
    const adapter = new TaskProgressAdapter('dream_quick');
    adapter.plan(['lint', 'backlinks', 'sync', 'extract', 'extract_facts', 'resolve_symbol_edges', 'embed', 'orphans']);
    adapter.write('{"event":"start","phase":"cycle.extract"}\n');
    adapter.write('{"event":"tick","phase":"extract.by_mention.scan","done":1440,"total":2372}\n');
    expect(adapter.view.stage).toBe('建立知识关联');
    expect(adapter.view.phasePercent).toBe(60);
    adapter.write('{"event":"start","phase":"cycle.embed"}\n');
    expect(adapter.view.phasePercent).toBeNull();
    expect(adapter.view.steps.find(step => step.id === 'relations')?.status).toBe('completed');
  });
  test('完成与失败使用实际结果，失败保留当时进度且技术错误不充当阶段', () => {
    const adapter = new TaskProgressAdapter('import_path');
    adapter.write('{"event":"tick","phase":"import.files","done":3,"total":4}\n');
    const failed = finishTaskProgress(adapter.view, 'failed', { imported: 3, errors: 1, chunksCreated: 36 }, 'fetch failed');
    expect(failed.percent).toBe(75);
    expect(failed.errorReason).toContain('模型');
    expect(failed.metrics).toContainEqual({ label: '知识分块', value: 36 });
    const completed = finishTaskProgress(adapter.view, 'completed', { imported: 4, errors: 0 }, null);
    expect(completed.percent).toBe(100);
    expect(completed.stage).toBe('导入完成');
    expect(finishTaskProgress(adapter.view, 'completed', { imported: 4, errors: 0, vectorsPending: true }, null).stage).toBe('导入成功，已保存 4 份资料。知识向量化将在空闲时自动进行，可在任务中心暂停或继续。');
  });
  test('优化搜索是独立任务，暂停后保留已完成部分并可继续', () => {
    const adapter = new TaskProgressAdapter('embed_stale');
    expect(adapter.view.name).toBe('知识向量化');
    expect(adapter.view.steps[0]?.label).toBe('知识向量化');
    adapter.event({ phase: 'embed', event: 'start', stage: '正在调用向量模型', unit: '段' });
    expect(adapter.view.stage).toBe('正在调用向量模型');
    const paused = finishTaskProgress(adapter.view, 'cancelled', { embedded: 2, skipped: 1 }, null);
    expect(paused.stage).toBe('已暂停，已完成的部分保留');
    expect(paused.errorReason).toBeNull();
    const held = finishTaskProgress(adapter.view, 'paused', { embedded: 2 }, null);
    expect(held.stage).toBe('已暂停，已完成的部分保留');
    expect(held.errorReason).toBe('已暂停。新导入的资料会记入待向量化，不会自动开始。');
    expect(held.errorCode).not.toBe('user_cancel');
    const run = { id: 'task-9', kind: 'embed_stale', status: 'cancelled' } as ConsoleRun;
    expect(taskStatus(run)).toBe('已暂停');
    expect(taskCanRetry(run)).toBe(true);
    expect(taskStatus({ ...run, status: 'paused', searchOptimize: true })).toBe('已暂停');
    expect(taskCanRetry({ ...run, status: 'paused', searchOptimize: true })).toBe(true);
    expect(taskCanRetry({ ...run, status: 'paused' })).toBe(false);
    expect(taskStatus({ ...run, status: 'failed' })).toBe('失败');
    expect(taskCanRetry({ ...run, status: 'running' })).toBe(false);
  });
  test('整理结果中的 skipped 不显示为实际完成，未知日志不显示在普通进度', () => {
    const adapter = new TaskProgressAdapter('dream_full');
    adapter.plan(['lint', 'sync', 'extract_atoms', 'embed']);
    adapter.write('SQL secret technical diagnostic\n');
    expect(JSON.stringify(adapter.view)).not.toContain('SQL');
    const result = finishTaskProgress(adapter.view, 'completed', { phases: [{ phase: 'lint', status: 'ok' }, { phase: 'sync', status: 'skipped' }, { phase: 'extract_atoms', status: 'ok' }, { phase: 'embed', status: 'ok' }], totals: { pages_added: 12, links_created: 26, pages_embedded: 148 } }, null);
    expect(result.steps.find(step => step.id === 'sync')?.status).toBe('skipped');
    expect(result.metrics).toContainEqual({ label: '新增资料', value: 12 });
  });
  test('整理中的内部文件进度不能覆盖整体步骤进度', () => {
    const adapter = new TaskProgressAdapter('dream_quick');
    adapter.plan(['lint', 'sync', 'extract', 'embed', 'orphans']);
    adapter.event({ phase: 'cycle.sync' });
    adapter.event({ phase: 'import.files', done: 3, total: 4 });
    expect(adapter.view.total).toBeNull();
    expect(adapter.view.stage).toBe('检查待同步资料');
    expect(adapter.view.percent).toBe(0);
  });
  test('部分失败和预览不报告实际全部完成', () => {
    const adapter = new TaskProgressAdapter('dream_quick');
    adapter.plan(['lint', 'sync', 'embed']);
    const partial = finishTaskProgress(adapter.view, 'completed', { status: 'partial', phases: [{ phase: 'lint', status: 'ok' }, { phase: 'sync', status: 'fail' }] }, null);
    expect(partial.stage).toContain('部分完成');
    expect(partial.errorReason).toContain('同步资料');
    const factFailure = finishTaskProgress(adapter.view, 'failed', { phases: [{ phase: 'extract_facts', status: 'fail', error: { message: 'new row violates check constraint "facts_kind_check"' } }] }, '提炼事实失败：new row violates check constraint "facts_kind_check"');
    expect(factFailure.errorReason).toBe('提炼事实失败：new row violates check constraint "facts_kind_check"');
    expect(partial.steps.find(step => step.id === 'embed')?.status).toBe('skipped');
    const modelFailure = finishTaskProgress(adapter.view, 'completed', { status: 'partial', phases: [{ phase: 'sync', status: 'fail', error: { message: 'fetch failed' } }] }, null);
    expect(modelFailure.errorReason).toContain('模型调用失败');
    const preview = finishTaskProgress(adapter.view, 'completed', { phases: [{ phase: 'embed', status: 'ok', details: { dryRun: true } }], totals: { pages_embedded: 10 } }, null);
    expect(preview.stage).toContain('未写入');
    expect(preview.metrics).toContainEqual({ label: '预计向量化', value: 10 });
  });
  test('列表摘要保留产品进度，不传技术日志和模型中间结果，原始记录不改变', () => {
    const run = { product: new TaskProgressAdapter('import_path').view, command: ['legacy'], stdout: 'technical log', stderr: 'technical error', result: { raw: true }, error: 'SQL failure' } as any;
    const summary = taskRunSummary(run);
    expect(summary.product).toEqual(run.product);
    expect(summary.stdout).toBe('');
    expect(summary.result).toBeUndefined();
    expect(summary.error).toBeNull();
    expect(run.stdout).toBe('technical log');
  });
  test('多个知识源按实际步骤累计，切换知识源不沿用上一源的已完成步骤', () => {
    const adapter = new TaskProgressAdapter('dream_quick');
    adapter.plan(['lint', 'sync']);
    adapter.scope({ name: '合成知识源二', index: 1, total: 2 });
    expect(adapter.view.percent).toBe(50);
    expect(adapter.view.completedSteps).toBe(0);
    adapter.event({ phase: 'cycle.lint', event: 'finish' });
    expect(adapter.view.percent).toBe(75);
    expect(adapter.view.steps.find(step => step.id === 'sync')?.status).toBe('pending');
  });
  test('目录导入下一文件时重置文件内步骤，保留整体文件计数', () => {
    const adapter = new TaskProgressAdapter('import_path');
    adapter.event({ phase: 'import.process', file: 'folder-a/one.md' });
    adapter.event({ phase: 'import.vector' });
    adapter.event({ phase: 'import.write' });
    adapter.event({ phase: 'import.files', done: 1, total: 2 });
    adapter.event({ phase: 'import.process', file: 'folder-b/one.md' });
    expect(adapter.view.percent).toBe(50);
    expect(adapter.view.steps.find(step => step.id === 'vector')?.status).toBe('pending');
    expect(adapter.view.file).toBe('one.md');
  });
  test('快速和深度整理的列表统计都保留关系分项和历史剩余', () => {
    for (const kind of ['dream_quick','dream_full']) {
      const result = finishTaskProgress(new TaskProgressAdapter(kind).view,'completed',{phases:[{phase:'extract',status:'ok',details:{relationLinksCreated:2,mentionLinksCreated:4,nerLinksCreated:2,relationHistoricalRemaining:3,mentionHistoricalRemaining:1}}]},null);
      expect(result.metrics).toContainEqual({label:'历史显式关联',value:2});
      expect(result.metrics).toContainEqual({label:'正文实体关联',value:4});
      expect(result.metrics).toContainEqual({label:'关系类型关联',value:2});
      expect(result.metrics).toContainEqual({label:'历史待补关联',value:3});
    }
  });
  test('维护向量阶段有待处理分块时保留可见剩余数量',()=>{
    for(const kind of ['dream_quick','dream_full']){
      const adapter=new TaskProgressAdapter(kind);adapter.plan(['embed']);
      const result=finishTaskProgress(adapter.view,'completed',{phases:[{phase:'embed',status:'warn',details:{vectorizationDeferred:true,remainingChunks:2,embedded:3}}]},null);
      expect(result.steps.find(step=>step.phases.includes('embed'))?.detail).toContain('向量化等待继续');
      expect(result.steps.find(step=>step.phases.includes('embed'))?.detail).toContain('已保存 3 个向量，剩余 2 个分块');
    }
  });
  test('后台识图显示实际图片计数并在完成后保留计数',()=>{
    const adapter=new TaskProgressAdapter('document_ocr');adapter.plan(['ocr']);adapter.write(JSON.stringify({event:'tick',phase:'import.process.ocr',done:2,total:3,unit:'张图片'})+'\n');
    expect(adapter.view.processed).toBe(2);expect(adapter.view.total).toBe(3);expect(adapter.view.phaseProgress?.remaining).toBe(1);
    adapter.event({phase:'import.process.ocr',event:'tick',done:3,total:3});adapter.event({phase:'ocr',event:'finish'});const done=finishTaskProgress(adapter.view,'completed',{status:'completed'},null);expect(done.processed).toBe(3);expect(done.total).toBe(3);
  });
});

test('分段日志中的整理阶段传给关系审计，子进度和无关日志不能覆盖归属',()=>{
  fc.assert(fc.property(fc.integer({min:1,max:88}),fc.constantFrom('extract','synthesize','capture_entities','extract_atoms'),(size,phase)=>{
    const adapter=new TaskProgressAdapter('dream_full');
    const phases:string[]=[];
    const text=['sync',phase].map(name=>JSON.stringify({event:'start',phase:'cycle.'+name})+'\n').join('')+'{"phase":"extract.by_mention.scan","event":"tick"}\nnoise\n';
    for(let i=0;i<text.length;i+=size)adapter.write(text.slice(i,i+size),next=>phases.push(next));
    expect(phases).toEqual(['cycle.sync','cycle.'+phase]);
  }),{seed:28811});
});
