import type { BrainEngine } from '../../core/engine.ts';
import type { MinionQueue } from '../../core/minions/queue.ts';
import { rowToMinionJob, type MinionJob } from '../../core/minions/types.ts';
import { DOCUMENT_OCR_QUEUE, DOCUMENT_OCR_TASK } from '../../core/pmbrain-adapters/deferred-document-ocr';
import type { DocumentOcrOverview, SyncFileDetails } from '../../../shared/task-progress.ts';
import { SYNC_FILE_QUEUE } from './sync-file-queue.ts';
import { PRODUCT_TASK_QUEUE, PRODUCT_TASK_NAME as TASK_NAME } from './types.ts';

const FILE_DETAIL_FIELDS = `id, COALESCE(data->'task'->'input'->'options'->>'sourceId','default') AS "sourceId",
  data->'task'->'input'->>'relativePath' AS path,
  CASE WHEN result->>'status' IN ('failed','partial','error') OR status IN ('dead','failed') THEN 'failed'
    WHEN status='completed' THEN 'completed' WHEN status='active' THEN 'running' ELSE 'pending' END AS status,
  left(COALESCE(result->>'error',error_text),2048) AS error,
  CASE WHEN status='active' THEN progress->'product'->'activeFiles'->0 END AS activity`;

export class TaskRunStore {
  constructor(
    private readonly engine: Pick<BrainEngine, 'executeRaw'>,
    private readonly queue: Pick<MinionQueue, 'getJob' | 'getJobs'>,
  ) {}

  async job(id: number, includeOcrProgress = true): Promise<MinionJob | null> {
    const job = await this.queue.getJob(id);
    if (!job) return null;
    const ordinary = job.queue === PRODUCT_TASK_QUEUE && job.name === TASK_NAME;
    const ocr = job.queue === DOCUMENT_OCR_QUEUE && job.name === DOCUMENT_OCR_TASK;
    if (!ordinary && !ocr) return null;
    if (!includeOcrProgress) return job;
    const [resolved] = await this.refreshOcrProgress([job]);
    return resolved;
  }

  async files(id: number, after: number): Promise<SyncFileDetails | null> {
    const parent = await this.queue.getJob(id);
    if (parent?.queue !== PRODUCT_TASK_QUEUE || parent.name !== TASK_NAME) return null;
    const rows = await this.engine.executeRaw<SyncFileDetails['rows'][number]>(
      `SELECT * FROM (
         SELECT DISTINCT ON ("sourceId", path) ${FILE_DETAIL_FIELDS}
         FROM minion_jobs WHERE queue=$1 AND (parent_job_id=$2 OR (parent_job_id IS NULL AND data->>'sessionId'=$2::int::text))
           AND id>$3::bigint AND data->>'superseded' IS DISTINCT FROM 'true'
         ORDER BY "sourceId", path, id DESC
       ) AS files ORDER BY id LIMIT 51`, [SYNC_FILE_QUEUE, parent.id, after]);
    return { rows: rows.slice(0,50), next: rows.length > 50 ? rows[49].id : null, updatedAt: parent.updated_at.toISOString() };
  }

  fileBatch(id: number, after: number, selected: number[] | null) {
    return this.engine.executeRaw<SyncFileDetails['rows'][number]>(
      `SELECT ${FILE_DETAIL_FIELDS}
       FROM minion_jobs WHERE queue=$1 AND (parent_job_id=$2 OR (parent_job_id IS NULL AND data->>'sessionId'=$2::int::text)) AND id>$3
         AND data->>'superseded' IS DISTINCT FROM 'true' AND ($4::bigint[] IS NULL OR id=ANY($4::bigint[])) ORDER BY id LIMIT 200`,[SYNC_FILE_QUEUE,id,after,selected]);
  }

  async documentOcrOverview(): Promise<DocumentOcrOverview> {
    const [row]=await this.engine.executeRaw<{total:number;queued:number;running:number;completed:number;failed:number;cancelled:number;latest_at:Date|string|null;latest_completed_at:Date|string|null}>(`SELECT count(*)::int total,
      count(*) FILTER (WHERE status IN ('waiting','delayed'))::int queued,
      count(*) FILTER (WHERE status IN ('active','waiting-children'))::int running,
      count(*) FILTER (WHERE status='completed')::int completed,
      count(*) FILTER (WHERE status IN ('failed','dead','paused'))::int failed,
      count(*) FILTER (WHERE status='cancelled')::int cancelled,
      max(created_at) latest_at,max(finished_at) FILTER (WHERE status='completed') latest_completed_at FROM minion_jobs WHERE queue=$1 AND name=$2`,[DOCUMENT_OCR_QUEUE,DOCUMENT_OCR_TASK]);
    return {total:Number(row.total),queued:Number(row.queued),running:Number(row.running),completed:Number(row.completed),failed:Number(row.failed),cancelled:Number(row.cancelled),latestAt:row.latest_at?new Date(row.latest_at).toISOString():null,latestCompletedAt:row.latest_completed_at?new Date(row.latest_completed_at).toISOString():null};
  }

  async documentOcrJobs(options: { before?: number | null; limit?: number }) {
    const before = options.before ?? null;
    const limit = options.limit ?? 50;
    if ((before !== null && (!Number.isSafeInteger(before) || before <= 0))
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('无效的识图任务分页');
    const rows = await this.engine.executeRaw<Record<string, unknown>>(
      `SELECT * FROM minion_jobs WHERE queue=$1 AND name=$2 AND ($3::bigint IS NULL OR id<$3)
       ORDER BY id DESC LIMIT $4`, [DOCUMENT_OCR_QUEUE, DOCUMENT_OCR_TASK, before, limit + 1]);
    const jobs = rows.map(rowToMinionJob);
    const selected = jobs.slice(0, limit);
    return { jobs: selected, next: jobs.length > limit ? selected.at(-1)!.id : null };
  }

  async historyJobs() {
    const [ordinary, ocr] = await Promise.all([
      this.queue.getJobs({ queue: PRODUCT_TASK_QUEUE, name: TASK_NAME, limit: 100, taskSummary:true }),
      this.queue.getJobs({ queue: DOCUMENT_OCR_QUEUE, name: DOCUMENT_OCR_TASK, limit: 20 }),
    ]);
    return this.refreshOcrProgress([...ordinary, ...ocr].sort((a, b) => b.created_at.getTime() - a.created_at.getTime()));
  }

  private async refreshOcrProgress(jobs: MinionJob[]) {
    const ids=[...new Set(jobs.flatMap(job=>Array.isArray(job.result?.ocrTaskIds)?job.result.ocrTaskIds as number[]:[]))];
    if(!ids.length)return jobs;
    const rows=await this.engine.executeRaw<{id:number;status:string;pending:number}>(`SELECT j.id,j.status,CASE WHEN j.status='completed' THEN 0 ELSE GREATEST(COALESCE((p.frontmatter->>'document_ocr_failed')::int,0)+COALESCE((p.frontmatter->>'document_ocr_skipped')::int,0),1) END pending
      FROM minion_jobs j LEFT JOIN pages p ON p.slug=j.data->'task'->'input'->'ocrOnly'->>'slug' AND p.source_id=j.data->'task'->'input'->>'sourceId' AND p.frontmatter->>'raw_sha256'=j.data->'task'->'input'->'ocrOnly'->>'hash' AND p.deleted_at IS NULL WHERE j.id=ANY($1::int[])`,[ids]);
    const states=new Map(rows.map(row=>[row.id,row]));
    return jobs.map(job=>{
      if(!Array.isArray(job.result?.ocrTaskIds))return job;
      const selected=(job.result.ocrTaskIds as number[]).map(id=>states.get(id));
      return {...job,result:{...job.result,ocrPending:selected.reduce((sum,row)=>sum+(row?.pending??1),0),ocrFailed:selected.filter(row=>!row||['failed','dead','paused','cancelled'].includes(row.status)).length}};
    });
  }
}
