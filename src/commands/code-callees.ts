import type { BrainEngine } from '../core/engine.ts';
import { runCodeEdges } from './code-edges-cli.ts';

export function runCodeCallees(engine: BrainEngine, args: string[]): Promise<void> {
  return runCodeEdges(engine, args, 'callees');
}
