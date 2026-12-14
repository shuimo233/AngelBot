import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createAutomation, createMaaAutomation, deleteAutomation, getAutomationRun, getAutomationRunSummaries, getAutomationDashboard, restoreAutomationSchedule, runAutomationNow, setAutomationEnabled, setMaaAutoUpdate, stopAutomationRun, updateAutomationDailyTime, type Automation, type AutomationRun, type AutomationRunSummary, type ManualAutomationStart } from '$lib/commands/automation';
import { getDesktopTrustedApps } from '$lib/commands/desktop';
import { AUTOMATIONS_UPDATED_EVENT } from '$lib/automation-events';
import { getWorkspaces } from '$lib/commands/workspace';
import { useNavigationStore } from '$stores/navigation';
import { receiptNoticeKey, useReceiptNotices } from '$stores/automationReceiptNotices';
import { useMessagesStore } from '$stores/messages';
import { useWorkspacesStore } from '$stores/workspaces';
import { AutomationPage } from './AutomationPage';
import { formatScheduleTime } from './dailySchedule';
import { getAutostart, setAutostart } from '$lib/commands/settings';
import { open } from '@tauri-apps/plugin-dialog';

vi.mock('$lib/commands/settings', () => ({ getAutostart: vi.fn(), setAutostart: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
vi.mock('$lib/commands/desktop', () => ({ getDesktopTrustedApps: vi.fn() }));

vi.mock('$lib/commands/automation', () => ({
  createAutomation: vi.fn(),
  createMaaAutomation: vi.fn(),
  setMaaAutoUpdate: vi.fn(),
  deleteAutomation: vi.fn(),
  getAutomationRunSummaries: vi.fn(),
  getAutomationRun: vi.fn(),
  getAutomationDashboard: vi.fn(),
  restoreAutomationSchedule: vi.fn(),
  runAutomationNow: vi.fn(),
  setAutomationEnabled: vi.fn(),
  stopAutomationRun: vi.fn(),
  updateAutomationDailyTime: vi.fn(),
}));

vi.mock('$lib/commands/workspace', () => ({
  getWorkspaces: vi.fn(),
}));

// Scenario builders only: production receives a joined dashboard, never N histories.
// Priority itself is covered by the Rust read-projection tests.
const getAutomationsMock = vi.fn<() => Promise<Automation[]>>();
const getAutomationRunsMock = vi.fn<(id: string) => Promise<AutomationRun[]>>();
const getDashboardMock = vi.mocked(getAutomationDashboard);
const getHistoryMock = vi.mocked(getAutomationRunSummaries);
const getReceiptMock = vi.mocked(getAutomationRun);

function summaries(runs: AutomationRun[]): AutomationRunSummary[] {
  return runs.map(({ output: _output, ...summary }) => summary);
}

function setHistory(runs: AutomationRun[]) {
  getHistoryMock.mockResolvedValue(summaries(runs));
  getReceiptMock.mockImplementation(async (_workspaceId, _automationId, id) => runs.find(run => run.id === id) ?? null);
}
const getWorkspacesMock = vi.mocked(getWorkspaces);
const createAutomationMock = vi.mocked(createAutomation);
const runAutomationNowMock = vi.mocked(runAutomationNow);
const setAutomationEnabledMock = vi.mocked(setAutomationEnabled);
const stopAutomationRunMock = vi.mocked(stopAutomationRun);
const updateDailyTimeMock = vi.mocked(updateAutomationDailyTime);
const deleteAutomationMock = vi.mocked(deleteAutomation);

const agentAutomation = {
  id: 'agent-once',
  title: '整理待办',
  prompt: '整理待办',
  triggerKind: 'once',
  triggerValue: '2026-09-19T09:00:00+08:00',
  enabled: false,
  permissionSummary: '每次运行前询问',
  executorKind: 'agent',
  workspaceId: 'project-a',
  scriptArgs: [],
  timeoutSeconds: 300,
  lastRunAt: 1_789_779_600,
};

const scriptAutomation = {
  ...agentAutomation, id: 'daily-script', title: '现有脚本', executorKind: 'script',
  triggerKind: 'schedule', triggerValue: '每天 18:00', enabled: true, scriptPath: 'scripts/daily.ps1',
};
const maaAutomation = { ...scriptAutomation, id: 'daily-maa', title: 'MAA 日常队列', executorKind: 'maa', scriptPath: undefined, timeoutSeconds: 3600 };
// Creation is deliberately secondary to the task list. Exercise the visible
// disclosure before querying fields; do not force test-only component state.
function openCreation(executor: 'script' | 'agent' = 'script') {
  const create = screen.queryByRole('button', { name: '添加自动化' });
  if (create) fireEvent.click(create);
  fireEvent.click(screen.getByRole('radio', { name: executor === 'agent' ? '使用模型' : '不使用模型' }));
}

function taskNameInput() {
  openCreation();
  return screen.getByLabelText('任务名称');
}

function taskDetails() {
  return within(screen.getByRole('dialog', { name: / · 任务详情$/ }));
}

async function openDetails(title?: string) {
  const name = title ? `${title} · 任务详情` : / · 任务详情$/;
  const existing = screen.queryByRole('dialog', { name });
  if (existing) return existing;
  await userEvent.click(await screen.findByRole('button', { name: title ? `${title} 任务详情` : / 任务详情$/ }));
  return screen.findByRole('dialog', { name });
}

async function openHistoryFor(user: ReturnType<typeof userEvent.setup>, title?: string) {
  const dialog = within(await openDetails(title));
  await user.click(dialog.getByRole('tab', { name: '运行记录' }));
  return dialog.findByRole('region', { name: '运行记录' });
}

describe('AutomationPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getDesktopTrustedApps).mockResolvedValue([]);
    sessionStorage.clear();
    vi.mocked(getAutostart).mockResolvedValue(false);
    vi.mocked(setAutostart).mockResolvedValue(undefined);
    getAutomationsMock.mockResolvedValue([]);
    getAutomationRunsMock.mockResolvedValue([]);
    getHistoryMock.mockReset();
    getReceiptMock.mockReset();
    setHistory([]);
    getDashboardMock.mockImplementation(async (pendingRequests = []) => {
      const items = await Promise.all((await getAutomationsMock()).map(async item => {
      const runs = await getAutomationRunsMock(item.id);
      const matched = pendingRequests.find(request => request.automationId === item.id
        && runs.some(run => run.id === request.runId));
      return { item, runs, matched };
      }));
      return { items: items.map(({ item, runs }) => {
      const eligible = runs.filter(run => !['skipped', 'missed'].includes(run.status) || item.executorKind === 'notification');
      const latestRun = eligible.find(run => run.status === 'running')
        ?? eligible.find(run => ['queued', 'awaiting_confirmation'].includes(run.status)) ?? eligible[0] ?? null;
      return { ...item, latestRun, lastSkippedAt: runs[0]?.status === 'skipped' ? runs[0].startedAt : null, lastMissedAt: runs[0]?.status === 'missed' ? runs[0].scheduledAt : null };
      }), acceptedRequests: items.flatMap(({ matched }) => matched ? [matched] : []) };
    });
    vi.mocked(open).mockResolvedValue(null);
    runAutomationNowMock.mockResolvedValue({ status: 'accepted' });
    setAutomationEnabledMock.mockResolvedValue(undefined);
    stopAutomationRunMock.mockResolvedValue(undefined);
    updateDailyTimeMock.mockResolvedValue(undefined);
    deleteAutomationMock.mockResolvedValue(undefined);
    getWorkspacesMock.mockResolvedValue([
      { id: 'personal', name: 'AngelBot 日常', kind: 'personal', createdAt: 1, updatedAt: 1, activeSessionId: 'personal-main' },
      { id: 'project-a', name: '项目 A', kind: 'project', rootPath: 'C:/project-a', createdAt: 1, updatedAt: 1, activeSessionId: 'project-a-main' },
    ]);
    useNavigationStore.setState({ currentPage: 'tasks', automationTarget: null });
    useMessagesStore.setState({ input: '', inputSessionId: null, inputToken: {}, draftInputs: {} });
    useWorkspacesStore.setState({
      workspaces: [],
      activeWorkspaceId: 'personal',
      loading: false,
      lastError: null,
      loadWorkspaces: vi.fn().mockResolvedValue(undefined),
      openWorkspace: vi.fn().mockResolvedValue(true),
      createProject: vi.fn().mockResolvedValue(true),
    });
    createAutomationMock.mockReset().mockResolvedValue({
      id: 'automation-a', title: '整理笔记', prompt: '整理笔记', triggerKind: 'schedule', triggerValue: '每天 21:00', enabled: true,
      permissionSummary: '每次运行前询问', executorKind: 'agent', workspaceId: 'personal', scriptArgs: [], timeoutSeconds: 300,
    });
  });

  it('surfaces attention above upcoming work and opens the relevant receipt without running the task', async () => {
    const upcoming = { ...scriptAutomation, id: 'upcoming-script', title: '整理待归档文件', nextRunAt: 1_789_779_620 };
    const completed = { ...agentAutomation, id: 'complete-agent', title: '整理本周记录' };
    const issue = { ...scriptAutomation, id: 'failed-script', title: '同步研究笔记', enabled: false };
    const failed = { id: 'failed-receipt', status: 'failed', summary: '源目录暂不可用', output: '', startedAt: 1_789_779_600 };
    const done = { id: 'complete-receipt', status: 'completed', summary: '已整理', output: '', startedAt: 1_789_779_601 };
    getAutomationsMock.mockResolvedValue([upcoming, completed, issue]);
    getAutomationRunsMock.mockImplementation(async id => id === issue.id ? [failed] : id === completed.id ? [done] : []);
    setHistory([failed, done]);

    const user = userEvent.setup();
    render(<AutomationPage />);
    const problemCard = await screen.findByRole('article', { name: issue.title });
    expect(screen.getAllByRole('article').map(card => card.getAttribute('aria-label'))).toEqual([issue.title, completed.title, upcoming.title]);
    expect(screen.getByRole('heading', { name: '待处理' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '其他任务' })).toBeVisible();
    expect(within(problemCard).getByLabelText('最近结果')).toHaveTextContent('执行失败');
    expect(within(problemCard).getByLabelText('执行计划')).toHaveTextContent('已暂停');
    expect(within(problemCard).getByText(failed.summary)).toBeVisible();
    expect(within(screen.getByRole('article', { name: completed.title })).getByLabelText('最近结果')).toHaveTextContent('已完成');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(getHistoryMock).not.toHaveBeenCalled();

    const reasonLine = within(problemCard).getByText(failed.summary).parentElement!;
    const historyButton = within(reasonLine).getByRole('button', { name: `${issue.title} · 查看记录` });
    expect(within(problemCard).getAllByRole('button', { name: /查看记录/ })).toEqual([historyButton]);
    const plan = within(problemCard).getByRole('group', { name: `${issue.title} 计划管理` });
    expect(within(plan).getByRole('switch')).not.toBeChecked();
    expect(within(plan).getByRole('button', { name: `删除 ${issue.title}` })).toBeEnabled();
    expect(plan).not.toContainElement(historyButton);
    historyButton.focus();
    await user.keyboard('{Enter}');
    const dialog = await screen.findByRole('dialog', { name: `${issue.title} · 任务详情` });
    expect(within(dialog).getByRole('tab', { name: '运行记录', selected: true })).toBeVisible();
    await waitFor(() => expect(getReceiptMock).toHaveBeenCalledWith(issue.workspaceId, issue.id, failed.id));
    expect(await within(dialog).findByText(failed.summary)).toBeVisible();
    expect(useReceiptNotices.getState().seen[receiptNoticeKey(issue.workspaceId, issue.id)]).toBe(failed.id);
    await user.keyboard('{Escape}');
    expect(historyButton).toHaveFocus();
    expect(runAutomationNowMock).not.toHaveBeenCalled();
  });

  it('keeps an Agent failure receipt next to the reason and its workspace action outside schedule management', async () => {
    const issue = { ...agentAutomation, title: '整理访谈摘录' };
    const failed = { id: 'interview-failure', status: 'failed', summary: '会议记录缺少日期', output: '', startedAt: 10 };
    getAutomationsMock.mockResolvedValue([issue]);
    getAutomationRunsMock.mockResolvedValue([failed]);
    setHistory([failed]);
    render(<AutomationPage />);
    const row = within(await screen.findByRole('article', { name: issue.title }));
    const record = within(row.getByText(failed.summary).parentElement!).getByRole('button', { name: /查看记录/ });
    const next = row.getByRole('button', { name: `${issue.title} · 继续处理` });
    expect(row.getByRole('group', { name: `${issue.title} 计划管理` })).not.toContainElement(next);
    await userEvent.click(record);
    const dialog = await screen.findByRole('dialog', { name: `${issue.title} · 任务详情` });
    expect(await within(dialog).findByText(failed.summary)).toBeVisible();
    expect(getReceiptMock).toHaveBeenCalledWith(issue.workspaceId, issue.id, failed.id);
    await userEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    expect(record).toHaveFocus();
    expect(useWorkspacesStore.getState().openWorkspace).not.toHaveBeenCalled();
    expect(runAutomationNowMock).not.toHaveBeenCalled();
  });

  it('leads with ongoing work, then the newest receipt when nothing needs a decision', async () => {
    const running = { ...agentAutomation, id: 'running', title: '整理笔记' };
    const recent = { ...agentAutomation, id: 'recent', title: '本周摘录' };
    const earlier = { ...agentAutomation, id: 'earlier', title: '上次摘录' };
    const scheduled = { ...scriptAutomation, nextRunAt: 5 };
    getAutomationsMock.mockResolvedValue([scheduled, earlier, recent, running]);
    getAutomationRunsMock.mockImplementation(async id => id === scheduled.id ? [] : [{
      id: id + '-run', status: id === running.id ? 'running' : 'completed', summary: '已登记', output: '',
      startedAt: id === recent.id ? 40 : 20,
    }]);
    render(<AutomationPage />);
    await screen.findByRole('heading', { name: '进行中' });
    expect(screen.getAllByRole('article').map(card => card.getAttribute('aria-label')))
      .toEqual([running.title, recent.title, earlier.title, scheduled.title]);
    getAutomationsMock.mockResolvedValue([scheduled, earlier, recent]);
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    await screen.findByRole('heading', { name: '最近结果' });
    expect(screen.getAllByRole('article')[0]).toHaveAccessibleName(recent.title);
    expect(getHistoryMock).not.toHaveBeenCalled();
    expect(runAutomationNowMock).not.toHaveBeenCalled();
  });

  it('dispatches a visible run shortcut through the same task-specific request', async () => {
    const second = { ...scriptAutomation, id: 'second-script', title: '检查备份' };
    getAutomationsMock.mockResolvedValue([scriptAutomation, second]);
    runAutomationNowMock.mockResolvedValueOnce({ status: 'rejected', error: '当前脚本不可用' });
    render(<AutomationPage />);

    const user = userEvent.setup();
    const shortcut = await screen.findByRole('button', { name: '检查备份 · 立即执行' });
    await user.click(shortcut);
    expect(runAutomationNowMock.mock.calls).toEqual([[second.id, expect.any(String)]]);
    const row = within(screen.getByRole('article', { name: second.title }));
    expect(await row.findByRole('alert')).toHaveTextContent('当前脚本不可用');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('links to the conversation and preserves the manual draft', async () => {
    const user = userEvent.setup();
    render(<AutomationPage />);
    expect(screen.getByRole('button', { name: '在对话里交代' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '解析' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '一句话创建' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('任务名称')).not.toBeInTheDocument();
    await user.type(taskNameInput(), '整理日常文件');
    expect(screen.getByRole('heading', { name: '任务' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '脚本' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '运行选项' })).toHaveAttribute('aria-haspopup', 'dialog');
    expect(screen.queryByRole('button', { name: '选择目录' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('参数（每行一个）')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: '任务类型' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '返回任务' }));
    await user.click(screen.getByRole('button', { name: '添加自动化' }));
    expect(screen.getByLabelText('任务名称')).toHaveValue('整理日常文件');
    expect(screen.getByRole('heading', { name: '添加自动化' })).toHaveFocus();
    await user.type(screen.getByLabelText('脚本路径'), 'C:/Tools/daily.ps1');
    const form = within(screen.getByRole('group', { name: '自动化配置' }));
    expect(form.getByRole('region', { name: '运行与授权' })).toBeVisible();
    expect(form.getByRole('button', { name: '授权并创建' })).toBeEnabled();
    expect(screen.getByLabelText('任务名称')).toHaveValue('整理日常文件');
    expect(screen.getByLabelText('脚本路径')).toHaveValue('C:/Tools/daily.ps1');
    const titleInput = screen.getByLabelText('任务名称');
    await user.type(titleInput, '（修订）');
    expect(titleInput).toHaveFocus();
    const readCount = getDashboardMock.mock.calls.length;
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    await waitFor(() => expect(getDashboardMock).toHaveBeenCalledTimes(readCount + 1));
    expect(titleInput).toHaveFocus();
    await user.click(screen.getByRole('button', { name: '返回任务' }));
    await user.click(screen.getByRole('button', { name: '在对话里交代' }));
    expect(useNavigationStore.getState().currentPage).toBe('chat');
    expect(useWorkspacesStore.getState().openWorkspace).not.toHaveBeenCalled();
    expect(createAutomationMock).not.toHaveBeenCalled();
  });

  it('keeps schedule controls and a shortcut on the row while deferring the full history', async () => {
    const user = userEvent.setup();
    getAutomationsMock.mockResolvedValue([scriptAutomation]);
    render(<AutomationPage />);
    const card = await screen.findByRole('article', { name: '现有脚本' });
    const task = within(card);
    const details = task.getByRole('button', { name: '现有脚本 任务详情' });
    expect(task.getAllByRole('button')).toEqual([
      details, task.getByRole('button', { name: '现有脚本 · 立即执行' }), task.getByRole('button', { name: '删除 现有脚本' }),
    ]);
    expect(task.getByRole('switch')).toBeChecked();
    expect(task.queryByText('最近结果')).not.toBeInTheDocument();
    expect(getHistoryMock).not.toHaveBeenCalled();
    const dialog = await openDetails('现有脚本');
    expect(dialog).toHaveTextContent(scriptAutomation.scriptPath);
    expect(within(dialog).getByRole('button', { name: '立即执行' })).toBeEnabled();
    expect(within(dialog).getByRole('button', { name: '删除 现有脚本' })).toBeEnabled();
    const planTab = within(dialog).getByRole('tab', { name: '计划', selected: true });
    await waitFor(() => expect(planTab).toHaveFocus());
    await user.keyboard('{ArrowRight}');
    expect(within(dialog).getByRole('tab', { name: '运行记录', selected: true })).toHaveFocus();
    expect(within(dialog).getByRole('region', { name: '运行记录' })).toBeVisible();
    await user.keyboard('{Escape}');
    expect(details).toHaveFocus();
    getAutomationsMock.mockResolvedValue([{ ...scriptAutomation, enabled: false }]);
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    await waitFor(() => expect(task.getByRole('switch')).not.toBeChecked());
    const plan = task.getByLabelText('执行计划');
    expect(plan).toHaveTextContent('每天 18:00');
    expect(plan).toHaveTextContent('已暂停');
    expect(runAutomationNowMock).not.toHaveBeenCalled();
    expect(deleteAutomationMock).not.toHaveBeenCalled();
  });

  it.each(['agent', 'notification'])('shows a short preview and opens the original %s text separately', async executorKind => {
    const user = userEvent.setup();
    const firstLine = executorKind === 'notification' ? '逐项核对会议材料。'.repeat(9) : '逐项核对会议材料。';
    const prompt = `${firstLine}\n  ${'保留每项结论和来源。'.repeat(16)}\n最后一行原文`;
    const item = { ...agentAutomation, title: '核对材料', prompt, executorKind };
    getAutomationsMock.mockResolvedValue([item]);
    render(<AutomationPage />);
    const task = within(await screen.findByRole('article', { name: item.title }));
    expect(task.getByText(/^逐项核对会议材料/)).toHaveTextContent(`${firstLine.slice(0, 60)}…`);
    expect(task.queryByText(/保留每项结论和来源/)).not.toBeInTheDocument();
    expect(task.queryByText(/最后一行原文/)).not.toBeInTheDocument();
    expect(task.queryByText('最近结果')).not.toBeInTheDocument();
    const descriptionButton = task.getByRole('button', { name: `${item.title} 任务详情` });
    await user.click(descriptionButton);
    const dialog = await screen.findByRole('dialog', { name: `${item.title} · 任务详情` });
    const fullDescription = within(dialog).getByText((_text, element) => element?.textContent === prompt && element.childElementCount === 0);
    expect(fullDescription).toBeVisible();
    const actions = within(dialog).getByRole('group', { name: '任务操作' });
    expect(actions.compareDocumentPosition(fullDescription) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const history = await openHistoryFor(user, item.title);
    expect(history).not.toHaveTextContent('最后一行原文');
    expect(getHistoryMock).toHaveBeenCalledWith(item.id);
    await user.click(within(dialog).getByRole('button', { name: '关闭' }));
    expect(descriptionButton).toHaveFocus();
    expect(runAutomationNowMock).not.toHaveBeenCalled();
  });

  it('retains an older trigger and an unrecognized run without inventing a result', async () => {
    const item = { ...agentAutomation, title: '旧定时', prompt: '', triggerKind: 'schedule', triggerValue: '每月 1 日 09:00', enabled: true };
    getDashboardMock.mockResolvedValue({ items: [{
      ...item, latestRun: { id: 'legacy-run', status: 'legacy_status', summary: '状态待核对', startedAt: 1 }, lastSkippedAt: null,
    }], acceptedRequests: [] });
    render(<AutomationPage />);
    const task = within(await screen.findByRole('article', { name: item.title }));
    expect(task.getByText(item.triggerValue)).toBeVisible();
    expect(task.getByLabelText('最近结果')).toHaveTextContent('状态待核对');
    const detail = within(await openDetails(item.title));
    expect(detail.getByText('状态待核对')).toBeVisible();
    expect(task.queryByText('已完成')).not.toBeInTheDocument();
    expect(detail.getByRole('button', { name: /更改.*执行时间/ })).toBeDisabled();
  });

  it('gives all four task types the same list controls and exposes their execution details', async () => {
    const user = userEvent.setup();
    const agent = { ...agentAutomation, title: '简短交代', prompt: '整理今日白板。', triggerKind: 'schedule', triggerValue: '每天 18:00', enabled: true };
    const reminder = { ...agentAutomation, id: 'empty-reminder', title: '一次提醒', prompt: '', executorKind: 'notification' };
    const script = { ...scriptAutomation, scriptArgs: ['--mode', '月末 清单'], workingDir: 'D:/fixture/work' };
    const maa = { ...maaAutomation, triggerKind: 'startup', triggerValue: '登录 Windows 时' };
    getDashboardMock.mockResolvedValue({ acceptedRequests: [], items: [agent, reminder, script, maa].map(item => ({
      ...item, lastSkippedAt: null, latestRun: item === reminder ? {
        id: 'reminder-result', status: 'completed', summary: '本地提醒已触发', startedAt: 1,
      } : null,
    })) });
    render(<AutomationPage />);

    for (const [item, kindLabel] of [
      [agent, '助手任务'], [reminder, '本地通知'], [script, '本地脚本'], [maa, 'MAA 当前任务队列'],
    ] as const) {
      const card = await screen.findByRole('article', { name: item.title });
      const task = within(card);
      const details = task.getByRole('button', { name: `${item.title} 任务详情` });
      expect(details).toBeVisible();
      expect(task.getByRole('button', { name: `删除 ${item.title}` })).toBeVisible();
      const shortcutLabel = item === reminder ? '查看记录' : item === maa ? undefined : '立即执行';
      if (shortcutLabel) expect(task.getByRole('button', { name: `${item.title} · ${shortcutLabel}` })).toBeVisible();
      expect(task.getAllByRole('button')).toHaveLength(shortcutLabel ? 3 : 2);
      expect(task.getByText(kindLabel, { exact: true })).toBeVisible();
      expect(card.querySelector('[data-executor]')).toHaveAttribute('data-executor', item.executorKind);
      expect(card.querySelector('[data-executor]')).toHaveAttribute('aria-hidden', 'true');
      if (item === reminder) {
        expect(task.queryByRole('switch')).not.toBeInTheDocument();
        expect(task.getByLabelText('执行计划')).toHaveTextContent('已触发');
        expect(task.getByLabelText('执行计划')).toHaveTextContent(formatScheduleTime(1));
      } else {
        expect(task.getByRole('switch')).toBeEnabled();
      }
      const dialog = await openDetails(item.title);
      expect(within(dialog).getByRole('button', { name: `删除 ${item.title}` })).toBeVisible();
      expect(within(dialog).getByRole('button', { name: '立即执行' })).toBeEnabled();
      if (item.triggerKind === 'once' || item.triggerKind === 'startup') {
        expect(within(dialog).getByRole('button', { name: /更改.*执行时间/ })).toBeDisabled();
      }
      if (item === agent) expect(within(dialog).getByText(agent.prompt, { exact: true })).toBeVisible();
      if (item === reminder) {
        expect(within(dialog).getByText('未填写任务说明。')).toBeVisible();
      }
      if (item === script) {
        for (const value of [script.scriptPath, ...script.scriptArgs, script.workingDir]) {
          expect(dialog).toHaveTextContent(value);
        }
      }
      if (item === maa) expect(within(dialog).getByText('MAA 当前勾选的任务队列')).toBeVisible();
      await user.keyboard('{Escape}');
      expect(details).toHaveFocus();
    }
    expect(getHistoryMock).not.toHaveBeenCalled();
    expect(updateDailyTimeMock).not.toHaveBeenCalled();
    expect(setAutomationEnabledMock).not.toHaveBeenCalled();
    expect(runAutomationNowMock).not.toHaveBeenCalled();
  });

  it('keeps same-named tasks separate and leaves an unknown executor unmarked', async () => {
    const title = 'MAA 日常';
    const script = { ...scriptAutomation, title };
    const legacy = { ...script, id: 'legacy', executorKind: 'legacy-v1' };
    getAutomationsMock.mockResolvedValue([script, legacy]);
    render(<AutomationPage />);

    const cards = await screen.findAllByRole('article', { name: title });
    expect(cards).toHaveLength(2);
    const marked = cards.find(card => card.querySelector('[data-executor]'));
    const unmarked = cards.find(card => !card.querySelector('[data-executor]'));
    expect(marked?.querySelector('[data-executor]')).toHaveAttribute('data-executor', 'script');
    expect(unmarked).toBeDefined();
    expect(within(unmarked!).queryByText('本地脚本')).not.toBeInTheDocument();
    await userEvent.click(within(unmarked!).getByRole('button', { name: `${title} 任务详情` }));
    const dialog = screen.getByRole('dialog', { name: `${title} · 任务详情` });
    expect(dialog).not.toHaveTextContent('未配置脚本');
    expect(dialog).not.toHaveTextContent('daily.ps1');
    await userEvent.click(within(dialog).getByRole('tab', { name: '运行记录' }));
    await waitFor(() => expect(getHistoryMock).toHaveBeenCalledWith(legacy.id));
    expect(getHistoryMock).not.toHaveBeenCalledWith(script.id);
  });

  it('confirms deletion from the task card and displays native rejection before retry', async () => {
    const user = userEvent.setup();
    getAutomationsMock.mockResolvedValue([scriptAutomation]);
    deleteAutomationMock.mockRejectedValueOnce('任务仍在执行').mockImplementationOnce(async () => {
      getAutomationsMock.mockResolvedValue([]);
    });
    render(<AutomationPage />);
    const remove = await screen.findByRole('button', { name: '删除 现有脚本' });
    await user.click(remove);
    const confirmation = within(screen.getByRole('alertdialog', { name: '删除 现有脚本？' }));
    await waitFor(() => expect(confirmation.getByRole('button', { name: '取消' })).toHaveFocus());
    await user.keyboard('{Escape}');
    expect(remove).toHaveFocus();
    expect(deleteAutomationMock).not.toHaveBeenCalled();
    await user.click(remove);
    const reopened = within(screen.getByRole('alertdialog', { name: '删除 现有脚本？' }));
    await user.click(reopened.getByRole('button', { name: '删除任务' }));
    expect(await reopened.findByRole('alert')).toHaveTextContent('任务仍在执行');
    await user.click(reopened.getByRole('button', { name: '删除任务' }));
    expect(await screen.findByText('暂无自动化任务')).toBeVisible();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(deleteAutomationMock.mock.calls).toEqual([[scriptAutomation.id], [scriptAutomation.id]]);
    await waitFor(() => expect(screen.getByRole('button', { name: '刷新' })).toHaveFocus());
  });

  it('returns keyboard focus to a neighboring task when a row is deleted', async () => {
    const user = userEvent.setup();
    const first = scriptAutomation;
    const middle = { ...first, id: 'middle', title: '备份文档' };
    const last = { ...first, id: 'last', title: '整理收件箱' };
    getAutomationsMock.mockResolvedValue([first, middle, last]);
    deleteAutomationMock.mockImplementationOnce(async () => { getAutomationsMock.mockResolvedValue([first, last]); });
    render(<AutomationPage />);

    await user.click(await screen.findByRole('button', { name: `删除 ${middle.title}` }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '删除任务' }));
    await waitFor(() => expect(screen.getByRole('button', { name: `${last.title} 任务详情` })).toHaveFocus());
    deleteAutomationMock.mockImplementationOnce(async () => { getAutomationsMock.mockResolvedValue([first]); });
    await user.click(screen.getByRole('button', { name: `删除 ${last.title}` }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '删除任务' }));
    await waitFor(() => expect(screen.getByRole('button', { name: `${first.title} 任务详情` })).toHaveFocus());
  });

  it('selects generic scripts and working directories while preserving a cancelled selection and surfacing picker failures', async () => {
    const user = userEvent.setup();
    render(<AutomationPage />);
    await user.type(taskNameInput(), '整理文件');
    const instructions = screen.getByRole('button', { name: '脚本说明' });
    expect(screen.queryByText(/更新脚本后请重新添加/)).not.toBeInTheDocument();
    await user.click(instructions);
    const guide = screen.getByRole('dialog', { name: '脚本说明' });
    expect(guide).toHaveTextContent('仅复制脚本，保留原文件');
    expect(guide).toHaveTextContent('配置和模块需自备，更新脚本后请重新添加');
    await user.keyboard('{Escape}');
    expect(instructions).toHaveFocus();
    vi.mocked(open).mockResolvedValueOnce('C:/approved/report.ps1');
    await user.click(screen.getByRole('button', { name: '选择脚本' }));
    expect(screen.getByLabelText('脚本路径')).toHaveValue('C:/approved/report.ps1');
    expect(open).toHaveBeenLastCalledWith(expect.objectContaining({ directory: false, multiple: false, defaultPath: undefined, filters: [{ name: '本地脚本', extensions: ['py', 'js', 'mjs', 'cjs', 'ps1', 'bat', 'cmd'] }] }));
    const options = screen.getByRole('button', { name: '运行选项' });
    expect(screen.getByText('超时 300 秒')).toBeVisible();
    await user.click(options);
    expect(screen.getByLabelText('工作目录（选填）')).toHaveAttribute('placeholder', '默认使用副本目录');
    vi.mocked(open).mockResolvedValueOnce('C:/approved/reports');
    await user.click(screen.getByRole('button', { name: '选择目录' }));
    expect(screen.getByLabelText('工作目录（选填）')).toHaveValue('C:/approved/reports');
    await user.click(screen.getByRole('button', { name: '返回配置' }));
    expect(options).toHaveFocus();
    expect(screen.queryByRole('button', { name: '选择目录' })).not.toBeInTheDocument();
    expect(screen.getByText(/自定义目录 · 超时 300 秒/)).toBeVisible();
    await user.click(options);
    expect(screen.getByLabelText('工作目录（选填）')).toHaveValue('C:/approved/reports');
    await user.click(screen.getByRole('button', { name: '返回配置' }));
    await user.click(screen.getByRole('button', { name: '选择脚本' }));
    expect(screen.getByLabelText('脚本路径')).toHaveValue('C:/approved/report.ps1');
    vi.mocked(open).mockRejectedValueOnce(new Error('选择器暂不可用'));
    await user.click(screen.getByRole('button', { name: '选择脚本' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('选择器暂不可用');
    expect(createAutomationMock).not.toHaveBeenCalled();
  });

  it('shows script authority inline and submits the latest draft only once per deliberate attempt', async () => {
    const user = userEvent.setup();
    let rejectSave!: (cause: Error) => void;
    createAutomationMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSave = reject; }));
    render(<AutomationPage />);
    await user.type(taskNameInput(), '日报');
    await user.type(screen.getByLabelText('脚本路径'), 'D:/external/report.py');
    const scope = screen.getByRole('region', { name: '运行与授权' });
    expect(scope).toHaveTextContent('脚本副本以当前 Windows 用户权限运行，无需逐次确认');
    expect(scope).toHaveTextContent('输出见运行记录');
    expect(screen.getByLabelText('脚本路径')).toHaveValue('D:/external/report.py');
    await user.type(screen.getByLabelText('任务名称'), '（修改）');
    expect(createAutomationMock).not.toHaveBeenCalled();
    const create = screen.getByRole('button', { name: '授权并创建' });
    act(() => { fireEvent.click(create); fireEvent.click(create); });
    expect(create).toBeDisabled();
    expect(createAutomationMock).toHaveBeenCalledTimes(1);
    expect(createAutomationMock).toHaveBeenCalledWith(expect.objectContaining({
      title: '日报（修改）', scriptPath: 'D:/external/report.py', timeoutSeconds: 300,
    }));
    await act(async () => rejectSave(new Error('脚本暂不可读取')));
    expect(await screen.findByRole('alert')).toHaveTextContent('脚本暂不可读取');
    expect(screen.getByLabelText('脚本路径')).toHaveValue('D:/external/report.py');
    expect(createAutomationMock).toHaveBeenCalledTimes(1);
    await user.click(create);
    expect(createAutomationMock).toHaveBeenCalledTimes(2);
    await screen.findByRole('heading', { name: '自动化' });
    expect(runAutomationNowMock).not.toHaveBeenCalled();
  });

  it('shows a single retry hint on initial read failure, then shows the refreshed task', async () => {
    getDashboardMock.mockRejectedValueOnce(new Error('offline'));
    getAutomationsMock.mockResolvedValue([scriptAutomation]);
    render(<AutomationPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('无法加载自动化任务，请刷新重试');
    expect(screen.getAllByText(/刷新重试/)).toHaveLength(1);
    expect(screen.queryByText('暂无自动化任务')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByRole('article', { name: scriptAutomation.title })).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('uses one dashboard read and lazily loads history with explicit failure retry', async () => {
    getDashboardMock.mockResolvedValue({ acceptedRequests: [], items: [{ ...scriptAutomation, latestRun: {
      id: 'head', status: 'completed', summary: '权威回执', startedAt: 1, exitCode: 0,
    }, lastSkippedAt: 2 }] });
    setHistory([{
      id: 'old', status: 'failed', summary: '历史失败', startedAt: 1, output: '历史输出', exitCode: 1,
    }]);
    getHistoryMock.mockRejectedValueOnce(new Error('history unavailable'));
    render(<AutomationPage />);
    await screen.findByRole('article');
    expect(getDashboardMock).toHaveBeenCalledTimes(1);
    expect(getHistoryMock).not.toHaveBeenCalled();
    await openDetails();
    expect(getReceiptMock).not.toHaveBeenCalled();
    expect(await screen.findByText(/退出码 0/)).toBeVisible();
    await openHistoryFor(userEvent.setup());
    await screen.findByText('无法读取运行列表。');
    fireEvent.click(screen.getByRole('button', { name: '重试列表' }));
    await screen.findByText('历史失败');
    expect(screen.getByRole('heading', { name: '执行失败' })).toBeVisible();
    fireEvent.click(screen.getByRole('tab', { name: '计划' }));
    expect(taskDetails().getByText('脚本已结束')).toBeInTheDocument();
    expect(getHistoryMock).toHaveBeenCalledTimes(2);
    expect(runAutomationNowMock).not.toHaveBeenCalled();
  });

  it('focuses an exact owner-bound target once and never runs it through navigation', async () => {
    const payload = { acceptedRequests: [], items: [{ ...scriptAutomation, latestRun: null, lastSkippedAt: null }] };
    getDashboardMock.mockResolvedValue(payload);
    useNavigationStore.getState().openAutomation({ automationId: scriptAutomation.id, workspaceId: 'project-a' });
    render(<AutomationPage />);
    const card = await screen.findByRole('article', { name: '现有脚本' });
    await waitFor(() => expect(card).toHaveFocus());
    expect(within(card).getByRole('button', { name: '现有脚本 任务详情' })).toBeVisible();
    const refresh = screen.getByRole('button', { name: '刷新' });
    refresh.focus();
    fireEvent.click(refresh);
    await waitFor(() => expect(getDashboardMock).toHaveBeenCalledTimes(2));
    expect(refresh).toHaveFocus();
    expect(getHistoryMock).not.toHaveBeenCalled();
    act(() => useNavigationStore.getState().openAutomation({ automationId: scriptAutomation.id, workspaceId: 'personal' }));
    expect(await screen.findByText(/找不到这项任务/)).toBeInTheDocument();
    expect(card).not.toHaveClass('automation-card-target');
    openCreation('agent');
    fireEvent.change(screen.getByLabelText('任务名称'), { target: { value: '保留中的草稿' } });
    act(() => useNavigationStore.getState().openAutomation({ automationId: scriptAutomation.id, workspaceId: 'project-a' }));
    await waitFor(() => expect(screen.getByRole('article', { name: '现有脚本' })).toHaveFocus());
    fireEvent.click(screen.getByRole('button', { name: '添加自动化' }));
    expect(screen.getByLabelText('任务名称')).toHaveValue('保留中的草稿');
    expect(runAutomationNowMock).not.toHaveBeenCalled();
    expect(stopAutomationRunMock).not.toHaveBeenCalled();
  });

  it('opens history from a scoped result link and discards details from older receipt revisions', async () => {
    const previous = { id: 'previous', status: 'completed', startedAt: 1, exitCode: 0, summary: '旧版本记录', output: '旧版本输出' };
    const current = { ...previous, id: 'current', status: 'timed_out', startedAt: 2, exitCode: null, summary: '新版记录', output: '新版输出' };
    getDashboardMock.mockResolvedValue({ acceptedRequests: [], items: [{ ...scriptAutomation, latestRun: previous, lastSkippedAt: null }] });
    let finishHistory!: (runs: AutomationRunSummary[]) => void;
    setHistory([previous, current]);
    getHistoryMock.mockResolvedValueOnce(summaries([previous])).mockReturnValueOnce(new Promise(resolve => { finishHistory = resolve; }));
    useNavigationStore.getState().openAutomation({ automationId: scriptAutomation.id, workspaceId: 'project-a', showHistory: true });
    render(<AutomationPage />);

    expect(await screen.findByText('旧版本记录')).toBeVisible();
    await waitFor(() => expect(screen.getByRole('tab', { name: '运行记录' })).toHaveFocus());
    getDashboardMock.mockResolvedValue({ acceptedRequests: [], items: [{ ...scriptAutomation, latestRun: current, lastSkippedAt: null }] });
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    await screen.findByText('正在读取运行记录…');
    expect(screen.queryByRole('heading', { name: '脚本已结束' })).not.toBeInTheDocument();
    expect(screen.queryByText('旧版本记录')).not.toBeInTheDocument();
    await act(async () => { finishHistory(summaries([current])); });
    expect(await within(screen.getByRole('region', { name: '运行记录' })).findByText('新版记录')).toBeVisible();
    expect(screen.getByRole('heading', { name: '已超时' })).toBeVisible();
    expect(getHistoryMock.mock.calls).toEqual([[scriptAutomation.id], [scriptAutomation.id]]);
  });

  it('opens the selected older failure even after a newer success and never substitutes the history head', async () => {
    const oldRun = { id: 'old-failure', status: 'failed', startedAt: 1, summary: '无法读取脚本输入', output: '旧回执' };
    const latest = { ...oldRun, id: 'new-success', status: 'completed', startedAt: 500, summary: '已成功', output: '最新成功回执' };
    getDashboardMock.mockResolvedValue({ acceptedRequests: [], items: [{ ...scriptAutomation, latestRun: latest, lastSkippedAt: null }] });
    setHistory([oldRun, latest]);
    getHistoryMock.mockRejectedValueOnce(new Error('list unavailable')).mockResolvedValue(summaries([latest]));
    const target = { automationId: scriptAutomation.id, workspaceId: 'project-a', showHistory: true };
    useNavigationStore.getState().openAutomation({ ...target, runId: oldRun.id });
    render(<AutomationPage />);
    const receipt = await screen.findByRole('region', { name: '本次运行' });
    expect(await within(receipt).findByText(oldRun.summary)).toBeVisible();
    expect(within(receipt).getByRole('heading', { name: '执行失败' })).toBeVisible();
    await waitFor(() => expect(screen.getByRole('tab', { name: '运行记录' })).toHaveFocus());
    expect(within(receipt).getByRole('region', { name: '运行输出' })).toHaveTextContent(oldRun.output);
    expect(within(receipt).getByText('无法读取运行列表。')).toBeVisible();
    expect(getReceiptMock.mock.calls).toEqual([['project-a', scriptAutomation.id, oldRun.id]]);
    await userEvent.click(within(receipt).getByRole('button', { name: '重试列表' }));
    await within(receipt).findByRole('button', { name: /脚本已结束/ });
    expect(getReceiptMock).toHaveBeenCalledTimes(1);
    getDashboardMock.mockResolvedValue({ acceptedRequests: [], items: [{ ...scriptAutomation, latestRun: { ...latest, id: 'even-newer' }, lastSkippedAt: null }] });
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    await waitFor(() => expect(getDashboardMock).toHaveBeenCalledTimes(2));
    expect(within(receipt).getByRole('region', { name: '运行输出' })).toHaveTextContent(oldRun.output);
    await userEvent.click(within(receipt).getByRole('button', { name: /脚本已结束/ }));
    expect(within(receipt).getByRole('region', { name: '运行输出' })).toHaveTextContent(latest.output);
    expect(getAutomationRun).toHaveBeenCalledWith('project-a', scriptAutomation.id, oldRun.id);
    act(() => useNavigationStore.getState().openAutomation({ ...target, runId: 'gone' }));
    const missing = within(await screen.findByRole('region', { name: '本次运行' }));
    expect(await missing.findByText('找不到这次运行记录。')).toBeVisible();
    expect(missing.queryByText(oldRun.summary)).toBeNull();
    expect(missing.queryByText(latest.output)).toBeNull();
    expect(getHistoryMock).toHaveBeenCalledWith(scriptAutomation.id);
    expect(runAutomationNowMock).not.toHaveBeenCalled();
  });

  it('ignores a closed history request and keeps an owner-pinned unknown head authoritative', async () => {
    let finishHistory!: (runs: AutomationRunSummary[]) => void;
    setHistory([
      { id: 'current-history', status: 'failed', summary: '本次读取的记录', output: '', startedAt: 3 },
    ]);
    getHistoryMock.mockReturnValueOnce(new Promise(resolve => { finishHistory = resolve; }));
    getDashboardMock.mockResolvedValue({ acceptedRequests: [], items: [{ ...scriptAutomation, enabled: false, latestRun: {
      id: 'pinned', status: 'attention_required', summary: '归属未释放，结果未知', startedAt: 1,
    }, lastSkippedAt: null }] });
    const user = userEvent.setup();
    render(<AutomationPage />);
    const history = await screen.findByRole('button', { name: '现有脚本 任务详情' });
    await user.click(history);
    await user.click(screen.getByRole('tab', { name: '运行记录' }));
    await waitFor(() => expect(getHistoryMock).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('button', { name: '关闭' }));
    await user.click(history);
    await user.click(screen.getByRole('tab', { name: '运行记录' }));
    await screen.findByText('本次读取的记录');
    await act(async () => { finishHistory([{ id: 'unrelated-live', status: 'running', summary: '旧输出', startedAt: 2, stopControl: 'available' }]); });
    expect(screen.queryByText('迟到的输出')).not.toBeInTheDocument();
    expect(screen.getByText('本次读取的记录')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '停止本次执行' })).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.getByRole('switch')).toBeDisabled();
  });

  it('keeps a manually selected receipt when new runs push it outside the recent list', async () => {
    const user = userEvent.setup();
    const older = { id: 'read-this-run', status: 'failed', startedAt: 1, summary: '旧任务失败', output: '要看的输出' };
    const newer = { ...older, id: 'head', status: 'completed', startedAt: 2, output: '新任务输出' };
    const item = { ...scriptAutomation, latestRun: newer, lastSkippedAt: null };
    getDashboardMock.mockResolvedValue({ items: [item], acceptedRequests: [] });
    setHistory([newer, older]);
    render(<AutomationPage />);
    const history = within(await openHistoryFor(user));
    const selectedButton = await history.findByRole('button', { name: /执行失败/ });
    await user.click(selectedButton);
    expect(history.getByText(older.output)).toBeVisible();
    const recent = Array.from({ length: 20 }, (_, i) => ({ ...newer, id: 'new-' + i, startedAt: i + 3 }));
    getHistoryMock.mockResolvedValue(summaries(recent));
    getDashboardMock.mockResolvedValue({ items: [{ ...item, latestRun: recent[19] }], acceptedRequests: [] });
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    await waitFor(() => expect(getHistoryMock).toHaveBeenCalledTimes(2));
    expect(await history.findByText(older.output)).toBeVisible();
    expect(selectedButton).toHaveFocus();
    expect(selectedButton).toHaveAttribute('aria-pressed', 'true');
    expect(history.queryByText(newer.output)).not.toBeInTheDocument();
  });

  it.each([true, false])('refreshes a selected older receipt (new dashboard head: %s)', async newHead => {
    const user = userEvent.setup();
    const inProgress = { id: 'selected', status: 'running', startedAt: 1, summary: '原任务执行中', output: '' };
    const missed = { id: 'missed', status: 'missed', startedAt: 2, summary: '错过计划', output: '' };
    const item = { ...scriptAutomation, latestRun: missed, lastSkippedAt: null };
    getDashboardMock.mockResolvedValue({ items: [item], acceptedRequests: [] });
    setHistory([missed, inProgress]);
    render(<AutomationPage />);
    const history = within(await openHistoryFor(user));
    const row = await history.findByRole('button', { name: /等待运行结果/ });
    await user.click(row);
    await history.findByText(inProgress.summary);

    const done = { ...inProgress, status: 'completed', exitCode: 0, summary: '原任务已结束', output: '属于原任务的最终输出' };
    const next = newHead ? { ...missed, id: 'later', startedAt: 3 } : missed;
    setHistory([next, done]);
    getDashboardMock.mockResolvedValue({ items: [{ ...item, latestRun: next }], acceptedRequests: [] });
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    expect(await history.findByText(done.output)).toBeVisible();
    expect(row).toHaveAttribute('aria-pressed', 'true');
    expect(row).toHaveFocus();
    expect(history.queryByText(inProgress.summary)).not.toBeInTheDocument();
  });

  it('reads only the selected output of a workspace-less task and discards a late response after switching', async () => {
    const user = userEvent.setup();
    const first = { id: 'first', status: 'completed', startedAt: 2, summary: '首次运行', output: '迟到的正文' };
    const second = { id: 'second', status: 'failed', startedAt: 1, summary: '再次运行', output: '当前正文' };
    getDashboardMock.mockResolvedValue({ items: [{
      ...scriptAutomation, workspaceId: undefined, latestRun: first, lastSkippedAt: null,
    }], acceptedRequests: [] });
    setHistory([first, second]);
    let finishFirst!: (run: AutomationRun) => void;
    getReceiptMock.mockReturnValueOnce(new Promise(resolve => { finishFirst = resolve; }));
    render(<AutomationPage />);
    const history = within(await openHistoryFor(user));
    await history.findByRole('button', { name: /执行失败/ });
    expect(getReceiptMock.mock.calls).toEqual([[undefined, scriptAutomation.id, first.id]]);
    await user.click(history.getByRole('button', { name: /执行失败/ }));
    expect(await history.findByText(second.output)).toBeVisible();
    await act(async () => { finishFirst(first); });
    expect(history.queryByText(first.output)).not.toBeInTheDocument();
    expect(history.getByText(second.output)).toBeVisible();
    expect(getReceiptMock.mock.calls).toEqual([
      [undefined, scriptAutomation.id, first.id], [undefined, scriptAutomation.id, second.id],
    ]);
  });

  it('stages clock edits in an overlay and preserves the form on cancel or Escape', async () => {
    const user = userEvent.setup();
    render(<AutomationPage />);

    await user.type(taskNameInput(), '生成日报');
    const trigger = screen.getByRole('button', { name: '选择执行时间' });
    expect(screen.queryByRole('textbox', { name: '每天执行时间' })).not.toBeInTheDocument();
    await user.click(trigger);
    const dialog = screen.getByRole('dialog', { name: '选择执行时间' });
    expect(dialog.closest('.automation-page')).toBeNull();
    expect(within(dialog).getByRole('slider', { name: '小时表盘' })).toHaveAttribute('aria-valuenow', '9');
    await user.click(within(dialog).getByRole('button', { name: '18 时' }));
    expect(within(dialog).getByRole('slider', { name: '分钟表盘' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: '每天执行时间' })).toHaveTextContent('09:00');
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    await user.click(trigger);
    expect(screen.getByRole('slider', { name: '小时表盘' })).toHaveAttribute('aria-valuenow', '9');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('group', { name: '每天执行时间' })).toHaveTextContent('09:00');
    expect(createAutomationMock).not.toHaveBeenCalled();
  });

  it('edits the visible daily time on the same task and leaves a rejected edit visible', async () => {
    const user = userEvent.setup();
    const paused = { ...scriptAutomation, enabled: false };
    getAutomationsMock.mockResolvedValue([paused]);
    updateDailyTimeMock.mockRejectedValueOnce('无法保存，请重试').mockImplementationOnce(async () => {
      getAutomationsMock.mockResolvedValue([{ ...paused, triggerValue: '每天 19:01' }]);
    });
    render(<AutomationPage />);
    const details = await openDetails();
    const detailsBody = within(details).getByRole('region', { name: '任务详情' });
    await waitFor(() => expect(within(details).getByRole('tab', { name: '计划' })).toHaveFocus());
    const trigger = within(detailsBody).getByRole('button', { name: /更改 现有脚本.*18:00/ });
    trigger.focus();
    await user.keyboard('{Enter}');
    const firstClock = within(await screen.findByRole('dialog', { name: '更改每日执行时间' }));
    expect(firstClock.getByRole('slider', { name: '小时表盘' })).toHaveFocus();
    await user.keyboard('{ArrowRight}{Enter}{ArrowRight}{Escape}');
    expect(trigger).toHaveFocus();
    expect(updateDailyTimeMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: '更改每日执行时间' })).not.toBeInTheDocument();

    await user.click(trigger);
    const clock = within(await screen.findByRole('dialog', { name: '更改每日执行时间' }));
    await user.keyboard('{ArrowRight}{Enter}{ArrowRight}{Enter}');
    expect(await clock.findByRole('alert')).toHaveTextContent('无法保存，请重试');
    expect(clock.getByRole('slider', { name: '分钟表盘' })).toHaveAttribute('aria-valuenow', '1');
    await user.click(clock.getByRole('button', { name: '保存时间' }));
    const updated = await screen.findByRole('button', { name: /更改 现有脚本.*19:01/ });
    await waitFor(() => expect(updated).toHaveFocus());
    expect(updateDailyTimeMock.mock.calls).toEqual([
      [paused.id, '每天 18:00', '19:01'], [paused.id, '每天 18:00', '19:01'],
    ]);
    expect(screen.getByRole('article', { hidden: true })).toHaveTextContent('已暂停');
    expect(screen.queryByText('下次执行')).not.toBeInTheDocument();
    expect(getHistoryMock).not.toHaveBeenCalled();
    expect(setAutomationEnabledMock).not.toHaveBeenCalled();
    expect(runAutomationNowMock).not.toHaveBeenCalled();
  });

  it('shows one missed outcome in the list and keeps the original slot in history', async () => {
    const user = userEvent.setup();
    const missed = { id: 'missed-slot', status: 'missed', summary: '超过计划时间 15 分钟', output: '', startedAt: 1_800_000_000, scheduledAt: 1_799_996_400 };
    getAutomationsMock.mockResolvedValue([scriptAutomation]);
    getAutomationRunsMock.mockResolvedValue([missed]);
    setHistory([missed]);
    render(<AutomationPage />);
    const row = await screen.findByRole('article');
    expect(row).not.toHaveTextContent('原定');
    expect(within(row).getByText('已错过')).toBeVisible();
    expect(within(row).getByLabelText('执行计划')).not.toHaveTextContent('错过');
    const history = await openHistoryFor(user, scriptAutomation.title);
    expect(await within(history).findByText(/记录于/)).toBeVisible();
    const runs = within(history).getByRole('navigation', { name: '选择运行' });
    const selected = within(runs).getByRole('button', { pressed: true });
    expect(selected).toHaveTextContent(formatScheduleTime(missed.scheduledAt));
    expect(selected).not.toHaveTextContent(formatScheduleTime(missed.startedAt));
    expect(within(history).getByText(/^原定/)).toHaveTextContent(new Date(missed.scheduledAt * 1000).toLocaleString());
    expect(runAutomationNowMock).not.toHaveBeenCalled();
  });

  it('makes the latest missed slot visible ahead of an older execution and preserves a running receipt', async () => {
    const lastMissedAt = 1_799_996_400;
    const earlier = { id: 'prior-run', status: 'completed', summary: '脚本退出', exitCode: 0, startedAt: lastMissedAt - 3600, notificationStatus: 'unavailable' as const };
    const item = { ...scriptAutomation, lastMissedAt, lastSkippedAt: null, nextRunAt: lastMissedAt + 86400 };
    getDashboardMock.mockResolvedValue({ items: [{ ...item, latestRun: earlier }], acceptedRequests: [] });
    render(<AutomationPage />);
    const row = within(await screen.findByRole('article'));
    expect(row.getByText('已错过')).toBeVisible();
    expect(row.getByLabelText('执行计划')).not.toHaveTextContent('错过');
    expect(row.getByLabelText('执行计划')).toHaveTextContent(formatScheduleTime(item.nextRunAt));
    expect(row.getByRole('switch')).toBeChecked();
    await openDetails();
    const previous = await screen.findByText('上次执行');
    const state = within(taskDetails().getByText('已错过').parentElement!);
    const original = state.getByText(/^原定/);
    expect(original).toBeVisible();
    expect(original.compareDocumentPosition(previous) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(previous.nextElementSibling).toHaveTextContent(/脚本已结束.*退出码 0/);
    expect(within(previous.parentElement!).queryByText('结果通知请求失败。')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '立即执行' })).toBeEnabled();

    getDashboardMock.mockResolvedValue({ items: [{ ...item, latestRun: {
      id: 'active-run', status: 'running', summary: '已登记本次脚本', startedAt: lastMissedAt - 30, stopControl: 'available',
    } }], acceptedRequests: [] });
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    expect(await screen.findByText('已登记本次脚本')).toBeVisible();
    expect(row.queryByText('已错过')).not.toBeInTheDocument();
    expect(screen.getByRole('dialog').querySelector('.automation-status')).toHaveTextContent('等待运行结果');
    expect(screen.getByText(/^已错过 · 原定/)).toBeVisible();
    expect(screen.getByRole('button', { name: '停止本次执行' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: '立即执行' })).not.toBeInTheDocument();
    expect(runAutomationNowMock).not.toHaveBeenCalled();
  });

  it('does not offer the prior Agent result as the missed occurrence action', async () => {
    const user = userEvent.setup();
    const item = { ...agentAutomation, triggerKind: 'schedule', triggerValue: '每天 09:00', enabled: true };
    getDashboardMock.mockResolvedValue({ items: [{
      ...item, lastSkippedAt: null, lastMissedAt: 1_799_996_400,
      latestRun: { id: 'older-receipt', status: 'completed', summary: '上次完成', startedAt: 1_799_996_300 },
    }], acceptedRequests: [] });
    render(<AutomationPage />);
    await openDetails();
    expect(await taskDetails().findByText('已错过')).toBeVisible();
    expect(screen.getByText('上次执行').nextElementSibling).toHaveTextContent('已完成');
    expect(screen.queryByRole('button', { name: /查看结果/ })).not.toBeInTheDocument();
    const history = within(await openHistoryFor(user, item.title));
    expect(history.queryByRole('button', { name: /查看结果/ })).not.toBeInTheDocument();
  });

  it.each([
    ['requested', '已请求系统结果通知，不代表已显示或已读。'],
    ['muted', '结果通知已按设置静音，不会自动补发。'],
    ['unavailable', '无法请求系统结果通知，请在此核对运行结果；不会自动补发。'],
    ['unconfirmed', '系统通知请求结果未知，不会自动补发。'],
  ] as const)('keeps the %s notification detail in history while showing the script state on the card', async (notificationStatus, notice) => {
    const user = userEvent.setup();
    const latestRun = { id: 'completed-run', status: 'completed', summary: '脚本退出码为 0', exitCode: 0, startedAt: 1, notificationStatus };
    getDashboardMock.mockResolvedValue({ items: [{
      ...scriptAutomation, lastSkippedAt: null, latestRun,
    }], acceptedRequests: [] });
    const historySummary = `${latestRun.summary} ${notice}`;
    setHistory([{ ...latestRun, summary: historySummary, output: '' }]);
    render(<AutomationPage />);
    const row = await screen.findByRole('article', { name: scriptAutomation.title });
    expect(within(row).getByLabelText('最近结果')).toHaveTextContent('脚本已结束');
    expect(row).not.toHaveTextContent(notice);
    const history = await openHistoryFor(user, scriptAutomation.title);
    expect(await screen.findByRole('heading', { name: '脚本已结束' })).toBeVisible();
    expect(screen.getByText('请核对实际结果。')).toBeVisible();
    const summary = await within(history).findByText(historySummary);
    expect(summary).toBeVisible();
    expect(within(history).getAllByText(/结果通知|系统通知请求/)).toEqual([summary]);
  });

  it('creates a script in the same form with the canonical daily schedule', async () => {
    const user = userEvent.setup();
    render(<AutomationPage />);

    await user.type(taskNameInput(), '生成日报');
    await user.click(screen.getByRole('button', { name: '选择执行时间' }));
    await user.click(screen.getByRole('button', { name: '09 时' }));
    await user.click(screen.getByRole('button', { name: '30 分' }));
    // Exact minutes remain available without a second text input.
    const minutes = screen.getByRole('slider', { name: '分钟表盘' });
    fireEvent.keyDown(minutes, { key: 'ArrowRight' });
    expect(minutes).toHaveAttribute('aria-valuenow', '31');
    fireEvent.keyDown(minutes, { key: 'ArrowLeft' });
    await user.click(screen.getByRole('button', { name: '确定' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('group', { name: '每天执行时间' })).toHaveTextContent('09:30');
    await user.type(screen.getByLabelText('脚本路径'), 'scripts/report.py');
    expect(screen.getByRole('region', { name: '运行与授权' })).toHaveTextContent('预计首次运行');
    await user.click(screen.getByRole('button', { name: '授权并创建' }));

    await waitFor(() => expect(createAutomationMock).toHaveBeenCalledWith(expect.objectContaining({
      executorKind: 'script', triggerKind: 'schedule', triggerValue: '每天 09:30', scriptArgs: [],
    })));
  });

  it('authorizes only the ordered steps, then starts one manual run with the schedule paused', async () => {
    render(<AutomationPage />);
    await screen.findByText('暂无自动化任务');
    openCreation();
    fireEvent.click(screen.getByRole('radio', { name: '脚本 + 模型' }));
    const enter = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
    enter('任务名称', '项目工作简报');
    enter('脚本路径', 'D:/fixtures/one.py');
    fireEvent.click(screen.getByRole('button', { name: '＋ 添加脚本' }));
    enter('第 2 步脚本路径', 'D:/fixtures/two.py');
    fireEvent.click(screen.getByRole('button', { name: '第 2 步运行选项' }));
    enter('参数（每行一个）', '--project\n项目 A');
    fireEvent.click(screen.getByRole('button', { name: '返回配置' }));
    fireEvent.click(screen.getByRole('button', { name: '上移第 2 步' }));
    expect(screen.getByLabelText('第 1 步脚本路径')).toHaveValue('D:/fixtures/two.py');
    const trial = screen.getByRole('button', { name: '授权并试跑' });
    expect(trial).toBeDisabled();
    enter('AngelBot 整理输出', '整理本周进度');
    const created = { ...scriptAutomation, id: 'trial-only', enabled: false, workspaceId: undefined, modelInstruction: '整理本周进度' };
    let finish!: () => void;
    const waiting = new Promise<void>(resolve => { finish = resolve; });
    runAutomationNowMock.mockImplementationOnce(async (_id, runId) => {
      getAutomationRunsMock.mockResolvedValue([{ id: runId, status: 'running', stopControl: 'available', summary: '试跑中', output: '', startedAt: 1789779600 }]);
      await waiting;
      return { status: 'accepted' };
    });
    createAutomationMock.mockResolvedValueOnce(created);
    getAutomationsMock.mockResolvedValue([created]);
    fireEvent.click(trial);
    fireEvent.click(trial);
    await waitFor(() => expect(runAutomationNowMock).toHaveBeenCalledTimes(1));
    expect(createAutomationMock).toHaveBeenCalledTimes(1);
    expect(createAutomationMock).toHaveBeenCalledWith(expect.objectContaining({
      enabled: false, executorKind: 'script', modelInstruction: '整理本周进度', scriptArgs: [],
      scriptSteps: [
        { scriptPath: 'D:/fixtures/two.py', scriptArgs: ['--project', '项目 A'] },
        { scriptPath: 'D:/fixtures/one.py', scriptArgs: [] },
      ],
    }));
    expect(runAutomationNowMock).toHaveBeenCalledWith('trial-only', expect.any(String));
    expect(setAutomationEnabledMock).not.toHaveBeenCalled();
    expect(createAutomationMock.mock.calls[0][0].permissionSummary).toContain('标准输出发给当前模型');
    expect(await screen.findByRole('button', { name: /停止本次执行/ })).toBeEnabled();
    expect(screen.getByText('试跑 · 计划暂停')).toBeVisible();
    expect(screen.queryByText('保存中…')).not.toBeInTheDocument();
    finish();
    await waitFor(() => expect(getDashboardMock.mock.calls.length).toBeGreaterThanOrEqual(3));
  });

  it('does not send a hidden instruction or start a trial when switching back to a local schedule', async () => {
    render(<AutomationPage />);
    openCreation();
    fireEvent.click(screen.getByRole('radio', { name: '脚本 + 模型' }));
    fireEvent.change(screen.getByLabelText('任务名称'), { target: { value: '本地存档' } });
    fireEvent.change(screen.getByLabelText('AngelBot 整理输出'), { target: { value: '不应送出' } });
    fireEvent.change(screen.getByLabelText('脚本路径'), { target: { value: 'D:/example.py' } });
    fireEvent.click(screen.getByRole('radio', { name: '不使用模型' }));
    fireEvent.click(screen.getByRole('button', { name: '授权并创建' }));
    await waitFor(() => expect(createAutomationMock).toHaveBeenCalledTimes(1));
    const [payload] = createAutomationMock.mock.calls[0];
    expect(payload.scriptPath).toBe('D:/example.py');
    expect(payload.modelInstruction).toBeUndefined();
    expect(payload.scriptSteps).toBeUndefined();
    expect(runAutomationNowMock).not.toHaveBeenCalled();
  });

  it('never tries an unexpectedly enabled creation', async () => {
    render(<AutomationPage />);
    openCreation();
    fireEvent.change(screen.getByLabelText('任务名称'), { target: { value: '试跑失败' } });
    fireEvent.change(screen.getByLabelText('脚本路径'), { target: { value: 'D:/example.py' } });
    fireEvent.click(screen.getByRole('button', { name: '授权并试跑' }));
    expect(await screen.findByText(/未能确认任务已暂停/)).toBeVisible();
    expect(runAutomationNowMock).not.toHaveBeenCalled();
  });

  it('shows a finished text handoff as an available result without implying external side effects', async () => {
    const item = { ...scriptAutomation, enabled: false, title: '项目工作简报', modelInstruction: '汇总进展',
      scriptSteps: [{ scriptPath: 'first.py' }, { scriptPath: 'second.py' }] };
    const run = { id: 'summary', status: 'completed', summary: '已整理', exitCode: 0, startedAt: 123, output: '确认发布时段' };
    getAutomationsMock.mockResolvedValue([item]);
    getAutomationRunsMock.mockResolvedValue([run]);
    setHistory([run]);
    render(<AutomationPage />);
    const row = within(await screen.findByRole('article', { name: item.title }));
    expect(row.getByLabelText('最近结果')).toHaveTextContent('已整理输出');
    expect(screen.queryByText('待处理')).not.toBeInTheDocument();
    fireEvent.click(row.getByRole('button', { name: /查看记录/ }));
    expect(await screen.findByText('确认发布时段')).toBeVisible();
    expect(screen.queryByText('请核对实际结果。')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: '计划' }));
    expect(screen.getByText('second.py')).toBeVisible();
    expect(screen.getByRole('button', { name: '从头运行' })).toBeVisible();
    expect(runAutomationNowMock).not.toHaveBeenCalled();
  });

  it('preserves each argument line including spaces and literal quotes', async () => {
    const user = userEvent.setup();
    render(<AutomationPage />);

    await user.type(taskNameInput(), '运行现有流程');
    await user.type(screen.getByLabelText('脚本路径'), 'scripts/daily.ps1');
    await user.click(screen.getByText('运行选项'));
    fireEvent.change(screen.getByRole('textbox', { name: /^参数/ }), {
      target: { value: '--profile\r\nC:\\Game Tools\\daily.json\r\n\r\n  spaced argument  \r\n"literal quotes"' },
    });
    await user.click(screen.getByRole('button', { name: '返回配置' }));
    await user.click(screen.getByRole('button', { name: '授权并创建' }));

    await waitFor(() => expect(createAutomationMock).toHaveBeenCalledWith(expect.objectContaining({
      scriptArgs: ['--profile', 'C:\\Game Tools\\daily.json', '  spaced argument  ', '"literal quotes"'],
    })));
  });

  it('switches to the existing Main executor without saving hidden script settings', async () => {
    const user = userEvent.setup();
    render(<AutomationPage />);
    await user.type(taskNameInput(), '每日事项汇总');
    await user.type(screen.getByLabelText('脚本路径'), 'scripts/old.py');
    await user.click(screen.getByRole('radio', { name: '使用模型' }));
    expect(screen.queryByLabelText('脚本路径')).not.toBeInTheDocument();
    expect(screen.getByLabelText('结果发到')).toHaveValue('personal');
    expect(screen.getByRole('button', { name: '创建任务' })).toBeDisabled();
    await user.type(screen.getByLabelText('任务说明'), '汇总今天待处理的事项，给出简短清单');
    const scope = screen.getByRole('region', { name: '运行与授权' });
    expect(scope).toHaveTextContent('使用默认模型');
    expect(scope).toHaveTextContent('预计首次运行');
    expect(scope).toHaveTextContent('沿用所选空间的权限和确认规则');
    await user.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(createAutomationMock).toHaveBeenCalledWith(expect.objectContaining({
      executorKind: 'agent', workspaceId: 'personal', prompt: '汇总今天待处理的事项，给出简短清单',
      scriptPath: undefined, scriptArgs: [], workingDir: undefined,
    })));
    expect(setAutostart).not.toHaveBeenCalled();
    expect(runAutomationNowMock).not.toHaveBeenCalled();
  });

  it('asks for intent before showing the matching task fields', async () => {
    render(<AutomationPage />);
    await screen.findByText('暂无自动化任务');
    fireEvent.click(screen.getByRole('button', { name: '添加自动化' }));
    const modes = within(screen.getByRole('radiogroup', { name: '执行方式' }));
    expect(modes.getAllByRole('radio')).toHaveLength(3);
    expect(modes.getByRole('radio', { name: '脚本 + 模型' })).toHaveAccessibleDescription('收集数据后生成简报');
    expect(screen.queryByRole('radio', { name: /MAA/ })).not.toBeInTheDocument();
    expect(modes.getByRole('radio', { name: '不使用模型' })).toHaveAccessibleDescription('运行脚本或已授权的应用任务');
    expect(screen.queryByLabelText('任务名称')).not.toBeInTheDocument();
    fireEvent.click(modes.getByRole('radio', { name: '不使用模型' }));
    fireEvent.change(screen.getByLabelText('脚本路径'), { target: { value: 'scripts/old.ps1' } });
    fireEvent.click(modes.getByRole('radio', { name: '使用模型' }));
    fireEvent.click(modes.getByRole('radio', { name: '不使用模型' }));
    expect(screen.getByLabelText('脚本路径')).toHaveValue('scripts/old.ps1');
    fireEvent.click(modes.getByRole('radio', { name: '使用模型' }));
    expect(screen.getByLabelText('任务说明')).toBeVisible();
    expect(screen.queryByLabelText('脚本路径')).not.toBeInTheDocument();
    expect(createAutomationMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('creates a trusted MAA queue with the selected update consent (%s)', async (optIn) => {
    const app = {
      id: 'trusted-maa', displayName: 'MAA', executablePath: 'C:/Apps/MAA.exe',
      capabilities: ['launch' as const], draftSelector: null, enabled: true, createdAt: 1, updatedAt: 8,
    };
    vi.mocked(getDesktopTrustedApps).mockResolvedValue([
      app, { ...app, id: 'disabled', enabled: false }, { ...app, id: 'other', executablePath: 'C:/Apps/Other.exe' },
    ]);
    vi.mocked(createMaaAutomation).mockResolvedValue(maaAutomation);
    const user = userEvent.setup();
    render(<AutomationPage />);
    openCreation();
    const target = await screen.findByRole('combobox', { name: '运行内容' });
    expect(within(target).getAllByRole('option')).toHaveLength(2);
    expect(screen.queryByLabelText('允许 MAA 官方更新器自动更新')).not.toBeInTheDocument();
    await user.selectOptions(target, app.id);
    expect(screen.queryByLabelText('脚本路径')).not.toBeInTheDocument();
    const consent = screen.getByLabelText('允许 MAA 官方更新器自动更新');
    expect(consent).not.toBeChecked();
    if (optIn) await user.click(consent);
    await user.type(screen.getByLabelText('任务名称'), '明日方舟日常');
    await user.click(screen.getByRole('button', { name: '授权并创建' }));
    await waitFor(() => expect(createMaaAutomation).toHaveBeenCalledWith({
      title: '明日方舟日常', workspaceId: 'personal', appId: app.id, triggerValue: '每天 09:00',
      expectedApp: { executablePath: app.executablePath, revision: 8 },
      launchEmulator: false, allowAutoUpdate: optIn, timeoutSeconds: 3600,
    }));
    expect(createAutomationMock).not.toHaveBeenCalled();
  });

  it('keeps saved MAA update consent visible after an edit fails and allows retry', async () => {
    let enabled = false;
    getAutomationsMock.mockImplementation(async () => [{ ...maaAutomation, maaAutoUpdate: enabled }]);
    vi.mocked(setMaaAutoUpdate).mockRejectedValueOnce(new Error('更新选项未能保存'))
      .mockImplementation(async (_id, value) => { enabled = value; });
    const user = userEvent.setup();
    render(<AutomationPage />);
    const dialog = within(await openDetails(maaAutomation.title));
    const consent = dialog.getByLabelText('允许 MAA 官方更新器自动更新');
    expect(consent).not.toBeChecked();
    await user.click(consent);
    expect(await dialog.findByRole('alert')).toHaveTextContent('更新选项未能保存');
    expect(consent).not.toBeChecked();
    await user.click(consent);
    await waitFor(() => expect(consent).toBeChecked());
    expect(dialog.queryByRole('alert')).not.toBeInTheDocument();
    await user.click(consent);
    await waitFor(() => expect(consent).not.toBeChecked());
    expect(vi.mocked(setMaaAutoUpdate).mock.calls).toEqual([
      [maaAutomation.id, true], [maaAutomation.id, true], [maaAutomation.id, false],
    ]);
    expect(runAutomationNowMock).not.toHaveBeenCalled();
  });

  it('clears an unsaved MAA grant when returning to tasks and reopening the creator', async () => {
    vi.mocked(getDesktopTrustedApps).mockResolvedValueOnce([{
      id: 'trusted-maa', displayName: 'MAA', executablePath: 'C:/Apps/MAA.exe',
      capabilities: ['launch'], draftSelector: null, enabled: true, createdAt: 1, updatedAt: 8,
    }]).mockResolvedValue([]);
    const user = userEvent.setup();
    render(<AutomationPage />);
    openCreation();
    await user.selectOptions(await screen.findByLabelText('运行内容'), 'trusted-maa');
    await user.click(screen.getByLabelText('允许 MAA 官方更新器自动更新'));
    await user.click(screen.getByRole('button', { name: '返回任务' }));
    await user.click(screen.getByRole('button', { name: '添加自动化' }));
    expect(screen.getByLabelText('脚本路径')).toBeVisible();
    expect(screen.queryByLabelText('允许 MAA 官方更新器自动更新')).not.toBeInTheDocument();
    expect(createMaaAutomation).not.toHaveBeenCalled();
  });

  it('offers a reminder draft in the current conversation and preserves an existing draft', async () => {
    const workspaces = await getWorkspaces();
    useWorkspacesStore.setState({ workspaces });
    render(<AutomationPage />);
    const goToChat = screen.getByRole('button', { name: '在对话里交代' });
    await userEvent.click(goToChat);
    expect(useMessagesStore.getState()).toMatchObject({ inputSessionId: 'personal-main', input: '帮我设一个提醒：' });
    useMessagesStore.getState().setInput('我的未发送草稿');
    await userEvent.click(goToChat);
    expect(useMessagesStore.getState().input).toBe('我的未发送草稿');
  });

  it('reads and changes Windows autostart from the list without creating or replaying a task', async () => {
    const user = userEvent.setup();
    getAutomationsMock.mockResolvedValue([maaAutomation]);
    vi.mocked(getAutostart).mockRejectedValueOnce('开机启动设置仅可在桌面应用中使用。').mockResolvedValue(false);
    render(<AutomationPage />);
    const entry = await screen.findByRole('button', { name: '登录自启设置' });
    expect(getAutostart).not.toHaveBeenCalled();
    await user.click(entry);
    const dialog = within(await screen.findByRole('dialog', { name: '登录自启设置' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('仅可在桌面应用中使用');
    expect(dialog.queryByRole('button', { name: '启用开机启动' })).not.toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: '刷新启动状态' }));
    await user.click(await dialog.findByRole('button', { name: '启用开机启动' }));
    expect(setAutostart).toHaveBeenCalledWith(true);
    expect(await dialog.findByRole('button', { name: '关闭开机启动' })).toBeEnabled();
    await user.click(dialog.getByRole('button', { name: '关闭' }));
    expect(entry).toHaveFocus();
    expect(runAutomationNowMock).not.toHaveBeenCalled();
    expect(setAutomationEnabledMock).not.toHaveBeenCalled();
  });

  it('requires explicit startup registration and never executes while creating a startup task', async () => {
    const user = userEvent.setup();
    render(<AutomationPage />);
    await user.type(taskNameInput(), '登录后整理');
    await user.type(screen.getByLabelText('脚本路径'), 'scripts/daily.ps1');
    await user.click(screen.getByRole('radio', { name: '登录 Windows 时' }));
    expect(screen.queryByLabelText('每天执行时间')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '授权并创建' })).toBeDisabled();
    expect(setAutostart).not.toHaveBeenCalled();
    vi.mocked(setAutostart).mockRejectedValueOnce('Windows 拒绝注册');
    await user.click(await screen.findByRole('button', { name: '启用开机启动' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Windows 拒绝注册');
    expect(screen.getByRole('button', { name: '授权并创建' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '启用开机启动' }));
    expect(screen.getByRole('button', { name: '授权并创建' })).toBeEnabled();
    expect(screen.getByRole('region', { name: '运行与授权' })).toHaveTextContent('下次登录 Windows');
    await user.click(screen.getByRole('radio', { name: '每天定时' }));
    expect(screen.getByRole('region', { name: '运行与授权' })).not.toHaveTextContent('下次登录 Windows');
    vi.mocked(getAutostart).mockResolvedValue(true);
    await user.click(screen.getByRole('radio', { name: '登录 Windows 时' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '授权并创建' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: '授权并创建' }));
    await waitFor(() => expect(createAutomationMock).toHaveBeenCalledWith(expect.objectContaining({
      triggerKind: 'startup', triggerValue: '登录 Windows 后', executorKind: 'script',
    })));
    expect(setAutostart).toHaveBeenCalledWith(true);
    expect(runAutomationNowMock).not.toHaveBeenCalled();
  });

  it('shows native batch validation errors without claiming the script was saved', async () => {
    const user = userEvent.setup();
    const reason = '批处理脚本路径和参数不能包含 shell 元字符、引号或控制字符';
    createAutomationMock.mockRejectedValueOnce(reason);
    render(<AutomationPage />);
    await user.type(taskNameInput(), '现有脚本');
    await user.type(screen.getByLabelText('脚本路径'), 'scripts/daily.cmd');
    await user.click(screen.getByRole('button', { name: '脚本说明' }));
    expect(screen.getByText(/脚本结束或超时会回收子进程/)).toBeInTheDocument();
    expect(screen.getByText(/运行记录保留输出和退出码/)).toBeInTheDocument();
    expect(screen.getByText(/批处理（.bat\/\.cmd）不接受引号或 shell 元字符/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '返回配置' }));
    await user.click(screen.getByRole('button', { name: '授权并创建' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(reason);
    expect(screen.getByRole('button', { name: '授权并创建' })).toBeEnabled();
  });
  it('refreshes completed script results on desktop updates and removes the listener on unmount', async () => {
    getAutomationsMock.mockResolvedValue([{
      ...agentAutomation, id: 'daily-script', title: '现有脚本', executorKind: 'script',
      triggerKind: 'schedule', triggerValue: '每天 09:00', enabled: true, scriptPath: 'scripts/daily.ps1',
    }]);
    getAutomationRunsMock.mockResolvedValueOnce([]).mockResolvedValue([{
      id: 'script-run', status: 'completed', summary: '脚本退出码为 0', exitCode: 0,
      output: 'process exited', startedAt: 1_789_779_600,
    }]);
    const { unmount } = render(<AutomationPage />);
    await openDetails();

    await screen.findByRole('article', { name: '现有脚本' });
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));

    await waitFor(() => expect(screen.getByText(/退出码 0/)).toBeVisible());
    expect(getDashboardMock).toHaveBeenCalledTimes(2);
    expect(getHistoryMock).not.toHaveBeenCalled();
    expect(document.querySelector('.automation-status')).toHaveTextContent('脚本已结束');
    expect(screen.getByText('请核对实际结果。')).toBeVisible();
    expect(document.querySelector('.automation-status')).toHaveClass('verify');
    await userEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(screen.getByText('定时任务需保持 AngelBot 运行。')).toBeVisible();
    openCreation();
    expect(screen.queryByText(/若脚本只启动应用/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByText('脚本说明'));
    expect(screen.getByText(/若脚本只启动应用，请在应用内核对结果/)).toBeVisible();
    expect(screen.queryByText(/GUI 辅助工具优先使用已有定时功能/)).not.toBeInTheDocument();
    expect(screen.getByText(/暂停只影响后续运行/)).toBeInTheDocument();

    const loadCount = getAutomationsMock.mock.calls.length;
    unmount();
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    expect(getAutomationsMock).toHaveBeenCalledTimes(loadCount);
  });

  it('presents a completed one-time reminder as a local notification, not a script', async () => {
    getAutomationsMock.mockResolvedValueOnce([{
      id: 'reminder-a',
      title: '查看会议资料',
      prompt: '记得查看明天会议的材料。',
      triggerKind: 'once',
      triggerValue: '2026-09-19T09:00:00+08:00',
      enabled: false,
      permissionSummary: '到点发送本地提醒',
      executorKind: 'notification',
      workspaceId: 'personal',
      scriptArgs: [],
      timeoutSeconds: 300,
      lastRunAt: 1_789_779_600,
    }]);

    render(<AutomationPage />);
    await openDetails();

    expect(await screen.findByText('本地通知 · AngelBot 日常')).toBeInTheDocument();
    expect(within(screen.getByRole('dialog')).getByText('记得查看明天会议的材料。')).toBeVisible();
    expect(screen.getByRole('button', { name: /任务详情$/ })).toBeEnabled();
    expect(screen.getByText('提醒已触发')).toBeInTheDocument();
    expect(screen.getByText('请查看 Windows 通知确认是否收到。')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '已触发' })).not.toBeInTheDocument();
    expect(screen.queryByText('未配置脚本')).not.toBeInTheDocument();
  });

  it.each([undefined, 1_789_779_600])('preserves notification failure with lastRunAt %s', async lastRunAt => {
    getAutomationsMock.mockResolvedValue([{
      ...agentAutomation, id: 'reminder-failed', executorKind: 'notification', lastRunAt,
    }]);
    getAutomationRunsMock.mockResolvedValue([{
      id: 'failed-run', status: 'needs_attention',
      summary: '无法请求系统通知', output: '', startedAt: 10,
    }]);
    render(<AutomationPage />);
    const row = within(await screen.findByRole('article'));
    expect(row.getByRole('switch')).toBeDisabled();
    expect(row.getByLabelText('执行计划')).not.toHaveTextContent('已触发');
    await openDetails();
    await screen.findByText('无法请求系统通知');
    expect(document.querySelector('.automation-status')).toHaveTextContent('需要处理');
    expect(screen.queryByText('提醒已触发')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '立即执行' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: '需检查通知' })).not.toBeInTheDocument();
    expect(screen.getByText(/请检查 Windows 通知设置/)).toBeVisible();
  });

  it('does not present a muted notification as completed or delivered', async () => {
    getAutomationsMock.mockResolvedValue([{
      ...agentAutomation, id: 'muted', executorKind: 'notification', lastRunAt: 1_789_779_600,
    }]);
    getAutomationRunsMock.mockResolvedValue([{
      id: 'muted-run', status: 'skipped',
      summary: '通知已关闭，本次提醒未发送；不会自动补发', output: '', startedAt: 10,
    }]);
    render(<AutomationPage />);
    await openDetails();
    await screen.findAllByText('通知已关闭，本次提醒未发送；不会自动补发');
    expect(document.querySelector('.automation-status')).toHaveTextContent('本次未发送');
    expect(screen.queryByText('提醒已触发')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '已完成' })).not.toBeInTheDocument();
  });

  it('distinguishes a cancelled reminder from a paused recurring task', async () => {
    getAutomationsMock.mockResolvedValueOnce([{
      id: 'reminder-cancelled',
      title: '已经取消的提醒',
      prompt: '不再触发',
      triggerKind: 'once',
      triggerValue: '2099-09-19T09:00:00+08:00',
      enabled: false,
      permissionSummary: '到点发送本地提醒',
      executorKind: 'notification',
      workspaceId: 'personal',
      scriptArgs: [],
      timeoutSeconds: 300,
    }]);

    render(<AutomationPage />);
    await openDetails();

    expect(screen.getByRole('dialog', { name: '已经取消的提醒 · 任务详情' })).toBeVisible();
    expect(document.querySelector('.automation-status')).toHaveTextContent('已取消');
    expect(screen.getByRole('button', { name: '启用计划' })).toBeEnabled();
  });

  it('requires enabling a paused Agent definition before immediate execution', async () => {
    const user = userEvent.setup();
    const paused = {
      ...agentAutomation, id: 'daily-agent', triggerKind: 'schedule',
      triggerValue: '每天 09:00', lastRunAt: undefined,
    };
    getAutomationsMock.mockResolvedValueOnce([paused]).mockResolvedValue([{ ...paused, enabled: true }]);
    setAutomationEnabledMock.mockResolvedValue(undefined);
    runAutomationNowMock.mockResolvedValue({ status: 'accepted' });
    render(<AutomationPage />);
    await openDetails();

    const runButton = await screen.findByRole('button', { name: '立即执行' });
    expect(runButton).toBeDisabled();
    await user.click(runButton);
    expect(runAutomationNowMock).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: '启用计划' }));
    await waitFor(() => expect(setAutomationEnabledMock).toHaveBeenCalledWith('daily-agent', true));
    await waitFor(() => expect(screen.getByRole('button', { name: '立即执行' })).toBeEnabled());
    const enabledRunButton = screen.getByRole('button', { name: '立即执行' });
    await user.click(enabledRunButton);
    await waitFor(() => expect(runAutomationNowMock).toHaveBeenCalledWith('daily-agent', expect.any(String)));
  });

  it.each(['script', 'notification'])('preserves manual execution for a disabled %s definition', async executorKind => {
    const user = userEvent.setup();
    const item = { ...agentAutomation, id: `paused-${executorKind}`, executorKind };
    getAutomationsMock.mockResolvedValue([item]);
    runAutomationNowMock.mockResolvedValue({ status: 'accepted' });
    render(<AutomationPage />);
    await openDetails();

    const runButton = await screen.findByRole('button', { name: '立即执行' });
    expect(runButton).toBeEnabled();
    await user.click(runButton);
    await waitFor(() => expect(runAutomationNowMock).toHaveBeenCalledWith(item.id, expect.any(String)));
  });

  it.each([
    ['once', 'queued', '排队中', false, null],
    ['once', 'running', '执行中', false, '查看进度'],
    ['once', 'awaiting_confirmation', '等待确认', false, '确认'],
    ['once', 'needs_attention', '需要处理', false, '继续处理'],
    ['once', 'completed', '已完成', false, '查看结果'],
    ['schedule', 'queued', '排队中', true, null],
    ['schedule', 'running', '执行中', true, '查看进度'],
    ['schedule', 'awaiting_confirmation', '等待确认', true, '确认'],
    ['schedule', 'needs_attention', '需要处理', true, '继续处理'],
    ['schedule', 'failed', '执行失败', true, '继续处理'],
    ['schedule', 'interrupted', '已中断', true, '继续处理'],
    ['schedule', 'completed', '已完成', true, '查看结果'],
    ['schedule', 'completed', '已完成', false, '查看结果'],
  ] as const)('shows %s Agent %s as %s (plan enabled: %s) with workspace action %s', async (triggerKind, status, label, enabled, action) => {
    getAutomationsMock.mockResolvedValueOnce([{
      ...agentAutomation, triggerKind, enabled, nextRunAt: 1_789_779_600,
    }]);
    getAutomationRunsMock.mockResolvedValueOnce([{
      id: `run-${status}`,
      status,
      summary: `当前状态：${label}`,
      output: '',
      startedAt: 1_789_779_600,
      stopControl: 'available',
    }]);

    render(<AutomationPage />);
    const receipt = within(await openDetails());

    expect(await within(receipt.getByRole('region', { name: '运行状态' })).findByText(label)).toBeVisible();
    expect(screen.getByRole('article', { name: agentAutomation.title })).toBeInTheDocument();
    expect(screen.queryByText('本次状态')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '停止本次执行' })).not.toBeInTheDocument();
    if (triggerKind === 'once') {
      expect(screen.queryByText('已暂停')).not.toBeInTheDocument();
    } else {
      if (enabled) expect(receipt.getByText('下次执行').nextElementSibling).toHaveTextContent(/\d{2}:\d{2}$/);
      else {
        expect(receipt.getByText('计划', { selector: 'dt' }).nextElementSibling).toHaveTextContent('已暂停');
        expect(screen.queryByText('下次执行')).not.toBeInTheDocument();
      }
      expect(screen.getByRole('button', { name: enabled ? '暂停计划' : '启用计划' })).toBeEnabled();
    }
    if (status === 'queued') {
      expect(screen.getByRole('button', { name: '立即执行' })).toBeDisabled();
    } else if (['running', 'awaiting_confirmation'].includes(status)) {
      expect(screen.queryByRole('button', { name: '立即执行' })).not.toBeInTheDocument();
    }

    if (action) {
      await userEvent.click(receipt.getByRole('button', { name: `前往 项目 A ${action}` }));
      expect(useWorkspacesStore.getState().openWorkspace).toHaveBeenCalledWith('project-a');
      await waitFor(() => expect(useNavigationStore.getState().currentPage).toBe('chat'));
    } else {
      expect(receipt.queryByRole('button', { name: /^前往 项目 A/ })).not.toBeInTheDocument();
    }
    expect(runAutomationNowMock).not.toHaveBeenCalled();
    expect(setAutomationEnabledMock).not.toHaveBeenCalled();
    expect(createAutomationMock).not.toHaveBeenCalled();
  });

  it('keeps the running script receipt visible ahead of a newer skipped occurrence and allows pausing', async () => {
    const user = userEvent.setup();
    getAutomationsMock.mockResolvedValue([scriptAutomation]);
    getAutomationRunsMock.mockResolvedValue([
      { id: 'skipped', status: 'skipped', summary: '已有运行，跳过本次定时', output: '', startedAt: 2 },
      { id: 'active', status: 'running', summary: '脚本启动已登记', output: '', startedAt: 1 },
    ]);
    render(<AutomationPage />);
    await openDetails();

    expect(await taskDetails().findByText('等待运行结果')).toBeInTheDocument();
    expect(screen.getByText('脚本启动已登记')).toBeInTheDocument();
    expect(within(screen.getByRole('dialog')).getByText(/另有一次未启动/)).toBeVisible();
    expect(screen.getByRole('button', { name: '立即执行' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: '停止本次执行' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '删除 现有脚本' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '暂停计划' }));
    await waitFor(() => expect(setAutomationEnabledMock).toHaveBeenCalledWith('daily-script', false));
    expect(runAutomationNowMock).not.toHaveBeenCalled();
    expect(deleteAutomationMock).not.toHaveBeenCalled();
  });

  it.each([scriptAutomation, maaAutomation])('requests stopping only the selected owned $executorKind run and waits for its authoritative receipt', async (item) => {
    const user = userEvent.setup();
    const skipped = { id: 'newer-skipped', status: 'skipped', summary: '跳过本次定时', output: '', startedAt: 2 };
    const running = { id: 'owned-local-run', status: 'running', summary: '本次任务正在执行', output: '', startedAt: 1 };
    getAutomationsMock.mockResolvedValue([item]);
    getAutomationRunsMock.mockResolvedValueOnce([skipped, { ...running, stopControl: 'available' }])
      .mockResolvedValue([skipped, { ...running, stopControl: 'requested' }]);
    render(<AutomationPage />);
    await openDetails();

    await user.click(await screen.findByRole('button', { name: '停止本次执行' }));

    await waitFor(() => expect(stopAutomationRunMock).toHaveBeenCalledWith(item.id, 'owned-local-run'));
    expect(await taskDetails().findByText('正在停止')).toBeVisible();
    expect(screen.queryByRole('button', { name: '停止本次执行' })).not.toBeInTheDocument();
    expect(screen.getByText(running.summary)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '暂停计划' })).toBeEnabled();
    expect(runAutomationNowMock).not.toHaveBeenCalled();
    expect(setAutomationEnabledMock).not.toHaveBeenCalled();
    expect(deleteAutomationMock).not.toHaveBeenCalled();
  });

  it.each(['request', 'refresh'])('does not fabricate a stopped receipt after a stop %s failure', async (phase) => {
    const user = userEvent.setup();
    const running = { id: 'owned-run', status: 'running', summary: '本次仍未取得结束回执', output: '', startedAt: 1, stopControl: 'available' as const };
    getAutomationsMock.mockResolvedValue([scriptAutomation]);
    getAutomationRunsMock.mockResolvedValueOnce([running]);
    if (phase === 'request') stopAutomationRunMock.mockRejectedValueOnce('本次运行已结束，不能停止');
    else getAutomationRunsMock.mockRejectedValue(new Error('read failed'));
    render(<AutomationPage />);
    await openDetails();

    await user.click(await screen.findByRole('button', { name: '停止本次执行' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(phase === 'request' ? '本次运行已结束，不能停止' : '无法加载自动化任务');
    expect(screen.getByText(running.summary)).toBeInTheDocument();
    expect(screen.queryByText('已停止')).not.toBeInTheDocument();
    expect(stopAutomationRunMock).toHaveBeenCalledTimes(1);
    expect(runAutomationNowMock).not.toHaveBeenCalled();
    expect(setAutomationEnabledMock).not.toHaveBeenCalled();
  });

  it.each([scriptAutomation, maaAutomation])('shows cleaned-up cancelled $executorKind execution without claiming rollback or disabling its schedule', async (item) => {
    getAutomationsMock.mockResolvedValue([item]);
    getAutomationRunsMock.mockResolvedValue([{
      id: 'stopped-run', status: 'cancelled', summary: '本次受控运行已停止', output: '', startedAt: 1,
      stopControl: 'available',
    }]);
    render(<AutomationPage />);
    await openDetails();

    expect(await taskDetails().findByText('已停止')).toBeInTheDocument();
    expect(screen.getByText(/已发生的操作不会撤回/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '暂停计划' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '立即执行' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: '停止本次执行' })).not.toBeInTheDocument();
    expect(stopAutomationRunMock).not.toHaveBeenCalled();
    expect(setAutomationEnabledMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps the newer page after a result-link workspace request (accepted: %s)', async (accepted) => {
    let finish!: (accepted: boolean) => void;
    const opening = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    useWorkspacesStore.setState({ openWorkspace: opening });
    getDashboardMock.mockResolvedValue({ acceptedRequests: [], items: [{ ...agentAutomation, latestRun: {
      id: 'done', status: 'completed', summary: '已完成的记录', startedAt: 1,
    }, lastSkippedAt: null }] });
    render(<AutomationPage />);
    const history = within(await openDetails(agentAutomation.title));
    fireEvent.click(await history.findByRole('button', { name: '前往 项目 A 查看结果' }));
    expect(opening).toHaveBeenCalledWith('project-a');
    if (accepted) act(() => useNavigationStore.getState().setPage('knowledge'));
    await act(async () => { finish(accepted); });
    expect(useNavigationStore.getState().currentPage).toBe(accepted ? 'knowledge' : 'tasks');
    expect(runAutomationNowMock).not.toHaveBeenCalled();
  });

  it('shows receipts and schedules before the owning workspace can be verified', async () => {
    const user = userEvent.setup();
    const opening = vi.fn().mockRejectedValue(new Error('归属工作区不存在'));
    useWorkspacesStore.setState({ openWorkspace: opening });
    getWorkspacesMock.mockRejectedValueOnce(new Error('workspace list unavailable'));
    getDashboardMock.mockResolvedValue({ acceptedRequests: [], items: [
      { ...agentAutomation, latestRun: { id: 'done', status: 'completed', summary: '已完成的记录', startedAt: 1 }, lastSkippedAt: null },
      { ...maaAutomation, nextRunAt: 1_789_779_600, latestRun: null, lastSkippedAt: null },
    ] });
    render(<AutomationPage />);

    const maa = within(await openDetails(maaAutomation.title));
    expect(maa.getByText('MAA 当前任务队列 · 归属工作区暂不可用')).toBeVisible();
    expect(maa.getByText('下次执行').nextElementSibling).toHaveTextContent(/\d{2}:\d{2}$/);
    await user.click(maa.getByRole('button', { name: '关闭' }));
    const history = within(await openDetails(agentAutomation.title));
    expect(history.getByText('已完成')).toBeVisible();
    expect(history.getByText('归属工作区暂不可用')).toBeVisible();
    expect(screen.queryByText(/已删除工作区|无法加载自动化任务/)).not.toBeInTheDocument();
    await user.click(history.getByRole('button', { name: '查看结果' }));
    expect(opening.mock.calls).toEqual([['project-a']]);
    expect(await screen.findByRole('alert')).toHaveTextContent('归属工作区不存在');
    expect(useNavigationStore.getState().currentPage).toBe('tasks');

    await user.keyboard('{Escape}');
    getWorkspacesMock.mockResolvedValueOnce([]);
    await user.click(screen.getByRole('button', { name: '刷新' }));
    const unavailable = within(await openDetails(agentAutomation.title));
    expect(await unavailable.findByText('已删除工作区')).toBeVisible();
    expect(unavailable.queryByRole('button', { name: /查看结果/ })).not.toBeInTheDocument();
    expect(unavailable.queryByText('前往工作区查看结果')).not.toBeInTheDocument();
    expect(runAutomationNowMock).not.toHaveBeenCalled();
  });

  it('reconciles the exact manual receipt during a workspace outage and opens the owning conversation', async () => {
    const user = userEvent.setup();
    const opening = vi.fn().mockResolvedValue(true);
    useWorkspacesStore.setState({ openWorkspace: opening });
    const task = { ...agentAutomation, enabled: true, triggerKind: 'schedule', triggerValue: '每天 18:00' };
    getAutomationsMock.mockResolvedValue([task]);
    runAutomationNowMock.mockImplementationOnce(async (_, runId) => {
      getAutomationRunsMock.mockResolvedValue([{ id: runId, status: 'completed', summary: '本次执行已完成', output: '', startedAt: 1 }]);
      return { status: 'accepted' };
    });
    render(<AutomationPage />);
    await openDetails();

    const run = await screen.findByRole('button', { name: '立即执行' });
    getWorkspacesMock.mockRejectedValueOnce(new Error('workspace list unavailable'));
    await user.click(run);
    expect(await taskDetails().findByText('已完成')).toBeVisible();
    expect(screen.getByText('项目 A')).toBeVisible();
    expect(screen.getByRole('button', { name: '立即执行' })).toBeEnabled();
    expect(opening).not.toHaveBeenCalled();

    getWorkspacesMock.mockRejectedValueOnce(new Error('workspace list unavailable'));
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    await waitFor(() => expect(getDashboardMock).toHaveBeenLastCalledWith([]));
    expect(screen.getByText(/工作区读取失败/)).toBeVisible();
    const history = within(await openDetails(task.title));
    await user.click(history.getByRole('button', { name: '前往 项目 A 查看结果' }));
    expect(opening.mock.calls).toEqual([['project-a']]);
    expect(useNavigationStore.getState().currentPage).toBe('chat');
    expect(runAutomationNowMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the configured destination while a refresh fails and confirms it again before saving', async () => {
    const user = userEvent.setup();
    render(<AutomationPage />);
    await screen.findByText('暂无自动化任务');
    openCreation('agent');
    await user.type(screen.getByLabelText('任务名称'), '整理笔记');
    await user.type(screen.getByLabelText('任务说明'), '整理日常笔记');
    await user.selectOptions(screen.getByLabelText('结果发到'), 'project-a');
    expect(screen.getByLabelText('结果发到')).toHaveDisplayValue('项目 A');

    getWorkspacesMock.mockRejectedValueOnce(new Error('workspace list unavailable'));
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    const refresh = await screen.findByRole('button', { name: '刷新工作区' });
    expect(screen.getByRole('button', { name: '创建任务' })).toBeDisabled();
    expect(createAutomationMock).not.toHaveBeenCalled();
    expect(screen.getByLabelText('结果发到')).toBeDisabled();
    expect(screen.getByLabelText('结果发到')).toHaveValue('project-a');

    getDashboardMock.mockRejectedValueOnce(new Error('task list unavailable'));
    await user.click(refresh);
    await waitFor(() => expect(screen.getByLabelText('结果发到')).toBeEnabled());
    expect(screen.getByRole('alert')).toHaveTextContent('无法加载自动化任务');
    expect(screen.getByLabelText('结果发到')).toHaveValue('project-a');
    expect(screen.getByRole('button', { name: '创建任务' })).toBeEnabled();
    expect(createAutomationMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '创建任务' }));
    expect(createAutomationMock.mock.calls).toEqual([[expect.objectContaining({ workspaceId: 'project-a' })]]);
    expect(runAutomationNowMock).not.toHaveBeenCalled();
  });

  it('explains unknown script results without automatically retrying a paused definition', async () => {
    getAutomationsMock.mockResolvedValue([{ ...scriptAutomation, enabled: false }]);
    getAutomationRunsMock.mockResolvedValue([
      { id: 'skipped', status: 'skipped', summary: '已有运行，跳过此次调度', output: '', startedAt: 2 },
      { id: 'unknown', status: 'attention_required', summary: '上次启动后未取得可靠结束结果', output: '', startedAt: 1, stopControl: 'available' },
    ]);
    render(<AutomationPage />);
    await openDetails();

    expect(await taskDetails().findByText('结果待核对')).toBeInTheDocument();
    expect(screen.getByText('已暂停，不会自动重试')).toBeInTheDocument();
    expect(screen.getByText('请确认脚本是否已结束。')).toBeVisible();
    expect(screen.getByRole('button', { name: '重新运行' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '启用计划' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: '停止本次执行' })).not.toBeInTheDocument();
    expect(runAutomationNowMock).not.toHaveBeenCalled();
    expect(setAutomationEnabledMock).not.toHaveBeenCalled();
  });

  it.each([scriptAutomation, maaAutomation])('cancels or submits one explicitly confirmed restart for $executorKind', async item => {
    const user = userEvent.setup();
    const unknownRun = { id: 'unknown-run', status: 'attention_required', summary: '本次结果未知', startedAt: 1 };
    getDashboardMock.mockResolvedValue({ items: [{ ...item, enabled: false, latestRun: unknownRun, lastSkippedAt: null, scheduleRecoveryRunId: unknownRun.id }], acceptedRequests: [] });
    render(<AutomationPage />);
    await openDetails();

    const restart = await screen.findByRole('button', { name: '重新运行' });
    await user.click(restart);
    const modalTitle = `重新运行「${item.title}」？`;
    const dialog = screen.getByRole('alertdialog', { name: modalTitle });
    expect(dialog).toHaveTextContent(item.executorKind === 'maa' ? '之前的 MAA 队列已结束' : '之前的脚本已结束');
    expect(dialog).toHaveTextContent('确认后会立即发起一次新运行。');
    expect(runAutomationNowMock).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(restart).toHaveFocus();
    expect(runAutomationNowMock).not.toHaveBeenCalled();

    await user.click(restart);
    const confirm = within(screen.getByRole('alertdialog', { name: modalTitle })).getByRole('button', { name: '确认重新运行' });
    act(() => { fireEvent.click(confirm); fireEvent.click(confirm); });
    await waitFor(() => expect(runAutomationNowMock).toHaveBeenCalledTimes(1));
    expect(runAutomationNowMock).toHaveBeenCalledWith(item.id, expect.any(String), unknownRun.id);
    expect(restoreAutomationSchedule).not.toHaveBeenCalled();
    expect(setAutomationEnabledMock).not.toHaveBeenCalled();
  });

  it.each([
    { id: 'unknown-new', status: 'attention_required', summary: '另一轮结果未知', startedAt: 2 },
    { id: 'unknown-old', status: 'attention_required', summary: '已核对原运行', startedAt: 1, ownerReviewedAt: 2 },
  ])('rejects restart confirmation after its displayed receipt changes ($summary)', async latestRun => {
    const user = userEvent.setup();
    const unknown = { id: 'unknown-old', status: 'attention_required', summary: '本次结果未知', startedAt: 1 };
    const item = { ...scriptAutomation, enabled: false, lastSkippedAt: null };
    getDashboardMock.mockResolvedValueOnce({ items: [{ ...item, latestRun: unknown }], acceptedRequests: [] });
    render(<AutomationPage />);
    await openDetails();
    await user.click(await screen.findByRole('button', { name: '重新运行' }));
    const confirmation = within(screen.getByRole('alertdialog', { name: `重新运行「${item.title}」？` }));
    const confirm = confirmation.getByRole('button', { name: '确认重新运行' });
    expect(confirm).toBeEnabled();
    getDashboardMock.mockResolvedValue({ items: [{ ...item, latestRun }], acceptedRequests: [] });
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    expect(await confirmation.findByText(/运行状态已改变/)).toBeVisible();
    expect(confirm).toBeDisabled();
    await user.click(confirm);
    expect(runAutomationNowMock).not.toHaveBeenCalled();
  });

  it('acknowledges the exact unknown receipt and refreshes the next schedule without running it', async () => {
    const user = userEvent.setup();
    const unknownRun = { id: 'unknown', status: 'attention_required', summary: '上次启动后未取得可靠结束结果', output: '保留的输出', startedAt: 2 };
    const staleRun = { ...unknownRun, id: 'old', startedAt: 1, output: '上轮输出' };
    const item = { ...scriptAutomation, enabled: false, latestRun: unknownRun, lastSkippedAt: null, scheduleRecoveryRunId: unknownRun.id };
    getDashboardMock.mockResolvedValue({ items: [item], acceptedRequests: [] });
    setHistory([unknownRun, staleRun]);
    vi.mocked(restoreAutomationSchedule).mockImplementation(async () => {
      const reviewed = { ...unknownRun, ownerReviewedAt: 3 };
      setHistory([reviewed, staleRun]);
      getDashboardMock.mockResolvedValue({
        items: [{ ...item, enabled: true, nextRunAt: 100, latestRun: reviewed, scheduleRecoveryRunId: undefined }],
        acceptedRequests: [],
      });
    });
    render(<AutomationPage />);
    await openDetails();

    expect(await screen.findByText('已暂停，不会自动重试')).toBeVisible();
    await openHistoryFor(user);
    const receipts = within(screen.getByRole('navigation', { name: '选择运行' }));
    const [currentRun, oldRun] = receipts.getAllByRole('button');
    expect(within(currentRun).getByText('结果待核对')).toHaveClass('verify');
    expect(screen.getByRole('heading', { name: '结果待核对' })).toHaveClass('verify');
    await user.click(oldRun);
    expect(screen.getByText('上轮输出')).toBeVisible();
    expect(screen.queryByRole('button', { name: '核对状态' })).not.toBeInTheDocument();
    await user.click(currentRun);
    const recover = screen.getByRole('button', { name: '核对状态' });
    expect(recover).toBeVisible();
    expect(getHistoryMock).toHaveBeenCalled();
    await user.click(recover);
    const confirmation = within(screen.getByRole('alertdialog', { name: '恢复「现有脚本」的后续计划' }));
    expect(confirmation.getByText(/错过的执行不补跑/)).toBeVisible();
    expect(restoreAutomationSchedule).not.toHaveBeenCalled();
    await user.click(confirmation.getByRole('button', { name: '取消' }));
    expect(recover).toHaveFocus();
    expect(restoreAutomationSchedule).not.toHaveBeenCalled();
    await user.click(recover);
    await user.click(screen.getByRole('button', { name: '已核对，恢复计划' }));

    expect(restoreAutomationSchedule).toHaveBeenCalledTimes(1);
    expect(restoreAutomationSchedule).toHaveBeenCalledWith(item.id, unknownRun.id);
    expect(getHistoryMock).toHaveBeenCalled();
    const history = within(screen.getByRole('region', { name: '运行记录' }));
    expect(await history.findByText(/已核对，计划已恢复/)).toBeVisible();
    expect(history.getByRole('region', { name: '运行输出' })).toHaveTextContent('保留的输出');
    await user.click(screen.getByRole('tab', { name: '计划' }));
    expect(await screen.findByText('下次执行')).toBeVisible();
    expect(screen.getByRole('button', { name: '暂停计划' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: '恢复定时' })).not.toBeInTheDocument();
    expect(runAutomationNowMock).not.toHaveBeenCalled();
    expect(setAutomationEnabledMock).not.toHaveBeenCalled();
  });

  it('blocks recovery of a receipt that changed while confirmation was open', async () => {
    const user = userEvent.setup();
    const run = { id: 'old-unknown', status: 'attention_required', summary: '本次结果未知', startedAt: 1 };
    const item = { ...scriptAutomation, enabled: false, latestRun: run, lastSkippedAt: null, scheduleRecoveryRunId: run.id };
    getDashboardMock.mockResolvedValue({ items: [item], acceptedRequests: [] });
    render(<AutomationPage />);
    await openDetails();
    await user.click(await screen.findByRole('button', { name: '恢复定时' }));
    const confirmation = within(screen.getByRole('alertdialog', { name: '恢复「现有脚本」的后续计划' }));
    const confirm = confirmation.getByRole('button', { name: '已核对，恢复计划' });
    expect(confirm).toBeEnabled();
    getDashboardMock.mockResolvedValue({
      items: [{ ...item, latestRun: { ...run, id: 'new-unknown', startedAt: 2 }, scheduleRecoveryRunId: 'new-unknown' }],
      acceptedRequests: [],
    });
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    expect(await confirmation.findByText(/运行状态已改变/)).toBeVisible();
    expect(confirm).toBeDisabled();
    await user.click(confirm);
    expect(restoreAutomationSchedule).not.toHaveBeenCalled();
  });

  it('blocks duplicate run and delete while its own request is pending but still allows owned stop and future pause', async () => {
    const user = userEvent.setup();
    let finishRun!: () => void;
    runAutomationNowMock.mockReturnValueOnce(new Promise<ManualAutomationStart>(resolve => { finishRun = () => resolve({ status: 'accepted' }); }));
    getAutomationsMock.mockResolvedValue([scriptAutomation]);
    render(<AutomationPage />);
    await openDetails();

    await user.click(await screen.findByRole('button', { name: '立即执行' }));
    expect(taskDetails().getByText('正在确认执行状态')).toBeVisible();
    const pendingExecution = screen.getByRole('button', { name: '立即执行' });
    expect(pendingExecution).toBeDisabled();
    await user.click(pendingExecution);
    expect(runAutomationNowMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '删除 现有脚本' })).toBeDisabled();
    const running = { id: 'pending-owned-run', status: 'running', summary: '仍在执行', output: '', startedAt: 1 };
    getAutomationRunsMock.mockResolvedValue([{ ...running, stopControl: 'available' }]);
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    const stopButton = await screen.findByRole('button', { name: '停止本次执行' });
    getAutomationRunsMock.mockResolvedValue([{ ...running, stopControl: 'requested' }]);
    await user.click(stopButton);
    expect(stopAutomationRunMock).toHaveBeenCalledWith('daily-script', 'pending-owned-run');
    const stopStatus = await taskDetails().findByText('正在停止');
    expect(stopStatus).toBeVisible();
    expect(stopStatus.closest('footer')).toBeNull();
    expect(screen.queryByRole('button', { name: '停止本次执行' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '暂停计划' }));
    await waitFor(() => expect(setAutomationEnabledMock).toHaveBeenCalledWith('daily-script', false));
    expect(runAutomationNowMock).toHaveBeenCalledTimes(1);
    const [[, requestId]] = runAutomationNowMock.mock.calls;
    getAutomationRunsMock.mockResolvedValue([{ ...running, id: requestId, status: 'cancelled', summary: '本次已停止' }]);
    await act(async () => { finishRun(); });
    await waitFor(() => expect(screen.getByRole('button', { name: '立即执行' })).toBeEnabled());
  });

  it.each([
    scriptAutomation,
    maaAutomation,
    { ...agentAutomation, enabled: true },
    { ...scriptAutomation, executorKind: 'notification', triggerKind: 'once', lastRunAt: undefined },
  ])('retains an unconfirmed $executorKind request after empty or failed readback without replaying it', async (item) => {
    const user = userEvent.setup();
    getAutomationsMock.mockResolvedValue([item]);
    runAutomationNowMock.mockRejectedValueOnce('此脚本已有运行中回执，请等待结果');
    render(<AutomationPage />);
    await openDetails();

    const label = '立即执行';
    await user.click(await screen.findByRole('button', { name: label }));
    expect(await screen.findByRole('alert')).toHaveTextContent('此脚本已有运行中回执，请等待结果');
    await waitFor(() => expect(getDashboardMock).toHaveBeenCalledTimes(2));
    expect(taskDetails().getByText('执行未确认')).toBeVisible();
    expect(screen.queryByRole('button', { name: label })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: `删除 ${item.title}` })).toBeDisabled();
    expect(screen.getByRole('button', { name: '暂停计划' })).toBeEnabled();
    const priorReads = getDashboardMock.mock.calls.length;
    await user.click(screen.getByRole('button', { name: '核对状态' }));
    await waitFor(() => expect(getDashboardMock.mock.calls.length).toBeGreaterThan(priorReads));
    expect(taskDetails().getByText('执行未确认')).toBeVisible();

    getDashboardMock.mockRejectedValueOnce(new Error('readback unavailable'));
    await user.click(screen.getByRole('button', { name: '核对状态' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('无法加载自动化任务'));
    expect(taskDetails().getByText('执行未确认')).toBeVisible();
    getAutomationsMock.mockResolvedValue([{ ...item, enabled: false }]);
    await user.click(screen.getByRole('button', { name: '暂停计划' }));
    await waitFor(() => expect(setAutomationEnabledMock).toHaveBeenCalledWith(item.id, false));
    expect(screen.getByRole('button', { name: '启用计划' })).toBeDisabled();
    expect(taskDetails().getByText('执行未确认')).toBeVisible();
    expect(runAutomationNowMock).toHaveBeenCalledTimes(1);
    expect(deleteAutomationMock).not.toHaveBeenCalled();
  });

  it('refreshes already opened history after an unconfirmed request without using it as a completion receipt', async () => {
    const user = userEvent.setup();
    getAutomationsMock.mockResolvedValue([scriptAutomation]);
    setHistory([{ id: 'history-only', status: 'completed', summary: '仅历史读回的结果', output: '', startedAt: 2 }]);
    let rejectRun!: (reason: string) => void;
    runAutomationNowMock.mockReturnValueOnce(new Promise((_, reject) => { rejectRun = reject; }));
    render(<AutomationPage />);
    await openDetails();
    await user.click(await screen.findByRole('button', { name: '立即执行' }));
    await openHistoryFor(user);
    await waitFor(() => expect(getHistoryMock).toHaveBeenCalledTimes(1));
    await act(async () => { rejectRun('执行响应丢失'); });
    await waitFor(() => expect(getHistoryMock).toHaveBeenCalledTimes(2));
    await user.click(screen.getByRole('tab', { name: '计划' }));
    expect(taskDetails().getByText('执行未确认')).toBeVisible();
    expect(screen.getByRole('button', { name: /更改.*每天 18:00/ })).toBeVisible();
    expect(screen.getByRole('button', { name: '核对状态' })).toBeEnabled();
    expect(runAutomationNowMock).toHaveBeenCalledTimes(1);
  });

  it('keeps an unmatched request check alongside stopping the exact active run', async () => {
    const user = userEvent.setup();
    const activeRun: AutomationRun = { id: 'prior-running', status: 'running', summary: '另一轮正在执行', output: '', startedAt: 1, stopControl: 'available' };
    getAutomationsMock.mockResolvedValue([scriptAutomation]);
    runAutomationNowMock.mockImplementationOnce(async () => {
      getAutomationRunsMock.mockResolvedValue([activeRun]);
      setHistory([activeRun]);
      throw new Error('执行响应丢失');
    });
    render(<AutomationPage />);
    await openDetails();
    await user.click(await screen.findByRole('button', { name: '立即执行' }));
    expect(await taskDetails().findByText('执行未确认')).toBeVisible();
    const [, pendingRunId] = runAutomationNowMock.mock.calls[0];
    expect(pendingRunId).not.toBe(activeRun.id);
    const stop = screen.getByRole('button', { name: '停止本次执行' });
    expect(stop).toBeEnabled();
    const history = within(await openDetails(scriptAutomation.title));
    const check = history.getByRole('button', { name: '核对状态' });
    expect(check).toBeEnabled();
    const readsBeforeCheck = getDashboardMock.mock.calls.length;
    await user.click(check);
    await waitFor(() => expect(getDashboardMock.mock.calls.length).toBeGreaterThan(readsBeforeCheck));
    expect(getDashboardMock).toHaveBeenLastCalledWith([{ automationId: scriptAutomation.id, runId: pendingRunId }]);
    await user.click(stop);
    await waitFor(() => expect(stopAutomationRunMock).toHaveBeenCalledWith(scriptAutomation.id, activeRun.id));
    expect(stopAutomationRunMock).toHaveBeenCalledTimes(1);
    expect(runAutomationNowMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the owning Agent confirmation reachable alongside checking a different unconfirmed request', async () => {
    const user = userEvent.setup();
    const openWorkspace = vi.fn().mockResolvedValue(true);
    const item = { ...agentAutomation, triggerKind: 'schedule', triggerValue: '每天 09:00', enabled: true };
    const knownRun: AutomationRun = { id: 'earlier-agent', status: 'awaiting_confirmation', summary: '另一轮等待批准', output: '', startedAt: 1 };
    useWorkspacesStore.setState({ openWorkspace });
    getAutomationsMock.mockResolvedValue([item]);
    runAutomationNowMock.mockImplementationOnce(async () => {
      getAutomationRunsMock.mockResolvedValue([knownRun]);
      setHistory([knownRun]);
      throw new Error('执行响应丢失');
    });
    render(<AutomationPage />);
    await openDetails();
    await user.click(await screen.findByRole('button', { name: '立即执行' }));
    expect(await taskDetails().findByText('执行未确认')).toBeVisible();
    const [, pendingRunId] = runAutomationNowMock.mock.calls[0];
    expect(pendingRunId).not.toBe(knownRun.id);
    expect(screen.getByRole('button', { name: '核对状态' })).toBeEnabled();
    const history = within(await openDetails(item.title));
    const confirm = history.getByRole('button', { name: '前往 项目 A 确认' });
    expect(confirm).toHaveAccessibleDescription(/已记录的运行.*本次请求仍未确认/);
    await user.click(confirm);
    expect(openWorkspace).toHaveBeenCalledWith('project-a');
    expect(useNavigationStore.getState().currentPage).toBe('chat');
    expect(runAutomationNowMock).toHaveBeenCalledTimes(1);
  });

  it('reads back a persisted run after a dispatch error without claiming the request was never executed', async () => {
    const user = userEvent.setup();
    const completed = { id: 'new-run', status: 'completed', summary: '已保存的脚本结果', output: '', startedAt: 2 };
    getAutomationsMock.mockResolvedValue([scriptAutomation]);
    getAutomationRunsMock.mockResolvedValueOnce([]).mockResolvedValue([completed]);
    runAutomationNowMock.mockRejectedValueOnce('连接中断');
    render(<AutomationPage />);
    await openDetails();

    await user.click(await screen.findByRole('button', { name: '立即执行' }));
    expect(await screen.findByText(completed.summary)).toBeInTheDocument();
    expect(taskDetails().getByText('执行未确认')).toBeVisible();
    expect(screen.getByText('最近记录（未确认是本次）')).toBeInTheDocument();
    expect(runAutomationNowMock).toHaveBeenCalledTimes(1);
    expect(getDashboardMock).toHaveBeenCalledTimes(2);
    expect(getHistoryMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps a finalization error with its request and running receipt until terminal readback (first read fails: %s)', async (firstReadFails) => {
    const user = userEvent.setup();
    const failure = '无法确认本次结束回执和暂停状态，请先核对实际执行结果';
    getAutomationsMock.mockResolvedValue([scriptAutomation, maaAutomation]);
    let receipt!: AutomationRun;
    runAutomationNowMock.mockImplementationOnce(async (_, runId) => {
      receipt = { id: runId, status: 'running', summary: '本次执行已登记', output: '', startedAt: 2 };
      getAutomationRunsMock.mockImplementation(async id => id === scriptAutomation.id ? [receipt] : []);
      if (firstReadFails) getDashboardMock.mockRejectedValueOnce(new Error('dashboard unavailable'));
      throw new Error(failure);
    });
    render(<AutomationPage />);
    const script = within(await openDetails(scriptAutomation.title));
    await user.click(script.getByRole('button', { name: '立即执行' }));
    expect(await script.findByRole('alert')).toHaveTextContent(failure);
    if (firstReadFails) {
      expect(script.getByText('执行未确认')).toBeVisible();
    } else {
      expect(script.getByRole('button', { name: '立即执行' })).toBeDisabled();
    }
    await user.click(script.getByRole('button', { name: '关闭' }));
    const maa = within(await openDetails(maaAutomation.title));
    expect(maa.queryByText(failure, { exact: false })).not.toBeInTheDocument();
    await user.click(maa.getByRole('button', { name: '关闭' }));
    const reopened = within(await openDetails(scriptAutomation.title));
    expect(reopened.getByRole('alert')).toHaveTextContent(failure);
    receipt = { ...receipt, status: 'attention_required', summary: '本次执行结果待核对' };
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    expect(await reopened.findByText(receipt.summary)).toBeVisible();
    expect(reopened.queryByText(failure)).not.toBeInTheDocument();
    expect(runAutomationNowMock).toHaveBeenCalledTimes(1);
  });

  it('does not attribute old or newer scheduled receipts to an unconfirmed manual request', async () => {
    const user = userEvent.setup();
    const old = { id: 'previous-run', status: 'completed', summary: '上次脚本结果', output: '', startedAt: 1 };
    getAutomationsMock.mockResolvedValue([scriptAutomation]);
    getAutomationRunsMock.mockResolvedValue([old]);
    runAutomationNowMock.mockRejectedValueOnce('请求连接断开');
    render(<AutomationPage />);
    await openDetails();
    await user.click(await screen.findByRole('button', { name: '立即执行' }));
    expect(await taskDetails().findByText('执行未确认')).toBeVisible();
    expect(screen.getByText('最近记录（未确认是本次）')).toBeInTheDocument();

    getAutomationRunsMock.mockResolvedValue([{ ...old, id: 'another-old-run', startedAt: 2 }]);
    const priorReads = getDashboardMock.mock.calls.length;
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    await waitFor(() => expect(getDashboardMock.mock.calls.length).toBeGreaterThan(priorReads));
    expect(taskDetails().getByText('执行未确认')).toBeVisible();
    getAutomationRunsMock.mockResolvedValue([{ ...old, id: 'new-scheduled-run', startedAt: 3, summary: '新计划任务的结果' }]);
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    expect(await screen.findByText('新计划任务的结果')).toBeInTheDocument();
    expect(taskDetails().getByText('执行未确认')).toBeVisible();
    expect(runAutomationNowMock).toHaveBeenCalledTimes(1);
  });

  it('keeps an accepted manual request tied to its exact receipt if the first read fails', async () => {
    const user = userEvent.setup();
    const old = { id: 'older-scheduled-run', status: 'completed', summary: '旧计划结果', output: '', exitCode: 0, startedAt: 1 };
    getAutomationsMock.mockResolvedValue([scriptAutomation]);
    getAutomationRunsMock.mockResolvedValue([old]);
    render(<AutomationPage />);
    await openDetails();

    const run = await screen.findByRole('button', { name: '立即执行' });
    getDashboardMock.mockRejectedValueOnce(new Error('dashboard unavailable'));
    await user.click(run);
    expect(await screen.findByRole('alert')).toHaveTextContent('无法加载自动化任务');
    expect(await taskDetails().findByText('执行未确认')).toBeVisible();
    expect(screen.getByRole('button', { name: '删除 现有脚本' })).toBeDisabled();

    const [[automationId, runId]] = runAutomationNowMock.mock.calls;
    getAutomationRunsMock.mockResolvedValue([{ ...old, id: 'new-scheduled-run', startedAt: 2 }]);
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    await waitFor(() => expect(getDashboardMock).toHaveBeenLastCalledWith([{ automationId, runId }]));
    expect(taskDetails().getByText('执行未确认')).toBeVisible();

    getAutomationRunsMock.mockResolvedValue([{ ...old, id: runId, startedAt: 3 }]);
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    expect(await screen.findByRole('button', { name: '立即执行' })).toBeEnabled();
    expect(screen.getByText('请核对实际结果。')).toBeVisible();
    expect(runAutomationNowMock).toHaveBeenCalledTimes(1);
  });

  it('resolves a lost manual acknowledgement by exact receipt after returning to the page', async () => {
    const user = userEvent.setup();
    getAutomationsMock.mockResolvedValue([scriptAutomation]);
    runAutomationNowMock.mockRejectedValueOnce('请求连接断开');
    const first = render(<AutomationPage />);
    await openDetails();
    await user.click(await screen.findByRole('button', { name: '立即执行' }));
    expect(await taskDetails().findByText('执行未确认')).toBeVisible();
    const [[automationId, runId]] = runAutomationNowMock.mock.calls;
    first.unmount();

    render(<AutomationPage />);
    await openDetails();
    expect(await taskDetails().findByText('执行未确认')).toBeVisible();
    expect(getDashboardMock).toHaveBeenLastCalledWith([{ automationId, runId }]);
    const receipt = { status: 'completed', summary: '脚本执行完成', output: '', startedAt: 2 };
    getAutomationRunsMock.mockResolvedValue([
      { ...receipt, id: 'newer-scheduled-run', startedAt: 3 },
      { ...receipt, id: runId },
    ]);
    fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    await waitFor(() => expect(screen.getByRole('button', { name: '立即执行' })).toBeEnabled());
    expect(runAutomationNowMock).toHaveBeenCalledTimes(1);
  });

  it('shows a confirmed pre-dispatch rejection without locking the task', async () => {
    const user = userEvent.setup();
    getAutomationsMock.mockResolvedValue([scriptAutomation]);
    runAutomationNowMock.mockResolvedValueOnce({ status: 'rejected', error: '任务已不存在' });
    render(<AutomationPage />);
    await openDetails();
    await user.click(await screen.findByRole('button', { name: '立即执行' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('任务已不存在');
    expect(screen.getByRole('button', { name: '立即执行' })).toBeEnabled();
    expect(screen.queryByText('执行未确认')).not.toBeInTheDocument();
  });

  it('keeps different automation cards independently busy until their own actions settle', async () => {
    let finishFirst!: () => void;
    let finishSecond!: () => void;
    const second = { ...scriptAutomation, id: 'second-script', title: '另一脚本' };
    getAutomationsMock.mockResolvedValue([scriptAutomation, second]);
    setAutomationEnabledMock
      .mockReturnValueOnce(new Promise(resolve => { finishFirst = resolve; }))
      .mockReturnValueOnce(new Promise(resolve => { finishSecond = resolve; }));
    render(<AutomationPage />);
    const firstCard = within(await screen.findByRole('article', { name: '现有脚本' }));
    const secondCard = within(screen.getByRole('article', { name: '另一脚本' }));

    fireEvent.click(firstCard.getByRole('switch'));
    expect(firstCard.getByRole('switch')).toBeDisabled();
    expect(secondCard.getByRole('switch')).toBeEnabled();
    fireEvent.click(secondCard.getByRole('switch'));
    expect(firstCard.getByRole('switch')).toBeDisabled();
    expect(secondCard.getByRole('switch')).toBeDisabled();

    await act(async () => { finishSecond(); });
    expect(secondCard.getByRole('switch')).toBeEnabled();
    expect(firstCard.getByRole('switch')).toBeDisabled();
    await act(async () => { finishFirst(); });
    expect(firstCard.getByRole('switch')).toBeEnabled();
    expect(setAutomationEnabledMock.mock.calls).toEqual([[scriptAutomation.id, false], [second.id, false]]);
  });

  it('attributes a rejected run to its task even when the refreshed list no longer contains it', async () => {
    const user = userEvent.setup();
    getAutomationsMock.mockResolvedValue([scriptAutomation]);
    runAutomationNowMock.mockImplementationOnce(async () => {
      getAutomationsMock.mockResolvedValue([]);
      return { status: 'rejected', error: '任务已不存在' };
    });
    render(<AutomationPage />);
    await openDetails();
    await user.click(screen.getByRole('button', { name: '立即执行' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('现有脚本 · 任务已不存在');
    await user.click(screen.getByRole('button', { name: '刷新' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps late plan failures with the task that was changed and clears them on retry', async () => {
    const user = userEvent.setup();
    const other = { ...scriptAutomation, id: 'other', title: '备份文档' };
    getAutomationsMock.mockResolvedValue([scriptAutomation, other]);
    let failToggle!: (reason: Error) => void;
    setAutomationEnabledMock.mockReturnValueOnce(new Promise((_, reject) => { failToggle = reject; }));
    render(<AutomationPage />);
    const first = within(await screen.findByRole('article', { name: scriptAutomation.title }));
    await user.click(first.getByRole('switch'));
    const otherDetails = within(await openDetails(other.title));
    await act(async () => { failToggle(new Error('无法暂停当前计划')); });
    expect(otherDetails.queryByRole('alert')).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(first.getByRole('alert')).toHaveTextContent('无法暂停当前计划');
    const firstDetails = within(await openDetails(scriptAutomation.title));
    expect(firstDetails.getByRole('alert')).toHaveTextContent('无法暂停当前计划');
    await user.click(firstDetails.getByRole('button', { name: '暂停计划' }));
    await waitFor(() => expect(firstDetails.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('coalesces a burst of automation updates into one trailing read of the latest receipt', async () => {
    let finishOldLoad!: (items: typeof scriptAutomation[]) => void;
    getAutomationsMock.mockReturnValueOnce(new Promise(resolve => { finishOldLoad = resolve; }))
      .mockResolvedValue([scriptAutomation]);
    getAutomationRunsMock.mockResolvedValue([{
      id: 'done', status: 'completed', summary: '脚本已退出，退出码 0', exitCode: 0, output: '', startedAt: 2,
    }]);
    render(<AutomationPage />);

    await waitFor(() => expect(getDashboardMock).toHaveBeenCalledTimes(1));
    for (let i = 0; i < 5; i += 1) fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT));
    expect(getDashboardMock).toHaveBeenCalledTimes(1);
    await act(async () => { finishOldLoad([{ ...scriptAutomation, title: '旧版本标题' }]); });
    await openDetails(scriptAutomation.title);
    await waitFor(() => expect(screen.getByText(/退出码 0/)).toBeVisible());
    expect(getDashboardMock).toHaveBeenCalledTimes(2);
    expect(getWorkspaces).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('article', { name: '现有脚本' })).toBeInTheDocument();
    expect(screen.queryByText('旧版本标题')).not.toBeInTheDocument();
  });

  it('marks a partial MAA receipt as seen only after opening its evidence successfully', async () => {
    const receipt: AutomationRun = { id: 'partial-review', status: 'completed', startedAt: 1, summary: '', output: '',
      maaTasks: { items: [{ taskId: 3, chain: 'Award', status: 'unconfirmed' }], omitted: 0 } };
    getDashboardMock.mockResolvedValue({ acceptedRequests: [], items: [{ ...maaAutomation, latestRun: receipt, lastSkippedAt: null }] });
    vi.mocked(getAutomationRun).mockRejectedValueOnce(new Error('read failed')).mockResolvedValueOnce(receipt);
    useNavigationStore.getState().openAutomation({ workspaceId: maaAutomation.workspaceId, automationId: maaAutomation.id, showHistory: true, runId: receipt.id });
    render(<AutomationPage />);
    const key = receiptNoticeKey(maaAutomation.workspaceId, maaAutomation.id);
    const region = within(await screen.findByRole('region', { name: '本次运行' }));
    expect(await region.findByRole('alert')).toHaveTextContent('无法读取运行记录');
    expect(useReceiptNotices.getState().seen[key]).toBeUndefined();
    fireEvent.click(region.getByRole('button', { name: '重试' }));
    expect(await region.findByText('领取奖励 · 未收到结束结果')).toBeVisible();
    expect(useReceiptNotices.getState().seen[key]).toBe(receipt.id);
    expect(runAutomationNowMock).not.toHaveBeenCalled();
    expect(setAutomationEnabledMock).not.toHaveBeenCalled();
  });

  it('shows the MAA tasks that need attention in details and every recorded outcome in history', async () => {
    const receipt: AutomationRun = {
      id: 'task-result', status: 'failed', summary: 'MAA 队列已结束，部分任务失败', output: '', startedAt: 1,
      maaTasks: {
        items: [
          { taskId: 2, chain: 'Mall', status: 'failed' },
          { taskId: 3, chain: 'Award', status: 'unconfirmed' },
          { taskId: 1, chain: 'Fight', status: 'completed' },
        ],
        omitted: 1,
      },
    };
    getAutomationsMock.mockResolvedValue([maaAutomation]);
    getAutomationRunsMock.mockResolvedValue([receipt]);
    setHistory([receipt]);
    render(<AutomationPage />);

    const card = await screen.findByRole('article', { name: maaAutomation.title });
    const dialog = await openDetails(maaAutomation.title);
    expect(within(dialog).getByText('信用收支（MAA 报告失败）、领取奖励（未收到结束结果）、另有 1 项超出记录上限')).toBeVisible();
    expect(within(card).queryByText(/刷理智/)).not.toBeInTheDocument();
    await openHistoryFor(userEvent.setup(), maaAutomation.title);
    expect(getHistoryMock).toHaveBeenCalledWith(maaAutomation.id);
    const tasks = await within(dialog).findByRole('list', { name: 'MAA 任务回执' });
    expect(within(tasks).getAllByRole('listitem').map(item => item.textContent)).toEqual([
      '信用收支 · MAA 报告失败', '领取奖励 · 未收到结束结果', '刷理智 · MAA 报告完成',
    ]);
    expect(within(dialog).getByText('还有 1 项超出记录上限。')).toBeVisible();
  });

  it.each([
    ['running', '等待运行结果', 'MAA 启动已登记'],
    ['failed', 'MAA 有任务失败', 'MAA 队列已结束，部分任务失败；未自动重跑'],
    ['failed', 'MAA 执行失败', '启动前检查未通过：当前 MAA 版本不受支持'],
    ['update_pending', '等待 MAA 更新', 'MAA 有待安装的更新，本次未派发队列。请打开 MAA 完成更新并退出，下次运行将使用新版。'],
    ['attention_required', '结果待核对', 'MAA 队列结果未知'],
    ['completed', '队列已结束', 'MAA 当前队列已结束'],
  ])('presents MAA %s without equating queue status with all game goals', async (status, label, summary) => {
    getAutomationsMock.mockResolvedValue([{ ...maaAutomation, enabled: status !== 'attention_required' }]);
    getAutomationRunsMock.mockResolvedValue([
      { id: 'skip', status: 'skipped', summary: '已有运行，跳过此次调度', output: '', startedAt: 2 },
      { id: 'queue', status, summary, output: '', startedAt: 1, exitCode: null },
    ]);
    render(<AutomationPage />);
    await openDetails();
    expect(await taskDetails().findByText(label)).toBeInTheDocument();
    if (status !== 'completed') expect(taskDetails().getByText(summary)).toBeInTheDocument();
    expect(screen.getByText('MAA 当前任务队列 · 项目 A')).toBeInTheDocument();
    expect(getHistoryMock).not.toHaveBeenCalled();
    if (status === 'running') {
      expect(screen.getByRole('button', { name: '立即执行' })).toBeDisabled();
      expect(screen.getByRole('button', { name: '删除 MAA 日常队列' })).toBeDisabled();
      expect(screen.getByRole('button', { name: '暂停计划' })).toBeEnabled();
      } else if (status === 'attention_required') {
      expect(screen.getByRole('button', { name: '重新运行' })).toBeEnabled();
      expect(screen.getByRole('button', { name: '启用计划' })).toBeDisabled();
      expect(screen.getByText('后续定时')).toBeInTheDocument();
      expect(screen.getByText('已暂停，不会自动重试')).toBeInTheDocument();
      expect(screen.getByText(/请确认 MAA 队列是否已结束/)).toBeVisible();
    } else if (status === 'failed') {
      expect(screen.getByRole('button', { name: /更改.*每天 18:00/ })).toBeVisible();
      expect(screen.queryByText('已暂停，不会自动重试')).not.toBeInTheDocument();
      expect(screen.getByText(label === 'MAA 有任务失败' ? '请到 MAA 查看失败项。' : '请查看本次运行记录。')).toBeVisible();
    } else if (status === 'update_pending') {
      expect(screen.getByRole('button', { name: '暂停计划' })).toBeEnabled();
      expect(screen.queryByText('结果待核对')).not.toBeInTheDocument();
      expect(screen.queryByText('MAA 有任务失败')).not.toBeInTheDocument();
    } else if (status === 'completed') {
      expect(screen.getByRole('tab', { name: '运行记录' })).toBeVisible();
      expect(screen.getByText('请到 MAA 核对游戏结果。')).toBeVisible();
    }
    if (status === 'update_pending' || status === 'failed' || status === 'attention_required') {
      const card = within(screen.getByRole('dialog'));
      const recorded = within(card.getByRole('region', { name: '运行状态' }));
      expect(recorded.getByText('最近记录')).toBeVisible();
      expect(recorded.getByText(formatScheduleTime(1), { selector: 'time' })).toBeVisible();
      expect(recorded.queryByText('本次运行')).not.toBeInTheDocument();
      expect(getHistoryMock).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: status === 'attention_required' ? '重新运行' : '立即执行' })).not.toHaveClass('automation-action-primary');
      expect(setAutomationEnabledMock).not.toHaveBeenCalled();
    }
    expect(runAutomationNowMock).not.toHaveBeenCalled();
  });
});
