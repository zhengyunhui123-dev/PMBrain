import { taskName, type TaskProductProgress } from '../../../shared/task-progress.ts';
import { classifyProductError } from '../errors.ts';
import { phaseHasPendingWork,dreamPhaseDetail } from '../../../shared/dream-phase-state.ts';
import { importOutcome } from '../../../shared/import-outcome.ts';

const labels: Record<string, string> = {
  memory: '提炼对话记忆',
  ocr:'补齐图片文字',
  collect: '读取资料清单', process: '读取与解析资料', vector: '生成向量', write: '写入知识库',
  check: '检查知识', sync: '同步资料', relations: '建立知识关联', embed: '更新搜索索引', finish: '完成检查',
  synthesize: '理解新增知识', extract_atoms: '提炼长期知识', patterns: '发现知识模式',
  synthesize_concepts: '整理概念', recompute_emotional_weight: '更新知识权重', consolidate: '合并重复知识',
  propose_takes: '整理观点', grade_takes: '检查观点', calibration_profile: '检查整理质量', drift: '检查知识变化',
  conversation_facts_backfill: '整理会话事实', capture_entities: '识别实体', enrich_thin: '补充知识内容',
  fence_repair: '整理事实栏', content_repair: '核对页面标记', edge_contradictions: '检查关系矛盾', standing_questions: '刷新固定问题',
  'schema-suggest': '检查知识结构', purge: '完成维护',
};

function group(phase: string): string {
  if (['lint', 'backlinks'].includes(phase)) return 'check';
  if (['extract', 'extract_facts', 'resolve_symbol_edges'].includes(phase)) return 'relations';
  if (phase === 'orphans') return 'finish';
  return phase;
}

export function taskErrorReason(error: string | null | undefined): string | null {
  if (!error) return null;
  if (error.startsWith('提炼事实失败')) return error.slice(0, 500);
  if (/ENOENT|no such file/i.test(error)) return '找不到资料文件，请检查路径后重试。';
  if (/too large/i.test(error)) return '资料超过支持的大小，请拆分后重试。';
  if (/因休眠中断/.test(error)) return '因休眠中断，点继续';
  const hourLimit = error.match(/达到\s*(\d+)\s*小时上限/);
  if (hourLimit) return `达到 ${hourLimit[1]} 小时上限，已保留完成结果，可以继续未完成部分。`;
  if (/^(?:(?:wall-clock )?timeout exceeded|aborted:\s*timeout)$/i.test(error)) return '达到任务时限上限，已保留完成结果，可以继续未完成部分。';
  if (/^(?:Error:\s*)?(?:aborted:\s*)?任务已停止$/.test(error)) return '已由你停止。已完成的结果保留，可以继续未完成部分。';
  if (/数据库请求超时|database request timeout/i.test(error)) return '数据库执行超时，已保留完成结果，请查看技术日志后继续任务。';
  if (/fetch failed|ECONN|timeout|timed out|401|403|429|API.?key|credentials|balance/i.test(error)) return '模型调用失败，请检查模型连接、密钥或额度。';
  if (/SQL|syntax error|constraint|database/i.test(error)) return '数据库操作未成功，请在技术日志中查看原因。';
  return /[\u4e00-\u9fff]/.test(error) ? error.replace(/^Error:\s*/, '').slice(0, 500) : '任务未完成，请在技术日志中查看原因后重试。';
}

export class TaskProgressAdapter {
  private buffer = '';
  private currentPhase = '';
  private currentFile = '';
  private completed = new Set<string>();
  private resumedPhase?: { id: string; elapsedMs: number };
  view: TaskProductProgress;

  constructor(private readonly kind: string, saved?: TaskProductProgress) {
    this.view = saved ? structuredClone(saved) : {
      name: taskName(kind), stage: '准备执行', percent: null, phasePercent: null, completedSteps: 0,
      steps: [], processed: null, total: null, file: null, metrics: [], errorReason: null,
    };
    this.currentPhase = saved?.phaseProgress?.id ?? '';
    if (saved?.phaseProgress) this.resumedPhase = { id: saved.phaseProgress.id, elapsedMs: saved.phaseProgress.elapsedMs };
    if (!saved) {
      if (kind === 'import_path') this.plan(['collect', 'process', 'vector', 'write']);
      else if (kind === 'embed_stale') { this.plan(['embed']); const step = this.view.steps[0]; if (step) step.label = '知识向量化'; }
      else if (kind === 'sync_all') this.plan(['sync']);
    }
    if (kind === 'embed_stale') {
      this.view.name = taskName(kind);
      for (const step of this.view.steps) if (step.id === 'embed') step.label = taskName(kind);
    }
  }

  plan(phases: string[], reset = false): void {
    if (!reset && this.view.steps.flatMap(step => step.phases).join('\n') === phases.join('\n')) {
      for (const step of this.view.steps) if (step.status === 'completed') for (const phase of step.phases) this.completed.add(phase);
      return;
    }
    this.view.steps = [];
    this.completed.clear();
    for (const phase of phases) {
      const id = group(phase);
      let step = this.view.steps.find(item => item.id === id);
      if (!step) { step = { id, label: labels[id] ?? '处理知识', status: 'pending', phases: [] }; this.view.steps.push(step); }
      step.phases.push(phase);
    }
    this.view.completedSteps = 0;
    this.currentPhase = '';
    this.view.phaseProgress = undefined;
    this.resumedPhase = undefined;
  }

  scope(scope: { name: string; index: number; total: number }): void {
    const phases = this.view.steps.flatMap(step => step.phases);
    this.plan(phases, true);
    this.view.scope = scope;
    this.view.percent = Math.floor(scope.index / scope.total * 100);
    this.view.phasePercent=null;this.view.file=null;this.view.processed=null;this.view.total=null;
    this.view.syncScan=undefined;this.view.activeFiles=[];
  }

  scan(scan:NonNullable<TaskProductProgress['syncScan']>):void {
    this.view.syncScan={...this.view.syncScan,...scan};
    if(!scan.active)return;
    this.view.stage='检查待同步资料';
    if(scan.path)this.view.file=scan.path;
    const total=this.view.syncScan.total;
    this.view.phasePercent=total?Math.floor(scan.scanned/total*1000)/10:null;
  }

  event(event: { phase: string; file?: string; event?: string; done?: number; total?: number; ts?: string;
    elapsed_ms?: number; remaining?: number; active?: number; unit?: string; stage?: string; totalKnown?: boolean; failed?: number }): void {
    const raw = event.phase.replace(/^cycle\./, '').replace(/^import\./, '');
    if (this.kind === 'sync_all' && event.phase.startsWith('import.')) {
      const files = raw === 'files';
      const unit = files ? '份资料' : event.unit;
      if (unit !== this.view.phaseProgress?.unit || (event.file && this.view.file !== event.file.split(/[\\/]/).at(-1))) {
        this.view.phaseProgress = undefined;
        this.view.phasePercent = null;
      }
      if (files) this.view.file = null;
      this.event({...event,phase:'sync',unit,totalKnown:files ? event.totalKnown : event.total !== undefined,
        event:event.event === 'finish' ? 'tick' : event.event,
        stage:files ? '正在同步目录文件' : event.stage ?? '正在处理资料'});
      return;
    }
    if (raw === 'files') {
      if(this.view.name==='快速维护' && this.currentPhase==='sync'){
        const scan=this.view.syncScan??{scanned:0,unchanged:0};
        if(typeof event.total==='number')scan.total=event.total;
        this.scan({...scan,active:event.event!=='finish'});
        return;
      }
      if (this.view.name !== '导入资料' && this.currentPhase !== 'sync') return;
      if (this.kind === 'import_path' && event.event === 'start' && this.view.processed === null) this.view.processed = 0;
      if (typeof event.done === 'number') this.view.processed = event.done;
      if (typeof event.total === 'number') this.view.total = event.total;
      if (this.view.total && this.view.processed !== null) {
        const percent = Math.floor(this.view.processed / this.view.total * 100);
        if (this.view.name === '导入资料') this.view.percent = Math.min(99, percent);
        else this.view.phasePercent = percent;
      }
      return;
    }
    const phase = this.kind==='document_ocr'&&raw==='process.ocr'?'ocr':raw.split('.')[0]!;
    const step = this.view.steps.find(item => item.phases.includes(phase));
    if (!step) return;
    if (event.file && phase === 'process' && event.file !== this.currentFile) this.view.phaseProgress = undefined;
    const timestamp = event.ts && Number.isFinite(Date.parse(event.ts)) ? event.ts : new Date().toISOString();
    const prior = this.view.phaseProgress;
    const same = prior?.id === phase;
    const progressed = !same || (typeof event.done === 'number' && (prior?.completed == null || event.done > prior.completed)) || (event.unit != null && event.unit !== prior?.unit);
    this.view.heartbeatAt = timestamp;
    if (progressed) this.view.lastProgressAt = timestamp;
    if (typeof event.failed === 'number') this.view.failedUnits = Math.max(0, event.failed);
    else if (!same) this.view.failedUnits = 0;
    if (this.resumedPhase?.id !== phase) this.resumedPhase = undefined;
    const phaseProgress = same ? prior : { id: phase, startedAt: timestamp, elapsedMs: 0,
      completed: null, total: null, remaining: null, active: null, unit: event.unit ?? '项' };
    if (!phaseProgress.startedAt && event.event !== 'finish') phaseProgress.startedAt = timestamp;
    if (typeof event.elapsed_ms === 'number' && Number.isFinite(event.elapsed_ms)) {
      phaseProgress.elapsedMs = (this.resumedPhase?.elapsedMs ?? 0) + Math.max(0, event.elapsed_ms);
      phaseProgress.startedAt = event.event === 'finish' ? null : timestamp;
    } else if (event.event === 'finish' && phaseProgress.startedAt) {
      phaseProgress.elapsedMs += Math.max(0, Date.parse(timestamp) - Date.parse(phaseProgress.startedAt));
      phaseProgress.startedAt = null;
    }
    if (typeof event.done === 'number') phaseProgress.completed = event.done;
    if (typeof event.total === 'number') phaseProgress.total = event.total;
    if (typeof event.remaining === 'number') phaseProgress.remaining = event.remaining;
    else if (phaseProgress.total != null && phaseProgress.completed != null) phaseProgress.remaining = Math.max(0, phaseProgress.total - phaseProgress.completed);
    if (typeof event.active === 'number') phaseProgress.active = event.active;
    if (event.event === 'finish') phaseProgress.active = 0;
    if (event.unit) phaseProgress.unit = event.unit;
    if (event.totalKnown === false) { phaseProgress.total = null; phaseProgress.remaining = null; this.view.phasePercent = null; }
    this.view.phaseProgress = phaseProgress;
    if (this.kind !== 'import_path') {
      if (!same) { this.view.processed = null; this.view.total = null; }
      if (typeof event.done === 'number') this.view.processed = event.done;
      if (typeof event.total === 'number') this.view.total = event.total;
      if (event.totalKnown === false) this.view.total = null;
    }
    if (event.file && phase === 'process' && event.file !== this.currentFile) {
      for (const item of this.view.steps) if (item.id !== 'collect') item.status = 'pending';
      this.currentPhase = '';
      this.currentFile = event.file;
      if (this.view.material) this.view.material.page = undefined;
    }
    if (event.file) this.view.file = event.file.split(/[\\/]/).at(-1) ?? event.file;
    if (phase !== this.currentPhase) {
      if(phase!=='sync' && this.view.syncScan)this.view.syncScan.active=false;
      const index = this.view.steps.indexOf(step);
      for (const previous of this.view.steps.slice(0, index)) if (previous.status === 'running') previous.status = 'completed';
      this.currentPhase = phase;
      this.view.phasePercent = null;
    }
    if (event.event === 'finish') {
      this.completed.add(phase);
      if (step.phases.every(item => this.completed.has(item))) step.status = 'completed';
    } else step.status = 'running';
    this.view.stage = event.stage ? this.kind === 'embed_stale' ? event.stage : `${step.label} · ${event.stage}` : step.label;
    if (event.totalKnown !== false && typeof event.total === 'number' && event.total > 0 && typeof event.done === 'number') {
      this.view.phasePercent = Math.min(100, Math.floor(event.done / event.total * 100));
    }
    this.view.completedSteps = this.view.steps.filter(item => item.status === 'completed').length;
    if (this.view.name !== '导入资料') {
      const done = this.view.steps.filter(item => item.status === 'completed').length;
      const scope = this.view.scope;
      this.view.percent = this.view.steps.length ? Math.min(99, Math.floor(((scope?.index ?? 0) + done / this.view.steps.length) / (scope?.total ?? 1) * 100)) : null;
    }
  }

  write(chunk: string, onCyclePhase?: (phase: string) => void): void {
    this.buffer += chunk;
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop()!.slice(-20_000);
    for (const line of lines) {
      if (line.includes('import.collect_files start')) this.event({ phase: 'import.collect' });
      if (!line.trim().startsWith('{')) continue;
      try {
        const event = JSON.parse(line);
        if (typeof event.phase === 'string' && ['start', 'tick', 'finish', 'heartbeat'].includes(event.event)) {
          this.event(event);
          if (event.phase.startsWith('cycle.')) onCyclePhase?.(event.phase);
        }
      } catch {}
    }
  }
}

export function finishTaskProgress(view: TaskProductProgress, status: string, result: unknown, error: string | null, now = Date.now()): TaskProductProgress {
  const next = structuredClone(view);
  if (next.phaseProgress && ['completed', 'failed', 'cancelled', 'queued'].includes(status)) {
    if (next.phaseProgress.startedAt) next.phaseProgress.elapsedMs += Math.max(0, now - Date.parse(next.phaseProgress.startedAt));
    next.phaseProgress.startedAt = null;
    next.phaseProgress.active = 0;
  }
  const data = result && typeof result === 'object' ? result as Record<string, any> : {};
  if(data.budget)next.budget=data.budget;
  if (data.status === 'skipped' && Array.isArray(data.phases)) {
    next.percent = null; next.phasePercent = null; next.stage = '任务未执行';
    next.errorReason = data.reason === 'cycle_already_running' ? '未执行：其他整理任务占用数据库，请排队后继续。' : `未执行：${data.reason ?? '整理被跳过'}`;
    for (const step of next.steps) step.status = 'skipped';
    next.completedSteps = 0;
    return next;
  }
  const metrics: Array<{ label: string; value: number }> = [];
  const add = (label: string, value: unknown) => { if (typeof value === 'number' && Number.isFinite(value)) metrics.push({ label, value }); };
  if(next.name!=='快速维护'&&Array.isArray(data.phases)){
    const proposals=data.phases.find((phase:any)=>phase.phase==='propose_takes');
    const consolidate=data.phases.find((phase:any)=>phase.phase==='consolidate');
    add('候选观点',proposals?.details?.proposals_inserted??data.totals?.proposals_inserted);
    add('长期判断',consolidate?.details?.takes_written??data.totals?.consolidate_takes_written);
    add('合并事实',consolidate?.details?.facts_consolidated??data.totals?.facts_consolidated);
    add('观点处理页',proposals?.details?.pages_processed);
    add('观点失败页',proposals?.details?.pages_failed);
    add('待提炼页',proposals?.details?.remaining);
  }
  add('新增资料', data.imported ?? data.totals?.pages_added);
  if (next.name === '同步资料') {
    next.metrics = [];
    if (status === 'completed' || status === 'failed') {
      if (data.skipped) add('跳过资料', data.skipped);
      if (data.errors) add('失败文件', data.errors);
    }
  } else {
    add('跳过资料', data.skipped);
    add('失败文件', data.errors);
  }
  add('知识分块', data.chunksCreated);
  add(next.relations?.available ? '新增关联' : '新建关联', next.relations?.available ? next.relations.total : data.totals?.links_created);
  add('向量化', data.embedded ?? data.totals?.pages_embedded);
  if (Array.isArray(data.phases)) {
    const atoms=data.phases.find((phase:any)=>phase.phase==='extract_atoms')?.details;
    const concepts=data.phases.find((phase:any)=>phase.phase==='synthesize_concepts')?.details;
    const embed=data.phases.find((phase:any)=>phase.phase==='embed')?.details;
    add('提炼知识点',atoms?.atoms_extracted);
    add('待提炼资料',atoms?.pages_remaining);
    if (Array.isArray(atoms?.failures)) {
      add('提炼失败资料', atoms.failures.length);
      next.failedUnits = Math.max(next.failedUnits ?? 0, atoms.failures.length, Number(atoms.pages_held??0));
    }
    add('待处理失败资料', atoms?.pages_held);
    add('综合概念',concepts?.concepts_written);
    add('AI 综合概念',concepts?.concepts_llm);
    add('证据归组',concepts?.concepts_deterministic);
    add('复用概念',concepts?.concepts_cached);
    add('待综合概念',concepts?.concepts_remaining);
    add('剩余向量分块',embed?.remainingChunks);
    add('异常步骤', data.phases.filter((phase: any) => phase.status === 'fail' || Number(phase.details?.pages_held??0)>0 || (Array.isArray(phase.details?.failures) && phase.details.failures.length > 0)).length);
    const sync = data.phases.find((phase: any) => phase.phase === 'sync');
    add('更新资料', sync?.details?.modified);
    const relations = data.phases.find((phase: any) => phase.phase === 'extract')?.details;
    const scopedRelations = next.name === '快速维护' && (relations?.relationScopeRemaining !== undefined || relations?.mentionScopeRemaining !== undefined);
    add(scopedRelations ? '本轮显式关联' : '历史显式关联', relations?.relationLinksCreated);
    add('正文实体关联', relations?.mentionLinksCreated);
    add('关系类型关联', relations?.nerLinksCreated);
    add(scopedRelations ? '本轮待补关联' : '历史待补关联', scopedRelations
      ? Math.max(relations?.relationScopeRemaining ?? 0, relations?.mentionScopeRemaining ?? 0)
      : Math.max(relations?.relationHistoricalRemaining ?? 0, relations?.mentionHistoricalRemaining ?? 0) || (relations?.historical_relation_backfill ? 0 : undefined));
    const lint = data.phases.find((phase: any) => phase.phase === 'lint');
    if (typeof lint?.details?.blocking_pages === 'number') {
      add('需处理页面', lint.details.blocking_pages);
      add('维护建议', lint.details.suggestions);
    } else add('待检查项', lint?.details?.issues);
    const capture = data.phases.find((phase: any) => phase.phase === 'capture_entities')?.details;
    if (capture) {
      add('已处理页面', capture.pages_processed);
      add('已处理分块', capture.chunks_processed);
      add('输入 Token', capture.input_tokens);
      add('输出 Token', capture.output_tokens);
      if (typeof capture.cost_cny === 'number') add('当前费用', capture.cost_cny);
      if (typeof capture.cost_cap_cny === 'number') add(capture.cost_cap_enforced===false?'配置费用上限（无法核算）':'费用上限', capture.cost_cap_cny);
      if (Array.isArray(capture.unresolved_references)) add('未解析引用',capture.unresolved_references.length);
      add('剩余页面', capture.pages_remaining);
      add('创建实体', capture.entities_written);
      if (!next.relations?.available) add('新增关系', capture.relations_created);
      if (typeof capture.entities_isolated === 'number') add('孤立实体', capture.entities_isolated);
      if (typeof capture.unlinked_mentions === 'number') add('未关联提及', capture.unlinked_mentions);
      if (typeof capture.report_line === 'string' && capture.report_line.trim()) next.detail = capture.report_line;
    }
  }
  add('孤立知识', data.totals?.orphans_found);
  if (metrics.length) next.metrics = metrics;
  delete next.retryableEntityPages;
  const capturePhase = Array.isArray(data.phases)
    ? data.phases.find((phase: any) => phase.phase === 'capture_entities')
    : undefined;
  const captureDetails = capturePhase?.details;
  if (status === 'completed' && data.status === 'partial' && captureDetails?.isolated_output_failures === true
    && captureDetails.pages_failed > 0 && captureDetails.pages_remaining > 0) {
    next.retryableEntityPages = captureDetails.pages_failed;
  }
  if (Array.isArray(data.phases)) {
    for (const step of next.steps) {
      const matches = data.phases.filter((phase: any) => step.phases.includes(phase.phase));
      if (!matches.length) { step.status = 'skipped'; continue; }
      step.status = matches.some((phase: any) => phase.status === 'fail' || Number(phase.details?.pages_held??0)>0 || (Array.isArray(phase.details?.failures) && phase.details.failures.length > 0)) ? 'failed'
        : matches.some(phaseHasPendingWork)?'pending':matches.every((phase: any) => phase.status === 'skipped') ? 'skipped' : 'completed';
      const details=matches.map(dreamPhaseDetail).filter(Boolean);step.detail=details.length?[...new Set(details)].join('；'):undefined;
    }
    const captureStop = capturePhase?.details?.stop_reason;
    if (captureStop === 'failure' || captureStop === 'model_unavailable' || (capturePhase?.details?.pages_remaining>0)) {
      const captureStep = next.steps.find(step => step.phases.includes('capture_entities'));
      if (captureStep && captureStep.status !== 'skipped') {
        const isolated = !!next.retryableEntityPages;
        captureStep.status = isolated || ['tokens','cost'].includes(captureStop) ? 'pending' : 'failed';
        if (isolated && typeof capturePhase.details.pages_failed === 'number') captureStep.detail = `已处理 ${capturePhase.details.pages_processed} 页，失败 ${capturePhase.details.pages_failed} 页，剩余 ${capturePhase.details.pages_remaining} 页可继续`;
      }
    }
  }
  if (status === 'completed') {
    next.percent = 100;
    const remaining=Number(capturePhase?.details?.pages_remaining??0);
    if(remaining>0){
      next.processed=Number(capturePhase.details.pages_processed??0);
      next.total=next.processed+remaining;
      next.percent=Math.floor(next.processed/next.total*100);
    }
    const importedCount = Number(data.imported ?? 0);
    const lead = importedCount > 0 ? `导入成功，已保存 ${importedCount} 份资料` : '导入成功';
    const tail = Number(data.ocrPending)>0 ? Number(data.ocrFailed)>0?`资料已保存，${data.ocrPending} 项识图未完成，请在任务中心查看或继续`:`资料已保存，${data.ocrPending} 项图片识别将在后台补齐`
      : data.searchOptimizeError ? '知识向量化未能开始'
      : data.searchOptimizePaused ? '知识向量化已暂停，新资料已记入待向量化'
      : typeof data.searchOptimizeNotice === 'string' && data.searchOptimizeNotice ? data.searchOptimizeNotice
      : data.vectorsPending === true ? '知识向量化将在空闲时自动进行，可在任务中心暂停或继续。'
      : '';
    next.stage = remaining>0 || data.status === 'partial' || next.steps.some(step => step.status === 'failed') ? '部分完成，请查看未完成步骤'
      : next.name === '导入资料' ? (tail ? `${lead}。${tail}` : '导入完成') : Number(data.ocrPending)>0?tail:`${next.name}完成`;
    for (const step of next.steps) {
      if (step.status === 'running') step.status = 'completed';
      else if (step.status === 'pending' && !Array.isArray(data.phases)&&!step.phases.includes('capture_entities')) step.status = 'skipped';
    }
    const failed = next.steps.find(step => step.status === 'failed');
    if (failed) {
      const failure = data.phases?.find((phase: any) => failed.phases.includes(phase.phase) && (
        phase.status === 'fail' || ['failure','ingest_validation','relation_failure','model_unavailable'].includes(phase.details?.stop_reason)
      ));
      next.errorReason = failure?.details?.stop_reason === 'model_unavailable'
        ? '实体识别模型不可用'
        : failure?.phase === 'extract_facts' && failure?.error?.message
          ? `提炼事实失败：${failure.error.message}`
          : taskErrorReason(failure?.error?.message) ?? `${failed.label}未完成，请查看技术日志。`;
    }
    if (!next.deep && !next.retryableEntityPages && Array.isArray(data.phases) && data.phases.some((phase: any) => phase.details?.dryRun === true)) {
      next.stage = '预览完成，未写入知识库';
      next.metrics = next.metrics.map(metric => ({ ...metric, label: `预计${metric.label}` }));
    }
    if (next.name === '同步资料' && data.skipped) next.stage = `部分完成，跳过 ${data.skipped} 个文件，请在知识库目录查看原因`;
    if(next.name==='AI 深度整理'&&Array.isArray(data.phases)){
      const ai=data.phases.filter((phase:any)=>['synthesize','extract_atoms','synthesize_concepts','patterns'].includes(phase.phase));
      if(ai.length&&ai.every((phase:any)=>phase.status==='skipped'))next.stage='维护完成，AI 提炼未执行';
    }
  } else if (status === 'paused') {
    for (const step of next.steps) if (step.status === 'running') step.status = 'pending';
    next.stage = '已暂停，已完成的部分保留';
    next.errorReason = '已暂停。新导入的资料会记入待向量化，不会自动开始。';
  } else if (status === 'failed' || status === 'cancelled') {
    for (const step of next.steps) if (step.status === 'running') step.status = status === 'failed' ? 'failed' : 'pending';
    next.errorReason = status === 'failed' ? taskErrorReason(error) : null;
    if (status === 'failed') {
      const failed = data.phases?.find((phase: any) => phase.error?.message);
      if (failed?.error?.message) next.errorReason = failed.phase === 'extract_facts' ? `提炼事实失败：${failed.error.message}` : failed.error.message;
      next.stage = '任务未完成';
    } else if (next.name === '知识向量化' || next.name === '向量化') {
      next.stage = '已暂停，已完成的部分保留';
      next.errorReason = null;
    }
  } else if (status === 'queued' && next.stage !== '等待前面的整理任务完成') {
    const waitingForSync = next.name === '同步资料' && /^(等待同一资料源|表格进度已保存)/.test(next.stage);
    if (!waitingForSync) next.stage = next.background?.reason ?? '等待执行';
  }
  next.completedSteps = next.steps.filter(step => step.status === 'completed').length;
  const imported = next.name === '导入资料' ? importOutcome(data) : null;
  if (imported && ['completed', 'failed'].includes(status)) {
    next.importCounts={processed:imported.processed,imported:Math.max(0,imported.processed-imported.unchanged-imported.failed-imported.partial),unchanged:imported.unchanged,failed:imported.failed,partial:imported.partial};
    next.metrics = next.metrics.map(metric => metric.label === '跳过资料' ? { ...metric, value: imported.unchanged }
      : metric.label === '新增资料' ? { ...metric, value: imported.imported }
      : metric.label === '失败文件' ? { ...metric, value: imported.failed } : metric);
    if (imported.partial) next.metrics.push({ label: '部分导入', value: imported.partial });
    if (!Array.isArray(data.phases)) {
      next.stage = imported.outcome === 'partial' ? '部分完成' : imported.outcome === 'failed' ? '导入失败' : next.stage;
      const total = imported.total ?? next.total;
      const processed = imported.processed;
      if (total != null && processed >= total) {
        next.percent = 100;
        next.processed = processed;
        next.total = total;
        next.steps = [];
        next.completedSteps = 0;
        next.phaseProgress = undefined;
        next.file = null;
      }
    }
  }
  if(next.budget)applyTaskBudget(next,next.budget);
  if(next.budget?.historicalCostUnknown||next.budget?.unpricedCostUnknown)next.detail=[next.budget.historicalCostUnknown?'旧版任务此前的总费用无法完整核算；旧版历史费用未计入。':null,next.budget.unpricedCostUnknown?'部分模型未设置价格，相关费用无法核算且不受费用上限限制。':null].filter(Boolean).join(' ');
  if(next.budget?.reason&&['failed','cancelled'].includes(status)){next.stage=next.budget.reason==='no_pricing'?'缺少模型价格，待继续':'费用预算不足，待继续';next.errorReason=next.budget.reason==='no_pricing'?'请同步模型价格或填写单价后继续；已完成成果保留。':'请提高整次费用上限后继续；同一任务的累计费用不会清零。';next.errorCode='budget_stop';}
  else if(status==='cancelled')next.errorCode='user_cancel';
  else { const identity=classifyProductError(next.errorReason??error??''); if(identity.code!=='unknown')next.errorCode=identity.code; }
  return next;
}

export function applyTaskBudget(view:TaskProductProgress,budget:NonNullable<TaskProductProgress['budget']>):void{
 view.budget=budget;
 const labels=['已核算费用（元）','请求预留（元）','整次上限（元）'];
 view.metrics=[...view.metrics.filter(metric=>!labels.includes(metric.label)),{label:labels[0]!,value:Number(budget.spentCny.toFixed(6))},{label:labels[1]!,value:Number(budget.reservedCny.toFixed(6))},{label:labels[2]!,value:budget.capCny}];
}

export function taskRunSummary(run: import('../../commands/natural-lang/types.ts').ConsoleRun) {
  return { ...run, command: [], stdout: '', stderr: '', result: undefined,
    error: run.product?.errorReason ?? null };
}
