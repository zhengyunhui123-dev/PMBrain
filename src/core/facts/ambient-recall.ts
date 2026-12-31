import type { BrainEngine, FactRow } from '../engine.ts';
import { privateProvenanceFilterFragment } from '../search/private-visibility.ts';
import { projectCodePattern, queryTerms } from './ambient-topics.ts';
export { ambientQueryTopics, ambientTopicMatches, conflictsWithProject } from './ambient-topics.ts';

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
  if (!words.length && !anchors.length && !entities.length && !input.sessionId) return [];
  const codes: string[] = [];
  const names: string[] = [];
  for (const topic of anchors) {
    const pattern = projectCodePattern(topic);
    if (pattern) codes.push(pattern);
    else names.push(topic);
  }
  const matchesTopic = (column: string) => `(EXISTS (SELECT 1 FROM unnest($8::text[]) AS anchor(value)
    WHERE strpos(lower(${column}),anchor.value)>0) OR ($9::text IS NOT NULL AND lower(${column}) ~ $9))`;
  return engine.executeRaw<FactRow>(
    `SELECT f.* FROM facts f JOIN sources s ON s.id=f.source_id AND s.archived=false
     CROSS JOIN LATERAL (SELECT ${matchesTopic('f.fact')} AS direct) topic
     CROSS JOIN LATERAL (SELECT
       (CASE WHEN topic.direct THEN 3 ELSE 0 END
        + CASE WHEN f.entity_slug=ANY($3::text[]) THEN 12 ELSE 0 END
        + CASE WHEN $2::text<>'' AND strpos(lower(f.fact),lower($2))>0 THEN 8 ELSE 0 END
        + CASE WHEN f.source_session=$6::text THEN 5 ELSE 0 END
        + (SELECT count(*) FROM unnest($4::text[]) AS term(value) WHERE strpos(lower(f.fact),term.value)>0)) AS score) matches
     WHERE f.source_id=$1 AND ($5::text IS NULL OR f.visibility=$5) AND ${ACTIVE_FACT_SQL}
       AND ${USEFUL_FACT_SQL} AND f.source IS DISTINCT FROM 'cli:extract-conversation-facts:terminal' AND matches.score>0
       AND ($5::text IS DISTINCT FROM 'world' OR ${privateProvenanceFilterFragment('f')})
       AND ((cardinality($8::text[])=0 AND $9::text IS NULL)
         OR topic.direct
         OR (f.entity_slug=ANY($3::text[]) AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id
           AND p.slug=f.entity_slug AND p.deleted_at IS NULL
           AND ${matchesTopic('p.title')})))
     ORDER BY matches.score DESC, f.valid_from DESC, f.id DESC LIMIT $7`,
    [input.sourceId, query, entities, words, input.visibility ?? null, input.sessionId ?? null, input.limit ?? 16, names, codes.length ? codes.join('|') : null],
  );
}
