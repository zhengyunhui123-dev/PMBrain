import { expect, test } from 'bun:test';
import { ambientQueryTopics, ambientTopicMatches } from '../src/core/facts/ambient-topics';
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

test('多项目对照只使用对应原话，保留同项目的单位换算和进度更新', () => {
  const evidence = '云海项目预算1,200万元，计划周五验收；松林项目预算80万元，已验收。';
  expect(conflictsWithEvidence('云海项目预算12000000元', evidence)).toBe(false);
  expect(conflictsWithEvidence('云海项目预算80万元', evidence)).toBe(true);
  expect(conflictsWithEvidence('松林项目预算80万元', evidence)).toBe(false);
  expect(conflictsWithEvidence('云海项目已验收', evidence)).toBe(true);
  expect(conflictsWithEvidence('松林项目已验收', evidence)).toBe(false);
  expect(conflictsWithEvidence('项目A-01已上线', '项目A-02已上线')).toBe(true);
  expect(conflictsWithEvidence('星海项目已验收', '星海项目验收尚未通过')).toBe(true);
  expect(conflictsWithEvidence('星海项目已验收', '星海项目尚未验收，测试已完成')).toBe(true);
  expect(conflictsWithEvidence('星海项目已验收', '星海项目原计划周五验收，今天已验收')).toBe(false);
  expect(conflictsWithEvidence('星海项目预算80万元', '星海项目预算暂未确定')).toBe(true);
  expect(conflictsWithEvidence('星海项目预算80万元', '星海项目预算八十万元')).toBe(false);
  expect(conflictsWithEvidence('用户明天出差', '我今天去杭州出差')).toBe(true);
  expect(conflictsWithEvidence('用户今天要开会', '我今晚要开会')).toBe(false);
  expect(conflictsWithEvidence('用户明天开会', '我今天确认明天开会')).toBe(false);
});

test('项目编号按完整边界匹配，名称后的年份不改写项目，缩写仍能找到同名指针', () => {
  expect(ambientQueryTopics('星海项目2026年验收')).toEqual(['星海项目']);
  expect(ambientQueryTopics('星海项目80万元的预算')).toEqual(['星海项目']);
  expect(ambientTopicMatches('PMBrain项目进展', 'projects/pmbrain')).toBe(true);
  expect(ambientTopicMatches('K项目进展', 'SK项目')).toBe(false);
  expect(ambientTopicMatches('项目K-2进展', '项目K-21')).toBe(false);
  expect(ambientTopicMatches('项目K-2与项目K-21进展', '项目K-21')).toBe(true);
  expect(conflictsWithEvidence('白云项目已验收', '白云项目和青山项目均已验收')).toBe(false);
});
