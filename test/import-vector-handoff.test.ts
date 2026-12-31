import { expect, test } from 'bun:test';
import { selectImportVectorBatch } from '../src/product/tasks/import-vector-handoff.ts';

test('稀疏回执按有效页面分批，续跑位置按所有文件计算', () => {
  const skip = { vectorize: false, slug: 'no-embed' };
  const records = Array.from({ length: 300 }, () => skip);
  const slugs = Array.from({ length: 17 }, (_, i) => 'page-' + i);
  for (const slug of slugs) {
    const page = { vectorize: true, slug };
    records.push(page, page, { vectorize: true, slug: 'other:page' }, skip);
  }
  const first = selectImportVectorBatch(records, 0);
  expect(first).toEqual({ offset: 0, next: 364, finished: false, slugs: slugs.slice(0, 16) });
  expect(selectImportVectorBatch(records, first.next)).toEqual({
    offset: 364, next: records.length, finished: true, slugs: slugs.slice(16),
  });
  expect(selectImportVectorBatch(records.slice(0, 300), 0)).toEqual({ offset: 0, next: 300, finished: true, slugs: [] });
});
