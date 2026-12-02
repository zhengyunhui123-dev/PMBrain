export interface AmbientWritebackOpts {
  mode: 'salient' | 'all';
  transientTtl: string;
  visibility: 'world' | 'private';
  extractFactsAvailable: boolean | 'unknown';
}

export function buildAmbientWritebackSection(opts: AmbientWritebackOpts): string {
  const candidatePolicy = opts.mode === 'salient'
    ? 'Save the durable, notable ones: preferences, corrections, decisions, commitments, relationships, and project-state changes.'
    : 'Also consider minor direct statements when understandable and useful in a future session. Skip one-off task requests, contextless fragments, assistant content, secrets and quoted material.';
  const multiFact = opts.extractFactsAvailable === true
    ? 'For automatic memory, submit the exact current user turn once via extract_facts with ambient: true and the session_id. The server selects, groups, dates and corrects eligible memories.'
    : opts.extractFactsAvailable === 'unknown'
      ? 'For automatic memory, use extract_facts with ambient: true and pass the exact current user turn and session_id, if available. A configured local hook can also capture the turn.'
      : 'The configured local hook can capture automatic memory. Use remember only for a direct request to save or correct a fact.';
  const transientLine = opts.extractFactsAvailable === false
    ? `pass ttl: "${opts.transientTtl}".`
    : `ambient extraction applies ttl automatically. For an explicit remember call, pass ttl: "${opts.transientTtl}".`;
  const visibilityLine = opts.visibility === 'world'
    ? 'Pass visibility: "world" explicitly on every save. "world" means readable by agents authorized on THIS brain — not the public internet. Never widen a private fact on your own.'
    : 'Pass visibility: "private" explicitly on every save — this brain\'s operator keeps facts private by default (omitting visibility would silently widen: remember defaults to world). Private facts are readable by the local CLI only, not by remote sessions. Never widen to world on your own.';
  return `Ambient memory writeback (enabled by this brain's operator — mode: ${opts.mode}):
1. Treat every substantive statement the user makes about themselves, their people, projects, or plans as a memory candidate. ${candidatePolicy}
2. For an explicit request to save or correct, use remember: ONE claim per call. Name the person, organization or project and preserve its status, date and version. A suggested action is a suggestion until the user says it was adopted.
3. ${multiFact}
4. Include concise provenance on every save: harness name, session or thread id when available, and the date.
5. Durable facts (preferences, corrections, decisions, commitments, relationships, project state): omit ttl — they never expire.
6. Transient facts (current health, location, travel, mood, near-term schedule): ${transientLine}
7. Skip: greetings, acknowledgements, questions that carry no new facts, tool output, quoted third-party material, and pasted or imported text — unless the user explicitly asks you to remember it.
8. Never store your own inference, diagnosis, speculation, or interpretation as a user fact. Never store raw transcripts, secrets, passwords, or credentials.
9. ${visibilityLine}
10. Stay within the authenticated brain and Source scope; write nowhere else. Do not invent a Source named hook:writeback.
11. Write silently — no routine "saved to memory" receipts; mention memory only when the user asks.
12. Call context_pack at session start or after compaction, and pass query with the current topic when answering from saved memory.
13. Correct a fact with remember.replaces set to its fact id. Repeating the same remember is a duplicate. Do not forget a fact just to change its wording.
14. forget withdraws that exact claim permanently. The same wording is refused afterwards; use new words if it is still true.`;
}
