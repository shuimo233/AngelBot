import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useMessagesStore } from '$stores/messages';
import { completedReplyDeliveries } from '../CompletedFileTask';
import { useSessionsStore } from '$stores/sessions';
import { useWorkspacesStore } from '$stores/workspaces';
import { listWorkDir, openDailyResultsFolder, readSessionFile, readSessionPng, saveSessionFile, type WorkDirEntry } from '$lib/commands/file';
import { WorkspaceActivityCapsule } from '../WorkspaceActivityCapsule';
import { DelegationDetailPanel } from './DelegationDetailPanel';
import { useWorkspaceActivityStore } from '$stores/workspaceActivity';
import { WorkspaceReminders } from '../WorkspaceReminders';
import { DocumentReadingPreview, documentPreviewKind } from '../DocumentReadingPreview';
import { ImageViewer } from '../ImageViewer';
import { openProjectFolder } from '$lib/project-folder';
import { IconButton, InlineNotice, Input } from '../../ui';
import { WorkbenchFrame, useCompactWorkbench } from './WorkbenchFrame';
import { SourcePreview } from './SourcePreview';
import { FileTreePage, matchingLoadedFiles, navigateFileTree, pathForChildLevel } from './FileTreeBrowse';
import './RightPanel.css';

export type WorkspaceView = 'activity' | 'browser' | 'files';
type FileReveal = { scope: string; path: string; revision: number };
type FileOperationNotice = { message: string; tone: 'success' | 'danger' };

const PREVIEW_LIMIT = 500_000;
// A useful reader needs room for the filename and five actions next to
// the 188px index. Below this width reuse the existing list/back flow.
const FILE_SPLIT_MIN_WIDTH = 520;
const isPng = (path: string) => /\.png$/i.test(path);

async function readPreview(sessionId: string, scope: string, path: string, fallback: string) {
  if (isPng(path)) {
    return { kind: 'png' as const, scope, path, image: await readSessionPng(sessionId, path) };
  }
  const result = await readSessionFile(sessionId, path);
  if (!result.success) {
    // Native reads include the absolute storage path in this diagnostic.
    if (result.error?.startsWith('read failed: file not found: ')) {
      throw new Error('找不到这份文件，可能已移动或删除。请从目录重新选择。');
    }
    throw new Error(result.error ?? fallback);
  }
  const content = result.content ?? '';
  return { kind: 'text' as const, scope, path, content: content.slice(0, PREVIEW_LIMIT), truncated: content.length > PREVIEW_LIMIT, showSource: false };
}

function PngPreview({ src, name }: { src: string; name: string }) {
  const [enlarged, setEnlarged] = useState(false);
  const [failed, setFailed] = useState(false);
  if (failed) return <InlineNotice tone="danger">图片无法显示，可另存原文件或从文件列表重新打开。</InlineNotice>;
  return <>
    <button type="button" className="file-preview-image" aria-haspopup="dialog" aria-label={`放大查看 ${name}`}
      title="放大查看" onClick={() => setEnlarged(true)}>
      <img src={src} alt={name} draggable={false} onError={() => setFailed(true)} />
    </button>
    {enlarged && <ImageViewer images={[{ src, alt: name }]} initialIndex={0} onClose={() => setEnlarged(false)} />}
  </>;
}

const BrowserIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>;
const FileIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>;
const OpenFolderIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 18V6a2 2 0 0 1 2-2h5l2 2h6a2 2 0 0 1 2 2v2M3 18l3-7h16l-3 7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>;
const ActivityIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4h14v16H5z"/><path d="M8 8h8M8 12h5M8 16h7"/></svg>;
const TreeCaret = () => <svg className="file-tree-caret" viewBox="0 0 12 12" aria-hidden="true"><path d="m4.5 2.5 3.5 3.5-3.5 3.5"/></svg>;
const SaveAsIcon = () => <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2v8m-3-3 3 3 3-3M3 10v3h10v-3"/></svg>;
const SourceIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 7-5 5 5 5m10-10 5 5-5 5m-4-14-2 18"/></svg>;
const ReadIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>;
const ReferenceIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 13 6.5-6.5a2.5 2.5 0 0 1 3.5 3.5l-8.5 8.5a4.5 4.5 0 0 1-6.4-6.4l9-9a6 6 0 0 1 8.5 8.5L12 20"/></svg>;
const CopyIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="13" rx="2"/><path d="M15 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h3"/></svg>;
const CloseIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>;
const RefreshIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 5v5h-5M4.8 10a7.5 7.5 0 0 1 12.8-3.8L20 10m0 4a7.5 7.5 0 0 1-12.8 3.8L4 14m0 5v-5h5"/></svg>;

const fileGlyphs = {
  code: 'm6 10-2 2 2 2m4-4 2 2-2 2',
  config: 'M5 10H4v4h1m6-4h1v4h-1M8 10v4',
  markdown: 'M4 14v-4l2 2 2-2v4m3-4v4m-1.5-1.5L11 14l1.5-1.5',
  image: 'm4 13 3-3 2 2 1-1 2 2m-2-4h.1',
  document: 'M4.5 9.5h7m-7 3h7',
};
const fileKinds: Record<string, keyof typeof fileGlyphs> = {
  ts: 'code', tsx: 'code', js: 'code', jsx: 'code', py: 'code', rs: 'code', go: 'code',
  html: 'code', css: 'code', sh: 'code', ps1: 'code', bat: 'code', sql: 'code',
  json: 'config', yaml: 'config', yml: 'config', toml: 'config', xml: 'config',
  md: 'markdown', markdown: 'markdown', png: 'image', jpg: 'image', jpeg: 'image', svg: 'image', webp: 'image', gif: 'image',
};

function FileTypeIcon({ entry, expanded }: { entry: WorkDirEntry; expanded: boolean }) {
  if (entry.isDirectory) return <span className="file-type-icon folder">{expanded ? <OpenFolderIcon /> : <FileIcon />}</span>;
  const extension = /\.([a-z\d]+)$/i.exec(entry.name)?.[1].toLowerCase() ?? '';
  const kind = Object.prototype.hasOwnProperty.call(fileKinds, extension) ? fileKinds[extension] : 'document';
  return <span className={`file-type-icon ${kind}`}><svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 1.5h6L13 5v9.5H3zm6 0V5h4"/>
    <path d={fileGlyphs[kind]}/>
  </svg></span>;
}

function missingChild(entries: WorkDirEntry[], target: string, parent?: string) {
  const child = pathForChildLevel(target, parent);
  return child && !entries.some(entry => entry.path === child);
}

function FileTreeNode({ entry, depth = 0, sessionId, onOpenFile, onSaveFile, savingFile, onError,
  selectedPath, reveal, treeVisible, onDirectoryLoaded, showParentPath = false }: {
  entry: WorkDirEntry;
  depth?: number;
  sessionId: string;
  onOpenFile: (entry: WorkDirEntry, trigger: HTMLButtonElement) => void;
  onSaveFile: (path: string) => void;
  savingFile: boolean;
  onError: (message: string) => void;
  selectedPath?: string;
  reveal: FileReveal | null;
  treeVisible: boolean;
  onDirectoryLoaded?: (path: string, entries: WorkDirEntry[]) => void;
  showParentPath?: boolean;
}) {
  const shouldReveal = entry.isDirectory && Boolean(reveal?.path.startsWith(`${entry.path}/`));
  const selected = !entry.isDirectory && entry.path === selectedPath;
  const selectedRevision = reveal?.path === entry.path ? reveal.revision : undefined;
  const button = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState(shouldReveal);
  const [children, setChildren] = useState<WorkDirEntry[] | null>(null);
  const [listingRevision, setListingRevision] = useState(0);
  const [loading, setLoading] = useState(false);
  const extension = !entry.isDirectory && entry.name.lastIndexOf('.') > 0
    ? entry.name.match(/\.[a-z0-9]{1,8}$/i)?.[0] : undefined;
  const displayName = entry.temporary && entry.isDirectory && !entry.path.includes('/') ? '浏览器临时文件（不随备份）' : entry.name;
  const parentPath = showParentPath ? entry.path.slice(0, Math.max(0, entry.path.lastIndexOf('/'))) : '';

  useEffect(() => {
    if (!shouldReveal || !reveal) return;
    if (!expanded) setExpanded(true);
    else if (children && missingChild(children, reveal.path, entry.path)) {
      setListingRevision(value => value + 1);
    }
    // Only a new chat link can request a retry, even if the file no longer exists.
  }, [reveal]);

  useEffect(() => {
    if (selected && treeVisible) button.current?.scrollIntoView?.({ block: 'nearest' });
  }, [selected, selectedRevision, treeVisible]);

  useEffect(() => {
    if (!entry.isDirectory || !expanded) return;
    let cancelled = false;
    setLoading(true);
    listWorkDir(sessionId, entry.path)
      .then((items) => {
        if (cancelled) return;
        setChildren(items);
        onDirectoryLoaded?.(entry.path, items);
      })
      .catch((error) => { if (!cancelled) onError(error instanceof Error ? error.message : String(error)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [entry.isDirectory, entry.path, expanded, listingRevision, onDirectoryLoaded, onError, sessionId]);

  return (
    <li className="file-tree-node" style={{ '--file-depth': depth } as CSSProperties}>
      <div className={`file-tree-row${selected ? ' selected' : ''}`}>
        <button type="button" className="file-item" ref={button}
          aria-label={showParentPath ? [entry.name, parentPath].filter(Boolean).join(' ') : `${entry.isDirectory ? (expanded ? '收起' : '展开') : '打开'} ${entry.name}`}
          onClick={(event) => entry.isDirectory ? setExpanded((value) => !value) : onOpenFile(entry, event.currentTarget)}
          aria-expanded={entry.isDirectory ? expanded : undefined}
          aria-current={selected ? 'true' : undefined}
          title={entry.temporary ? `${entry.path} · 浏览器临时文件，不随备份；需要保留请另存或让 AngelBot 复制到结果区。` : entry.path}>
          {entry.isDirectory ? <TreeCaret /> : <span className="file-tree-caret" aria-hidden="true" />}
          <FileTypeIcon entry={entry} expanded={expanded} />
          <span className="file-search-label">
            <span className="file-name">
              <span className="file-stem">{extension ? displayName.slice(0, -extension.length) : displayName}</span>
              {extension && <span className="file-extension">{extension}</span>}
            </span>
            {parentPath && <small>{parentPath}</small>}
          </span>
        </button>
        {!entry.isDirectory && <button type="button" className="file-save-as" disabled={savingFile} aria-label={`另存 ${entry.name}`}
          title={`另存 ${entry.name}`} onClick={() => onSaveFile(entry.path)}><SaveAsIcon /></button>}
      </div>
      {expanded && (
        <ul className="file-tree-children">
          {loading ? <li className="context-loading">加载中…</li> : <FileTreePage entries={children ?? []}
            requiredEntryPath={pathForChildLevel(selectedPath, entry.path)} renderEntry={(child) => (
            <FileTreeNode entry={child} depth={depth + 1} sessionId={sessionId} onOpenFile={onOpenFile} onSaveFile={onSaveFile} savingFile={savingFile} onError={onError}
              selectedPath={selectedPath} reveal={reveal} treeVisible={treeVisible} onDirectoryLoaded={onDirectoryLoaded} />
          )} />}
        </ul>
      )}
    </li>
  );
}

export function RightPanel({
  onClose,
  onReturnFocus,
  delegationId, onOpenDelegation, onDelegationList, onReviewDelegation, onApplyDelegation,
  workspaceView = null,
  workspaceViewRevision,
  locateRequest = null,
}: {
  onClose?: () => void;
  onReturnFocus?: () => void;
  delegationId?: string;
  onOpenDelegation?: (id: string) => void;
  onDelegationList?: () => void;
  onReviewDelegation?: (messageId: string, callId: string) => void;
  onApplyDelegation?: (messageId: string, callId: string) => Promise<void>;
  workspaceView?: WorkspaceView | null;
  workspaceViewRevision?: number;
  locateRequest?: { path: string; revision: number; sessionId: string } | null;
}) {
  const session = useSessionsStore((state) => state.activeSession);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const activeWorkspaceId = useWorkspacesStore((state) => state.activeWorkspaceId);
  const compact = useCompactWorkbench();
  const panel = useRef<HTMLElement>(null);
  const [previewOnly, setPreviewOnly] = useState(compact);
  const workspace = workspaces.find((item) => item.id === activeWorkspaceId);
  const activity = useWorkspaceActivityStore(state => delegationId && state.workspaceId === activeWorkspaceId
    && state.sessionId === session?.id ? state.projection : null);
  const fileScope = JSON.stringify([session?.id, activeWorkspaceId, workspace?.rootPath, workspace?.directoryConfirmed]);
  const [view, setView] = useState<WorkspaceView>(workspaceView ?? 'activity');
  const [rootSnapshot, setRootSnapshot] = useState<{ scope: string; entries: WorkDirEntry[] } | null>(null);
  const rootEntries = rootSnapshot?.scope === fileScope ? rootSnapshot.entries : null;
  const [rootExpanded, setRootExpanded] = useState(true);
  const folderTree = useRef<HTMLDivElement>(null);
  const filterInput = useRef<HTMLInputElement>(null);
  const panelHeader = useRef<HTMLDivElement>(null);
  const filesTab = useRef<HTMLButtonElement>(null);
  const filePreviewHeading = useRef<HTMLHeadingElement>(null);
  const focusAfterRead = useRef(false);
  const openedFrom = useRef<HTMLButtonElement | null>(null);
  const returnToTree = useRef(false);
  const [openingFolder, setOpeningFolder] = useState(false);
  const folderRequest = useRef(false);
  const rootLabel = workspace?.kind === 'personal' ? '日常结果'
    : workspace?.rootPath?.split(/[\\/]/).filter(Boolean).pop() || workspace?.name || '项目目录';
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [fileRevision, setFileRevision] = useState(0);
  const [fileFilter, setFileFilter] = useState('');
  const [loadedDirectories, setLoadedDirectories] = useState(() => new Map<string, WorkDirEntry[]>());
  const onDirectoryLoaded = useCallback((path: string, entries: WorkDirEntry[]) => {
    setLoadedDirectories((previous) => new Map(previous).set(path, entries));
  }, []);
  const filtering = Boolean(fileFilter.trim());
  const fileMatches = useMemo(() => rootEntries ? matchingLoadedFiles(rootEntries, loadedDirectories, fileFilter) : [],
    [rootEntries, loadedDirectories, fileFilter]);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [previewSnapshot, setPreview] = useState<Awaited<ReturnType<typeof readPreview>> | null>(null);
  const preview = previewSnapshot?.scope === fileScope ? previewSnapshot : null;
  const pathParts = preview?.path.split(/[\\/]/) ?? [];
  const previewName = pathParts.at(-1) || preview?.path || '';
  const parentPath = pathParts.slice(0, -1).join('/');
  const [revealedFile, setRevealedFile] = useState<FileReveal | null>(null);
  const reveal = revealedFile?.scope === fileScope ? revealedFile : null;
  const [treeSelection, setTreeSelection] = useState<{ scope: string; path: string } | null>(null);
  const selectedPath = treeSelection?.scope === fileScope ? treeSelection.path : reveal?.path;
  const treeVisible = !previewOnly || !preview;
  const readingKind = preview?.kind === 'text' && documentPreviewKind(preview.path);
  const [savingFile, setSavingFile] = useState(false);
  const [saveNotice, setSaveNotice] = useState<(FileOperationNotice & { fromPreview: boolean }) | null>(null);
  const [copyNotice, setCopyNotice] = useState<FileOperationNotice | null>(null);
  const previewRequest = useRef(0);

  useLayoutEffect(() => {
    const element = panel.current;
    if (!element) return;
    const measure = () => {
      const width = element.getBoundingClientRect().width;
      const next = width > 0 ? width < FILE_SPLIT_MIN_WIDTH : compact;
      const focused = document.activeElement;
      const goingAway = next ? '.workbench-file-browser, .file-preview-close' : '.right-panel-back, .file-preview-refresh';
      if (element.contains(focused) && focused?.closest(goingAway)) {
        filePreviewHeading.current?.focus({ preventScroll: true });
      }
      setPreviewOnly(next);
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [compact]);

  useLayoutEffect(() => {
    if (!preview || !focusAfterRead.current) return;
    focusAfterRead.current = false;
    if (view === 'files' && (previewOnly || reveal?.path === preview.path)) {
      filePreviewHeading.current?.focus({ preventScroll: true });
    }
  }, [previewOnly, preview, reveal?.path, view]);

  useEffect(() => {
    if (preview || !returnToTree.current) return;
    returnToTree.current = false;
    const trigger = openedFrom.current;
    if (trigger?.isConnected && !trigger.closest('[hidden]')) trigger.focus();
    else {
      const tree = folderTree.current;
      const target = tree?.querySelector<HTMLButtonElement>('.workbench-tree-content:not([hidden]) [aria-current="true"], :scope > .file-tree [aria-current="true"]')
        ?? tree?.querySelector<HTMLButtonElement>('.workbench-tree-content:not([hidden]) .workbench-root-folder')
        ?? filterInput.current;
      target?.focus();
    }
  }, [preview]);

  useEffect(() => {
    if (compact && !panelHeader.current?.closest('aside')?.contains(document.activeElement)) {
      panelHeader.current?.querySelector<HTMLButtonElement>('button')?.focus();
    }
  }, [compact]);

  useEffect(() => {
    previewRequest.current += 1;
    openedFrom.current = null;
    returnToTree.current = false;
    setPreview(null);
    setRevealedFile(null);
    setTreeSelection(null);
    setLoadingPreview(false);
    setFileError(null);
    setSaveNotice(null);
    setCopyNotice(null);
    setRootExpanded(true);
    setFileFilter('');
    setLoadedDirectories(new Map());
  }, [fileScope]);
  const [browserUrl, setBrowserUrl] = useState('');
  const [browserPage, setBrowserPage] = useState<string | null>(null);
  const [browserMessage, setBrowserMessage] = useState<string | null>(null);
  const [browserHistory, setBrowserHistory] = useState<string[]>([]);
  const [browserIndex, setBrowserIndex] = useState(-1);
  const [browserRevision, setBrowserRevision] = useState(0);

  useEffect(() => {
    if (workspaceView) setView(workspaceView);
  }, [workspaceView, workspaceViewRevision]);

  // A retained image link must not trigger another read on a newly confirmed
  // directory or a session change. Only a new user request can do that.
  const locateScope = locateRequest && isPng(locateRequest.path) ? null : fileScope;
  useEffect(() => {
    if (!locateRequest || !session || locateRequest.sessionId !== session.id
      || useSessionsStore.getState().activeSessionId !== session.id) return;
    const revision = ++previewRequest.current;
    const focusAtOpen = document.activeElement;
    const fromDelivery = focusAtOpen?.closest('.workspace-completed-file-task');
    let cancelled = false;
    openedFrom.current = null;
    setCopyNotice(null);
    setSaveNotice(null);
    setView('files');
    setLoadingPreview(true);
    setFileError(null);
    setPreview(null);
    setTreeSelection(null);
    if (view === 'files' && rootEntries && missingChild(rootEntries, locateRequest.path)) {
      setFileRevision(value => value + 1);
    }
    setRevealedFile({ scope: fileScope, path: locateRequest.path, revision: locateRequest.revision });
    setRootExpanded(true);
    setFileFilter('');
    const current = () => !cancelled && previewRequest.current === revision && useSessionsStore.getState().activeSessionId === session.id;
    // Let a superseding request or StrictMode cleanup cancel before IPC.
    queueMicrotask(async () => {
      if (!current()) return;
      try {
        const result = await readPreview(session.id, fileScope, locateRequest.path, '无法定位该项目文件');
        if (!current()) return;
        // The activity tab unmounts its file button on navigation. Follow it
        // to the preview only if the reader hasn't focused another control.
        focusAfterRead.current = document.activeElement === focusAtOpen
          || Boolean(fromDelivery && !fromDelivery.isConnected && document.activeElement === document.body);
        setPreview(result);
      } catch (error) {
        if (current()) setFileError(error instanceof Error ? error.message : String(error));
      } finally {
        if (current()) setLoadingPreview(false);
      }
    });
    return () => {
      cancelled = true;
      if (previewRequest.current === revision) setLoadingPreview(false);
    };
  }, [locateRequest?.path, locateRequest?.revision, locateRequest?.sessionId, locateScope]);

  useEffect(() => {
    if (view !== 'files' || !session) return;
    let cancelled = false;
    setLoadingFiles(true);
    setRootSnapshot(null);
    setLoadedDirectories(new Map());
    setFileError(null);
    listWorkDir(session.id)
      .then((items) => { if (!cancelled) setRootSnapshot({ scope: fileScope, entries: items }); })
      .catch((error) => {
        if (cancelled) return;
        previewRequest.current += 1;
        setPreview(null);
        setTreeSelection(null);
        setLoadingPreview(false);
        setFileError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => { if (!cancelled) setLoadingFiles(false); });
    return () => { cancelled = true; };
  }, [fileScope, view, fileRevision]);

  const openFolder = async () => {
    if (folderRequest.current) return;
    folderRequest.current = true;
    setOpeningFolder(true);
    setFileError(null);
    try {
      if (workspace?.kind === 'personal') await openDailyResultsFolder();
      else await openProjectFolder();
    } catch (error) {
      setFileError(error instanceof Error ? error.message : typeof error === 'string' ? error : '无法打开文件夹，请重试。');
    } finally {
      folderRequest.current = false;
      setOpeningFolder(false);
    }
  };

  const returnToConversation = (focusSelector?: string) => {
    if (onClose) {
      onClose();
      if (!focusSelector && onReturnFocus) onReturnFocus();
      else window.requestAnimationFrame(() => document.querySelector<HTMLElement>(focusSelector ?? 'button[aria-controls="conversation-workbench"]')?.focus());
    }
  };

  const loadFile = useCallback(async (path: string, source: HTMLButtonElement | 'refresh' | 'delivery' = 'refresh') => {
    const trigger = typeof source === 'string' ? undefined : source;
    if (!session || useSessionsStore.getState().activeSessionId !== session.id) return;
    const revision = ++previewRequest.current;
    const current = () => previewRequest.current === revision && useSessionsStore.getState().activeSessionId === session.id;
    const focusAtOpen = document.activeElement;
    setCopyNotice(null);
    setSaveNotice(null);
    setLoadingPreview(true);
    setFileError(null);
    if (trigger) {
      openedFrom.current = trigger;
      setTreeSelection({ scope: fileScope, path });
      setPreview(null);
      setRevealedFile(null);
    } else if (source === 'refresh') {
      // Keep the refresh control mounted and reopen the selected folder after a tree refresh.
      setRevealedFile({ scope: fileScope, path, revision });
    }
    try {
      const result = await readPreview(session.id, fileScope, path, '无法读取该文件');
      if (!current()) return;
      focusAfterRead.current = Boolean(trigger) && document.activeElement === focusAtOpen;
      if (!trigger && result.kind === 'text' && preview?.kind === 'text') result.showSource = preview.showSource;
      setPreview(result);
    } catch (error) {
      if (!current()) return;
      returnToTree.current = source === 'refresh' && previewOnly && document.activeElement === focusAtOpen;
      setPreview(null);
      setFileError(error instanceof Error ? error.message : String(error));
    } finally {
      if (current()) setLoadingPreview(false);
    }
  }, [session, fileScope, preview, previewOnly]);

  // External saves have no chat receipt. Refresh only the visible read-only
  // text, keeping the current scroll container and source/reading mode mounted.
  const visibleTextPath = view === 'files' && !loadingPreview && preview?.kind === 'text' ? preview.path : null;
  useEffect(() => {
    const sessionId = session?.id;
    if (!sessionId || !visibleTextPath) return;
    let generation = 0;
    let frame = 0;
    const refreshOnReturn = () => {
      if (document.hidden) return;
      const request = ++generation;
      const revision = previewRequest.current;
      const current = () => request === generation && revision === previewRequest.current
        && sessionId === useSessionsStore.getState().activeSessionId;
      // Restoring a minimized window can fire both visibilitychange and focus.
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(async () => {
        if (!current() || document.hidden) return;
        try {
          const next = await readPreview(sessionId, fileScope, visibleTextPath, '无法读取该文件');
          if (!current() || next.kind !== 'text') return;
          setPreview(previous => {
            if (previous?.kind !== 'text' || previous.scope !== fileScope || previous.path !== visibleTextPath
              || (previous.content === next.content && previous.truncated === next.truncated)) return previous;
            return { ...next, showSource: previous.showSource };
          });
        } catch (error) {
          if (!current()) return;
          setPreview(null);
          setFileError(error instanceof Error ? error.message : String(error));
        }
      });
    };
    window.addEventListener('focus', refreshOnReturn);
    document.addEventListener('visibilitychange', refreshOnReturn);
    return () => {
      generation += 1;
      cancelAnimationFrame(frame);
      window.removeEventListener('focus', refreshOnReturn);
      document.removeEventListener('visibilitychange', refreshOnReturn);
    };
  }, [session?.id, fileScope, visibleTextPath]);

  // Follow the same file across a confirmed edit, without opening a different
  // deliverable, refreshing the tree, or moving focus out of the composer.
  useEffect(() => {
    if (!session || preview?.kind !== 'text') return;
    return useMessagesStore.subscribe(({ messages }, previous) => {
      if (messages === previous.messages) return;
      const reply = messages.at(-1);
      if (reply?.role !== 'assistant' || reply.sessionId !== session.id || reply.taskRun?.status !== 'completed') return;
      if (previous.messages.some(m => m.id === reply.id && m.taskRun?.status === 'completed')) return;
      const changes = completedReplyDeliveries(messages, session.id).get(reply.id);
      if (changes?.some(item => item.path === preview.path && item.receipt !== 'read')) {
        void loadFile(preview.path, 'delivery');
      }
    });
  }, [session, preview, loadFile]);

  const openEntry = (entry: WorkDirEntry, trigger: HTMLButtonElement) => loadFile(entry.path, trigger);
  const refreshFiles = () => {
    if (!session || loadingFiles || loadingPreview) return;
    setLoadingFiles(true);
    setFileRevision(value => value + 1);
    if (preview) void loadFile(preview.path);
  };

  const referencePreviewedFile = () => {
    if (loadingPreview || preview?.kind !== 'text') return;
    window.dispatchEvent(new CustomEvent('angelbot:reference-file', {
      detail: workspace ? { path: preview.path, workspaceId: workspace.id } : { path: preview.path },
    }));
    if (compact && onClose) returnToConversation('.composer-textarea');
  };

  const closePreview = () => {
    previewRequest.current += 1;
    setLoadingPreview(false);
    returnToTree.current = true;
    setCopyNotice(null);
    setPreview(null);
  };

  const keepBrowsingFiles = () => {
    if (previewOnly && loadingPreview) {
      previewRequest.current += 1;
      setLoadingPreview(false);
    }
  };

  const copyPreview = async () => {
    if (loadingPreview || preview?.kind !== 'text') return;
    const revision = previewRequest.current;
    const showNotice = (message: string, tone: FileOperationNotice['tone']) => {
      if (previewRequest.current === revision) setCopyNotice({ message, tone });
    };
    try {
      await navigator.clipboard.writeText(preview.content);
      showNotice(preview.truncated ? '已复制预览片段' : '已复制原文', 'success');
    } catch {
      showNotice('无法复制，可使用另存为。', 'danger');
    }
  };

  const saveFile = async (path: string, fromPreview = false) => {
    if (!session || savingFile) return;
    const sessionId = session.id;
    setSavingFile(true);
    setSaveNotice(null);
    try {
      const result = await saveSessionFile(sessionId, path);
      if (useSessionsStore.getState().activeSessionId === sessionId && result.status === 'saved') {
        setSaveNotice({ message: `已另存 ${result.name}（${result.bytes} 字节），原文件保留。`, tone: 'success', fromPreview });
      }
    } catch (error) {
      if (useSessionsStore.getState().activeSessionId === sessionId) {
        setSaveNotice({ message: error instanceof Error ? error.message : String(error), tone: 'danger', fromPreview });
      }
    } finally {
      setSavingFile(false);
    }
  };

  const popOutBrowser = () => {
    if (!browserPage) return;
    // An isolated popup does not expose a handle even when it opens successfully.
    window.open(browserPage, '_blank', 'noopener,noreferrer');
  };

  const fileFeedback = <>
    {fileError && <InlineNotice tone="danger">{fileError}</InlineNotice>}
    {loadingPreview && <InlineNotice>正在读取文件…</InlineNotice>}
    {saveNotice && (!saveNotice.fromPreview || !preview) && <InlineNotice tone={saveNotice.tone}>{saveNotice.message}</InlineNotice>}
  </>;

  // The panel itself is the workbench. It augments the active Main-Agent
  // session instead of switching into a second conversation surface.
  return (
    <WorkbenchFrame compact={compact} panel={panel} files={view === 'files'}>
      <div className="right-panel-header" ref={panelHeader}>
        {previewOnly && view === 'files' && preview ? (
          <button type="button" className="right-panel-back" onClick={closePreview}>← 返回文件列表</button>
        ) : (
          <div className="workbench-heading">
            <h2 className="right-panel-title">工作台</h2>
            {workspace && <span className="workbench-context" title={workspace.name}>{workspace.name}</span>}
          </div>
        )}
        {onClose && (
          <IconButton tooltip label="关闭工作侧栏" title="关闭工作侧栏（Esc 或 Ctrl+.）" onClick={() => returnToConversation()}>
            <CloseIcon />
          </IconButton>
        )}
      </div>

      <nav className="workbench-tabs" aria-label="工作台视图">
        <button type="button" aria-pressed={view === 'activity'} aria-keyshortcuts="Control+J" title="任务 (Ctrl+J)" onClick={() => { setView('activity'); if (delegationId) onDelegationList?.(); }}><ActivityIcon /><span>任务</span></button>
        <button ref={filesTab} type="button" aria-pressed={view === 'files'} aria-keyshortcuts="Control+P" title="文件 (Ctrl+P)" onClick={() => setView('files')}><FileIcon /><span>{workspace?.kind === 'personal' ? '结果文件' : '文件'}</span></button>
        <button type="button" aria-pressed={view === 'browser'} aria-keyshortcuts="Control+T" title="浏览器 (Ctrl+T)" onClick={() => setView('browser')}><BrowserIcon /><span>浏览器</span></button>
      </nav>

      <div className={`right-panel-content${view === 'files' ? ' right-panel-content--files' : view === 'browser' ? ' right-panel-content--browser' : ''}`}>
        {view === 'activity' && delegationId && workspace && session && onReviewDelegation && onApplyDelegation && onDelegationList ? (
          <DelegationDetailPanel key={JSON.stringify([workspace.id, session.id, delegationId])}
            workspaceId={workspace.id} sessionId={session.id} delegationId={delegationId}
            item={activity?.work.find(item => item.id === delegationId)} cursor={activity?.cursor}
            onBack={onDelegationList} onReview={onReviewDelegation} onApply={onApplyDelegation} />
        ) : view === 'activity' && (
          <>
            <WorkspaceActivityCapsule mode="panel" onOpenDelegation={onOpenDelegation} onReturnToConversation={onClose ? () => returnToConversation() : undefined}
              onOpenFiles={session && session.id === workspace?.activeSessionId ? () => {
                setView('files');
                filesTab.current?.focus();
              } : undefined}
              onReturnToResultReview={(messageId) => {
                onClose?.();
                window.dispatchEvent(new CustomEvent('angelbot:review-result-in-chat', { detail: messageId }));
              }} />
            <WorkspaceReminders workspaceId={workspace?.id} />
          </>
        )}

        {view === 'browser' && (
          <section className="workbench-browser" aria-labelledby="workbench-browser-title">
            <div className="workbench-toolbar">
              <h2 id="workbench-browser-title" className="workbench-section-title">浏览器</h2>
              <button type="button" className="workbench-mode-button" disabled={!browserPage} onClick={popOutBrowser}>弹出窗口</button>
            </div>
            <form className="browser-address-form" onSubmit={(event) => {
              event.preventDefault();
              const candidate = browserUrl.trim();
              if (!candidate) return setBrowserMessage('请输入网址。');
              const url = /^[a-z][a-z\d+.-]*:/i.test(candidate) ? candidate : `https://${candidate}`;
              try {
                const parsed = new URL(url);
                if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('仅支持 http:// 或 https:// 网站。');
                const nextUrl = parsed.toString();
                setBrowserHistory((history) => {
                  const next = [...history.slice(0, browserIndex + 1), nextUrl];
                  setBrowserIndex(next.length - 1);
                  return next;
                });
                setBrowserUrl(nextUrl);
                setBrowserPage(nextUrl);
                setBrowserMessage(null);
              } catch (error) {
                setBrowserMessage(error instanceof Error ? error.message : String(error));
              }
            }}>
              <label htmlFor="browser-address">网址</label>
              <div className="browser-address-row">
                <div className="browser-navigation">
                  <button type="button" className="browser-nav-button" aria-label="后退" disabled={browserIndex <= 0} onClick={() => { const index = browserIndex - 1; const page = browserHistory[index]; setBrowserIndex(index); setBrowserUrl(page); setBrowserPage(page); }}>←</button>
                  <button type="button" className="browser-nav-button" aria-label="前进" disabled={browserIndex >= browserHistory.length - 1} onClick={() => { const index = browserIndex + 1; const page = browserHistory[index]; setBrowserIndex(index); setBrowserUrl(page); setBrowserPage(page); }}>→</button>
                  <button type="button" className="browser-nav-button" aria-label="刷新" disabled={!browserPage} onClick={() => setBrowserRevision((value) => value + 1)}>↻</button>
                </div>
                <div className="browser-address-entry">
                  <input id="browser-address" value={browserUrl} onChange={(event) => setBrowserUrl(event.target.value)} placeholder="输入网址" autoComplete="url" aria-label="网址" />
                  <button className="browser-go-button" type="submit" aria-label="打开网址">打开</button>
                </div>
              </div>
            </form>
            {browserMessage && <InlineNotice tone="warning">{browserMessage}</InlineNotice>}
            {browserPage && <iframe key={browserRevision} className="workbench-browser-frame" title="AngelBot 浏览器" src={browserPage} />}
          </section>
        )}

        {view === 'files' && (
          <section className="workbench-files workbench-files--workspace" aria-labelledby={previewOnly && preview ? 'workbench-preview-title' : 'workbench-files-title'}>
            <h2 id="workbench-files-title" className="workbench-files-title">资源管理器</h2>
            <div className={`workbench-file-layout${preview ? ' has-preview' : ''}`}>
              {preview && (
                <div className="file-preview">
                    <div className="file-preview-header">
                      <div className="file-preview-heading">
                        <div className="file-preview-title">
                          <h3 id="workbench-preview-title" className="file-preview-path" aria-label={preview.path} title={preview.path}
                            tabIndex={-1} ref={filePreviewHeading}>{previewName}</h3>
                          <div className="file-preview-location">
                            <span>{preview.kind === 'png' ? `${preview.image.width} × ${preview.image.height} 像素` : '只读预览'}</span>
                            {parentPath && <span className="file-preview-parent" title={parentPath} dir="rtl"><bdi>{parentPath}</bdi></span>}
                          </div>
                        </div>
                        <div className="file-preview-actions" role="group" aria-label="文件预览操作">
                          {preview.kind === 'text' && <>
                            {readingKind && <IconButton tooltip size="small" disabled={loadingPreview} label={preview.showSource ? '阅读预览' : '查看源码'}
                              onClick={() => setPreview({ ...preview, showSource: !preview.showSource })}>
                              {preview.showSource ? <ReadIcon /> : <SourceIcon />}
                            </IconButton>}
                            <IconButton tooltip size="small" disabled={loadingPreview} label="引用文件" title="引用文件到对话" onClick={referencePreviewedFile}><ReferenceIcon /></IconButton>
                            <IconButton tooltip size="small" disabled={loadingPreview} label={preview.truncated ? '复制片段' : '复制原文'} onClick={() => void copyPreview()}><CopyIcon /></IconButton>
                          </>}
                          <IconButton tooltip size="small" disabled={loadingPreview} label={savingFile ? '另存中…' : '另存为…'} busy={savingFile} onClick={() => void saveFile(preview.path, true)}><SaveAsIcon /></IconButton>
                          {previewOnly
                            ? <IconButton tooltip size="small" className="file-preview-refresh" label="刷新文件"
                                aria-busy={loadingFiles || loadingPreview} onClick={refreshFiles}><RefreshIcon /></IconButton>
                            : <IconButton tooltip size="small" className="file-preview-close" label="关闭文件预览" onClick={closePreview}><CloseIcon /></IconButton>}
                        </div>
                      </div>
                      {!treeVisible && fileFeedback}
                      {saveNotice?.fromPreview && <InlineNotice tone={saveNotice.tone}>{saveNotice.message}</InlineNotice>}
                      {copyNotice && <InlineNotice tone={copyNotice.tone}>{copyNotice.message}</InlineNotice>}
                      {preview.kind === 'text' && preview.truncated && <InlineNotice tone="warning">仅显示开头部分，可另存完整文件。</InlineNotice>}
                    </div>
                    {loadingPreview ? null : preview.kind === 'png' ? (
                      <PngPreview key={preview.path} name={previewName} src={preview.image.dataUrl} />
                    ) : readingKind && !preview.showSource ? (
                      <div className="file-preview-content">
                        <DocumentReadingPreview path={preview.path} content={preview.content} />
                      </div>
                    ) : <SourcePreview path={preview.path} content={preview.content} />}
                </div>
              )}
              <div className="workbench-file-browser" hidden={!treeVisible} onFocusCapture={keepBrowsingFiles} onKeyDown={navigateFileTree}>
                <div className="workbench-file-toolbar">
                  <Input ref={filterInput} type="search" className="workbench-file-filter" disabled={!rootEntries || loadingFiles}
                    aria-label="筛选已读取的文件" title="按名称筛选已读取的文件" placeholder="筛选文件" value={fileFilter}
                    onChange={(event) => { keepBrowsingFiles(); setFileFilter(event.target.value); }} />
                  <IconButton tooltip size="small" label={workspace?.kind === 'personal' ? '打开日常结果目录' : '打开文件夹'}
                    busy={openingFolder} onClick={() => void openFolder()}><OpenFolderIcon /></IconButton>
                  <IconButton tooltip size="small" label="刷新目录" disabled={!session} aria-busy={loadingFiles || loadingPreview}
                    title={preview ? '刷新目录和当前文件' : '刷新目录'} onClick={refreshFiles}><RefreshIcon /></IconButton>
                </div>
                {!session && <p className="workbench-hint">打开文件夹以查看文件。</p>}
                {treeVisible && fileFeedback}
                {loadingFiles && treeVisible && <InlineNotice>正在读取目录…</InlineNotice>}
                {session && !loadingFiles && rootEntries && (
                  <div className="workbench-folder-tree" ref={folderTree}>
                    <div className="workbench-tree-content" hidden={filtering}>
                      <button type="button" className="workbench-root-folder" aria-expanded={rootExpanded} aria-label={`${rootExpanded ? '收起' : '展开'} ${rootLabel}`} title={workspace?.rootPath || session.workDir || 'AngelBot 自有日常结果目录'} onClick={() => setRootExpanded(value => !value)}>
                        <TreeCaret /><span className="file-type-icon folder">{rootExpanded ? <OpenFolderIcon /> : <FileIcon />}</span><span className="file-name">{rootLabel}</span>
                      </button>
                      {rootExpanded && <ul className="file-tree" aria-label={`${rootLabel} 的文件`}>
                        {rootEntries.length === 0 ? !fileError && <li className="context-empty-hint">目录为空</li> : <FileTreePage
                          key={`${session.id}:${fileRevision}`} entries={rootEntries} requiredEntryPath={pathForChildLevel(selectedPath)} renderEntry={(entry) => (
                            <FileTreeNode entry={entry} sessionId={session.id} onOpenFile={openEntry} onSaveFile={saveFile} savingFile={savingFile} onError={setFileError}
                              selectedPath={selectedPath} reveal={reveal} treeVisible={treeVisible && !filtering} onDirectoryLoaded={onDirectoryLoaded} />
                          )} />}
                      </ul>}
                    </div>
                    {filtering && (fileMatches.length ? <ul className="file-tree" aria-label="筛选结果">
                      <FileTreePage key={fileFilter.trim()} entries={fileMatches} requiredEntryPath={selectedPath} renderEntry={(entry) => (
                        <FileTreeNode entry={entry} sessionId={session.id} onOpenFile={openEntry} onSaveFile={saveFile}
                          savingFile={savingFile} onError={setFileError} selectedPath={selectedPath} reveal={null} treeVisible={treeVisible} showParentPath />
                      )} />
                    </ul> : <InlineNotice>已读取的目录中没有匹配文件。</InlineNotice>)}
                  </div>
                )}
              </div>
            </div>
          </section>
        )}

      </div>
    </WorkbenchFrame>
  );
}
