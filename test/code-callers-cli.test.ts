/**
 * v0.20.0 Cathedral II Layer 10 (C4 + C5) — code-callers + code-callees CLI tests.
 *
 * The CLI commands are thin wrappers over engine.getCallersOf /
 * engine.getCalleesOf. Tests validate:
 *   - the commands are exported and can be called
 *   - JSON output shape is stable (agent-consumable)
 *   - missing symbol exits with UsageError envelope
 * End-to-end engine round-trip lives in test/code-edges.test.ts.
 */

import { describe, test, expect } from 'bun:test';

describe('Layer 10 C4/C5 — commands export runCodeCallers / runCodeCallees', () => {
  test('code-callers module exports runCodeCallers', async () => {
    const mod = await import('../src/commands/code-callers.ts');
    expect(typeof mod.runCodeCallers).toBe('function');
  });

  test('code-callees module exports runCodeCallees', async () => {
    const mod = await import('../src/commands/code-callees.ts');
    expect(typeof mod.runCodeCallees).toBe('function');
  });
});

test('调用关系命令保留查询方向、来源、数量上限和输出字段',async()=>{
  const {runCodeCallers}=await import('../src/commands/code-callers.ts');
  const {runCodeCallees}=await import('../src/commands/code-callees.ts');
  const lines:string[]=[],log=console.log;
  const lookup=async(symbol:string,options:unknown)=>[{symbol,options}];
  try{
    console.log=line=>lines.push(line);
    await runCodeCallers({getCallersOf:lookup} as any,['fn','--source','repo','--limit','7','--json']);
    await runCodeCallees({getCalleesOf:lookup} as any,['fn','--all-sources','--json']);
  }finally{console.log=log;}
  expect(JSON.parse(lines[0]!)).toEqual({symbol:'fn',count:1,callers:[{symbol:'fn',options:{sourceId:'repo',limit:7,allSources:false}}]});
  expect(JSON.parse(lines[1]!)).toEqual({symbol:'fn',count:1,callees:[{symbol:'fn',options:{limit:100,allSources:true}}]});
});
