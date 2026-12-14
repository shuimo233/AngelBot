import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { open } from '@tauri-apps/plugin-dialog';
import { Sidebar } from '$components/Sidebar';
import { useNavigationStore } from '$stores/navigation';
import { useWorkspacesStore } from '$stores/workspaces';
import { useThemeStore } from '$stores/theme';

vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));

const openDialogMock = vi.mocked(open);

const personal = { id: 'personal', name: 'AngelBot', kind: 'personal' as const, createdAt: 1, updatedAt: 2, activeSessionId: 'personal-main' };
const project = { id: 'angelbot', name: 'AngelBot', kind: 'project' as const, rootPath: 'D:\\Projects\\AngelBot', createdAt: 1, updatedAt: 3, activeSessionId: 'angelbot-main' };

describe('Sidebar workspace navigator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useThemeStore.setState({ layout: 'A' });
    useWorkspacesStore.setState({
      workspaces: [personal, project], recentProjectIds: [], activeWorkspaceId: 'personal', loading: false, lastError: null,
      loadWorkspaces: vi.fn().mockResolvedValue(undefined),
      openWorkspace: vi.fn().mockResolvedValue(true),
      createProject: vi.fn().mockResolvedValue(true),
    });
    useNavigationStore.setState({ currentPage: 'chat' });
  });

  it('separates daily navigation from project selection, never showing internal sessions', async () => {
    const user = userEvent.setup();
    render(<Sidebar />);
    expect(screen.getByRole('button', { name: '日常' })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('button', { name: 'AngelBot' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '项目' }));
    expect(useWorkspacesStore.getState().openWorkspace).not.toHaveBeenCalled();
    expect(screen.getAllByRole('button', { name: 'AngelBot' })).toHaveLength(1);
    expect(screen.queryByText('personal-main')).not.toBeInTheDocument();
    expect(screen.queryByText('angelbot-main')).not.toBeInTheDocument();
  });

  it('shows an actionable cue on the project route and exact shortcut without leaking a title or taking action', async () => {
    const user = userEvent.setup();
    const onWorkspaceOpened = vi.fn();
    const cues = { pendingWorkspaceIds: new Set([project.id]), unreadWorkspaceIds: new Set([project.id]) };
    const view = render(<Sidebar {...cues} onWorkspaceOpened={onWorkspaceOpened} />);
    const link = screen.getByRole('button', { name: '项目' });
    expect(link).toHaveAccessibleDescription('待确认');
    expect(link).toHaveTextContent('待确认');
    expect(link).not.toHaveAttribute('data-unread-reply');
    expect(screen.queryByRole('button', { name: project.name })).toBeNull();
    await user.click(link);
    const shortcut = screen.getByRole('button', { name: project.name });
    expect(shortcut).toHaveAttribute('data-pending-approval', 'true');
    expect(shortcut).toHaveTextContent('待确认');
    expect(onWorkspaceOpened).not.toHaveBeenCalled();
    await user.click(shortcut);
    expect(onWorkspaceOpened).toHaveBeenCalledWith(project.id);
    view.rerender(<Sidebar unreadWorkspaceIds={cues.unreadWorkspaceIds} />);
    expect(link).not.toHaveAttribute('data-pending-approval');
    expect(link).toHaveAccessibleDescription('有新回复');
  });

  it('keeps the decision text alongside the icon in compact layout B', () => {
    useThemeStore.setState({ layout: 'B' });
    useWorkspacesStore.setState({ activeWorkspaceId: project.id });
    render(<Sidebar pendingWorkspaceIds={new Set([personal.id])} />);
    const daily = screen.getByRole('button', { name: '日常' });
    expect(daily).toHaveAttribute('data-pending-approval', 'true');
    expect(daily).toHaveAttribute('title', '日常 · 待确认');
    expect(within(daily).getByText('待确认')).toBeVisible();
    expect(screen.getByRole('button', { name: '项目' })).not.toHaveAttribute('data-pending-approval');
  });

  it('keeps the current project and seven recent shortcuts, with a way to open the full project page', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const projects = Array.from({ length: 12 }, (_, index) => ({
      ...project, id: `project-${index}`, name: `项目 ${index}`, updatedAt: 20 - index,
      directoryConfirmed: index !== 10,
    }));
    useWorkspacesStore.setState({ workspaces: [personal, ...projects], recentProjectIds: ['missing', 'project-9', 'project-11'], activeWorkspaceId: 'project-11' });
    render(<Sidebar onClose={onClose} />);

    const shortcuts = within(screen.getByRole('navigation', { name: '最近项目' }));
    const orderedLabels = shortcuts.getAllByRole('button', { name: /^项目 \d+$/ }).map((button) => button.textContent);
    expect(orderedLabels).toEqual(['项目 11', '项目 9', ...Array.from({ length: 6 }, (_, index) => `项目 ${index}`)]);
    expect(shortcuts.getByRole('button', { name: '项目 11' })).toHaveAttribute('aria-current', 'true');
    expect(shortcuts.getByRole('button', { name: '确认恢复目录（1）' })).toBeInTheDocument();

    await user.click(shortcuts.getByRole('button', { name: '全部项目' }));
    expect(useNavigationStore.getState().currentPage).toBe('projects');
    expect(useWorkspacesStore.getState().openWorkspace).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
    expect(shortcuts.queryByRole('button', { name: '全部项目' })).not.toBeInTheDocument();

    act(() => useThemeStore.setState({ layout: 'B' }));
    expect(screen.queryByRole('navigation', { name: '最近项目' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '项目 11' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '项目', current: 'page' })).toBeInTheDocument();
  });

  it('switches layout without navigating or reopening a workspace', async () => {
    const user = userEvent.setup();
    render(<Sidebar />);
    const toggle = screen.getByRole('button', { name: '切换界面布局' });
    expect(toggle.previousElementSibling).toHaveClass('sidebar-profile-name');
    expect(toggle.parentElement).toHaveClass('sidebar-identity');
    expect(toggle.closest('footer')).toBeNull();
    expect(toggle.textContent).toBe('');
    expect(toggle.querySelector('svg')).toHaveAttribute('width', '20');
    expect(toggle.querySelector('svg')).toHaveAttribute('height', '20');
    expect(toggle).toHaveAttribute('title', '收起文字侧栏，切换到 B 生活视图');
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await user.tab();
    expect(toggle).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '切换界面布局' })).toBe(toggle);
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAttribute('title', '展开文字侧栏，切换到 A 安静工作区');
    expect(useThemeStore.getState().layout).toBe('B');
    expect(localStorage.getItem('ui-layout')).toBe('B');
    expect(screen.getByRole('button', { name: '日常' })).toHaveAttribute('aria-current', 'page');
    expect(useWorkspacesStore.getState().openWorkspace).not.toHaveBeenCalled();
    await user.click(toggle);
    expect(useThemeStore.getState().layout).toBe('A');
  });

  it('opens a workspace and returns to the single chat surface', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    useNavigationStore.setState({ currentPage: 'tasks' });
    render(<Sidebar open onClose={onClose} />);
    await user.click(screen.getByRole('button', { name: '日常' }));
    expect(useNavigationStore.getState().currentPage).toBe('chat');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useWorkspacesStore.getState().openWorkspace).toHaveBeenCalledWith('personal');
    await user.click(screen.getByRole('button', { name: '项目' }));
    await user.click(screen.getByRole('button', { name: 'AngelBot' }));
    expect(useWorkspacesStore.getState().openWorkspace).toHaveBeenCalledWith('angelbot');
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('keeps the current workspace visible and explains when switching fails', async () => {
    const user = userEvent.setup();
    useNavigationStore.setState({ currentPage: 'projects' });
    useWorkspacesStore.setState({
      openWorkspace: vi.fn().mockRejectedValue(new Error('项目目录已不可用')),
    });

    render(<Sidebar />);
    await user.click(screen.getByRole('button', { name: 'AngelBot' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('项目目录已不可用');
    expect(useNavigationStore.getState().currentPage).toBe('projects');
  });

  it('prevents overlapping workspace switches while one is opening', async () => {
    const user = userEvent.setup();
    useNavigationStore.setState({ currentPage: 'projects' });
    let resolveOpen: ((accepted: boolean) => void) | undefined;
    useWorkspacesStore.setState({
      openWorkspace: vi.fn().mockImplementation(() => new Promise<boolean>((resolve) => {
        resolveOpen = resolve;
      })),
    });

    render(<Sidebar />);
    const projectButton = screen.getByRole('button', { name: 'AngelBot' });
    await user.click(projectButton);

    await waitFor(() => expect(projectButton).toBeDisabled());
    expect(projectButton).toHaveAttribute('aria-busy', 'true');
    resolveOpen?.(true);
    await waitFor(() => expect(screen.getByRole('button', { name: '日常' })).not.toBeDisabled());
    expect(useWorkspacesStore.getState().openWorkspace).toHaveBeenCalledTimes(1);
  });

  it('creates a project from a directory boundary', async () => {
    const user = userEvent.setup();
    useNavigationStore.setState({ currentPage: 'projects' });
    openDialogMock.mockResolvedValue('D:\\Projects\\new-app');
    render(<Sidebar />);
    await user.click(screen.getByTitle('新建项目'));
    await waitFor(() => {
      expect(openDialogMock).toHaveBeenCalledWith({
        directory: true,
        multiple: false,
        title: '选择项目文件夹',
      });
      expect(useWorkspacesStore.getState().createProject).toHaveBeenCalledWith('D:\\Projects\\new-app');
    });
  });

  it('opens only one folder picker for repeated project requests until it settles', async () => {
    let finish!: (selected: null) => void;
    openDialogMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    openDialogMock.mockResolvedValue(null);
    render(<Sidebar />);

    act(() => {
      window.dispatchEvent(new CustomEvent('new-project'));
      window.dispatchEvent(new CustomEvent('new-project'));
    });
    expect(openDialogMock).toHaveBeenCalledTimes(1);

    await act(async () => { finish(null); });
    expect(useWorkspacesStore.getState().createProject).not.toHaveBeenCalled();
    expect(openDialogMock).toHaveBeenCalledTimes(1);

    await act(async () => { window.dispatchEvent(new CustomEvent('new-project')); });
    expect(openDialogMock).toHaveBeenCalledTimes(2);
  });

  it.each(['loading', 'failed', 'empty', 'refreshing', 'stale'] as const)(
    'distinguishes an empty project list from loading or failed reads (%s)', async state => {
      useNavigationStore.setState({ currentPage: 'projects' });
      const hasProjects = state === 'refreshing' || state === 'stale';
      const failed = state === 'failed' || state === 'stale';
      const reload = vi.fn().mockResolvedValue(undefined);
      useWorkspacesStore.setState({
        workspaces: hasProjects ? [personal, project] : [],
        loading: state === 'loading' || state === 'refreshing',
        lastError: failed ? '读取工作区失败' : null,
        loadWorkspaces: reload,
      });
      render(<Sidebar />);

      const empty = screen.queryByText('暂无项目');
      if (state === 'empty') expect(empty).toBeInTheDocument();
      else expect(empty).not.toBeInTheDocument();
      if (state === 'loading') expect(screen.getByRole('status')).toHaveTextContent('正在读取工作区');
      if (hasProjects) expect(screen.getByRole('button', { name: 'AngelBot' })).toBeInTheDocument();
      if (failed) {
        expect(screen.getByRole('alert')).toHaveTextContent('读取工作区失败');
        const user = userEvent.setup();
        await user.click(screen.getByRole('button', { name: '重新加载' }));
        expect(reload).toHaveBeenCalledTimes(2);
      }
    },
  );

  it.each([
    ['open', false], ['open', true], ['create', false], ['create', true],
  ] as const)('does not navigate after an unaccepted or superseded %s (accepted: %s)', async (kind, accepted) => {
    const user = userEvent.setup();
    const close = vi.fn();
    let finish!: (accepted: boolean) => void;
    const action = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    useWorkspacesStore.setState(kind === 'open' ? { openWorkspace: action } : { createProject: action });
    useNavigationStore.getState().setPage('projects');
    openDialogMock.mockResolvedValue('D:/Projects/new-app');
    render(<Sidebar open onClose={close} />);
    const button = kind === 'open' ? screen.getByRole('button', { name: 'AngelBot' }) : screen.getByTitle('新建项目');
    await user.click(button);
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    if (accepted) act(() => useNavigationStore.getState().setPage('knowledge'));
    await act(async () => { finish(accepted); });
    expect(useNavigationStore.getState().currentPage).toBe(accepted ? 'knowledge' : 'projects');
    expect(close).not.toHaveBeenCalled();
  });

  it('does not create a project when the folder picker is cancelled', async () => {
    const user = userEvent.setup();
    useNavigationStore.setState({ currentPage: 'projects' });
    openDialogMock.mockResolvedValue(null);
    render(<Sidebar />);
    await user.click(screen.getByTitle('新建项目'));
    await waitFor(() => expect(openDialogMock).toHaveBeenCalledOnce());
    expect(useWorkspacesStore.getState().createProject).not.toHaveBeenCalled();
  });
});
