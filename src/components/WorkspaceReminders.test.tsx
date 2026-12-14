import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getWorkspaceAutomationOverview, type WorkspaceAutomationOverview, type WorkspaceAutomationStatus } from '$lib/commands/automation';
import { AUTOMATIONS_UPDATED_EVENT } from '$lib/automation-events';
import { useNavigationStore } from '$stores/navigation';
import { useReceiptNotices } from '$stores/automationReceiptNotices';
import {
  pendingAutomations,
  pickTodayTriggeredAutomations,
  WorkspaceReminders,
} from './WorkspaceReminders';

vi.mock('$lib/commands/automation', () => ({ getWorkspaceAutomationOverview: vi.fn() }));
const getOverviewMock = vi.mocked(getWorkspaceAutomationOverview);
const now = new Date(2026, 9, 3, 15, 0, 0);
const todayAt = (hour: number) => new Date(2026, 9, 3, hour, 0, 0).getTime() / 1000;

function automation(overrides: Partial<WorkspaceAutomationStatus> = {}): WorkspaceAutomationStatus {
  return {
    id: 'reminder-1', title: '记得喝水', triggerKind: 'once',
    triggerValue: '2026-10-03T16:00:00', enabled: true,
    executorKind: 'notification', workspaceId: 'personal', nextRunAt: todayAt(16),
    lastRunAt: null, latestRun: null, lastSkippedAt: null, maaConfig: null,
    ...overrides,
  };
}

function overview(items: WorkspaceAutomationStatus[] = [], truncated = false): WorkspaceAutomationOverview {
  return { items, truncated };
}

function run(status: string, startedAt = todayAt(14), summary = ''): NonNullable<WorkspaceAutomationStatus['latestRun']> {
  return { id: `run-${status}`, status, summary, exitCode: null, startedAt };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
  return { promise, resolve, reject };
}

async function openReminderRecords() {
  await userEvent.setup().click(await screen.findByRole('button', { name: '查看事项' }));
  return screen.getByRole('dialog', { name: '事项记录' });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  vi.clearAllMocks();
  useReceiptNotices.setState({ seen: {} });
  getOverviewMock.mockResolvedValue(overview());
  useNavigationStore.setState({ currentPage: 'chat', automationTarget: null });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('workspace reminder selection', () => {
  it('未确定空间时绝不返回全局提醒', () => {
    const items = [automation()];
    expect(pendingAutomations(items)).toEqual([]);
    expect(pendingAutomations(items, null)).toEqual([]);
    expect(pickTodayTriggeredAutomations([automation({ lastRunAt: todayAt(14) })], now)).toEqual([]);
  });

  it('待执行列表保留本空间的未来排期，按时间排序并过滤重复、停用及无效记录', () => {
    const items = [
      automation({ id: 'late', nextRunAt: todayAt(19) }),
      automation({ id: 'early', nextRunAt: todayAt(16) }),
      automation({ id: 'early', nextRunAt: todayAt(16) }),
      automation({ id: 'middle', nextRunAt: todayAt(17) }),
      automation({ id: 'extra', nextRunAt: todayAt(20) }),
      automation({ id: 'paused', enabled: false }),
      automation({ id: 'unscoped', workspaceId: '' }),
      automation({ id: 'project', workspaceId: 'project-a' }),
      automation({ id: 'invalid', nextRunAt: Number.NaN }),
      automation({ id: 'infinite', nextRunAt: Infinity }),
      automation({ id: 'missing', nextRunAt: null }),
      automation({ id: 'tomorrow', nextRunAt: todayAt(16) + 86400 }),
    ];
    expect(pendingAutomations(items, 'personal').map((item) => item.id)).toEqual([
      'early', 'middle', 'late', 'extra', 'tomorrow',
    ]);
  });

  it('同一时间用稳定ID排序，与接口输入顺序无关', () => {
    const items = [automation({ id: 'b' }), automation({ id: 'a' })];
    expect(pendingAutomations(items, 'personal').map((item) => item.id)).toEqual(['a', 'b']);
    expect(pendingAutomations([...items].reverse(), 'personal').map((item) => item.id)).toEqual(['a', 'b']);
  });

  it('只有今日真实lastRunAt进入记录，取消不是完成且停用的一次提醒仍能回看', () => {
    const items = [
      automation({ id: 'cancelled', enabled: false, lastRunAt: null }),
      automation({ id: 'fired-once', enabled: false, nextRunAt: null, lastRunAt: todayAt(14) }),
      automation({ id: 'earlier', lastRunAt: todayAt(8) }),
      automation({ id: 'earlier', lastRunAt: todayAt(8) }),
      automation({ id: 'yesterday', lastRunAt: todayAt(14) - 86400 }),
      automation({ id: 'future', lastRunAt: todayAt(16) }),
      automation({ id: 'invalid', lastRunAt: Number.NaN }),
      automation({ id: 'project', workspaceId: 'project-a', lastRunAt: todayAt(14) }),
      automation({ id: 'unscoped', workspaceId: '', lastRunAt: todayAt(14) }),
    ];
    expect(pickTodayTriggeredAutomations(items, now, 'personal').map((item) => item.id)).toEqual(['fired-once', 'earlier']);
  });
});

describe('WorkspaceReminders', () => {
  it('compact conversation state hides schedules and finished history without discarding workbench records', async () => {
    getOverviewMock.mockResolvedValue(overview([
      automation(),
      automation({id:'ended',title:'旧运行结果',enabled:false,nextRunAt:null,latestRun:run('completed')}),
    ]));
    const view = render(<WorkspaceReminders workspaceId="personal" compact />);
    await act(async () => {});
    expect(view.container).toBeEmptyDOMElement();
    view.rerender(<WorkspaceReminders workspaceId="personal" />);
    await openReminderRecords();
    expect(await screen.findByText('事项回看')).toBeVisible();
    expect(screen.getByText('旧运行结果')).toBeVisible();
    expect(screen.getByText('记得喝水')).toBeVisible();
  });

  it('compact state retains running and failed signals, scope filtering and stale-read errors', async () => {
    getOverviewMock.mockResolvedValue(overview([
      automation({latestRun:run('running')}),
      automation({id:'queued',latestRun:run('queued')}),
      automation({id:'failed',title:'需检查',latestRun:run('failed')}),
      automation({id:'other',workspaceId:'project',latestRun:run('running')}),
    ]));
    render(<WorkspaceReminders workspaceId="personal" compact />);
    const link = await screen.findByRole('button', { name: '需检查 · 执行失败' });
    expect(link).toHaveAttribute('title', expect.stringContaining('自动化 · 1 项需处理 · 1 项进行中 · 1 项排队中'));
    expect(link).not.toHaveTextContent(/进行中|排队中/);
    fireEvent.click(link);
    expect(useNavigationStore.getState().currentPage).toBe('tasks');
    expect(useNavigationStore.getState().automationTarget).toEqual({
      workspaceId: 'personal', automationId: 'failed', showHistory: true, runId: 'run-failed',
    });
    expect(useReceiptNotices.getState().seen).toEqual({});
    expect(screen.queryByText('运行结果')).not.toBeInTheDocument();
    getOverviewMock.mockRejectedValue(new Error('ipc unavailable'));
    act(() => { fireEvent(window,new Event(AUTOMATIONS_UPDATED_EVENT)); });
    expect(await screen.findByRole('button',{name:'自动化 · 暂未更新'})).toBeVisible();
  });

  it('keeps ordinary progress in the workbench, without taking space in the conversation', async () => {
    getOverviewMock.mockResolvedValue(overview([
      automation({ id: 'preparing', latestRun: run('running') }),
      automation({ id: 'next', latestRun: run('queued') }),
    ]));
    const view = render(<WorkspaceReminders workspaceId="personal" compact />);
    await act(async () => {});
    expect(view.container).toBeEmptyDOMElement();
    view.rerender(<WorkspaceReminders workspaceId="personal" />);
    expect(await screen.findByText(/等待结果 1 · 排队中 1/)).toBeVisible();
    const records = await openReminderRecords();
    expect(within(records).getByText(/等待运行结果 ·/)).toBeVisible();
    expect(within(records).getByText(/排队中 ·/)).toBeVisible();
  });

  it('highlights one decision first, then unresolved evidence before a newer failure', async () => {
    const approval = automation({ id: 'ask', title: '归档笔记', executorKind: 'agent', latestRun: run('awaiting_confirmation', todayAt(10)) });
    const check = automation({ id: 'check', title: '导出清单', executorKind: 'script', latestRun: run('attention_required', todayAt(11)) });
    const issue = automation({ id: 'issue', title: '整理文件', executorKind: 'script', latestRun: run('failed') });
    useReceiptNotices.getState().acknowledge('personal', approval.id, approval.latestRun!.id);
    useReceiptNotices.getState().acknowledge('personal', check.id, check.latestRun!.id);
    getOverviewMock.mockResolvedValue(overview([issue, check, approval]));
    render(<WorkspaceReminders workspaceId="personal" compact />);
    const ask = await screen.findByRole('button', { name: /归档笔记 · 等你确认/ });
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(ask).toHaveAttribute('title', expect.stringContaining('另有 2 项待处理'));
    getOverviewMock.mockResolvedValue(overview([issue, check]));
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    const review = await screen.findByRole('button', { name: /导出清单 · 结果待核对/ });
    expect(screen.getAllByRole('button')).toHaveLength(1);
    await userEvent.click(review);
    expect(useNavigationStore.getState().automationTarget).toEqual({
      workspaceId: 'personal', automationId: check.id, showHistory: true, runId: check.latestRun!.id,
    });
    getOverviewMock.mockResolvedValue(overview([issue, { ...check, latestRun: { ...check.latestRun!, ownerReviewedAt: todayAt(14) } }]));
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    expect(await screen.findByRole('button', { name: '整理文件 · 执行失败' })).toBeVisible();
  });

  it.each(['failed', 'timed_out', 'interrupted'])('dismisses only this %s receipt, never the task or its next failure', async status => {
    const item = automation({ id: 'daily', title: '同步项目', executorKind: 'script', latestRun: run(status) });
    getOverviewMock.mockResolvedValue(overview([item]));
    const view = render(<WorkspaceReminders workspaceId="personal" compact />);
    await userEvent.click(await screen.findByRole('button', { name: '收起同步项目的本次提醒' }));
    expect(view.container).toBeEmptyDOMElement();
    view.unmount();
    const reopened = render(<WorkspaceReminders workspaceId="personal" compact />);
    await act(async () => {});
    expect(reopened.container).toBeEmptyDOMElement();
    reopened.rerender(<WorkspaceReminders workspaceId="personal" />);
    expect(await screen.findByText(/需要处理 1/)).toBeVisible();
    getOverviewMock.mockResolvedValue(overview([{ ...item, latestRun: { ...item.latestRun!, id: 'new-id' } }]));
    reopened.rerender(<WorkspaceReminders workspaceId="personal" compact />);
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    expect(await screen.findByRole('button', { name: '收起同步项目的本次提醒' })).toBeVisible();
  });

  it('links a partial MAA receipt to its run and dismisses only that occurrence', async () => {
    const completed = { taskId: 1, chain: 'Fight', status: 'completed' as const };
    const missing = { taskId: 2, chain: 'Award', status: 'unconfirmed' as const };
    const partial = { ...run('completed'), id: 'partial-1', maaTasks: { items: [completed, missing], omitted: 0 } };
    const job = automation({ id: 'maa-notice', title: '明日方舟日常', executorKind: 'maa', latestRun: partial });
    const quiet = [
      automation({ id: 'script', executorKind: 'script', latestRun: run('completed') }),
      automation({ id: 'receiptless', executorKind: 'maa', latestRun: run('completed') }),
      automation({ id: 'all-done', executorKind: 'maa', latestRun: { ...partial, maaTasks: { items: [completed], omitted: 0 } } }),
      { ...job, workspaceId: 'other' },
    ];
    getOverviewMock.mockResolvedValue(overview([...quiet, job]));
    const view = render(<WorkspaceReminders workspaceId="personal" compact />);
    const link = await screen.findByRole('button', { name: /明日方舟日常.*1 项待核对/ });
    fireEvent.click(link);
    expect(useNavigationStore.getState().automationTarget).toEqual({
      workspaceId: 'personal', automationId: job.id, showHistory: true, runId: partial.id,
    });
    fireEvent.click(screen.getByRole('button', { name: '收起明日方舟日常的本次提醒' }));
    expect(view.container).toBeEmptyDOMElement();
    view.unmount();
    const reopened = render(<WorkspaceReminders workspaceId="personal" compact />);
    await act(async () => {});
    expect(reopened.container).toBeEmptyDOMElement();

    getOverviewMock.mockResolvedValue(overview([{ ...job, latestRun: { ...partial, id: 'partial-2' } }]));
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    expect(await screen.findByRole('button', { name: /明日方舟日常.*1 项待核对/ })).toBeVisible();
  });

  it('shows a pending Agent confirmation in chat and targets only the owning task', async () => {
    const confirmation = automation({ id: 'approval', title: '待确认的整理', executorKind: 'agent', latestRun: run('awaiting_confirmation') });
    getOverviewMock.mockResolvedValue(overview([
      confirmation,
      automation({ id: 'private', workspaceId: 'project', executorKind: 'agent', latestRun: run('awaiting_confirmation') }),
    ]));
    const view = render(<WorkspaceReminders workspaceId="personal" compact />);
    const indicator = await screen.findByRole('button', { name: '待确认的整理 · 等你确认' });
    expect(indicator).toHaveAttribute('title', expect.stringContaining('自动化 · 1 项待确认'));
    expect(screen.queryByRole('button', { name: /收起/ })).not.toBeInTheDocument();
    await userEvent.click(indicator);
    expect(useNavigationStore.getState().automationTarget).toEqual({ automationId: 'approval', workspaceId: 'personal' });

    view.rerender(<WorkspaceReminders workspaceId="personal" />);
    await openReminderRecords();
    const results = screen.getByRole('region', { name: '运行结果' });
    expect(within(results).getByText(/等待确认 ·/)).toBeVisible();
    expect(within(results).getAllByRole('listitem')).toHaveLength(1);
    await userEvent.click(within(results).getByRole('button', { name: '查看 待确认的整理 的任务详情' }));
    expect(useNavigationStore.getState().automationTarget).toMatchObject({ automationId: 'approval', workspaceId: 'personal' });
  });

  it('通知关闭时保留未发送回执，不称为完成或需要重试', async () => {
    getOverviewMock.mockResolvedValue(overview([
      automation({ enabled: false, nextRunAt: null, lastRunAt: todayAt(14),
        latestRun: run('skipped', todayAt(14), '通知已关闭，本次提醒未发送；不会自动补发') }),
    ]));
    render(<WorkspaceReminders workspaceId="personal" />);
    await openReminderRecords();
    const results = await screen.findByRole('region', { name: '运行结果' });
    expect(within(results).getByText(/本次未发送 ·/)).toBeVisible();
    expect(within(results).getByText('通知已关闭，需要时可手动提醒。')).toBeVisible();
    expect(screen.queryByText('已完成')).not.toBeInTheDocument();
    expect(screen.queryByText(/需要处理/)).not.toBeInTheDocument();
  });

  it('事项回看同时呈现待执行Agent任务与已触发通知，不将触发说成任务完成', async () => {
    getOverviewMock.mockResolvedValue(overview([
      automation({
        id: 'daily-agent', title: '每日整理待办', executorKind: 'agent',
        triggerKind: 'schedule', triggerValue: '每天 16:00',
      }),
      automation({
        id: 'fired-notification', title: '喝水提醒', enabled: false,
        nextRunAt: null, lastRunAt: todayAt(14),
      }),
    ]));
    render(<WorkspaceReminders workspaceId="personal" />);
    await openReminderRecords();

    expect(await screen.findByText('事项回看')).toBeVisible();
    expect(screen.getByText('待执行 1 · 今日已触发 1')).toBeVisible();
    const pendingSection = screen.getByRole('region', { name: '待执行' });
    const triggeredSection = screen.getByRole('region', { name: '今日已触发' });
    expect(within(pendingSection).getByText('每日整理待办')).toBeVisible();
    expect(within(pendingSection).getByText(/自动任务/)).toBeVisible();
    expect(within(pendingSection).queryByText('喝水提醒')).not.toBeInTheDocument();
    expect(within(triggeredSection).getByText('喝水提醒')).toBeVisible();
    expect(within(triggeredSection).queryByText('每日整理待办')).not.toBeInTheDocument();
    expect(screen.getByText(/请在运行结果核对本次状态/)).toBeVisible();
    expect(screen.queryByText('待提醒')).not.toBeInTheDocument();
    expect(screen.queryByText('已完成')).not.toBeInTheDocument();
  });

  it('keeps summary actions visible and opens grouped records in a keyboard-accessible dialog', async () => {
    const user = userEvent.setup();
    const earlier = Math.floor(Date.now() / 1000) - 1;
    getOverviewMock.mockResolvedValue(overview([
      automation(),
      automation({ id: 'fired', title: '已触发的提醒', enabled: false, nextRunAt: null, lastRunAt: earlier }),
      automation({ id: 'cancelled', title: '取消的事项', enabled: false, lastRunAt: null }),
      automation({ id: 'other', title: '另一个空间的提醒', workspaceId: 'project' }),
    ]));
    render(<WorkspaceReminders workspaceId="personal" />);

    const summary = await screen.findByRole('region', { name: '事项回看' });
    expect(within(summary).getByText('待执行 1 · 今日已触发 1')).toBeVisible();
    expect(within(summary).getByRole('button', { name: '刷新事项' })).toBeVisible();
    expect(within(summary).getByRole('button', { name: '查看自动化页' })).toBeVisible();
    expect(screen.queryByText('记得喝水')).not.toBeInTheDocument();

    const trigger = within(summary).getByRole('button', { name: '查看事项' });
    trigger.focus();
    await user.keyboard('{Enter}');
    const dialog = screen.getByRole('dialog', { name: '事项记录' });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: '关闭' })).toHaveFocus());
    expect(within(dialog).getByText('记得喝水')).toBeVisible();
    expect(within(dialog).getByText('已触发的提醒')).toBeVisible();
    expect(within(dialog).getByText(/请在运行结果核对本次状态/)).toBeVisible();
    expect(screen.queryByText('取消的事项')).not.toBeInTheDocument();
    expect(screen.queryByText('另一个空间的提醒')).not.toBeInTheDocument();
    expect(screen.queryByText('已完成')).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: '事项记录' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    await user.click(within(summary).getByRole('button', { name: '查看自动化页' }));
    expect(useNavigationStore.getState().currentPage).toBe('tasks');
  });

  it('保留未来待执行事项，列表各限三条并显示完整计数', async () => {
    const earlier = Math.floor(Date.now() / 1000) - 1;
    getOverviewMock.mockResolvedValue(overview([
      ...Array.from({ length: 4 }, (_, i) => automation({ id: `pending-${i}`, title: `待提醒-${i}`, nextRunAt: todayAt(16) + 86400 * (i + 1) })),
      ...Array.from({ length: 4 }, (_, i) => automation({ id: `triggered-${i}`, title: `触发-${i}`, enabled: false, lastRunAt: earlier - i })),
    ]));
    render(<WorkspaceReminders workspaceId="personal" />);
    await openReminderRecords();

    expect(await screen.findByText('待执行 4 · 今日已触发 4')).toBeVisible();
    const pendingSection = screen.getByRole('region', { name: '待执行' });
    const triggeredSection = screen.getByRole('region', { name: '今日已触发' });
    expect(within(pendingSection).getAllByRole('listitem')).toHaveLength(3);
    expect(within(triggeredSection).getAllByRole('listitem')).toHaveLength(3);
    expect(screen.queryByText('待提醒-3')).not.toBeInTheDocument();
    expect(screen.queryByText('触发-3')).not.toBeInTheDocument();
  });

  it('counts a missed script separately from a late one-time reminder that still triggered', async () => {
    getOverviewMock.mockResolvedValue(overview([
      automation({ id: 'script', title: '脚本任务', executorKind: 'script', triggerKind: 'schedule',
        nextRunAt: todayAt(13) + 86400, lastMissedAt: todayAt(13), mostRecentMissAt: todayAt(13) }),
      automation({ id: 'reminder', title: '喝水提醒', enabled: false, nextRunAt: null,
        lastRunAt: todayAt(14), latestRun: { ...run('completed', todayAt(14)), scheduledAt: todayAt(12) } }),
    ]));
    render(<WorkspaceReminders workspaceId="personal" />);
    await openReminderRecords();
    expect(await screen.findByText('待执行 1 · 今日已触发 1 · 今日错过 1 项')).toBeVisible();
    const results = screen.getByRole('region', { name: '运行结果' });
    expect(within(results).getByText(/^已错过 · 原定 今天/)).toBeVisible();
    expect(within(results).getByText(/^原定 今天/)).toBeVisible();
    expect(within(results).getByText(/^提醒已触发/)).toBeVisible();
    expect(within(results).getByText('请查看 Windows 通知确认是否收到。')).toBeVisible();
    const triggered = screen.getByRole('region', { name: '今日已触发' });
    expect(within(triggered).getByText('喝水提醒')).toBeVisible();
    expect(within(triggered).queryByText('脚本任务')).not.toBeInTheDocument();
  });

  it('keeps a planned miss in the daily count after a later manual run succeeds', async () => {
    getOverviewMock.mockResolvedValue(overview([
      automation({ id: 'script', title: '脚本任务', executorKind: 'script', triggerKind: 'schedule',
        nextRunAt: todayAt(13) + 86400, mostRecentMissAt: todayAt(13),
        lastRunAt: todayAt(14), latestRun: run('completed', todayAt(14)) }),
    ]));
    render(<WorkspaceReminders workspaceId="personal" />);
    await openReminderRecords();
    expect(await screen.findByText(/今日已触发 1 · 今日错过 1 项/)).toBeVisible();
    const results = screen.getByRole('region', { name: '运行结果' });
    expect(within(results).getByText(/^脚本已结束/)).toBeVisible();
    expect(within(results).queryByText(/^已错过 · 原定/)).not.toBeInTheDocument();
  });

  it('shows the missed schedule first and keeps an earlier script result in its history', async () => {
    getOverviewMock.mockResolvedValue(overview([
      automation({ id: 'audit', title: '整理资料', executorKind: 'script', triggerKind: 'schedule',
        latestRun: run('completed', todayAt(13) - 86400), lastMissedAt: todayAt(13),
        lastOccurrenceRunId: 'missed-slot', mostRecentMissAt: todayAt(13), nextRunAt: todayAt(13) + 86400 }),
    ]));
    render(<WorkspaceReminders workspaceId="personal" />);
    await openReminderRecords();
    const row = within(screen.getByRole('region', { name: '运行结果' })).getByRole('listitem');
    expect(within(row).getByText(/^已错过 · 原定 今天/)).toBeVisible();
    expect(within(row).getByText(/^上次执行 · 脚本已结束/)).toBeVisible();
    expect(screen.queryByText(/待核对 1/)).not.toBeInTheDocument();
    fireEvent.click(within(row).getByRole('button', { name: '查看 整理资料 的运行记录' }));
    expect(useNavigationStore.getState().automationTarget).toEqual({ automationId: 'audit', workspaceId: 'personal', showHistory: true, runId: 'missed-slot' });
  });

  it.each([
    ['completed', '队列已结束', '脚本已结束', '已完成'],
    ['cancelled', '已停止', '已停止', '已取消'],
  ])('真实 %s 结果保留自身日期，今日未启动不会变成今日成功，并可进入自动化页', async (status, maaLabel, scriptLabel, agentLabel) => {
    const yesterday = todayAt(18) - 86400;
    getOverviewMock.mockResolvedValue(overview([
      automation({ id: 'maa', title: 'MAA 日常队列', executorKind: 'maa', enabled: false, nextRunAt: null,
        latestRun: run(status, yesterday, `${maaLabel}；不代表游戏业务目标全部完成。`), lastSkippedAt: todayAt(14), lastRunAt: todayAt(14) }),
      automation({ id: 'script', title: '本地脚本', executorKind: 'script', enabled: false, nextRunAt: null,
        latestRun: { ...run(status, todayAt(14), '回执仅表示本次脚本结果，不代表外部应用的业务目标完成。'), exitCode: 0 } }),
      automation({ id: 'agent', title: '整理事项', executorKind: 'agent', enabled: false, nextRunAt: null,
        latestRun: run(status, todayAt(14), '具体结果见归属工作区对话。') }),
    ]));
    render(<WorkspaceReminders workspaceId="personal" />);
    await openReminderRecords();

    const results = await screen.findByRole('region', { name: '运行结果' });
    const maaRow = within(results).getByText('MAA 日常队列').closest('li')!;
    const resultDate = new Date(yesterday * 1000).toLocaleDateString([], { month: 'numeric', day: 'numeric' });
    expect(within(maaRow).getByText(new RegExp(`${maaLabel} ·`))).toHaveTextContent(resultDate);
    expect(within(maaRow).getByText(/另有一次未启动 · 今天/)).toBeVisible();
    if (status === 'completed') {
      expect(within(results).getByText(new RegExp(`${scriptLabel} ·`))).toBeVisible();
      expect(within(maaRow).getByText('请到 MAA 核对游戏结果。')).toBeVisible();
      expect(within(results).getByText('请核对实际结果。')).toBeVisible();
      expect(screen.getByText(/待核对 2 · 已完成 1/)).toBeVisible();
    } else {
      expect(within(maaRow).getByText('已发生的操作不会撤回。')).toBeVisible();
    }
    expect(within(results).queryByText(/退出码/)).not.toBeInTheDocument();
    expect(within(results).getByText(new RegExp(`${agentLabel} ·`))).toBeVisible();
    await userEvent.setup().click(screen.getByRole('button', { name: '查看自动化页' }));
    expect(useNavigationStore.getState().currentPage).toBe('tasks');
  });

  it('展示 MAA 已报告完成的任务，无需逐次核对已确认的回执', async () => {
    getOverviewMock.mockResolvedValue(overview([
      automation({ id: 'maa', title: 'MAA 日常队列', executorKind: 'maa', enabled: false, nextRunAt: null,
        latestRun: { ...run('completed', todayAt(14)),
          maaTasks: { items: [{ taskId: 1, chain: 'Infrast', status: 'completed' }], omitted: 0 } } }),
    ]));
    render(<WorkspaceReminders workspaceId="personal" />);
    await openReminderRecords();

    const results = await screen.findByRole('region', { name: '运行结果' });
    expect(within(results).getByText(/队列已结束 ·/)).toBeVisible();
    expect(within(results).getByText('基建换班（MAA 报告完成）')).toBeVisible();
    expect(within(results).queryByText('请到 MAA 核对游戏结果。')).not.toBeInTheDocument();
    expect(screen.queryByText(/待核对 1|已完成 1/)).not.toBeInTheDocument();
  });

  it('明确区分正在停止和已停止', async () => {
    const item = automation({ executorKind: 'script', enabled: false, nextRunAt: null,
      latestRun: { ...run('running', todayAt(14)), stopControl: 'requested' } });
    getOverviewMock.mockResolvedValueOnce(overview([item])).mockResolvedValueOnce(overview([
      { ...item, latestRun: run('cancelled', todayAt(14)) },
    ]));
    render(<WorkspaceReminders workspaceId="personal" />);
    await openReminderRecords();
    expect(await screen.findByText(/正在停止 ·/)).toBeVisible();
    expect(screen.queryByText(/已停止 ·/)).not.toBeInTheDocument();
    await act(async () => { fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT)); });
    expect(await screen.findByText(/已停止 ·/)).toBeVisible();
    expect(screen.queryByText(/正在停止 ·/)).not.toBeInTheDocument();
  });

  it('队列失败和脚本非零退出提示实际核对，单独跳过保留日期和记录入口', async () => {
    getOverviewMock.mockResolvedValue(overview([
      automation({ id: 'maa', title: '队列部分失败', executorKind: 'maa', enabled: false, nextRunAt: null,
        latestRun: { ...run('failed', todayAt(14), 'MAA 执行存在失败；部分操作可能已生效，请核对实际结果。'),
          maaTasks: { items: [{ taskId: 1, chain: 'Fight', status: 'failed' }], omitted: 0 } } }),
      automation({ id: 'script', title: '脚本失败', executorKind: 'script', enabled: false, nextRunAt: null,
        latestRun: { ...run('failed', todayAt(13), '本次执行失败；请核对实际结果，查询不会自动重试。'), exitCode: 2 } }),
      automation({ id: 'skipped', title: '本次未运行的队列', executorKind: 'maa', enabled: false, nextRunAt: null,
        lastSkippedAt: todayAt(12) }),
    ]));
    render(<WorkspaceReminders workspaceId="personal" />);
    await openReminderRecords();

    const results = await screen.findByRole('region', { name: '运行结果' });
    expect(within(results).getByText(/MAA 有任务失败 ·/)).toBeVisible();
    expect(within(results).getByText('请到 MAA 查看失败项。')).toBeVisible();
    expect(within(results).getByText(/执行失败 ·/)).toBeVisible();
    expect(within(results).getByText('请查看运行记录并核对实际结果。')).toBeVisible();
    expect(within(results).getByText(/未启动 · 今天/)).toBeVisible();
    expect(within(results).getByRole('button', { name: '查看 本次未运行的队列 的运行记录' })).toBeEnabled();
    expect(within(results).queryByText(/队列已结束/)).not.toBeInTheDocument();
    expect(within(results).queryByText(/重叠/)).not.toBeInTheDocument();
  });

  it('跨日待处理和开始记录优先且有界，刷新失败保留已知状态，恢复后移除陈旧提示', async () => {
    const yesterday = todayAt(14) - 86400;
    const resolved = automation({ id: 'resolved', title: '已有明确结果', executorKind: 'maa', enabled: false,
      nextRunAt: null, latestRun: run('completed') });
    getOverviewMock.mockResolvedValueOnce(overview([
      automation({ id: 'unknown', title: '结果未知的脚本', executorKind: 'script', enabled: false, nextRunAt: null,
        lastRunAt: yesterday, latestRun: run('attention_required', yesterday, '本次结果未知，不可自动重放；请先核对实际状态后明确处理。'), lastSkippedAt: todayAt(14) }),
      automation({ id: 'attention', title: '需要核对的 Agent', executorKind: 'agent', enabled: false, nextRunAt: null,
        latestRun: run('needs_attention', yesterday - 1) }),
      automation({ id: 'running', title: '已登记的 MAA', executorKind: 'maa', enabled: false, nextRunAt: null,
        latestRun: run('running', yesterday, '本次执行已登记，尚无结束结果；此回执不能证明进程仍然存活。') }),
      resolved,
      automation({ id: 'private', title: '另一空间的结果', workspaceId: 'project', enabled: false, nextRunAt: null,
        latestRun: run('attention_required') }),
    ], true)).mockRejectedValueOnce(new Error('ipc down')).mockResolvedValueOnce(overview([resolved]));
    render(<WorkspaceReminders workspaceId="personal" />);
    await openReminderRecords();

    const results = await screen.findByRole('region', { name: '运行结果' });
    expect(screen.getByText('待执行 0 · 今日已触发 0 · 需要处理 2 · 等待结果 1 · 待核对 1')).toBeVisible();
    expect(within(results).getAllByRole('listitem')).toHaveLength(3);
    expect(within(results).getByText(/结果未知 ·/)).toBeVisible();
    expect(within(results).getByText(/等待运行结果 ·/)).toBeVisible();
    expect(within(results).getByText('请确认脚本是否已结束。')).toBeVisible();
    expect(screen.queryByText('已有明确结果')).not.toBeInTheDocument();
    expect(screen.queryByText('另一空间的结果')).not.toBeInTheDocument();
    expect(screen.getByText(/当前仅显示部分事项/)).toBeVisible();
    await act(async () => { fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT)); });
    expect(await screen.findByRole('status')).toHaveTextContent('保留上次读取的结果');
    expect(screen.getByText('结果未知的脚本')).toBeVisible();
    expect(screen.getByText(/需要处理 2 · 等待结果 1 · 待核对 1 · 暂未更新/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '刷新事项' })); });
    await openReminderRecords();
    expect(screen.getByText('已有明确结果')).toBeVisible();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByText('结果未知的脚本')).not.toBeInTheDocument();
  });

  it.each([null, undefined, ''])('未确定空间%p时不请求也不显示提醒', (workspaceId) => {
    render(<WorkspaceReminders workspaceId={workspaceId} />);
    expect(getOverviewMock).not.toHaveBeenCalled();
    expect(screen.queryByText('事项回看')).not.toBeInTheDocument();
  });

  it('初次加载失败提供非阻断错误和刷新，刷新为空仍保留入口', async () => {
    getOverviewMock.mockRejectedValueOnce(new Error('ipc down'));
    render(<WorkspaceReminders workspaceId="personal" />);
    expect(await screen.findByRole('status')).toHaveTextContent('暂时无法读取事项，聊天仍可继续。');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    const refresh = screen.getByRole('button', { name: '刷新事项' });
    await userEvent.setup().click(refresh);
    expect(await screen.findByText('暂无近期安排')).toBeVisible();
    expect(refresh).toHaveFocus();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    const dialog = await openReminderRecords();
    expect(within(dialog).getByText('当前没有事项记录。')).toBeVisible();
  });

  it('现有调度扫描更新事件和重新聚焦会刷新，没有新增轮询', async () => {
    getOverviewMock.mockResolvedValueOnce(overview([automation()])).mockResolvedValueOnce(overview()).mockResolvedValueOnce(overview([automation({ title: '新提醒' })]));
    const intervalSpy = vi.spyOn(window, 'setInterval');
    await act(async () => { render(<WorkspaceReminders workspaceId="personal" />); });
    expect(screen.getByText('待执行 1 · 今日已触发 0')).toBeVisible();

    await act(async () => { fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT)); });
    expect(screen.getByText('暂无近期安排')).toBeVisible();
    await act(async () => { fireEvent.focus(window); });
    expect(screen.getByText('待执行 1 · 今日已触发 0')).toBeVisible();
    expect(getOverviewMock).toHaveBeenCalledTimes(3);
    expect(intervalSpy).not.toHaveBeenCalled();
    intervalSpy.mockRestore();
  });

  it('同一空间的聊天头部和工作台共享读取，最后一个视图关闭后才解绑', async () => {
    getOverviewMock.mockResolvedValueOnce(overview([automation()])).mockResolvedValueOnce(overview([
      automation({ title: '后续提醒' }),
    ]));
    const views = (showCompact: boolean) => <>
      {showCompact && <WorkspaceReminders key="header" workspaceId="personal" compact />}
      <WorkspaceReminders key="panel" workspaceId="personal" />
    </>;
    const { rerender, unmount } = render(views(true));
    await openReminderRecords();
    await screen.findByText('记得喝水');
    expect(getOverviewMock).toHaveBeenCalledOnce();
    rerender(views(false));
    await act(async () => { fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT)); });
    expect(screen.getByText('后续提醒')).toBeInTheDocument();
    expect(getOverviewMock).toHaveBeenCalledTimes(2);
    unmount();
    await act(async () => { fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT)); });
    expect(getOverviewMock).toHaveBeenCalledTimes(2);
  });

  it('切换空间立即隐藏旧数据，并忽略上一空间迟到的响应', async () => {
    const oldRequest = deferred<WorkspaceAutomationOverview>();
    getOverviewMock.mockReturnValueOnce(oldRequest.promise).mockResolvedValueOnce(overview([
      automation({ id: 'project', title: '项目提醒', workspaceId: 'project' }),
    ]));
    const { rerender } = render(<WorkspaceReminders workspaceId="personal" />);
    await waitFor(() => expect(getOverviewMock).toHaveBeenCalledWith('personal'));
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    fireEvent.focus(window);
    expect(getOverviewMock).toHaveBeenCalledTimes(1);
    rerender(<WorkspaceReminders workspaceId="project" />);
    await openReminderRecords();
    await screen.findByText('项目提醒');

    await act(async () => { oldRequest.resolve(overview([automation({ title: '个人旧提醒' })])); });
    expect(screen.getByText('项目提醒')).toBeInTheDocument();
    expect(screen.queryByText('个人旧提醒')).not.toBeInTheDocument();
    expect(getOverviewMock.mock.calls).toEqual([['personal'], ['project']]);
  });

  it('已显示个人提醒切换到未确定空间时立刻清空，不作全局查询', async () => {
    getOverviewMock.mockResolvedValue(overview([automation()]));
    const { rerender } = render(<WorkspaceReminders workspaceId="personal" />);
    await openReminderRecords();
    await screen.findByText('记得喝水');
    rerender(<WorkspaceReminders workspaceId={null} />);
    expect(screen.queryByRole('dialog', { name: '事项记录' })).not.toBeInTheDocument();
    expect(screen.queryByText('记得喝水')).not.toBeInTheDocument();
    expect(getOverviewMock).toHaveBeenCalledOnce();
  });

  it('同空间并发提示只追加一次刷新，首轮失败也不会丢掉刷新', async () => {
    const first = deferred<WorkspaceAutomationOverview>();
    const second = deferred<WorkspaceAutomationOverview>();
    getOverviewMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    render(<WorkspaceReminders workspaceId="personal" />);
    await waitFor(() => expect(getOverviewMock).toHaveBeenCalledOnce());
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    fireEvent.focus(window);
    expect(getOverviewMock).toHaveBeenCalledOnce();

    await act(async () => { first.reject(new Error('IPC failed')); });
    expect(getOverviewMock).toHaveBeenCalledTimes(2);
    await act(async () => { second.resolve(overview([automation({ title: '最新提醒' })])); });
    await openReminderRecords();
    expect(screen.getByText('最新提醒')).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('opens the exact result in the dashboard without changing the current workspace or invoking work', async () => {
    getOverviewMock.mockResolvedValue(overview([automation({ latestRun: run('completed', todayAt(14), '结果摘要') })]));
    render(<WorkspaceReminders workspaceId="personal" />);
    await openReminderRecords();
    const link = await screen.findByRole('button', { name: '查看 记得喝水 的运行记录' });
    fireEvent.click(link);
    expect(screen.queryByRole('dialog', { name: '事项记录' })).not.toBeInTheDocument();
    expect(useNavigationStore.getState().currentPage).toBe('tasks');
    expect(useNavigationStore.getState().automationTarget).toEqual({ automationId: 'reminder-1', workspaceId: 'personal', showHistory: true, runId: 'run-completed' });
    useNavigationStore.getState().setPage('chat');
    expect(useNavigationStore.getState().automationTarget).toBeNull();
  });

  it('卸载后移除事件监听且忽略尚未完成的请求', async () => {
    const request = deferred<WorkspaceAutomationOverview>();
    getOverviewMock.mockReturnValueOnce(request.promise);
    const { unmount } = render(<WorkspaceReminders workspaceId="personal" />);
    await waitFor(() => expect(getOverviewMock).toHaveBeenCalledOnce());
    unmount();
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    fireEvent.focus(window);
    await act(async () => { request.resolve(overview([automation()])); });
    expect(getOverviewMock).toHaveBeenCalledOnce();
    expect(screen.queryByText('事项回看')).not.toBeInTheDocument();
  });
});
