import type { ConsoleRun } from '../lib/shared';
import { deepOrganizePercent, deepOrganizeTotals, deepStageElapsed, deepStageTitle } from '../../../shared/deep-organize-progress';
import {maintenancePercent} from '../../../shared/maintenance-progress';
import { taskIsPartial, taskStatusLabel, taskWasSkipped } from '../../../shared/task-view-state';

export function taskPhaseSummary(run: ConsoleRun, now = Date.now()) {
  const view=run.product,phase=view?.phaseProgress;
  const terminal=!['running','queued'].includes(run.status);
  if(view?.maintenance||view?.importCounts){
    const round=view.maintenance,counts=view.importCounts,files=view.syncFiles;
    const total=round?round.scan.complete?round.scan.incremental:null:view.total;
    const completed=round?files?.completed??0:counts?.imported??0,failed=round?files?.failed??0:counts?.failed??0;
    const milliseconds=terminal?run.durationMs:Math.max(0,now-Date.parse(run.startedAt)),seconds=milliseconds==null?null:Math.floor(milliseconds/1000);
    return {count:round&&!round.scan.complete?`已扫描 ${round.scan.scanned} 份`: `${completed} / ${total??'待统计'} 份资料${counts?.unchanged?` · 未变化 ${counts.unchanged}`:''}${failed?` · 失败 ${failed}`:''}`,
      durationLabel:'任务总耗时',duration:seconds==null?'暂未记录':seconds<60?`${seconds} 秒`:`${Math.floor(seconds/60)} 分 ${seconds%60} 秒`,
      remaining:round&&round.stage!=='sync'&&round.stage!=='done'?`${Math.max(0,(round.current?.total??0)-(round.current?.completed??0))} 个`:total==null?'待统计':`${Math.max(0,total-(round?completed+failed:counts?.processed??0))} 个`,active:run.status==='running'?view.activeFiles?.length??phase?.active:null,failed};
  }
  const elapsed=terminal
    ?typeof run.durationMs==='number'&&Number.isFinite(run.durationMs)?Math.max(0,run.durationMs):null
    :view?.deep ? view.deep.current ? deepStageElapsed(view.deep.current,now) : null
    :phase?phase.elapsedMs+(run.status==='running'&&phase.startedAt?Math.max(0,now-Date.parse(phase.startedAt)):0):null;
  const seconds=elapsed==null?null:Math.floor(elapsed/1000);
  const sync=phase?.id==='sync'&&!view?.syncScan?.active?view?.syncFiles:undefined;
  const importing=run.kind==='import_path';
  const completed=importing?view?.processed??null:sync?.completed??phase?.completed??(phase?null:view?.processed??null);
  const total=importing?view?.total??null:sync?.total??phase?.total??(phase?null:view?.total??null);
  const remaining=importing?(total!=null&&completed!=null?Math.max(0,total-completed):null):sync?.remaining??phase?.remaining;
  const fresh=view?.heartbeatAt!=null&&now-Date.parse(view.heartbeatAt)<30000;
  return {count:completed==null?'待统计':`${completed} / ${total??'待统计'} ${importing||sync?'份资料':phase?.unit??'项'}`,
    durationLabel:terminal?'任务耗时':'阶段耗时',
    duration:seconds==null?'暂未记录':seconds<60?`${seconds} 秒`:`${Math.floor(seconds/60)} 分 ${seconds%60} 秒`,
    remaining:remaining==null?'待统计':`${remaining} 个`,active:run.status==='running'&&fresh?phase?.active:null,failed:view?.failedUnits??0};
}

export const taskStopping = (run: ConsoleRun) => run.status === 'running' && run.error === '正在停止任务…';
export const taskCanRetry=(run:ConsoleRun)=>run.id.startsWith('task-')&&(['failed','cancelled'].includes(run.status)||(run.searchOptimize===true&&run.status==='paused')||(run.status==='completed'&&taskIsPartial(run)&&(['import_path','dream_capture_entities','dream_quick','dream_cycle','dream_sync'].includes(run.kind)||(run.kind==='dream_full'&&Number(run.product?.retryableEntityPages)>0))));
export const taskRoundCompleted = (run: ConsoleRun) => run.kind.startsWith('dream_') && run.status === 'completed' && !taskWasSkipped(run);
const settledImportStage = /^(?:部分完成|导入失败|导入完成|导入成功|任务未完成|任务未执行|预览完成)/;
export const taskLiveStage = (run: ConsoleRun) => {
  if (run.product?.deep) return deepStageTitle(run.product.deep);
  const stage = run.product?.stage;
  const live = run.status === 'queued' || run.status === 'running';
  if (live && run.kind === 'import_path' && stage && settledImportStage.test(stage)) return run.status === 'queued' ? '排队中' : '执行中';
  return stage;
};
export const taskPercent = (run: ConsoleRun) => run.product?.deep?deepOrganizePercent(run.product.deep)
  :run.product?.maintenance?maintenancePercent(run.product.maintenance,run.product.syncFiles)
  :run.product?.importCounts&&run.product.total!=null?run.product.total?Math.min(100,Math.round((run.product.importCounts.imported+run.product.importCounts.unchanged)/run.product.total*1000)/10):100
  :run.product?.vectorTotals?run.product.vectorTotals.total?Math.min(100,Math.round(run.product.vectorTotals.completed/run.product.vectorTotals.total*1000)/10):run.status==='completed'?100:null
  :taskRoundCompleted(run) ? null : run.status==='running'&&run.kind.startsWith('dream_')&&run.product?.phaseProgress ? run.product.phasePercent : run.product?.percent ?? null;
export const taskStatus = taskStatusLabel;

export function quickVectorSummary(run: ConsoleRun, runs: ConsoleRun[]): string | null {
  if (!run.kind.includes('quick')) return null;
  const value = (run.result as { quickVector?: unknown } | undefined)?.quickVector;
  const entries = (Array.isArray(value) ? value : value ? [value] : []).filter((item): item is { taskId?: string; pages?: number; error?: string } => !!item && typeof item === 'object');
  const error = entries.find(item => item.error)?.error;
  if (error) return `本轮向量任务未能提交：${error}`;
  const ids = [...new Set(entries.flatMap(item => item.taskId ? [item.taskId] : []))];
  if (!ids.length) return null;
  const jobs = ids.flatMap(id => runs.filter(item => item.id === id));
  const failed = jobs.find(job => job.status === 'failed');
  if (failed) return `本轮向量化未完成：${failed.error ?? failed.product?.errorReason ?? '请在任务中心查看原因'}`;
  if (jobs.some(job => job.status === 'paused' || job.status === 'cancelled')) return '本轮资料的向量化已暂停，可在任务中心继续。';
  if (jobs.length === ids.length && jobs.every(job => job.status === 'completed')) return '本轮资料向量化已完成。';
  if (jobs.length < ids.length) return '本轮向量任务已提交，可在任务中心查看状态。';
  return '本轮资料向量化在后台进行，可在任务中心查看进度。';
}

const remainingMetric = (label: string) => /^(?:待|剩余|未关联|未解析|孤立|异常)|失败|待补/.test(label);
const operationalMetric = (label: string) => /Token|费用|预算|上限/.test(label);

export function taskRoundSummary(run: ConsoleRun): { completed: string[]; remaining: string[]; reason: string | null } {
  const view=run.product;
  const completed=(view?.metrics??[]).filter(metric=>metric.value>0 && !remainingMetric(metric.label) && !operationalMetric(metric.label)).map(metric=>`${metric.label} ${metric.value}`);
  const remaining=(view?.metrics??[]).filter(metric=>metric.value>0 && remainingMetric(metric.label)).map(metric=>`${metric.label} ${metric.value}`);
  if(view?.syncFiles){
    if(view.syncFiles.completed>0)completed.unshift(`同步资料 ${view.syncFiles.completed} 份`);
    if(view.syncFiles.failed>0)remaining.push(`同步失败 ${view.syncFiles.failed} 份`);
    if(view.syncFiles.remaining>0)remaining.push(`待同步 ${view.syncFiles.remaining} 份`);
  }
  if(!completed.length)completed.push(...(view?.steps??[]).filter(step=>step.status==='completed').map(step=>step.label));
  remaining.push(...(view?.steps??[]).filter(step=>['pending','running','failed'].includes(step.status)).map(step=>step.label));
  return {completed:[...new Set(completed)],remaining:[...new Set(remaining)],reason:view?.errorReason??run.error??null};
}

export function taskHasRemaining(run: ConsoleRun): boolean {
  const summary=taskRoundSummary(run);
  return summary.remaining.length>0 || Boolean(summary.reason) || Boolean(run.product?.stage.startsWith('部分完成'));
}

export function taskRoundListSummary(run: ConsoleRun): string {
  const deep=run.product?.deep;
  if(deep){
    const totals=deepOrganizeTotals(deep);
    return `同步 ${totals.files} 份 · 新建 ${totals.newKnowledge} 个知识成果 · 维护 ${totals.maintainedKnowledge} 个 · 关联 ${totals.links} 条${totals.unclassifiedKnowledge ? ` · 历史知识点 ${totals.unclassifiedKnowledge}` : ''}`;
  }
  const round=run.product?.maintenance;
  if(round)return `已导入 ${run.product?.syncFiles?.completed??0} / ${round.scan.incremental??'待统计'} 份 · 关联 ${round.entities.total} 个已有实体`;
  const summary=taskRoundSummary(run);
  return [summary.completed.slice(0,2).join(' · ')||'本轮没有新增知识成果',summary.remaining.length?`待处理：${summary.remaining.slice(0,2).join(' · ')}`:summary.reason?`未完成原因：${summary.reason}`:taskHasRemaining(run)?'还有未完成事项，可查看详情':''].filter(Boolean).join('；');
}
