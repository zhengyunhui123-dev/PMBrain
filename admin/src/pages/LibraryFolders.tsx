import React, { useEffect, useRef, useState } from 'react';
import { ChevronRight, Folder, List, Plus } from 'lucide-react';
import { api } from '../api';
import { desktopApi } from '../lib/product-fetch';
import type { SourceSummary } from './console-shared';

export type FolderScope = { sourceId: string; path: string };

const folderKey = (sourceId: string, path: string) => JSON.stringify([sourceId, path]);

export function LibraryFolders({ sources, scope, currentFolders, onSelect }: {
  sources: SourceSummary[];
  scope: FolderScope | null;
  currentFolders: string[] | undefined;
  onSelect: (scope: FolderScope | null) => void;
}) {
  const [opened, setOpened] = useState(new Set<string>());
  const [children, setChildren] = useState<Record<string, string[]>>({});
  const [folderError, setFolderError] = useState('');
  const [busy, setBusy] = useState(false);
  const [pathOpen, setPathOpen] = useState(false);
  const [path, setPath] = useState('');
  const [connected, setConnected] = useState<{ id: string; name: string }>();

  useEffect(() => {
    if (scope && currentFolders) setChildren(previous => ({ ...previous, [folderKey(scope.sourceId, scope.path)]: currentFolders }));
  }, [scope, currentFolders]);

  const toggle = async (sourceId: string, path: string) => {
    const key = folderKey(sourceId, path);
    if (opened.has(key)) {
      setOpened(previous => { const next = new Set(previous); next.delete(key); return next; });
      return;
    }
    setFolderError('');
    try {
      const result = await api.libraryFolder(sourceId, path);
      setChildren(previous => ({ ...previous, [key]: result.folders }));
      setOpened(previous => new Set(previous).add(key));
    } catch (error) {
      setFolderError(error instanceof Error ? error.message : String(error));
    }
  };

  const connect = async () => {
    const desktop = desktopApi();
    if (!desktop && !pathOpen) { setPathOpen(true); return; }
    setBusy(true);
    setFolderError('');
    try {
      const selected = desktop ? await desktop.chooseDirectory() : path.trim();
      if (!selected) return;
      const { sourceId } = await api.connectLibraryFolder(selected);
      setConnected({ id: sourceId, name: selected.split(/[\\/]/).filter(Boolean).at(-1) || sourceId });
      setOpened(previous => new Set(previous).add(folderKey(sourceId, '')));
      setPath('');
      setPathOpen(false);
      onSelect({ sourceId, path: '' });
    } catch (error) {
      setFolderError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const renderFolder = (sourceId: string, path: string, name: string): React.ReactNode => {
    const key = folderKey(sourceId, path);
    const current = scope?.sourceId === sourceId && scope.path === path;
    const subfolders = current && currentFolders ? currentFolders : children[key];
    const expanded = opened.has(key);
    return <li key={key}>
      <div className="library-folder-node">
        <button type="button" className="library-folder-disclosure" aria-label={`${expanded ? '折叠' : '展开'}${name}`} aria-expanded={expanded} onClick={() => void toggle(sourceId, path)}><ChevronRight size={14} /></button>
        <button type="button" aria-current={current ? 'true' : undefined} title={name} onClick={() => onSelect({ sourceId, path })}><Folder size={15} /><span>{name}</span></button>
      </div>
      {expanded && !!subfolders?.length && <ul>{subfolders.map(child => renderFolder(sourceId, path ? `${path}/${child}` : child, child))}</ul>}
    </li>;
  };

  const roots = connected && !sources.some(source => source.id === connected.id) ? [...sources, connected] : sources;
  return <nav className="library-folders" aria-label="资料目录">
    <ul><li className="library-folder-node"><button type="button" aria-current={!scope ? 'true' : undefined} onClick={() => onSelect(null)}><List size={15} /><span>全部资料</span></button></li>
      {roots.map(source => renderFolder(source.id, '', source.name || source.id))}</ul>
    {pathOpen ? <form className="library-folder-path" onSubmit={event => { event.preventDefault(); void connect(); }}>
      <input aria-label="本机文件夹路径" placeholder="本机文件夹的绝对路径" value={path} onChange={event => setPath(event.target.value)} autoFocus />
      <button type="submit" disabled={busy || !path.trim()}>连接</button><button type="button" onClick={() => setPathOpen(false)} disabled={busy}>取消</button>
    </form> : <button type="button" className="library-folder-connect" disabled={busy} onClick={() => void connect()}><Plus size={15} /> {busy ? '正在连接…' : '连接文件夹'}</button>}
    <p>连接一个常用文件夹，以后放进去的 Markdown 会自动入库。</p>
    {folderError && <p className="pm-error-text" role="alert">{folderError}</p>}
  </nav>;
}

export function LibraryTrashDialog({ titles, busy, error, onClose, onConfirm }: {
  titles: string[];
  busy: boolean;
  error: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const title = `将 ${titles.length} 份资料移到回收站？`;
  return <dialog className="library-trash-dialog" ref={dialog} aria-label={title} onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <h2>{title}</h2><p>移出的资料可在 3 天内恢复。电脑上的原文件会保留。</p>
    <ul>{titles.map((title, index) => <li key={index}>{title}</li>)}</ul>
    {error && <p className="pm-error-text" role="alert">{error}</p>}
    <footer><button type="button" autoFocus disabled={busy} onClick={onClose}>取消</button><button type="button" className="library-trash-action" disabled={busy} onClick={onConfirm}>{busy ? '正在移出…' : '移到回收站'}</button></footer>
  </dialog>;
}
