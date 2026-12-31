import { createHash } from 'node:crypto';
import { mkdir, stat, unlink, rmdir, lstat, realpath, readdir } from 'node:fs/promises';
import { basename, join, dirname, resolve, sep } from 'node:path';
import {setTimeout as waitForCleanup} from 'node:timers/promises';
import type { BrainEngine } from '../../core/engine.ts';
import { MinionQueue } from '../../core/minions/queue.ts';
import { gbrainPath, loadConfig } from '../../core/config.ts';
import { PRODUCT_TASK_NAME, PRODUCT_TASK_QUEUE, type SyncFileInput } from './types.ts';
import type { ImportResult } from '../../core/import-file.ts';
import { rowToMinionJob, type MinionJob } from '../../core/minions/types.ts';
import { importFile, isImageFilePath } from '../../core/import-file.ts';
import { isCodeFilePath, isOfficeFilePath } from '../../core/sync.ts';
import { isSessionExportPath } from '../../core/conversation-parser/session-import.ts';
import { syncFileContentFingerprint } from './checkpoint.ts';
import { TaskResourceGuard, SYNC_QUEUE_CAPACITY, streamFileHash, copyFileSnapshot, assertImportFileSize, isSyncCapacityError, matchesSyncFileStat, readSyncPath, SyncSnapshotSourceChanged } from './resource-guard.ts';
import { readSyncPageManifest } from '../../core/document/chunk-manifest.ts';
import { syncFileManifestKey } from '../../core/sync-file-identity.ts';
import type { DeepRunTiming } from '../../../shared/deep-organize-progress.ts';
export { syncFileManifestKey } from '../../core/sync-file-identity.ts';

export const SYNC_FILE_QUEUE = 'pmbrain-sync-files';
export const SYNC_FILE_TASK = 'pmbrain-sync-file';

export class SyncFileQueue {
  private queue: MinionQueue;
  private enqueueTail:Promise<unknown>=Promise.resolve();
  constructor(private engine: BrainEngine, private observe?: (job:MinionJob)=>void, private allowed: (id:number)=>boolean = ()=>true, private resources=new TaskResourceGuard(),private capacity=SYNC_QUEUE_CAPACITY) { this.queue = new MinionQueue(engine); }

  async enqueue(sessionId: number, token: string, file: SyncFileInput): Promise<ImportResult & { deferred?: boolean; unchanged?: boolean; childId?:number; nextRound?:boolean }> {
    const operation=this.enqueueTail.then(()=>this.enqueueCore(sessionId,token,file));
    this.enqueueTail=operation.catch(()=>{});
    return operation;
  }

  async inspect(sessionId:number,token:string,file:SyncFileInput) {
    return this.enqueueCore(sessionId,token,file,true);
  }

  private async enqueueCore(sessionId:number,token:string,file:SyncFileInput,inspectOnly=false):Promise<ImportResult & {deferred?:boolean;unchanged?:boolean;childId?:number;preparedFile?:SyncFileInput;nextRound?:boolean}>{
    file={...file,options:{...file.options}};
    const fixedQuickFile=file.quickMaintenance===true&&file.scanValidated===true;
    const scannedSize=fixedQuickFile?file.originalSize??0:(await stat(file.path)).size;
    let sizeError:string|undefined;
    try{assertImportFileSize(file.relativePath,scannedSize);}catch(error){
      if(!(error instanceof Error)||!error.message.startsWith('资源保护：文件过大'))throw error;
      sizeError=error.message;
    }
    if (!this.allowed(sessionId)) throw new Error('同步任务已停止');
    const parent = await this.queue.getJob(sessionId);
    if (parent?.status !== 'active' || parent.lock_token !== token) throw new Error('同步任务已停止或租约失效');
    const key = createHash('sha256').update(JSON.stringify([sessionId, file.options.sourceId, file.sourceRoot, file.relativePath, file.hash, file.fingerprint])).digest('hex');
    const existing=await this.engine.executeRaw<Record<string,unknown>>('SELECT * FROM minion_jobs WHERE idempotency_key=$1',[`sync-file:${key}`]);
    let job=existing.length?rowToMinionJob(existing[0]):undefined;
    if(sizeError){
      if(fixedQuickFile&&!matchesSyncFileStat(file,await readSyncPath(file.path)))return this.leaveForNextRound(job);
      if(inspectOnly)return {slug:'',status:'error',chunks:0,error:sizeError};
      const result={slug:'',status:'failed',chunks:0,error:sizeError,file:file.relativePath};
      if(!job){
        if(file.quickMaintenance)await this.reserveQuickCapacity(sessionId,token);
        job=await this.queue.add(SYNC_FILE_TASK,{sessionId,kind:'sync_file',task:{type:'sync-file',input:file}},{queue:SYNC_FILE_QUEUE,delay:86400000,max_attempts:1,maxQueueSize:this.capacity,capacityName:SYNC_FILE_TASK,idempotency_key:`sync-file:${key}`,on_child_fail:'continue'});
      }
      await this.engine.executeRaw("UPDATE minion_jobs SET parent_job_id=$2,status='completed',result=$3::jsonb,finished_at=now(),updated_at=now() WHERE id=$1 AND status<>'active'",[job.id,sessionId,result]);
      this.observe?.({...job,parent_job_id:sessionId,status:'completed',result});
      return {slug:'',status:'error',chunks:0,error:sizeError};
    }
    if(!job&&!fixedQuickFile){
      const candidates=await this.engine.executeRaw<Record<string,unknown>>(`SELECT * FROM minion_jobs WHERE queue=$1 AND parent_job_id=$2
        AND data->'task'->'input'->>'relativePath'=$3 AND data->'task'->'input'->>'sourceRoot'=$4
        AND COALESCE(data->'task'->'input'->'options'->>'sourceId','default')=$5 AND data->'task'->'input'->>'hash'=$6
        AND data->>'superseded' IS DISTINCT FROM 'true' ORDER BY id DESC`,[SYNC_FILE_QUEUE,sessionId,file.relativePath,file.sourceRoot,file.options.sourceId??'default',file.hash]);
      for(const candidate of candidates){
        const current=rowToMinionJob(candidate);
        const input=(current.data.task as {input:SyncFileInput}).input;
        if(syncFileContentFingerprint(input.options)===file.fingerprint){job=current;break;}
      }
    }
    if(!inspectOnly&&!fixedQuickFile)await this.engine.executeRaw(`UPDATE minion_jobs SET data=jsonb_set(data,'{superseded}','true'::jsonb),
      status=CASE WHEN status IN ('paused','delayed','waiting') THEN 'cancelled' ELSE status END,updated_at=now()
      WHERE queue=$1 AND parent_job_id=$2 AND data->'task'->'input'->>'relativePath'=$3
      AND data->'task'->'input'->'options'->>'sourceId'=$4 AND data->'task'->'input'->>'hash' <> $5`,
      [SYNC_FILE_QUEUE,sessionId,file.relativePath,file.options.sourceId??'default',file.hash]);
    if (job) {
      if(!inspectOnly)this.observe?.(job);
      if (job?.result && (job.status === 'completed' || (job.result.pageHash && (['paused','delayed','waiting'].includes(job.status)||(job.status==='cancelled'&&job.data.capacityParked===true))))) {
        const receipt = job.result as unknown as Omit<ImportResult, 'status'> & {
          status: ImportResult['status'] | 'failed'; pageHash?: string; chunkHash?: string;
        };
        const status: ImportResult['status'] = receipt.status === 'failed' ? 'error' : receipt.status;
        const stored = { ...receipt, status };
        if (status === 'error' || status === 'partial' || (!stored.pageHash && !stored.slug)) return stored;
        const page = await this.completePage(stored.slug,file,stored.status==='skipped');
        if (page && page.content_hash === stored.pageHash
          && (stored.chunkHash===page.chunkHash || (!stored.chunkHash&&isOfficeFilePath(file.relativePath)))
          && (stored.chunks===page.chunks || (stored.status==='skipped'&&stored.chunks===0))) {
          if(!fixedQuickFile)await this.validate(file);
          if(inspectOnly)return stored;
          if (job.status !== 'completed') await this.engine.executeRaw(`UPDATE minion_jobs SET status = 'completed', data=data-'capacityParked', finished_at = now(), lock_token = NULL, lock_until = NULL WHERE id = $1 AND (status IN ('paused','delayed','waiting') OR (status='cancelled' AND data->>'capacityParked'='true'))`, [job.id]);
          if(stored.status==='skipped'){
            if(!fixedQuickFile)await this.validate(file);
            await this.remember(file,stored);
          }
          return stored;
        }
        if (inspectOnly) return { slug: '', status: 'skipped', chunks: 0, deferred: true, preparedFile: file };
        const error = '已保存的导入结果校验不一致，补跑一次后仍未通过。请检查资料后继续任务。';
        job = await this.settleReceiptMismatch(sessionId, token, job, error);
        this.observe?.(job);
        if (job.status === 'completed') return { slug: '', status: 'error', chunks: 0, error };
      } else {
        if (['dead', 'failed'].includes(job.status)) throw new Error(job.error_text ?? '文件任务执行失败');
        if(job.status==='active')return { slug: '', status: 'skipped', chunks: 0, deferred: true,childId:job.id };
      }
    }
    if(!file.scanValidated && job?.data.importReceiptRetried !== true){
    const rawManifest=await this.engine.getConfig(syncFileManifestKey(file));
    const manifest=rawManifest?JSON.parse(rawManifest) as SyncFileManifest:null;
    if(manifest?.hash===file.hash && (manifest.fingerprint===file.fingerprint || file.compatibleFingerprints?.includes(manifest.fingerprint)) && !file.options.forceRechunk && !file.options.refreshOcrReceipt){
      const page=await this.completePage(manifest.slug,file,manifest.contentMatched===true);
      if(page?.content_hash===manifest.pageHash && (manifest.chunks!==page.chunks || manifest.chunkHash!==page.chunkHash))file.options={...file.options,forceRechunk:true};
      if(page?.content_hash===manifest.pageHash && manifest.chunks===page.chunks && manifest.chunkHash===page.chunkHash){
        await this.validate(file);
        if(inspectOnly)return {slug:manifest.slug,status:'skipped',chunks:0,unchanged:true};
        if(manifest.size!==file.originalSize||manifest.mtime!==file.originalMtime||manifest.chunks===undefined)await this.remember({...file,fingerprint:manifest.fingerprint},{slug:manifest.slug,status:'skipped',chunks:page.chunks,pageHash:manifest.pageHash});
        await this.retireUnchanged(job);
        return {slug:manifest.slug,status:'skipped',chunks:0,unchanged:true};
      }
    }
    if(!manifest?.chunkHash&&!isOfficeFilePath(file.relativePath))file.options={...file.options,forceRechunk:true};
    if (!fixedQuickFile && file.options.noEmbed && !(file.options.session && isSessionExportPath(file.relativePath)) && !isCodeFilePath(file.relativePath)
      && !isImageFilePath(file.relativePath) && !(file.options.documentOcr && isOfficeFilePath(file.relativePath))) {
      const inspected = isOfficeFilePath(file.relativePath)
        ? file.options.forceRechunk || (await lstat(file.path)).isSymbolicLink()
          ? null
          : await (await import('../../core/office-import.ts')).readStoredOfficeImport(this.engine,file.relativePath,file.hash,file.options)
        : await importFile(this.engine, file.path, file.relativePath, { ...file.options, checkOnly: true });
      if (inspected?.error === '同步检查：需要重新切分') file.options = {...file.options,forceRechunk:true};
      if (inspected?.status === 'skipped' && !inspected.error) {
        await this.validate(file);
        if(inspectOnly)return { ...inspected, unchanged: true };
        const current = await this.queue.getJob(sessionId);
        if (current?.status !== 'active' || current.lock_token !== token) throw new Error('同步任务已停止或租约失效');
        const page=await this.completePage(inspected.slug,file);
        if(page)await this.remember(file,{...inspected,chunks:page.chunks,pageHash:page.content_hash});
        await this.retireUnchanged(job);
        return { ...inspected, unchanged: true };
      }
    }
    }
    if(inspectOnly)return {slug:'',status:'skipped',chunks:0,deferred:true,preparedFile:file};
    const reusable=Boolean(job&&(['paused','delayed','waiting'].includes(job.status)||(job.status==='cancelled'&&job.data.capacityParked===true)));
    if(job && reusable){
      await this.engine.executeRaw(`UPDATE minion_jobs SET data=jsonb_set(data,'{task,input}', $2::jsonb),updated_at=now()
        WHERE id=$1 AND (status IN ('paused','delayed','waiting') OR (status='cancelled' AND data->>'capacityParked'='true'))`,[job.id,{...file,path:((job.data.task as {input:SyncFileInput}).input).path}]);
      const snapshot=((job.data.task as {input:SyncFileInput}).input).path;
      if((!fixedQuickFile||resolve(snapshot)!==resolve(file.path))&&await stat(snapshot).catch(error=>{if(error.code==='ENOENT')return null;throw error;}))return { slug: '', status: 'skipped', chunks: 0, deferred: true,childId:job.id };
    }
    const original=fixedQuickFile?await readSyncPath(file.path):await stat(file.path);
    if(fixedQuickFile&&!matchesSyncFileStat(file,original))return this.leaveForNextRound(job);
    const size=original!.size;
    await this.resources.assertImportDisk(size*2);
    const config = loadConfig();
    const brain = createHash('sha256').update(JSON.stringify([config?.engine, config?.database_path, config?.database_url])).digest('hex').slice(0, 24);
    const dir = join(gbrainPath('task-artifacts'), 'sync-files', brain, String(sessionId));
    await mkdir(dir, { recursive: true });
    const path = this.snapshotPath(sessionId,job && reusable
      ? ((job.data.task as {input:SyncFileInput}).input).path : join(dir, `${key}-${basename(file.path)}`));
    const releaseReservation=await this.resources.reserveSnapshot(size).catch(async error=>{
      if(!isSyncCapacityError(error))throw error;
      await this.cleanupCompletedSnapshots();
      await this.cleanupStoppedSnapshots();
      await this.cleanupFinishedSessionSnapshots();
      this.resources.forgetSnapshotMeasurement();
      return this.resources.reserveSnapshot(size);
    });
    let queued=false;
    try {
    await copyFileSnapshot(file.path,path,file.hash,async()=>{
      if(!this.allowed(sessionId))throw new Error('同步任务已停止');
      await this.resources.assertDisk(dir,Math.min(size,64*1024));
    },fixedQuickFile?size:undefined);
    const after = await this.queue.getJob(sessionId);
    if (!this.allowed(sessionId)) throw new Error('同步任务已停止');
    if (after?.status !== 'active' || after.lock_token !== token) throw new Error('同步任务已停止或租约失效');
    const parentUnbounded = parent?.data.unboundedRuntime === true;
    const addChild=()=>this.queue.add(SYNC_FILE_TASK, { sessionId, kind: 'sync_file', task: { type: 'sync-file', input: { ...file, path } }, ...(parentUnbounded ? { unboundedRuntime: true } : {}) }, {
      queue: SYNC_FILE_QUEUE, delay: 24 * 60 * 60 * 1000, max_attempts: 1, maxQueueSize: this.capacity, capacityName: SYNC_FILE_TASK,
      ...(parentUnbounded ? {} : { timeout_ms: 6 * 60 * 60 * 1000 }), idempotency_key: `sync-file:${key}`, on_child_fail: 'continue',
    });
    let added:MinionJob;
    if(job&&reusable)added=job;
    else try{added=await addChild();}catch(error){
      if(!file.quickMaintenance||!isSyncCapacityError(error))throw error;
      await this.reserveQuickCapacity(sessionId,token);
      added=await addChild();
    }
    if(added===job)await this.engine.executeRaw(`UPDATE minion_jobs SET data=jsonb_set(data,'{task,input}',$2::jsonb),updated_at=now()
      WHERE id=$1 AND (status IN ('paused','delayed','waiting') OR (status='cancelled' AND data->>'capacityParked'='true'))`,[added.id,{...file,path}]);
    queued=true;
    if(!fixedQuickFile)await this.engine.executeRaw('UPDATE minion_jobs SET parent_job_id=$1 WHERE id=$2',[sessionId,added.id]);
    added.parent_job_id=sessionId;
    this.observe?.(added);
    return { slug: '', status: 'skipped', chunks: 0, deferred: true,childId:added.id };
    } catch(error){
      if(!queued){releaseReservation();await unlink(path).catch(failure=>{if(failure.code!=='ENOENT')throw failure;});}
      if(fixedQuickFile&&error instanceof SyncSnapshotSourceChanged)return this.leaveForNextRound(job);
      throw error;
    }
  }

  private async settleReceiptMismatch(sessionId: number, token: string, job: MinionJob, error: string): Promise<MinionJob> {
    const alreadyRetried = job.data.importReceiptRetried === true;
    return this.engine.transaction(async tx => {
      if (!alreadyRetried && ['completed', 'cancelled'].includes(job.status)) {
        await this.ensureQuickCapacity(tx);
      }
      const parent = await tx.executeRaw("SELECT id FROM minion_jobs WHERE id=$1 AND status='active' AND lock_token=$2 FOR UPDATE", [sessionId, token]);
      if (!parent.length || !this.allowed(sessionId)) throw new Error('同步任务已停止或租约失效');
      const result = alreadyRetried ? { ...job.result, status: 'failed', error } : null;
      const [updated] = await tx.executeRaw<Record<string, unknown>>(`UPDATE minion_jobs
        SET status=$4, result=$5::jsonb, error_text=$6, finished_at=CASE WHEN $4='completed' THEN now() END,
            data=jsonb_set(data-'capacityParked','{importReceiptRetried}','true'::jsonb), updated_at=now()
        WHERE id=$1 AND status=$2 AND result=$3::jsonb AND parent_job_id=$7 RETURNING *`,
      [job.id, job.status, job.result, alreadyRetried ? 'completed' : 'paused', result, alreadyRetried ? error : null, sessionId]);
      if (!updated) throw new Error('同步文件任务已改变，请继续同步');
      return rowToMinionJob(updated);
    });
  }

  private async parkInactiveQuickChild(tx:BrainEngine) {
    const rows=await tx.executeRaw<{id:number}>(`SELECT child.id FROM minion_jobs child JOIN minion_jobs parent ON parent.id=child.parent_job_id
      WHERE child.queue=$1 AND child.status='paused' AND child.data->>'superseded' IS DISTINCT FROM 'true'
      AND parent.queue='pmbrain-product' AND (parent.data->'task'->'input'->>'preset'='quick' OR parent.data->>'kind'='dream_quick')
      AND parent.status IN ('cancelled','paused','dead','failed','completed') ORDER BY child.id LIMIT 1 FOR UPDATE OF child,parent`,[SYNC_FILE_QUEUE]);
    if(!rows.length)return false;
    await tx.executeRaw("UPDATE minion_jobs SET status='cancelled',data=jsonb_set(data,'{capacityParked}','true'::jsonb),updated_at=now() WHERE id=$1",[rows[0].id]);
    return true;
  }

  private async ensureQuickCapacity(tx:BrainEngine) {
    await tx.executeRaw("SELECT pg_advisory_xact_lock(hashtext('minion_capacity:' || $1))",[SYNC_FILE_QUEUE]);
    const [pending]=await tx.executeRaw<{count:string}>("SELECT count(*)::text AS count FROM minion_jobs WHERE queue=$1 AND name=$2 AND status NOT IN ('completed','failed','dead','cancelled')",[SYNC_FILE_QUEUE,SYNC_FILE_TASK]);
    if(Number(pending.count)>=this.capacity && !await this.parkInactiveQuickChild(tx))throw new Error(`资源保护：队列容量已达到 ${this.capacity}，已拒绝新文件。请先完成或停止已有任务。`);
  }

  private async reserveQuickCapacity(sessionId:number,token:string) {
    await this.engine.transaction(async tx=>{
      await this.ensureQuickCapacity(tx);
      const parent=await tx.executeRaw("SELECT id FROM minion_jobs WHERE id=$1 AND status='active' AND lock_token=$2 FOR UPDATE",[sessionId,token]);
      if(!parent.length)throw new Error('同步任务已停止或租约失效');
    });
  }

  async activateDuringQuickScan(sessionId:number,token:string,childId:number) {
    await this.engine.transaction(async tx=>{
      await tx.executeRaw("SELECT pg_advisory_xact_lock(hashtext('minion_capacity:' || $1))",[SYNC_FILE_QUEUE]);
      const parent=await tx.executeRaw('SELECT id FROM minion_jobs WHERE id=$1 AND status=\'active\' AND lock_token=$2 FOR UPDATE',[sessionId,token]);
      if(!parent.length)throw new Error('同步任务已停止或租约失效');
      const [existing]=await tx.executeRaw<{status:string;parked:boolean}>("SELECT status,data->>'capacityParked'='true' AS parked FROM minion_jobs WHERE id=$1 AND parent_job_id=$2 AND queue=$3 FOR UPDATE",[childId,sessionId,SYNC_FILE_QUEUE]);
      if(!existing)throw new Error('同步文件任务不存在或已停止');
      if(['waiting','active','completed','dead','failed'].includes(existing.status))return;
      if(existing?.status==='cancelled'&&existing.parked)await this.ensureQuickCapacity(tx);
      const child=await tx.executeRaw(`UPDATE minion_jobs SET status=CASE WHEN status IN ('delayed','paused','cancelled') THEN 'waiting' ELSE status END,
        data=data-'capacityParked',
        delay_until=NULL,updated_at=now() WHERE id=$1 AND parent_job_id=$2 AND queue=$3
        AND (status IN ('delayed','paused','waiting','active','completed','dead','failed') OR (status='cancelled' AND data->>'capacityParked'='true')) RETURNING id`,[childId,sessionId,SYNC_FILE_QUEUE]);
      if(!child.length)throw new Error('同步文件任务不存在或已停止');
    });
  }

  async activateDuringQuickScanBatch(sessionId:number,token:string,childIds:number[]) {
    const ids=[...new Set(childIds)];
    if(!ids.length)return;
    await this.engine.transaction(async tx=>{
      await tx.executeRaw("SELECT pg_advisory_xact_lock(hashtext('minion_capacity:' || $1))",[SYNC_FILE_QUEUE]);
      const parent=await tx.executeRaw("SELECT id FROM minion_jobs WHERE id=$1 AND status='active' AND lock_token=$2 FOR UPDATE",[sessionId,token]);
      if(!parent.length)throw new Error('同步任务已停止或租约失效');
      const children=await tx.executeRaw<{id:number;status:string;parked:boolean}>("SELECT id,status,data->>'capacityParked'='true' AS parked FROM minion_jobs WHERE id=ANY($1::bigint[]) AND queue=$2 AND data->>'sessionId'=$4 AND (parent_job_id IS NULL OR parent_job_id=$3) FOR UPDATE",[ids,SYNC_FILE_QUEUE,sessionId,String(sessionId)]);
      if(children.length!==ids.length)throw new Error('同步文件任务不存在或已停止');
      for(const child of children){
        if(['waiting','active','completed','dead','failed'].includes(child.status))continue;
        if(child.status==='cancelled'&&child.parked)continue;
        if(!['delayed','paused'].includes(child.status))throw new Error('同步文件任务不存在或已停止');
      }
      if(children.some(child=>child.status==='cancelled'&&child.parked))await this.ensureQuickCapacity(tx);
      const updated=await tx.executeRaw(`UPDATE minion_jobs SET parent_job_id=$2,
        status=CASE WHEN status IN ('delayed','paused','cancelled') THEN 'waiting' ELSE status END,
        data=data-'capacityParked',delay_until=NULL,updated_at=now()
        WHERE id=ANY($1::bigint[]) AND queue=$3 AND data->>'sessionId'=$4
          AND (parent_job_id IS NULL OR parent_job_id=$2)
          AND (status IN ('delayed','paused','waiting','active','completed','dead','failed') OR (status='cancelled' AND data->>'capacityParked'='true'))
        RETURNING id`,[ids,sessionId,SYNC_FILE_QUEUE,String(sessionId)]);
      if(updated.length!==ids.length)throw new Error('同步文件任务不存在或已停止');
    });
  }

  async deferUntilParent(sessionId: number, childId: number, token: string): Promise<'changed' | 'held' | 'stale'> {
    return this.engine.transaction(async tx => {
      const parents = await tx.executeRaw(`SELECT id FROM minion_jobs
        WHERE id=$1 AND queue=$2 AND name=$3 AND status IN ('waiting','delayed')
          AND data->'task'->>'type'='dream' FOR UPDATE`, [sessionId, PRODUCT_TASK_QUEUE, PRODUCT_TASK_NAME]);
      if (!parents.length) return 'changed';
      const held = await tx.executeRaw(`UPDATE minion_jobs SET status='delayed', delay_until=now()+interval '1 day',
        lock_token=NULL, lock_until=NULL, timeout_at=NULL, attempts_started=GREATEST(attempts_started-1,0), updated_at=now()
        WHERE id=$1 AND queue=$2 AND name=$3 AND status='active' AND lock_token=$4 AND lock_until>now()
          AND data->>'sessionId'=$5 AND (parent_job_id IS NULL OR parent_job_id=$6) RETURNING id`,
      [childId, SYNC_FILE_QUEUE, SYNC_FILE_TASK, token, String(sessionId), sessionId]);
      return held.length ? 'held' : 'stale';
    });
  }

  async release(sessionId: number, token: string) {
    await this.engine.transaction(async tx => {
      const rows = await tx.executeRaw<{ id: number }>(`SELECT id FROM minion_jobs WHERE id = $1 AND status = 'active' AND lock_token = $2 FOR UPDATE`, [sessionId, token]);
      if (!rows.length) throw new Error('同步任务已停止或租约失效');
      await tx.executeRaw(`UPDATE minion_jobs SET parent_job_id = $1, status = CASE WHEN status IN ('delayed','paused') THEN 'waiting' ELSE status END,
        delay_until = NULL, updated_at = now() WHERE queue = $2 AND (data->>'sessionId')::bigint = $1 AND data->>'superseded' IS DISTINCT FROM 'true'
          AND (parent_job_id IS DISTINCT FROM $1 OR status IN ('delayed','paused') OR delay_until IS NOT NULL)`, [sessionId, SYNC_FILE_QUEUE]);
      await tx.executeRaw(`UPDATE minion_jobs SET status = CASE WHEN EXISTS (
        SELECT 1 FROM minion_jobs WHERE parent_job_id = $1 AND data->>'superseded' IS DISTINCT FROM 'true' AND status NOT IN ('completed','dead','failed','cancelled')
        ) THEN 'waiting-children' ELSE 'waiting' END, lock_token = NULL, lock_until = NULL, updated_at = now() WHERE id = $1`, [sessionId]);
    });
  }

  async pause(sessionId: number) {
    await this.engine.executeRaw(`UPDATE minion_jobs SET status = 'paused', lock_token = NULL, lock_until = NULL, finished_at = NULL, updated_at = now()
      WHERE queue = $1 AND (data->>'sessionId')::bigint = $2 AND status IN ('waiting','delayed','active','cancelled')
      AND (status<>'cancelled' OR data->>'capacityParked' IS DISTINCT FROM 'true')`, [SYNC_FILE_QUEUE, sessionId]);
  }

  async resume(sessionId: number, timing?: { value: DeepRunTiming; status: MinionJob['status'] }, resumeFiles = true) {
    await this.engine.transaction(async tx => {
      if (resumeFiles) await tx.executeRaw(`UPDATE minion_jobs SET status = 'delayed', parent_job_id = $2, lock_token = NULL, lock_until = NULL,
        delay_until = now() + interval '1 day', error_text = NULL, updated_at = now()
        WHERE queue = $1 AND (data->>'sessionId')::bigint = $2 AND status IN ('paused','dead','failed') AND data->>'superseded' IS DISTINCT FROM 'true'`, [SYNC_FILE_QUEUE, sessionId]);
      await tx.executeRaw(`UPDATE minion_jobs SET status = 'waiting', lock_token = NULL, lock_until = NULL, timeout_at = NULL,
        data = jsonb_set(data, '{resumeOnRestart}', 'false'::jsonb) || $2::jsonb,
        error_text = NULL, finished_at = NULL, result = NULL, updated_at = now()
        WHERE id = $1 AND ($3::text IS NULL OR status = $3)`,
      [sessionId, timing ? { deepTiming: timing.value } : {}, timing?.status ?? null]);
    });
  }

  async counts(sessionId: number) {
    const rows = await this.engine.executeRaw<{ total: string; completed: string; failed: string; added: string; modified: string; skipped: string }>(
      `SELECT count(*)::text AS total,
       count(*) FILTER (WHERE status = 'completed' AND result->>'status' IN ('imported','skipped'))::text AS completed,
       count(*) FILTER (WHERE status='completed' AND result->>'status'='imported' AND result->>'writeKind'='added')::text AS added,
       count(*) FILTER (WHERE status='completed' AND result->>'status'='imported' AND result->>'writeKind'='modified')::text AS modified,
       count(*) FILTER (WHERE status='completed' AND result->>'status'='skipped')::text AS skipped,
       count(*) FILTER (WHERE status IN ('dead','failed') OR result->>'status' IN ('failed','partial','error'))::text AS failed
       FROM minion_jobs WHERE queue = $1 AND parent_job_id = $2 AND data->>'superseded' IS DISTINCT FROM 'true'`, [SYNC_FILE_QUEUE, sessionId]);
    const { total, completed, failed, added, modified, skipped } = rows[0];
    return { added:Number(added),modified:Number(modified),skipped:Number(skipped),total: Number(total), completed: Number(completed), failed: Number(failed), remaining: Number(total) - Number(completed) - Number(failed) };
  }

  private async retireUnchanged(job:MinionJob|undefined){
    if(!job)return;
    const [retired]=await this.engine.executeRaw<Record<string,unknown>>(`UPDATE minion_jobs SET status='cancelled',data=jsonb_set(data-'capacityParked','{superseded}','true'::jsonb),updated_at=now()
      WHERE id=$1 AND (status IN ('paused','delayed','waiting') OR (status='cancelled' AND data->>'capacityParked'='true')) RETURNING *`,[job.id]);
    if(retired)this.observe?.(rowToMinionJob(retired));
  }

  private async leaveForNextRound(job: MinionJob | undefined) {
    await this.retireUnchanged(job);
    return { slug: '', status: 'skipped' as const, chunks: 0, nextRound: true };
  }

  private async completePage(slug:string,file:SyncFileInput,contentMatched=false){
    const row = await readSyncPageManifest(this.engine, slug, file.options.sourceId ?? 'default');
    if(!row || row.chunker_version<0 || !(contentMatched || row.source_path?.replace(/\\/g,'/')===file.relativePath.replace(/\\/g,'/')))return null;
    if(row.hasBody&&!row.chunks)return null;
    if(isOfficeFilePath(file.relativePath)){
      if(!file.scanValidated&&(await lstat(file.path)).isSymbolicLink())return null;
      const checked=await (await import('../../core/office-import.ts')).readStoredOfficeImport(this.engine,file.relativePath,file.hash,file.options,slug);
      if(!checked)return null;
    }
    return {...row,chunkHash:row.chunk_hash};
  }

  async remember(file:SyncFileInput,result:ImportResult & {pageHash?:string}){
    if(!result.pageHash)return;
    const page=await this.completePage(result.slug,file,result.status==='skipped');
    if(!page || page.content_hash!==result.pageHash)return;
    await this.engine.setConfig(syncFileManifestKey(file),JSON.stringify(syncFileManifest(file,result.slug,result.pageHash,page.chunks,result.status==='skipped',page.chunkHash)));
  }

  async validate(file: SyncFileInput) {
    await validateSyncFileSnapshot(file);
  }

  async cleanup(sessionId: number) {
    let after = 0;
    while (true) {
      const rows = await this.engine.executeRaw<{ id: number; path: string }>(`SELECT id, data->'task'->'input'->>'path' AS path
        FROM minion_jobs WHERE queue = $1 AND (data->>'sessionId')::bigint = $2 AND id > $3 AND status = 'completed'
        AND result->>'status' IN ('imported','skipped') ORDER BY id LIMIT 200`, [SYNC_FILE_QUEUE, sessionId, after]);
      for (const row of rows) {
        await this.removeSnapshot(sessionId,row.path);
      }
      if (rows.length < 200) return;
      after = rows.at(-1)!.id;
    }
  }

  async cleanupCompleted(job:MinionJob){
    if(job.status==='completed' && ['imported','skipped'].includes(String(job.result?.status))){
      const input=(job.data.task as {input:SyncFileInput}).input;
      await this.removeSnapshot(Number(job.data.sessionId),input.path);
    }
  }

  async cleanupFinishedSessionSnapshots() {
    const snapshots = await this.existingSnapshots();
    if (!snapshots.size) return;
    let after = 0;
    while (true) {
      const rows = await this.engine.executeRaw<{ id: number; session_id: string; path: string }>(`SELECT child.id, child.data->>'sessionId' AS session_id, child.data->'task'->'input'->>'path' AS path
        FROM minion_jobs child JOIN minion_jobs parent ON parent.id=child.parent_job_id
        WHERE child.queue=$1 AND child.id>$2 AND parent.queue='pmbrain-product' AND parent.data->'task'->>'type'='dream'
          AND parent.status IN ('completed','failed','dead','cancelled')
          AND child.status IN ('completed','failed','dead','cancelled','paused','delayed','waiting')
          AND child.data->>'sessionId'=ANY($3::text[]) AND child.data->'task'->'input'->>'path' IS NOT NULL
        ORDER BY child.id LIMIT 200`, [SYNC_FILE_QUEUE, after, [...snapshots.keys()]]);
      for (const row of rows) {
        if (snapshots.get(row.session_id)?.has(resolve(row.path))) await this.removeSnapshot(Number(row.session_id), row.path);
      }
      if (rows.length < 200) return;
      after = rows.at(-1)!.id;
    }
  }

  async cleanupCompletedSnapshots() {
    const snapshots = await this.existingSnapshots();
    if (!snapshots.size) return;
    let after = 0;
    while (true) {
      const rows = await this.engine.executeRaw<{id:number;session_id:string;path:string}>(`SELECT id,data->>'sessionId' AS session_id,data->'task'->'input'->>'path' AS path
        FROM minion_jobs WHERE queue=$1 AND id>$2 AND status='completed' AND result->>'status' IN ('imported','skipped')
        AND data->>'sessionId'=ANY($3::text[]) AND data->'task'->'input'->>'path' IS NOT NULL ORDER BY id LIMIT 200`, [SYNC_FILE_QUEUE,after,[...snapshots.keys()]]);
      for (const row of rows) {
        if (snapshots.get(row.session_id)?.has(resolve(row.path))) await this.removeSnapshot(Number(row.session_id),row.path);
      }
      if (rows.length < 200) return;
      after = rows.at(-1)!.id;
    }
  }

  async cleanupStoppedSnapshots(sessionId?:number) {
    const snapshots = await this.existingSnapshots(sessionId);
    if (!snapshots.size) return;
    let after=0;
    while(true){
      const rows=await this.engine.executeRaw<{id:number;session_id:string;input:SyncFileInput}>(`SELECT child.id,child.data->>'sessionId' AS session_id,child.data->'task'->'input' AS input
        FROM minion_jobs child JOIN minion_jobs parent ON parent.id=child.parent_job_id
        WHERE child.queue=$1 AND child.id>$2 AND parent.id=ANY($3::int[])
        AND parent.queue='pmbrain-product' AND parent.data->'task'->>'type'='dream' AND (parent.data->'task'->'input'->>'preset'='quick' OR parent.data->>'fileSession'='true')
        AND child.status IN ('paused','cancelled','dead','failed') AND parent.status IN ('cancelled','paused','dead','failed','completed')
        AND (child.data->'task'->'input'->>'originalPath' IS NOT NULL OR child.data->'task'->'input'->>'sourceRoot' IS NOT NULL)
        ORDER BY child.id LIMIT 200`,[SYNC_FILE_QUEUE,after,[...snapshots.keys()].map(Number)]);
      for(const row of rows){
        const input=row.input;
        if (!input.path || !snapshots.get(row.session_id)?.has(resolve(input.path))) continue;
        const snapshot=await stat(input.path).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
        if(!snapshot)continue;
        let originalPath=input.originalPath;
        if(!originalPath){
          if(!input.sourceRoot || !input.relativePath)continue;
          const root=resolve(input.sourceRoot);const candidate=resolve(root,input.relativePath);
          if(!candidate.startsWith(root+sep) || !(await lstat(candidate).catch(()=>null))?.isFile())continue;
          const resolvedRoot=await realpath(root).catch(()=>null);const resolvedFile=await realpath(candidate).catch(()=>null);
          if(!resolvedRoot || !resolvedFile?.startsWith(resolvedRoot+sep))continue;
          const source=await this.engine.executeRaw('SELECT id FROM sources WHERE id=$1 AND local_path=$2 AND NOT archived',[input.options?.sourceId??'default',input.sourceRoot]);
          if(!source.length)continue;
          originalPath=candidate;
        }
        const original=await stat(originalPath).catch(()=>null);
        if(!original?.isFile() || original.size!==input.originalSize || (input.originalPath && original.mtimeMs!==input.originalMtime))continue;
        if(await streamFileHash(originalPath).catch(()=>null)!==input.hash)continue;
        await this.engine.transaction(async tx=>{
          const owned=await tx.executeRaw(`SELECT child.id FROM minion_jobs child JOIN minion_jobs parent ON parent.id=child.parent_job_id
            WHERE child.id=$1 AND child.status IN ('paused','cancelled','dead','failed')
            AND parent.queue='pmbrain-product' AND parent.data->'task'->>'type'='dream' AND (parent.data->'task'->'input'->>'preset'='quick' OR parent.data->>'fileSession'='true')
            AND parent.status IN ('cancelled','paused','dead','failed','completed') FOR UPDATE OF child,parent`,[row.id]);
          if(!owned.length)return;
          if(!input.originalPath){
            const source=await tx.executeRaw('SELECT id FROM sources WHERE id=$1 AND local_path=$2 AND NOT archived FOR SHARE',[input.options?.sourceId??'default',input.sourceRoot]);
            if(!source.length)return;
          }
          const current=await stat(originalPath!).catch(()=>null);
          if(current?.size!==original.size || current.mtimeMs!==original.mtimeMs || current.ctimeMs!==original.ctimeMs)return;
          await this.removeSnapshot(Number(row.session_id),input.path);
        });
      }
      if(rows.length<200)return;
      after=rows.at(-1)!.id;
    }
  }

  private async existingSnapshots(sessionId?: number): Promise<Map<string, Set<string>>> {
    const root = resolve(gbrainPath('task-artifacts'), 'sync-files');
    const snapshots = new Map<string, Set<string>>();
    const entries = (dir: string) => readdir(dir, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const validId = (name: string) => /^[1-9]\d*$/.test(name) && Number(name) <= 2147483647;
    const collect = async (dir: string, id: string) => {
      if (sessionId !== undefined && id !== String(sessionId)) return;
      for (const file of await entries(dir)) {
        if (!file.isFile() || !/^[a-f0-9]{64}-/.test(file.name)) continue;
        const paths = snapshots.get(id) ?? new Set<string>();
        paths.add(join(dir, file.name));
        snapshots.set(id, paths);
      }
    };
    for (const entry of await entries(root)) {
      if (!entry.isDirectory()) continue;
      const dir = join(root, entry.name);
      if (validId(entry.name)) await collect(dir, entry.name);
      else for (const session of await entries(dir)) {
        if (session.isDirectory() && validId(session.name)) await collect(join(dir, session.name), session.name);
      }
    }
    return snapshots;
  }

  private snapshotPath(sessionId:number,value:string){
    const root=resolve(gbrainPath('task-artifacts'),'sync-files');const path=resolve(value);
    if(!path.startsWith(root+sep)||basename(dirname(path))!==String(sessionId)||!/^[a-f0-9]{64}-/.test(basename(path)))throw new Error('文件任务快照清理路径无效');
    return path;
  }

  private async removeSnapshot(sessionId:number,value:string){
    const path=this.snapshotPath(sessionId,value);
    await retrySnapshotCleanup(async () => {
      const info=await stat(path).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
      if(info){
        const removed=await unlink(path).then(()=>true,error=>{if(error.code==='ENOENT')return false;throw error;});
        if(removed)this.resources.snapshotRemoved(info.size);
      }
      await rmdir(dirname(path)).catch(error=>{if(!['ENOENT','ENOTEMPTY'].includes(error.code))throw error;});
    });
  }
}

export async function retrySnapshotCleanup(cleanup: () => Promise<void>) {
  for (let attempt=0; attempt<4; attempt++) {
    try {
      await cleanup();
      return;
    } catch (error) {
      if (!['EPERM','EACCES','EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '') || attempt===3) throw error;
      await waitForCleanup(25*(attempt+1));
    }
  }
}

export async function validateSyncFileSnapshot(file: SyncFileInput,hashFile:(path:string)=>Promise<string>=streamFileHash) {
  if(file.quickMaintenance&&file.originalPath&&resolve(file.path)===resolve(file.originalPath)){
    if(file.scanValidated)throw new Error('文件任务缺少独立快照');
    const current=await stat(file.originalPath);
    if(current.size!==file.originalSize||current.mtimeMs!==file.originalMtime||(file.originalCtime!==undefined&&current.ctimeMs!==file.originalCtime)||await hashFile(file.originalPath)!==file.hash)throw new Error('原始文件在处理期间已改变，请继续同步');
    return;
  }
  if (await hashFile(file.path) !== file.hash) throw new Error('文件任务快照已改变');
  if (file.originalPath && !file.scanValidated) {
    const current = await stat(file.originalPath);
    if (current.size !== file.originalSize || current.mtimeMs !== file.originalMtime || (file.originalCtime !== undefined && current.ctimeMs !== file.originalCtime)
      || await hashFile(file.originalPath) !== file.hash) throw new Error('原始文件在处理期间已改变，请继续同步');
  }
}

export interface SyncFileManifest {hash:string;fingerprint:string;slug:string;pageHash:string;size?:number;mtime?:number;ctime?:number;chunks?:number;chunkHash?:string;contentMatched?:boolean;repairRequired?:boolean;refreshOcrReceipt?:boolean;}
export function syncFileManifest(file:SyncFileInput,slug:string,pageHash:string,chunks?:number,contentMatched=false,chunkHash?:string):SyncFileManifest {
  return {hash:file.hash,fingerprint:file.fingerprint,slug,pageHash,size:file.originalSize,mtime:file.originalMtime,ctime:file.originalCtime,chunks,...(chunkHash?{chunkHash}:{}),...(contentMatched?{contentMatched:true}:{})};
}
