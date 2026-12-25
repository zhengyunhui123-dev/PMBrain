import type { BrainEngine } from '../core/engine.ts';
import { errorFor, serializeError } from '../core/errors.ts';
import { resolveDefaultSource, SourceResolutionError } from '../core/sources-ops.ts';

function parseFlag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

function shouldEmitJson(args: string[]): boolean {
  if (args.includes('--json')) return true;
  if (args.includes('--no-json')) return false;
  return !process.stdout.isTTY;
}

export async function runCodeEdges(engine: BrainEngine, args: string[], direction: 'callers' | 'callees'): Promise<void> {
  const sym = args.find(a => !a.startsWith('--'));
  if (!sym) {
    const err = errorFor({
      class: 'UsageError',
      code: `code_${direction}_requires_symbol`,
      message: `code-${direction} requires a symbol name`,
      hint: `gbrain code-${direction} <symbol> [--source S | --all-sources] [--limit N] [--json]`,
    });
    if (shouldEmitJson(args)) {
      console.log(JSON.stringify({ error: err.envelope }));
    } else {
      console.error(err.message);
    }
    process.exit(2);
  }
  const limit = parseInt(parseFlag(args, '--limit') || '100', 10);
  const allSources = args.includes('--all-sources');
  let sourceId = parseFlag(args, '--source');

  // v0.34 W0b: when neither --source nor --all-sources is set, resolve
  // to the brain's only source. Multi-source brains require an explicit
  // choice — no more silent cross-source default.
  if (!allSources && !sourceId) {
    try {
      sourceId = await resolveDefaultSource(engine);
    } catch (e: unknown) {
      if (e instanceof SourceResolutionError) {
        const env = errorFor({
          class: 'UsageError',
          code: e.code,
          message: e.message,
          hint: 'pass --source <id> for one source, or --all-sources to search every source',
        }).envelope;
        if (shouldEmitJson(args)) {
          console.log(JSON.stringify({ error: env }));
        } else {
          console.error(e.message);
        }
        process.exit(2);
      }
      throw e;
    }
  }

  try {
    const query = direction === 'callers' ? 'getCallersOf' : 'getCalleesOf';
    const edges = await engine[query](sym, {
      limit,
      allSources,
      sourceId: sourceId ?? undefined,
    });

    if (shouldEmitJson(args)) {
      console.log(JSON.stringify({ symbol: sym, count: edges.length, [direction]: edges }, null, 2));
    } else if (edges.length === 0) {
      console.log(`No ${direction} found for "${sym}".`);
    } else {
      console.log(`${edges.length} ${direction.slice(0, -1)}(s) for "${sym}":`);
      for (const e of edges) {
        const res = e.resolved ? 'resolved' : 'unresolved';
        console.log(`  ${e.from_symbol_qualified}  → ${e.to_symbol_qualified}  [${res}]`);
      }
    }
  } catch (e: unknown) {
    const env = serializeError(e);
    if (shouldEmitJson(args)) {
      console.log(JSON.stringify({ error: env }));
    } else {
      console.error(`code-${direction} failed: ${env.message}`);
    }
    process.exit(1);
  }
}
