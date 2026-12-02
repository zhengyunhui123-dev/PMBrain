import {test,expect} from 'bun:test';
import {mkdtempSync,mkdirSync,writeFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {configureGateway,resetGateway} from '../../src/core/ai/gateway.ts';
import {harvestWritebackBank} from '../../src/core/facts/writeback-harvest.ts';
import {bankWritebackTurn} from '../../src/core/facts/writeback-bank.ts';
import {gateWritebackTurn} from '../../src/core/facts/writeback-gate.ts';
import {withEnv} from '../helpers/with-env.ts';
import { FactsExtractionOutputError } from '../../src/core/facts/extract.ts';

test('收获使用银行 Source 和既有 Pipeline，关闭后不再写入',async()=>{
  const home=mkdtempSync(join(tmpdir(),'pmbrain-harvest-'));
  let mode='salient';let calls=0;
  const engine={getConfig:async(key:string)=>key==='memory.auto_writeback'?mode:null,executeRaw:async(_sql:string,params:unknown[])=>params[0]==='work'?[{id:'work'}]:[]} as any;
  const gated=gateWritebackTurn('以后所有产品评审都先给出可核实的依据。');if(!gated.ok)throw Error('gate');
  configureGateway({chat_model:'ollama:qwen3:4b',env:{}});
  try{
    await withEnv({PMBRAIN_HOME:home},async()=>{
      mkdirSync(join(home,'.pmbrain'));
      writeFileSync(join(home,'.pmbrain','config.json'),JSON.stringify({memory:{auto_writeback:'salient'}}));
      bankWritebackTurn({dir:home,sessionId:'sess',normalizedTurn:gated.normalized,hash24:gated.hash24,sourceId:'work'});
      const pipeline: typeof import('../../src/core/facts/ambient-writeback.ts').runAmbientWriteback = async (_engine, input) => {
        calls++;
        expect(input.sourceId).toBe('work');
        expect(input.provenance).toBe('PMBrain 外部会话 / Hook');
        expect(input.validFrom).toBeInstanceOf(Date);
        return { inserted: 1, duplicate: 0, superseded: 0, fact_ids: [1] };
      };
      await harvestWritebackBank(engine,{dir:home,pipeline});
      await harvestWritebackBank(engine,{dir:home,pipeline});
      expect(calls).toBe(1);expect(readdirSync(home).some(n=>n.endsWith('.done'))).toBe(true);
      expect(bankWritebackTurn({dir:home,sessionId:'sess',normalizedTurn:gated.normalized,hash24:gated.hash24,sourceId:'work'}).status).toBe('wb_dup');
      mode='off';
      bankWritebackTurn({dir:home,sessionId:'other',normalizedTurn:gated.normalized,hash24:gated.hash24,sourceId:'work'});
      await harvestWritebackBank(engine,{dir:home,pipeline});expect(calls).toBe(1);
    });
  }finally{resetGateway();rmSync(home,{recursive:true,force:true});}
});

test('外部续跑按对话顺序处理，处理过的原句在后续回合可重新确认', async () => {
  const home = mkdtempSync(join(tmpdir(), 'pmbrain-harvest-order-'));
  const engine = {
    getConfig: async (key: string) => key === 'memory.auto_writeback' ? 'all' : null,
    executeRaw: async () => [{ id: 'default' }],
  } as any;
  const early = '以后北斗项目周报用中文。';
  const late = '现在把北斗项目周报语言改成英文。';
  function bank(text: string, sessionId: string, capturedAt: string) {
    const gated = gateWritebackTurn(text);
    if (!gated.ok) throw new Error(gated.reason);
    return bankWritebackTurn({ dir: home, sessionId, normalizedTurn: gated.normalized, hash24: gated.hash24, sourceId: 'default', capturedAt });
  }
  configureGateway({ chat_model: 'ollama:qwen3:4b', env: {} });
  try {
    await withEnv({ PMBRAIN_HOME: home }, async () => {
      mkdirSync(join(home, '.pmbrain'));
      writeFileSync(join(home, '.pmbrain', 'config.json'), JSON.stringify({ memory: { auto_writeback: 'all' } }));
      const later = bank(late, 'a-later', '2026-10-03T00:00:00Z');
      const earlier = bank(early, 'z-earlier', '2026-10-01T00:00:00Z');
      const order: string[] = [];
      await harvestWritebackBank(engine, { dir: home, pipeline: async (_, input) => {
        order.push(input.text);
        if (input.text === early) throw new FactsExtractionOutputError('fixture invalid turn JSON');
        return { inserted: 1, duplicate: 0, superseded: 0, fact_ids: [1] };
      } });
      expect(order).toEqual([early, late]);
      expect(readdirSync(home)).toContain(earlier.fileName!);
      expect(readdirSync(home)).toContain(`${later.fileName}.done`);
      await harvestWritebackBank(engine, { dir: home, pipeline: async (_, input) => {
        expect(input.text).toBe(early);
        return { inserted: 1, duplicate: 0, superseded: 0, fact_ids: [1] };
      } });
      expect(bank(early, 'z-earlier', '2026-10-01T00:00:00Z').status).toBe('wb_dup');
      expect(bank(early, 'z-earlier', '2026-10-04T00:00:00Z').status).toBe('wb_banked');
    });
  } finally { resetGateway(); rmSync(home, { recursive: true, force: true }); }
});
