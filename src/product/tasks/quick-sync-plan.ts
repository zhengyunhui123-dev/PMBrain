import { appendFile, mkdir, readFile, rm } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import type { BrainEngine } from '../../core/engine.ts';
import { loadSyncFailures } from '../../core/sync-failure-ledger.ts';
import { isAfterSyncCutoff } from '../../core/sync-file-runtime.ts';
import type { SyncFileInput, MaintenanceCheckpoint } from './types';
import type { MaintenanceRoundProgress } from '../../../shared/maintenance-progress';
import { quickScanLogPath } from './checkpoint.ts';
import { loadQuickScanFingerprints, quickScanManifestKey, refreshedManifest, saveQuickScanFingerprints } from './quick-scan-index.ts';
import type { SyncFileManifest } from './sync-file-queue.ts';
import { matchesSyncFileStat, readSyncPath } from './resource-guard.ts';

const LOG_BATCH = 32;

type ScanLogLine =
  | { type: 'plan'; sourceId: string; root: string; paths: string[] }
  | { type: 'file'; sourceId: string; unchanged: true; file: Pick<SyncFileInput,'path'> }
  | { type: 'file'; sourceId: string; unchanged: false; file: SyncFileInput }
  | { type: 'nextRound'; sourceId: string; path: string };

export class QuickSyncPlan {
  preparing = true;
  sourceId = 'default';
  private checked = new Map<string, Set<string>>();
  private deferred = new Map<string, Set<string>>();
  private files = new Map<string, Map<string, SyncFileInput>>();
  private fingerprints = new Map<string, Map<string, SyncFileManifest>>();
  private refreshes = new Map<string, Map<string, string>>();
  private logBuffer: string[] = [];
  private logLines: ScanLogLine[] | null = null;
  private restored = new Set<string>();
  constructor(private checkpoint: MaintenanceCheckpoint, private save: () => Promise<unknown>, readonly notify: (scan: MaintenanceRoundProgress['scan']) => void, private jobId: number | null = null, private cutoffAt = Date.now()) {
    checkpoint.quickSync ??= { sources: {} };
  }
  get sources() { return this.checkpoint.quickSync!.sources; }
  get current() { return this.sources[this.sourceId]; }
  file(path: string) {
    if (!this.files.has(this.sourceId)) this.files.set(this.sourceId, new Map(this.current.entries.map(file => [file.path, file])));
    return this.files.get(this.sourceId)!.get(path);
  }
  isAfterCutoff(info: Stats): boolean {
    return isAfterSyncCutoff(info, this.cutoffAt);
  }
  async plannedFile(path: string) {
    const file = this.file(path);
    if (!file || this.nextRoundPaths(this.sourceId).has(path) || !/^[a-f0-9]{64}$/.test(file.hash)) return null;
    const info = await readSyncPath(path);
    return matchesSyncFileStat(file, info) ? { hash: file.hash, size: info.size } : null;
  }
  async canReconcileMissing(root: string, path: string): Promise<boolean> {
    const base = resolve(root);
    const file = resolve(base, path);
    if (file === base || !file.startsWith(base.endsWith(sep) ? base : base + sep) || await readSyncPath(file)) return false;
    for (let parent = dirname(file); ; parent = dirname(parent)) {
      const info = await readSyncPath(parent);
      if (info) return info.isDirectory() && !this.isAfterCutoff(info);
      if (parent === base) return false;
    }
  }
  stored(sourceRoot: string, relativePath: string) {
    return this.fingerprints.get(this.sourceId)?.get(quickScanManifestKey(this.sourceId, sourceRoot, relativePath));
  }
  async loadFingerprints(engine: BrainEngine, sourceRoot: string, root: string, paths: readonly string[], ocrModel?: string | null) {
    if (this.fingerprints.has(this.sourceId)) return;
    const fingerprints = await loadQuickScanFingerprints(engine, this.sourceId, sourceRoot, root, paths, ocrModel);
    for (const row of loadSyncFailures()) {
      if (row.source_id === this.sourceId && row.state !== 'acknowledged') {
        fingerprints.delete(quickScanManifestKey(this.sourceId, sourceRoot, row.path));
      }
    }
    this.fingerprints.set(this.sourceId, fingerprints);
  }
  noteRefresh(sourceRoot: string, relativePath: string, size: number, mtimeMs: number, ctimeMs?: number) {
    const key = quickScanManifestKey(this.sourceId, sourceRoot, relativePath);
    const stored = this.fingerprints.get(this.sourceId)?.get(key);
    if (!stored) return;
    const next = refreshedManifest(stored, size, mtimeMs, ctimeMs);
    this.fingerprints.get(this.sourceId)!.set(key, next);
    const bucket = this.refreshes.get(this.sourceId) ?? new Map<string, string>();
    bucket.set(key, JSON.stringify(next));
    this.refreshes.set(this.sourceId, bucket);
  }
  async flushRefreshes(engine: BrainEngine) {
    const bucket = this.refreshes.get(this.sourceId);
    if (!bucket?.size) return;
    await saveQuickScanFingerprints(engine, [...bucket].map(([key, value]) => ({ key, value })));
    bucket.clear();
  }
  async restore(sourceId = this.sourceId) {
    if (this.restored.has(sourceId)) return;
    this.restored.add(sourceId);
    const lines = (await this.readLog()).filter(line => line.sourceId === sourceId);
    const planLine = [...lines].reverse().find(line => line.type === 'plan');
    if (!this.sources[sourceId] && planLine?.type === 'plan') {
      this.sources[sourceId] = { root: planLine.root, paths: planLine.paths, checked: 0, checkedPaths: [], unchanged: 0, entries: [], complete: false };
    }
    const plan = this.sources[sourceId];
    if (!plan) return;
    for (const line of lines) {
      if (line.type === 'nextRound') this.markDeferred(sourceId, line.path);
      if (line.type === 'file' && this.markChecked(sourceId, line.file.path)) {
        if (line.unchanged) plan.unchanged++;
        else plan.entries.push(line.file);
      }
    }
  }
  async list(root: string, discover: () => string[]) {
    await this.restore();
    if (!this.current) {
      const paths = discover();
      if (paths.length > 20000) throw new Error('资源保护：本轮扫描资料超过 20000 份，未创建导入清单。');
      this.sources[this.sourceId] = { root, paths, checked: 0, checkedPaths: [], unchanged: 0, entries: [], complete: false };
      await this.writeLog(JSON.stringify({ type: 'plan', sourceId: this.sourceId, root, paths } satisfies ScanLogLine));
    }
    if (this.current.root !== root) throw new Error('知识源路径已改变，本轮固定清单不能用于新路径');
    return [...this.current.paths];
  }
  imports() {
    if (!this.current) return undefined;
    if (!this.preparing) {
      const deferred = this.nextRoundPaths(this.sourceId);
      return this.current.entries.map(file => file.path).filter(path => !deferred.has(path));
    }
    const checked = this.checkedPaths(this.sourceId);
    return this.current.paths.filter(path => !checked.has(path));
  }
  async record(file: SyncFileInput, unchanged: boolean) {
    const plan = this.current;
    if (!this.markChecked(this.sourceId, file.path)) return;
    if (unchanged) plan.unchanged++;
    else plan.entries.push({ ...file, scanValidated: true });
    const line: ScanLogLine = unchanged
      ? { type: 'file', sourceId: this.sourceId, unchanged: true, file: { path: file.path } }
      : { type: 'file', sourceId: this.sourceId, unchanged: false, file: plan.entries.at(-1)! };
    this.logBuffer.push(JSON.stringify(line));
    if (this.logBuffer.length >= LOG_BATCH) await this.flushLog();
    this.notify(this.scan(false));
  }
  async defer(path: string) {
    if (!this.markDeferred(this.sourceId, path)) return;
    const line = JSON.stringify({ type: 'nextRound', sourceId: this.sourceId, path } satisfies ScanLogLine);
    if (this.preparing) {
      this.logBuffer.push(line);
      if (this.logBuffer.length >= LOG_BATCH) await this.flushLog();
      this.notify(this.scan(false));
    } else {
      await this.writeLog(line);
    }
  }
  async finish() {
    await this.flushLog();
    this.current.complete = true;
    await this.save();
    this.notify(this.scan(false));
  }
  async discardLog() {
    await this.flushLog();
    if (!this.jobId) return;
    await rm(quickScanLogPath(this.jobId), { force: true });
  }
  scan(complete: boolean): MaintenanceRoundProgress['scan'] {
    const plans = Object.values(this.sources), scanned = plans.reduce((sum, plan) => sum + plan.checked, 0);
    const nextRound = plans.reduce((sum, plan) => sum + (plan.nextRoundPaths?.length ?? 0), 0);
    return { scanned, unchanged: plans.reduce((sum, plan) => sum + plan.unchanged, 0),
      incremental: complete ? Object.entries(this.sources).reduce((sum, [id, plan]) =>
        sum + plan.entries.filter(file => !this.nextRoundPaths(id).has(file.path)).length, 0) : undefined,
      total: complete ? scanned : undefined, complete, ...(nextRound ? { nextRound } : {}) };
  }
  private checkedPaths(sourceId: string) {
    if (!this.checked.has(sourceId)) this.checked.set(sourceId, new Set(this.sources[sourceId].checkedPaths));
    return this.checked.get(sourceId)!;
  }
  private markChecked(sourceId: string, path: string): boolean {
    const checked = this.checkedPaths(sourceId);
    if (checked.has(path)) return false;
    checked.add(path);
    const plan = this.sources[sourceId];
    plan.checkedPaths.push(path);
    plan.checked++;
    return true;
  }
  private nextRoundPaths(sourceId: string) {
    if (!this.deferred.has(sourceId)) this.deferred.set(sourceId, new Set(this.sources[sourceId].nextRoundPaths));
    return this.deferred.get(sourceId)!;
  }
  private markDeferred(sourceId: string, path: string): boolean {
    const deferred = this.nextRoundPaths(sourceId);
    if (deferred.has(path)) return false;
    deferred.add(path);
    this.markChecked(sourceId, path);
    (this.sources[sourceId].nextRoundPaths ??= []).push(path);
    return true;
  }
  private async flushLog() {
    if (!this.logBuffer.length) return;
    const lines = this.logBuffer;
    this.logBuffer = [];
    await this.writeLog(lines.join('\n'));
  }
  private async writeLog(text: string) {
    if (!this.jobId) return;
    const path = quickScanLogPath(this.jobId);
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, `${text}\n`, { mode: 0o600 });
    this.logLines = null;
  }
  private async readLog(): Promise<ScanLogLine[]> {
    if (this.logLines) return this.logLines;
    if (!this.jobId) return this.logLines = [];
    const text = await readFile(quickScanLogPath(this.jobId), 'utf8').catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw error;
    });
    return this.logLines = text.split('\n').filter(Boolean).map(line => JSON.parse(line) as ScanLogLine);
  }
}
