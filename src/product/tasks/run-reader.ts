import type { ConsoleRun } from '../../commands/natural-lang/types.ts';
import { taskUsesFileQueue, type DocumentOcrOverview, type SyncFileDetails } from '../../../shared/task-progress.ts';
import { withDatabasePriority } from '../database/priority.ts';
import type { FileProjection } from './file-projection.ts';
import type { SyncFileQueue } from './sync-file-queue.ts';
import type { TaskRunStore } from './run-store.ts';
import { toRun, withSavedProgress } from './run-presentation.ts';

interface LiveTasks {
  executions: ReadonlyMap<number, { run(): ConsoleRun }>;
  sessionViews: ReadonlyMap<number, ConsoleRun>;
  stoppingSessions: ReadonlyMap<number, unknown>;
  stopIntents: ReadonlySet<number>;
  fileSessions: ReadonlyMap<number, number>;
  isRecovering(): boolean;
  isStopped(): boolean;
  onSettled(id: number): void;
}

const HISTORY_LIMIT = 120;

export class TaskRunReader {
  private cached: ConsoleRun[] = [];
  private sequence = 0;
  private readonly versions = new WeakMap<ConsoleRun, number>();
  private historyRead: Promise<ConsoleRun[]> | null = null;
  private backgroundRead: Promise<unknown> | null = null;
  private ocrOverviewCache: DocumentOcrOverview | null = null;
  private ocrOverviewRefreshing: Promise<void> | null = null;
  private ocrOverviewAt = 0;
  private ocrOverviewError: string | null = null;

  constructor(
    private readonly store: Pick<TaskRunStore, 'files' | 'historyJobs' | 'job' | 'documentOcrOverview' | 'documentOcrJobs'>,
    private readonly projection: Pick<FileProjection, 'details' | 'active'>,
    private readonly filesQueue: Pick<SyncFileQueue, 'counts'>,
    private readonly live: LiveTasks,
  ) {}

  async drain(): Promise<void> {
    await Promise.allSettled([this.historyRead, this.backgroundRead, this.ocrOverviewRefreshing]);
  }

  remember(run: ConsoleRun, order = ++this.sequence): void {
    this.versions.set(run, order);
    this.cached = [run, ...this.cached.filter(row => row.id !== run.id)].slice(0, HISTORY_LIMIT);
  }

  findCached(id: string) {
    return this.cached.find(run => run.id === id);
  }

  activeFileRunIds(): number[] {
    return this.cached.filter(run => taskUsesFileQueue(run.kind) && ['running', 'queued'].includes(run.status))
      .map(run => Number(run.id.slice(5)));
  }

  async files(id: string, after = 0): Promise<SyncFileDetails | null> {
    if (!/^task-\d+$/.test(id) || !Number.isSafeInteger(after) || after < 0) return null;
    const key = Number(id.slice(5));
    const projected = this.projection.details(key, after);
    if (projected || this.live.isRecovering()) return projected ?? null;
    return this.store.files(key, after);
  }

  private refresh(label: string, read: () => Promise<unknown>): void {
    if (this.backgroundRead || this.historyRead || this.live.isStopped() || this.live.isRecovering()) return;
    this.backgroundRead = withDatabasePriority(3, read)
      .catch(error => console.error('[tasks] ' + label + ' read failed:', error instanceof Error ? error.message : error))
      .finally(() => { this.backgroundRead = null; });
  }

  private async readHistory(): Promise<ConsoleRun[]> {
    const order = ++this.sequence;
    const jobs = await this.store.historyJobs();
    const rows = jobs.map(job => toRun(job, job.status === 'cancelled' && this.live.executions.has(job.id)));
    const newer = this.cached.filter(run => (this.versions.get(run) ?? 0) > order);
    const keep = new Set(newer.map(run => run.id));
    for (const row of rows) this.versions.set(row, order);
    this.cached = newer.length
      ? [...newer, ...rows.filter(row => !keep.has(row.id))].slice(0, HISTORY_LIMIT)
      : rows;
    return this.cached;
  }

  async listRuns(): Promise<ConsoleRun[]> {
    if (this.live.isRecovering()) return this.cachedRuns();
    if (this.live.executions.size) {
      this.refresh('history', () => this.readHistory());
      return this.cachedRuns();
    }
    this.historyRead ??= this.readHistory().finally(() => { this.historyRead = null; });
    const rows = await this.historyRead;
    const stopping = [...this.live.stopIntents].some(id => this.live.sessionViews.get(id)?.status === 'running');
    if (this.live.executions.size || this.live.stoppingSessions.size || stopping) return this.cachedRuns();
    return rows;
  }

  private withFiles(run: ConsoleRun): ConsoleRun {
    if (!run.product) return run;
    const activeFiles = this.projection.active(Number(run.id.slice(5)));
    return { ...run, product: { ...run.product, activeFiles } };
  }

  cachedRuns(): ConsoleRun[] {
    const { executions, stopIntents, sessionViews, stoppingSessions } = this.live;
    const saved = new Map(this.cached.map(run => [run.id, run]));
    const running = new Map<string, ConsoleRun>();
    for (const [id, execution] of executions) {
      const run = (stopIntents.has(id) && sessionViews.get(id)) || execution.run();
      if (run.kind !== 'sync_file') running.set(run.id, run);
    }
    for (const [id, run] of sessionViews) {
      if (running.has(run.id)) continue;
      const record = saved.get(run.id);
      const stopping = stoppingSessions.has(id) || (stopIntents.has(id) && run.status === 'running');
      if (!stopping && record && ['completed', 'cancelled'].includes(record.status)) continue;
      running.set(run.id, run);
    }
    const current = Array.from(running.values(), run => {
      const merged = withSavedProgress(run, saved.get(run.id));
      return taskUsesFileQueue(run.kind) ? this.withFiles(merged) : merged;
    });
    return [...current, ...this.cached.filter(run => !running.has(run.id))]
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, HISTORY_LIMIT);
  }

  async getRun(id: string): Promise<ConsoleRun | null> {
    if (!/^task-\d+$/.test(id)) return null;
    const key = Number(id.slice(5));
    const { executions, sessionViews, stopIntents, stoppingSessions, fileSessions } = this.live;
    const session = sessionViews.get(key);
    if (session && stopIntents.has(key)) return session;
    const execution = executions.get(key);
    const saved = this.findCached(id);
    if (execution) {
      this.refresh('status', async () => {
        const order = ++this.sequence;
        const job = await this.store.job(key, false);
        if (job && this.findCached(id) === saved) this.remember(toRun(job), order);
      });
      return withSavedProgress(execution.run(), saved);
    }
    if (session && (stoppingSessions.has(key) || session.status === 'failed'
      || (['running', 'queued'].includes(session.status) && [...fileSessions.values()].includes(key)))) {
      return this.withFiles(session);
    }
    if (this.live.isRecovering()) return this.cachedRuns().find(run => run.id === id) ?? null;
    const order = ++this.sequence;
    const job = await this.store.job(key);
    if (!job) return null;
    const run = toRun(job, job.status === 'cancelled' && executions.has(key));
    if (run.product?.deep?.stages.some(stage => stage.id === 'sync') && !run.product.syncFiles) {
      const counts = await this.filesQueue.counts(job.id);
      if (counts.total) run.product.syncFiles = counts;
    }
    const stopping = sessionViews.get(key);
    if (stopping && stopIntents.has(key)) return stopping;
    const current = executions.get(key);
    if (current) return withSavedProgress(current.run(), run);
    const latest = this.findCached(id);
    if (latest && (this.versions.get(latest) ?? 0) > order) return latest;
    if (!['running', 'queued'].includes(run.status) && session === sessionViews.get(key)) this.live.onSettled(key);
    this.remember(run, order);
    return run;
  }

  documentOcrOverview() { return this.store.documentOcrOverview(); }
  cachedDocumentOcrOverview() { return this.ocrOverviewCache; }
  cachedDocumentOcrError() { return this.ocrOverviewError; }

  refreshDocumentOcrOverview(): void {
    if (this.live.isStopped() || this.live.isRecovering() || this.ocrOverviewRefreshing || Date.now() - this.ocrOverviewAt < 5000) return;
    this.ocrOverviewRefreshing = withDatabasePriority(3, () => this.documentOcrOverview())
      .then(overview => {
        this.ocrOverviewCache = overview;
        this.ocrOverviewError = null;
      })
      .catch(error => {
        this.ocrOverviewError = error instanceof Error ? error.message : String(error);
        console.error('[tasks] OCR overview:', this.ocrOverviewError);
      })
      .finally(() => {
        this.ocrOverviewAt = Date.now();
        this.ocrOverviewRefreshing = null;
      });
  }

  async documentOcrRuns(options: { before?: number | null; limit?: number } = {}) {
    const { jobs, next } = await this.store.documentOcrJobs(options);
    return { rows: jobs.map(job => this.live.executions.get(job.id)?.run() ?? toRun(job)), next };
  }
}
