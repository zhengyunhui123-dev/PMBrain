import type { BrainEngine } from '../../core/engine.ts';
import { resourceProtectionAbortsTask } from './resource-guard.ts';
import type { TaskWorkerMessage, TaskWorkerReply } from './types.ts';
import { createTaskEngineProxy } from './worker-engine-proxy.ts';

type Send = (message: TaskWorkerMessage) => void;
type Waiter = { resolve(value: unknown): void; reject(error: Error): void };

interface SessionOptions {
  ownerJobId?: number;
  ownerToken?: string | null;
  constrained?: boolean;
  backgroundDocumentOcr?: boolean;
}

export class TaskWorkerChannel {
  private sequence = 0;
  private active?: TaskWorkerSession;

  constructor(private readonly post: Send) {}

  start(options: SessionOptions = {}) {
    this.active?.finish();
    this.active = new TaskWorkerSession(this.post, () => ++this.sequence, options);
    return this.active;
  }

  reply(message: TaskWorkerReply) { this.active?.reply(message); }
  cancel(reason: string) { this.active?.cancel(reason); }

  adjust(constrained: boolean) {
    if (this.active) this.active.constrained = constrained;
  }

  finish(session: TaskWorkerSession) {
    session.finish();
    if (this.active === session) this.active = undefined;
  }
}

export class TaskWorkerSession {
  private readonly controller = new AbortController();
  private readonly pending = new Map<number, Waiter>();
  private finished = false;
  readonly signal = this.controller.signal;
  readonly ownerJobId: number | null;
  readonly ownerToken?: string;
  readonly backgroundDocumentOcr: boolean;
  constrained: boolean;
  importFile?: string;

  constructor(private readonly post: Send, private readonly nextId: () => number, options: SessionOptions) {
    this.ownerJobId = Number.isSafeInteger(options.ownerJobId) ? options.ownerJobId! : null;
    this.ownerToken = typeof options.ownerToken === 'string' ? options.ownerToken : undefined;
    this.constrained = options.constrained === true;
    this.backgroundDocumentOcr = options.backgroundDocumentOcr === true;
  }

  readonly send: Send = message => {
    if (!this.finished) this.post(message);
  };

  readonly rpc = (method: string, args: unknown[], scope?: number): Promise<unknown> => {
    this.signal.throwIfAborted();
    const id = this.nextId();
    const file = this.importFile;
    if (file && ['putPage', 'upsertChunks', 'updateChunkEmbedding', 'setPageAliases'].includes(method)) {
      this.send({ type: 'progress', event: { phase: 'import.write', file } });
      if (method === 'putPage') {
        const page = args[1] as { title: string; type: string };
        this.send({ type: 'progress', page: { slug: String(args[0]), title: page.title, type: page.type } });
      }
    }
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.send({ type: 'rpc', id, method, args: args.map(rpcValue), scope });
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  };

  engine(kind: BrainEngine['kind']) {
    return createTaskEngineProxy(kind, this.rpc, this.signal);
  }

  reply(message: TaskWorkerReply) {
    const waiter = this.pending.get(message.id);
    if (!waiter) return;
    this.pending.delete(message.id);
    if (message.error) {
      waiter.reject(new Error(message.error));
      if (resourceProtectionAbortsTask(message.error)) this.cancel(message.error);
    } else {
      waiter.resolve(message.value);
    }
  }

  cancel(reason: string) {
    if (this.signal.aborted) return;
    const error = new Error(reason);
    this.controller.abort(error);
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }

  finish() {
    this.finished = true;
    this.cancel('任务已结束');
  }
}

function rpcValue(value: unknown): unknown {
  if (value instanceof AbortSignal || typeof value === 'function') return undefined;
  if (Array.isArray(value)) return value.map(rpcValue);
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, rpcValue(child)]));
  }
  return value;
}
