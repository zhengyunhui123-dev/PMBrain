import { existsSync, lstatSync, mkdirSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidSourceId } from '../source-id.ts';

export function writebackFileName(sessionId: string, hash24: string, sourceId: string, capturedAt?: number): string {
  const timestamp = capturedAt === undefined ? '' : `.at-${capturedAt}`;
  return `${sessionId}.wb-${hash24}${timestamp}.src-${sourceId}.txt`;
}

export function parseWritebackFileName(fileName: string) {
  const match = /^([a-zA-Z0-9_-]{1,128})\.wb-([a-f0-9]{24})(?:\.at-(\d{1,15}))?\.src-([a-z0-9-]{1,32})\.txt$/.exec(fileName);
  if (!match || !isValidSourceId(match[4])) return null;
  return { sessionId: match[1], hash: match[2], capturedAt: match[3] ? Number(match[3]) : undefined, sourceId: match[4] };
}

export function parseWritebackSourceId(fileName: string): string | null {
  return parseWritebackFileName(fileName)?.sourceId ?? null;
}

export function bankWritebackTurn(opts: {
  dir: string;
  sessionId: string;
  normalizedTurn: string;
  hash24: string;
  sourceId: string | null | undefined;
  capturedAt?: string;
}): { status: 'wb_banked' | 'wb_dup' | 'wb_no_source' | 'wb_empty'; fileName?: string } {
  const sourceId = opts.sourceId?.trim() ?? '';
  if (!sourceId || !isValidSourceId(sourceId)) return { status: 'wb_no_source' };
  if(!/^[a-zA-Z0-9_-]{1,128}$/.test(opts.sessionId)||!/^[a-f0-9]{24}$/.test(opts.hash24))return {status:'wb_empty'};
  const text = opts.normalizedTurn.trim();
  if (!text) return { status: 'wb_empty' };
  mkdirSync(opts.dir, { recursive: true });
  const timestamp = Date.parse(opts.capturedAt ?? '');
  const capturedAt = Number.isSafeInteger(timestamp) && timestamp >= 0 ? timestamp : undefined;
  const fileName = writebackFileName(opts.sessionId, opts.hash24, sourceId, capturedAt);
  const file = join(opts.dir, fileName);
  if (existsSync(file) || existsSync(`${file}.done`)) return { status: 'wb_dup', fileName };
  if (capturedAt !== undefined) {
    const legacy = join(opts.dir, writebackFileName(opts.sessionId, opts.hash24, sourceId));
    for (const name of [legacy, `${legacy}.done`]) {
      const stat = lstatSync(name, { throwIfNoEntry: false });
      if (stat?.isFile() && capturedAt <= stat.mtimeMs + 1000) return { status: 'wb_dup', fileName };
    }
  }
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text + '\n', { encoding: 'utf8',mode:0o600 });
  if (capturedAt !== undefined) utimesSync(tmp, new Date(), new Date(capturedAt));
  renameSync(tmp, file);
  return { status: 'wb_banked', fileName };
}
