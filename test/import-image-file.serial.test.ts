// Phase 8 (D1-D3 + cherry-2 + cherry-3 + Sec5 + Eng-1C): importImageFile
// + withImportTransaction shared helper. Verifies the core ingest path on
// PGLite without a real Voyage API key (uses noEmbed=true).
//
// Real-API embedding is exercised in test/e2e/voyage-multimodal.test.ts (gated
// VOYAGE_API_KEY) and the dual-engine parity gate lands in Phase 10.

import { describe, expect, test, beforeAll, afterAll, beforeEach } from 'bun:test';
import { mkdtempSync, writeFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importImageFile, isImageFilePath, pLimit, SUPPORTED_IMAGE_EXTS } from '../src/core/import-file.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';

let engine: PGLiteEngine;
let tmpDir: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-img-test-'));
});

afterAll(async () => {
  resetGateway();
  await engine.disconnect();
});

beforeEach(async () => {
  resetGateway();
  configureGateway({ generative_enabled: false, env: {} });
  await resetPgliteState(engine);
});

describe('isImageFilePath / SUPPORTED_IMAGE_EXTS', () => {
  test('recognizes all supported extensions', () => {
    for (const ext of SUPPORTED_IMAGE_EXTS) {
      expect(isImageFilePath(`some/path/foo${ext}`)).toBe(true);
      expect(isImageFilePath(`some/path/FOO${ext.toUpperCase()}`)).toBe(true);
    }
  });

  test('rejects non-image extensions', () => {
    expect(isImageFilePath('readme.md')).toBe(false);
    expect(isImageFilePath('script.ts')).toBe(false);
    expect(isImageFilePath('image_no_ext')).toBe(false);
  });
});

describe('pLimit semaphore (Eng-1C)', () => {
  test('serializes work to the configured concurrency', async () => {
    const limit = pLimit(2);
    const order: string[] = [];
    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

    const tasks = [
      limit(async () => { order.push('A-start'); await sleep(20); order.push('A-end'); }),
      limit(async () => { order.push('B-start'); await sleep(20); order.push('B-end'); }),
      limit(async () => { order.push('C-start'); await sleep(5);  order.push('C-end'); }),
      limit(async () => { order.push('D-start'); await sleep(5);  order.push('D-end'); }),
    ];

    await Promise.all(tasks);

    // First two start before either finishes (concurrency=2). C/D wait.
    expect(order.indexOf('A-start')).toBeLessThan(order.indexOf('C-start'));
    expect(order.indexOf('B-start')).toBeLessThan(order.indexOf('C-start'));
    // All four eventually run.
    expect(order.filter(s => s.endsWith('-end')).length).toBe(4);
  });

  test('propagates rejections without leaving the slot held', async () => {
    const limit = pLimit(1);
    const reject = limit(async () => { throw new Error('boom'); });
    let caught: unknown;
    try { await reject; } catch (e) { caught = e; }
    expect((caught as Error).message).toBe('boom');
    // Slot must release; the next call should run promptly.
    const ok = await limit(async () => 'ok');
    expect(ok).toBe('ok');
  });
});

describe('importImageFile happy path (noEmbed)', () => {
  test('imports a PNG fixture, creates a single image chunk + files row', async () => {
    // Copy the tiny.avif fixture as a stand-in for a generic image; the test
    // runs noEmbed:true so no decode/voyage call fires. Rename to .png so the
    // dispatcher routes correctly without needing actual decode.
    const target = join(tmpDir, 'photo.png');
    copyFileSync('test/fixtures/images/tiny.avif', target);

    const result = await importImageFile(engine, target, 'originals/photos/photo.png', { noEmbed: true });
    expect(result.status).toBe('imported');
    expect(result.chunks).toBe(1);
    expect(result.documentSummary).toMatchObject({
      parser: 'pmbrain-image-ocr-v1',
      images: 1,
      pagesNeedingOcr: 1,
      ocrAttempted: 0,
      ocrSkipped: 1,
    });
    expect(result.documentSummary?.ocrWarnings?.[0]).toContain('未启用');

    const page = await engine.getPage('originals/photos/photo.png');
    expect(page).not.toBeNull();
    expect(page!.type).toBe('image');
    expect((page!.frontmatter as Record<string, unknown>).mime_type).toBe('image/png');

    const file = await engine.getFile('default', 'originals/photos/photo.png');
    expect(file).not.toBeNull();
    expect(file!.filename).toBe('photo.png');
    expect(file!.mime_type).toBe('image/png');
    expect(file!.page_id).toBe(page!.id);

    const chunks = await engine.getChunks('originals/photos/photo.png');
    expect(chunks.length).toBe(1);
    expect((chunks[0] as { chunk_source: string }).chunk_source).toBe('image_asset');
    // chunk_text falls back to filename when OCR is off (default).
    expect(chunks[0].chunk_text).toBe('photo.png');
  });

  test('idempotent on content_hash: re-import same bytes returns skipped', async () => {
    const target = join(tmpDir, 'photo2.png');
    writeFileSync(target, Buffer.from('fake-png-bytes-stable'));

    const r1 = await importImageFile(engine, target, 'photos/photo2.png', { noEmbed: true });
    expect(r1.status).toBe('imported');
    const r2 = await importImageFile(engine, target, 'photos/photo2.png', { noEmbed: true });
    expect(r2.status).toBe('skipped');
  });

  test('stores image pages, chunks and file rows in the requested source', async () => {
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('outputs', 'outputs', '{}'::jsonb)`);
    const target = join(tmpDir, 'source-photo.png');
    writeFileSync(target, Buffer.from('source-scoped-image'));

    const result = await importImageFile(engine, target, 'photos/source-photo.png', {
      noEmbed: true,
      sourceId: 'outputs',
    });

    expect(result.status).toBe('imported');
    expect(await engine.getPage('photos/source-photo.png', { sourceId: 'outputs' })).not.toBeNull();
    expect(await engine.getPage('photos/source-photo.png', { sourceId: 'default' })).toBeNull();
    expect(await engine.getChunks('photos/source-photo.png', { sourceId: 'outputs' })).toHaveLength(1);
    expect(await engine.getFile('outputs', 'photos/source-photo.png')).not.toBeNull();
  });

  test('refuses oversized files (>20MB)', async () => {
    const target = join(tmpDir, 'huge.png');
    // Write a 21MB file. Buffer.alloc is fast.
    writeFileSync(target, Buffer.alloc(21 * 1024 * 1024));
    const result = await importImageFile(engine, target, 'photos/huge.png', { noEmbed: true });
    expect(result.status).toBe('skipped');
    expect(result.error).toMatch(/Image too large/);
  });
});

test('同图识别未成功时保留已确认的文字、时间线、路径和分块',async()=>{
  const target=join(tmpDir,'retry.png');
  copyFileSync('test/fixtures/images/tiny.avif',target);
  const slug='images/retry.png';
  await importImageFile(engine,target,slug,{noEmbed:true,forceOcr:false});
  const page=(await engine.getPage(slug))!;
  await engine.putPage(slug,{type:'image',title:'人工核验',compiled_truth:'已确认图片内容',timeline:'原有时间线',frontmatter:{...page.frontmatter,custom:true},content_hash:page.content_hash});
  await engine.upsertChunks(slug,[{chunk_index:0,chunk_text:'已确认图片内容',chunk_source:'compiled_truth'}]);
  await importImageFile(engine,target,slug,{noEmbed:true,forceOcr:false,forceOcrRefresh:true});
  expect(await engine.getPage(slug)).toMatchObject({compiled_truth:'已确认图片内容',timeline:'原有时间线',title:'人工核验',frontmatter:{custom:true}});
  expect(await engine.executeRaw('SELECT source_path FROM pages WHERE slug=$1',[slug])).toEqual([{source_path:slug}]);
  expect((await engine.getChunks(slug))[0]?.chunk_text).toBe('已确认图片内容');
},60000);
