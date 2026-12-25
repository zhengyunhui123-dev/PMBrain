import { ambientQueryTopics, conflictsWithProject } from './ambient-topics.ts';
import { gateWritebackTurn, normalizeTurnText } from './writeback-gate.ts';

const doNotSave = /(?:^|[。！？；，,.!?;]\s*)(?:(?:请)?(?:不要|别)(?:把.{0,15})?(?:记住|记下|保存|写入记忆)|(?:请)?(?:本轮|这段|这次|以上)(?:不用|不必|不要)(?:记|保存)|(?:please )?(?:do not|don't) (?:save|remember|store)\b)/iu;
const oneOffRequest = /^(?:我(?:现在|这次)?需要你|我想让你|我需要(?:你)?(?:几句|一段|一份|一版).{0,18}(?:反馈|说明|回复|总结)|(?:用户|提问者|对方)(?:需要|想要|要求)(?:你|助手|几句|一段|一份|一版|我)|(?:the user|the requester) (?:needs?|wants?|asks?)(?:\b))/iu;
const durableCue = /以后|今后|从今|每次|每周|每月|每天|总是|一律|默认|长期|固定|约定|规则|always|from now on|by default/iu;
const relativeTime = /(?:今天|明天|后天|今晚|本周|这周|下周|本月|这个月|下个月|下月|这几天|最近几天|目前在|正在出差|\btoday\b|\btomorrow\b|\btonight\b|\b(?:this|next) (?:week|month)\b)/iu;
const temporaryState = /(?:要开|要去|将开|计划去|预计去|要汇报|出差|有(?:个|一场)?会|会议|开会|行程|请假|心情|不舒服|生病|发烧|在.{1,18}(?:办公|住|旅游)|\b(?:travel(?:ing)?|meeting|vacation|sick|visiting)\b)/iu;
const completed = /(?:已经(?:完成|通过|提交|发布|签署|验收|结束)|已(?:完成|通过|提交|发布|签署|验收|结束|开完)|首次完成|\b(?:completed|finished|launched|signed)\b)/iu;

export function isAmbientMemoryNoise(text: string) {
  const value = normalizeTurnText(text).replace(/^[“"'‘]+/u, '');
  if (oneOffRequest.test(value) && !durableCue.test(value)) return true;
  if (/^(?:(?:主要|目前|现在|这次)?(?:还是|就是|主要是|主要还是)在|(?:这个|那个|该)方案(?:中|里|里面)|方案(?:中|里|里面)(?:有|包含))/u.test(value)) return true;
  return false;
}

export function gateAmbientMemoryTurn(text: unknown, opts: { minChars?: number; maxChars?: number; maxBytes?: number } = {}) {
  if (typeof text === 'string') {
    const value = normalizeTurnText(text);
    if (doNotSave.test(value)) return { ok: false, reason: 'operational_request' } as const;
    if (oneOffRequest.test(value) && !durableCue.test(value) && !/[。！？\n].*\S|[，,；;]\s*(?:我已|我们已|我不|我通常|项目已|.{2,16}项目已)/u.test(text)) {
      return { ok: false, reason: 'operational_request' } as const;
    }
  }
  return gateWritebackTurn(text, { minChars: 4, ...opts, excludeOperationalRequests: true });
}

export function isShortLivedMemory(text: string, evidence?: string) {
  if (!temporaryState.test(text) || completed.test(text) || durableCue.test(text)) return false;
  return relativeTime.test(text) || !!evidence && relativeTime.test(evidence) && temporaryState.test(evidence)
    && !completed.test(evidence) && !durableCue.test(evidence);
}

const relativeDays = [/今天|今晚|\btoday\b|\btonight\b/iu, /明天|\btomorrow\b/iu, /后天/u];

export function ambientDayDeadline(text: string, capturedAt: Date) {
  const days = relativeDays.findLastIndex(day => day.test(text)) + 1;
  if (!days) return undefined;
  const deadline = new Date(capturedAt);
  deadline.setHours(0, 0, 0, 0);
  deadline.setDate(deadline.getDate() + days);
  return deadline;
}

function amounts(text: string) {
  return Array.from(text.normalize('NFKC').matchAll(/([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(亿元|万元|元|%)/gu), ([, value, unit]) => {
    const [whole, fraction = ''] = value.replaceAll(',', '').split('.');
    const shift = unit === '亿元' ? 8 : unit === '万元' ? 4 : 0;
    const integer = BigInt(whole + fraction.slice(0, shift).padEnd(shift, '0'));
    const remainder = fraction.slice(shift).replace(/0+$/, '');
    const sign = integer === 0n && remainder && whole.startsWith('-') ? '-' : '';
    return (unit === '%' ? '%' : '元') + sign + integer + '.' + remainder;
  });
}

function projectEvidence(fact: string, evidence: string): string | undefined {
  if (!evidence.includes('项目') || !fact.includes('项目')) return evidence;
  const projects = (text: string) => ambientQueryTopics(text).filter(topic => topic.startsWith('项目') || topic.endsWith('项目'));
  const mentioned = projects(evidence);
  if (conflictsWithProject(mentioned, fact)) return;
  if (mentioned.length < 2) return evidence;
  const targets = projects(fact);
  if (targets.length !== 1) return evidence;
  const spans: string[] = [];
  let start: number | undefined;
  for (const clause of evidence.matchAll(/(?:[^，。！？；;!?,]|,(?=\d))+/gu)) {
    if (!clause[0].includes('项目')) continue;
    const names = projects(clause[0]);
    if (!names.length) continue;
    if (start !== undefined) spans.push(evidence.slice(start, clause.index).trim());
    const shared = /(?:均|都|共同)(?:已|未|按|计划|预计|将)/u.test(clause[0]);
    start = names.includes(targets[0]) && (names.length === 1 || shared) ? clause.index : undefined;
  }
  if (start !== undefined) spans.push(evidence.slice(start).trim());
  return spans.find(span => span.includes(fact)) ?? (spans.length === 1 ? spans[0] : undefined);
}

function contradicts(fact: string, evidence: string): boolean {
  if (relativeDays.some(day => day.test(evidence)) && relativeDays.some(day => day.test(fact) && !day.test(evidence))) return true;
  const given = amounts(evidence);
  const claimed = amounts(fact);
  if (given.length && claimed.some(amount => !given.includes(amount))) return true;
  if (!given.length && claimed.length && /(?:预算|金额|价格|比例|增速).{0,8}(?:未定|待定|未确定|未确认|尚不明确)/u.test(evidence)) return true;
  for (const [, before, after] of evidence.matchAll(/(?:未能|没有|未|待|暂缓|取消|(?:计划|预计|拟于|拟在|拟|准备)[^，,。；;！？]{0,12}?)(?:完成|通过|正式)?(验收|上线|交付|签署|发布|审批|立项|采纳|确认|提交|通过|完成)|(验收|审批|立项)(?:尚未通过|未通过|失败|待定|延期)/gu)) {
    const action = before ?? after;
    const done = new RegExp('(?:已经|已|正式)(?:完成|通过)?' + action + '|' + action + '(?:已经|已)?(?:通过|完成|成功)', 'u');
    if (done.test(fact) && !done.test(evidence)) return true;
  }
  return false;
}

export function supportedAmbientEvidence(fact: string, evidence: string): string | undefined {
  if (fact === evidence) return evidence;
  const scoped = projectEvidence(fact, evidence);
  return scoped && !contradicts(fact, scoped) ? scoped : undefined;
}

export function conflictsWithEvidence(fact: string, evidence: string): boolean {
  return supportedAmbientEvidence(fact, evidence) === undefined;
}
