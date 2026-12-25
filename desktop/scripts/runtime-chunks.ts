import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function verifyRuntimeChunks(directory: string): number {
  const entries = ['pmbrain-sidecar.js', 'database-worker.js', 'task-worker.js'];
  const files = new Set(entries);
  for (const name of files) {
    const content = readFileSync(join(directory, name), 'utf8');
    if (!content.trim()) throw new Error(`Empty runtime module: ${name}`);
    const references = content.matchAll(/["']\.\/(pmbrain-chunk-[\w-]+\.js)["']/g);
    for (const ref of references) files.add(ref[1]!);
  }
  if (files.size === entries.length) throw new Error('No shared runtime modules found');
  return files.size - entries.length;
}
