import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { ReplyFileDelivery } from './components/CompletedFileTask';
import { ToolActionApproval } from './components/ToolActionApproval';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import { useSettingsStore } from './stores/settings';
import type { Workspace } from './lib/commands/workspace';
import { readSessionFile } from './lib/commands/file';
import * as activityCommands from './lib/commands/workspace-activity';
import { useSessionsStore } from './stores/sessions';
import { useThemeStore } from './stores/theme';
import type { ChatReplyTarget } from './lib/chat-reply-notification';
import { openCurrentModelConnection, openModelSettings } from './lib/model-config';

const appMocks = vi.hoisted(() => ({
  settings: {
    apiConfigLoaded: true,
    loadApiConfig: vi.fn(),
    profile: { name: 'My Bot' },
  },
  runDue: vi.fn(),
  workspaces: new Array<Workspace>(),
  activeWorkspaceId: '',
  openWorkspace: vi.fn(),
  setPage: vi.fn(),
  listenForReply: vi.fn(),
  reportVisibleChat: vi.fn(),
  settingsModal: vi.fn(),
}));

// Keep the real App lifecycle, with deterministic children/stores and no IPC,
// model, HTTP, local storage or operating-system notification dependencies.
vi.mock('./components/Sidebar', () => ({
  Sidebar: () => <aside className="sidebar">{useSettingsStore((state) => state.profile.name)}<button>布局测试入口</button></aside>,
}));
vi.mock('./components/ChatArea', () => ({ ChatArea: ({ replyTarget, onOpenDelegation }: { replyTarget?: ChatReplyTarget; onOpenDelegation?: (id: string) => void }) =>
  <main data-notification-reply={replyTarget?.messageId}><input aria-label="对话草稿" />
    <button data-delegation-id="fix-export" onClick={() => onOpenDelegation?.('fix-export')}>查看导出改动</button></main>,
}));
vi.mock('./lib/chat-reply-notification', () => ({
  listenForChatReplyActivation: appMocks.listenForReply,
  reportVisibleChatSession: appMocks.reportVisibleChat,
  useUnreadChatReplies: () => ({ targets: [], markRead: vi.fn() }),
  announceDevChatRepliesUpdate: () => {},
}));
vi.mock('./components/WorkspaceActivityCapsule', () => ({ WorkspaceActivityCapsule: () => null }));
vi.mock('./lib/commands/file', () => ({
  listWorkDir: vi.fn(async () => []),
  readSessionFile: vi.fn(async () => ({ success: true, content: 'File preview' })),
  saveSessionFile: vi.fn(),
}));
vi.mock('./components/Automation/AutomationPage', () => ({ AutomationPage: () => null }));
vi.mock('./components/Library/LibraryPage', () => ({ LibraryPage: () => null }));
vi.mock('./components/Settings', () => ({ SettingsModal: (props: unknown) => { appMocks.settingsModal(props); return null; } }));
vi.mock('./components/CommandPalette', () => ({ CommandPalette: () => null }));
vi.mock('./stores/settings', () => ({
  useSettingsStore: (selector: (state: unknown) => unknown) => selector(appMocks.settings),
}));
vi.mock('./stores/navigation', () => ({
  useNavigationStore: Object.assign((selector: (state: unknown) => unknown) => selector({ currentPage: 'chat' }), {
    getState: () => ({ currentPage: 'chat', setPage: appMocks.setPage }),
  }),
}));
vi.mock('./stores/workspaces', () => ({
  useWorkspacesStore: Object.assign((selector: (state: unknown) => unknown) => selector({
    workspaces: appMocks.workspaces,
    activeWorkspaceId: appMocks.activeWorkspaceId,
  }), { getState: () => ({ openWorkspace: appMocks.openWorkspace }) }),
}));
vi.mock('./lib/commands/automation', () => ({
  runDueAutomations: appMocks.runDue,
  getWorkspaceAutomationOverview: vi.fn().mockResolvedValue({ items: [], truncated: false }),
}));

describe('App', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    localStorage.clear();
    useThemeStore.setState({ layout: 'A' });
    appMocks.runDue.mockReset().mockResolvedValue(0);
    appMocks.listenForReply.mockReset().mockResolvedValue(() => {});
    appMocks.reportVisibleChat.mockReset().mockResolvedValue(undefined);
    appMocks.openWorkspace.mockReset();
    appMocks.workspaces = [];
    appMocks.activeWorkspaceId = '';
    useSessionsStore.setState({ sessions: [], activeSessionId: null, activeSession: null });
    vi.spyOn(window, 'setInterval');
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network access'));
  });

  it('reports the visible native chat and routes an activated reply to its original Main', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    appMocks.activeWorkspaceId = 'personal';
    useSessionsStore.setState({ activeSessionId: 'personal-main' });
    appMocks.openWorkspace.mockImplementation(async () => {
      appMocks.activeWorkspaceId = 'project';
      useSessionsStore.setState({ activeSessionId: 'project-main' });
      return true;
    });
    render(<App />);
    expect(appMocks.reportVisibleChat).toHaveBeenLastCalledWith('personal-main');
    act(() => window.dispatchEvent(new Event('open-settings')));
    expect(appMocks.reportVisibleChat).toHaveBeenLastCalledWith(null);

    const target = { workspaceId: 'project', sessionId: 'project-main', messageId: 'saved-reply' };
    await act(async () => { await appMocks.listenForReply.mock.calls[0][0](target); });
    expect(appMocks.openWorkspace).toHaveBeenCalledWith('project', 'project-main');
    expect(appMocks.setPage).toHaveBeenCalledWith('chat');
    expect(appMocks.reportVisibleChat).toHaveBeenLastCalledWith('project-main');
    expect(screen.getByRole('main')).toHaveAttribute('data-notification-reply', 'saved-reply');

    appMocks.openWorkspace.mockResolvedValue(false);
    await act(async () => { await appMocks.listenForReply.mock.calls[0][0]({ ...target, sessionId: 'old-main', messageId: 'old-reply' }); });
    expect(appMocks.setPage).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('main')).not.toHaveAttribute('data-notification-reply', 'old-reply');
  });

  afterEach(() => {
    expect(globalThis.fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('routes connection recovery to the active editor and ordinary model entry to the overview', () => {
    render(<App />);
    act(() => openCurrentModelConnection());
    expect(appMocks.settingsModal).toHaveBeenLastCalledWith(expect.objectContaining({
      isOpen: true, initialPage: 'api', initialModelConnection: 'current',
    }));
    act(() => openModelSettings());
    expect(appMocks.settingsModal).toHaveBeenLastCalledWith(expect.objectContaining({
      isOpen: true, initialPage: 'api', initialModelConnection: undefined,
    }));
  });

  it('does not make due scheduling depend on mounting or remounting the page', async () => {
    const view = render(<App />);
    await act(async () => {});
    view.unmount();
    render(<App />);
    await act(async () => {});
    expect(appMocks.runDue).not.toHaveBeenCalled();
    expect(window.setInterval).not.toHaveBeenCalledWith(expect.any(Function), 60_000);
  });

  it('renders the app title and keeps native file drops out of navigation', () => {
    const view = render(<App />);
    expect(screen.getByText('My Bot')).toBeInTheDocument();
    const outsideComposer = screen.getByRole('main');
    expect(fireEvent.dragOver(outsideComposer, { dataTransfer: { types: ['Files'], files: [] } })).toBe(false);
    expect(fireEvent.drop(outsideComposer, { dataTransfer: { types: ['Files'], files: [new File(['private'], 'ignored.txt')] } })).toBe(false);
    expect(fireEvent.drop(outsideComposer, { dataTransfer: { types: ['text/plain'], files: [] } })).toBe(true);
    view.unmount();
    expect(appMocks.runDue).not.toHaveBeenCalled();
  });

  it('changes layout without remounting the active conversation or discarding its draft', () => {
    const view = render(<App />);
    const draft = screen.getByRole('textbox', { name: '对话草稿' });
    fireEvent.change(draft, { target: { value: '尚未发送的请求' } });
    const owner = appMocks.activeWorkspaceId;
    act(() => useThemeStore.getState().setLayout('B'));
    expect(view.container.querySelector('.app-shell')).toHaveAttribute('data-layout', 'B');
    expect(screen.getByRole('textbox', { name: '对话草稿' })).toBe(draft);
    expect(draft).toHaveValue('尚未发送的请求');
    act(() => useThemeStore.getState().setLayout('A'));
    expect(view.container.querySelector('.app-shell')).toHaveAttribute('data-layout', 'A');
    expect(draft).toHaveValue('尚未发送的请求');
    expect(appMocks.activeWorkspaceId).toBe(owner);
    expect(appMocks.runDue).not.toHaveBeenCalled();
  });

  it('returns focus to the compact menu when the B rail becomes a closed A sidebar', () => {
    render(<App />);
    act(() => useThemeStore.getState().setLayout('B'));
    const menu = screen.getByRole('button', { name: '打开菜单' });
    vi.spyOn(menu, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 32, 34));
    screen.getByRole('button', { name: '布局测试入口' }).focus();
    act(() => useThemeStore.getState().setLayout('A'));
    expect(menu).toHaveFocus();
  });

  it('dismisses only the compact A drawer on Escape and leaves a top-level modal in control', () => {
    const view = render(<><App /><div role="dialog" aria-modal="true"><button>弹层操作</button></div></>);
    const menu = screen.getByRole('button', { name: '打开菜单' });
    const drawerAction = screen.getByRole('button', { name: '布局测试入口' });
    const modalAction = screen.getByRole('button', { name: '弹层操作' });
    const menuRect = vi.spyOn(menu, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 36, 36));
    fireEvent.click(menu);
    modalAction.focus();
    fireEvent.keyDown(modalAction, { key: 'Escape' });
    expect(screen.getByRole('button', { name: '关闭菜单' })).toBeInTheDocument();
    expect(modalAction).toHaveFocus();

    view.rerender(<><App /></>);
    drawerAction.focus();
    act(() => useThemeStore.getState().setLayout('B'));
    fireEvent.keyDown(drawerAction, { key: 'Escape' });
    expect(drawerAction).toHaveFocus();
    expect(screen.getByRole('button', { name: '关闭菜单' })).toBeInTheDocument();

    act(() => useThemeStore.getState().setLayout('A'));
    menuRect.mockReturnValue(new DOMRect());
    fireEvent.keyDown(drawerAction, { key: 'Escape' });
    expect(screen.getByRole('button', { name: '关闭菜单' })).toBeInTheDocument();

    menuRect.mockReturnValue(new DOMRect(0, 0, 36, 36));
    fireEvent.keyDown(drawerAction, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: '关闭菜单' })).not.toBeInTheDocument();
    expect(menu).toHaveFocus();
  });

  it.each([
    ['docs/weekly.md', '# 本周周报\n\n| 项目 | 进度 |\n| --- | --- |\n| 资料整理 | 已完成 |'],
    ['docs/weekly.html', '<!doctype html><html><body><h1>本周周报</h1><table><tr><th>项目</th><th>进度</th></tr><tr><td>资料整理</td><td>已完成</td></tr></table></body></html>'],
  ])('reads the weekly report %s before approval and from the delivered file', async (path, content) => {
    const sessionId = 'personal-main';
    appMocks.activeWorkspaceId = 'personal';
    appMocks.workspaces = [{ id: 'personal', name: 'AngelBot 日常', kind: 'personal', createdAt: 1, updatedAt: 1, activeSessionId: sessionId }];
    useSessionsStore.setState({ activeSessionId: sessionId, activeSession: { id: sessionId, title: '', createdAt: 1, updatedAt: 1, contextVersion: 0 } });
    const writes = new Map<string, string>();
    const approve = vi.fn(() => writes.set(path, content));
    vi.mocked(readSessionFile).mockImplementationOnce(async (_, file) => ({ success: writes.has(file), content: writes.get(file) }));

    // The synthetic write receipt replaces the model and disk; approval, reply
    // links, App's locate handler, and the file reader are production components.
    function ReportReply() {
      const [done, setDone] = useState(false);
      return done ? <ReplyFileDelivery files={[{ path, readBack: false }]} /> :
        <ToolActionApproval toolName="write_file" arguments={{ path, content }} layout="compact"
          onResolve={(decision) => { if (decision === 'approved') { approve(); setDone(true); } }} />;
    }
    function readReport(surface: ReturnType<typeof within>) {
      if (path.endsWith('.md')) {
        expect(surface.getByRole('heading', { name: '本周周报' })).toBeVisible();
        return surface.getByRole('table');
      }
      const frame = surface.getByTitle('HTML 阅读预览');
      expect(frame).toHaveAttribute('sandbox', '');
      const doc = new DOMParser().parseFromString(frame.getAttribute('srcdoc')!, 'text/html');
      expect(doc.querySelector('h1')?.textContent).toBe('本周周报');
      return doc.querySelector('table');
    }
    render(<><section aria-label="周报回复"><ReportReply /></section><App /></>);
    const row = screen.getByRole('region', { name: '周报回复' });
    const reply = within(row);
    const preview = reply.getByRole('button', { name: '预览文档' });
    const approveButton = reply.getByRole('button', { name: '允许一次' });
    const stableReplyText = row.textContent;
    preview.focus();
    fireEvent.click(preview);
    const dialog = screen.getByRole('dialog', { name: path });
    const reader = within(dialog);
    expect(row).not.toContainElement(dialog);
    expect(readReport(reader)?.textContent).toContain('资料整理已完成');
    expect(row.textContent).toBe(stableReplyText);
    fireEvent.click(reader.getByRole('button', { name: '查看原文' }));
    expect(reader.getByRole('region', { name: '拟写入的正文' }).textContent).toBe(content);
    expect(row.textContent).toBe(stableReplyText);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(dialog).not.toBeInTheDocument();
    expect(preview).toHaveFocus();
    expect(approve).not.toHaveBeenCalled();
    expect(readSessionFile).not.toHaveBeenCalled();
    fireEvent.click(approveButton);
    fireEvent.click(reply.getByRole('button', { name: `在工作台中定位 ${path}` }));
    const workbench = within(await screen.findByRole('complementary', { name: '工作侧栏' }));
    await waitFor(() => expect(readReport(workbench)?.textContent).toContain('资料整理已完成'));
    expect(readSessionFile).toHaveBeenCalledWith(sessionId, path);
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it('never dispatches an old file locator into a new workspace or restored directory scope', async () => {
    appMocks.workspaces = [{ id: 'personal', name: 'AngelBot 日常', kind: 'personal', createdAt: 1, updatedAt: 1, activeSessionId: 'personal-main' }];
    appMocks.activeWorkspaceId = 'personal';
    useSessionsStore.setState({ activeSessionId: 'personal-main', activeSession: { id: 'personal-main', title: '', createdAt: 1, updatedAt: 1, contextVersion: 0 } });
    const view = render(<App />);
    act(() => { window.dispatchEvent(new CustomEvent('angelbot:locate-file', { detail: { path: 'receipt.json' } })); });
    expect(await screen.findByText('receipt.json')).toBeInTheDocument();
    expect(readSessionFile).toHaveBeenCalledWith('personal-main', 'receipt.json');
    const project: Workspace = { id: 'project', name: 'Project', kind: 'project', rootPath: 'D:/owned', createdAt: 1, updatedAt: 1, activeSessionId: 'project-main' };
    act(() => {
      appMocks.workspaces.push(project);
      appMocks.activeWorkspaceId = 'project';
      useSessionsStore.setState({ activeSessionId: 'project-main', activeSession: { id: 'project-main', title: '', createdAt: 1, updatedAt: 1, contextVersion: 0 } });
      view.rerender(<App />);
    });
    expect(readSessionFile).not.toHaveBeenCalledWith('project-main', 'receipt.json');
    expect(screen.getByRole('complementary', { name: '工作侧栏' })).not.toHaveTextContent('receipt.json');
    act(() => { window.dispatchEvent(new CustomEvent('angelbot:locate-file', { detail: { path: 'plan.md' } })); });
    expect(await screen.findByText('plan.md')).toBeInTheDocument();
    expect(readSessionFile).toHaveBeenCalledWith('project-main', 'plan.md');
    project.rootPath = 'D:/relocated'; project.directoryConfirmed = true;
    view.rerender(<App />);
    expect(screen.getByRole('complementary', { name: '工作侧栏' })).not.toHaveTextContent('plan.md');
    await waitFor(() => expect(readSessionFile).toHaveBeenCalledTimes(2));
  });

  it('opens the selected delegation directly and drops the target when the main session changes', async () => {
    const project: Workspace = { id: 'project', name: '笔记', kind: 'project', activeSessionId: 'main-1', createdAt: 1, updatedAt: 1 };
    appMocks.workspaces = [project]; appMocks.activeWorkspaceId = project.id;
    const session = { id: 'main-1', title: '笔记', createdAt: 1, updatedAt: 1, contextVersion: 0 };
    useSessionsStore.setState({ activeSession: session, activeSessionId: session.id });
    const read = vi.spyOn(activityCommands, 'getWorkspaceDelegationDetail').mockResolvedValue({
      delegationId: 'fix-export', files: [], previews: [], handoffStatus: null, approval: null,
      item: { id:'fix-export', goal:'保留标题空格', status:'running', activity:'Codex 已开始处理', updatedAt:1,
        reviewerStatus:null, summary:null, keyFacts:[], milestonesCompleted:0, milestonesTotal:0,
        verificationsPassed:0, verificationsTotal:0, evidenceCount:0 },
    });
    const view = render(<App />);
    const task = screen.getByRole('button', { name: '查看导出改动' });
    fireEvent.click(task);
    expect(await screen.findByRole('heading', { name: '保留标题空格' })).toBeInTheDocument();
    expect(read).toHaveBeenCalledWith(project.id, session.id, 'fix-export', undefined);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(task).toHaveFocus());
    fireEvent.click(task);
    expect(await screen.findByRole('heading', { name: '保留标题空格' })).toBeInTheDocument();
    project.activeSessionId = 'main-2';
    act(() => useSessionsStore.setState({ activeSession: { ...session, id: 'main-2' }, activeSessionId: 'main-2' }));
    view.rerender(<App />);
    expect(screen.queryByRole('region', { name: '委派任务详情' })).not.toBeInTheDocument();
    expect(read.mock.calls.some(([workspace, main, id]) =>
      workspace === project.id && main === 'main-2' && id === 'fix-export')).toBe(false);
  });

  it('opens workbench shortcuts from chat and honors a repeated view request after a tab change', async () => {
    appMocks.workspaces = [{ id: 'personal', name: 'AngelBot 日常', kind: 'personal', createdAt: 1, updatedAt: 1, activeSessionId: 'personal-main' }];
    appMocks.activeWorkspaceId = 'personal';
    render(<App />);

    const draft = screen.getByRole('textbox', { name: '对话草稿' });
    expect(fireEvent.keyDown(draft, { key: 'p', ctrlKey: true })).toBe(true);
    expect(screen.queryByRole('complementary', { name: '工作侧栏' })).not.toBeInTheDocument();
    expect(fireEvent.keyDown(document.body, { key: 'p', ctrlKey: true })).toBe(false);
    const files = await screen.findByRole('button', { name: '结果文件' });
    expect(files).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: '浏览器' }));
    expect(files).toHaveAttribute('aria-pressed', 'false');
    fireEvent.keyDown(document.body, { key: 'p', ctrlKey: true });
    expect(files).toHaveAttribute('aria-pressed', 'true');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('complementary', { name: '工作侧栏' })).not.toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: '.', ctrlKey: true });
    expect(screen.getByRole('button', { name: '任务' })).toHaveAttribute('aria-pressed', 'true');
  });
});
