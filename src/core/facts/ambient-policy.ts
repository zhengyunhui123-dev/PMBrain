import { ambientQueryTopics, conflictsWithProject } from './ambient-recall.ts';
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

export function isShortLivedMemory(text: string) {
  return relativeTime.test(text) && temporaryState.test(text) && !completed.test(text) && !durableCue.test(text);
}

export function ambientDayDeadline(text: string, capturedAt: Date) {
  const days = /后天/u.test(text) ? 3 : /明天|\btomorrow\b/iu.test(text) ? 2 : /今天|今晚|\btoday\b|\btonight\b/iu.test(text) ? 1 : 0;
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

export function conflictsWithEvidence(fact: string, evidence: string): boolean {
  if (fact === evidence) return false;
  if (conflictsWithProject(ambientQueryTopics(evidence), fact)) return true;
  const given = amounts(evidence);
  if (given.length && amounts(fact).some(amount => !given.includes(amount))) return true;
  for (const [, before, after] of evidence.matchAll(/(?:未能|没有|未|待|计划|拟|暂缓|取消)(?:完成|通过|正式)?(验收|上线|交付|签署|发布|审批|立项|采纳|确认|提交|通过|完成)|(验收|审批|立项)(?:未通过|失败|待定|延期)/gu)) {
    const action = before ?? after;
    const done = new RegExp('(?:已经|已|正式)(?:完成|通过)?' + action + '|' + action + '(?:已经|已)?(?:通过|完成|成功)', 'u');
    if (done.test(fact) && !done.test(evidence)) return true;
  }
  return false;
}
