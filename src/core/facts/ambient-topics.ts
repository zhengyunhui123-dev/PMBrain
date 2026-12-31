const generic = new Set(['这个', '那个', '我们', '我的', '什么', '怎么', '如何', '是否', '情况', '项目', '进展', '最近', '目前', '现在', '记忆', 'the', 'what', 'with', 'have', 'about', 'project', 'status', 'current']);
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const namedScope = /^(项目|工程|试点|系统|平台)$/u;
const genericScope = /^(这|那|该|本|其|新|旧|各|此|某|一个|一个新|当前|目前|现有|相关|什么|哪些|哪个|我们|整个|所属|负责|关于|其他|上述|最近|所有|试点|建设|项目|所有的|查看|了解|继续|总结|核对|切换|请问|一下|查询|比较|对比|两个|分别)$/u;

const code = /^(?:[a-z0-9]+(?:[-_][a-z0-9]+)*|[甲乙丙丁])$/u;

export function projectCodePattern(topic: string): string | undefined {
  if (topic.startsWith('项目') && code.test(topic.slice(2))) return '项目\\s*' + topic.slice(2) + '(?![a-z0-9_-])';
  if (topic.endsWith('项目') && code.test(topic.slice(0, -2))) return '(^|[^a-z0-9_-])' + topic.slice(0, -2) + '\\s*项目';
}

export function queryTerms(query: string): { words: string[]; anchors: string[] } {
  const words: string[] = [];
  const anchors: string[] = [];
  let singles = '';
  let previous = '';
  const normalized = query.toLowerCase();
  const coded = new Map<number, string>();
  for (const match of normalized.matchAll(/项目\s*([a-z0-9]+(?:[-_][a-z0-9]+)*|[甲乙丙丁])/gu)) {
    if (/^\d+$/u.test(match[1]) && /^(?:年|月|日|号楼|万|亿|元|%|％|人|个|份|次|天|周|个月)/u.test(normalized.slice(match.index + match[0].length))) continue;
    coded.set(match.index, '项目' + match[1]);
  }
  for (const match of normalized.matchAll(/([a-z0-9]+(?:[-_][a-z0-9]+)*|[甲乙丙丁])\s*项目/gu)) {
    const index = match.index + match[0].length - 2;
    if (!coded.has(index)) coded.set(index, match[1] + '项目');
  }
  for (const segment of segmenter.segment(normalized)) {
    if (/^\p{Script=Han}$/u.test(segment.segment)) {
      singles += segment.segment;
      continue;
    }
    if (singles) {
      if (singles.length >= 2) words.push(singles);
      previous = singles.replace(/^(?:请查|请看|查查|的|和|与|及)(?=.{2})/u, '');
    }
    singles = '';
    const identifier = coded.get(segment.index);
    if (identifier) anchors.push(identifier);
    else if (namedScope.test(segment.segment) && previous.length >= 2 && !genericScope.test(previous) && !generic.has(previous)) {
      anchors.push(previous + segment.segment);
    }
    if (segment.isWordLike && segment.segment.length >= 2) words.push(segment.segment);
    if (segment.isWordLike) previous = segment.segment;
    else if (segment.segment.trim()) previous = '';
  }
  if (singles.length >= 2) words.push(singles);
  for (const identifier of coded.values()) anchors.push(identifier);
  return { words: [...new Set(words.filter(word => !generic.has(word)))].slice(0, 8), anchors: [...new Set(anchors)].slice(0, 4) };
}

export function conflictsWithProject(topics: readonly string[], text: string): boolean {
  const projects = topics.filter(topic => topic.endsWith('项目') || topic.startsWith('项目'));
  if (!projects.length || !text.includes('项目')) return false;
  const mentioned = queryTerms(text).anchors.filter(topic => topic.endsWith('项目') || topic.startsWith('项目'));
  return mentioned.length > 0 && !mentioned.some(topic => projects.includes(topic));
}

export function ambientTopicMatches(query: string, title: string): boolean {
  const { anchors } = queryTerms(query);
  const normalized = title.toLowerCase();
  return anchors.length === 0 || anchors.some(anchor => {
    const pattern = projectCodePattern(anchor);
    if (pattern) {
      if (normalized.includes('项目')) return new RegExp(pattern, 'u').test(normalized);
      const identifier = anchor.replace(/^项目|项目$/u, '');
      return new RegExp('(^|[^a-z0-9_-])' + identifier + '(?![a-z0-9_-])', 'u').test(normalized);
    }
    const name = anchor.replace(/(?:项目|工程|试点|系统|平台)$/u, '');
    return !!name && normalized.includes(name);
  });
}

export function ambientQueryTopics(query: string): string[] {
  return queryTerms(query).anchors;
}
