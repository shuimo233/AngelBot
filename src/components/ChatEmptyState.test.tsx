import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ChatEmptyState,
  ChatKnowledgeSuggestion,
  ChatStarterPrompts,
  greetingForHour,
  pickTodayAutomations,
  starterPromptsForWorkspace,
} from './ChatEmptyState';
import { useKnowledgeStore } from '$stores/knowledge';
import { useNavigationStore } from '$stores/navigation';
import { useSettingsStore } from '$stores/settings';
import { useWorkspacesStore } from '$stores/workspaces';
import type { WorkspaceAutomationStatus } from '$lib/commands/automation';

vi.mock('$lib/commands/automation', () => ({
  getWorkspaceAutomationOverview: vi.fn(),
}));
vi.mock('$lib/commands/memory', () => ({
  getMemories: vi.fn().mockResolvedValue([]),
}));

import { getWorkspaceAutomationOverview } from '$lib/commands/automation';
import { getMemories } from '$lib/commands/memory';

const getAutomationsMock = vi.mocked(getWorkspaceAutomationOverview);

const makeAutomation = (overrides: Partial<WorkspaceAutomationStatus>): WorkspaceAutomationStatus => ({
  id: 'a1',
  title: '整理笔记',
  triggerKind: 'schedule',
  triggerValue: '每天 21:00',
  enabled: true,
  executorKind: 'agent',
  workspaceId: 'personal',
  nextRunAt: null,
  lastRunAt: null,
  latestRun: null,
  lastSkippedAt: null,
  maaConfig: null,
  ...overrides,
});

const todayAt = (hour: number) => {
  const date = new Date();
  date.setHours(hour, 0, 0, 0);
  return Math.floor(date.getTime() / 1000);
};

describe('greetingForHour', () => {
  it('按时间段返回问候语', () => {
    expect(greetingForHour(8)).toBe('早上好');
    expect(greetingForHour(14)).toBe('下午好');
    expect(greetingForHour(22)).toBe('晚上好');
  });
});

describe('pickTodayAutomations', () => {
  it('只保留启用且下次运行在今天的任务，最多 3 条并按时间排序', () => {
    const items: WorkspaceAutomationStatus[] = [
      makeAutomation({ id: 'late', title: '晚间任务', nextRunAt: todayAt(21) }),
      makeAutomation({ id: 'early', title: '早间任务', nextRunAt: todayAt(8) }),
      makeAutomation({ id: 'disabled', title: '已暂停', enabled: false, nextRunAt: todayAt(9) }),
      makeAutomation({ id: 'tomorrow', title: '明天任务', nextRunAt: todayAt(9) + 86400 }),
      makeAutomation({ id: 'no-run', title: '未排期', nextRunAt: null }),
      makeAutomation({ id: 'mid', title: '午间任务', nextRunAt: todayAt(12) }),
      makeAutomation({ id: 'extra', title: '第四条', nextRunAt: todayAt(23) }),
    ];
    const picked = pickTodayAutomations(items, new Date(), 'personal');
    expect(picked.map((item) => item.id)).toEqual(['early', 'mid', 'late']);
  });

  it('指定工作区时不会展示其他项目的提醒', () => {
    const items = [
      makeAutomation({ id: 'personal', workspaceId: 'personal', nextRunAt: todayAt(9) }),
      makeAutomation({ id: 'project', workspaceId: 'project-a', nextRunAt: todayAt(10) }),
    ];

    expect(pickTodayAutomations(items, new Date(), 'personal').map((item) => item.id)).toEqual(['personal']);
  });
});

describe('starterPromptsForWorkspace', () => {
  it('个人空间和项目给出不同的任务起点', () => {
    expect(starterPromptsForWorkspace(false).map((item) => item.key)).toEqual([
      'plan-today', 'create-reminder', 'use-knowledge',
    ]);
    expect(starterPromptsForWorkspace(true).map((item) => item.key)).toEqual([
      'understand-project', 'diagnose-problem', 'review-changes',
    ]);
  });
});

describe('ChatEmptyState', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    getAutomationsMock.mockResolvedValue({ items: [], truncated: false });
    useWorkspacesStore.setState({
      workspaces: [{ id: 'personal', kind: 'personal', name: 'Personal', activeSessionId: 's1', createdAt: 1, updatedAt: 1 }],
      activeWorkspaceId: 'personal',
    });
    useKnowledgeStore.setState({ entries: [{
      id: 'k1', content: '偏好浓缩咖啡', category: 'knowledge', importance: 5, source: 'knowledge', createdAt: 1, updatedAt: 1, scope: 'global', isPermanent: false, forgetStage: 'active',
    }], isLoading: false, hasLoaded: false, error: null });
    useNavigationStore.setState({ currentPage: 'chat' });
  });

  it('显示时间问候', () => {
    render(<ChatEmptyState />);
    expect(screen.getByText(/^(早上好|下午好|晚上好)$/)).toBeInTheDocument();
  });

  it('uses the saved assistant identity and never loads an imported remote avatar', () => {
    const { activeProfile, profile } = useSettingsStore.getState();
    const raster = 'data:image/png;base64,aGVsbG8=';
    useSettingsStore.setState({ activeProfile: { ...activeProfile, name: '星汐', avatar: 'https://example.invalid/avatar.png' }, profile: { ...profile, name: '未保存草稿', avatar: raster } });
    const view = render(<ChatEmptyState />);
    const avatar = () => view.container.querySelector('.assistant-avatar');
    try {
      expect(screen.getByText('星汐')).toBeVisible();
      expect(screen.queryByText('未保存草稿')).not.toBeInTheDocument();
      expect(avatar()).toHaveAttribute('src', expect.stringContaining('128x128.png'));
      act(() => useSettingsStore.setState({ activeProfile: { ...activeProfile, name: '星汐', avatar: raster } }));
      expect(avatar()).toHaveAttribute('src', raster);
      fireEvent.error(avatar()!);
      expect(avatar()).toHaveAttribute('src', expect.stringContaining('128x128.png'));
    } finally {
      view.unmount();
      useSettingsStore.setState({ activeProfile, profile });
    }
  });

  it('个人空间任务起点只写入草稿，不直接发送', async () => {
    const user = userEvent.setup();
    const onDraftSelect = vi.fn();
    render(<ChatStarterPrompts isProject={false} onDraftSelect={onDraftSelect} />);

    await user.click(screen.getByRole('button', { name: /整理今天的安排/ }));
    expect(onDraftSelect).toHaveBeenCalledWith('帮我把今天要处理的事情整理成按优先级排序的行动清单。先问我缺少的关键信息。');
  });

  it('项目空状态提示从哪里查看文件与任务', () => {
    useWorkspacesStore.setState({
      workspaces: [{ id: 'project', kind: 'project', name: 'AngelBot', rootPath: 'D:\\AngelBot', activeSessionId: 's2', createdAt: 1, updatedAt: 1 }],
      activeWorkspaceId: 'project',
    });
    render(<ChatEmptyState />);

    expect(screen.getByText('在工作台查看文件和任务。')).toBeInTheDocument();
  });

  it('项目任务起点优先读取和诊断，不默认修改', () => {
    render(<ChatStarterPrompts isProject onDraftSelect={vi.fn()} />);

    expect(screen.getByRole('button', { name: /了解当前项目/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /检查近期变更/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /整理今天的安排/ })).not.toBeInTheDocument();
  });

  it('空白对话保留引导，不重复加载和展示自动化历史', () => {
    getAutomationsMock.mockResolvedValue({ items: [
      makeAutomation({ id: 'a1', title: '整理笔记', triggerValue: '每天 21:00', workspaceId: 'personal', nextRunAt: todayAt(21) }),
      makeAutomation({ id: 'a2', title: '已暂停任务', enabled: false, nextRunAt: todayAt(9) }),
      makeAutomation({ id: 'a3', title: '明天的任务', nextRunAt: todayAt(9) + 86400 }),
    ], truncated: false });
    render(<ChatEmptyState />);

    expect(getAutomationsMock).not.toHaveBeenCalled();
    expect(screen.queryByText('事项回看')).not.toBeInTheDocument();
    expect(screen.getByText(/^(早上好|下午好|晚上好)$/)).toBeInTheDocument();
    expect(screen.queryByText('整理笔记')).not.toBeInTheDocument();
    expect(screen.queryByText('已暂停任务')).not.toBeInTheDocument();
    expect(screen.queryByText('明天的任务')).not.toBeInTheDocument();
  });

  it('尚未解析到真实空间时不会加载或展示其他空间提醒', () => {
    useWorkspacesStore.setState({ workspaces: [], activeWorkspaceId: 'unknown' });
    render(<ChatEmptyState />);

    expect(getAutomationsMock).not.toHaveBeenCalled();
    expect(screen.queryByText('事项回看')).not.toBeInTheDocument();
  });

  it('资料库为空时显示建议，点击后跳转到资料库', async () => {
    const user = userEvent.setup();
    useKnowledgeStore.setState({ entries: [], isLoading: false, error: null });
    render(<ChatKnowledgeSuggestion />);

    const suggestion = await screen.findByRole('button', { name: '添加第一条资料' });
    await user.click(suggestion);
    expect(useNavigationStore.getState().currentPage).toBe('knowledge');
  });

  it('reuses a shared in-flight load and the known empty library across draft edits', async () => {
    useKnowledgeStore.setState({ entries: [], isLoading: false, error: null, hasLoaded: false });
    let finish: (entries: []) => void = () => {};
    const read = vi.mocked(getMemories).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { rerender } = render(<ChatKnowledgeSuggestion />);
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    rerender(null);
    rerender(<ChatKnowledgeSuggestion />);
    expect(screen.queryByRole('button', { name: '添加第一条资料' })).not.toBeInTheDocument();
    await act(async () => finish([]));
    expect(await screen.findByRole('button', { name: '添加第一条资料' })).toBeVisible();
    for (let edit = 0; edit < 2; edit++) {
      rerender(null);
      rerender(<ChatKnowledgeSuggestion />);
      expect(screen.getByRole('button', { name: '添加第一条资料' })).toBeVisible();
    }
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('keeps the empty library suggestion hidden when knowledge cannot be checked', async () => {
    useKnowledgeStore.setState({ entries: [], isLoading: false, error: null, hasLoaded: false });
    const read = vi.mocked(getMemories).mockRejectedValueOnce(new Error('read failed'));
    render(<ChatKnowledgeSuggestion />);
    await waitFor(() => expect(useKnowledgeStore.getState().error).toBe('read failed'));
    expect(read).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: '添加第一条资料' })).not.toBeInTheDocument();
  });

  it('忽略建议后写入 localStorage 且不再出现', async () => {
    const user = userEvent.setup();
    useKnowledgeStore.setState({ entries: [], isLoading: false, error: null });
    const { unmount } = render(<ChatKnowledgeSuggestion />);

    await user.click(await screen.findByRole('button', { name: '忽略添加资料建议' }));
    expect(localStorage.getItem('angelbot.emptyState.dismissed.no-knowledge')).toBe('1');
    expect(screen.queryByRole('button', { name: '添加第一条资料' })).not.toBeInTheDocument();

    unmount();
    render(<ChatKnowledgeSuggestion />);
    await waitFor(() => expect(screen.queryByRole('button', { name: '添加第一条资料' })).not.toBeInTheDocument());
  });
});
