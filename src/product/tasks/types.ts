import type { CyclePhase } from '../../core/cycle.ts';
import type { PhaseResult } from '../../core/cycle.ts';
import type { SyncFileOptions, SyncFileStat } from '../../core/sync-file-runtime.ts';

export const PRODUCT_TASK_QUEUE = 'pmbrain-product';
export const PRODUCT_TASK_NAME = 'pmbrain-product-task';

export interface SyncFileInput extends SyncFileStat {
  path: string;
  relativePath: string;
  originalPath?: string;
  hash: string;
  fingerprint: string;
  compatibleFingerprints?: string[];
  modelFingerprint: string;
  modelMayRun?: boolean;
  quickMaintenance?: boolean;
  scanValidated?: boolean;
  sourceRoot: string;
  options: SyncFileOptions;
  timeoutMs?: number;
}

export interface MaintenanceCheckpoint {
  quickProgress?: import('../../../shared/maintenance-progress').MaintenanceRoundProgress;
  deepProgress?: import('../../../shared/deep-organize-progress').DeepRoundProgress;
  priorRelations?: import('../../../shared/deep-organize-progress').PriorRelationWork;
  deepVectorHandoff?: true;
  deepEntityPlans?: Record<string, string[]>;
  deepAtomPlans?: Record<string, string[]>;
  quickSync?: { sourceIds?: string[]; sources: Record<string, { root: string; paths: string[]; checked: number; checkedPaths: string[]; unchanged: number; entries: SyncFileInput[]; complete: boolean; nextRoundPaths?: string[] }> };
  retiredCapture?: Record<string, { phases: PhaseResult[]; report?: Record<string, unknown> }>;
  captureWindows?:Record<string,PhaseResult>;
  embeddingWindows?:Record<string,PhaseResult>;
  captureRequests?: Record<string, string[]>;
  phases: Record<string, PhaseResult[]>;
  reports: Record<string, Record<string, unknown>>;
}

export interface ImportTaskInput {
  ocrOnly?:import('../../core/pmbrain-adapters/deferred-document-ocr.ts').DeferredDocumentOcr;
  knowledgeCheckpoint?: MaintenanceCheckpoint;
  path: string;
  sourceId?: string;
  noEmbed?: boolean;
  includeOffice?: boolean;
  includeImages?: boolean;
  structuredDocuments?: boolean;
  documentOcr?: boolean;
  workers?: number;
  timeoutMs?: number;
  stagingDir?: string;
  resumeCheckpointId?: number;
  directory?: boolean;
}

export interface DreamTaskInput {
  syncCutoffAt?: number;
  incrementalIngest?: boolean;
  slugs?: string[];
  checkpoint?: MaintenanceCheckpoint;
  preset?: 'quick' | 'full' | 'meeting';
  phase?: CyclePhase | 'all' | string;
  sourceId?: string;
  allSources?: boolean;
  maxPages?: number;
  drainProposals?: boolean;
  windowSeconds?: number;
  dryRun?: boolean;
  input?: string;
  date?: string;
  from?: string;
  to?: string;
  timeoutMs?: number;
}

export type ProductTask =
  | { type: 'assistant'; input: import('../workbench/agent-tasks').WorkbenchAssistantTask }
  | { type: 'memory'; input: import('../workbench/memory').WorkbenchMemoryTask }
  | { type: 'sync-file'; input: SyncFileInput }
  | { type: 'sync'; input: { timeoutMs?: number; sourceId?: string } }
  | { type: 'import'; input: ImportTaskInput }
  | { type: 'dream'; input: DreamTaskInput }
  | { type: 'embed'; input: { catchUp?: boolean; forceReembed?: boolean; timeoutMs?: number; sourceId?: string; slugs?: string[]; searchOptimize?: boolean; quickVector?: boolean; quickOwnerId?: number; windowMs?: number } };

export type TaskWorkerMessage =
  | { type: 'deferred'; phase?: 'sync_lock' | 'sheet_window' | 'capture_entities' | 'search_optimize' | 'quick_vector' | 'maintenance_embed' | 'document_ocr' | 'maintenance_ocr'; error?: string }
  | { type: 'progress'; background?: import('../../../shared/task-progress.ts').TaskProductProgress['background']; largeDocument?: import('../../core/document/trusted-large-document.ts').LargeDocumentProgress; syncScan?: import('../../../shared/task-progress.ts').TaskProductProgress['syncScan']; page?: { slug: string; title: string; type: string }; event?: Parameters<import('./progress-adapter').TaskProgressAdapter['event']>[0]; phases?: string[]; scope?: { name: string; index: number; total: number } }
  | { type: 'rpc'; id: number; method: string; args: unknown[]; scope?: number }
  | { type: 'maintenance'; value: import('../../../shared/maintenance-progress').MaintenanceRoundProgress }
  | { type: 'deep'; value: import('../../../shared/deep-organize-progress').DeepRoundProgress }
  | { type: 'vector-totals'; value: NonNullable<import('../../../shared/task-progress').TaskProductProgress['vectorTotals']> }
  | { type: 'import-counts'; value: NonNullable<import('../../../shared/task-progress').TaskProductProgress['importCounts']> }
  | { type: 'log'; text: string }
  | { type: 'result'; result: Record<string, unknown> }
  | { type: 'error'; error: string; result?: Record<string, unknown> };

export type TaskWorkerReply = { id: number; error?: string; value?: unknown };

export type TaskWorkerCommand =
  | { type: 'start'; task: ProductTask; kind: import('../../core/engine.ts').BrainEngine['kind']; ownerJobId: number; ownerToken?: string | null; constrained: boolean; skipBudget: boolean }
  | { type: 'cancel'; reason: string }
  | { type: 'resource-pressure'; constrained: boolean }
  | ({ type: 'reply' } & TaskWorkerReply);
