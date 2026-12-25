import { dreamPhaseDetail, phaseHasPendingWork, type DreamPhaseState } from './dream-phase-state.ts';
import type { MaintenanceRoundProgress } from './maintenance-progress.ts';

export const DEEP_ORGANIZE_STAGES = [
  { id: 'check', title: '检查知识库', detail: '核对页面格式与反向链接', phases: ['lint', 'backlinks'] },
  { id: 'sync', title: '同步资料', detail: '扫描资料并同步有变化的文件', phases: ['sync'] },
  { id: 'relations', title: '内容综合与关联', detail: '综合符合条件的内容，并核对资料引用与关系', phases: ['fence_repair', 'content_repair', 'synthesize', 'extract', 'extract_facts', 'resolve_symbol_edges'] },
  { id: 'knowledge', title: '提炼长期知识', detail: '从资料中提炼有出处的长期知识点', phases: ['extract_atoms'] },
  { id: 'entities', title: '识别和更新实体', detail: '识别人物、项目、公司和组织，写入新的实体页面', phases: ['capture_entities'] },
  { id: 'concepts', title: '整理模式与概念', detail: '按现有规则整理模式、概念和薄弱页面', phases: ['patterns', 'synthesize_concepts', 'recompute_emotional_weight', 'consolidate', 'edge_contradictions', 'drift', 'standing_questions', 'conversation_facts_backfill', 'enrich_thin'] },
  { id: 'review', title: '完成检查', detail: '检查孤立页面和知识结构', phases: ['orphans', 'schema-suggest', 'purge'] },
] as const;

type CurrentDeepStageId = typeof DEEP_ORGANIZE_STAGES[number]['id'];
export type DeepStageId = CurrentDeepStageId | 'index';
export type DeepPhaseSnapshot = DreamPhaseState & { duration_ms?: number };

export interface DeepRunTiming {
  elapsedMs: number;
  activeSince: number | null;
}

export function deepOrganizeElapsed(timing: DeepRunTiming, now: number): number {
  return timing.elapsedMs + (timing.activeSince === null ? 0 : Math.max(0, now - timing.activeSince));
}

export interface DeepStageResult {
  id: DeepStageId;
  status: 'completed' | 'partial' | 'skipped' | 'failed';
  durationMs: number;
  result: string;
  detail: string;
  imported?: number;
  added?: number;
  modified?: number;
  failed?: number;
  syncFailureExamples?: string[];
  knowledge?: number;
  newKnowledge?: number;
  maintainedKnowledge?: number;
  knowledgeCreatedRefs?: string[];
  knowledgeMaintainedRefs?: string[];
  entities?: number;
  links?: number;
  checked?: number;
  costCny?: number;
  pendingReview?: number;
  itemFailed?: number;
  remaining?: number;
}

export interface DeepStageLogEntry {
  at: string;
  stage: string;
  event: 'start' | 'finish';
  durationMs?: number;
  result?: string;
}

export interface DeepRoundProgress {
  stage: DeepStageId | 'done';
  stages: DeepStageResult[];
  scan: MaintenanceRoundProgress['scan'];
  current?: { result?: string; file?: string; startedAt?: string; elapsedMs?: number };
  log?: DeepStageLogEntry[];
}

export function deepStageClosed(round: DeepRoundProgress, id: CurrentDeepStageId): boolean {
  const index = DEEP_ORGANIZE_STAGES.findIndex(stage => stage.id === id);
  const cursor = round.stage === 'done' ? DEEP_ORGANIZE_STAGES.length : DEEP_ORGANIZE_STAGES.findIndex(stage => stage.id === (round.stage === 'index' ? 'review' : round.stage));
  return index < cursor && round.stages.some(stage => stage.id === id && stage.status !== 'failed')
    && (id !== 'sync' || round.scan.complete);
}

export function deepStageElapsed(current: NonNullable<DeepRoundProgress['current']>, now: number): number {
  return (current.elapsedMs ?? 0) + (current.startedAt ? Math.max(0, now - Date.parse(current.startedAt)) : 0);
}

export function pauseDeepStage(round: DeepRoundProgress, now: number): void {
  if (round.current?.elapsedMs == null || !round.current.startedAt) return;
  round.current.elapsedMs = deepStageElapsed(round.current, now);
  delete round.current.startedAt;
}

export function isStagedDeepOrganize(input: { preset?: string | null; dryRun?: boolean; phase?: string | null }): boolean {
  return input.preset === 'full' && input.dryRun !== true && (!input.phase || input.phase === 'all');
}

export function deepOrganizePhaseNames(): (typeof DEEP_ORGANIZE_STAGES[number]['phases'][number])[] {
  return DEEP_ORGANIZE_STAGES.flatMap(stage => [...stage.phases]);
}

export function deepStageTitle(round: DeepRoundProgress): string {
  if (round.stage === 'done') return round.stages.some(stage => stage.status === 'failed' || stage.status === 'partial') ? '深度整理部分完成' : '深度整理完成';
  return DEEP_ORGANIZE_STAGES.find(stage => stage.id === (round.stage === 'index' ? 'review' : round.stage))?.title ?? '深度整理';
}

export function deepOrganizeRecordedStages(round: DeepRoundProgress): number {
  return DEEP_ORGANIZE_STAGES.filter(stage => round.stages.some(saved => saved.id === stage.id)).length;
}

export function deepOrganizeOutcome(round: DeepRoundProgress): string | null {
  if (round.stage !== 'done') return null;
  const sum = (key: 'entities' | 'pendingReview' | 'itemFailed' | 'remaining') => round.stages.reduce((total, stage) => total + Number(stage[key] ?? 0), 0);
  return `本轮已结束：成功 ${sum('entities')}，待核对 ${sum('pendingReview')}，失败 ${sum('itemFailed')}，尚未处理 ${sum('remaining')}`;
}

export function deepOrganizeFinishedStages(round: DeepRoundProgress): number {
  return DEEP_ORGANIZE_STAGES.filter(stage => {
    const saved = round.stages.find(item => item.id === stage.id);
    return saved?.status === 'completed' || saved?.status === 'skipped';
  }).length;
}

export function deepOrganizePercent(round: DeepRoundProgress): number {
  if (round.stage !== 'done') return Math.min(99, Math.round(deepOrganizeRecordedStages(round) / DEEP_ORGANIZE_STAGES.length * 100));
  return Math.round(deepOrganizeFinishedStages(round) / DEEP_ORGANIZE_STAGES.length * 100);
}

export function deepOrganizeTotals(round: DeepRoundProgress) {
  const sum = (key: 'imported' | 'knowledge' | 'entities' | 'links') => round.stages.reduce((total, stage) => total + Number(stage[key] ?? 0), 0);
  const created = new Set(round.stages.flatMap(stage => stage.knowledgeCreatedRefs ?? []));
  const maintained = new Set(round.stages.flatMap(stage => stage.knowledgeMaintainedRefs ?? []).filter(ref => !created.has(ref)));
  const newKnowledge = created.size + round.stages.filter(stage => !stage.knowledgeCreatedRefs).reduce((sum, stage) => sum + (stage.newKnowledge ?? 0), 0);
  const maintainedKnowledge = maintained.size + round.stages.filter(stage => !stage.knowledgeMaintainedRefs).reduce((sum, stage) => sum + (stage.maintainedKnowledge ?? 0), 0);
  const unclassifiedKnowledge = round.stages.filter(stage => stage.newKnowledge == null).reduce((sum, stage) => sum + (stage.knowledge ?? 0), 0);
  return { files: sum('imported'), knowledge: newKnowledge + maintainedKnowledge + unclassifiedKnowledge, newKnowledge, maintainedKnowledge, unclassifiedKnowledge, entities: sum('entities'), links: sum('links') };
}

const count = (phases: DeepPhaseSnapshot[], key: string) => phases.reduce((sum, phase) => sum + Number(phase.details?.[key] ?? 0), 0);

export interface PriorRelationWork { fresh: number; older: number; links: number; created: string[]; maintained: string[] }

export function summarizeDeepStage(id: CurrentDeepStageId, phases: DeepPhaseSnapshot[], scan?: DeepRoundProgress['scan'], priorRelations?: PriorRelationWork): DeepStageResult {
  const prior = id === 'relations' ? priorRelations : undefined;
  const spec = DEEP_ORGANIZE_STAGES.find(stage => stage.id === id)!;
  const names = new Set<string>(spec.phases);
  const relevant = phases.filter(phase => names.has(String(phase.phase)));
  const failed = relevant.some(phase => phase.status === 'fail');
  const pending = relevant.some(phase => phase.status === 'warn' || phaseHasPendingWork(phase));
  const skipped = relevant.length === 0 || relevant.every(phase => phase.status === 'skipped');
  const status: DeepStageResult['status'] = failed ? 'failed' : pending ? 'partial' : skipped ? 'skipped' : 'completed';
  const durationMs = relevant.reduce((sum, phase) => sum + Number(phase.duration_ms ?? 0), 0);
  const cost = relevant.reduce((sum, phase) => sum + Number(phase.details?.cost_cny ?? 0), 0);
  const explained = relevant.map(dreamPhaseDetail).find((text): text is string => !!text);
  const advisory = relevant.map(phase => phase.details?.check_error).find((text): text is string => typeof text === 'string');
  const added = count(relevant, 'added');
  const modified = count(relevant, 'modified');
  const failedFiles = count(relevant, 'failedFiles');
  const knowledge = count(relevant, 'atoms_extracted');
  const tracked = !!(prior?.created.length || prior?.maintained.length) || relevant.some(phase => typeof phase.details?.knowledge_created === 'number');
  const refs = (key: string) => [...new Set(relevant.flatMap(phase => Array.isArray(phase.details?.[key]) ? phase.details[key] as string[] : []))];
  const createdRefs = [...new Set([...(prior?.created ?? []), ...refs('knowledge_created_refs')])];
  const maintainedRefs = [...new Set([...(prior?.maintained ?? []), ...refs('knowledge_maintained_refs')])].filter(ref => !createdRefs.includes(ref));
  const newKnowledge = createdRefs.length || count(relevant, 'knowledge_created');
  const maintainedKnowledge = maintainedRefs.length || ((prior?.maintained.length || refs('knowledge_maintained_refs').length) ? 0 : count(relevant, 'knowledge_maintained'));
  const entities = count(relevant, 'entities_written');
  const captureLinks = count(relevant, 'relations_created');
  const extractLinks = (prior?.links ?? 0) + relevant.reduce((sum, phase) => sum + Math.max(Number(phase.details?.output_links_created ?? 0), Number(phase.details?.linksCreated ?? 0) + Number(phase.details?.edges_resolved ?? 0)), 0);
  const checked = count(relevant, 'pages_scanned');
  let result = explained ?? spec.detail;
  if (id === 'check') result = advisory ? `检查未完成：${advisory}` : `检查 ${checked} 个页面，修正 ${count(relevant, 'fixed')} 处，发现 ${count(relevant, 'gaps')} 条反向链接缺口`;
  const audit = id === 'check' && relevant.some(p=>typeof p.details?.blocking_pages === 'number');
  const checkDetail: string[] = [];
  if (audit) {
    const blocked = count(relevant,'blocking_pages');
    const examples = refs('examples').slice(0,6);
    const deferred = count(relevant,'deferred');
    if (!advisory) result = `检查 ${checked} 页，需处理 ${blocked} 页，维护建议 ${count(relevant,'suggestions')} 条，反向链接缺口 ${count(relevant,'gaps')} 条`;
    checkDetail.push(...examples);
    if (blocked > examples.length) checkDetail.push(`另有 ${blocked-examples.length} 页需处理`);
    const labels:Record<string,string> = {'missing-created':'缺创建日期','missing-title':'缺标题','missing-type':'缺类型','huge-page':'大页面','empty-section':'空章节','placeholder-date':'日期占位符','broken-citation':'引用未闭合','code-fence-wrap':'代码围栏','llm-preamble':'模型前言','scraper-junk':'疑似抓取杂项','frontmatter-empty':'空文件头'};
    const suggestions = Object.entries(labels).flatMap(([key,label])=>{
      const n = relevant.reduce((sum,p)=>sum+Number(p.details?.rules?.[key] ?? 0),0);
      return n ? [label+' '+n] : [];
    });
    if (suggestions.length) checkDetail.push('维护建议包括'+suggestions.join('、'));
    if (deferred) checkDetail.push(`${deferred} 页在本轮范围外或扫描时已变动`);
    checkDetail.push(`只读检查，复用 ${count(relevant,'reused')} 页检查结果`);
  } else if (id === 'check' && count(relevant,'issues') && !advisory) {
    checkDetail.push(`旧版检查记录了 ${count(relevant,'issues')} 条格式提示，未保存逐项分类`);
  }
  const syncFailureExamples = id === 'sync' ? refs('syncFailureExamples').slice(0,6) : [];
  if (id === 'sync') result = `同步 ${added + modified}，新增 ${added}，更新 ${modified}`;
  if (id === 'relations' && !explained) {
    const synthesized = relevant.find(phase => phase.phase === 'synthesize');
    result = synthesized && synthesized.status !== 'skipped' ? `已调用模型理解内容，保存 ${extractLinks} 条关联` : extractLinks ? `保存 ${extractLinks} 条关联` : '本阶段未调用模型';
  }
  if (id === 'knowledge' && !explained) result = `提炼 ${knowledge} 条知识点，处理 ${count(relevant, 'pages_processed')} 份资料`;
  if (id === 'entities' && !explained) {
    const summary = relevant.map(phase => phase.summary).find((text): text is string => !!text);
    result = count(relevant, 'pages_submitted') === 0 && entities === 0 ? summary || '没有新增待识别资料' : `写入 ${entities} 个实体，新增 ${captureLinks} 条关联`;
  }
  if (id === 'concepts' && !explained) result = skipped ? (relevant.map(phase => phase.summary).find(Boolean) || spec.detail) : spec.detail;
  if (tracked && ['relations', 'knowledge', 'concepts'].includes(id)) result = `新建 ${newKnowledge} 个知识成果，维护 ${maintainedKnowledge} 个${extractLinks ? `，新增 ${extractLinks} 条关联` : ''}`;
  const scans = relevant.filter(p=>p.phase==='orphans' && typeof p.details?.total_orphans==='number');
  const classified = scans.length>0 && scans.every(p=>typeof p.details?.isolated_pages==='number');
  if (id === 'review' && scans.length) {
    result = '无入链 '+count(scans,'total_orphans')+' 页'+(classified?'，其中无连接 '+count(scans,'isolated_pages')+' 页':'');
  }
  const roundWork = relevant.some(phase => typeof phase.details?.round_fresh_processed === 'number');
  const roundTimeReached = relevant.some(phase => phase.details?.round_time_reached === true);
  const synthesisWork = relevant.some(phase => typeof phase.details?.round_synthesis_fresh === 'number');
  const unit = id === 'concepts' ? '个概念' : '份资料';
  const relationDetails = id === 'relations' ? [...new Set(relevant.map(dreamPhaseDetail).filter((v): v is string => !!v))] : [];
  const missing = count(relevant, 'relationSkippedMissingTarget');
  const unresolved = count(relevant, 'relationUnresolvedReferences');
  if (id === 'relations' && (missing || unresolved)) relationDetails.push('缺少目标页的引用 '+missing+' 条，未解析引用 '+unresolved+' 条');
  const conceptPhases = relevant.filter(phase => phase.phase === 'synthesize_concepts');
  const unresolvedConcepts = conceptPhases.reduce((n,phase)=>n+(Array.isArray(phase.details?.unresolved_links)?phase.details.unresolved_links.length:0),0);
  const unexamined = count(conceptPhases, 'concepts_unexamined');
  const deferred = count(conceptPhases, 'concepts_budget_deferred');
  const conceptFailures = conceptPhases.reduce((n,phase)=>n+(Array.isArray(phase.details?.failures)?phase.details.failures.length:0),0);
  const roundDetail = [
    ...(count(relevant,'origin_checks_pending') ? ['来源待复核 '+count(relevant,'origin_checks_pending')+' 页'] : []),
    ...(scans.some(p=>typeof p.details?.history_notes==='number') ? [
      '无连接笔记 '+count(scans,'history_notes')+' 页，其中提及待检查 '+count(scans,'note_mentions_due')+' 页。无连接图片 '+count(scans,'history_images')+' 张，其中识图未完成 '+count(scans,'image_ocr_pending')+' 张'+(count(scans,'image_ocr_disabled')?'，有知识库未开启图片识别':'')
    ] : []),
    ...(classified ? ['检查范围内 '+count(scans,'total_linkable')+' 页，只有出链 '+count(scans,'outgoing_only')+' 页。常规统计范围外另有 '+count(scans,'excluded_isolated')+' 页无连接'] : []),
    ...(unresolvedConcepts ? [unresolvedConcepts+' 个概念页有未解析链接'] : []),
    ...(unexamined ? ['尚未检查 '+unexamined+' 个概念'] : []),
    ...(deferred ? ['预算暂缓 '+deferred+' 个概念'] : []),
    ...(conceptFailures ? ['综合失败或待核对 '+conceptFailures+' 个概念'] : []),
    ...(prior ? [`续跑前已处理新增或变更 ${prior.fresh} 份、历史 ${prior.older} 份，新增 ${prior.links} 条关联`] : []),
    ...(roundWork ? [`${prior ? '本次续跑' : '本轮'}新增或变更处理 ${count(relevant, 'round_fresh_processed')} ${unit}，历史积压处理 ${count(relevant, 'round_older_processed')} ${unit}，待处理候选 ${count(relevant, 'round_remaining')}`] : []),
    ...(id === 'entities' && relevant.some(phase => typeof phase.details?.pages_not_submitted === 'number') && count(relevant,'pages_remaining') > 0
      ? [`尚未提交 ${count(relevant,'pages_not_submitted')} 份，已提交未完成 ${count(relevant,'pages_submitted_incomplete')} 份`] : []),
    ...(id === 'entities' && relevant.some(phase => phase.details?.budget_stop === 'cost')
      ? ['已达到费用或预留额度，剩余资料留待继续'] : []),
    ...(id === 'entities' && count(relevant, 'chunks_failed') > 0
      ? [`${count(relevant, 'pages_failed')} 份资料有未通过的分块，共 ${count(relevant, 'chunks_failed')} 个分块失败`] : []),
    ...(count(relevant, 'round_synthesis_timeouts') ? [`其中 ${count(relevant, 'round_synthesis_timeouts')} 份对话判断超时，保留待重试`] : []),
    ...(synthesisWork || count(relevant, 'round_synthesis_remaining') ? [`综合本轮对话 ${count(relevant, 'round_synthesis_fresh')} 份，历史对话 ${count(relevant, 'round_synthesis_older')} 份，待综合 ${count(relevant, 'round_synthesis_remaining')} 份`] : []),
    ...(roundTimeReached ? ['本阶段时间额度已用完，剩余留到下一轮'] : []),
  ];
  const detail = id === 'sync' && scan?.complete ? `扫描 ${scan.total ?? scan.scanned}，未变化 ${scan.unchanged}，失败 ${failedFiles}${scan.nextRound ? `，${scan.nextRound} 份变化留到下一轮` : ''}` : explained && tracked ? `${spec.detail}；${explained}` : spec.detail;
  return {
    id, status, durationMs, result,
    ...(syncFailureExamples.length ? {syncFailureExamples} : {}),
    detail: [...(checkDetail.length ? checkDetail : relationDetails.length ? [spec.detail, ...relationDetails] : [detail]), ...syncFailureExamples, ...roundDetail].join('。'),
    ...(id === 'sync' ? { imported: added + modified, added, modified, failed: failedFiles } : {}),
    ...(id === 'knowledge' ? { knowledge } : {}),
    ...(tracked ? { newKnowledge, maintainedKnowledge,
      ...(prior || relevant.some(phase => Array.isArray(phase.details?.knowledge_created_refs)) ? { knowledgeCreatedRefs: createdRefs, knowledgeMaintainedRefs: maintainedRefs } : {}) } : {}),
    ...(id === 'entities' ? { entities, links: captureLinks, pendingReview: count(relevant, 'entities_pending_review'), itemFailed: count(relevant, 'entities_failed'), remaining: count(relevant, 'pages_remaining') } : {}),
    ...(['relations', 'knowledge', 'concepts'].includes(id) ? { links: extractLinks } : {}),
    ...(id === 'check' ? { checked, links: count(relevant, 'added') } : {}),
    ...(cost > 0 ? { costCny: cost } : {}),
  };
}

export function applyDeepSyncFileCounts(summary: DeepStageResult, scan: DeepRoundProgress['scan'], files?: { total: number; completed: number; failed: number; remaining: number; added?: number; modified?: number; skipped?: number }): DeepStageResult {
  if (!files?.total || summary.id !== 'sync') return summary;
  const unlisted = Math.max(0, (summary.failed ?? 0) - files.failed);
  const failed = files.failed + unlisted;
  const status = summary.status === 'failed' ? 'failed' : failed || files.remaining ? 'partial' : summary.status;
  const {added,modified,skipped}=files;
  if (added != null && modified != null && skipped != null && files.completed >= skipped) {
    const imported=files.completed-skipped;
    if (added+modified===imported) {
      summary={...summary,imported,added,modified,result:`同步 ${imported}，新增 ${added}，更新 ${modified}，跳过 ${skipped}`};
    } else {
      summary={...summary,imported,added:undefined,modified:undefined,result:`同步 ${imported}，跳过 ${skipped}（部分回执未区分新增和更新）`};
    }
  }
  return { ...summary, status, failed, detail: `扫描 ${scan.total ?? scan.scanned}，未变化 ${scan.unchanged}，文件队列成功 ${files.completed}，失败 ${files.failed}${files.remaining ? `，待处理 ${files.remaining}` : ''}${unlisted ? `，同步阶段另有 ${unlisted} 份失败未进入文件队列` : ''}${scan.nextRound ? `，${scan.nextRound} 份变化留到下一轮` : ''}` + (summary.syncFailureExamples?.length ? '。'+summary.syncFailureExamples.join('。') : '') };
}
