import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandPalette } from './index';
import { settingsNavItems } from '../Settings/components/SettingsIcons';
import { useNavigationStore } from '$stores/navigation';
import { useWorkspacesStore } from '$stores/workspaces';

const personal = { id: 'personal', name: 'AngelBot', kind: 'personal' as const, createdAt: 1, updatedAt: 2, activeSessionId: 'personal-main' };
const project = { id: 'project', name: 'Design Notes', kind: 'project' as const, rootPath: 'D:\\Projects\\Design Notes', createdAt: 1, updatedAt: 3, activeSessionId: 'project-main' };
const realOpenWorkspace = useWorkspacesStore.getState().openWorkspace;

describe('CommandPalette', () => {
  const openWorkspace = vi.fn().mockResolvedValue(true);

  beforeEach(() => {
    vi.clearAllMocks();
    useNavigationStore.setState({ currentPage: 'chat' });
    useWorkspacesStore.setState({
      workspaces: [personal, project],
      activeWorkspaceId: 'personal',
      recentProjectIds: [],
      loading: false,
      lastError: null,
      loadWorkspaces: vi.fn().mockResolvedValue(undefined),
      openWorkspace,
      createProject: vi.fn().mockResolvedValue(true),
    });
  });

  it('switches projects through the single workspace-level conversation', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<CommandPalette isOpen onClose={onClose} />);

    await user.click(screen.getByRole('option', { name: /Design Notes/ }));

    await waitFor(() => expect(openWorkspace).toHaveBeenCalledWith('project'));
    expect(useNavigationStore.getState().currentPage).toBe('chat');
    expect(onClose).toHaveBeenCalledWith('selected');
    expect(screen.queryByText('project-main')).not.toBeInTheDocument();
  });

  it('lets Escape dismiss the search without accepting a destination', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<CommandPalette isOpen onClose={onClose} />);
    await user.click(screen.getByRole('combobox', { name: '快速切换' }));
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledWith('dismissed');
    expect(openWorkspace).not.toHaveBeenCalled();
  });

  it('filters commands and supports keyboard navigation', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<CommandPalette isOpen onClose={onClose} />);

    const search = screen.getByRole('combobox', { name: '快速切换' });
    await user.type(search, '自动化{Enter}');

    expect(useNavigationStore.getState().currentPage).toBe('tasks');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('lists the settings navigation destinations once, using their visible names', async () => {
    const user = userEvent.setup();
    render(<CommandPalette isOpen onClose={vi.fn()} />);
    await user.type(screen.getByRole('combobox', { name: '快速切换' }), '设置');
    const options = within(screen.getByRole('group', { name: '设置' })).getAllByRole('option');
    expect(options.map(option => option.textContent)).toEqual(settingsNavItems.map(item => item.label));
    expect(new Set(options.map(option => option.id)).size).toBe(options.length);
  });

  it.each([
    ['电脑操作', 'desktopControl'],
    ['字号', 'appearance'],
    ['MCP', 'mcp'],
  ])('opens the registered settings destination for %s with Enter', async (query, target) => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const open = vi.fn();
    window.addEventListener('open-settings', open);
    try {
      render(<CommandPalette isOpen onClose={onClose} />);
      await user.type(screen.getByRole('combobox', { name: '快速切换' }), query + '{Enter}');
      expect(open).toHaveBeenCalledOnce();
      expect(open).toHaveBeenCalledWith(expect.objectContaining({ detail: target }));
      expect(onClose).toHaveBeenCalledWith('selected');
      expect(openWorkspace).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('open-settings', open);
    }
  });

  it('opens the highlighted project when a live list update changes the row order', async () => {
    const user = userEvent.setup();
    const other = { ...project, id: 'other', name: 'Design Handoff' };
    useWorkspacesStore.setState({ workspaces: [personal, project, other] });
    render(<CommandPalette isOpen onClose={vi.fn()} />);
    const search = screen.getByRole('combobox', { name: '快速切换' });
    await user.type(search, 'Design{ArrowDown}');
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent(other.name);
    act(() => useWorkspacesStore.setState({ recentProjectIds: [other.id] }));
    await user.keyboard('{Enter}');
    expect(openWorkspace).toHaveBeenCalledWith(other.id);
  });

  it('keeps Tab in the search field, accepts arrows there and restores the opener on Escape', async () => {
    const user = userEvent.setup();
    const close = vi.fn();
    const contents = (open: boolean) => <>
      <button>切换项目</button><CommandPalette isOpen={open} onClose={close} /><button>背景操作</button>
    </>;
    const frame = render(contents(false));
    const opener = screen.getByRole('button', { name: '切换项目' });
    await user.click(opener);
    frame.rerender(contents(true));
    const search = screen.getByRole('combobox', { name: '快速切换' });
    await waitFor(() => expect(search).toHaveFocus());
    await user.tab();
    expect(search).toHaveFocus();
    await user.tab({ shift: true });
    expect(search).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent(project.name);
    await user.type(search, '无此项目');
    await user.tab();
    expect(search).toHaveFocus();
    fireEvent.keyDown(search, { key: 'Escape', isComposing: true });
    expect(close).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(close).toHaveBeenCalledWith('dismissed');
    frame.rerender(contents(false));
    expect(opener).toHaveFocus();
    expect(openWorkspace).not.toHaveBeenCalled();
  });

  it.each(['superseded', 'navigated', 'reopened'] as const)('does not let a %s workspace command navigate or close a newer palette', async (mode) => {
    const user = userEvent.setup();
    const close = vi.fn();
    let finish!: (accepted: boolean) => void;
    openWorkspace.mockReturnValueOnce(new Promise<boolean>((resolve) => { finish = resolve; }));
    useNavigationStore.getState().setPage('memory');
    const frame = render(<CommandPalette isOpen onClose={close} />);
    await user.click(screen.getByRole('option', { name: /Design Notes/ }));
    if (mode === 'navigated') act(() => useNavigationStore.getState().setPage('knowledge'));
    if (mode === 'reopened') {
      frame.rerender(<CommandPalette isOpen={false} onClose={close} />);
      frame.rerender(<CommandPalette isOpen onClose={close} />);
    }
    await act(async () => { finish(mode !== 'superseded'); });
    expect(useNavigationStore.getState().currentPage).toBe(mode === 'navigated' ? 'knowledge' : 'memory');
    expect(close).not.toHaveBeenCalled();
  });

  it('lets reselecting the current workspace supersede a pending project opening through the real store', async () => {
    const user = userEvent.setup();
    const close = vi.fn();
    const requests: string[] = [];
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { finish = resolve; });
    const payload = (workspace: typeof personal | typeof project) => ({
      workspace, session: { id: workspace.activeSessionId, title: workspace.name, createdAt: 1, updatedAt: 1, contextVersion: 0 },
    });
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { cmd, args } = JSON.parse(String(init?.body));
      expect(cmd).toBe('open_workspace');
      requests.push(args.id);
      return args.id === project.id ? pending : new Response(JSON.stringify({ ok: true, data: payload(personal) }));
    });
    useWorkspacesStore.setState({ openWorkspace: realOpenWorkspace });
    useNavigationStore.getState().setPage('memory');
    const frame = render(<CommandPalette isOpen onClose={close} />);
    try {
      await user.click(screen.getByRole('option', { name: /Design Notes/ }));
      frame.rerender(<CommandPalette isOpen={false} onClose={close} />);
      frame.rerender(<CommandPalette isOpen onClose={close} />);
      await user.click(screen.getByRole('option', { name: /AngelBot 日常/ }));
      await waitFor(() => expect(requests).toEqual([project.id, personal.id]));
      await act(async () => { finish(new Response(JSON.stringify({ ok: true, data: payload(project) }))); });
      expect(useWorkspacesStore.getState().activeWorkspaceId).toBe(personal.id);
      expect(useNavigationStore.getState().currentPage).toBe('chat');
      expect(close).toHaveBeenCalledTimes(1);
    } finally { fetch.mockRestore(); }
  });

  it('provides a useful no-results state', async () => {
    const user = userEvent.setup();
    render(<CommandPalette isOpen onClose={vi.fn()} />);

    await user.type(screen.getByRole('combobox', { name: '快速切换' }), '不存在的入口');

    expect(screen.getByText('没有找到“不存在的入口”')).toBeInTheDocument();
    expect(screen.getByText(/试试项目名称/)).toBeInTheDocument();
  });

  it('limits visible workspace options while finding a project beyond that limit by path', async () => {
    const user = userEvent.setup();
    const tail = { ...project, id: 'last', name: 'Archive', rootPath: 'D:/owned/archive' };
    const others = Array.from({ length: 30 }, (_, number) => ({ ...project, id: `p${number}`, name: `Project ${number}` }));
    useWorkspacesStore.setState({ workspaces: [personal, ...others, tail] });
    render(<CommandPalette isOpen onClose={vi.fn()} />);
    expect(within(screen.getByRole('group', { name: '工作区' })).getAllByRole('option')).toHaveLength(20);
    expect(screen.getByRole('option', { name: /全部项目/ })).toBeVisible();
    expect(screen.queryByRole('option', { name: /Archive/ })).not.toBeInTheDocument();
    const search = screen.getByRole('combobox', { name: '快速切换' });
    await user.type(search, String.raw`D:\owned\archive`);
    expect(search).toHaveAttribute('aria-activedescendant', 'command-workspace-last');
    fireEvent.keyDown(search, { key: 'Enter', isComposing: true });
    expect(openWorkspace).not.toHaveBeenCalled();
    await user.keyboard('{Enter}');
    expect(openWorkspace).toHaveBeenCalledWith(tail.id);
  });
});
