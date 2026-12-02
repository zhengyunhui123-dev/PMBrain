import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { useCallback, useRef } from 'react';
import { AgentsPage } from './Agents';
import { ChatGptTunnelPanel } from './ChatGptTunnel';
import { RunOutput, InfoIcon, formatDate, factKindLabel, pageTypeLabel, pageTypeTitle, type ConsoleRun, type BrainPageChunk } from '../lib/shared';
import { getThinkRetrievalWarning, parseThinkOutput } from '../lib/think-output';
import { summarizeImportRun } from '../lib/import-summary';
import { CopyButton } from '../lib/clipboard';
import { parseMarkdownTable } from '../lib/markdown-table';
import { MarkdownArticle } from './Documentation';
import * as Tooltip from '@radix-ui/react-tooltip';
import {
  Activity, AlertTriangle, Bot, Boxes, Check, CheckCircle2, ChevronDown, Clock3, Cpu, Database,
  Download, FileText, FolderKanban, FolderTree, History, Layers3, Link2,
  ListTodo, Plus, RefreshCw, Search, Sparkles, Tags, Upload, type LucideIcon,
} from 'lucide-react';
import {
  Area, AreaChart, CartesianGrid, Cell, Pie, PieChart, ResponsiveContainer,
  Tooltip as ChartTooltip, XAxis, YAxis,
} from 'recharts';
import {
  LoadingBlock,
  MetricCard,
  pct,
  sourceLabel,
  useOverview,
  type BrainOverview,
  type SourceSummary,
} from './console-shared';
import type {
  BrainFactDetailResponse as BrainFactDetail,
  BrainFactRow,
  BrainPageDetailResponse as BrainPageDetail,
  BrainPageRow,
} from '../../../shared/contracts/brain.ts';
import { FACT_KINDS, knowledgePageViewAllowsType } from '../../../shared/knowledge-views.ts';
import { useProductTasks } from '../product/TaskActivity';
import { pendingMaterialRows } from '../product/material-list-progress';
import { taskLink } from '../product/TaskProgress';
import { LoaderCircle } from 'lucide-react';
import { LibraryFolders, LibraryTrashDialog, type FolderScope } from './LibraryFolders';
import type { LibraryFolderResponse } from '../../../shared/contracts/brain.ts';
import './brain-data.css';

const materialKey = (row: BrainPageRow) => JSON.stringify([row.source_id, row.slug]);
const folderFileLabels = {
  imported: ['ready', '已入库'], waiting: ['waiting', '等待同步'], updating: ['waiting', '更新待同步'],
  failed: ['error', '同步失败'], local: ['local', '仅本地'], removed: ['local', '已移出知识库'],
} as const;

function folderFileStatus(file: LibraryFolderResponse['files'][number] | undefined) {
  const [kind, label] = folderFileLabels[file?.status ?? 'imported'];
  return <span className={`library-index-status ${kind}`} title={file?.error}>{label}</span>;
}

function folderSyncStatus(folder: LibraryFolderResponse) {
  if (folder.syncStatus === 'queued') return <span className="library-index-status waiting">同步排队中</span>;
  if (folder.syncStatus === 'running') return <span className="library-index-status waiting">正在同步</span>;
  if (folder.syncStatus === 'incomplete') return <span className="library-index-status error" role="status">上次同步未完成</span>;
  return <span className="library-index-status ready" title={folder.lastSyncAt ? `上次同步 ${formatDate(folder.lastSyncAt)}` : undefined}>{folder.lastSyncAt ? `上次同步 ${formatDate(folder.lastSyncAt)}` : '自动同步已开启 · 暂无同步记录'}</span>;
}

function factTtlHint(validUntil: string | null | undefined): string | null {
  if (!validUntil) return null;
  const until = Date.parse(validUntil);
  if (!Number.isFinite(until)) return null;
  const days = Math.ceil((until - Date.now()) / 86_400_000);
  if (days <= 0) return '临时记忆 · 已过期';
  return `临时记忆 · 还有 ${days} 天过期`;
}

type BrowseSnapshot = {
  rows?: BrainPageRow[];
  facts?: BrainFactRow[];
  folder?: LibraryFolderResponse;
  meta: { total: number; page: number; pages: number; limit: number };
};

export function BrainDataPage({ product = false, active = true }: { product?: boolean; active?: boolean } = {}) {
  const { overview, reload: reloadOverview } = useOverview({ enabled: !product });
  const [browse, setBrowse] = useState<Awaited<ReturnType<typeof api.brainBrowse>>>();
  const reloadBrowse = useCallback(async () => {
    if (product) setBrowse(await api.brainBrowse());
    else await reloadOverview();
  }, [product, reloadOverview]);
  const tasks = useProductTasks();
  const previousImports = useRef(new Map<string, string>());
  const refreshingImports = useRef(false);
  const reconciledImports = useRef(new Set<string>());
  const [finishingImports, setFinishingImports] = useState<ConsoleRun[]>([]);
  const activeImports = tasks.rows.filter(run => run.kind === 'import_path' && ['running', 'queued'].includes(run.status));
  const initialGraphTarget = useRef((() => {
    const [, query = ''] = window.location.hash.replace(/^#/, '').split('?');
    const params = new URLSearchParams(query);
    const source = params.get('source');
    const slug = params.get('slug');
    return source && slug ? { source, slug } : null;
  })());
  const [snapshots, setSnapshots] = useState(() => new Map<string, BrowseSnapshot>());
  const [selected, setSelected] = useState<BrainPageRow | null>(null);
  const [selectedFact, setSelectedFact] = useState<BrainFactRow | null>(null);
  const [detail, setDetail] = useState<BrainPageDetail | null>(null);
  const [factDetail, setFactDetail] = useState<BrainFactDetail | null>(null);
  const [detailTab, setDetailTab] = useState<'content' | 'knowledge' | 'chunks'>('content');
  const [chunks, setChunks] = useState<BrainPageChunk[]>([]);
  const [selectedChunkIndex, setSelectedChunkIndex] = useState(0);
  const [chunksLoading, setChunksLoading] = useState(false);
  const [chunksError, setChunksError] = useState('');
  const [pageError, setPageError] = useState('');
  const [filters, setFilters] = useState({
    view: product ? 'materials' : 'all',
    source: product ? 'all' : initialGraphTarget.current?.source ?? 'all',
    type: 'all',
    embedded: 'all',
    q: product ? '' : initialGraphTarget.current?.slug ?? '',
    page: 1,
    pageSize: 10,
    factScope: 'useful',
  });
  const [gotoPage, setGotoPage] = useState('1');
  const [folderScope, setFolderScope] = useState<FolderScope | null>(null);
  useEffect(() => {
    if (browse) setFolderScope(current => current && !browse.sources.some(source => source.id === current.sourceId && source.local_path && !source.archived) ? null : current);
  }, [browse]);
  const [multiSelect, setMultiSelect] = useState(false);
  const [picked, setPicked] = useState(new Set<string>());
  const [trashRows, setTrashRows] = useState<BrainPageRow[]>([]);
  const [trashBusy, setTrashBusy] = useState(false);
  const [trashError, setTrashError] = useState('');
  const [notice, setNotice] = useState('');
  const selectAll = useRef<HTMLInputElement>(null);
  const requests = useRef(new Map<string, Promise<void>>());
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!product || !active || (!selected && !selectedFact)) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.querySelector<HTMLButtonElement>('.drawer-close')?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setSelected(null);
        setSelectedFact(null);
      }
      if (event.key !== 'Tab') return;
      const controls = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),summary,[tabindex="0"]') ?? []).filter(element => element.getClientRects().length);
      const first = controls[0];
      const last = controls[controls.length - 1];
      if ((event.shiftKey && document.activeElement === first) || (!event.shiftKey && document.activeElement === last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (previous?.isConnected) previous.focus();
    };
  }, [product, active, selected, selectedFact]);

  useEffect(() => {
    if (active) return;
    setSelected(null);
    setSelectedFact(null);
    setTrashRows([]);
    setMultiSelect(false);
    setPicked(new Set());
  }, [active]);

  const isFactsView = filters.view === 'facts';
  const materials = product && filters.view === 'materials';
  const directory = materials ? folderScope : null;
  const scopeKey = JSON.stringify([filters, directory]);
  const currentScope = useRef(scopeKey);
  currentScope.current = scopeKey;
  const snapshot = snapshots.get(scopeKey);
  const rows = snapshot?.rows ?? [];
  const factRows = snapshot?.facts ?? [];
  const folderData = snapshot?.folder;
  const meta = snapshot?.meta ?? { total: 0, page: 1, pages: 1, limit: filters.pageSize };
  const loadRows = useCallback(() => {
    const pending = requests.current.get(scopeKey);
    if (pending) return pending;
    const read = async (): Promise<BrowseSnapshot> => {
      const qs = new URLSearchParams({ page: String(filters.page), limit: String(filters.pageSize) });
      if (filters.source !== 'all') qs.set('source', filters.source);
      if (filters.type !== 'all') qs.set('type', filters.type);
      if (filters.embedded !== 'all') qs.set('embedded', filters.embedded);
      if (filters.q.trim()) qs.set('q', filters.q.trim());
      if (directory) {
        const data = await api.libraryFolder(directory.sourceId, directory.path, filters.q.trim(), filters.page, filters.pageSize);
        return { folder: data, rows: data.files.flatMap(file => file.row ? [file.row] : []), meta: { total: data.total, page: data.page, pages: data.pages, limit: data.limit } };
      }
      if (filters.view === 'facts') {
        if (product) qs.set('factScope', filters.factScope);
        const { rows: facts, total, page, pages, limit } = await api.brainFacts(`?${qs}`);
        return { facts, meta: { total, page, pages, limit: limit ?? filters.pageSize } };
      }
      if (filters.view !== 'all') qs.set('view', filters.view);
      if (product) qs.set('compact', '1');
      const { rows: pagesRows, total, page, pages, limit } = await api.brainPages(`?${qs}`);
      return { rows: pagesRows, meta: { total, page, pages, limit: limit ?? filters.pageSize } };
    };
    const request = read().then(data => {
      if (requests.current.get(scopeKey) !== request) return;
      setSnapshots(previous => {
        const next = new Map(previous);
        next.delete(scopeKey);
        next.set(scopeKey, data);
        if (next.size > 32) next.delete(next.keys().next().value!);
        return next;
      });
      if (currentScope.current === scopeKey) {
        setPageError('');
        if (!directory && filters.view !== 'facts' && filters.page > data.meta.pages) setFilters(previous => ({ ...previous, page: data.meta.pages }));
      }
    }).catch(error => {
      if (requests.current.get(scopeKey) === request && currentScope.current === scopeKey) setPageError(error instanceof Error ? error.message : String(error));
      throw error;
    }).finally(() => {
      if (requests.current.get(scopeKey) === request) requests.current.delete(scopeKey);
    });
    requests.current.set(scopeKey, request);
    return request;
  }, [filters, product, directory, scopeKey]);

  const refreshAfterMutation = () => {
    requests.current.clear();
    setSnapshots(new Map());
    return loadRows();
  };

  useEffect(() => {
    const imports = tasks.rows.filter(run => run.kind === 'import_path');
    const finished = imports.filter(run => ['running', 'queued'].includes(previousImports.current.get(run.id) ?? '') && !['running', 'queued'].includes(run.status));
    previousImports.current = new Map(imports.map(run => [run.id, run.status]));
    if (finished.length) setFinishingImports(current => [...current.filter(run => !finished.some(next => next.id === run.id)), ...finished]);
  }, [tasks.rows]);
  useEffect(() => {
    const terminal = finishingImports.filter(run => !reconciledImports.current.has(run.id));
    if (!active || ((!activeImports.length || directory) && !terminal.length) || refreshingImports.current) return;
    refreshingImports.current = true;
    void loadRows().then(() => {
      terminal.forEach(run => reconciledImports.current.add(run.id));
      if (terminal.some(run => run.status === 'completed')) setFinishingImports(current => current.filter(run => run.status !== 'completed' || !terminal.some(finished => finished.id === run.id)));
      if (terminal.length) void reloadBrowse().catch(() => undefined);
    }).catch(() => undefined).finally(() => { refreshingImports.current = false; });
  }, [active, tasks.rows, finishingImports, directory, loadRows, reloadBrowse]);

  const importingRows = directory ? [] : pendingMaterialRows([...activeImports, ...finishingImports], tasks.imports, rows, filters);
  const visibleRows = rows.filter(row => !importingRows.some(pending => pending.existing === row));
  const fileRows = folderData?.files ?? [];
  const selectableRows = materials && snapshot && !pageError ? visibleRows : [];
  const selectedRows = selectableRows.filter(row => picked.has(materialKey(row)));
  useEffect(() => {
    if (selectAll.current) selectAll.current.indeterminate = selectedRows.length > 0 && selectedRows.length < selectableRows.length;
  }, [selectedRows.length, selectableRows.length, multiSelect]);
  useEffect(() => {
    if (!active || !materials) return;
    const refresh = () => { if (document.visibilityState !== 'hidden') void loadRows().catch(() => undefined); };
    const timer = window.setInterval(refresh, 5000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [active, materials, loadRows]);

  const selectFolder = (scope: FolderScope | null) => {
    setPicked(new Set());
    setNotice('');
    setFolderScope(scope);
    setFilters(current => ({ ...current, source: 'all', type: 'all', embedded: 'all', page: 1 }));
  };

  useEffect(() => {
    if (!active) return;
    const refresh = () => { void Promise.all([loadRows(), reloadBrowse()]).catch(() => undefined); };
    window.addEventListener('pmbrain:materials-imported', refresh);
    return () => window.removeEventListener('pmbrain:materials-imported', refresh);
  }, [active, loadRows, reloadBrowse]);

  useEffect(() => {
    if (!active) return;
    setPageError('');
    void loadRows().catch(() => undefined);
  }, [active, loadRows]);

  useEffect(() => {
    if (active && product) void reloadBrowse().catch(error => setPageError(error instanceof Error ? error.message : String(error)));
  }, [active, product, reloadBrowse]);

  useEffect(() => {
    const target = initialGraphTarget.current;
    if (product || !target || selected || rows.length === 0) return;
    const match = rows.find(row => row.source_id === target.source && row.slug === target.slug);
    if (match) {
      setSelected(match);
      initialGraphTarget.current = null;
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#data`);
    }
  }, [rows, selected, product]);

  useEffect(() => {
    if (!product || !active) return;
    let live = true;
    const openTarget = () => {
      const hash = window.location.hash;
      const [page, query = ''] = hash.split('?');
      if (page !== '#data') return;
      const params = new URLSearchParams(query);
      const source = params.get('source');
      const slug = params.get('slug');
      if (!source || !slug) return;
      void api.brainPages(`?${new URLSearchParams({ source, q: slug, compact: '1' })}`).then(data => {
        if (!live || window.location.hash !== hash) return;
        const match = data.rows.find(row => row.source_id === source && row.slug === slug);
        if (match) setSelected(match);
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#data`);
      }).catch(error => { if (live && window.location.hash === hash) setPageError(error instanceof Error ? error.message : String(error)); });
    };
    openTarget();
    window.addEventListener('hashchange', openTarget);
    return () => { live = false; window.removeEventListener('hashchange', openTarget); };
  }, [product, active]);

  useEffect(() => {
    if (selectedFact) {
      setFactDetail(null);
      setChunksLoading(true);
      setChunksError('');
      api.brainFact(selectedFact.id)
        .then(setFactDetail)
        .catch(e => setChunksError(e instanceof Error ? e.message : String(e)))
        .finally(() => setChunksLoading(false));
      return;
    }
    if (!selected) {
      setDetail(null);
      setFactDetail(null);
      setChunks([]);
      setSelectedChunkIndex(0);
      setChunksError('');
      return;
    }
    setChunks([]);
    setDetail(null);
    setFactDetail(null);
    setDetailTab('content');
    setSelectedChunkIndex(0);
    setChunksError('');
    setChunksLoading(true);
    Promise.all([
      api.brainPage(selected.source_id, selected.slug, filters.view === 'trash'),
      api.brainPageChunks(selected.source_id, selected.slug, filters.view === 'trash'),
    ])
      .then(([page, chunkData]) => {
        setDetail(page);
        setChunks(chunkData.rows);
      })
      .catch(e => setChunksError(e instanceof Error ? e.message : String(e)))
      .finally(() => setChunksLoading(false));
  }, [selected, selectedFact, filters.view]);

  const types = useMemo(() => {
    if (filters.view === 'facts') return [...FACT_KINDS];
    return (browse?.types ?? Object.keys(overview?.stats.pages_by_type ?? {})).filter(type => knowledgePageViewAllowsType(filters.view, type)).sort();
  }, [browse, overview, filters.view]);
  const chunkBlocks = useMemo(() => {
    if (chunks.length > 0) return chunks.map(chunk => ({ index: chunk.chunk_index, embedded: chunk.embedded }));
    if (!selected) return [];
    return Array.from({ length: selected.chunk_count }, (_, index) => ({
      index,
      embedded: index < selected.embedded_chunks,
    }));
  }, [chunks, selected]);
  const selectedChunk = useMemo(
    () => chunks.find(chunk => chunk.chunk_index === selectedChunkIndex) ?? chunks[0] ?? null,
    [chunks, selectedChunkIndex],
  );
  const pageButtons = useMemo(() => {
    const pages = new Set<number>([1, meta.pages, meta.page - 1, meta.page, meta.page + 1]);
    if (meta.page <= 4) [2, 3, 4, 5].forEach(p => pages.add(p));
    if (meta.page >= meta.pages - 3) [meta.pages - 4, meta.pages - 3, meta.pages - 2, meta.pages - 1].forEach(p => pages.add(p));
    const valid = [...pages].filter(p => p >= 1 && p <= meta.pages).sort((a, b) => a - b);
    const out: Array<number | 'ellipsis'> = [];
    valid.forEach((page, index) => {
      if (index > 0 && page - valid[index - 1] > 1) out.push('ellipsis');
      out.push(page);
    });
    return out;
  }, [meta.page, meta.pages]);
  const goToPage = (page: number) => {
    const next = Math.min(meta.pages, Math.max(1, page));
    setPicked(new Set());
    setFilters(f => ({ ...f, page: next }));
    setGotoPage(String(next));
  };
  const renderPagination = () => materials && meta.total <= 10 && !importingRows.length ? <div className="pagination"><span className="pagination-total">共 {meta.total} 条内容</span></div> : (
    <div className="pagination">
      <span className="pagination-total">共 {meta.total} 条{importingRows.length > 0 && ` · ${importingRows.length} 项导入处理中或待处理`}</span>
      <select aria-label="每页条数" value={filters.pageSize} onChange={e => { setPicked(new Set()); setFilters(f => ({ ...f, pageSize: Number(e.target.value), page: 1 })); }}>
        <option value={10}>10条/页</option>
        <option value={20}>20条/页</option>
        <option value={40}>40条/页</option>
      </select>
      <div className="pagination-pages">
        <button className="page-arrow" aria-label="上一页" disabled={meta.page <= 1} onClick={() => goToPage(meta.page - 1)}>{'<'}</button>
        {pageButtons.map((page, index) => (
          page === 'ellipsis'
            ? <span className="page-ellipsis" key={`ellipsis-${index}`}>...</span>
            : (
              <button
                key={page}
                className={`page-number ${page === meta.page ? 'active' : ''}`}
                aria-label={`第 ${page} 页`}
                aria-current={page === meta.page ? 'page' : undefined}
                onClick={() => goToPage(page)}
              >
                {page}
              </button>
            )
        ))}
        <button className="page-arrow" aria-label="下一页" disabled={meta.page >= meta.pages} onClick={() => goToPage(meta.page + 1)}>{'>'}</button>
      </div>
      <form className="pagination-jump" onSubmit={e => { e.preventDefault(); goToPage(Number(gotoPage) || 1); }}>
        <span>前往</span>
        <input aria-label="跳转页码" value={gotoPage} onChange={e => setGotoPage(e.target.value.replace(/\D/g, '').slice(0, 4))} />
        <span>页</span>
      </form>
    </div>
  );

  useEffect(() => {
    setGotoPage(String(meta.page));
  }, [meta.page]);

  const deleteSelectedPage = async () => {
    if (!selected) return;
    const confirmed = confirm([
      `把“${selected.title || selected.slug}”移出知识库？`,
      '',
      '它会立即从搜索和知识数据中隐藏，72 小时内可恢复。',
      '本地原始文件不会被删除。',
    ].join('\n'));
    if (!confirmed) return;
    setPageError('');
    try {
      if (materials) await api.trashLibraryMaterials([{ sourceId: selected.source_id, slug: selected.slug }]);
      else await api.deleteBrainPage(selected.source_id, selected.slug);
      setSelected(null);
      await refreshAfterMutation();
    } catch (error) {
      setPageError(error instanceof Error ? error.message : String(error));
    }
  };

  const restoreSelectedPage = async () => {
    if (!selected) return;
    setPageError('');
    try {
      await api.restoreBrainPage(selected.source_id, selected.slug);
      await refreshAfterMutation();
      setSelected(null);
    } catch (error) {
      setPageError(error instanceof Error ? error.message : String(error));
    }
  };

  const trashSelected = async () => {
    if (trashBusy || !trashRows.length) return;
    setTrashBusy(true);
    setTrashError('');
    try {
      await api.trashLibraryMaterials(trashRows.map(row => ({ sourceId: row.source_id, slug: row.slug })));
    } catch (error) {
      setTrashError(error instanceof Error ? error.message : String(error));
      return;
    } finally {
      setTrashBusy(false);
    }
    setNotice(`已将 ${trashRows.length} 份资料移到回收站。`);
    setTrashRows([]);
    setMultiSelect(false);
    setPicked(new Set());
    await refreshAfterMutation().catch(() => undefined);
  };

  const sources = useMemo(() => browse?.sources ?? overview?.sources ?? [], [browse, overview]);
  const browseSources = useMemo(() => sources.filter(source => source.local_path && !source.archived), [sources]);
  const currentFolder = directory && browseSources.find(source => source.id === directory.sourceId);
  const fileByPage = new Map(fileRows.flatMap(file => file.row ? [[materialKey(file.row), file] as const] : []));
  const materialRows = directory ? rows : visibleRows;
  const batch = materials && multiSelect;
  const renderFilters = () => <div className="filter-bar">
    {product ? <label className="library-search"><Search size={16} aria-hidden="true" /><input aria-label="搜索知识" value={filters.q} onChange={e => {
      setPicked(new Set()); setFilters(f => ({ ...f, q: e.target.value, page: 1 }));
    }} placeholder={materials ? '搜索资料' : isFactsView ? '搜索事实、实体或来源' : '搜索标题或关键词'} /></label> : <input aria-label="搜索知识" value={filters.q} onChange={e => setFilters(f => ({ ...f, q: e.target.value, page: 1 }))} placeholder={isFactsView ? '搜索事实、实体或来源' : '搜索 slug 或标题'} />}
    {materials ? !batch && <button type="button" className="library-secondary" onClick={() => { setNotice(''); setMultiSelect(true); }}>批量删除</button> : <>
      <select aria-label="数据源筛选" value={filters.source} onChange={e => setFilters(f => ({ ...f, source: e.target.value, page: 1 }))}>
        <option value="all">{product ? '全部数据源' : '全部 source'}</option>
        {sources.map(s => <option key={s.id} value={s.id}>{product ? sourceLabel(s) : s.id}</option>)}
      </select>
      <select aria-label="类型筛选" value={filters.type} onChange={e => setFilters(f => ({ ...f, type: e.target.value, page: 1 }))}>
        <option value="all">{isFactsView ? '全部事实类型' : '全部类型'}</option>
        {types.map(t => <option key={t} value={t} title={isFactsView ? t : pageTypeTitle(t)}>{isFactsView ? factKindLabel(t) : pageTypeLabel(t)}</option>)}
      </select>
      {product && isFactsView && <select aria-label="事实范围" value={filters.factScope} onChange={event => setFilters(f => ({ ...f, factScope: event.target.value, page: 1 }))}>
        <option value="useful">常用事实</option><option value="active">全部有效事实</option><option value="history">全部记录（含历史）</option>
      </select>}
      <select aria-label="向量化筛选" value={filters.embedded} onChange={e => setFilters(f => ({ ...f, embedded: e.target.value, page: 1 }))}>
        <option value="all">向量化不限</option><option value="yes">已向量化</option><option value="no">未完成向量化</option>
      </select>
    </>}
  </div>;

  return (
    <div className={`pm-page brain-data-page${product ? ' library-redesign' : ''}`}>
      <div className="pm-section-head">
        <div>
          <div className="pm-eyebrow">DATABASE · MARKDOWN · KNOWLEDGE</div>
          <h1>{product ? '知识库' : '知识数据'}</h1>
          <p className="pm-page-intro">
            {product ? '查看和管理资料、整理后的知识与对话事实。' : '这里展示数据库里的知识页、热记忆事实和观点记录。知识页是 Markdown；事实是 Agent 记住的独立陈述，不是页面。'}
            {!product && overview && ` 当前 ${overview.stats.page_count} 个知识页 · ${overview.stats.active_fact_count ?? 0} 条有效事实 · ${overview.stats.link_count} 条关系。`}
          </p>
        </div>
        {product && <button type="button" className="library-secondary" onClick={() => window.dispatchEvent(new Event('pmbrain:open-import'))}><Upload size={16} /> 一次性导入</button>}
      </div>
      {pageError && <div className="pm-error-text">{pageError}</div>}
      <div className="pm-card">
        <div className="knowledge-view-tabs" role="tablist" aria-label="知识数据范围">
          {[
            ...(product ? [] : [['all', '全部']]),
            ['materials', '原始资料'],
            ['structured', '结构化知识'],
            ['facts', '事实'],
            ['insights', '观点与总结'],
            ['trash', '回收站'],
          ].map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={filters.view === value}
              className={filters.view === value ? 'active' : ''}
              onClick={() => {
                if (filters.view === value) return;
                setPicked(new Set());
                setMultiSelect(false);
                setNotice('');
                setSelected(null);
                setSelectedFact(null);
                setPageError('');
                setFilters(current => ({ ...current, view: value, type: 'all', page: 1, ...(value === 'materials' && product ? { source: 'all', embedded: 'all' } : {}) }));
              }}
            >{label}</button>
          ))}
        </div>
        {filters.view === 'trash' && <p className="trash-retention-note">移出的内容保留 3 天，之后自动清空。打开详情可以撤销删除。</p>}
        {filters.view === 'materials' && !product && <p className="trash-retention-note">导入、同步和直接记录的资料。实体识别、快速维护或深度整理生成的知识归入「结构化知识」；无法确认加工来源的旧内容暂留在这里。</p>}
        {filters.view === 'structured' && <p className="trash-retention-note">{product ? '从资料中整理出的人物、组织机构、项目、概念和笔记。' : '实体识别、快速维护或深度整理生成的人物、组织机构、项目、概念和整理笔记，按已保存的加工来源分类。'}</p>}
        {filters.view === 'facts' && <p className="trash-retention-note">{product ? '可查看事实和出处。常用事实收起低价值的旧自动记录，切换筛选可查看全部记录。' : '事实来自 facts 热记忆表，不是 Markdown 页面。由 remember / extract_facts / Dream 写入，可被 recall 读回。'}</p>}
        <div className={materials ? 'library-material-grid' : undefined}>
          {product && <LibraryFolders visible={materials} active={active && materials} sources={browseSources} scope={directory} currentFolders={folderData?.folders} onSelect={selectFolder} onConnected={reloadBrowse} />}
          <div className={materials ? 'library-material-results' : undefined}>
        {directory && <div className="library-folder-current"><strong title={currentFolder ? `${currentFolder.local_path}${directory.path ? '/' + directory.path : ''}` : undefined}>{currentFolder?.name || directory.sourceId}{directory.path && ` / ${directory.path.replaceAll('/', ' / ')}`}</strong>{folderData?.auto && folderSyncStatus(folderData)}</div>}
        {renderFilters()}
        {notice && <p className="library-bulk-note" role="status">{notice}</p>}
        {batch && <div className="library-bulk-bar"><strong role="status">已选 {selectedRows.length} 份</strong><div><button type="button" onClick={() => { setMultiSelect(false); setPicked(new Set()); }}>退出多选</button><button type="button" className="library-trash-action" disabled={!selectedRows.length} onClick={() => { setTrashError(''); setTrashRows(selectedRows); }}>移到回收站</button></div></div>}
        <div className="library-table-wrap"><table className="brain-page-table">
          <thead>
            <tr>
              {batch && <th className="library-check"><input ref={selectAll} type="checkbox" aria-label="全选当前页资料" disabled={!selectableRows.length} checked={selectableRows.length > 0 && selectedRows.length === selectableRows.length} onChange={event => setPicked(new Set(event.target.checked ? selectableRows.map(materialKey) : []))} /></th>}
              <th>{isFactsView ? '事实' : product ? '名称' : '标题'}</th>
              <th>{directory ? '所在文件夹' : product ? '数据源' : 'Source'}</th>
              <th>类型</th>
              {!product && <th>{isFactsView ? '实体' : 'Chunks'}</th>}
              {!product && <th>Embedding</th>}
              <th>{filters.view === 'trash' ? '移除时间' : product ? '更新时间' : '更新'}</th>
              {product && <th>{directory ? '入库状态' : '索引状态'}</th>}
            </tr>
          </thead>
          <tbody>
            {importingRows.map(row => {
              const waiting = !row.error && (!row.run || ['running', 'queued', 'completed'].includes(row.run.status));
              const stage = row.error || (row.run?.status === 'cancelled' ? '导入已停止' : row.run?.status === 'completed' ? '正在读取结果' : row.run?.product?.stage ?? '等待导入');
              return <tr key={`import:${row.id}`} className="material-import-row" aria-label={`导入 ${row.name}`}>
                {batch && <td className="library-check" />}
                <td><span className="library-data-line">{product && <span className="library-icon"><FileText size={17} /></span>}<span><b>{row.name}</b><span className={row.error ? 'pm-error-text' : 'pm-muted'}>{stage}{row.run?.id.startsWith('task-') && <button type="button" className="material-task-link" onClick={() => taskLink(row.run!)}>查看任务</button>}</span></span></span></td>
                <td>{sources.some(source => source.id === row.sourceId) ? sourceLabel(sources.find(source => source.id === row.sourceId)) : row.sourceId}</td>
                <td>{row.type ? <span className="pm-pill">{row.type === 'directory' ? '目录' : pageTypeLabel(row.type)}</span> : '—'}</td>
                {!product && <td>{waiting ? <span className="material-cell-progress" role="status" aria-label="知识分块处理中"><LoaderCircle size={16} /></span> : row.existing?.chunk_count ?? '—'}</td>}
                {!product && <td>{waiting ? <span className="material-cell-progress" role="status" aria-label="向量化处理中"><LoaderCircle size={16} /></span> : row.existing ? `${row.existing.embedded_chunks}/${row.existing.chunk_count}` : '—'}</td>}
                <td>—</td>
                {product && <td><span className={`library-index-status ${row.error ? 'error' : 'waiting'}`}>{waiting && <LoaderCircle size={13} className="library-spinner" />}{waiting ? '处理中' : row.error ? '未完成' : '已停止'}</span>{row.existing && <small className="library-index-count">{row.existing.embedded_chunks}/{row.existing.chunk_count} 分块</small>}</td>}
              </tr>;
            })}
            {isFactsView
              ? (factRows.length === 0
                ? (
                  <tr>
                    <td colSpan={product ? 5 : 6}>
                      <div className="pm-empty compact-empty">
                        {pageError
                          ? '事实列表读取失败，见上方错误。' : !snapshot ? '正在读取事实…'
                          : product ? '还没有可显示的热记忆事实。对话和知识整理中记下的事实会出现在这里。' : '还没有可显示的热记忆事实。Agent 调用 remember，或对会话页执行 extract_facts 后会出现在这里。'}
                      </div>
                    </td>
                  </tr>
                )
                : factRows.map(row => (
                <tr
                  key={`fact:${row.id}`}
                  tabIndex={0}
                  aria-label={`查看事实 ${row.id}`}
                  onClick={() => { setSelected(null); setSelectedFact(row); }}
                  onKeyDown={event => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      setSelected(null);
                      setSelectedFact(row);
                    }
                  }}
                >
                  <td>
                    <span className="library-data-line">{product && <span className="library-icon"><Tags size={17} /></span>}<span><b>{row.fact}</b>
                    <span className="pm-muted mono">#{row.id} · {product && row.entity_slug ? `${row.entity_slug} · ` : ''}{row.source}</span>
                    {row.expired_at ? <span className="pm-muted">已失效</span> : factTtlHint(row.valid_until) ? <span className="pm-muted">{factTtlHint(row.valid_until)}</span> : null}
                    </span></span>
                  </td>
                  <td>{product && sources.some(source => source.id === row.source_id) ? sourceLabel(sources.find(source => source.id === row.source_id)) : row.source_id}</td>
                  <td><span className="pm-pill">{factKindLabel(row.kind)}</span></td>
                  {!product && <td>{row.entity_slug || '—'}</td>}
                  {!product && <td>{row.embedded ? '1/1' : '0/1'}</td>}
                  <td>{formatDate(row.created_at)}</td>
                  {product && <td><span className={`library-index-status ${row.embedded ? 'ready' : 'waiting'}`}>{row.embedded ? '已就绪' : '待补齐'}</span><small className="library-index-count">{row.embedded ? '1/1' : '0/1'} 向量</small></td>}
                </tr>
              )))
              : materialRows.map(row => (
              <tr
                key={`${row.source_id}:${row.slug}`}
                className={batch && picked.has(materialKey(row)) ? 'library-picked' : undefined}
                tabIndex={0}
                aria-label={`查看 ${row.title || row.slug}`}
                onClick={() => { setSelectedFact(null); setSelected(row); }}
                onKeyDown={event => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    setSelectedFact(null);
                    setSelected(row);
                  }
                }}
              >
                {batch && <td className="library-check" onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}><input type="checkbox" aria-label={`选择 ${row.title || row.slug}`} disabled={!selectableRows.includes(row)} checked={picked.has(materialKey(row))} onChange={event => {
                  const checked = event.target.checked;
                  setPicked(previous => { const next = new Set(previous); if (checked) next.add(materialKey(row)); else next.delete(materialKey(row)); return next; });
                }} /></td>}
                <td><span className="library-data-line">{product && <span className="library-icon">{filters.view === 'structured' ? <Link2 size={17} /> : <FileText size={17} />}</span>}<span><b>{fileByPage.get(materialKey(row))?.name ?? (row.title || row.slug)}</b>{!directory && <span className="pm-muted mono">{materials && row.preview ? row.preview.split(/\r?\n/).find(line => line.trim() && !line.trim().startsWith('#'))?.trim().slice(0, 100) || row.slug : row.slug}</span>}</span></span></td>
                <td>{directory ? directory.path.split('/').at(-1) || currentFolder?.name || directory.sourceId : sources.some(source => source.id === row.source_id) ? sourceLabel(sources.find(source => source.id === row.source_id)) : row.source_id}</td>
                <td><span className="pm-pill" title={pageTypeTitle(row.type)}>{pageTypeLabel(row.type)}</span></td>
                {!product && <td>{row.chunk_count}</td>}
                {!product && <td>{row.embedded_chunks}/{row.chunk_count}</td>}
                <td>{formatDate(filters.view === 'trash' ? row.deleted_at : row.updated_at)}</td>
                {directory ? <td>{folderFileStatus(fileByPage.get(materialKey(row)))}</td> : product && <td><span className={`library-index-status ${row.chunk_count > 0 && row.embedded_chunks >= row.chunk_count ? 'ready' : 'waiting'}`}>{row.chunk_count > 0 && row.embedded_chunks >= row.chunk_count ? '已就绪' : '待补齐'}</span><small className="library-index-count">{row.embedded_chunks}/{row.chunk_count} 分块</small></td>}
              </tr>
            ))}
            {directory && fileRows.filter(file => !file.row).map(file => <tr key={file.name} className="library-local-file">
              {batch && <td className="library-check" />}<td><span className="library-data-line"><span className="library-icon"><FileText size={17} /></span><span><b>{file.name}</b></span></span></td>
              <td>{directory.path.split('/').at(-1) || currentFolder?.name || directory.sourceId}</td><td><span className="pm-pill">{file.name.split('.').length > 1 ? file.name.split('.').at(-1)?.toUpperCase() : '文件'}</span></td><td>—</td>
              <td>{folderFileStatus(file)}</td>
            </tr>)}
            {product && !isFactsView && !materialRows.length && !fileRows.length && !importingRows.length && <tr><td colSpan={batch ? 6 : 5}><div className="pm-empty compact-empty library-empty">{!snapshot && !pageError ? <span role="status">正在读取{materials ? '资料' : '知识'}…</span> : <><FileText size={28} aria-hidden="true" /><strong>{pageError ? '知识列表读取失败' : filters.view === 'trash' ? '回收站是空的' : '没有符合条件的内容'}</strong><span>{pageError ? '请查看上方错误信息。' : filters.view === 'trash' ? '移出的内容会在这里保留 3 天。' : directory && !filters.q && folderData?.folders.length ? '选择左侧的子文件夹查看资料。' : '换个关键词，或调整上方筛选条件。'}</span></>}</div></td></tr>}
          </tbody>
        </table></div>
        {(snapshot || importingRows.length > 0) && renderPagination()}
          </div>
        </div>
      </div>
      {active && !!trashRows.length && <LibraryTrashDialog titles={trashRows.map(row => row.title || row.slug)} busy={trashBusy} error={trashError} onClose={() => setTrashRows([])} onConfirm={() => void trashSelected()} />}
      {selectedFact && (
        <>
          <div className="drawer-overlay" onClick={() => setSelectedFact(null)} />
          <div ref={dialogRef} className="drawer light-drawer knowledge-drawer" role="dialog" aria-modal="true" aria-label="事实详情">
            <button className="drawer-close" aria-label="关闭事实详情" onClick={() => setSelectedFact(null)}>×</button>
            <div className="knowledge-drawer-head">
              <div>
                <div className="pm-eyebrow">{selectedFact.source_id} / 事实 #{selectedFact.id}</div>
                <h2>{factKindLabel(selectedFact.kind)}</h2>
              </div>
            </div>
            <div className="page-detail-summary">
              <div><span>Source</span><b>{selectedFact.source_id}</b></div>
              <div><span>类型</span><b>{factKindLabel(selectedFact.kind)}</b></div>
              <div><span>可见性</span><b>{(factDetail ?? selectedFact).visibility === 'world' ? '共享' : '私有'}</b></div>
              <div><span>记录</span><b>{formatDate(selectedFact.created_at)}</b></div>
            </div>
            {chunksLoading && <div className="pm-empty compact-empty">正在读取事实...</div>}
            {chunksError && <div className="pm-error-text">{chunksError}</div>}
            {!chunksLoading && (
              <div className="knowledge-meta-view">
                <section>
                  <h3>事实内容</h3>
                  <p>{(factDetail ?? selectedFact).fact}</p>
                </section>
                <section>
                  <h3>出处与挂载</h3>
                  <div className="pm-kv"><span>来源说明</span><b>{(factDetail ?? selectedFact).source}</b></div>
                  <div className="pm-kv"><span>实体</span><b>{(factDetail ?? selectedFact).entity_slug || '未挂实体'}</b></div>
                  <div className="pm-kv"><span>事件类型</span><b>{(factDetail ?? selectedFact).event_type || '—'}</b></div>
                  <div className="pm-kv"><span>知识页</span><b>{(factDetail ?? selectedFact).source_markdown_slug || '仅数据库记录'}</b></div>
                  <div className="pm-kv"><span>向量</span><b>{(factDetail ?? selectedFact).embedded ? '已向量化' : '未向量化'}</b></div>
                  {factDetail?.context && <div className="pm-kv"><span>上下文</span><b>{factDetail.context}</b></div>}
                </section>
              </div>
            )}
          </div>
        </>
      )}
      {selected && (
        <>
          <div className="drawer-overlay" onClick={() => setSelected(null)} />
          <div ref={dialogRef} className="drawer light-drawer knowledge-drawer" role="dialog" aria-modal="true" aria-label={selected.title || selected.slug}>
            <button className="drawer-close" aria-label="关闭知识详情" onClick={() => setSelected(null)}>×</button>
            <div className="knowledge-drawer-head">
              <div>
                <div className="pm-eyebrow">{selected.source_id} / {selected.slug}</div>
                <h2>{selected.title || selected.slug}</h2>
              </div>
              {filters.view === 'trash'
                ? <button className="restore-text-button" onClick={() => void restoreSelectedPage()}>撤销删除</button>
                : <button className="danger-text-button" onClick={() => void deleteSelectedPage()}>移出知识库</button>}
            </div>
            <div className="page-detail-summary">
              <div><span>Source</span><b>{selected.source_id}</b></div>
              <div><span>类型</span><b title={pageTypeTitle(selected.type)}>{pageTypeLabel(selected.type)}</b></div>
              <div><span>Chunk</span><b>{selected.embedded_chunks}/{selected.chunk_count}</b></div>
              <div><span>更新</span><b>{formatDate(selected.updated_at)}</b></div>
            </div>
            <div className="drawer-tabs" role="tablist">
              <button role="tab" aria-selected={detailTab === 'content'} className={detailTab === 'content' ? 'active' : ''} onClick={() => setDetailTab('content')}>Markdown 内容</button>
              <button role="tab" aria-selected={detailTab === 'knowledge'} className={detailTab === 'knowledge' ? 'active' : ''} onClick={() => setDetailTab('knowledge')}>观点与信息</button>
              <button role="tab" aria-selected={detailTab === 'chunks'} className={detailTab === 'chunks' ? 'active' : ''} onClick={() => setDetailTab('chunks')}>切片状态</button>
            </div>
            {chunksLoading && <div className="pm-empty compact-empty">正在读取 chunk 内容...</div>}
            {chunksError && <div className="pm-error-text">{chunksError}</div>}
            {!chunksLoading && !chunksError && detailTab === 'content' && (
              <article className="knowledge-markdown">
                <MarkdownArticle markdown={detail?.compiled_truth || selected.preview || '暂无 Markdown 内容。'} />
                {detail?.timeline && <><h3>时间线</h3><MarkdownArticle markdown={detail.timeline} /></>}
              </article>
            )}
            {!chunksLoading && !chunksError && detailTab === 'knowledge' && (
              <div className="knowledge-meta-view">
                <section>
                  <h3>关联事实</h3>
                  {detail?.facts?.length ? detail.facts.map(item => (
                    <article className="take-summary-row" key={item.id}>
                      <span>#{item.id} · {factKindLabel(item.kind)}{item.event_type ? ` · ${item.event_type}` : ''} · {item.visibility === 'world' ? '共享' : '私有'}</span>
                      <p>{item.fact}</p>
                      <small>{item.source}</small>
                    </article>
                  )) : <div className="pm-empty compact-empty">这个页面暂时没有挂载热记忆事实。</div>}
                </section>
                <section>
                  <h3>关联观点</h3>
                  {detail?.takes.length ? detail.takes.map(take => (
                    <article className="take-summary-row" key={take.row_num}>
                      <span>#{take.row_num} · {take.kind}</span>
                      <p>{take.claim}</p>
                      <small>{take.holder} · 权重 {take.weight}</small>
                    </article>
                  )) : <div className="pm-empty compact-empty">这个页面暂时没有独立观点记录。</div>}
                </section>
                <section>
                  <h3>页面信息</h3>
                  <div className="pm-kv"><span>来源目录</span><b>{detail?.source_path ?? '未绑定本地目录'}</b></div>
                  <div className="pm-kv"><span>来源类型</span><b>{detail?.source_kind ?? detail?.page_kind ?? '-'}</b></div>
                  <div className="pm-kv"><span>来源地址</span><b>{detail?.source_uri ?? '-'}</b></div>
                  <details className="metadata-details"><summary>查看 Frontmatter</summary><pre>{JSON.stringify(detail?.frontmatter ?? selected.frontmatter, null, 2)}</pre></details>
                </section>
              </div>
            )}
            {!chunksLoading && !chunksError && detailTab === 'chunks' && (
              <div className="chunk-detail-view">
                <p className="pm-hint">切片用于搜索召回。这里保留技术检查入口，但正文请优先在“Markdown 内容”中阅读。</p>
                <div className="chunk-blocks">
                  {chunkBlocks.map(block => (
                    <button
                      key={block.index}
                      className={`${block.embedded ? 'embedded' : ''} ${block.index === selectedChunkIndex ? 'active' : ''}`}
                      onClick={() => setSelectedChunkIndex(block.index)}
                      title={`Chunk ${block.index + 1}: ${block.embedded ? '已向量化' : '未向量化'}`}
                    >{block.index + 1}</button>
                  ))}
                </div>
                <div className="chunk-content-head">
                  <h3>Chunk {selectedChunk ? selectedChunk.chunk_index + 1 : selectedChunkIndex + 1}</h3>
                  {selectedChunk && <span>{selectedChunk.chunk_source}{selectedChunk.token_count ? ` · ${selectedChunk.token_count} tokens` : ''}</span>}
                </div>
                <div className="pm-preview chunk-preview">{selectedChunk?.chunk_text || selected.preview || '无正文预览'}</div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

