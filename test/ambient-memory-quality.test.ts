import { expect, test } from 'bun:test';
import { gateWritebackTurn } from '../src/core/facts/writeback-gate';
import { conflictsWithEvidence, gateAmbientMemoryTurn, isAmbientMemoryNoise, isShortLivedMemory } from '../src/core/facts/ambient-policy';

test('自动采集入口过滤本轮交付、私密声明和问句，保留混合回合中的长期约定', () => {
  const request = '我需要你写几句反馈，说明目前项目进展和问题。';
  expect(gateWritebackTurn(request).ok).toBe(true);
  expect(gateAmbientMemoryTurn(request).ok).toBe(false);
  expect(gateAmbientMemoryTurn('请不要记住这段，我本周在南昌出差。').ok).toBe(false);
  expect(gateAmbientMemoryTurn('我不喝咖啡，有其他饮品推荐吗？').ok).toBe(true);
  expect(gateAmbientMemoryTurn('以后客户周报先写关键结论，请查一下这周进度。').ok).toBe(true);
  expect(gateAmbientMemoryTurn('请给北斗项目写一份方案，并说明具体进展。').ok).toBe(false);
});

test('模型把请求包装成承诺或把上下文残句包装成想法时仍拦截', () => {
  for (const text of ['用户需要几句反馈，说明进展', '主要还是在功能点上面补', '方案中有五个智能体', 'The user wants a short project update']) {
    expect(isAmbientMemoryNoise(text)).toBe(true);
  }
  for (const text of ['北斗项目初稿包含五项功能，尚未评审', '我每周五给团队发进度', '设计组建议降价，负责人尚未采纳']) {
    expect(isAmbientMemoryNoise(text)).toBe(false);
  }
});

test('漏标的短期日程过期，已发生的里程碑及稳定作息保留', () => {
  expect(isShortLivedMemory('今天下午要开统筹会汇报进度')).toBe(true);
  expect(isShortLivedMemory('本周在南昌出差')).toBe(true);
  expect(isShortLivedMemory('已经决定明天下午开会')).toBe(true);
  expect(isShortLivedMemory('今天已完成北斗项目首次验收')).toBe(false);
  expect(isShortLivedMemory('以后每周五安排一次项目复盘')).toBe(false);
});

test('同一金额的不同写法保留，比例、正负、验收结论和项目不能被改写', () => {
  expect(conflictsWithEvidence('桥梁项目金额1200.50万元', '桥梁项目金额为0.12005亿元')).toBe(false);
  expect(conflictsWithEvidence('桥梁项目金额1200.50万元', '桥梁项目金额为12005000元')).toBe(false);
  expect(conflictsWithEvidence('增长5%', '本月增长-5%')).toBe(true);
  expect(conflictsWithEvidence('增速为2.5%', '增速是２．５０％')).toBe(false);
  expect(conflictsWithEvidence('海星项目已通过验收', '海星项目尚未验收')).toBe(true);
  expect(conflictsWithEvidence('海星项目验收已通过', '海星项目尚未验收')).toBe(true);
  expect(conflictsWithEvidence('海星项目已完成联调', '海星项目尚未验收，已经完成联调')).toBe(false);
  expect(conflictsWithEvidence('海星项目已上线', '海星项目原计划上线，目前已经上线')).toBe(false);
  expect(conflictsWithEvidence('海星项目已上线', '海星项目计划上线')).toBe(true);
  expect(conflictsWithEvidence('海星项目预计上线', '海星项目计划上线')).toBe(false);
  expect(conflictsWithEvidence('青山项目已验收', '白云项目已验收')).toBe(true);
});
