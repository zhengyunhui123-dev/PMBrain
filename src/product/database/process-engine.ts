import { taskKeywordSearch, taskKeywordBatch } from '../../core/search/pglite-keyword.ts';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { BrainEngine, ReservedConnection } from '../../core/engine.ts';
import type { EngineConfig } from '../../core/types.ts';
import { DatabaseAlreadyOwnedError, PgliteOpenError, PgliteProbeError, PgliteLockMetadataError, PglitePermissionError } from '../../core/pglite-errors.ts';
import { databaseDeadline } from './active-deadline.ts';
import { databasePriority } from './priority.ts';
import { databaseRequestContext } from './request-context.ts';
import { withDeadline } from '../deadline.ts';
import { createHash } from 'node:crypto';
import { databaseOccupancy, databaseRequestIsWrite, sqlPreview, type DatabaseObservation } from '../../../shared/database-occupancy.ts';

type RequestObservation = DatabaseObservation & { generation: number; onComplete?: (value:{waitedMs:number;write:boolean})=>void; write?:boolean; sqlFingerprint?: string; chunkWrite?: { slug: string; sourceId: string; chunks: number } };

type Reply = { id: number; event?: 'started'; value?: unknown; error?: { name: string; message: string; properties: Record<string, unknown> } };
type Owner = { send: (value: unknown) => void; kill: () => void; exited: Promise<unknown> };

function transferable(value: unknown): unknown {
  if (value instanceof AbortSignal || typeof value === 'function') return undefined;
  if (Array.isArray(value)) return value.map(transferable);
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, transferable(child)]));
  return value;
}

export class WorkerPgliteEngine {
  readonly kind = 'pglite';
  private owner: Owner | null = null;
  private sequence = 0;
  private generation = 0;
  private config?: EngineConfig;
  private recovering: Promise<void> | null = null;
  private failure: Error | null = null;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; dispose: () => void; start: () => void; observation: RequestObservation }>();
  private holding = new Map<number, RequestObservation>();
  private recent: RequestObservation[] = [];

  constructor() { return this.proxy(); }

  private proxy(scope?: number, generation?: number): this {
    return new Proxy(this, { has: (target, property) => ['transaction', 'withReservedConnection', 'getPage', 'db'].includes(String(property)) || Reflect.has(target, property), get: (target, property) => {
      if (['kind', 'connect', 'disconnect', 'interruptAndRecover', 'inspectRequests', 'inspectOccupancy'].includes(String(property))) {
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      if (['then', '_db', '_sql'].includes(String(property))) return undefined;
      if (property === 'searchKeywordBatch' && scope === undefined) return (queries:string[],opts?:Parameters<BrainEngine['searchKeyword']>[1])=>{
        const ownerGeneration=target.generation;
        return taskKeywordBatch(<T>(sql:string,params:unknown[])=>
          target.rpc('executeRaw',[sql,params],undefined,ownerGeneration) as Promise<T[]>,queries,opts);
      };
      if (property === 'searchKeyword' && scope === undefined) return (query: string, opts?: Parameters<BrainEngine['searchKeyword']>[1]) => {
        if (!databaseRequestContext()) return target.rpc('searchKeyword', [query, opts]);
        const ownerGeneration = target.generation;
        return taskKeywordSearch(<T>(sql: string, params: unknown[]) =>
          target.rpc('executeRaw', [sql, params], undefined, ownerGeneration) as Promise<T[]>, query, opts);
      };
      if (property === 'db') return {
        query: (sql: string, params?: unknown[]) => target.rpc('@db.query', [sql, params], scope, generation),
        transaction: async (fn: (db: unknown) => Promise<unknown>) => target.scoped('transaction', async child => fn((child as any).db), scope, generation),
      };
      if (property === 'transaction' || property === 'withReservedConnection') return (fn: (engine: BrainEngine | ReservedConnection) => Promise<unknown>) => target.scoped(String(property), fn, scope, generation);
      return (...args: unknown[]) => target.rpc(String(property), args, scope, generation);
    } });
  }

  private rejectAsPromise(error: unknown): Promise<never> {
    const promise = Promise.reject(error);
    void promise.catch(() => {});
    return promise;
  }

  private rpc(method: string, args: unknown[], scope?: number, generation?: number, lifecycle = false): Promise<unknown> {
    if (generation !== undefined && generation !== this.generation) return this.rejectAsPromise(new Error('数据库执行已中断，旧事务已关闭'));
    if (!lifecycle && this.recovering) return this.rejectAsPromise(new Error('数据库正在停止并恢复，请等待恢复完成'));
    if (!this.owner) return this.rejectAsPromise(this.failure ?? new Error('PGLite not connected. Call connect() first.'));
    const context = databaseRequestContext();
    const rollback = method === '@scope.close' && args[0] === false;
    if (!rollback && context?.signal.aborted) return this.rejectAsPromise(context.signal.reason ?? new Error('任务已停止'));
    const id = ++this.sequence;
    const promise = new Promise((resolve, reject) => {
      const owner = this.owner!;
      const cancel = () => { try { owner.send({ type: 'cancel', id }); } catch {} };
      let timer: (() => void) | undefined;
      const dispose = () => { timer?.(); context?.signal.removeEventListener('abort', cancel); };
      const preview = method === 'executeRaw' || method === '@db.query' ? sqlPreview(String(args[0] ?? '')) : undefined;
      const observation: RequestObservation = { id, taskId: context?.taskId, method, scope, generation: this.generation, enqueuedAt: Date.now(),
        onComplete:context?.onComplete,write:databaseRequestIsWrite(method,preview),
        ...(context?.stage ? { stage: context.stage } : {}), ...(context?.file ? { file: context.file } : {}), ...(preview ? { sqlPreview: preview } : {}),
        chunkWrite: method === 'upsertChunks' ? { slug: String(args[0]), sourceId: String((args[2] as { sourceId?: string } | undefined)?.sourceId ?? 'default'), chunks: Array.isArray(args[1]) ? args[1].length : 0 } : undefined,
        sqlFingerprint: preview ? createHash('sha256').update(String(args[0])).digest('hex') : undefined };
      const start = () => {
        if (!context || rollback || timer !== undefined) return;
        timer = databaseDeadline(context.timeoutMs ?? 60000, () => {
          cancel();
          console.error('[database request timeout]', JSON.stringify(this.inspectOccupancy()));
          context.onTimeout(new Error(`数据库请求超时：${method}，${context.timeoutMs ?? 60000} 毫秒内未完成`));
        });
      };
      this.pending.set(id, { resolve, reject, dispose, observation, start });
      try {
        owner.send({ id, method, args: args.map(transferable), scope, priority: databasePriority(),
          taskId: context?.taskId, token: context?.token, generation: this.generation, enqueuedAt: Date.now() });
        if (context && !rollback) {
          context.signal.addEventListener('abort', cancel, { once: true });
          if (context.signal.aborted) cancel();
        }
      } catch (error) { this.pending.delete(id); dispose(); reject(error); }
    });
    void promise.catch(() => {});
    return promise;
  }

  private scoped(method: string, fn: (engine: BrainEngine | ReservedConnection) => Promise<unknown>, parent?: number, generation = this.generation): Promise<unknown> {
    const operation = this.runScoped(method, fn, parent, generation);
    void operation.catch(() => {});
    return operation;
  }

  private async runScoped(method: string, fn: (engine: BrainEngine | ReservedConnection) => Promise<unknown>, parent?: number, generation = this.generation): Promise<unknown> {
    const scope = await this.rpc(`@${method}.open`, [], parent, generation) as number;
    try {
      databaseRequestContext()?.signal.throwIfAborted();
      const value = await fn(this.proxy(scope, generation) as unknown as BrainEngine);
      databaseRequestContext()?.signal.throwIfAborted();
      await this.rpc('@scope.close', [true], scope, generation);
      return value;
    } catch (error) {
      await this.rpc('@scope.close', [false], scope, generation).catch(() => {});
      throw error;
    }
  }

  private remember(observation: RequestObservation): void {
    const {onComplete,...completed}=observation;
    onComplete?.({waitedMs:Math.max(0,(observation.startedAt??observation.finishedAt??Date.now())-observation.enqueuedAt),write:observation.write===true});
    this.recent.push(completed);
    if (this.recent.length > 40) this.recent.splice(0, this.recent.length - 40);
  }

  private finishHeld(scope: number | undefined): void {
    if (scope == null) return;
    const held = this.holding.get(scope);
    if (!held) return;
    this.holding.delete(scope);
    this.remember({ ...held, finishedAt: Date.now() });
  }

  private rejectPending(error: Error): void {
    for (const request of this.pending.values()) { request.dispose(); request.reject(error); }
    this.pending.clear();
    const finishedAt = Date.now();
    for (const held of this.holding.values()) this.remember({ ...held, finishedAt });
    this.holding.clear();
  }

  private accept(reply: Reply): void {
    const request = this.pending.get(reply.id);
    if(reply.event==='started'){if(request){request.observation.startedAt=Date.now();request.start();}return;}
    if (request && !reply.error && request.observation.scope == null && request.observation.method.endsWith('.open') && typeof reply.value === 'number') {
      request.observation.startedAt ??= Date.now();
      this.holding.set(reply.value, request.observation);
      this.pending.delete(reply.id);
      request.dispose();
      request.resolve(reply.value);
      return;
    }
    if (request) {
      this.remember({ ...request.observation, finishedAt: Date.now() });
      if (request.observation.method === '@scope.close') this.finishHeld(request.observation.scope);
    }
    this.pending.delete(reply.id);
    request?.dispose();
    if (!reply.error) { request?.resolve(reply.value); return; }
    const { name, message, properties } = reply.error;
    const error = name === 'DatabaseAlreadyOwnedError' ? new DatabaseAlreadyOwnedError({ ...properties, message } as ConstructorParameters<typeof DatabaseAlreadyOwnedError>[0])
      : name === 'PgliteOpenError' ? new PgliteOpenError(message, properties)
      : name === 'PgliteProbeError' ? new PgliteProbeError(message, properties)
      : name === 'PglitePermissionError' ? new PglitePermissionError(message, properties.databasePath as string | null)
      : name === 'PgliteLockMetadataError' ? new PgliteLockMetadataError(String(properties.lockPath), message)
      : new Error(message);
    Object.assign(error, properties, { name });
    request?.reject(error);
  }

  inspectRequests() { return [...this.pending.values()].map(request=>({...request.observation})); }
  inspectOccupancy() { return databaseOccupancy([...this.pending.values()].map(request => request.observation).concat([...this.holding.values()]), this.recent, Date.now()); }

  private spawnOwner(recovery = false): void {
    const compiled = /\/(?:~BUN|\$bunfs)\//.test(decodeURIComponent(import.meta.url));
    const path = compiled ? undefined : fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './database-worker.ts' : './database-worker.js', import.meta.url));
    const generation = ++this.generation;
    const env = { ...process.env, PMBRAIN_DB_OWNER: '1',...(recovery?{PMBRAIN_PGLITE_WAL_REPAIR:'off'}:{}) };
    const accept = (reply: unknown) => { if (generation === this.generation) this.accept(reply as Reply); };
    let owner: Owner;
    if (typeof Bun !== 'undefined') {
      const child = Bun.spawn(path ? [process.execPath, path] : [process.execPath], {
        env, ipc: accept, serialization: 'advanced', stdin: 'ignore', stdout: 'ignore', stderr: 'inherit', windowsHide: true,
      });
      owner = { send: value => child.send(value), kill: () => child.kill('SIGKILL'), exited: child.exited };
    } else {
      const child = fork(path!, [], { env, serialization: 'advanced', stdio: ['ignore','ignore','inherit','ipc'], windowsHide: true } as import('node:child_process').ForkOptions & {windowsHide:boolean});
      child.on('message', accept);
      owner = { send: value => { child.send(value as any); }, kill: () => { child.kill('SIGKILL'); }, exited: new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve); }) };
    }
    this.owner = owner;
    void owner.exited.then(code => {
      if (this.owner !== owner) return;
      this.owner = null;
      this.failure = new Error(`数据库执行进程已退出（${code}）`);
      this.rejectPending(this.failure);
    });
  }

  async connect(config: EngineConfig): Promise<void> {
    if (this.recovering) await this.recovering;
    this.config = { ...config };
    this.failure = null;
    if (!this.owner) this.spawnOwner();
    await this.rpc('connect', [config], undefined, undefined, true);
  }

  async interruptAndRecover(): Promise<void> {
    if (this.recovering) return this.recovering;
    if (!this.config?.database_path) throw new Error('内存数据库不能中断后恢复，请使用持久数据库');
    const config = this.config;
    this.recovering = (async () => {
      const owner = this.owner;
      this.owner = null;
      ++this.generation;
      this.rejectPending(new Error('数据库执行已中断，未提交事务已取消'));
      if (owner) { owner.kill(); await withDeadline(owner.exited, 5000, '数据库执行进程未在 5 秒内退出'); }
      this.spawnOwner(true);
      try {
        await withDeadline((async () => {
          await this.rpc('connect', [config], undefined, undefined, true);
          await this.rpc('executeRaw', ['SELECT 1'], undefined, undefined, true);
        })(), 30000, '原生打开和检查数据库未在 30 秒内完成');
      }
      catch (error) {
        const failed = this.owner as Owner|null;
        this.owner = null;
        if (failed) { failed.kill(); await withDeadline(failed.exited, 5000, '数据库执行进程未在 5 秒内退出'); }
        this.failure = new Error(`数据库恢复失败：${error instanceof Error ? error.message : String(error)}`);
        this.rejectPending(this.failure);
        throw this.failure;
      }
    })().finally(() => { this.recovering = null; });
    return this.recovering;
  }

  async disconnect(): Promise<void> {
    if (this.recovering) await this.recovering.catch(() => {});
    const owner = this.owner;
    if (!owner) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([this.rpc('disconnect', [], undefined, undefined, true), new Promise<void>(resolve => { timer=setTimeout(resolve, 3000); })]); }
    finally {
      clearTimeout(timer);
      this.owner = null;
      ++this.generation;
      this.rejectPending(new Error('数据库连接已关闭'));
      owner.kill();
      await withDeadline(owner.exited, 5000, '数据库执行进程未在 5 秒内退出');
    }
  }
}
