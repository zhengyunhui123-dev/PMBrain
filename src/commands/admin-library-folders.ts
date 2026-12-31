import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { loadConfig } from '../core/config.ts';
import { addSource } from '../core/sources-ops.ts';
import { fetchSource, loadAllSources, parseSourceConfig } from '../core/sources-load.ts';
import { isSyncable, pruneDir } from '../core/sync.ts';
import { deriveSourceIdFromPath } from './natural-lang/api.ts';
import { adminKnowledgeViewFilter } from './admin-knowledge-view.ts';
import { collectSyncableFiles } from './import.ts';
import { libraryExcludedPaths, libraryFolderSyncOptions, libraryPath } from '../core/pmbrain-adapters/library-folder-policy.ts';
import type { BrainPageRow } from '../../shared/contracts/brain.ts';
import { PRODUCT_TASK_QUEUE, type ProductTaskRuntime } from '../product/tasks/runtime.ts';
import { loadSyncFailures } from '../core/sync-failure-ledger.ts';
import { isMissingSyncPath } from '../core/sync-file-runtime.ts';

async function libraryFileStat(path: string) {
  try { return await lstat(path); }
  catch (error) { if (isMissingSyncPath(error)) return null; throw error; }
}

export async function connectLibraryFolder(engine: BrainEngine, path: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error('请选择本机文件夹，或填写绝对路径。');
  const root = await realpath(path);
  if (!(await lstat(root)).isDirectory() || resolve(root, '..') === root || root.split(/[\\/]/).some(name => /^[.](?:pmbrain|gbrain|git)$/i.test(name))) {
    throw new Error('请选择存放资料的文件夹。');
  }
  return engine.transaction(async tx => {
    await tx.executeRaw("SELECT pg_advisory_xact_lock(hashtext('pmbrain_library_connect'))");
    for (const entry of await loadAllSources(tx, { includeArchived: true })) {
      if (!entry.local_path) continue;
      const existing = await realpath(entry.local_path).catch(() => null);
      if (!existing || existing === root) continue;
      const between = [relative(root, existing), relative(existing, root)];
      if (between.some(path => !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`))) {
        throw new Error(`该目录与已登记的数据源「${entry.name}」重叠。请选择另一个文件夹。`);
      }
    }
    const source = await addSource(tx, { id: deriveSourceIdFromPath(root), localPath: root, name: basename(root), federated: true });
    const [current] = await tx.executeRaw<{ config: unknown; archived: boolean }>('SELECT config, archived FROM sources WHERE id = $1 FOR UPDATE', [source.id]);
    const config = parseSourceConfig(current?.config);
    if (current?.archived) throw new Error('该文件夹已归档，请在数据源管理中恢复。');
    if (config.remote_url || config.kind === 'google' || config.syncEnabled === false) throw new Error('该目录已有独立的同步配置，请在数据源管理中查看。');
    await tx.executeRaw('UPDATE sources SET config = $2::text::jsonb WHERE id = $1', [source.id, JSON.stringify({ ...config, library_auto_sync: true })]);
    return source.id;
  });
}

const libraryNameOrder = new Intl.Collator('zh-CN', { numeric: true });

async function resolveLibraryDirectory(engine: BrainEngine, sourceId: string, parent: string) {
  const source = await fetchSource(engine, sourceId);
  if (!source?.local_path || source.archived) throw new Error('资料文件夹已不可用。');
  const parts = parent ? parent.split('/') : [];
  if (parts.some(part => !part || part === '..' || /[\\:\0]/.test(part) || !pruneDir(part))) throw new Error('资料目录路径无效。');
  if (!(await lstat(source.local_path)).isDirectory()) throw new Error('资料文件夹已不可用。');
  const root = await realpath(source.local_path);
  let directory = root;
  for (const part of parts) {
    directory = join(directory, part);
    const info = await lstat(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('资料目录路径无效。');
  }
  directory = await realpath(directory);
  const relativePath = relative(root, directory);
  if (isAbsolute(relativePath) || relativePath === '..' || relativePath.startsWith(`..${sep}`)) throw new Error('资料目录路径无效。');
  return { source, directory };
}

export async function readLibraryChildren(engine: BrainEngine, sourceId: string, parent: string) {
  const { directory } = await resolveLibraryDirectory(engine, sourceId, parent);
  const entries = await readdir(directory, { withFileTypes: true });
  return { folders: entries.filter(entry => entry.isDirectory() && pruneDir(entry.name)).map(entry => entry.name).sort(libraryNameOrder.compare) };
}

export async function readLibraryFolder(engine: BrainEngine, sourceId: string, parent: string, query: string, page: number, limit: number, compact = false) {
  const { source, directory } = await resolveLibraryDirectory(engine, sourceId, parent);
  const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => libraryNameOrder.compare(a.name, b.name));
  const folders = entries.filter(entry => entry.isDirectory() && pruneDir(entry.name)).map(entry => entry.name);
  const search = query.toLowerCase();
  const names = entries.filter(entry => entry.isFile() && !entry.name.startsWith('.') && entry.name.toLowerCase().includes(search)).map(entry => entry.name);
  const pages = Math.max(1, Math.ceil(names.length / limit));
  page = Math.min(page, pages);
  const visible = names.slice((page - 1) * limit, page * limit);
  const paths = visible.map(name => parent ? `${parent}/${name}` : name);
  const params: Array<string | number | string[]> = [sourceId, paths];
  const viewParams: (string | number)[] = [];
  const view = adminKnowledgeViewFilter('materials', viewParams)!.replace(/\$(\d+)/g, (_, index) => `$${Number(index) + params.length}`);
  const rows = paths.length ? await engine.executeRaw<BrainPageRow & { file_path: string }>(`
    SELECT p.id, p.slug, p.title, p.source_id, p.type, p.updated_at::text, p.deleted_at::text,
           ${compact ? "NULL AS frontmatter, ''" : 'p.frontmatter, LEFT(p.compiled_truth, 8000)'} AS preview, 0 AS tag_count,
           counts.chunk_count, counts.embedded_chunks, replace(p.source_path, chr(92), '/') AS file_path
    FROM pages p CROSS JOIN LATERAL (
      SELECT COUNT(*)::int AS chunk_count, COUNT(embedding)::int AS embedded_chunks
      FROM content_chunks WHERE page_id = p.id
    ) counts
    WHERE p.source_id = $1 AND replace(p.source_path, chr(92), '/') = ANY($2::text[]) AND ${view}
    ORDER BY p.deleted_at NULLS FIRST, p.updated_at DESC, p.id DESC`, [...params, ...viewParams]) : [];
  const byPath = new Map<string, BrainPageRow>();
  for (const { file_path, ...row } of rows) if (!byPath.has(file_path)) byPath.set(file_path, row);
  const config = parseSourceConfig(source.config);
  const excluded = new Set(libraryExcludedPaths(config));
  const auto = config.library_auto_sync === true && config.syncEnabled !== false;
  const [lastRun] = auto ? await engine.executeRaw<{ status: string }>(`SELECT status FROM minion_jobs
    WHERE queue = $1 AND data->'task'->>'type' = 'sync' AND data->'task'->'input'->>'sourceId' = $2
    ORDER BY id DESC LIMIT 1`, [PRODUCT_TASK_QUEUE, sourceId]) : [];
  const state = lastRun?.status;
  const syncStatus = state === 'active' || state === 'waiting-children' ? 'running'
    : state === 'waiting' || state === 'delayed' ? 'queued'
    : state === 'failed' || state === 'dead' || state === 'cancelled' ? 'incomplete' : 'idle';
  const failures = new Map(auto && syncStatus !== 'queued' && syncStatus !== 'running' && paths.length
    ? loadSyncFailures().filter(failure => failure.source_id === sourceId).map(failure => [libraryPath(failure.path), failure.error]) : []);
  const syncOptions = libraryFolderSyncOptions(config, auto ? await engine.getConfig('sync.exclude') : null);
  const files = await Promise.all(visible.map(async (name, index) => {
    const path = paths[index];
    const row = byPath.get(path);
    if (row?.deleted_at || excluded.has(path)) return { name, status: 'removed' as const, row: null };
    if (auto && isSyncable(path, syncOptions)) {
      const error = failures.get(path);
      if (error) return { name, status: 'failed' as const, row: row ?? null, error };
      if (!row) return { name, status: 'waiting' as const, row: null };
      const file = await libraryFileStat(join(directory, name));
      if (file?.isFile() && Math.floor(Math.max(file.mtimeMs, file.ctimeMs)) > Date.parse(row.updated_at)) {
        return { name, status: 'updating' as const, row };
      }
    }
    return row ? { name, status: 'imported' as const, row } : { name, status: 'local' as const, row: null };
  }));
  return { folders, auto, syncStatus, lastSyncAt: source.last_sync_at ? new Date(source.last_sync_at).toISOString() : null,
    total: names.length, page, pages, limit, files };
}

async function updateMaterialExclusion(engine: BrainEngine, sourceId: string, added: string[], removed: string[] = []) {
  const [source] = await engine.executeRaw<{ config: unknown }>('SELECT config FROM sources WHERE id = $1 FOR UPDATE', [sourceId]);
  if (!source || (!added.length && !removed.length)) return;
  const previous = libraryExcludedPaths(source.config);
  const paths = new Set(previous);
  added.forEach(path => paths.add(libraryPath(path)));
  removed.forEach(path => paths.delete(libraryPath(path)));
  if (paths.size === previous.length && previous.every(path => paths.has(path))) return;
  const config = { ...parseSourceConfig(source.config), library_excluded_paths: [...paths] };
  await engine.executeRaw('UPDATE sources SET config = $2::text::jsonb WHERE id = $1', [sourceId, JSON.stringify(config)]);
}

export async function trashLibraryMaterials(engine: BrainEngine, items: Array<{ sourceId: string; slug: string }>) {
  const groups = new Map<string, Set<string>>();
  for (const { sourceId, slug } of items) {
    if (!groups.has(sourceId)) groups.set(sourceId, new Set());
    groups.get(sourceId)!.add(slug);
  }
  return engine.transaction(async tx => {
    let count = 0;
    for (const sourceId of [...groups.keys()].sort()) {
      const slugs = [...groups.get(sourceId)!];
      const params: Array<string | number | string[]> = [sourceId, slugs];
      const viewParams: (string | number)[] = [];
      const view = adminKnowledgeViewFilter('materials', viewParams)!.replace(/\$(\d+)/g, (_, index) => `$${Number(index) + params.length}`);
      const rows = await tx.executeRaw<{ source_path: string | null }>(`SELECT p.source_path FROM pages p
        JOIN sources s ON s.id = p.source_id AND s.archived = false
        WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND ${view}`, [...params, ...viewParams]);
      if (rows.length !== slugs.length) throw new Error('部分资料已发生变化，请刷新列表后重试。');
      count += (await tx.softDeletePages(slugs, { sourceId })).length;
      await updateMaterialExclusion(tx, sourceId, rows.flatMap(row => row.source_path ? [row.source_path] : []));
    }
    return { count };
  });
}

export async function restoreLibraryMaterialPath(engine: BrainEngine, sourceId: string, slug: string) {
  const [page] = await engine.executeRaw<{ source_path: string | null }>('SELECT source_path FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, slug]);
  if (page?.source_path) await updateMaterialExclusion(engine, sourceId, [], [page.source_path]);
}

export function createLibraryFolderScheduler(engine: BrainEngine, tasks: ProductTaskRuntime) {
  const last = new Map<string, { fingerprint: string; runId: string; submitted: number; embeddingConfigured: boolean }>();
  let checking = false;
  return async () => {
    if (checking || tasks.canScheduleLibrarySync?.()===false) return;
    checking = true;
    try {
      const storedExclusions = await engine.getConfig('sync.exclude');
      const embeddingConfigured = Boolean(loadConfig()?.embedding_model?.trim());
      for (const source of await loadAllSources(engine)) {
        const config = parseSourceConfig(source.config);
        if (!source.local_path || config.library_auto_sync !== true || config.syncEnabled === false) continue;
        try {
          const previous = last.get(source.id);
          const run = previous ? await tasks.getRun(previous.runId) : null;
          if (run?.status === 'running' || run?.status === 'queued') continue;
          const root = source.local_path;
          if (!(await lstat(root)).isDirectory()) throw new Error('资料文件夹已不可用。');
          const hash = createHash('sha256');
          const syncOptions = libraryFolderSyncOptions(config, storedExclusions);
          const paths = collectSyncableFiles(root, { ...syncOptions, strict: true, ignoreMissingEntries: true });
          let eligible = 0;
          for (const path of paths) {
            const relativePath = libraryPath(relative(root, path));
            if (!isSyncable(relativePath, syncOptions)) continue;
            const file = await libraryFileStat(path);
            if (!file?.isFile()) continue;
            eligible++;
            hash.update(JSON.stringify([relativePath, file.size, file.mtimeMs, file.ctimeMs]));
          }
          const fingerprint = hash.digest('hex');
          if (previous?.fingerprint === fingerprint && (previous.embeddingConfigured || !embeddingConfigured)
            && (run?.status === 'completed' || Date.now() - previous.submitted < 300_000)) continue;
          if (eligible === 0) continue;
          if(tasks.canScheduleLibrarySync?.()===false)return;
          const next = await tasks.submitSync(source.id);
          last.set(source.id, { fingerprint, runId: next.id, submitted: Date.now(), embeddingConfigured });
        } catch (error) {
          console.error('[library folder sync]', source.id, error instanceof Error ? error.message : error);
        }
      }
    } finally {
      checking = false;
    }
  };
}
