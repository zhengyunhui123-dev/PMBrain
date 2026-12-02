import { existsSync, readdirSync, lstatSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { configDir, loadConfigFileOnly } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import { runAmbientWriteback } from './ambient-writeback.ts';
import { resolveWritebackConfig } from './writeback-config.ts';
import { normalizeTurnText, turnHash24 } from './writeback-gate.ts';
import { gateAmbientMemoryTurn } from './ambient-policy.ts';
import { parseWritebackFileName } from './writeback-bank.ts';
import { isAvailable } from '../ai/gateway.ts';
import { refreshLegacyWritebackInstructions } from '../bootstrap/writeback-agents.ts';
import { FactsExtractionOutputError } from './extract.ts';

const running=new WeakSet<BrainEngine>();

export async function harvestWritebackBank(engine: BrainEngine, opts: { dir?: string; signal?: AbortSignal; pipeline?: typeof runAmbientWriteback } = {}) {
  if(running.has(engine))return;
  running.add(engine);
  try {
    const wb=await resolveWritebackConfig(engine,loadConfigFileOnly(),{gate:true});
    if(!wb.enabled||!isAvailable('chat'))return;
    const dir=opts.dir??join(configDir(),'writeback-corpus');
    if(!existsSync(dir))return;
    const pending = readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const turn = entry.isFile() ? parseWritebackFileName(entry.name) : null;
      if (!turn) return [];
      const path = join(dir, entry.name);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size > 8193) return [];
      return [{ path, turn, capturedAt: turn.capturedAt ?? stat.mtimeMs }];
    }).sort((a, b) => a.capturedAt - b.capturedAt || a.path.localeCompare(b.path));
    const sourceStates = new Map<string, boolean>();
    let processed = 0;
    for (const { path, turn, capturedAt } of pending) {
      if (processed >= 20) break;
      if(opts.signal?.aborted)break;
      const { sourceId, sessionId, hash } = turn;
      if (!sourceStates.has(sourceId)) {
        sourceStates.set(sourceId, (await engine.executeRaw('SELECT id FROM sources WHERE id=$1 AND archived=false', [sourceId])).length > 0);
      }
      if (!sourceStates.get(sourceId)) continue;
      const text=readFileSync(path,'utf8');
      if (hash !== turnHash24(normalizeTurnText(text))) continue;
      const gated = gateAmbientMemoryTurn(text);
      const canWrite=async()=>!opts.signal?.aborted&&(await resolveWritebackConfig(engine,loadConfigFileOnly(),{gate:true})).enabled;
      if(!await canWrite())break;
      const signal=opts.signal?AbortSignal.any([opts.signal,AbortSignal.timeout(120000)]):AbortSignal.timeout(120000);
      processed++;
      if (gated.ok) {
        try {
          const result = await (opts.pipeline ?? runAmbientWriteback)(engine, {
            text: gated.normalized, sourceId, sessionId, provenance: 'PMBrain 外部会话 / Hook',
            validFrom: new Date(capturedAt), signal,
          });
          if ('skipped' in result && result.skipped === 'source_or_policy_changed') continue;
        } catch (error) {
          if (!(error instanceof FactsExtractionOutputError)) throw error;
          console.error(`[memory_writeback] turn ${hash}: ${error.message}`);
          continue;
        }
      }
      if(await canWrite())renameSync(path,`${path}.done`);
    }
  } finally {running.delete(engine);}
}

export function startWritebackHarvester(engine: BrainEngine) {
  const abort=new AbortController();
  const tick=()=>void harvestWritebackBank(engine,{signal:abort.signal}).catch(e=>console.error(`[memory_writeback] ${e instanceof Error?e.message:String(e)}`));
  void resolveWritebackConfig(engine, loadConfigFileOnly()).then(cfg => {
    if (abort.signal.aborted || !cfg.enabled) return;
    for (const issue of refreshLegacyWritebackInstructions({ mode: cfg.mode, ttl: cfg.transient_ttl, visibility: cfg.visibility })) {
      console.error(`[memory_writeback] ${issue}`);
    }
  }).catch(error => console.error(`[memory_writeback] ${error instanceof Error ? error.message : String(error)}`));
  const timer=setInterval(tick,15000);timer.unref?.();
  tick();
  return ()=>{clearInterval(timer);abort.abort();};
}
