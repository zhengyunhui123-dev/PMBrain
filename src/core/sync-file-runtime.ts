import { lstatSync, type Stats } from 'node:fs';
import type { ImportResult } from './import-file.ts';

export const SYNC_FILE_FORMAT_VERSION = 1;

export interface SyncFileStat {
  originalSize?: number;
  originalMtime?: number;
  originalCtime?: number;
}

export type SyncFileOptions = {
  noEmbed: boolean;
  forceRechunk?: boolean;
  sourceId?: string;
  includeOffice?: boolean;
  includeImages?: boolean;
  imageSourcePath?: string;
  refreshOcrReceipt?: boolean;
  documentOcr?: boolean;
  desktopDeepSync?: boolean;
  deferDocumentOcr?:boolean;
  ocrOriginalPath?:string|null;
  deferredOcrVectors?:boolean;
  deferredOcrMaintenanceOwnerId?:number;
  structured?: boolean;
  session?: boolean;
  activePack?: { page_types: ReadonlyArray<{ name: string; path_prefixes: ReadonlyArray<string> }> };
};

export interface SyncFileRuntime {
  signal: AbortSignal;
  workingTree?: boolean;
  isolateDocumentLimits?: boolean;
  deferWhenBusy?: boolean;
  collectOnly?: boolean;
  listFiles?(root: string, discover: () => string[]): Promise<string[]>;
  importFiles?(root: string): string[] | undefined;
  plannedFile?(path: string): Promise<{ hash: string; size: number } | null>;
  canReconcileMissing?(root: string, path: string): Promise<boolean>;
  importFile(path: string, relativePath: string, options: SyncFileOptions): Promise<ImportResult & { deferred?: boolean; nextRound?: boolean }>;
  finish(): Promise<void>;
}

export class SyncFilesDeferred extends Error {
  constructor() { super('sync_files_deferred'); this.name = 'SyncFilesDeferred'; }
}

export function isMissingSyncPath(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException)?.code ?? '');
}

export function isAfterSyncCutoff(info: Stats, cutoffAt: number): boolean {
  return Math.floor(Math.max(info.mtimeMs, info.ctimeMs, info.birthtimeMs)) > cutoffAt;
}

export function maintenanceFileVersion(path: string, cutoffAt: number): string | null {
  try {
    const info = lstatSync(path);
    return info.isFile() && !isAfterSyncCutoff(info, cutoffAt)
      ? JSON.stringify([info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs]) : null;
  } catch (error) {
    if (isMissingSyncPath(error)) return null;
    throw error;
  }
}

export function readMaintenanceFile(path: string, cutoffAt: number | undefined, read: () => string): string | null {
  if (cutoffAt === undefined) return read();
  const version = maintenanceFileVersion(path, cutoffAt);
  if (!version) return null;
  try {
    const content = read();
    return version === maintenanceFileVersion(path, cutoffAt) ? content : null;
  } catch (error) {
    if (isMissingSyncPath(error)) return null;
    throw error;
  }
}
