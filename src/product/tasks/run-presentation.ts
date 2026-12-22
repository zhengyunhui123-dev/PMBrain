import type { ConsoleRun } from '../../commands/natural-lang/types.ts';
import type { MinionJob } from '../../core/minions/types.ts';
import type { TaskProductProgress } from '../../../shared/task-progress.ts';
import { deepOrganizeElapsed, isStagedDeepOrganize, type DeepRunTiming } from '../../../shared/deep-organize-progress.ts';
import type { ProductTask } from './types.ts';
import type { TaskBudgetState } from './task-budget.ts';
import { maintenanceFailure } from './maintenance-orchestration.ts';
import { applyTaskBudget, finishTaskProgress, TaskProgressAdapter } from './progress-adapter.ts';

export type Progress = { product?: TaskProductProgress; output?: string; result?: Record<string, unknown>; cancelRequested?: boolean; files?: Record<string, unknown>[] };

export function deepRunTiming(job: MinionJob, endedAt: Date | null): DeepRunTiming {
  const saved = job.data.deepTiming as DeepRunTiming | undefined;
  const timing = saved ?? { elapsedMs: 0, activeSince: job.started_at?.getTime() ?? null };
  return endedAt ? { elapsedMs: deepOrganizeElapsed(timing, endedAt.getTime()), activeSince: null } : timing;
}

export function toRun(job: MinionJob, stopping = false): ConsoleRun {
  const progress = (job.progress ?? {}) as Progress;
  const settled = !['waiting', 'active', 'delayed', 'waiting-children'].includes(job.status);
  const activeDeepRun = !settled && job.data.kind === 'dream_full';
  const visibleResult = activeDeepRun ? undefined : job.result ?? progress.result;
  const savedResult = settled ? visibleResult : undefined;
  const failure = settled && String(job.data.kind).startsWith('dream_') ? maintenanceFailure(savedResult) : null;
  const heldPartial = failure === null && !!savedResult && typeof savedResult === 'object' && (savedResult as { status?: string }).status === 'partial';
  const previousParseError = heldPartial && job.data.kind === 'dream_full'
    && job.error_text?.startsWith('实体摄入失败：ingest_provider_parse:');
  const error = activeDeepRun || previousParseError ? null : failure ?? job.error_text;
  const adapter = new TaskProgressAdapter(String(job.data.kind), progress.product);
  if (previousParseError) {
    adapter.view.errorReason = null;
    delete adapter.view.errorCode;
  }
  if (!progress.product) adapter.write(progress.output ?? '');
  const task = job.data.task as ProductTask;
  if(task?.type==='embed'&&task.input.quickVector&&!adapter.view.vectorTotals&&job.data.initialVectorTotals)adapter.view.vectorTotals=job.data.initialVectorTotals as TaskProductProgress['vectorTotals'];
  const searchOptimize = task?.type === 'embed' && (task.input.searchOptimize === true || task.input.quickVector === true);
  const status: ConsoleRun['status'] = stopping ? 'running' : failure ? 'failed' : job.status === 'completed' || (heldPartial && ['failed', 'dead'].includes(job.status)) ? 'completed'
    : job.status === 'cancelled' ? 'cancelled' : searchOptimize && job.status === 'paused' ? 'paused'
    : ['dead', 'failed', 'paused'].includes(job.status) ? 'failed'
    : ['active', 'waiting-children'].includes(job.status) ? 'running' : 'queued';
  const endedAt = job.finished_at ?? (['completed', 'cancelled', 'dead', 'failed', 'paused'].includes(job.status) ? job.updated_at : null);
  const deepTiming = task?.type === 'dream' && isStagedDeepOrganize(task.input) ? deepRunTiming(job, endedAt) : undefined;
  adapter.view.relations = { available: Object.hasOwn(job.data, 'relations'), total: Object.keys((job.data.relations ?? {}) as object).length };
  adapter.view.gitResults = Object.values(job.data.gitResults ?? {});
  if (searchOptimize && status === 'running' && job.data.searchOptimizePause === 'manual') {
    adapter.view.stage = '正在暂停，当前批次保存后停止';
  }
  if(job.data.taskBudget){const {reservations,pendingPricing,exemptReservations,...budget}=job.data.taskBudget as TaskBudgetState;adapter.view.budget=budget;}
  if (task?.type === 'import') adapter.view.material = { ...adapter.view.material,
    name: (task.input.ocrOnly?.relativePath??task.input.path).split(/[\\/]/).filter(Boolean).at(-1) ?? task.input.path,
    sourceId: task.input.sourceId ?? 'default', directory: task.input.directory === true,
  };
  return {
    product: finishTaskProgress(adapter.view, status, visibleResult, error, (job.finished_at ?? job.updated_at).getTime()),
    id: `task-${job.id}`, kind: String(job.data.kind), command: [], status,
    ...(searchOptimize ? { searchOptimize: true } : {}),
    trigger: job.data.trigger === 'scheduled' ? 'scheduled' : 'manual',
    stdout: progress.output ?? '', stderr: '', error: stopping ? '正在停止任务…' : error,
    exitCode: status === 'completed' ? 0 : ['failed', 'cancelled'].includes(status) ? 1 : null,
    startedAt: (job.started_at ?? job.created_at).toISOString(),
    completedAt: job.finished_at?.toISOString() ?? null,
    durationMs: deepTiming && endedAt ? deepTiming.elapsedMs : job.finished_at ? job.finished_at.getTime() - (job.started_at ?? job.created_at).getTime() : null,
    ...(deepTiming ? { deepTiming } : {}),
    result: task?.type === 'assistant' ? { assistantId: task.input.assistantId, conversationId: task.input.conversationId, ...((job.result ?? progress.result) as Record<string, unknown> ?? {}) } : visibleResult,
  };
}

export function withSavedProgress(run: ConsoleRun, saved?: ConsoleRun): ConsoleRun {
  if (!run.product || !saved?.product) return run;
  const { relations, gitResults, budget } = saved.product;
  const product = { ...run.product, relations, gitResults };
  if (budget && (budget.revision ?? 0) > (product.budget?.revision ?? 0)) applyTaskBudget(product, budget);
  return { ...run, product };
}
