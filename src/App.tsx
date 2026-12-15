import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent } from 'react';
import { TactileControls } from './ui/TactileControls';
import { useAppearanceStore } from '$stores/appearance';
import { listen } from '@tauri-apps/api/event';
import { DESKTOP_PET_OPEN_CHAT } from '$lib/commands/desktop-pet';
import { isTauriRuntime } from '$lib/invoke';
import { listenForChatReplyActivation, reportVisibleChatSession, useUnreadChatReplies, type ChatReplyTarget } from '$lib/chat-reply-notification';
import { Sidebar } from './components/Sidebar';
import { SidebarToggleIcon } from './components/SidebarToggleIcon';
import { ChatArea, type DelegationChatActions } from './components/ChatArea';
import { RightPanel, type WorkspaceView } from './components/RightPanel';
import { AutomationPage } from './components/Automation/AutomationPage';
import { LibraryPage } from './components/Library/LibraryPage';
import { ProjectsPage } from './components/ProjectsPage';
import { RuntimeHealthNotice } from './components/RuntimeHealthNotice';
import { SettingsModal } from './components/Settings';
import { CommandPalette } from './components/CommandPalette';
import type { SettingsPage } from './components/Settings/types';
import type { CurrentModelSettingsTarget } from './lib/model-config';
import { useNavigationStore } from './stores/navigation';
import { useSessionsStore } from './stores/sessions';
import { useSettingsStore } from './stores/settings';
import { useWorkspacesStore } from './stores/workspaces';
import { initializeTheme, useThemeStore } from './stores/theme';
import { initializeAppearance } from './stores/appearance';
import './styles/settings.css';
import './styles/layouts.css';

interface OpenSettingsEvent extends Event {
  detail?: SettingsPage | CurrentModelSettingsTarget;
}

interface LocateFileEvent extends Event {
  detail?: { path?: unknown };
}

// HTML file drops belong to an explicit child target, never WebView navigation.
// Do not stop propagation: the composer's bounded loader still handles its drop.
function preventFileNavigation(event: DragEvent<HTMLDivElement>) {
  if (event.dataTransfer.files.length || event.dataTransfer.types.includes('Files')) event.preventDefault();
}

function visibleCompactMenu() {
  const menu = document.querySelector<HTMLButtonElement>('.mobile-menu-btn');
  return menu && menu.getBoundingClientRect().width > 0 ? menu : null;
}

function watchViewportSize(update: () => void) {
  window.addEventListener('resize', update);
  return () => window.removeEventListener('resize', update);
}

export default function App() {
  const apiConfigLoaded = useSettingsStore((s) => s.apiConfigLoaded);
  const loadApiConfig = useSettingsStore((s) => s.loadApiConfig);
  const currentPage = useNavigationStore((s) => s.currentPage);
  const workspaces = useWorkspacesStore((s) => s.workspaces);
  const activeWorkspaceId = useWorkspacesStore((s) => s.activeWorkspaceId);
  const activeSessionId = useSessionsStore((s) => s.activeSessionId);
  const dark = useThemeStore((s) => s.resolvedTheme === 'dark');
  const toggleTheme = useThemeStore((s) => s.toggleTheme);
  const backgroundImage = useAppearanceStore((s) => s.bgImage);
  const layout = useThemeStore((s) => s.layout);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsPage, setSettingsPage] = useState<SettingsPage>('notifications');
  const [initialModelConnection, setInitialModelConnection] = useState<'current'>();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [workbenchOpen, setWorkbenchOpen] = useState(false);
  const [workbenchRequest, setWorkbenchRequest] = useState<{
    view: WorkspaceView; revision: number;
    target?: { id: string; sessionId: string; workspaceId: string };
  } | null>(null);
  const delegationChat = useRef<DelegationChatActions>(null);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [replyTarget, setReplyTarget] = useState<ChatReplyTarget | null>(null);
  const { targets, markRead: markChatReplyRead } = useUnreadChatReplies();
  const { unread, approvals } = useMemo(() => {
    const sessions = new Map(workspaces.map(workspace => [workspace.id, workspace.activeSessionId]));
    const unread = new Map<string, ChatReplyTarget>();
    const approvals = new Map<string, ChatReplyTarget>();
    for (const target of targets) {
      if (sessions.get(target.workspaceId) !== target.sessionId) continue;
      (target.kind === 'approval' ? approvals : unread).set(target.workspaceId, target);
    }
    return { unread, approvals };
  }, [targets, workspaces]);
  const unreadWorkspaceIds = useMemo(() => new Set(unread.keys()), [unread]);
  // The active conversation already has its own approval controls.
  const pendingWorkspaceIds = useMemo(() => {
    const background = new Set(approvals.keys());
    if (currentPage === 'chat' && activeWorkspaceId && approvals.get(activeWorkspaceId)?.sessionId === activeSessionId) {
      background.delete(activeWorkspaceId);
    }
    return background;
  }, [approvals, activeSessionId, activeWorkspaceId, currentPage]);
  const targetsRef = useRef({ unread, approvals });
  useLayoutEffect(() => { targetsRef.current = { unread, approvals }; }, [unread, approvals]);
  const locateReply = useCallback((workspaceId: string) => {
    // Resolve the latest target only on a deliberate workspace selection.
    const { approvals, unread } = targetsRef.current;
    const reply = approvals.get(workspaceId) ?? unread.get(workspaceId);
    if (reply && useSessionsStore.getState().activeSessionId === reply.sessionId) setReplyTarget({ ...reply });
  }, []);
  const [fileLocator, setFileLocator] = useState<{
    path: string;
    origin: HTMLButtonElement | null;
    revision: number;
    workspaceId: string;
    sessionId: string;
    rootPath?: string;
    directoryConfirmed?: boolean;
  } | null>(null);
  const activeWorkspace = workspaces.find((workspace) => workspace.id === activeWorkspaceId);
  const workbenchAvailable = activeWorkspace?.kind === 'project' || activeWorkspace?.kind === 'personal';
  // Effects run after children can consume props: reject an old scope during
  // render, before RightPanel can dispatch a read against the new Main.
  const scopedFileLocator = fileLocator
    && fileLocator.workspaceId === activeWorkspaceId
    && fileLocator.sessionId === activeWorkspace?.activeSessionId
    && fileLocator.rootPath === activeWorkspace?.rootPath
    && fileLocator.directoryConfirmed === activeWorkspace?.directoryConfirmed
    ? fileLocator : null;
  const closeWorkbench = useCallback(() => {
    setWorkbenchOpen(false);
    setWorkbenchRequest(null);
    setFileLocator(null);
  }, []);
  const finishReplyNavigation = useCallback((target: ChatReplyTarget) => {
    setReplyTarget(current => current === target ? null : current);
  }, []);
  const returnWorkbenchFocus = useCallback(() => {
    window.requestAnimationFrame(() => {
      const fileOrigin = scopedFileLocator?.origin;
      if (fileOrigin?.isConnected) {
        fileOrigin.focus({ preventScroll: true });
        return;
      }
      const id = !scopedFileLocator && workbenchRequest?.target?.id;
      const origin = id && Array.from(document.querySelectorAll<HTMLButtonElement>('button[data-delegation-id]'))
        .find(button => button.dataset.delegationId === id);
      (origin || document.querySelector<HTMLButtonElement>('button[aria-controls="conversation-workbench"]'))?.focus();
    });
  }, [scopedFileLocator, workbenchRequest?.target?.id]);
  const toggleWorkbench = useCallback(() => {
    if (workbenchOpen) {
      closeWorkbench();
      returnWorkbenchFocus();
    } else setWorkbenchOpen(true);
  }, [closeWorkbench, returnWorkbenchFocus, workbenchOpen]);
  const openWorkbenchView = useCallback((view: WorkspaceView) => {
    setFileLocator(null);
    setWorkbenchRequest((current) => ({ view, revision: (current?.revision ?? 0) + 1 }));
    setWorkbenchOpen(true);
  }, []);
  const openDelegation = (id: string) => {
    if (!activeWorkspace || activeSessionId !== activeWorkspace.activeSessionId || !activeSessionId) return;
    const target = { id, workspaceId: activeWorkspace.id, sessionId: activeSessionId };
    setFileLocator(null);
    setWorkbenchRequest(current => ({ view: 'activity', revision: (current?.revision ?? 0) + 1, target }));
    setWorkbenchOpen(true);
  };
  const selectedDelegation = workbenchRequest?.target;
  const delegationId = selectedDelegation && selectedDelegation.workspaceId === activeWorkspaceId
    && selectedDelegation.sessionId === activeSessionId && activeWorkspace?.activeSessionId === activeSessionId
    ? selectedDelegation.id : undefined;

  // Discard the finished locator state when its owner changes; the synchronous
  // scope check above already prevents consumption before this effect runs.
  useEffect(() => {
    setFileLocator(null);
    setWorkbenchRequest(current => current?.target ? { view: current.view, revision: current.revision } : current);
  }, [activeWorkspaceId, activeWorkspace?.activeSessionId, activeWorkspace?.rootPath, activeWorkspace?.directoryConfirmed]);

  useEffect(() => {
    if (!apiConfigLoaded) {
      void loadApiConfig();
    }
  }, [apiConfigLoaded, loadApiConfig]);

  useEffect(() => initializeTheme(), []);
  useEffect(() => initializeAppearance(), []);
  // Match the two widths at which the navigation or workbench actually covers the chat.
  const chatCovered = useSyncExternalStore(watchViewportSize, () =>
    (layout === 'A' && sidebarOpen && window.innerWidth <= 959)
    || (workbenchAvailable && workbenchOpen && window.innerWidth <= 1050));
  const visibleChatSession = currentPage === 'chat' && !settingsOpen && !commandPaletteOpen && !chatCovered ? activeSessionId : null;
  const activeUnread = activeWorkspaceId && visibleChatSession ? unread.get(activeWorkspaceId) : undefined;
  useLayoutEffect(() => {
    if (!isTauriRuntime()) return;
    const report = () => {
      const sessionId = document.visibilityState === 'hidden' ? null : visibleChatSession;
      void reportVisibleChatSession(sessionId).catch(() => {});
    };
    report();
    document.addEventListener('visibilitychange', report);
    return () => {
      document.removeEventListener('visibilitychange', report);
    };
  }, [visibleChatSession]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let generation = 0;
    void listenForChatReplyActivation(async target => {
      if (disposed) return;
      const request = ++generation;
      const { openWorkspace } = useWorkspacesStore.getState();
      const page = useNavigationStore.getState().currentPage;
      try {
        const opened = await openWorkspace(target.workspaceId, target.sessionId);
        if (disposed || request !== generation || !opened || useNavigationStore.getState().currentPage !== page) return;
        setSettingsOpen(false);
        setCommandPaletteOpen(false);
        setSidebarOpen(false);
        closeWorkbench();
        useNavigationStore.getState().setPage('chat');
        setReplyTarget(target);
      } catch {
        // The native callback has already restored the window if the workspace is gone.
      }
    }).then(stop => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(() => {});
    return () => { disposed = true; unlisten?.(); };
  }, [closeWorkbench]);

  useEffect(() => {
    setReplyTarget(current => current && (currentPage !== 'chat' || current.workspaceId !== activeWorkspaceId
      || current.sessionId !== activeSessionId) ? null : current);
  }, [activeWorkspaceId, activeSessionId, currentPage]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen(DESKTOP_PET_OPEN_CHAT, () => {
      if (!disposed) useNavigationStore.getState().setPage('chat');
    }).then(stop => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(() => {
      // The desktop window can still bring AngelBot to the foreground.
    });
    return () => { disposed = true; unlisten?.(); };
  }, []);

  // B's rail is always visible. Returning to compact A must not strand
  // keyboard focus in its now off-screen sidebar.
  useEffect(() => {
    if (layout !== 'A' || sidebarOpen || !document.activeElement?.closest('.sidebar')) return;
    visibleCompactMenu()?.focus();
  }, [layout, sidebarOpen]);

  useEffect(() => {
    const handleLocateFile = (event: Event) => {
      if (!workbenchAvailable || !activeWorkspace) return;
      const path = (event as LocateFileEvent).detail?.path;
      if (typeof path !== 'string' || !path.trim()) return;
      setFileLocator((current) => ({
        path: path.trim(), revision: (current?.revision ?? 0) + 1,
        origin: event.target instanceof HTMLButtonElement ? event.target : null,
        workspaceId: activeWorkspace.id,
        sessionId: activeWorkspace.activeSessionId,
        rootPath: activeWorkspace.rootPath,
        directoryConfirmed: activeWorkspace.directoryConfirmed,
      }));
      setWorkbenchOpen(true);
    };
    window.addEventListener('angelbot:locate-file', handleLocateFile);
    return () => window.removeEventListener('angelbot:locate-file', handleLocateFile);
  }, [workbenchAvailable, activeWorkspace]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const modalOpen = Boolean(document.querySelector('[aria-modal="true"]'));
      if (e.key === 'Escape' && !e.defaultPrevented && !modalOpen) {
        const menu = layout === 'A' && sidebarOpen ? visibleCompactMenu() : null;
        if (menu) {
          e.preventDefault();
          setSidebarOpen(false);
          menu.focus();
          return;
        }
        if (workbenchOpen && currentPage === 'chat') {
          e.preventDefault();
          closeWorkbench();
          returnWorkbenchFocus();
          return;
        }
      }
      if (modalOpen && document.querySelector('.ui-single-field-editor[aria-modal="true"]')) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLocaleLowerCase() === 'k') {
        e.preventDefault();
        setCommandPaletteOpen((open) => !open);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault();
        setSettingsPage('notifications');
        setInitialModelConnection(undefined);
        setSettingsOpen(true);
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'n') {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('new-project'));
      }
      if (!(e.metaKey || e.ctrlKey) || e.defaultPrevented || e.repeat || e.isComposing || modalOpen
        || currentPage !== 'chat' || !workbenchAvailable) return;
      if (e.key === '.') {
        e.preventDefault();
        toggleWorkbench();
        return;
      }
      if (e.altKey || e.shiftKey || (e.target instanceof HTMLElement
        && e.target.closest('input, textarea, select, [contenteditable="true"]'))) return;
      const key = e.key.toLowerCase();
      const view: WorkspaceView | null = key === 'p' ? 'files' : key === 'j' ? 'activity' : key === 't' ? 'browser' : null;
      if (!view) return;
      e.preventDefault();
      openWorkbenchView(view);
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [workbenchAvailable, workbenchOpen, currentPage, layout, sidebarOpen, closeWorkbench, returnWorkbenchFocus, toggleWorkbench, openWorkbenchView]);

  useEffect(() => {
    const handleOpenSettings = (event: Event) => {
      const { detail } = event as OpenSettingsEvent;
      const targetCurrentConnection = typeof detail === 'object' && detail?.page === 'api' && detail.connection === 'current';
      if (typeof detail === 'string' && detail.trim()) {
        setSettingsPage(detail === 'desktop-control' ? 'desktopControl' : detail);
      }
      if (targetCurrentConnection) setSettingsPage('api');
      setInitialModelConnection(targetCurrentConnection ? 'current' : undefined);
      setSettingsOpen(true);
    };

    window.addEventListener('open-settings', handleOpenSettings);
    return () => window.removeEventListener('open-settings', handleOpenSettings);
  }, []);

  return (
    <div className={`app app-shell${currentPage === 'chat' ? ' app-shell--chat' : ''}${workbenchOpen && workbenchAvailable && currentPage === 'chat' ? ' app-shell--workbench' : ''}`}
      data-layout={layout} onDragOver={preventFileNavigation} onDrop={preventFileNavigation}>
      {backgroundImage && <img className="app-backdrop" src={backgroundImage} alt="" aria-hidden="true" draggable={false} />}
      <header className="layout-context-header" aria-label="当前工作区">
        <span>{activeWorkspace?.name || 'AngelBot'}</span>
      </header>
      {/* 窄窗口（<960px）显示的移动端顶栏，内含侧栏菜单按钮 */}
      <div className="mobile-topbar">
        <button
          type="button"
          className="mobile-menu-btn"
          aria-label="打开菜单"
          aria-description={pendingWorkspaceIds.size ? '待确认' : unreadWorkspaceIds.size ? '有新回复' : undefined}
          data-pending-approval={pendingWorkspaceIds.size > 0 || undefined}
          data-unread-reply={!pendingWorkspaceIds.size && unreadWorkspaceIds.size > 0 || undefined}
          title={pendingWorkspaceIds.size ? '展开侧栏 · 待确认' : '展开侧栏'}
          onClick={() => setSidebarOpen(true)}
        >
          <SidebarToggleIcon />
          {pendingWorkspaceIds.size > 0 && <small className="sidebar-approval" aria-hidden="true">待确认</small>}
        </button>
      </div>
      <Sidebar
        dark={dark}
        onToggleTheme={toggleTheme}
        onOpenSettings={() => {
          setSettingsPage('notifications');
          setInitialModelConnection(undefined);
          setSettingsOpen(true);
        }}
        onOpenQuickSwitch={() => setCommandPaletteOpen(true)}
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        unreadWorkspaceIds={unreadWorkspaceIds}
        pendingWorkspaceIds={pendingWorkspaceIds}
        onWorkspaceOpened={locateReply}
      />
      {sidebarOpen && (
        <button type="button" className="sidebar-scrim" aria-label="关闭菜单" onClick={() => setSidebarOpen(false)} />
      )}
      {currentPage === 'chat' ? (
        <ChatArea workbenchOpen={workbenchOpen} onToggleWorkbench={workbenchAvailable ? toggleWorkbench : undefined}
          delegationActions={delegationChat} onOpenDelegation={workbenchAvailable ? openDelegation : undefined}
          onOpenWorkbenchView={workbenchAvailable ? openWorkbenchView : undefined}
          replyTarget={replyTarget?.workspaceId === activeWorkspaceId && replyTarget.sessionId === activeSessionId
            && (replyTarget.kind !== 'approval' || approvals.get(activeWorkspaceId)?.messageId === replyTarget.messageId)
            ? replyTarget : null}
          unreadReply={activeUnread?.sessionId === visibleChatSession ? activeUnread : undefined}
          onUnreadReplyVisible={markChatReplyRead}
          onReplyNavigationFinished={finishReplyNavigation} />
      ) : (
        <div className="main-with-nav">
          <RuntimeHealthNotice />
          <TactileControls.Provider value>
            {currentPage === 'tasks' && <AutomationPage />}
            {currentPage === 'knowledge' && <LibraryPage />}
          </TactileControls.Provider>
          {currentPage === 'projects' && <ProjectsPage unreadWorkspaceIds={unreadWorkspaceIds}
            pendingWorkspaceIds={pendingWorkspaceIds} onWorkspaceOpened={locateReply} />}
        </div>
      )}
      {workbenchOpen && workbenchAvailable && currentPage === 'chat' && (
        <RightPanel
          onClose={closeWorkbench}
          onReturnFocus={returnWorkbenchFocus}
          delegationId={delegationId} onOpenDelegation={openDelegation}
          onDelegationList={() => openWorkbenchView('activity')}
          onReviewDelegation={(messageId, callId) => {
            closeWorkbench();
            delegationChat.current?.reveal(messageId, callId);
          }}
          onApplyDelegation={async (messageId, callId) => {
            if (!delegationChat.current || !activeSessionId) throw new Error('请重新打开当前任务。');
            await delegationChat.current.apply(activeSessionId, messageId, callId);
          }}
          locateRequest={scopedFileLocator}
          workspaceView={workbenchRequest?.view}
          workspaceViewRevision={workbenchRequest?.revision}
        />
      )}
      <SettingsModal
        isOpen={settingsOpen}
        initialPage={settingsPage}
        onPageChange={setSettingsPage}
        initialModelConnection={initialModelConnection}
        onClose={() => {
          setSettingsOpen(false);
          setInitialModelConnection(undefined);
        }}
      />
      <CommandPalette
        isOpen={commandPaletteOpen}
        onClose={reason => {
          setCommandPaletteOpen(false);
          if (reason !== 'selected' || !sidebarOpen) return;
          setSidebarOpen(false);
          requestAnimationFrame(() => {
            if (document.activeElement?.closest('.sidebar') && !document.querySelector('[aria-modal="true"]')) {
              visibleCompactMenu()?.focus();
            }
          });
        }}
        onWorkspaceOpened={locateReply}
      />
    </div>
  );
}
