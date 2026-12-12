import type { BrainEngine, FactRow } from '../engine.ts';
import { privateProvenanceFilterFragment } from '../search/private-visibility.ts';

export const ACTIVE_FACT_SQL = 'f.expired_at IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())';
export const USEFUL_FACT_SQL = `NOT (f.source IN ('Claude Stop Hook / ambient writeback', 'mcp:extract_facts')
  AND (
    (f.notability = 'low' AND f.kind <> 'preference'
      AND (nullif(f.entity_slug, '') IS NULL OR f.entity_slug ~ '[-.](xlsx|xls|docx|pdf|pptx|csv)$'))
    OR f.fact ~ '^(用户需要|提问者需要|主要还是在|方案中有|方案里有)'
    OR (f.valid_until IS NULL AND f.fact ~ '^(今天|明天|后天|今晚|本周|这周|下周).*(要开|要去|出差|开会|要汇报|有一场会)')
  ))`;
export const CONSOLIDATABLE_FACT_SQL = `${USEFUL_FACT_SQL} AND
  (f.valid_until IS NULL OR (f.source NOT LIKE 'PMBrain 知识助手 / %' AND f.source NOT LIKE 'PMBrain 外部会话 / %'))`;

const generic = new Set(['这个', '那个', '我们', '我的', '什么', '怎么', '如何', '是否', '情况', '项目', '进展', '最近', '目前', '现在', '记忆', 'the', 'what', 'with', 'have', 'about', 'project', 'status', 'current']);
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const namedScope = /^(项目|工程|试点|系统|平台)$/u;
const genericScope = /^(这|那|该|本|其|新|旧|各|此|某|一个|一个新|当前|目前|现有|相关|什么|哪些|哪个|我们|整个|所属|负责|关于|其他|上述|最近|所有|试点|建设|项目|所有的|查看|了解|继续|总结|核对|切换)$/u;

function queryTerms(query: string): { words: string[]; anchors: string[] } {
  const words: string[] = [];
  const anchors: string[] = [];
  let singles = '';
  let previous = '';
  const normalized = query.toLowerCase();
  for (const segment of segmenter.segment(normalized)) {
    if (/^\p{Script=Han}$/u.test(segment.segment)) {
      singles += segment.segment;
      continue;
    }
    if (singles) {
      if (singles.length >= 2) words.push(singles);
      previous = singles;
    }
    singles = '';
    if (namedScope.test(segment.segment) && previous.length >= 2 && !genericScope.test(previous) && !generic.has(previous)) {
      anchors.push(previous + segment.segment);
    }
    if (segment.isWordLike && segment.segment.length >= 2) words.push(segment.segment);
    if (segment.isWordLike) previous = segment.segment;
    else if (segment.segment.trim()) previous = '';
  }
  if (singles.length >= 2) words.push(singles);
  for (const match of normalized.matchAll(/项目[甲乙丙丁a-z0-9]+/gu)) anchors.push(match[0]);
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
    const name = anchor.replace(/(?:项目|工程|试点|系统|平台)$/u, '');
    return !!name && normalized.includes(name);
  });
}

export function ambientQueryTopics(query: string): string[] {
  return queryTerms(query).anchors;
}

export async function findAmbientFacts(engine: BrainEngine, input: {
  sourceId: string;
  query?: string;
  entities?: string[];
  sessionId?: string | null;
  visibility?: 'world' | 'private';
  limit?: number;
}): Promise<FactRow[]> {
  const query = input.query?.trim().slice(0, 240) ?? '';
  const { words, anchors } = queryTerms(query);
  const entities = input.entities?.filter(Boolean).slice(0, 8) ?? [];
  if (!words.length && !entities.length && !input.sessionId) return [];
  return engine.executeRaw<FactRow>(
    `SELECT f.* FROM facts f JOIN sources s ON s.id=f.source_id AND s.archived=false
     CROSS JOIN LATERAL (SELECT
       (CASE WHEN f.entity_slug=ANY($3::text[]) THEN 12 ELSE 0 END
        + CASE WHEN $2::text<>'' AND strpos(lower(f.fact),lower($2))>0 THEN 8 ELSE 0 END
        + CASE WHEN f.source_session=$6::text THEN 5 ELSE 0 END
        + (SELECT count(*) FROM unnest($4::text[]) AS term(value) WHERE strpos(lower(f.fact),term.value)>0)) AS score) matches
     WHERE f.source_id=$1 AND ($5::text IS NULL OR f.visibility=$5) AND ${ACTIVE_FACT_SQL}
       AND ${USEFUL_FACT_SQL} AND f.source IS DISTINCT FROM 'cli:extract-conversation-facts:terminal' AND matches.score>0
       AND ($5::text IS DISTINCT FROM 'world' OR ${privateProvenanceFilterFragment('f')})
       AND (cardinality($8::text[])=0
         OR EXISTS (SELECT 1 FROM unnest($8::text[]) AS anchor(value) WHERE strpos(lower(f.fact),anchor.value)>0)
         OR (f.entity_slug=ANY($3::text[]) AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id
           AND p.slug=f.entity_slug AND p.deleted_at IS NULL
           AND EXISTS (SELECT 1 FROM unnest($8::text[]) AS anchor(value) WHERE strpos(lower(p.title),anchor.value)>0))))
     ORDER BY matches.score DESC, f.valid_from DESC, f.id DESC LIMIT $7`,
    [input.sourceId, query, entities, words, input.visibility ?? null, input.sessionId ?? null, input.limit ?? 16, anchors],
  );
}
