import { describe, expect, test } from 'bun:test';
import { buildAmbientWritebackSection } from '../src/core/facts/writeback-instructions.ts';
import { PMBRAIN_MCP_INSTRUCTIONS, buildMcpInstructions } from '../src/mcp/instructions.ts';

const BASE_OPTS = {
  mode: 'salient' as const,
  transientTtl: '3d',
  visibility: 'world' as const,
  extractFactsAvailable: true,
};

describe('MCP 长期记忆合同', () => {
  test('关闭时只返回基础合同', () => {
    expect(buildMcpInstructions()).toBe(PMBRAIN_MCP_INSTRUCTIONS);
    expect(buildMcpInstructions({ writeback: null })).toBe(PMBRAIN_MCP_INSTRUCTIONS);
  });

  test('重要内容只记偏好决定承诺，不记每一句事实', () => {
    const s = buildAmbientWritebackSection(BASE_OPTS);
    expect(s).toContain('mode: salient');
    expect(s).toContain('preferences, corrections, decisions, commitments, relationships');
    expect(s).not.toContain('every direct factual statement');
    expect(s).toContain('Write silently');
    expect(s).toContain('ONE claim per call');
  });

  test('全部事实更积极，但仍排除寒暄凭证和推测', () => {
    const s = buildAmbientWritebackSection({ ...BASE_OPTS, mode: 'all' });
    expect(s).toContain('minor direct statements');
    expect(s).toContain('one-off task requests');
    expect(s).toContain('ambient: true');
    expect(s).toContain('Never store your own inference');
  });

  test('临时记忆把 TTL 写进合同', () => {
    expect(buildAmbientWritebackSection({ ...BASE_OPTS, transientTtl: '12h' })).toContain('ttl: "12h"');
  });

  test('合同不超过 15 行', () => {
    expect(buildAmbientWritebackSection(BASE_OPTS).split('\n').length).toBeLessThanOrEqual(15);
  });

  test('开启后先告诉宿主准确写入工具，再保留基础合同', () => {
    const out = buildMcpInstructions({ writeback: BASE_OPTS });
    expect(out.slice(0, 512)).toContain('For explicit saves, use remember');
    expect(out.slice(0, 512)).toContain('extract_facts with ambient: true');
    expect(out.slice(0, 512)).toContain('not facts_add');
    expect(out).toContain(PMBRAIN_MCP_INSTRUCTIONS);
    expect(out).toContain('Ambient memory writeback');
  });
});
