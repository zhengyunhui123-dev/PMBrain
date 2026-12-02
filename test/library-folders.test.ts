import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { connectLibraryFolder, readLibraryChildren, readLibraryFolder, restoreLibraryMaterialPath, trashLibraryMaterials } from '../src/commands/admin-library-folders.ts';
import { getAdminBrainBrowse, listAdminBrainPages } from '../src/commands/admin-console.ts';

async function exerciseLibraryFolders(engine: BrainEngine) {
  const root = await mkdtemp(join(tmpdir(), 'pmbrain-library-test-'));
  try {
    await mkdir(join(root, '项目甲'));
    await writeFile(join(root, '项目甲', '纪要.md'), '# 纪要');
    await writeFile(join(root, '项目甲', '扫描.pdf'), 'PDF');
    await writeFile(join(root, '项目甲', '导图.xmind'), 'local only');
    await writeFile(join(root, '项目甲', '图.png'), 'image');
    const sourceId = await connectLibraryFolder(engine, root);
    expect(await connectLibraryFolder(engine, root)).toBe(sourceId);
    const overlap = await connectLibraryFolder(engine, join(root, '项目甲')).catch(error => String(error));
    expect(overlap).toContain('重叠');
    expect(await readLibraryFolder(engine, sourceId, '', '', 1, 10)).toMatchObject({ folders: ['项目甲'], auto: true });
    expect(await readLibraryChildren(engine, sourceId, '')).toEqual({ folders: ['项目甲'] });
    expect(await readLibraryChildren(engine, sourceId, '项目甲')).toEqual({ folders: [] });
    expect((await getAdminBrainBrowse(engine)).sources.find(source => source.id === sourceId)?.name).toBe(basename(root));
    const outside = await readLibraryFolder(engine, sourceId, '../', '', 1, 10).catch(error => String(error));
    expect(outside).toContain('资料目录路径无效');
    await engine.executeRaw(`INSERT INTO pages (source_id, slug, title, type, compiled_truth, source_path)
      VALUES ($1, $2, '纪要', 'note', '隔离资料', $3), ('default', $2, '其他数据源', 'note', '隔离对照', NULL)`, [sourceId, '项目甲/纪要', '项目甲/纪要.md']);
    const before = await readLibraryFolder(engine, sourceId, '项目甲', '', 1, 10);
    expect(before.files.find(f => f.name === '纪要.md')?.status).toBe('imported');
    expect(before.files.find(f => f.name === '纪要.md')?.row?.preview).toBe('隔离资料');
    const compact = await readLibraryFolder(engine, sourceId, '项目甲', '', 1, 10, true);
    expect(compact.files.find(f => f.name === '纪要.md')).toMatchObject({ status: 'imported', row: { preview: '', frontmatter: null } });
    const pages = await listAdminBrainPages(engine, { source: sourceId, view: 'materials', compact: true });
    expect(pages).toMatchObject({ total: 1, rows: [{ title: '纪要', preview: '隔离资料', frontmatter: null, chunk_count: 0 }] });
    expect((await listAdminBrainPages(engine, { source: sourceId, view: 'materials', embedded: 'yes' })).total).toBe(0);
    expect(before.files.find(f => f.name === '扫描.pdf')?.status).toBe('waiting');
    expect(before.files.find(f => f.name === '图.png')?.status).toBe('waiting');
    expect(before.files.find(f => f.name === '导图.xmind')?.status).toBe('local');
    await engine.setConfig('sync.exclude', '项目甲/扫描.pdf');
    expect((await readLibraryFolder(engine, sourceId, '项目甲', '', 1, 10)).files.find(f => f.name === '扫描.pdf')?.status).toBe('local');
    await engine.setConfig('sync.exclude', '');
    const task = JSON.stringify({ task: { type: 'sync', input: { sourceId } } });
    const [job] = await engine.executeRaw<{ id: number }>(`INSERT INTO minion_jobs (name, queue, status, data)
      VALUES ('test-only', 'pmbrain-product', 'waiting', $1::text::jsonb) RETURNING id`, [task]);
    expect((await readLibraryFolder(engine, sourceId, '', '', 1, 10)).syncStatus).toBe('queued');
    await engine.executeRaw('UPDATE minion_jobs SET status = $1 WHERE id = $2', ['active', job.id]);
    expect((await readLibraryFolder(engine, sourceId, '', '', 1, 10)).syncStatus).toBe('running');
    await engine.executeRaw('UPDATE minion_jobs SET status = $1 WHERE id = $2', ['failed', job.id]);
    expect((await readLibraryFolder(engine, sourceId, '', '', 1, 10)).syncStatus).toBe('incomplete');
    const badBatch = await trashLibraryMaterials(engine, [{sourceId, slug:'missing'}, {sourceId, slug:'项目甲/纪要'}]).catch(error => String(error));
    expect(badBatch).toContain('发生变化');
    expect(await engine.getPage('项目甲/纪要', {sourceId})).not.toBeNull();
    await trashLibraryMaterials(engine, [{sourceId, slug:'项目甲/纪要'}]);
    expect(await engine.getPage('项目甲/纪要', {sourceId})).toBeNull();
    expect(await engine.getPage('项目甲/纪要', {sourceId:'default'})).not.toBeNull();
    expect(await readFile(join(root,'项目甲','纪要.md'), 'utf8')).toBe('# 纪要');
    expect((await readLibraryFolder(engine, sourceId, '项目甲', '', 1, 10)).files.find(f => f.name === '纪要.md')?.status).toBe('removed');
    await engine.restorePage('项目甲/纪要', { sourceId });
    await engine.transaction(tx => restoreLibraryMaterialPath(tx, sourceId, '项目甲/纪要'));
    expect((await readLibraryFolder(engine, sourceId, '项目甲', '', 1, 10)).files.find(f => f.name === '纪要.md')?.status).toBe('imported');
  } finally {
    await rm(root, {recursive:true, force:true});
  }
}

describe('PGLite 资料目录', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);
  afterAll(async () => { await engine.disconnect(); });

  test('连接目录、读取子目录、按数据源移出资料并保留原件', async () => {
    await exerciseLibraryFolders(engine);
  }, 60_000);
});

const testPostgresUrl = process.env.PMBRAIN_LIBRARY_TEST_POSTGRES_URL;
if (testPostgresUrl) {
  test('PostgreSQL 连接目录、读取子目录、按数据源移出资料并保留原件', async () => {
    assertSafeE2eDatabaseUrl(testPostgresUrl);
    const engine = new PostgresEngine();
    try {
      await engine.connect({ database_url: testPostgresUrl, poolSize: 2 });
      await engine.initSchema();
      await exerciseLibraryFolders(engine);
    } finally {
      await engine.disconnect();
    }
  }, 60_000);
}

