import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createAutomation, createMaaAutomation, deleteAutomation, getAutomationDashboard, restoreAutomationSchedule, runAutomationNow, setAutomationEnabled, stopAutomationRun, updateAutomationDailyTime, type Automation, type AutomationDashboardItem, type AutomationNotificationStatus, type AutomationRunRequest, type AutomationRunSummary } from '$lib/commands/automation';
import { getDesktopTrustedApps, type TrustedDesktopApp } from '$lib/commands/desktop';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { getAutostart, setAutostart } from '$lib/commands/settings';
import { getWorkspaces, type Workspace } from '$lib/commands/workspace';
import { useNavigationStore } from '$stores/navigation';
import { useMessagesStore } from '$stores/messages';
import { useWorkspacesStore } from '$stores/workspaces';
import { subscribeAutomationUpdates } from '$lib/automation-events';
import { automationExitCode, automationOutcome, delayedReminderPlannedAt, shouldPrioritizeMissedSlot } from '$lib/automation-outcome';
import { createProjectionRefresh } from '$lib/projection-refresh';
import { formatScheduleTime, normalizeDailySchedule, previewNextDailyRun } from './dailySchedule';
import { AutomationHistory } from './AutomationHistory';
import { AutomationTimePicker } from './AutomationTimePicker';
import { ConfirmDialog } from '../common/ConfirmDialog';
import { Button, Dialog, RadioChoices } from '../../ui';
import './AutomationPage.css';

const formatTime = formatScheduleTime;
const nextTrigger = (item: Automation) => !item.enabled ? '已暂停' : item.triggerKind === 'startup' ? '下次 Windows 登录' : formatTime(item.nextRunAt);

const SCRIPT_PERMISSION_SUMMARY = '仅执行已配置的本地脚本；输出和退出码会保存在运行记录中。';
const SCRIPT_LIFECYCLE_NOTICE = '脚本结束或超时会回收其自有进程树并保留日志，不影响原先打开的软件。GUI 辅助工具需要明确的任务控制接口；仅启动软件后退出的脚本不代表其中任务已执行。';
const DASHBOARD_LOAD_ERROR = '无法加载自动化任务。请稍后重试。';
const resultNotificationText: Record<AutomationNotificationStatus, string> = {
  requested: '已请求结果通知，送达未知。',
  muted: '结果通知已关闭。',
  unavailable: '无法请求结果通知。',
  unconfirmed: '结果通知请求未确认。',
};
const executorOptions = [{ value: 'agent', label: '交给 AngelBot' }, { value: 'script', label: '运行本地脚本' }, { value: 'maa', label: '明日方舟日常（MAA）' }] as const;
const triggerOptions = [{ value: 'schedule', label: '每天定时' }, { value: 'startup', label: '登录 Windows 时' }] as const;
const maaDefaultTitle = '明日方舟日常';
const canLaunchMaa = (app: TrustedDesktopApp) => app.enabled && app.capabilities.includes('launch');
const errorMessage = (cause: unknown, fallback: string) =>
  cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : fallback;

const pendingRunsKey = 'angelbot.automation.pending-runs';
const pendingRunsChanged = 'angelbot:automation-pending-runs-changed';
const maxPendingRuns = 100;
const sameRequest = (a: AutomationRunRequest, b: AutomationRunRequest) =>
  a.automationId === b.automationId && a.runId === b.runId;
let pendingRunsValue = '';
let pendingRuns: AutomationRunRequest[] = [];
let pendingRunsStorageUnavailable = false;

function getPendingRuns() {
  if (pendingRunsStorageUnavailable) return pendingRuns;
  try {
    const value = sessionStorage.getItem(pendingRunsKey) ?? '';
    if (value !== pendingRunsValue) {
      const parsed: unknown = value ? JSON.parse(value) : [];
      pendingRuns = Array.isArray(parsed) ? parsed.filter((item): item is AutomationRunRequest =>
        typeof item?.automationId === 'string' && typeof item?.runId === 'string').slice(0, maxPendingRuns) : [];
      pendingRunsValue = value;
    }
  } catch { pendingRunsStorageUnavailable = true; }
  return pendingRuns;
}

function updatePendingRuns(requests: AutomationRunRequest[]) {
  pendingRuns = requests;
  pendingRunsValue = JSON.stringify(requests);
  try { sessionStorage.setItem(pendingRunsKey, pendingRunsValue); } catch { pendingRunsStorageUnavailable = true; }
  window.dispatchEvent(new Event(pendingRunsChanged));
}

function subscribePendingRuns(listener: () => void) {
  window.addEventListener(pendingRunsChanged, listener);
  return () => window.removeEventListener(pendingRunsChanged, listener);
}

type AutomationStatusPresentation = {
  label: string;
  scheduleLabel: string;
  scheduleValue: string;
  state?: ReturnType<typeof automationOutcome>['state'];
  workspaceAction?: ReturnType<typeof automationOutcome>['workspaceAction'];
  notice?: string;
};

type AutomationCardPanel = { kind: 'history' | 'delete' } | { kind: 'recover'; runId: string };
type AutomationCardDialog = AutomationCardPanel & Pick<Automation, 'workspaceId'> & { automationId: string };

function statusPresentation(item: Automation, latestRun: AutomationRunSummary | null, canOpenWorkspace: boolean): AutomationStatusPresentation {
  const isReminder = item.executorKind === 'notification';
  if (latestRun) {
    const outcome = automationOutcome(item.executorKind, latestRun);
    const local = item.executorKind === 'script' || item.executorKind === 'maa';
    let schedule = { scheduleLabel: '下次执行', scheduleValue: nextTrigger(item) };
    if (local && latestRun.status === 'attention_required' && latestRun.ownerReviewedAt == null && !item.enabled) {
      schedule = { scheduleLabel: '后续定时', scheduleValue: '已暂停，不会自动重试' };
    } else if (isReminder && latestRun.status === 'completed') {
      schedule = { scheduleLabel: '提醒触发时间', scheduleValue: formatTime(latestRun.startedAt) };
    } else if (isReminder || item.triggerKind === 'once') {
      schedule = { scheduleLabel: '本次状态', scheduleValue: canOpenWorkspace && outcome.workspaceAction ? `前往工作区${outcome.workspaceAction}` : outcome.label };
    }
    return {
      label: outcome.label, ...schedule, notice: outcome.guidance, workspaceAction: outcome.workspaceAction,
      state: outcome.state,
    };
  }
  const reminderTriggered = isReminder && !item.enabled && item.lastRunAt != null;
  const reminderCancelled = isReminder && !item.enabled && item.lastRunAt == null;
  return {
    label: item.enabled ? (isReminder ? '待提醒' : '已启用') : reminderTriggered ? '提醒已触发' : reminderCancelled ? '已取消' : '已暂停',
    scheduleLabel: isReminder ? '提醒时间' : '下次执行',
    scheduleValue: reminderTriggered ? formatTime(item.lastRunAt) : item.enabled ? nextTrigger(item) : reminderCancelled ? '已取消' : '已暂停',
    notice: reminderTriggered ? 'Windows 通知送达情况未知。' : undefined,
  };
}

export function AutomationPage() {
  const [items, setItems] = useState<AutomationDashboardItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [workspaceList, setWorkspaceList] = useState<{ items: Workspace[]; status: 'loading' | 'ready' | 'unavailable' }>({ items: [], status: 'loading' });
  const { items: workspaces, status: workspaceStatus } = workspaceList;
  const workspacesReady = workspaceStatus === 'ready';
  const [title, setTitle] = useState('');
  const [triggerValue, setTriggerValue] = useState('09:00');
  const [triggerKind, setTriggerKind] = useState<'schedule' | 'startup'>('schedule');
  const [executorKind, setExecutorKind] = useState<(typeof executorOptions)[number]['value']>('agent');
  const [prompt, setPrompt] = useState('');
  const [workspaceId, setWorkspaceId] = useState(useWorkspacesStore.getState().activeWorkspaceId || '');
  const [autostart, setAutostartReady] = useState<boolean | null>(null);
  const [changingAutostart, setChangingAutostart] = useState(false);
  const autostartInFlight = useRef(false);
  const [scriptPath, setScriptPath] = useState('');
  const [scriptArgs, setScriptArgs] = useState('');
  const [workingDir, setWorkingDir] = useState('');
  const [maaApps, setMaaApps] = useState<TrustedDesktopApp[] | 'error' | null>(null);
  const [maaAppId, setMaaAppId] = useState('');
  const [launchEmulator, setLaunchEmulator] = useState(false);
  const [maaRevision, setMaaRevision] = useState(0);
  const [timeoutSeconds, setTimeoutSeconds] = useState('300');
  const [review, setReview] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [scriptDialog, setScriptDialog] = useState<'options' | 'instructions' | null>(null);
  const [cardDialog, setCardDialog] = useState<AutomationCardDialog | null>(null);
  const [confirmationError, setConfirmationError] = useState<string | null>(null);
  const [startupRevision, setStartupRevision] = useState(0);
  const [pickingPath, setPickingPath] = useState(false);
  const pickerInFlight = useRef(false);
  const createInFlight = useRef(false);
  const [saving, setSaving] = useState(false);
  const actionRequestsInFlight = useRef(new Set<string>());
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  // Only requests owned by this page; persisted receipts remain authoritative.
  const [pendingRunIds, setPendingRunIds] = useState<string[]>([]);
  const runRequestsInFlight = useRef(new Set<string>());
  const unconfirmedRequests = useSyncExternalStore(subscribePendingRuns, getPendingRuns);
  const [actionError, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const error = actionError ?? loadError;
  const setPage = useNavigationStore((state) => state.setPage);
  const target = useNavigationStore((state) => state.automationTarget);
  const openWorkspace = useWorkspacesStore((state) => state.openWorkspace);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const targetCard = useRef<HTMLElement>(null);
  const focusedTarget = useRef<typeof target>(null);
  const pageTop = useRef<HTMLElement>(null);
  const stepTitle = useRef<HTMLHeadingElement>(null);
  const targetItem = target && items.find(item => item.id === target.automationId && item.workspaceId === target.workspaceId);

  useEffect(() => {
    if (!createOpen) {
      setScriptDialog(null);
      return;
    }
    pageTop.current?.scrollIntoView?.({ block: 'start' });
    stepTitle.current?.focus({ preventScroll: true });
  }, [createOpen, review]);

  useEffect(() => {
    if (!target || !targetItem || focusedTarget.current === target) return;
    if (createOpen) {
      if (!saving && !pickingPath && !changingAutostart) { setCreateOpen(false); setReview(false); }
      return;
    }
    if (!targetCard.current) return;
    targetCard.current?.scrollIntoView?.({ block: 'nearest', behavior: 'auto' });
    targetCard.current?.focus({ preventScroll: true });
    focusedTarget.current = target;
    setCardDialog(target.showHistory ? { kind: 'history', automationId: target.automationId, workspaceId: target.workspaceId } : null);
  }, [target, targetItem, createOpen, saving, pickingPath, changingAutostart]);

  const [reads] = useState(() => createProjectionRefresh({
    read: (_: null) => {
      // Wait for both branches even on failure, so the trailing refresh cannot
      // start a second copy of an IPC read that is still in flight.
      return Promise.allSettled([
        getAutomationDashboard(getPendingRuns()), getWorkspaces(),
      ]);
    },
    onSuccess: (_, [dashboard, availableWorkspaces]) => {
      if (availableWorkspaces.status === 'fulfilled') {
        setWorkspaceList({ items: availableWorkspaces.value, status: 'ready' });
      } else {
        setWorkspaceList(current => ({ ...current, status: 'unavailable' }));
      }
      if (dashboard.status === 'rejected') {
        setLoadError(DASHBOARD_LOAD_ERROR);
        return;
      }
      const automations = dashboard.value;
      setLoadError(null);
      setItems(automations.items);
      setCardDialog(current => current && automations.items.some(item => item.id === current.automationId && item.workspaceId === current.workspaceId) ? current : null);
      const pending = getPendingRuns();
      const unresolved = pending.filter(request => !automations.acceptedRequests.some(receipt => sameRequest(request, receipt)));
      if (pending.length !== unresolved.length) updatePendingRuns(unresolved);
      setLoaded(true);
    },
    onError: () => setLoadError(DASHBOARD_LOAD_ERROR),
  }));
  const load = () => reads.request(null);

  useEffect(() => {
    const refresh = () => { void reads.request(null); };
    const refreshVisible = () => { if (document.visibilityState !== 'hidden') refresh(); };
    refresh();
    const unsubscribe = subscribeAutomationUpdates(refresh);
    window.addEventListener('focus', refreshVisible);
    document.addEventListener('visibilitychange', refreshVisible);
    return () => {
      reads.invalidate();
      unsubscribe();
      window.removeEventListener('focus', refreshVisible);
      document.removeEventListener('visibilitychange', refreshVisible);
    };
  }, [reads]);

  const hasActiveRun = pendingRunIds.length > 0 || items
    .some(item => item.latestRun?.status === 'queued' || item.latestRun?.status === 'running');
  useEffect(() => {
    if (!hasActiveRun) return undefined;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden' && !reads.isPending()) void reads.request(null);
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [hasActiveRun, reads]);

  const invalidateReview = () => { setReview(false); };
  const startInConversation = () => {
    const { activeWorkspaceId, workspaces: availableWorkspaces } = useWorkspacesStore.getState();
    const sessionId = availableWorkspaces.find(workspace => workspace.id === activeWorkspaceId)?.activeSessionId;
    if (sessionId) {
      const messages = useMessagesStore.getState();
      messages.activateInput(sessionId);
      if (!useMessagesStore.getState().input.trim()) messages.setInput('帮我设一个提醒：');
    }
    setPage('chat');
  };
  const isMaa = executorKind === 'maa';
  const triggerLabel = triggerKind === 'startup' ? '下次登录 Windows 时触发' : normalizeDailySchedule(triggerValue) || '请选择时间';
  const nextDailyRun = review && triggerKind === 'schedule' ? previewNextDailyRun(triggerValue) : null;
  const selectedWorkspace = workspaces.find(workspace => workspace.id === workspaceId);
  const canUseDestination = workspacesReady && !!selectedWorkspace;
  const canPreview = !!title.trim() && (triggerKind !== 'startup' || autostart === true)
    && (executorKind === 'script' ? !!scriptPath.trim() : !!prompt.trim() && canUseDestination);
  const maaCandidates = Array.isArray(maaApps) ? maaApps : [];
  const canSaveMaa = canUseDestination && maaCandidates.some(app => app.id === maaAppId && canLaunchMaa(app));

  useEffect(() => {
    if (!createOpen || !isMaa) return;
    let active = true;
    setMaaApps(null);
    void getDesktopTrustedApps().then(apps => {
      if (active) setMaaApps(apps.filter(app => app.executablePath.split(/[\\/]/).pop()?.toLowerCase() === 'maa.exe'));
    }).catch(() => { if (active) setMaaApps('error'); });
    return () => { active = false; };
  }, [createOpen, isMaa, maaRevision]);

  useEffect(() => {
    if (!createOpen || isMaa || triggerKind !== 'startup') return;
    let active = true;
    setAutostartReady(null);
    void getAutostart().then(value => { if (active) setAutostartReady(value); })
      .catch(cause => { if (active) setError(errorMessage(cause, '无法读取开机启动状态，请重试。')); });
    return () => { active = false; };
  }, [createOpen, isMaa, triggerKind, startupRevision]);

  const changeAutostart = async (enabled: boolean) => {
    if (autostartInFlight.current) return;
    autostartInFlight.current = true;
    setChangingAutostart(true);
    setError(null);
    invalidateReview();
    try {
      await setAutostart(enabled);
      setAutostartReady(enabled);
    } catch (cause) {
      setError(errorMessage(cause, '无法更改开机启动设置。'));
    } finally { autostartInFlight.current = false; setChangingAutostart(false); }
  };

  const choosePath = async (directory: boolean) => {
    if (pickerInFlight.current) return;
    pickerInFlight.current = true;
    setPickingPath(true);
    setError(null);
    try {
      const selected = await openDialog({
        directory, multiple: false, defaultPath: (directory ? workingDir.trim() : scriptPath.trim()) || undefined,
        title: directory ? '选择脚本工作目录' : '选择自动化脚本',
        ...(directory ? {} : { filters: [{ name: '本地脚本', extensions: ['py', 'js', 'mjs', 'cjs', 'ps1', 'bat', 'cmd'] }] }),
      });
      if (typeof selected !== 'string') return;
      if (directory) setWorkingDir(selected);
      else setScriptPath(selected);
      invalidateReview();
    } catch (cause) {
      setError(errorMessage(cause, '无法选择路径，请重试。'));
    } finally {
      pickerInFlight.current = false;
      setPickingPath(false);
    }
  };

  const create = async () => {
    if (createInFlight.current || (isMaa ? !canSaveMaa : !canPreview || !review)) return;
    const dailyTriggerValue = !isMaa && triggerKind === 'startup' ? '登录 Windows 后' : normalizeDailySchedule(triggerValue);
    if (!dailyTriggerValue) {
      setError('请选择有效的每日执行时间。');
      return;
    }
    const args = scriptArgs.split(/\r\n|\r|\n/).filter(arg => arg.length > 0);
    const timeout = executorKind === 'agent' ? 300 : Number(timeoutSeconds);
    if (!isMaa && (!Number.isInteger(timeout) || timeout < 10 || timeout > 3600)) {
      setError('超时时间必须是 10 到 3600 秒之间的整数。');
      return;
    }
    createInFlight.current = true;
    setSaving(true);
    setError(null);
    try {
      if (isMaa) {
        const saved = await createMaaAutomation({ title: title.trim() || maaDefaultTitle,
          triggerValue: dailyTriggerValue, workspaceId, appId: maaAppId, launchEmulator });
        setItems(previous => previous.some(item => item.id === saved.id) ? previous
          : [...previous, { ...saved, latestRun: null, lastSkippedAt: null }]);
        setLoaded(true);
        setMaaAppId(''); setLaunchEmulator(false);
      } else await createAutomation({
        title: title.trim(), prompt: executorKind === 'agent' ? prompt.trim() : '', triggerKind, triggerValue: dailyTriggerValue,
        permissionSummary: executorKind === 'script' ? SCRIPT_PERMISSION_SUMMARY : '由归属空间的主 Agent 处理，沿用该空间现有权限和风险确认。',
        executorKind, workspaceId: executorKind === 'agent' ? workspaceId : undefined,
        scriptPath: executorKind === 'script' ? scriptPath.trim() : undefined, scriptArgs: executorKind === 'script' ? args : [],
        workingDir: executorKind === 'script' ? workingDir.trim() || undefined : undefined, timeoutSeconds: timeout,
      });
      setScriptPath(''); setScriptArgs(''); setWorkingDir('');
      setCreateOpen(false);
      setTitle(''); setPrompt(''); invalidateReview();
      await load();
    } catch (cause) {
      setError(errorMessage(cause, '无法创建自动化任务。'));
    } finally {
      createInFlight.current = false;
      setSaving(false);
    }
  };

  const perform = async (id: string, action: () => Promise<void>, showError = setError) => {
    const active = actionRequestsInFlight.current;
    if (active.has(id)) return false;
    active.add(id);
    setBusyIds(new Set(active));
    showError(null);
    try {
      await action();
      await load();
      return true;
    } catch (cause) {
      showError(errorMessage(cause, '自动化操作失败，请重试。'));
      return false;
    } finally {
      active.delete(id);
      setBusyIds(new Set(active));
    }
  };

  const confirmCardAction = async (dialog: AutomationCardDialog, action: () => Promise<void>) => {
    setError(null);
    if (!await perform(dialog.automationId, action, setConfirmationError)) return;
    setCardDialog(current => current === dialog ? null : current);
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) refreshButton.current?.focus({ preventScroll: true });
    });
  };

  const runNow = async (id: string) => {
    const pending = getPendingRuns();
    if (actionRequestsInFlight.current.has(id) || runRequestsInFlight.current.has(id)
      || pending.some(request => request.automationId === id)) return;
    if (pending.length >= maxPendingRuns) {
      setError('待核对的自动化运行过多，请先刷新运行记录。');
      return;
    }
    setError(null);
    const request = { automationId: id, runId: crypto.randomUUID() };
    runRequestsInFlight.current.add(id);
    setPendingRunIds(current => [...current, id]);
    updatePendingRuns([...pending, request]);
    try {
      const result = await runAutomationNow(id, request.runId);
      if (result.status === 'rejected') {
        updatePendingRuns(getPendingRuns().filter(candidate => !sameRequest(request, candidate)));
      }
      await load();
      if (result.status === 'rejected') setError(result.error);
    } catch (cause) {
      await load();
      if (getPendingRuns().some(candidate => sameRequest(request, candidate))) {
        setError(errorMessage(cause, '执行请求未收到确认，请刷新查看运行记录。'));
      }
    } finally {
      runRequestsInFlight.current.delete(id);
      setPendingRunIds(current => current.filter(candidate => candidate !== id));
    }
  };

  const openOwningWorkspace = async (workspaceId: string) => {
    const navigation = useNavigationStore.getState();
    try {
      const accepted = await openWorkspace(workspaceId);
      if (!accepted || navigation !== useNavigationStore.getState()) return;
      setPage('chat');
    } catch (cause) {
      setError(errorMessage(cause, '无法打开归属工作区。'));
    }
  };

  return (
    <main ref={pageTop} className={`automation-page${createOpen ? ' automation-page--editing' : ''}`} aria-label="自动化">
      <header className="automation-header">
        <h1 id="automation-page-title" ref={createOpen && !review ? stepTitle : undefined} tabIndex={createOpen && !review ? -1 : undefined}>{createOpen ? '添加自动化' : '自动化'}</h1>
        <div className="automation-header-actions">
          {!createOpen && <button type="button" className="secondary" onClick={startInConversation}>在对话里交代</button>}
          <button type="button" className={`automation-create-toggle${createOpen ? ' secondary' : ''}`} disabled={saving || pickingPath || changingAutostart} aria-expanded={createOpen} onClick={() => { setCreateOpen(open => !open); setError(null); invalidateReview(); }}>{createOpen ? '返回任务' : '添加自动化'}</button>
        </div>
      </header>
      {workspaceStatus === 'unavailable' && (!createOpen || executorKind !== 'script') && <div className="automation-error">
        <span role="status">{createOpen ? '无法读取工作区，请刷新后继续配置归属。' : '无法读取工作区。已显示的工作区名称可能过期，请刷新后核对归属。'}</span>
        {createOpen && <> <button type="button" className="secondary" onClick={() => void load()}>刷新工作区</button></>}
      </div>}
      {createOpen && !review && <section className="automation-create-card" aria-labelledby="automation-page-title">
        <fieldset className="automation-form automation-script-form" aria-label="自动化配置" disabled={saving || pickingPath || changingAutostart}>
          <section className="automation-config-section" aria-labelledby="automation-executor-title">
            <h2 id="automation-executor-title">要做什么</h2>
            <div className="automation-config-fields">
              {executorKind === 'agent' && <label className="automation-config-full">任务说明<textarea rows={2} value={prompt} onChange={e => { setPrompt(e.target.value); invalidateReview(); }} placeholder="例如：整理明天的安排，给我一份简短清单" /></label>}
              <label>{isMaa ? '任务名称（选填）' : '任务名称'}<input value={title} onChange={e => { setTitle(e.target.value); invalidateReview(); }} placeholder={isMaa ? maaDefaultTitle : executorKind === 'agent' ? '例如：明日安排' : '例如：整理下载目录'} /></label>
              <div className="automation-choice-field"><span>执行方式</span>
                <RadioChoices label="执行方式" value={executorKind} options={executorOptions}
                  onChange={value => { setExecutorKind(value); setError(null); invalidateReview(); }} />
              </div>
            </div>
          </section>
          <section className="automation-config-section" aria-labelledby="automation-trigger-title">
            <h2 id="automation-trigger-title">什么时候</h2>
            <div className="automation-config-fields">
              {!isMaa && <div className="automation-choice-field"><span>触发方式</span>
                <RadioChoices label="触发方式" value={triggerKind} options={triggerOptions}
                  onChange={value => { setTriggerKind(value); invalidateReview(); }} />
              </div>}
              {isMaa || triggerKind === 'schedule'
                ? <AutomationTimePicker value={triggerValue} skipIfLate={executorKind === 'script' || executorKind === 'maa'} onChange={value => { setTriggerValue(value); invalidateReview(); }} />
                : <div className="automation-startup-setting"><strong>AngelBot 开机启动</strong><p>不预先运行任务；暂停任务不关闭自启。</p><button type="button" className="secondary" disabled={autostart === null || changingAutostart} onClick={() => void changeAutostart(!autostart)}>{changingAutostart ? '正在设置…' : autostart ? '关闭 AngelBot 开机启动' : autostart === null ? '正在读取…' : '启用 AngelBot 开机启动'}</button>{autostart === null && <button type="button" className="secondary" onClick={() => setStartupRevision(value => value + 1)}>重新读取启动状态</button>}<small>{autostart ? '下次登录触发，手动重开不触发。' : '启用后即可保存开机任务。'}</small></div>}
            </div>
          </section>
          {isMaa && <section className="automation-config-section" aria-labelledby="automation-maa-title">
            <h2 id="automation-maa-title">MAA 队列</h2>
            <div className="automation-config-fields">
              <label>可信 MAA<select value={maaAppId} disabled={!maaCandidates.some(canLaunchMaa)} onChange={event => { setMaaAppId(event.target.value); setError(null); }}>
                <option value="">选择可信应用</option>
                {maaCandidates.map(app => <option key={app.id} value={app.id} disabled={!canLaunchMaa(app)}>
                  {app.displayName}{!app.enabled ? '（已停用）' : !canLaunchMaa(app) ? '（未授予打开应用权限）' : ''}
                </option>)}
              </select></label>
              <label>归属空间<select value={selectedWorkspace?.id ?? ''} disabled={!workspacesReady} onChange={event => { setWorkspaceId(event.target.value); setError(null); }}>
                <option value="">选择日常或项目</option>
                {workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
              </select></label>
              {maaApps === null ? <p className="automation-config-full automation-maa-note" role="status">正在读取可信应用…</p>
                : !maaCandidates.some(canLaunchMaa) && <div className="automation-config-full automation-maa-unavailable">
                  <p className="automation-maa-note" role="status">{maaApps === 'error' ? '无法读取可信应用，请重新读取。'
                    : maaCandidates.length ? '可信列表中的 MAA 已停用或未授予打开应用权限。' : '尚未添加可信的 MAA.exe。'}</p>
                  {maaApps !== 'error' && <button type="button" className="secondary" onClick={() => window.dispatchEvent(new CustomEvent('open-settings', { detail: 'desktopControl' }))}>管理可信应用</button>}
                  <button type="button" className="secondary" onClick={() => setMaaRevision(value => value + 1)}>重新读取可信应用</button>
                </div>}
              <label className="automation-config-full automation-maa-checkbox"><input type="checkbox" checked={launchEmulator} onChange={event => setLaunchEmulator(event.target.checked)} />按需启动 MAA 已配置的模拟器</label>
              <p className="automation-config-full automation-maa-note">到点时，AngelBot 需保持运行。日程运行 MAA 当时勾选的任务队列，不改动勾选设置，也不需要连接模型。保存不会立即启动 MAA 或游戏。</p>
            </div>
          </section>}
          {executorKind === 'script' ? <>
          <section className="automation-config-section" aria-labelledby="automation-script-title">
            <h2 id="automation-script-title">脚本与参数</h2>
            <div className="automation-config-fields automation-config-fields--stacked">
              <div className="automation-path-field"><label htmlFor="automation-script-path">脚本路径</label><div className="automation-path-input"><input id="automation-script-path" value={scriptPath} onChange={e => { setScriptPath(e.target.value); invalidateReview(); }} placeholder="选择脚本或输入完整路径" /><button type="button" disabled={pickingPath || saving} onClick={() => void choosePath(false)}>选择脚本</button></div>
                <small>保存副本运行，原文件不变。</small>
              </div>
            </div>
          </section>
          <div className="automation-config-options">
            <small>{scriptArgs.trim() ? '已填写参数' : '参数可选'} · {workingDir.trim() ? '自定义工作目录' : '副本目录'} · {timeoutSeconds || '—'} 秒超时</small>
            <button type="button" className="secondary" aria-haspopup="dialog" onClick={() => setScriptDialog('options')}>运行选项</button>
            <button type="button" className="secondary" aria-haspopup="dialog" onClick={() => setScriptDialog('instructions')}>脚本使用说明</button>
          </div>
          </> : null}
          <div className="automation-form-actions automation-config-footer">
            {executorKind === 'agent' && <div className="automation-destination">
              <label htmlFor="automation-destination">结果发到</label>
              <select id="automation-destination" value={selectedWorkspace?.id ?? ''} disabled={!workspacesReady} onChange={e => { setWorkspaceId(e.target.value); invalidateReview(); }}>
                <option value="">选择日常或项目</option>
                {workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
              </select>
            </div>}
            {isMaa ? <button type="button" disabled={!canSaveMaa || saving} onClick={() => void create()}>{saving ? '保存中…' : '保存 MAA 日程'}</button>
            : <button type="button" disabled={!canPreview || saving || pickingPath} onClick={() => {
              if (triggerKind === 'schedule' && !normalizeDailySchedule(triggerValue)) return setError('请选择有效的每日执行时间。');
              const timeout = executorKind === 'agent' ? 300 : Number(timeoutSeconds);
              if (!Number.isInteger(timeout) || timeout < 10 || timeout > 3600) return setError('超时时间必须是 10 到 3600 秒之间的整数。');
              setError(null); setReview(true);
            }}>预览规则</button>}
          </div>
        </fieldset>
        <Dialog open={scriptDialog !== null} title={scriptDialog === 'options' ? '运行选项' : '脚本使用说明'}
          onClose={() => { if (!pickingPath) setScriptDialog(null); }}>
          {scriptDialog === 'options' ? (
            <fieldset className="automation-form automation-script-form automation-script-options-form" aria-label="脚本运行选项" disabled={pickingPath || saving}>
              <label>参数（每行一个）<textarea value={scriptArgs} onChange={e => { setScriptArgs(e.target.value); invalidateReview(); }} rows={3} placeholder={'--profile\nC:\\Tools\\daily.json'} /></label>
              <div className="automation-path-field">
                <label htmlFor="automation-working-dir">脚本工作目录（可选）</label>
                <div className="automation-path-input">
                  <input id="automation-working-dir" value={workingDir} onChange={e => { setWorkingDir(e.target.value); invalidateReview(); }} placeholder="默认使用副本目录" />
                  <Button onClick={() => void choosePath(true)}>选择目录</Button>
                </div>
              </div>
              <label>超时（秒）<input inputMode="numeric" value={timeoutSeconds} onChange={e => { setTimeoutSeconds(e.target.value); invalidateReview(); }} /><small>10–3600 秒。</small></label>
              {error && <p className="automation-error" role="alert">{error}</p>}
            </fieldset>
          ) : (
            <>
              <p className="automation-script-guidance">支持 Python、Node.js、PowerShell 和批处理。只导入可信脚本。单个脚本保存在 AngelBot 的 automation-scripts 目录；不包含配置和模块，源文件更新不会自动同步。选择启动目录不会复制该目录的内容。</p>
              <p className="automation-script-guidance">参数每行一个，空行忽略，无需额外加引号。批处理（.bat/.cmd）不接受引号或 shell 元字符。</p>
              <p className="automation-script-guidance">脚本按计划运行，不逐次确认，也不继承模型密钥。退出码不保证外部业务完成。暂停仅影响后续调度，不会停止已启动的脚本。{SCRIPT_LIFECYCLE_NOTICE}</p>
            </>
          )}
          <div className="automation-form-actions"><Button variant="primary" disabled={pickingPath} onClick={() => setScriptDialog(null)}>返回配置</Button></div>
        </Dialog>
      </section>}
      {review && createOpen && <section className="automation-review" role="status">
        <div className="automation-review-content"><h2 ref={stepTitle} tabIndex={-1}>确认创建任务</h2><p>{title} · {triggerLabel}</p>
          <dl className="automation-script-review">
            <dt>预计首次运行</dt><dd>{triggerKind === 'startup' ? '下次登录 Windows' : nextDailyRun?.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) ?? '以任务列表为准'}</dd>
            <dt>查看结果</dt><dd>{executorKind === 'agent' ? (selectedWorkspace ? `${selectedWorkspace.name}的对话` : '请重新选择归属工作区') : '自动化 → 此任务 → 运行记录'}</dd>
            <dt>使用模型</dt><dd>{executorKind === 'agent' ? '是 · 当前已保存的模型' : '否 · 仅运行脚本'}</dd>
            {executorKind === 'script' ? <><dt>源脚本</dt><dd>{scriptPath.trim()}</dd><dt>执行副本</dt><dd>AngelBot 托管目录（原文件不变）</dd><dt>参数</dt><dd><pre>{scriptArgs.split(/\r\n|\r|\n/).filter(arg => arg.length > 0).join('\n') || '无'}</pre></dd><dt>工作目录</dt><dd>{workingDir.trim() || '副本目录'}</dd><dt>超时</dt><dd>{timeoutSeconds} 秒</dd></> : <><dt>任务说明</dt><dd><pre>{prompt.trim()}</pre></dd></>}
          </dl>
          {triggerKind === 'schedule' && <p>到点时 AngelBot 需保持运行。</p>}
          <small>{executorKind === 'script' ? '只运行可信脚本。脚本副本不含依赖，按 Windows 用户权限运行。' : '使用归属空间的模型额度与权限。'}</small>
        </div>
        <div className="automation-form-actions"><button type="button" className="secondary" disabled={saving} onClick={invalidateReview}>返回编辑</button><button type="button" disabled={saving || !canPreview || pickingPath || changingAutostart} onClick={() => void create()}>{saving ? '创建中…' : '创建任务'}</button></div>
      </section>}
      {error && scriptDialog !== 'options' && <p className="automation-error" role="alert">{error}</p>}
      {target && loaded && !targetItem && <p className="automation-error" role="status">无法定位该事项；它可能已删除或归属工作区已改变。下方仍可查看其他任务。</p>}

      {!createOpen && <section className="automation-list-section" aria-label="自动化任务">
        <div className="automation-list-title">
          {items.some(item => item.enabled && item.triggerKind === 'schedule') && <p className="automation-schedule-note">定时任务需保持 AngelBot 运行。</p>}
          <button ref={refreshButton} className="automation-refresh" type="button" onClick={() => { setError(null); void load(); }}>刷新</button>
        </div>
        {!loaded ? <p role="status">{loadError ? '任务尚未加载，请刷新重试。' : '正在读取自动化任务…'}</p> : items.length === 0 ? <p className="automation-empty">暂无自动化任务</p> : <div className="automation-grid">{items.map(item => {
          const isBusy = busyIds.has(item.id);
          const latestRun = item.latestRun;
          const localAutomation = item.executorKind === 'script' || item.executorKind === 'maa';
          const activeLocalRun = localAutomation && latestRun?.status === 'running' ? latestRun : undefined;
          const activeAgentReceipt = item.executorKind === 'agent' && latestRun && ['running', 'queued', 'awaiting_confirmation'].includes(latestRun.status) ? latestRun : undefined;
          const pendingRun = pendingRunIds.includes(item.id);
          const awaitingManualReceipt = unconfirmedRequests.some(request => request.automationId === item.id);
          const unconfirmedRun = !pendingRun && awaitingManualReceipt;
          const localBusy = localAutomation && (!!activeLocalRun || pendingRun);
          const activeAgentRun = !!activeAgentReceipt;
          const unresolvedLocalRun = localAutomation && latestRun?.status === 'attention_required' && latestRun.ownerReviewedAt == null;
          const recoveryRunId = item.scheduleRecoveryRunId;
          const recoveryDisabled = isBusy || localBusy || awaitingManualReceipt;
          const deleteDisabled = isBusy || localBusy || pendingRun || unconfirmedRun;
          const dialog = cardDialog?.automationId === item.id && cardDialog.workspaceId === item.workspaceId ? cardDialog : null;
          const workspace = workspaces.find(candidate => candidate.id === item.workspaceId);
          // Opening by ID lets the host check the workspace when the directory read fails.
          const resultWorkspaceId = workspace?.id ?? (workspacesReady ? undefined : item.workspaceId);
          const pausedAgent = item.executorKind === 'agent' && !item.enabled;
          const isReminder = item.executorKind === 'notification';
          const reminderTriggered = isReminder && !item.enabled
            && (latestRun ? latestRun.status === 'completed' : item.lastRunAt != null);
          const reminderCancelled = isReminder && !item.enabled && item.lastRunAt == null && !latestRun;
          const reminderNeedsAttention = isReminder && latestRun?.status === 'needs_attention';
          const reminderSuppressed = isReminder && latestRun?.status === 'skipped';
          const presentation: AutomationStatusPresentation = awaitingManualReceipt ? {
            label: pendingRun ? '正在核对本次回执' : '结果未确认', state: unconfirmedRun ? 'attention' : 'pending',
            scheduleLabel: item.triggerKind === 'once' ? '手动执行请求' : '下次执行',
            scheduleValue: item.triggerKind === 'once' ? '未收到本次回执' : nextTrigger(item),
            notice: unconfirmedRun ? '请先刷新记录并核对实际状态。系统不会自动重试。' : undefined,
          } : statusPresentation(item, latestRun, !!resultWorkspaceId);
          const localIssue = localAutomation && !awaitingManualReceipt && presentation.state === 'attention';
          const prioritizeHistory = localIssue || presentation.state === 'verify' || item.lastMissedAt != null;
          const workspaceLabel = workspace?.name ?? (item.workspaceId
            ? (workspacesReady ? '已删除工作区' : '归属工作区暂不可用') : '未指定工作区');
          const sourceLabel = item.executorKind === 'agent'
            ? workspaceLabel
            : isReminder
              ? `本地通知 · ${item.workspaceId ? workspaceLabel : 'AngelBot'}`
              : item.executorKind === 'maa'
                ? `MAA 当前任务队列 · ${workspaceLabel}`
                : item.scriptPath?.split(/[\\/]/).pop() || '未配置脚本';
          const targeted = targetItem?.id === item.id;
          const skipped = item.lastSkippedAt != null && latestRun?.status !== 'skipped'
            && (!latestRun || item.lastSkippedAt >= latestRun.startedAt)
            ? `未启动 · ${formatTime(item.lastSkippedAt)}` : null;
          const missed = item.lastMissedAt != null ? `已错过 · 原定 ${formatTime(item.lastMissedAt)}` : null;
          // The dashboard can retain an actionable or older effective run
          // alongside the latest missed slot. Keep actions bound to that run.
          const missedIsPrimary = shouldPrioritizeMissedSlot(item.lastMissedAt, presentation.state);
          const workspaceAction = missedIsPrimary ? undefined : presentation.workspaceAction;
          const showPriorRun = missedIsPrimary && latestRun != null && latestRun.status !== 'missed';
          const resultLabel = awaitingManualReceipt ? '运行记录（未关联本次请求）' : activeAgentReceipt ? '当前任务'
            : localIssue ? '本次记录' : showPriorRun ? '上次执行' : '最近结果';
          const resultText = missedIsPrimary && !showPriorRun ? '尚无执行结果' : latestRun
            ? latestRun.status === 'completed' && !awaitingManualReceipt
              ? [showPriorRun && presentation.label, formatTime(latestRun.startedAt), automationExitCode(latestRun)].filter(Boolean).join(' · ')
              : latestRun.status === 'missed' && missed ? missed : latestRun.summary || formatTime(latestRun.startedAt)
            : missed ?? skipped ?? '尚无运行记录';
          const occurrenceNotice = !missedIsPrimary && latestRun && latestRun.status !== 'missed'
            ? missed || (skipped && `另有一次${skipped}`) : null;
          const notificationNotice = latestRun?.status === 'completed' && latestRun.notificationStatus && !awaitingManualReceipt
            ? resultNotificationText[latestRun.notificationStatus] : undefined;
          const guidance = missedIsPrimary ? undefined : presentation.notice;
          const plannedReminderAt = !missedIsPrimary && latestRun && delayedReminderPlannedAt(item.executorKind, latestRun);
          const activeNotification = showPriorRun ? undefined : notificationNotice;
          const onceMissed = missedIsPrimary && item.triggerKind === 'once';
          const dailyTime = item.triggerKind === 'schedule' ? normalizeDailySchedule(item.triggerValue) : null;
          const openCardDialog = (next: AutomationCardPanel) => {
            setConfirmationError(null);
            setCardDialog({ automationId: item.id, workspaceId: item.workspaceId, ...next });
          };
          return <article key={item.id} ref={targeted ? targetCard : undefined} tabIndex={targeted ? -1 : undefined} aria-label={item.title} className={`automation-card${targeted ? ' automation-card-target' : ''}`}>
            <div className="automation-card-heading">
              <div className="automation-card-identity">
                <h3 className="automation-card-title">{item.title}</h3>
                <p className={`automation-path${item.executorKind === 'script' ? ' is-file' : ''}`} title={item.scriptPath ?? sourceLabel}>{sourceLabel}</p>
              </div>
              <div className="automation-card-state">
                <span className={`automation-status ${missedIsPrimary ? 'verify' : presentation.state === 'completed' ? 'enabled' : presentation.state === 'attention' ? 'attention' : presentation.state === 'verify' ? 'verify' : ''}`}><i aria-hidden="true" />{missedIsPrimary ? '已错过' : presentation.label}</span>
                {missedIsPrimary && <span className="automation-missed-time">原定 <time>{formatTime(item.lastMissedAt ?? undefined)}</time></span>}
              </div>
            </div>
            <div className="automation-card-facts">
              <dl className="automation-summary-facts automation-card-schedule">
                <dt>{onceMissed ? '下次执行' : presentation.scheduleLabel}</dt>
                <dd>{onceMissed ? '未安排' : presentation.scheduleValue}</dd>
              </dl>
              {dailyTime ? <AutomationTimePicker value={item.triggerValue} taskTitle={item.title} disabled={isBusy} skipIfLate={localAutomation}
                onChange={async (time, expected) => {
                  await updateAutomationDailyTime(item.id, expected, time);
                  await load();
                }} /> : item.triggerKind !== 'once' && <p className="automation-trigger">{item.triggerValue}</p>}
              <dl className="automation-summary-facts automation-card-receipt">
                <dt>{resultLabel}</dt>
                <dd className="automation-card-result" title={resultText}>{resultText}</dd>
                {showPriorRun && notificationNotice && <dd className="automation-receipt-note">{notificationNotice}</dd>}
              </dl>
            </div>
            {(guidance || occurrenceNotice || plannedReminderAt || activeNotification) && <div className="automation-issue-guidance">
              {guidance && <span>{guidance}</span>}
              {occurrenceNotice && <span>{occurrenceNotice}</span>}
              {plannedReminderAt && <span>原定 {formatTime(plannedReminderAt)}</span>}
              {activeNotification && <span>{activeNotification}</span>}
            </div>}
            <div className="automation-actions">
              <div className="automation-actions-secondary">
                <button type="button" className={prioritizeHistory && !recoveryRunId ? 'automation-action-primary' : 'secondary automation-action-quiet'} aria-label={`${item.title} 查看运行记录`} aria-haspopup="dialog" onClick={() => openCardDialog({ kind: 'history' })}>查看运行记录</button>
                <button className="secondary automation-action-quiet automation-delete" type="button" disabled={deleteDisabled} aria-label={`删除 ${item.title}`} aria-haspopup="dialog" onClick={() => openCardDialog({ kind: 'delete' })}>删除任务</button>
              </div>
              <div className="automation-actions-task">
                {unconfirmedRun && <button type="button" className="automation-action-primary" onClick={() => { setError(null); void load(); }}>刷新回执</button>}
                {recoveryRunId && <button type="button" className="automation-action-primary" disabled={recoveryDisabled} aria-haspopup="dialog" onClick={() => openCardDialog({ kind: 'recover', runId: recoveryRunId })}>恢复后续计划</button>}
                {workspaceAction && resultWorkspaceId && <button type="button" className="automation-action-primary"
                  aria-label={workspace ? `前往 ${workspace.kind === 'personal' ? 'AngelBot 日常' : workspace.name} ${workspaceAction}` : undefined}
                  onClick={() => void openOwningWorkspace(resultWorkspaceId)}>{workspaceAction}</button>}
                {(activeLocalRun?.stopControl === 'available' || activeLocalRun?.stopControl === 'requested') && <button type="button" className="secondary" disabled={isBusy || activeLocalRun.stopControl === 'requested'} onClick={() => void perform(item.id, () => stopAutomationRun(item.id, activeLocalRun.id))}>{activeLocalRun.stopControl === 'requested' ? '正在停止' : '停止本次执行'}</button>}
                <button type="button" className="secondary" disabled={isBusy || reminderTriggered || reminderNeedsAttention || reminderSuppressed || (!item.enabled && (unresolvedLocalRun || awaitingManualReceipt))} onClick={() => void perform(item.id, () => setAutomationEnabled(item.id, !item.enabled))}>{awaitingManualReceipt && !item.enabled ? '暂不能启用' : reminderNeedsAttention ? '需检查通知' : reminderSuppressed ? '本次未发送' : reminderTriggered ? '已触发' : item.enabled ? '暂停' : reminderCancelled ? '恢复' : '启用'}</button>
                <button type="button" className={prioritizeHistory || workspaceAction || unconfirmedRun ? 'secondary' : 'automation-action-primary'} disabled={isBusy || pendingRun || unconfirmedRun || !!activeLocalRun || !!activeAgentRun || pausedAgent} onClick={() => void runNow(item.id)}>{unconfirmedRun ? '结果未确认' : activeAgentRun ? presentation.label : activeLocalRun ? '等待结果' : pendingRun || isBusy ? '处理中…' : pausedAgent ? '先启用再执行' : unresolvedLocalRun ? '核对后重新运行' : item.executorKind === 'agent' ? '立即执行' : isReminder ? '立即提醒' : '立即运行'}</button>
              </div>
            </div>
            {dialog?.kind === 'history' && <AutomationHistory
              automationId={item.id}
              executorKind={item.executorKind}
              taskTitle={item.title}
              scriptPath={item.executorKind === 'script' ? item.scriptPath : undefined}
              revision={`${latestRun?.id}:${latestRun?.status}:${latestRun?.stopControl}:${latestRun?.notificationStatus}:${latestRun?.ownerReviewedAt}:${item.lastSkippedAt}:${item.lastMissedAt}:${unconfirmedRun}`}
              onClose={() => setCardDialog(null)}
            />}
            {dialog?.kind === 'recover' && <ConfirmDialog
              open
              title={`恢复 ${item.title} 的后续计划`}
              body={recoveryRunId === dialog.runId ? `${presentation.notice ?? '请确认本次运行已经结束。'}将从下一个计划时间恢复，已错过的执行不会补跑。` : '这条运行记录的状态已改变，请关闭后核对当前任务。'}
              confirmLabel="已核对，恢复后续计划"
              loading={isBusy}
              confirmDisabled={recoveryDisabled || recoveryRunId !== dialog.runId}
              error={confirmationError}
              onCancel={() => { if (!isBusy) setCardDialog(null); }}
              onConfirm={() => {
                if (!recoveryDisabled && recoveryRunId === dialog.runId) void confirmCardAction(dialog, () => restoreAutomationSchedule(item.id, dialog.runId));
              }}
            />}
            {dialog?.kind === 'delete' && <ConfirmDialog
              open
              title={`删除 ${item.title}？`}
              body="任务及其运行记录将被删除，后续计划将取消。"
              confirmLabel="删除任务"
              danger
              loading={isBusy}
              confirmDisabled={deleteDisabled}
              error={confirmationError}
              onCancel={() => { if (!isBusy) setCardDialog(null); }}
              onConfirm={() => { if (!deleteDisabled) void confirmCardAction(dialog, () => deleteAutomation(item.id)); }}
            />}
          </article>;
        })}</div>}
      </section>}
    </main>
  );
}
