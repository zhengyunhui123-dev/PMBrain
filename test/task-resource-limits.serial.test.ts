import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, unlinkSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { WorkerPgliteEngine } from '../src/product/database/worker-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { ProductTaskRuntime } from '../src/product/tasks/runtime.ts';
import { TaskEngineHost } from '../src/product/tasks/engine-host.ts';
import { TaskResourceGuard, streamFileHash, copyFileSnapshot, assertImportFileSize } from '../src/product/tasks/resource-guard.ts';
import { runStructuredImport } from '../src/commands/import.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { FileProjection } from '../src/product/tasks/file-projection.ts';
import { taskArtifactPath } from '../src/product/tasks/checkpoint.ts';
import { SyncFileQueue, SYNC_FILE_QUEUE, SYNC_FILE_TASK, validateSyncFileSnapshot } from '../src/product/tasks/sync-file-queue.ts';
import { gbrainPath } from '../src/core/config.ts';
import { syncFileContentFingerprint, taskModelFingerprint } from '../src/product/tasks/checkpoint.ts';
import { TaskProgressAdapter } from '../src/product/tasks/progress-adapter.ts';

const database=process.env.PMBRAIN_TASK_TEST_DATABASE_URL;
const keys=['PMBRAIN_HOME','GBRAIN_HOME','DATABASE_URL','PMBRAIN_DATABASE_URL','GBRAIN_DATABASE_URL'];
const saved=keys.map(key=>process.env[key]);
let home:string;
let engine:BrainEngine;
beforeAll(async()=>{
  home=mkdtempSync(join(tmpdir(),'pmbrain-resources-'));
  keys.forEach(key=>delete process.env[key]);
  process.env.PMBRAIN_HOME=home;process.env.GBRAIN_HOME=home;
  mkdirSync(join(home,'.pmbrain'));
  writeFileSync(join(home,'.pmbrain','config.json'),JSON.stringify({engine:database?'postgres':'pglite',model_usage:{embedding_enabled:false,generative_enabled:false}}));
  if(database)assertSafeE2eDatabaseUrl(database);
  engine=database?new PostgresEngine():new WorkerPgliteEngine() as unknown as BrainEngine;
  await engine.connect(database?{database_url:database}:{});await engine.initSchema();
},60000);
afterAll(async()=>{
  await engine?.disconnect();keys.forEach((key,i)=>{if(saved[i]===undefined)delete process.env[key];else process.env[key]=saved[i];});
  if(home)rmSync(home,{recursive:true,force:true});
},60000);

test('队列硬上限原子拒绝并发新任务，延迟与暂停任务占用容量，幂等重试与终态不额外占位',async()=>{
  const queue=new MinionQueue(engine);
  const opts={queue:'resource-cap',maxQueueSize:2};
  const first=await queue.add('first',{}, {...opts,delay:86400000,idempotency_key:'resource-first'});
  await engine.executeRaw("UPDATE minion_jobs SET status='paused' WHERE id=$1",[first.id]);
  const submitted=await Promise.allSettled(Array.from({length:8},(_,i)=>queue.add('concurrent-'+i,{},opts)));
  expect(submitted.filter(row=>row.status==='fulfilled')).toHaveLength(1);
  expect(submitted.filter(row=>row.status==='rejected').every(row=>String(row.reason).includes('队列容量'))).toBe(true);
  expect((await queue.add('first',{}, {...opts,idempotency_key:'resource-first'})).id).toBe(first.id);
  await engine.executeRaw("UPDATE minion_jobs SET status='completed' WHERE id=$1",[first.id]);
  expect((await queue.add('after-completion',{},opts)).queue).toBe(opts.queue);
},60000);

test('释放文件队列只激活待处理记录，不重写执行中或已完成的子任务',async()=>{
  const queue=new MinionQueue(engine),files=new SyncFileQueue(engine);
  const parent=await queue.add('release-parent',{}, {queue:'release-parent'});
  const claimed=await queue.claim('release-test',30000,'release-parent',['release-parent']);
  const children:number[]=[];
  try{
    for(const status of ['active','completed','delayed']){
      const child=await queue.add(SYNC_FILE_TASK,{sessionId:parent.id},{queue:SYNC_FILE_QUEUE,delay:86400000});
      children.push(child.id);
      await engine.executeRaw("UPDATE minion_jobs SET status=$2,parent_job_id=$3,delay_until=CASE WHEN $2='delayed' THEN now()+interval '1 day' ELSE NULL END,updated_at='2026-01-01T00:00:00Z' WHERE id=$1",[child.id,status,status==='delayed'?null:parent.id]);
    }
    await files.release(parent.id,claimed!.lock_token!);
    const rows=await engine.executeRaw<{id:number;status:string;parent_job_id:number;untouched:boolean}>("SELECT id,status,parent_job_id,updated_at='2026-01-01T00:00:00Z'::timestamptz AS untouched FROM minion_jobs WHERE id=ANY($1::bigint[]) ORDER BY id",[children]);
    expect(rows.map(row=>row.status)).toEqual(['active','completed','waiting']);
    expect(rows.map(row=>row.parent_job_id)).toEqual([parent.id,parent.id,parent.id]);
    expect(rows.map(row=>row.untouched)).toEqual([true,true,false]);
    expect((await queue.getJob(parent.id))?.status).toBe('waiting-children');
  }finally{
    await engine.executeRaw("UPDATE minion_jobs SET status='cancelled',lock_token=NULL,lock_until=NULL WHERE id=ANY($1::bigint[])",[[parent.id,...children]]);
  }
},60000);

test('旧快速维护暂停任务占满队列时保留任务并让新任务推进，旧任务仍可续跑',async()=>{
  const dir=join(home,'parked-quick');mkdirSync(dir);
  for(const name of ['old-one.md','old-two.md','new.md','new-two.md'])writeFileSync(join(dir,name),`# ${name}\n\n容量测试资料 ${name}`);
  const parents:number[]=[];
  const parent=async(token:string)=>{
    const id=Number((await engine.executeRaw<{id:number}>(`INSERT INTO minion_jobs(queue,name,status,lock_token,data)
      VALUES('pmbrain-product','pmbrain-product-task','active',$1,$2::jsonb) RETURNING id`,[token,{kind:'dream_quick',task:{type:'dream',input:{preset:'quick'}}}]))[0].id);
    parents.push(id);return id;
  };
  const input=async(name:string)=>{
    const path=join(dir,name),info=statSync(path);
    return {path,originalPath:path,relativePath:name,sourceRoot:dir,originalSize:info.size,originalMtime:info.mtimeMs,
      hash:await streamFileHash(path),fingerprint:'capacity-fixture',modelFingerprint:'fixture',quickMaintenance:true,options:{sourceId:'default',noEmbed:true}};
  };
  try{
  const files=new SyncFileQueue(engine,undefined,()=>true,new TaskResourceGuard(),2);
  const old=await parent('old-capacity-token');
  const oldInputs=[await input('old-one.md'),await input('old-two.md')];
  const children=[];
  for(const file of oldInputs)children.push(await files.enqueue(old,'old-capacity-token',file));
  await engine.executeRaw("UPDATE minion_jobs SET status='paused',lock_token=NULL WHERE id=$1",[old]);
  await files.pause(old);
  const current=await parent('new-capacity-token');
  const next=await files.enqueue(current,'new-capacity-token',await input('new.md'));
  expect(next.childId).toBeNumber();
  const other=await parent('other-capacity-token');
  const nextOther=await files.enqueue(other,'other-capacity-token',await input('new-two.md'));
  expect(nextOther.childId).toBeNumber();
  const parked=await engine.executeRaw<{id:number;data:Record<string,unknown>;status:string}>("SELECT id,data,status FROM minion_jobs WHERE parent_job_id=$1 ORDER BY id",[old]);
  const parkedChild=parked.find(row=>row.data.capacityParked===true);
  expect(parkedChild?.status).toBe('cancelled');
  expect(parked).toHaveLength(2);
  expect(parked.every(row=>row.data.capacityParked===true)).toBe(true);
  const [{count}]=await engine.executeRaw<{count:string}>("SELECT count(*)::text AS count FROM minion_jobs WHERE queue=$1 AND status NOT IN ('completed','failed','dead','cancelled')",[SYNC_FILE_QUEUE]);
  expect(Number(count)).toBe(2);
  await engine.executeRaw("UPDATE minion_jobs SET status='completed',result='{\"status\":\"imported\"}'::jsonb WHERE id=$1",[next.childId]);
  await engine.executeRaw("UPDATE minion_jobs SET status='completed',result='{\"status\":\"imported\"}'::jsonb WHERE id=$1",[nextOther.childId]);
  await files.resume(old);
  await engine.executeRaw("UPDATE minion_jobs SET status='active',lock_token='resumed-capacity-token' WHERE id=$1",[old]);
  const oldIndex=children.findIndex(row=>row.childId===parkedChild!.id);
  const resumed=await files.enqueue(old,'resumed-capacity-token',oldInputs[oldIndex]);
  expect(resumed.childId).toBe(parkedChild!.id);
  await files.activateDuringQuickScan(old,'resumed-capacity-token',resumed.childId!);
  expect((await engine.executeRaw<{status:string}>('SELECT status FROM minion_jobs WHERE id=$1',[resumed.childId]))[0].status).toBe('waiting');
  const secondIndex=oldIndex===0?1:0;
  const second=await files.enqueue(old,'resumed-capacity-token',oldInputs[secondIndex]);
  await files.activateDuringQuickScan(old,'resumed-capacity-token',second.childId!);
  const [{count:restored}]=await engine.executeRaw<{count:string}>("SELECT count(*)::text AS count FROM minion_jobs WHERE queue=$1 AND status NOT IN ('completed','failed','dead','cancelled')",[SYNC_FILE_QUEUE]);
  expect(Number(restored)).toBe(2);
  expect(readFileSync(join(dir,'old-one.md'),'utf8')).toContain('容量测试资料');
  }finally{
    const snapshots=await engine.executeRaw<{path:string}>("SELECT data->'task'->'input'->>'path' AS path FROM minion_jobs WHERE parent_job_id=ANY($1::int[])",[parents]);
    for(const row of snapshots){if(!resolve(row.path).startsWith(resolve(home)+sep))throw new Error('隔离快照路径越界');if(existsSync(row.path))unlinkSync(row.path);}
    await engine.executeRaw('DELETE FROM minion_jobs WHERE parent_job_id=ANY($1::int[])',[parents]);
    await engine.executeRaw('DELETE FROM minion_jobs WHERE id=ANY($1::int[])',[parents]);
  }
},60000);

test('旧任务暂存文件的原路径消失时保留快照并显示未完成',async()=>{
  const dir=join(home,'parked-missing');mkdirSync(dir);
  const sourceId='parked-missing';
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}'::jsonb)",[sourceId,dir]);
  const snapshot=join(home,'parked-missing-snapshot.md');writeFileSync(snapshot,'# 已保留的缓存\n\n原路径不再存在。');
  const input={path:snapshot,originalPath:join(dir,'missing.md'),relativePath:'missing.md',sourceRoot:dir,originalSize:statSync(snapshot).size,
    originalMtime:statSync(snapshot).mtimeMs,hash:await streamFileHash(snapshot),fingerprint:'fixture',modelFingerprint:'fixture',quickMaintenance:true,options:{sourceId,noEmbed:true}};
  const [parent]=await engine.executeRaw<{id:number}>(`INSERT INTO minion_jobs(queue,name,status,data)
    VALUES('pmbrain-product','pmbrain-product-task','cancelled',$1::jsonb) RETURNING id`,[{kind:'dream_quick',fileSession:true,task:{type:'dream',input:{preset:'quick',sourceId}}}]);
  await engine.executeRaw(`INSERT INTO minion_jobs(queue,name,status,parent_job_id,data)
    VALUES($1,$2,'cancelled',$3,$4::jsonb)`,[SYNC_FILE_QUEUE,SYNC_FILE_TASK,parent.id,{sessionId:parent.id,capacityParked:true,task:{type:'sync-file',input}}]);
  const runtime=new ProductTaskRuntime(engine);
  await runtime.start();
  try{
    await runtime.retry(`task-${parent.id}`);
    const deadline=Date.now()+90_000;let run=await runtime.getRun(`task-${parent.id}`);
    while(run&&['running','queued'].includes(run.status)&&Date.now()<deadline){await Bun.sleep(50);run=await runtime.getRun(`task-${parent.id}`);}
    expect((run?.result as {status?:string}|undefined)?.status,JSON.stringify(run)).toBe('partial');
    expect(run?.product?.stage).toContain('部分完成');
    expect(readFileSync(snapshot,'utf8')).toContain('原路径不再存在');
  }finally{await runtime.close();}
},120000);

test('队列被运行中的文件占用时等待释放，停止请求可打断等待',async()=>{
  const [job]=await engine.executeRaw<{id:number}>("INSERT INTO minion_jobs(queue,name,status,data) VALUES($1,$2,'waiting','{}'::jsonb) RETURNING id",[SYNC_FILE_QUEUE,SYNC_FILE_TASK]);
  const runtime=new ProductTaskRuntime(engine);
  const controller=new AbortController();
  const pending=(runtime as any).waitForQuickCapacity(controller.signal) as Promise<boolean>;
  const pulse=setInterval(()=>(runtime as any).fileWorker.emit('job-finished',{id:job.id,name:'pmbrain-document-ocr'}),30);
  try{
    expect(await pending).toBe(true);
    const interrupted=new AbortController();interrupted.abort(new Error('测试停止'));
    await expect((runtime as any).waitForQuickCapacity(interrupted.signal)).rejects.toThrow('测试停止');
  }finally{clearInterval(pulse);await engine.executeRaw('DELETE FROM minion_jobs WHERE id=$1',[job.id]);}
},30000);

test('流式哈希和快照字节一致，空间不足或复制途中取消时不留下半份快照，原资料不变',async()=>{
  const input=join(home,'stream-source.bin');const output=join(home,'stream-snapshot.bin');
  const bytes=Buffer.alloc(3*1024*1024,42);writeFileSync(input,bytes);
  const hash=createHash('sha256').update(bytes).digest('hex');
  expect(await streamFileHash(input)).toBe(hash);
  await copyFileSnapshot(input,output,hash,async()=>{});
  expect(readFileSync(output)).toEqual(bytes);
  const failed=join(home,'stream-failed.bin');
  let checks=0;
  await expect(copyFileSnapshot(input,failed,hash,async()=>{if(++checks===3)throw new Error('模拟空间不足');})).rejects.toThrow('模拟空间不足');
  expect(existsSync(failed)).toBe(false);
  expect(readFileSync(input)).toEqual(bytes);
  const cancelled=join(home,'stream-cancelled.bin');const abort=new AbortController();checks=0;
  await expect(copyFileSnapshot(input,cancelled,hash,async()=>{if(++checks===3)abort.abort(new Error('模拟停止'));abort.signal.throwIfAborted();})).rejects.toThrow('模拟停止');
  expect(existsSync(cancelled)).toBe(false);
  expect(()=>assertImportFileSize('huge.md',6*1024**2)).toThrow('文件过大');
  expect(()=>assertImportFileSize('supported.docx',6*1024**2)).not.toThrow();
});

test('快速维护对同一路径只做一次内容校验，相同大小和时间的变化仍可发现',async()=>{
  const path=join(home,'same-metadata.md');
  writeFileSync(path,'同长原文 AAA');
  const initial=statSync(path);
  const hash=await streamFileHash(path);
  const input={path,originalPath:path,relativePath:'same-metadata.md',sourceRoot:home,originalSize:initial.size,originalMtime:initial.mtimeMs,
    hash,fingerprint:'fixture',modelFingerprint:'fixture',quickMaintenance:true,options:{sourceId:'default',noEmbed:true}};
  let reads=0;
  const hashOnce=async(file:string)=>{reads++;return streamFileHash(file);};
  await validateSyncFileSnapshot(input,hashOnce);
  expect(reads).toBe(1);
  writeFileSync(path,'同长修改 BBB');
  utimesSync(path,initial.atime,initial.mtime);
  input.originalMtime=statSync(path).mtimeMs;
  reads=0;
  await expect(validateSyncFileSnapshot(input,hashOnce)).rejects.toThrow('已改变');
  expect(reads).toBe(1);
});

test('磁盘不足时不开始文件或写入事务，释放空间后同一任务正常写入',async()=>{
  let available=0;
  const guard=new TaskResourceGuard({diskReserveBytes:1024,freeDiskBytes:async()=>available});
  const queue=new MinionQueue(engine);
  const job=await queue.add('resource-disk',{}, {queue:'resource-disk'});
  await queue.claim('resource-disk-token',30000,'resource-disk',['resource-disk']);
  const host=new TaskEngineHost(engine,job.id,'resource-disk-token',async()=>{},false,undefined,guard);
  await expect(host.dispatch({type:'rpc',id:1,method:'task.inputFile',args:[{path:join(home,'source.md'),size:10,mtimeMs:0}]})).rejects.toThrow('磁盘空间不足');
  await expect(host.dispatch({type:'rpc',id:2,method:'transaction.open',args:[]})).rejects.toThrow('磁盘空间不足');
  expect(host.ownsLockedTransaction()).toBe(false);
  available=10*1024*1024;
  await host.dispatch({type:'rpc',id:3,method:'putPage',args:['resource-disk-page',{title:'资源验收',type:'note',compiled_truth:'保留原文',frontmatter:{}}]});
  expect((await engine.getPage('resource-disk-page'))?.title).toBe('资源验收');
  const scope=await host.dispatch({type:'rpc',id:4,method:'transaction.open',args:[]}) as number;
  await host.dispatch({type:'rpc',id:5,scope,method:'putPage',args:['resource-disk-rollback',{title:'应回滚',type:'note',compiled_truth:'未提交内容',frontmatter:{}}]});
  available=0;
  await expect(host.dispatch({type:'rpc',id:6,scope,method:'putPage',args:['resource-disk-next',{title:'不写入',type:'note',compiled_truth:'不写入',frontmatter:{}}]})).rejects.toThrow('磁盘空间不足');
  await host.dispatch({type:'rpc',id:7,scope,method:'scope.close',args:[false]}).catch(()=>{});
  expect(await engine.getPage('resource-disk-rollback')).toBeNull();
  expect((await engine.getPage('resource-disk-page'))?.title).toBe('资源验收');
  await host.close();
},60000);

test('快照容量拒绝超限并在释放后恢复，不会删除原资料来腾空间',async()=>{
  const guard=new TaskResourceGuard({snapshotQuotaBytes:100});
  const release=await guard.reserveSnapshot(70);
  await expect(guard.reserveSnapshot(31)).rejects.toThrow('快照容量');
  release();release();
  await expect(guard.reserveSnapshot(100)).resolves.toBeFunction();
});

test('软件重启回收已完成任务的遗留快照，暂停任务的快照与原资料保留',async()=>{
  const directory=gbrainPath('task-artifacts','sync-files','77001');mkdirSync(directory,{recursive:true});
  const completed=join(directory,'a'.repeat(64)+'-completed.md'),paused=join(directory,'b'.repeat(64)+'-paused.md');
  const original=join(home,'snapshot-original.md');writeFileSync(original,'原始资料必须保留');
  writeFileSync(completed,Buffer.alloc(60));writeFileSync(paused,Buffer.alloc(30));
  const queue=new MinionQueue(engine);
  for(const [path,status] of [[completed,'completed'],[paused,'paused']]){
    const job=await queue.add(SYNC_FILE_TASK,{sessionId:77001,task:{input:{path}}},{queue:SYNC_FILE_QUEUE});
    await engine.executeRaw("UPDATE minion_jobs SET status=$2,result=$3::jsonb WHERE id=$1",[job.id,status,{status:'imported'}]);
  }
  const resources=new TaskResourceGuard({snapshotQuotaBytes:100});
  await resources.reserveSnapshot(0);
  const denied=await resources.reserveSnapshot(40).catch(error=>error);expect(String(denied)).toContain('快照容量');
  const files=new SyncFileQueue(engine,undefined,()=>true,resources);
  await files.cleanupCompletedSnapshots();await files.cleanupCompletedSnapshots();
  expect(existsSync(completed)).toBe(false);expect(existsSync(paused)).toBe(true);
  expect(readFileSync(original,'utf8')).toBe('原始资料必须保留');
  expect(await resources.reserveSnapshot(40)).toBeFunction();
  writeFileSync(completed,Buffer.alloc(60));
  const runtime=new ProductTaskRuntime(engine,{snapshotQuotaBytes:100});
  try{
    await runtime.start();
    expect(existsSync(completed)).toBe(false);expect(existsSync(paused)).toBe(true);
    expect(readFileSync(original,'utf8')).toBe('原始资料必须保留');
  }finally{await runtime.close();}
  unlinkSync(paused);
},60000);

test('整批资料超过快照窗口时自动分批完成，同一任务不报失败且完成副本释放',async()=>{
  const dir=join(home,'bounded-scan');mkdirSync(dir);
  const content='# 有界队列\n\n容量不足时保留原文，先完成已经入队的资料。';
  for(const name of ['first.md','second.md','third.md'])writeFileSync(join(dir,name),content+'\n'+name);
  const originals=['first.md','second.md','third.md'].map(name=>readFileSync(join(dir,name)));
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES ('bounded-scan','容量验收',$1,'{}'::jsonb)",[dir]);
  const visited:string[]=[];
  const enqueue=SyncFileQueue.prototype.enqueue;
  const scans=spyOn(SyncFileQueue.prototype,'enqueue').mockImplementation(function(this:SyncFileQueue,...args){
    if(args[2].options.sourceId==='bounded-scan')visited.push(args[2].relativePath);
    return enqueue.apply(this,args);
  });
  const counts=spyOn(SyncFileQueue.prototype,'counts');
  const runtime=new ProductTaskRuntime(engine,{snapshotQuotaBytes:Buffer.byteLength(content+'\nsecond.md')*2});
  await runtime.start();
  async function ended(id:string){
    const deadline=Date.now()+90_000;
    while(Date.now()<deadline){const run=await runtime.getRun(id);if(run&&!['running','queued'].includes(run.status))return run;await Bun.sleep(30);}
    throw new Error(`容量限制任务未收尾：${JSON.stringify(await runtime.getRun(id))}`);
  }
  try{
    const run=await runtime.submitDream({preset:'quick',sourceId:'bounded-scan'});
    const resumed=await ended(run.id);
    expect(resumed.status,JSON.stringify(resumed)).toBe('completed');
    expect((await engine.executeRaw<{stopped:boolean}>("SELECT data ? 'resourceStopReason' AS stopped FROM minion_jobs WHERE id=$1",[Number(run.id.slice(5))]))[0].stopped).toBe(false);
    const resumedFiles=await runtime.files(run.id);
    const savedPages=await engine.executeRaw<{slug:string}>("SELECT slug FROM pages WHERE source_id='bounded-scan' ORDER BY slug");
    expect(savedPages.map(page=>page.slug)).toEqual(['first','second','third']);
    expect(resumedFiles?.rows,JSON.stringify({run:await runtime.getRun(run.id),files:resumedFiles})).toHaveLength(3);
    expect(resumedFiles?.rows.every(row=>row.status==='completed')).toBe(true);
    expect([...new Set(visited)].sort()).toEqual(['first.md','second.md','third.md']);
    expect(resumed.product?.maintenance?.scan.scanned).toBe(3);
    expect(counts.mock.calls.filter(call=>Number(call[0])===Number(run.id.slice(5))).length).toBeLessThanOrEqual(2+Math.ceil(savedPages.length/2));
    const snapshots=await engine.executeRaw<{path:string}>("SELECT data->'task'->'input'->>'path' AS path FROM minion_jobs WHERE queue=$1 AND parent_job_id=$2",[SYNC_FILE_QUEUE,Number(run.id.slice(5))]);
    expect(snapshots.every(row=>!existsSync(row.path))).toBe(true);
    originals.forEach((bytes,index)=>expect(readFileSync(join(dir,['first.md','second.md','third.md'][index]))).toEqual(bytes));
  }finally{
    scans.mockRestore();counts.mockRestore();
    await runtime.close();
    await engine.executeRaw("UPDATE minion_jobs SET status='cancelled' WHERE id=(SELECT parent_job_id FROM minion_jobs WHERE queue=$1 AND data->'task'->'input'->'options'->>'sourceId'='bounded-scan' LIMIT 1)",[SYNC_FILE_QUEUE]);
    const snapshots=await engine.executeRaw<{path:string}>("SELECT data->'task'->'input'->>'path' AS path FROM minion_jobs WHERE queue=$1 AND data->'task'->'input'->'options'->>'sourceId'='bounded-scan'",[SYNC_FILE_QUEUE]);
    for(const row of snapshots){if(!row.path.startsWith(home))throw new Error('隔离快照路径越界');if(existsSync(row.path))unlinkSync(row.path);}
  }
},120000);

test('图片识别占满自己的名额时，文本同步仍能进入同一队列',async()=>{
  const queue=new MinionQueue(engine);
  const queueName='image-text-split';
  const ocr={queue:queueName,maxQueueSize:2,capacityName:'pmbrain-document-ocr'};
  const sync={queue:queueName,maxQueueSize:2,capacityName:'pmbrain-sync-file'};
  const rejected=async(name:string,opts:{queue:string;maxQueueSize:number;capacityName:string})=>{
    try{await queue.add(name,{},opts);return '';}
    catch(error){return error instanceof Error?error.message:String(error);}
  };
  await queue.add('pmbrain-document-ocr',{},ocr);
  await queue.add('pmbrain-document-ocr',{},ocr);
  expect(await rejected('pmbrain-document-ocr',ocr)).toContain('队列容量');
  const text=await queue.add('pmbrain-sync-file',{},sync);
  expect(text.id).toBeNumber();
  await queue.add('pmbrain-sync-file',{},sync);
  expect(await rejected('pmbrain-sync-file',sync)).toContain('队列容量');
},30000);

test('深度整理的同步文件不继承 6 小时上限，普通整理的同步文件仍保留',async()=>{
  const dir=join(home,'unbounded-files');mkdirSync(dir);
  const files=new SyncFileQueue(engine,undefined,()=>true,new TaskResourceGuard());
  const parents:number[]=[];
  const enqueue=(token:string,name:string,data:Record<string,unknown>)=>async()=>{
    writeFileSync(join(dir,name),`# ${name}\n\n文本资料`);
    const path=join(dir,name),info=statSync(path);
    const [parent]=await engine.executeRaw<{id:number}>(`INSERT INTO minion_jobs(queue,name,status,lock_token,lock_until,data)
      VALUES('pmbrain-product','pmbrain-product-task','active',$1,now()+interval '1 hour',$2::jsonb) RETURNING id`,[token,data]);
    parents.push(parent.id);
    const input={path,originalPath:path,relativePath:name,sourceRoot:dir,originalSize:info.size,originalMtime:info.mtimeMs,
      hash:await streamFileHash(path),fingerprint:'capacity-fixture',modelFingerprint:'fixture',scanValidated:true,options:{sourceId:'default',noEmbed:true}};
    return files.enqueue(parent.id,token,input);
  };
  try{
    const unbounded=await enqueue('unbounded-file-token','unbounded.md',{unboundedRuntime:true,kind:'dream_full',task:{type:'dream',input:{preset:'full'}}})();
    const kept=await engine.executeRaw<{timeout_ms:number|null;flag:boolean}>("SELECT timeout_ms, data->>'unboundedRuntime'='true' AS flag FROM minion_jobs WHERE id=$1",[unbounded.childId]);
    expect(kept[0].timeout_ms).toBeNull();
    expect(kept[0].flag).toBe(true);
    const bounded=await enqueue('bounded-file-token','bounded.md',{kind:'dream_quick',task:{type:'dream',input:{preset:'quick'}}})();
    const limited=await engine.executeRaw<{timeout_ms:number|null;flag:boolean}>("SELECT timeout_ms, COALESCE(data->>'unboundedRuntime','')='true' AS flag FROM minion_jobs WHERE id=$1",[bounded.childId]);
    expect(limited[0].timeout_ms).toBe(21600000);
    expect(limited[0].flag).toBe(false);
  }finally{
    const snapshots=await engine.executeRaw<{path:string}>("SELECT data->'task'->'input'->>'path' AS path FROM minion_jobs WHERE parent_job_id=ANY($1::int[])",[parents]);
    for(const row of snapshots){if(!resolve(row.path).startsWith(resolve(home)+sep))throw new Error('隔离快照路径越界');if(existsSync(row.path))unlinkSync(row.path);}
    await engine.executeRaw('DELETE FROM minion_jobs WHERE parent_job_id=ANY($1::int[])',[parents]);
    await engine.executeRaw('DELETE FROM minion_jobs WHERE id=ANY($1::int[])',[parents]);
  }
},60000);

test('停止任务释放可重建的快照，新任务不被旧副本阻塞，旧任务仍按原子任务续跑',async()=>{
  const queue=new MinionQueue(engine);
  const resources=new TaskResourceGuard({snapshotQuotaBytes:80});
  let files=new SyncFileQueue(engine,undefined,()=>true,resources);
  const dir=join(home,'stopped-cache');mkdirSync(dir);
  const path=join(dir,'original.md');writeFileSync(path,'# 原资料\n\n'+'甲'.repeat(20));
  const bytes=readFileSync(path),info=statSync(path);
  const options={sourceId:'stopped-cache',noEmbed:true};
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES ('stopped-cache','停止续跑验收',$1,'{}'::jsonb)",[dir]);
  const input={path,originalPath:path,originalSize:info.size,originalMtime:info.mtimeMs,sourceRoot:dir,relativePath:'original.md',options,hash:createHash('sha256').update(bytes).digest('hex'),fingerprint:syncFileContentFingerprint(options),modelFingerprint:taskModelFingerprint()};
  const old=await queue.add('pmbrain-product-task',{kind:'dream_quick',task:{type:'dream',input:{preset:'quick',sourceId:'stopped-cache'}}},{queue:'pmbrain-product',delay:86400000});
  await engine.executeRaw("UPDATE minion_jobs SET status='active',lock_token='stopped-cache-token' WHERE id=$1",[old.id]);
  await files.enqueue(old.id,'stopped-cache-token',input);
  await files.pause(old.id);
  await engine.executeRaw("UPDATE minion_jobs SET status='cancelled',lock_token=NULL,error_text='任务已停止' WHERE id=$1",[old.id]);
  const [child]=await engine.executeRaw<{id:number;path:string}>("SELECT id,data->'task'->'input'->>'path' AS path FROM minion_jobs WHERE queue=$1 AND parent_job_id=$2",[SYNC_FILE_QUEUE,old.id]);
  const runtime=new ProductTaskRuntime(engine,{snapshotQuotaBytes:80});
  try{
    await runtime.start();
    expect(existsSync(child.path)).toBe(false);
    expect((await queue.getJob(child.id))?.status).toBe('paused');
    expect(readFileSync(path)).toEqual(bytes);
    await runtime.close();
    files=new SyncFileQueue(engine,undefined,()=>true,new TaskResourceGuard({snapshotQuotaBytes:80}));
    await files.resume(old.id);
    await engine.executeRaw("UPDATE minion_jobs SET status='active',lock_token='stopped-cache-token' WHERE id=$1",[old.id]);
    expect((await files.enqueue(old.id,'stopped-cache-token',input)).deferred).toBe(true);
    const rows=await engine.executeRaw<{id:number;path:string}>("SELECT id,data->'task'->'input'->>'path' AS path FROM minion_jobs WHERE queue=$1 AND parent_job_id=$2",[SYNC_FILE_QUEUE,old.id]);
    expect(rows).toHaveLength(1);expect(rows[0].id).toBe(child.id);expect(rows[0].path).toBe(child.path);
    expect(readFileSync(child.path)).toEqual(bytes);
  }finally{
    await engine.executeRaw("UPDATE minion_jobs SET status='cancelled' WHERE id=$1",[old.id]);
    await runtime.close();
    if(existsSync(child.path))unlinkSync(child.path);
  }
},60000);

test('原资料丢失或内容改变时停止缓存仍保留，清理不会删除仅存副本',async()=>{
  const queue=new MinionQueue(engine);
  const files=new SyncFileQueue(engine);
  const parent=await queue.add('pmbrain-product-task',{kind:'dream_quick',task:{type:'dream',input:{preset:'quick'}}},{queue:'pmbrain-product',delay:86400000});
  await engine.executeRaw("UPDATE minion_jobs SET status='cancelled' WHERE id=$1",[parent.id]);
  const directory=gbrainPath('task-artifacts','sync-files','retained',String(parent.id));mkdirSync(directory,{recursive:true});
  const bytes=Buffer.from('原资料的旧版正文');
  const paths:string[]=[];
  for(const [index,reason] of ['missing','changed'].entries()){
    const original=join(home,reason+'-original.md');writeFileSync(original,bytes);
    const path=join(directory,String(index).repeat(64)+'-'+reason+'.md');writeFileSync(path,bytes);paths.push(path);
    if(reason==='changed')writeFileSync(original,Buffer.alloc(bytes.length,46));
    const info=statSync(original);
    if(reason==='missing')unlinkSync(original);
    const child=await queue.add(SYNC_FILE_TASK,{sessionId:parent.id,task:{type:'sync-file',input:{path,originalPath:original,originalSize:info.size,originalMtime:info.mtimeMs,hash:createHash('sha256').update(bytes).digest('hex')}}},{queue:SYNC_FILE_QUEUE,delay:86400000});
    await engine.executeRaw("UPDATE minion_jobs SET parent_job_id=$2,status='paused' WHERE id=$1",[child.id,parent.id]);
  }
  try{
    await files.cleanupStoppedSnapshots(parent.id);
    for(const path of paths)expect(readFileSync(path)).toEqual(bytes);
  }finally{for(const path of paths)unlinkSync(path);}
},60000);

test('深度整理 Git 临时目录已移除后，仅释放当前原资料仍能重建的停止快照',async()=>{
  const queue=new MinionQueue(engine);const files=new SyncFileQueue(engine);
  const repo=join(home,'git-stopped');mkdirSync(repo);
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES ('git-stopped','Git停止缓存验收',$1,'{}'::jsonb)",[repo]);
  const parent=await queue.add('pmbrain-product-task',{kind:'dream_full',fileSession:true,task:{type:'dream',input:{preset:'full',sourceId:'git-stopped'}}},{queue:'pmbrain-product',delay:86400000});
  await engine.executeRaw("UPDATE minion_jobs SET status='cancelled' WHERE id=$1",[parent.id]);
  const directory=gbrainPath('task-artifacts','sync-files','git-stopped',String(parent.id));mkdirSync(directory,{recursive:true});
  const bytes=Buffer.from('Git已提交资料的原始正文');const paths:string[]=[];
  const names=['safe.md','changed.md','missing.md','../outside.md'];
  for(const [index,name] of names.entries()){
    if(name!=='missing.md')writeFileSync(join(repo,name),index===1?Buffer.alloc(bytes.length,46):bytes);
    const path=join(directory,String(index+1).repeat(64)+'-snapshot.md');writeFileSync(path,bytes);paths.push(path);
    const child=await queue.add(SYNC_FILE_TASK,{sessionId:parent.id,task:{type:'sync-file',input:{path,sourceRoot:repo,relativePath:name,options:{sourceId:'git-stopped',noEmbed:true},originalSize:bytes.length,originalMtime:1,hash:createHash('sha256').update(bytes).digest('hex')}}},{queue:SYNC_FILE_QUEUE,delay:86400000});
    await engine.executeRaw("UPDATE minion_jobs SET parent_job_id=$2,status='paused' WHERE id=$1",[child.id,parent.id]);
  }
  try{
    await files.cleanupStoppedSnapshots(parent.id);
    expect(existsSync(paths[0])).toBe(false);
    for(const path of paths.slice(1))expect(readFileSync(path)).toEqual(bytes);
    expect(readFileSync(join(repo,'safe.md'))).toEqual(bytes);
    expect(readFileSync(join(repo,'../outside.md'))).toEqual(bytes);
  }finally{for(const path of paths)if(existsSync(path))unlinkSync(path);}
},60000);

test('旧版本因快照容量失败的最新任务启动后自动恢复，主动停止和不确定模型请求仍不重启',async()=>{
  const queue=new MinionQueue(engine);
  const dir=join(home,'legacy-capacity');mkdirSync(dir);
  const path=join(dir,'legacy.md');writeFileSync(path,'# 旧容量中断\n\n旧版因缓存达到上限而停止的任务，应恢复正常处理。');
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES ('legacy-capacity','旧任务容量恢复',$1,'{}'::jsonb)",[dir]);
  const reason='资源保护：同步快照容量已达到 1024 MB，已拒绝入队。请先完成已有任务后手动继续。';
  const parent=await queue.add('pmbrain-product-task',{kind:'dream_quick',resourceStopReason:reason,task:{type:'dream',input:{preset:'quick',sourceId:'legacy-capacity'}}},{queue:'pmbrain-product',delay:86400000});
  const progress=new TaskProgressAdapter('dream_quick').view;progress.errorReason=reason;
  await engine.executeRaw("UPDATE minion_jobs SET status='paused',error_text=$2,progress=$3::jsonb WHERE id=$1",[parent.id,reason,{product:progress,result:{status:'partial'}}]);
  const unsafe=await queue.add('pmbrain-product-task',{kind:'dream_quick',resourceStopReason:reason,task:{type:'dream',input:{preset:'quick',sourceId:'legacy-uncertain'}}},{queue:'pmbrain-product',delay:86400000});
  await engine.executeRaw("UPDATE minion_jobs SET status='paused',error_text=$2 WHERE id=$1",[unsafe.id,reason]);
  const child=await queue.add(SYNC_FILE_TASK,{sessionId:unsafe.id,task:{type:'sync-file',input:{modelMayRun:true}}},{queue:SYNC_FILE_QUEUE,delay:86400000});
  await engine.executeRaw("UPDATE minion_jobs SET parent_job_id=$2,status='paused',attempts_started=1 WHERE id=$1",[child.id,unsafe.id]);
  const unsafeInline=await queue.add('pmbrain-product-task',{kind:'dream_quick',resourceStopReason:reason,task:{type:'dream',input:{preset:'quick',sourceId:'legacy-inline-uncertain'}}},{queue:'pmbrain-product',delay:86400000});
  await engine.executeRaw("UPDATE minion_jobs SET status='paused',error_text=$2 WHERE id=$1",[unsafeInline.id,reason]);
  const inline=await queue.add('model-capture',{}, {queue:'dream-inline-snapshot-uncertain',delay:86400000});
  await engine.executeRaw("UPDATE minion_jobs SET private_queue_owner_job_id=$2,status='paused',attempts_started=1 WHERE id=$1",[inline.id,unsafeInline.id]);
  const stopped=await queue.add('pmbrain-product-task',{kind:'dream_quick',resourceStopReason:reason,task:{type:'dream',input:{preset:'quick',sourceId:'legacy-stopped'}}},{queue:'pmbrain-product',delay:86400000});
  await engine.executeRaw("UPDATE minion_jobs SET status='cancelled',error_text=$2 WHERE id=$1",[stopped.id,reason]);
  const runtime=new ProductTaskRuntime(engine);
  try{
    await runtime.start();
    const deadline=Date.now()+90_000;
    let status='queued';
    while(Date.now()<deadline){const run=await runtime.getRun(`task-${parent.id}`);status=run!.status;if(!['running','queued'].includes(status))break;await Bun.sleep(50);}
    expect(status,JSON.stringify(await runtime.getRun(`task-${parent.id}`))).toBe('completed');
    expect((await queue.getJob(parent.id))?.data.resourceStopReason).toBeUndefined();
    expect((await runtime.getRun(`task-${parent.id}`))?.product?.errorReason).toBeNull();
    expect((await engine.getPage('legacy',{sourceId:'legacy-capacity'}))?.title).toBe('旧容量中断');
    expect((await queue.getJob(unsafe.id))?.status).toBe('paused');
    expect((await queue.getJob(child.id))?.attempts_started).toBe(1);
    expect((await queue.getJob(unsafeInline.id))?.status).toBe('paused');
    expect((await queue.getJob(inline.id))?.attempts_started).toBe(1);
    expect((await queue.getJob(stopped.id))?.status).toBe('cancelled');
  }finally{await runtime.close();}
},120000);

test('分批同步中主动停止后保持停止，重启后继续原任务完成且文件记录不重复',async()=>{
  const dir=join(home,'live-stop');mkdirSync(dir);
  const names=['first.md','second.md','third.md'];
  const bytes=Buffer.from('# 实际停止续跑\n\n停止后按原任务接着处理，原资料不改变。');
  for(const name of names)writeFileSync(join(dir,name),bytes);
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES ('live-stop','真实停止续跑',$1,'{}'::jsonb)",[dir]);
  let runtime=new ProductTaskRuntime(engine,{snapshotQuotaBytes:bytes.length*2});
  const queue=new MinionQueue(engine);
  let runId:string|undefined;
  try{
    await runtime.start();
    const run=await runtime.submitDream({preset:'quick',sourceId:'live-stop'});runId=run.id;
    const id=Number(run.id.slice(5)),deadline=Date.now()+90_000;
    let waiting=false;
    while(Date.now()<deadline){const current=await runtime.getRun(run.id);if(current?.status==='running'&&current.product?.maintenance?.scan.complete){waiting=true;break;}await Bun.sleep(20);}
    expect(waiting,JSON.stringify(await runtime.getRun(run.id))).toBe(true);
    expect((await runtime.cancel(run.id))?.status).toBe('cancelled');
    const old=await engine.executeRaw<{id:number}>("SELECT id FROM minion_jobs WHERE queue=$1 AND parent_job_id=$2",[SYNC_FILE_QUEUE,id]);
    await runtime.close();
    runtime=new ProductTaskRuntime(engine,{snapshotQuotaBytes:bytes.length*2});await runtime.start();
    expect((await runtime.getRun(run.id))?.status).toBe('cancelled');
    expect((await runtime.retry(run.id))?.id).toBe(run.id);
    const finishDeadline=Date.now()+90_000;
    let status='queued';
    while(Date.now()<finishDeadline){status=(await runtime.getRun(run.id))!.status;if(!['running','queued'].includes(status))break;await Bun.sleep(40);}
    expect(status,JSON.stringify(await runtime.getRun(run.id))).toBe('completed');
    const final=await engine.executeRaw<{id:number;path:string}>("SELECT id,data->'task'->'input'->>'path' AS path FROM minion_jobs WHERE queue=$1 AND parent_job_id=$2",[SYNC_FILE_QUEUE,id]);
    expect(final).toHaveLength(3);expect(old.every(row=>final.some(saved=>saved.id===row.id))).toBe(true);
    expect(final.every(row=>!existsSync(row.path))).toBe(true);
    for(const name of names)expect(readFileSync(join(dir,name))).toEqual(bytes);
  }finally{
    if(runId)await runtime.cancel(runId);
    await runtime.close();
  }
},240000);

test('正常 2GB 工作集可以继续，软压力回收闲置线程并降并发，恢复后继续领取任务',async()=>{
  let memory=0;
  const runtime=new ProductTaskRuntime(engine,{memoryBytes:()=>memory,totalMemoryBytes:()=>32*1024**3,availableMemoryBytes:()=>14*1024**3,rssCheckIntervalMs:10});
  await engine.executeRaw(`DELETE FROM config WHERE key LIKE 'pmbrain.search_optimize%'`);
  await engine.executeRaw(`UPDATE minion_jobs SET status='cancelled', lock_token=NULL, lock_until=NULL, finished_at=COALESCE(finished_at, now()), updated_at=now() WHERE status IN ('waiting','active','delayed','waiting-children','paused') AND data->'task'->>'type'='embed'`);
  await runtime.start();
  try{
    memory=3*1024*1024*1024;
    await Bun.sleep(50);
    expect((runtime as any).failure).toBeNull();expect((runtime as any).paused).toBe(false);
    expect((runtime as any).worker.opts.concurrency).toBe(2);
    memory=9*1024**3;await Bun.sleep(50);
    expect((runtime as any).worker.opts.concurrency).toBe(1);
    expect((runtime as any).fileWorker.opts.concurrency).toBe(1);
    const run=await runtime.submitDream({preset:'quick',dryRun:true});
    const deadline=Date.now()+15000;let status='queued';
    while(Date.now()<deadline){status=(await runtime.getRun(run.id))!.status;if(!['running','queued'].includes(status))break;await Bun.sleep(30);}
    expect(status).toBe('completed');expect((runtime as any).idleMaintenanceThreads).toHaveLength(0);
    memory=0;await Bun.sleep(50);
    expect((runtime as any).worker.opts.concurrency).toBe(2);
    await runtime.adjustResourcePressure(true);expect((runtime as any).worker.opts.concurrency).toBe(1);
    await runtime.adjustResourcePressure(false);expect((runtime as any).worker.opts.concurrency).toBe(2);
  }finally{await runtime.close();}
},60000);

test('明细日志合并重复活动并压缩，流式重载保留最新状态和旧日志截断行',async()=>{
  const projection=new FileProjection({maxBytes:2048});
  projection.seed(900001,[{id:1,sourceId:'default',path:'source.md',status:'running',error:null}]);
  for(let index=0;index<100;index++){
    projection.activity(900001,1,{id:1,sourceId:'default',path:'source.md',bytes:100,stage:'写入第 '+index+' 批',updatedAt:new Date().toISOString()});
    await projection.flush();
  }
  const path=taskArtifactPath(900001,'files.jsonl');
  expect(readFileSync(path).length).toBeLessThanOrEqual(2048);
  const legacy=readFileSync(path,'utf8')+'{"unfinished":';writeFileSync(path,legacy);
  const reloaded=new FileProjection({maxBytes:2048});await reloaded.load(900001);
  expect(reloaded.details(900001)?.rows[0].activity?.stage).toBe('写入第 99 批');
  for(let id=900002;id<900022;id++){
    reloaded.seed(id,[{id:1,sourceId:'default',path:'old-running.md',status:'running',error:null}]);await reloaded.flush();
  }
  expect((reloaded as any).sessions.size).toBeLessThanOrEqual(16);
  await reloaded.load(900001);
  expect(reloaded.details(900001)?.rows[0].activity?.stage).toBe('写入第 99 批');
  let free=0;
  const low=new FileProjection({resources:new TaskResourceGuard({diskReserveBytes:10,freeDiskBytes:async()=>free})});
  low.seed(900023,[{id:1,sourceId:'default',path:'recover.md',status:'failed',error:'原错误保留'}]);
  await expect(low.flush()).rejects.toThrow('磁盘空间不足');
  free=100*1024**2;await low.recover();await low.flush();
  const restored=new FileProjection();await restored.load(900023);
  expect(restored.details(900023)?.rows[0].error).toBe('原错误保留');
});

test('高频过程状态合并写盘，实时显示和失败记录仍保留最新结果',async()=>{
  const session=900024;
  const projection=new FileProjection();
  projection.seed(session,[{id:1,sourceId:'default',path:'source.md',status:'running',error:null}]);
  await projection.flush();
  const clock=spyOn(Date,'now').mockReturnValue(1_000_000);
  try{
    for(let index=0;index<12;index++){
      projection.activity(session,1,{id:1,sourceId:'default',path:'source.md',bytes:100,stage:'写入知识库',operation:`sql-${index}`,updatedAt:new Date().toISOString()},true);
      await Bun.sleep(20);
    }
    const path=taskArtifactPath(session,'files.jsonl');
    expect(readFileSync(path,'utf8').trim().split('\n').length).toBeLessThanOrEqual(4);
    expect(projection.active(session)[0].operation).toBe('sql-11');
    await projection.flush();
    const reloaded=new FileProjection();await reloaded.load(session);
    expect(reloaded.active(session)[0].operation).toBe('sql-11');
    projection.activity(session,1,{id:1,sourceId:'default',path:'source.md',bytes:100,stage:'写入知识库',operation:'最后活动',updatedAt:new Date().toISOString()},true);
    projection.record({id:1,status:'completed',data:{sessionId:session,task:{input:{relativePath:'source.md',options:{sourceId:'default'}}}},result:{status:'failed',error:'测试错误'},error_text:null} as any);
    projection.activity(session,1,{id:1,sourceId:'default',path:'source.md',bytes:100,stage:'写入知识库',operation:'过期活动',updatedAt:new Date().toISOString()},true);
    await projection.flush();
    const finished=new FileProjection();await finished.load(session);
    expect(finished.details(session)?.rows[0]).toMatchObject({status:'failed',error:'测试错误'});
    expect(finished.active(session)).toHaveLength(0);
    expect(finished.counts(session)).toEqual({total:1,completed:0,failed:1,remaining:0});
    finished.seed(session,[{id:2,sourceId:'default',path:'source.md',status:'completed',error:null}]);
    expect(finished.counts(session)).toEqual({total:1,completed:1,failed:0,remaining:0});
    finished.seed(session,[{id:3,sourceId:'default',path:'stale.md',status:'pending',error:null}]);
    finished.reconcile(session,new Set([2]));
    expect(finished.counts(session)).toEqual({total:1,completed:1,failed:0,remaining:0});
    await finished.flush();
    const full=new FileProjection();
    full.seed(900025,[{id:1,sourceId:'default',path:'deep.md',status:'running',error:null}]);
    await full.flush();
    for(let index=0;index<3;index++){
      full.activity(900025,1,{id:1,sourceId:'default',path:'deep.md',bytes:100,stage:'写入知识库',operation:`sql-${index}`,updatedAt:new Date().toISOString()});
      await Bun.sleep(40);
    }
    expect(readFileSync(taskArtifactPath(900025,'files.jsonl'),'utf8').trim().split('\n').length).toBeGreaterThanOrEqual(4);
  }finally{clock.mockRestore();}
});

test('一份资料超过大小上限时，这一份记为失败，后面的资料继续导入', async () => {
  const dir = join(home, 'oversized-import');
  mkdirSync(dir);
  writeFileSync(join(dir, '3-keep.md'), '# 后面继续\n\n这一份必须入库。');
  writeFileSync(join(dir, '2-huge.pptx'), 'not a presentation');
  writeFileSync(join(dir, '1-first.md'), '# 前面先到\n\n这一份先入库。');
  const seen: string[] = [];
  const result = await runStructuredImport(engine, {
    path: dir, noEmbed: true, fresh: true, jsonOutput: true, includeOffice: true,
  }, {
    runtime: {
      signal: new AbortController().signal,
      beforeFile: async path => {
        if (path.endsWith('2-huge.pptx')) return '资源保护：文件过大（9 bytes，当前格式上限 8 bytes）：2-huge.pptx。请拆分后继续。';
      },
      onFile: async progress => { seen.push(String(progress.path)); },
    },
  });
  const hugeAt = seen.findIndex(path => path.endsWith('2-huge.pptx'));
  const laterAt = seen.findIndex(path => path.endsWith('1-first.md'));
  expect(hugeAt).toBeGreaterThanOrEqual(0);
  expect(laterAt).toBeGreaterThan(hugeAt);
  expect(result.imported).toBe(2);
  expect(result.errors).toBe(1);
  expect(result.failures).toEqual([{ path: '2-huge.pptx', error: '资源保护：文件过大（9 bytes，当前格式上限 8 bytes）：2-huge.pptx。请拆分后继续。' }]);
  expect((await engine.getPage('3-keep'))?.title).toBe('后面继续');
  expect((await engine.getPage('1-first'))?.title).toBe('前面先到');
  expect(await engine.getPage('2-huge')).toBeNull();
}, 60000);

test('磁盘空间不足仍然停止整批，不会把后面的资料记成已处理', async () => {
  const dir = join(home, 'disk-stop-import');
  mkdirSync(dir);
  writeFileSync(join(dir, 'disk-b.md'), '# 磁盘乙\n\n不应入库。');
  writeFileSync(join(dir, 'disk-a.md'), '# 磁盘甲\n\n不应在磁盘失败后继续。');
  const seen: string[] = [];
  await expect(runStructuredImport(engine, {
    path: dir, noEmbed: true, fresh: true, jsonOutput: true,
  }, {
    runtime: {
      signal: new AbortController().signal,
      beforeFile: async () => { throw new Error('资源保护：磁盘空间不足，已停止导入。'); },
      onFile: async progress => { seen.push(String(progress.path)); },
    },
  })).rejects.toThrow('磁盘空间不足');
  expect(seen).toEqual([]);
  expect(await engine.getPage('disk-a')).toBeNull();
  expect(await engine.getPage('disk-b')).toBeNull();
}, 60000);

test('任务列表不传输断点原文，展示与完整记录一致，详情仍能续跑',async()=>{
  const {toRun}=await import('../src/product/tasks/run-presentation');
  const queue=new MinionQueue(engine);
  const body='a'.repeat(874320);
  const job=await queue.add('history-proof',{kind:'dream_full',trigger:'manual',relations:{proof:true},gitResults:{one:{status:'ok'}},task:{type:'dream',input:{preset:'full',checkpoint:{quickSync:body}}}},{queue:'history-proof'});
  const [full]=await queue.getJobs({queue:'history-proof'});
  const [summary]=await queue.getJobs({queue:'history-proof',taskSummary:true});
  expect(toRun(summary)).toEqual(toRun(full));
  const bytes=(value:unknown)=>Buffer.byteLength(JSON.stringify(value));
  expect(bytes(summary)).toBeLessThan(bytes(full)/100);
  expect((await queue.getJob(job.id))?.data).toEqual(full.data);
  console.log('HISTORY_BYTES',bytes(full),bytes(summary));
});
