import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Box, Cable, CircleHelp, Database, FileText, Home, Library, MessageCircle, Link, ListTodo, Monitor, Moon, PanelLeftClose, PanelLeftOpen, PenLine, RefreshCw, Search, Settings, ShieldCheck, SlidersHorizontal, Sun, Waypoints } from 'lucide-react';
import { useServiceAvailability } from './useServiceAvailability';
import { TaskActivityProvider } from './TaskActivity';
const SettingsPage = React.lazy(() => import('../pages/Settings').then(module => ({ default: module.SettingsPage })));
const AppearanceSettings = React.lazy(() => import('../pages/Settings').then(module => ({ default: module.AppearanceSettings })));
import { desktopApi } from '../lib/product-fetch';
import { applyThemeMode, readThemeMode, storeThemeMode, type ThemeMode } from '../lib/theme';
import { useDesktopTheme } from '../lib/use-desktop-theme';
import type { SidecarState, StartupProgress } from '../../../desktop/src/preload/index';
import type { UpdateState } from '../../../shared/contracts/updates';
import { PRODUCT_VERSION } from './product-version';
import { settingGroupNames, visibleSettingItems, SETTINGS_RETURN_KEY, nextSettingsOrigin, settingsReturnTarget } from './settings-nav';
import { assistantTarget, CREATE_RETURN_KEY, IMPORT_RETURN_KEY, libraryMode, maintenanceView, NAV_COLLAPSED_KEY } from './home-model';
import { HomePage } from './HomePage';
import { MaintenanceDialog, StatusChip } from './MaintenanceStatus';
import './home.css';

const ExistingPages = React.lazy(() => import('../App').then(module => ({ default: module.App })));
const BrainDataPage = React.lazy(() => import('../pages/BrainData').then(module => ({ default: module.BrainDataPage })));
const ImportMaterials = React.lazy(() => import('./ImportMaterials').then(module => ({ default: module.ImportMaterials })));
const ConnectionCenterPage = React.lazy(() => import('../pages/Connection').then(module => ({ default: module.ConnectionCenterPage })));
const ModelServices = React.lazy(() => import('./ModelServices').then(module => ({ default: module.ModelServices })));
const SkillCenter = React.lazy(() => import('./SkillCenter').then(module => ({ default: module.SkillCenter })));
const HelpPage = React.lazy(() => import('./HelpPage').then(module => ({ default: module.HelpPage })));
const DesktopSettings = React.lazy(() => import('./DesktopSettings').then(module => ({ default: module.DesktopSettings })));
const Workbench = React.lazy(() => import('../workbench/Workbench').then(module => ({ default: module.Workbench })));
const CreateLibrary = React.lazy(() => import('./CreateLibrary').then(module => ({ default: module.CreateLibrary })));
const Diagnostics = React.lazy(() => import('./Diagnostics').then(module => ({ default: module.DiagnosticsPage })));
const settingItems = [
  { key: 'models', label: '模型服务', group: 'AI 与模型', icon: Box, desktop: true },
  { key: 'model-roles', label: '知识库模型配置', group: 'AI 与模型', icon: SlidersHorizontal, desktop: true },
  { key: 'skills', label: '技能管理', group: 'AI 与模型', icon: Library },
  { key: 'general', label: '通用设置', group: '偏好', icon: Settings },
  { key: 'knowledge', label: '知识库设置', group: '知识库', icon: Database },
  { key: 'basic', label: '数据库与资料目录', group: '知识库', icon: SlidersHorizontal, desktop: true },
  { key: 'dream', label: '整理设置', group: '知识整理', icon: FileText },
  { key: 'integrations', label: 'MCP 接入', group: '连接与服务', icon: Link, desktop: true },
  { key: 'system', label: '网络与连接', group: '系统', icon: Monitor, desktop: true },
  { key: 'updates', label: '软件更新', group: '系统', icon: RefreshCw, desktop: true },
  { key: 'repair', label: '数据备份与修复', group: '系统', icon: ShieldCheck, desktop: true },
  { key: 'diagnostics', label: '诊断与日志', group: '系统', icon: FileText },
];
const desktopPanels = [ 'basic', 'integrations', 'system', 'updates', 'repair', 'recovery'];
const currentPage = () => window.location.hash.replace(/^#/, '').split('?')[0] || 'home';
const settingKey = (page: string) => page.startsWith('settings-') ? page.slice(9) : 'models';
const shellPages = new Set(['home', 'create', 'assistant', 'import', 'docs', 'knowledge-import']);
const legacyMobileQuery = '(max-width: 767px) and (hover: none) and (pointer: coarse)';
const primaryNav = [
  [Home, '首页', 'home'],
  [Database, '知识库', 'data'],
  [Waypoints, '知识图谱', 'graph'],
  [PenLine, '知识整理', 'dream'],
  [MessageCircle, '知识助手', 'assistant'],
  [Cable, 'MCP 接入', 'mcp'],
  [ListTodo, '任务中心', 'tasks'],
] as const;

export function ProductApp() {
  const desktop = desktopApi();
  const [page, setPage] = useState(currentPage);
  const [legacyMobile, setLegacyMobile] = useState(() => !desktop && window.matchMedia(legacyMobileQuery).matches);
  const [theme, setTheme] = useState<ThemeMode>(readThemeMode);
  const [desktopTheme, setDesktopTheme] = useState<'light' | 'dark'>();
  const [service, setService] = useState<SidecarState | null>(null);
  const availability = useServiceAvailability(service?.phase);
  const [needsSetup, setNeedsSetup] = useState<boolean | null>(desktop ? null : false);
  const [startup, setStartup] = useState<StartupProgress | null>(null);
  const [update, setUpdate] = useState<UpdateState | null>(null);
  const [stateError, setStateError] = useState('');
  const [setupError, setSetupError] = useState('');
  const [setupLoading, setSetupLoading] = useState(false);
  const setupRequest = useRef(0);
  const [filter, setFilter] = useState('');
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(NAV_COLLAPSED_KEY) !== '0');
  const [maintenanceOpen, setMaintenanceOpen] = useState(false);
  const [restarting,setRestarting]=useState(false);
  const [restartError,setRestartError]=useState('');
  const restartService=async()=>{
    if(!desktop)return;
    setRestarting(true);setRestartError('');
    try{await desktop.retry();setService(await desktop.getState());}
    catch(error){setRestartError(error instanceof Error?error.message:String(error));}
    finally{setRestarting(false);}
  };
  const [healthOpen, setHealthOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const readSetup = async () => {
    if (!desktop) return;
    const request = ++setupRequest.current;
    setSetupLoading(true); setSetupError('');
    try {
      const result = await desktop.getSetup(true);
      if (request === setupRequest.current) setNeedsSetup(result.setup.needsSetup);
    } catch (error) {
      if (request === setupRequest.current) setSetupError(error instanceof Error ? error.message : String(error));
    } finally { if (request === setupRequest.current) setSetupLoading(false); }
  };
  const previousPage = useRef(['import', 'knowledge-import'].includes(page) ? 'home' : page);
  const previousTarget=useRef(window.location.hash.slice(1)||'home');
  const navigate = (target: string) => {
    if (['import', 'knowledge-import'].includes(target)) { setImportOpen(true); return; }
    window.location.hash = target; setPage(target.split('?')[0]);
  };
  const isSettings = page === 'settings' || page.startsWith('settings-') || page === 'config';
  const category = page === 'config' ? 'models' : settingKey(page);
  const menuMcp = Boolean(desktop) && page === 'mcp' && !isSettings;
  const settingsDesktop = Boolean(desktop) && isSettings && (category === 'general' || (category !== 'integrations' && desktopPanels.includes(category)));
  const desktopPanel = menuMcp ? 'integrations' : category === 'general' ? 'desktop-behavior' : (desktopPanels.includes(category) ? category : 'models');
  const visited = useRef({ models: false, assistant: false, desktop: false, importing: false, library: false });
  visited.current.models ||= isSettings && ['models', 'model-roles'].includes(category);
  visited.current.assistant ||= readyForAssistant();
  visited.current.desktop ||= menuMcp || settingsDesktop;
  visited.current.importing ||= importOpen;
  function readyForAssistant() { return !isSettings && assistantTarget(page); }
  const slots = useRef({ park: null as HTMLDivElement | null, menu: null as HTMLDivElement | null, settings: null as HTMLDivElement | null });
  const host = useRef<HTMLDivElement | null>(null);
  const [hostReady, setHostReady] = useState(false);
  const activeSlot = menuMcp ? 'menu' : settingsDesktop ? 'settings' : 'park';
  const activeSlotRef = useRef(activeSlot);
  activeSlotRef.current = activeSlot;
  const placeHost = (slot: 'park' | 'menu' | 'settings', node: HTMLDivElement | null) => {
    slots.current[slot] = node;
    if (!desktop || !node || activeSlotRef.current !== slot) return;
    host.current ??= Object.assign(document.createElement('div'), { className: 'desktop-settings-host' });
    node.appendChild(host.current);
    setHostReady(true);
  };
  const bind = useRef({
    park: (node: HTMLDivElement | null) => placeHost('park', node),
    menu: (node: HTMLDivElement | null) => placeHost('menu', node),
    settings: (node: HTMLDivElement | null) => placeHost('settings', node),
  }).current;
  useLayoutEffect(() => {
    if (!desktop) return;
    host.current ??= Object.assign(document.createElement('div'), { className: 'desktop-settings-host' });
    const target = slots.current[activeSlot];
    if (!target) return;
    if (host.current.parentElement !== target) target.appendChild(host.current);
    setHostReady(true);
  }, [desktop, activeSlot]);
  const ready = availability.serviceReady;
  visited.current.library ||= ready && page === 'data';
  useEffect(() => {
    const target = sessionStorage.getItem(IMPORT_RETURN_KEY);
    if (!isSettings && target && currentPage() === target.split('?')[0]) {
      sessionStorage.removeItem(IMPORT_RETURN_KEY);
      setImportOpen(true);
    }
  }, [page, isSettings]);
  const mode = libraryMode(Boolean(desktop), needsSetup);
  const maintenance = maintenanceView({ startup, servicePhase: service?.phase ?? null, updatePhase: update?.phase ?? null, updateMessage: update?.message, needsSetup: needsSetup === true });
  useEffect(() => {
    if (desktop) return;
    const query = window.matchMedia(legacyMobileQuery);
    const updateMobile = () => setLegacyMobile(query.matches);
    updateMobile();
    query.addEventListener('change', updateMobile);
    return () => query.removeEventListener('change', updateMobile);
  }, [desktop]);
  useEffect(() => {
    if (legacyMobile) return;
    const updatePage = () => {
      const next = currentPage();
      const target=window.location.hash.slice(1)||'home';
      const origin=nextSettingsOrigin(previousTarget.current,target,sessionStorage.getItem(SETTINGS_RETURN_KEY));
      if(origin!==null)sessionStorage.setItem(SETTINGS_RETURN_KEY,origin);
      previousTarget.current=target;
      if (['import', 'knowledge-import'].includes(next)) { setImportOpen(true); window.location.hash = previousPage.current; setPage(previousPage.current); }
      else { previousPage.current = next; setPage(next); }
    };
    const openImport = () => setImportOpen(true);
    updatePage();
    window.addEventListener('hashchange', updatePage);
    window.addEventListener('pmbrain:open-import', openImport);
    return () => { window.removeEventListener('hashchange', updatePage); window.removeEventListener('pmbrain:open-import', openImport); };
  }, [legacyMobile]);
  useEffect(() => {
    const stop = applyThemeMode(desktopTheme ?? theme);
    if (desktopTheme) document.documentElement.dataset.themeMode = theme;
    return stop;
  }, [theme, desktopTheme]);
  useDesktopTheme(!desktop && !legacyMobile && page !== 'login', setTheme, page);
  useEffect(() => {
    if (!healthOpen) return;
    const close = () => setHealthOpen(false);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [healthOpen]);
  useEffect(() => {
    if (!desktop) return;
    const fail = (error: unknown) => setStateError(String(error));
    void desktop.getState().then(setService).catch(fail);
    void readSetup();
    const syncTheme = (next: { source: ThemeMode; resolved: 'light' | 'dark' }) => { setTheme(next.source); setDesktopTheme(next.resolved); };
    void desktop.getTheme().then(syncTheme).catch(fail);
    void desktop.getStartupProgress().then(setStartup).catch(() => undefined);
    void desktop.getUpdateState().then((state: UpdateState | null) => { if (state) setUpdate(state); }).catch(() => undefined);
    const unsubscribe = desktop.onState((next: SidecarState) => { setService(next); if (next.phase === 'ready') setNeedsSetup(false); });
    const unsubscribeTheme = desktop.onThemeState(syncTheme);
    const unsubscribeNavigation = desktop.onNavigate(navigate);
    const unsubscribePanel = desktop.onShowPanel((panel: string) => navigate(`settings-${panel}`));
    const unsubscribeUpdates = desktop.onShowUpdates(() => navigate('settings-updates'));
    const unsubscribeStartup = desktop.onStartupProgress(setStartup);
    const unsubscribeUpdateState = desktop.onUpdateState(setUpdate);
    const showPanel = (event: Event) => navigate(`settings-${(event as CustomEvent<string>).detail}`);
    window.addEventListener('pmbrain:settings-panel', showPanel);
    return () => { setupRequest.current++; unsubscribe(); unsubscribeTheme(); unsubscribeNavigation(); unsubscribePanel(); unsubscribeUpdates(); unsubscribeStartup(); unsubscribeUpdateState(); window.removeEventListener('pmbrain:settings-panel', showPanel); };
  }, []);
  const resolvedTheme = desktopTheme ?? (theme === 'system' ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : theme);
  const changeTheme = (next: ThemeMode) => {
    if (desktop) void desktop.setTheme(next).then(() => setTheme(next)).catch((error: unknown) => setStateError(String(error)));
    else { storeThemeMode(next); setTheme(next); }
  };
  const toggleNav = () => setCollapsed(current => {
    const next = !current;
    localStorage.setItem(NAV_COLLAPSED_KEY, next ? '1' : '0');
    return next;
  });
  const leaveSettings = () => {
    const target = settingsReturnTarget(sessionStorage.getItem(SETTINGS_RETURN_KEY),sessionStorage.getItem(CREATE_RETURN_KEY));
    sessionStorage.removeItem(SETTINGS_RETURN_KEY);
    sessionStorage.removeItem(CREATE_RETURN_KEY);
    navigate(target);
  };
  if (legacyMobile || (page === 'login' && !desktop)) return <React.Suspense fallback={<p role="status">正在打开页面…</p>}><ExistingPages /></React.Suspense>;
  const visibleSettings = visibleSettingItems(settingItems, filter, Boolean(desktop));
  const settingGroups = settingGroupNames(visibleSettings);
  const showEmbedded = ready && !isSettings && page !== 'data' && !shellPages.has(page) && !menuMcp;
  const showLibrary = ready && page === 'data';
  const status = maintenance.visible
    ? <StatusChip kind="busy" label={maintenance.title} onClick={() => setMaintenanceOpen(true)} />
    : mode === 'ready' && availability.databaseReady
      ? <span className="home-health-anchor"><StatusChip kind="ready" label="知识库 · 正常" onClick={() => setHealthOpen(open => !open)} />{healthOpen && <div className="home-health-menu" onClick={event => event.stopPropagation()}><p>知识库服务正在运行。</p><button type="button" onClick={() => { setHealthOpen(false); navigate(desktop ? 'settings-system' : 'settings-knowledge'); }}>{desktop ? '打开系统设置' : '打开知识库设置'}</button></div>}</span>
      : ready && mode === 'ready' ? <StatusChip kind="busy" label="知识库正在准备" onClick={() => setMaintenanceOpen(true)} /> : null;
  return <TaskActivityProvider enabled={ready && needsSetup !== true}><React.Suspense fallback={<p className="pm-empty" role="status">正在打开页面…</p>}><div data-page={page} className={`product-app ${['home', 'assistant', 'data', 'dream'].includes(page) ? 'design-refresh' : ''} ${isSettings ? 'settings-open' : ''} ${collapsed ? 'nav-collapsed' : ''}`}>
    <aside className="product-nav" hidden={isSettings}>
      <button type="button" className="nav-collapse" aria-expanded={!collapsed} aria-label={collapsed ? '展开菜单' : '收起菜单'} onClick={toggleNav}>{collapsed ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}</button>
      <div className="product-brand"><span>P</span><b>PMBrain</b></div>
      <div className="product-nav-label">工作空间</div>
      <nav aria-label="PMBrain 主导航">{primaryNav.map(([Icon, label, target]) => <button key={target} type="button" className={((target === 'assistant' && assistantTarget(page)) || (target === 'home' && (page === 'home' || page === 'create')) || page === target) ? 'active' : ''} aria-label={label} title={collapsed ? label : undefined} onClick={() => navigate(target)}><Icon /><span>{label}</span></button>)}<hr /><button type="button" className={page === 'docs' ? 'active' : ''} aria-label="帮助支持" title={collapsed ? '帮助支持' : undefined} onClick={() => navigate('docs')}><CircleHelp /><span>帮助支持</span></button><button type="button" className={isSettings ? 'active' : ''} aria-label="设置" title={collapsed ? '设置' : undefined} onClick={() => { sessionStorage.removeItem(CREATE_RETURN_KEY); navigate('settings-models'); }}><Settings /><span>设置</span></button></nav>
      <div className="product-nav-bottom"><button type="button" className="product-theme-toggle" aria-label="切换主题" title="切换浅色或深色" onClick={() => changeTheme(resolvedTheme === 'dark' ? 'light' : 'dark')}>{resolvedTheme === 'dark' ? <Sun /> : <Moon />}<span>{resolvedTheme === 'dark' ? '切换浅色' : '切换深色'}</span></button><small className="product-nav-version">v{PRODUCT_VERSION}</small></div>
    </aside>
    <main className={`product-main ${isSettings ? 'is-settings' : ''}`}>
      {['home', 'data', 'dream'].includes(page) && <header className="product-page-header"><strong>{({ home: '首页', data: '知识库', dream: '知识整理' } as Record<string, string>)[page]}</strong><div>{page === 'home' && status}</div></header>}
      {stateError && <div className="product-error" role="alert">{stateError}</div>}
      {setupError && <div className="product-error" role="alert">{setupError}<button type="button" className="pm-ghost" disabled={setupLoading} onClick={() => void readSetup()}>重试读取配置</button></div>}
      <MaintenanceDialog view={maintenance} open={maintenanceOpen} onClose={() => setMaintenanceOpen(false)} onRecover={() => { setMaintenanceOpen(false); navigate(service?.phase === 'failed' ? 'settings-recovery' : 'settings-updates'); }} onRestart={desktop&&service?.phase==='failed'&&service.category==='transient'?()=>void restartService():undefined} restarting={restarting} restartError={restartError} />
      {page !== 'home' && maintenance.visible && <div className="maintenance-banner"><StatusChip kind="busy" label={maintenance.title} onClick={() => setMaintenanceOpen(true)} /></div>}
      <section hidden={!isSettings} className="product-settings">
        <header className="settings-topbar"><button onClick={leaveSettings}><ArrowLeft size={17} />返回</button></header>
        <div className="product-settings-grid"><aside className="product-categories"><h2>设置</h2><label><Search size={20} /><input aria-label="搜索设置" placeholder="搜索设置…" value={filter} onChange={event => setFilter(event.target.value)} /></label>{settingGroups.map(group => <section key={group}><h3>{group}</h3>{visibleSettings.filter(item => item.group === group).map(item => <button className={category === item.key ? 'active' : ''} key={item.key} onClick={() => navigate(`settings-${item.key}`)}><item.icon size={18} />{item.label}</button>)}</section>)}{filter.trim() && !settingGroups.length && <p className="empty-search">没有匹配的设置</p>}</aside>
          <div className={`product-settings-body ${['models', 'model-roles'].includes(category) ? 'has-model-services' : ''}`}>
            {isSettings && category === 'general' && <AppearanceSettings themeMode={theme} onThemeModeChange={changeTheme} />}
            {isSettings && category === 'integrations' && <div className="settings-mcp"><ConnectionCenterPage /></div>}
            {isSettings && category === 'diagnostics' && <Diagnostics />}
            {isSettings && category === 'skills' && <React.Suspense fallback={<p role="status">正在打开技能管理…</p>}><SkillCenter /></React.Suspense>}
            <div ref={bind.settings} className="desktop-settings-slot" hidden={!settingsDesktop} />
            {isSettings && ['knowledge', 'dream'].includes(category) && ready && <SettingsPage section={category as 'knowledge' | 'dream'} themeMode={theme} onThemeModeChange={changeTheme} />}
            <div className="model-settings-host" hidden={!isSettings || !['models', 'model-roles'].includes(category)}>{visited.current.models && <ModelServices mode={category === 'model-roles' ? 'roles' : 'services'} />}</div>
          </div></div>
      </section>
      {!isSettings && page === 'home' && mode === 'loading' && <section className="home-page"><p>{setupError ? '还不能确认知识库配置，请重试读取。' : '正在打开首页…'}</p></section>}
      {!isSettings && page === 'home' && mode !== 'loading' && <HomePage mode={mode} ready={ready} databaseReady={availability.databaseReady} status={status} onCreate={intent => navigate(intent ? `create?intent=${intent}` : 'create')} onBring={() => navigate('settings-basic')} onOpen={navigate} />}
      {(page === 'create' || (isSettings && sessionStorage.getItem(CREATE_RETURN_KEY))) && <div className="product-create-host" hidden={page !== 'create'}><CreateLibrary visible={page === 'create'} onDone={navigate} onCreated={() => setNeedsSetup(false)} onOpenSettings={panel => navigate(`settings-${panel}`)} /></div>}
      <div hidden={isSettings || !assistantTarget(page)} className="product-workbench">
        {visited.current.assistant && <Workbench serviceReady={ready} databaseReady={availability.databaseReady} />}
      </div>
      {!isSettings && page === 'docs' && <HelpPage />}
      {ready && visited.current.importing && <ImportMaterials open={importOpen} onClose={() => setImportOpen(false)} onConfigureModels={() => { sessionStorage.setItem(IMPORT_RETURN_KEY, window.location.hash.slice(1) || 'home'); setImportOpen(false); navigate('settings-model-roles'); }} />}
      {showEmbedded && <div className="product-existing"><React.Suspense fallback={<p className="pm-empty" role="status">正在打开页面…</p>}><ExistingPages embedded /></React.Suspense></div>}
      {visited.current.library && <div hidden={!showLibrary} className="product-existing"><div className="app"><div className="main"><React.Suspense fallback={<p className="pm-empty" role="status">正在打开知识库…</p>}><BrainDataPage product active={showLibrary} /></React.Suspense></div></div></div>}
      <div ref={bind.menu} className="product-mcp-page" hidden={!menuMcp} />
      <div ref={bind.park} className="desktop-settings-park" hidden />
      {desktop && visited.current.desktop && hostReady && host.current && createPortal(<DesktopSettings theme={desktopTheme ?? theme} panel={desktopPanel} visible={menuMcp || settingsDesktop} />, host.current)}
    </main>
  </div></React.Suspense></TaskActivityProvider>;
}
