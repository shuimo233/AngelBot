import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createAutomation, createMaaAutomation, deleteAutomation, getAutomationDashboard, restoreAutomationSchedule, runAutomationNow, setAutomationEnabled, stopAutomationRun, updateAutomationDailyTime, type Automation, type AutomationDashboardItem, type AutomationRunRequest, type AutomationRunSummary } from '$lib/commands/automation';
import { getDesktopTrustedApps, type TrustedDesktopApp } from '$lib/commands/desktop';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { getAutostart, setAutostart } from '$lib/commands/settings';
import { getWorkspaces, type Workspace } from '$lib/commands/workspace';
import { useNavigationStore } from '$stores/navigation';
import { useMessagesStore } from '$stores/messages';
import { useWorkspacesStore } from '$stores/workspaces';
import { subscribeAutomationUpdates } from '$lib/automation-events';
import { automationExitCode, automationOutcome, delayedReminderPlannedAt, maaTaskSummary, shouldPrioritizeMissedSlot } from '$lib/automation-outcome';
import { createProjectionRefresh } from '$lib/projection-refresh';
import { formatScheduleTime, normalizeDailySchedule, previewNextDailyRun } from './dailySchedule';
import { AutomationHistory } from './AutomationHistory';
import { AutomationTimePicker } from './AutomationTimePicker';
import { automationExecutor } from './automationExecutor';
import { ConfirmDialog } from '../common/ConfirmDialog';
import { Button, Dialog, IconButton, RadioChoices } from '../../ui';
import './AutomationPage.css';

const formatTime = formatScheduleTime;
const nextTrigger = (item: Automation) => !item.enabled ? '已暂停' : item.triggerKind === 'startup' ? '下次 Windows 登录' : formatTime(item.nextRunAt);

const SCRIPT_PERMISSION_SUMMARY = '仅执行已配置的本地脚本；输出和退出码会保存在运行记录中。';
const DASHBOARD_LOAD_ERROR = '无法加载自动化任务。请稍后重试。';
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
  scheduleLabel?: string;
  scheduleValue?: string;
  state?: ReturnType<typeof automationOutcome>['state'];
  workspaceAction?: ReturnType<typeof automationOutcome>['workspaceAction'];
  notice?: string;
};

type RestartConfirmation = { kind: 'restart'; runId: string };
type AutomationCardPanel = { kind: 'description'; focusHistory?: boolean; runId?: string } | { kind: 'delete' } | { kind: 'recover'; runId: string } | RestartConfirmation;
type AutomationCardDialog = AutomationCardPanel & Pick<Automation, 'workspaceId'> & { automationId: string; fromDetails?: boolean };

function returnFromConfirmation(dialog: AutomationCardDialog): AutomationCardDialog | null {
  return dialog.fromDetails && dialog.kind !== 'delete'
    ? { automationId: dialog.automationId, workspaceId: dialog.workspaceId, kind: 'description' }
    : null;
}

function statusPresentation(item: Automation, latestRun: AutomationRunSummary | null): AutomationStatusPresentation {
  const isReminder = item.executorKind === 'notification';
  if (latestRun) {
    const outcome = automationOutcome(item.executorKind, latestRun);
    const local = item.executorKind === 'script' || item.executorKind === 'maa';
    let schedule: Pick<AutomationStatusPresentation, 'scheduleLabel' | 'scheduleValue'> = {};
    if (local && latestRun.status === 'attention_required' && latestRun.ownerReviewedAt == null && !item.enabled) {
      schedule = { scheduleLabel: '后续定时', scheduleValue: '已暂停，不会自动重试' };
    } else if (isReminder && latestRun.status === 'completed') {
      schedule = { scheduleLabel: '提醒触发时间', scheduleValue: formatTime(latestRun.startedAt) };
    } else if (item.triggerKind !== 'once' || (item.enabled && item.nextRunAt != null)) {
      schedule = { scheduleLabel: !item.enabled ? '计划' : isReminder ? '提醒时间' : '下次执行', scheduleValue: nextTrigger(item) };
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
    scheduleLabel: isReminder && (item.enabled || reminderTriggered) ? '提醒时间' : item.enabled ? '下次执行' : '计划',
    scheduleValue: reminderTriggered ? formatTime(item.lastRunAt) : item.enabled ? nextTrigger(item) : reminderCancelled ? '已取消' : '已暂停',
    notice: reminderTriggered ? '请查看 Windows 通知确认是否收到。' : undefined,
  };
}

function rowSchedule(item: AutomationDashboardItem, dailyTime: string | null, triggeredOnce: boolean) {
  if (triggeredOnce) return { time: formatTime(item.latestRun?.startedAt ?? item.lastRunAt), cadence: '已触发' };
  if (dailyTime && !item.enabled) return { time: dailyTime, cadence: '已暂停' };
  if (item.triggerKind === 'once') return { time: item.enabled ? nextTrigger(item) : '无下次运行', cadence: '仅这一次' };
  if (dailyTime && item.nextRunAt == null) return { time: '时间待核对', cadence: dailyTime };
  return { time: nextTrigger(item), cadence: dailyTime ? '每天' : item.triggerKind === 'startup' ? '登录时' : item.triggerValue };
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
  const pageError = !createOpen ? error : actionError || scriptDialog === 'options' ? null : loadError;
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
  }, [createOpen]);

  useEffect(() => {
    if (!target || focusedTarget.current === target) return;
    if (!targetItem) {
      if (target.runId) setCardDialog(null);
      return;
    }
    if (createOpen) {
      if (!saving && !pickingPath && !changingAutostart) setCreateOpen(false);
      return;
    }
    if (!targetCard.current) return;
    targetCard.current?.scrollIntoView?.({ block: 'nearest', behavior: 'auto' });
    targetCard.current?.focus({ preventScroll: true });
    focusedTarget.current = target;
    setCardDialog(target.showHistory || target.runId ? { kind: 'description', focusHistory: true, runId: target.runId, automationId: target.automationId, workspaceId: target.workspaceId } : null);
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
      setItems([...automations.items].sort((a, b) =>
        Number(b.enabled) - Number(a.enabled)
        || (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity)));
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
  const nextDailyRun = createOpen && !isMaa && triggerKind === 'schedule' ? previewNextDailyRun(triggerValue) : null;
  const selectedWorkspace = workspaces.find(workspace => workspace.id === workspaceId);
  const canUseDestination = workspacesReady && !!selectedWorkspace;
  const canCreateTask = !!title.trim() && (triggerKind !== 'startup' || autostart === true)
    && (executorKind === 'script' ? !!scriptPath.trim() : !!prompt.trim() && canUseDestination);
  const maaCandidates = Array.isArray(maaApps) ? maaApps : [];
  const eligibleMaaApps = maaCandidates.filter(canLaunchMaa);
  const selectedMaaApp = eligibleMaaApps.find(app => app.id === maaAppId)
    ?? (eligibleMaaApps.length === 1 ? eligibleMaaApps[0] : undefined);
  const canSaveMaa = canUseDestination && !!selectedMaaApp;

  useEffect(() => {
    if (!createOpen || !isMaa) return;
    let active = true;
    setMaaApps(null);
    void getDesktopTrustedApps().then(apps => {
      if (!active) return;
      const candidates = apps.filter(app => app.executablePath.split(/[\\/]/).pop()?.toLowerCase() === 'maa.exe');
      setMaaApps(candidates);
      setMaaAppId(previous => candidates.some(app => app.id === previous && canLaunchMaa(app)) ? previous : '');
    }).catch(() => { if (active) setMaaApps('error'); });
    return () => { active = false; };
  }, [createOpen, isMaa, maaRevision]);

  useEffect(() => {
    if (!createOpen || isMaa || triggerKind !== 'startup') return;
    let active = true;
    setAutostartReady(null);
    void getAutostart().then(value => { if (active) setAutostartReady(value); })
      .catch(cause => { if (active) setError(errorMessage(cause, '无法读取开机启动状态。')); });
    return () => { active = false; };
  }, [createOpen, isMaa, triggerKind, startupRevision]);

  const changeAutostart = async (enabled: boolean) => {
    if (autostartInFlight.current) return;
    autostartInFlight.current = true;
    setChangingAutostart(true);
    setError(null);
    try {
      await setAutostart(enabled);
      setAutostartReady(enabled);
    } catch (cause) {
      setError(errorMessage(cause, '无法更改开机启动。'));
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
    } catch (cause) {
      setError(errorMessage(cause, '无法选择路径。'));
    } finally {
      pickerInFlight.current = false;
      setPickingPath(false);
    }
  };

  const create = async () => {
    if (createInFlight.current || pickingPath || changingAutostart || !(isMaa ? canSaveMaa : canCreateTask)) return;
    const dailyTriggerValue = !isMaa && triggerKind === 'startup' ? '登录 Windows 后' : normalizeDailySchedule(triggerValue);
    if (!dailyTriggerValue) {
      setError('请选择有效的执行时间。');
      return;
    }
    const args = scriptArgs.split(/\r\n|\r|\n/).filter(arg => arg.length > 0);
    const timeout = executorKind === 'agent' ? 300 : Number(timeoutSeconds);
    if (!isMaa && (!Number.isInteger(timeout) || timeout < 10 || timeout > 3600)) {
      setError('超时须填写 10–3600 秒之间的整数。');
      return;
    }
    createInFlight.current = true;
    setSaving(true);
    setError(null);
    try {
      if (isMaa && selectedMaaApp) {
        const saved = await createMaaAutomation({ title: title.trim() || maaDefaultTitle,
          triggerValue: dailyTriggerValue, workspaceId, appId: selectedMaaApp.id, launchEmulator,
          expectedApp: { executablePath: selectedMaaApp.executablePath, revision: selectedMaaApp.updatedAt } });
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
      setTitle(''); setPrompt('');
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
    setCardDialog(current => current === dialog ? returnFromConfirmation(dialog) : current);
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) refreshButton.current?.focus({ preventScroll: true });
    });
  };

  const runNow = async (id: string, restart?: AutomationCardDialog & RestartConfirmation) => {
    const pending = getPendingRuns();
    if (actionRequestsInFlight.current.has(id) || runRequestsInFlight.current.has(id)
      || pending.some(request => request.automationId === id)) return;
    if (pending.length >= maxPendingRuns) {
      (restart ? setConfirmationError : setError)('待核对的自动化运行过多，请先刷新运行记录。');
      return;
    }
    setError(null);
    const request = { automationId: id, runId: crypto.randomUUID() };
    runRequestsInFlight.current.add(id);
    setPendingRunIds(current => [...current, id]);
    updatePendingRuns([...pending, request]);
    if (restart) setCardDialog(current => current === restart ? returnFromConfirmation(restart) : current);
    try {
      const result = restart
        ? await runAutomationNow(id, request.runId, restart.runId)
        : await runAutomationNow(id, request.runId);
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
        <h1 id="automation-page-title" ref={createOpen ? stepTitle : undefined} tabIndex={createOpen ? -1 : undefined}>{createOpen ? '添加自动化' : '自动化'}</h1>
        <div className="automation-header-actions">
          {!createOpen && <button type="button" className="automation-chat-link" onClick={startInConversation}>在对话里交代</button>}
          <button type="button" className={`automation-create-toggle${createOpen ? ' secondary' : ''}`} disabled={saving || pickingPath || changingAutostart} aria-expanded={createOpen} onClick={() => { setCreateOpen(open => !open); setError(null); }}>
            {!createOpen && <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><path d="M8 3v10M3 8h10" /></svg>}
            {createOpen ? '返回任务' : '添加自动化'}
          </button>
        </div>
      </header>
      {workspaceStatus === 'unavailable' && (!createOpen || executorKind !== 'script') && <div className="automation-error">
        <span role="status">{createOpen ? '工作区读取失败，请刷新后选择。' : '工作区读取失败，显示的名称可能已过期。'}</span>
        {createOpen && <> <button type="button" className="secondary" onClick={() => void load()}>刷新工作区</button></>}
      </div>}
      {createOpen && <section className="automation-create-card" aria-labelledby="automation-page-title">
        <fieldset className="automation-form automation-script-form" aria-label="自动化配置" disabled={saving || pickingPath || changingAutostart}>
          <section className="automation-config-section" aria-labelledby="automation-executor-title">
            <h2 id="automation-executor-title">任务</h2>
            <div className="automation-config-fields">
              {executorKind === 'agent' && <label className="automation-config-full">任务说明<textarea rows={2} value={prompt} onChange={e => setPrompt(e.target.value)} placeholder="整理明天的安排，给我一份清单" /></label>}
              <label>{isMaa ? '任务名称（选填）' : '任务名称'}<input value={title} onChange={e => setTitle(e.target.value)} placeholder={isMaa ? maaDefaultTitle : executorKind === 'agent' ? '明日安排' : '整理下载目录'} /></label>
              <div className="automation-choice-field"><span>执行方式</span>
                <RadioChoices label="执行方式" value={executorKind} options={executorOptions}
                  onChange={value => { setExecutorKind(value); setError(null); }} />
              </div>
            </div>
          </section>
          <section className="automation-config-section" aria-labelledby="automation-trigger-title">
            <h2 id="automation-trigger-title">时间</h2>
            <div className="automation-config-fields">
              {!isMaa && <div className="automation-choice-field"><span>触发方式</span>
                <RadioChoices label="触发方式" value={triggerKind} options={triggerOptions}
                  onChange={setTriggerKind} />
              </div>}
              {isMaa || triggerKind === 'schedule'
                ? <AutomationTimePicker value={triggerValue} skipIfLate={executorKind === 'script' || executorKind === 'maa'} onChange={setTriggerValue} />
                : <div className="automation-startup-setting">
                  <strong>AngelBot 开机启动</strong>
                  <button type="button" className="secondary" disabled={autostart === null || changingAutostart} onClick={() => void changeAutostart(!autostart)}>
                    {changingAutostart ? '设置中…' : autostart ? '关闭开机启动' : autostart === null ? '读取中…' : '启用开机启动'}
                  </button>
                  {autostart === null && <button type="button" className="secondary" onClick={() => setStartupRevision(value => value + 1)}>刷新启动状态</button>}
                  <small>{autostart
                    ? '只在登录 Windows 时触发。暂停任务后，AngelBot 仍会开机启动。'
                    : '启用后才能保存此任务。'}</small>
                </div>}
            </div>
          </section>
          {isMaa && <section className="automation-config-section" aria-labelledby="automation-maa-title">
            <h2 id="automation-maa-title">MAA 队列</h2>
            <div className="automation-config-fields">
              <div className="automation-maa-app">
                <label>可信 MAA<select value={selectedMaaApp?.id ?? ''} aria-describedby={selectedMaaApp ? 'automation-maa-path' : undefined} disabled={eligibleMaaApps.length === 0} onChange={event => { setMaaAppId(event.target.value); setError(null); }}>
                <option value="">选择可信应用</option>
                {maaCandidates.map(app => <option key={app.id} value={app.id} disabled={!canLaunchMaa(app)}>
                  {app.displayName}
                  {maaCandidates.some(candidate => candidate.id !== app.id && candidate.displayName === app.displayName) ? ` · ${app.executablePath}` : ''}
                  {!app.enabled ? '（已停用）' : !canLaunchMaa(app) ? '（缺少「打开应用」权限）' : ''}
                </option>)}
                </select></label>
                {selectedMaaApp && <small id="automation-maa-path">{selectedMaaApp.executablePath}</small>}
              </div>
              <label>归属空间<select value={selectedWorkspace?.id ?? ''} disabled={!workspacesReady} onChange={event => { setWorkspaceId(event.target.value); setError(null); }}>
                <option value="">选择日常或项目</option>
                {workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
              </select></label>
              {maaApps === null ? <p className="automation-config-full automation-maa-note" role="status">正在读取可信应用…</p>
                : eligibleMaaApps.length === 0 && <div className="automation-config-full automation-maa-unavailable">
                  <p className="automation-maa-note" role="status">{maaApps === 'error' ? '无法读取可信应用。'
                    : maaCandidates.length ? 'MAA 已停用或缺少「打开应用」权限。' : '尚未添加可信的 MAA.exe。'}</p>
                  {maaApps !== 'error' && <button type="button" className="secondary" onClick={() => window.dispatchEvent(new CustomEvent('open-settings', { detail: 'desktopControl' }))}>管理可信应用</button>}
                  <button type="button" className="secondary" onClick={() => setMaaRevision(value => value + 1)}>刷新可信应用</button>
                </div>}
              {eligibleMaaApps.length > 0 && actionError && <div className="automation-config-full automation-maa-unavailable">
                <button type="button" className="secondary" onClick={() => { setMaaAppId(''); setError(null); setMaaRevision(value => value + 1); }}>刷新可信应用</button>
              </div>}
              <label className="automation-config-full automation-maa-checkbox"><input type="checkbox" checked={launchEmulator} onChange={event => setLaunchEmulator(event.target.checked)} />按需启动已配置的模拟器</label>
              <p className="automation-config-full automation-maa-note">保存后按日程运行 MAA 中已勾选的任务，无需模型。</p>
            </div>
          </section>}
          {executorKind === 'script' ? <>
          <section className="automation-config-section" aria-labelledby="automation-script-title">
            <h2 id="automation-script-title">脚本</h2>
            <div className="automation-config-fields automation-config-fields--stacked">
              <div className="automation-path-field"><label htmlFor="automation-script-path">脚本路径</label><div className="automation-path-input"><input id="automation-script-path" value={scriptPath} onChange={e => setScriptPath(e.target.value)} placeholder="输入完整路径" /><button type="button" disabled={pickingPath || saving} onClick={() => void choosePath(false)}>选择脚本</button></div>
              </div>
            </div>
          </section>
          <div className="automation-config-options">
            <small>{scriptArgs.trim() && '已填参数 · '}{workingDir.trim() && '自定义目录 · '}超时 {timeoutSeconds || '—'} 秒</small>
            <button type="button" className="secondary" aria-haspopup="dialog" onClick={() => setScriptDialog('options')}>运行选项</button>
            <button type="button" className="secondary" aria-haspopup="dialog" onClick={() => setScriptDialog('instructions')}>脚本说明</button>
          </div>
          </> : null}
          {!isMaa && <section className="automation-config-section" aria-labelledby="automation-run-title">
            <h2 id="automation-run-title">运行与授权</h2>
            <div className="automation-run-details">
              <dl>
                <dt>预计首次运行</dt>
                <dd>{triggerKind === 'startup' ? '下次登录 Windows' : nextDailyRun?.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) ?? '请选择有效时间'}</dd>
                <dt>模型</dt>
                <dd>{executorKind === 'script' ? '不使用' : '使用默认模型'}</dd>
                {executorKind === 'script' && <><dt>结果位置</dt><dd>运行记录</dd></>}
                {executorKind === 'script' && workingDir.trim() && <><dt>工作目录</dt><dd>{workingDir.trim()}</dd></>}
              </dl>
              {executorKind === 'agent' && <div className="automation-destination">
                <label htmlFor="automation-destination">结果发到</label>
                <select id="automation-destination" value={selectedWorkspace?.id ?? ''} disabled={!workspacesReady} onChange={e => setWorkspaceId(e.target.value)}>
                  <option value="">选择日常或项目</option>
                  {workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
                </select>
              </div>}
              <p>{executorKind === 'script'
                ? '请只授权可信脚本，副本会以当前 Windows 用户权限运行，无需逐次确认。'
                : '沿用所选空间的权限和确认规则。'}</p>
            </div>
          </section>}
          {actionError && scriptDialog !== 'options' && <p className="automation-error" role="alert">{actionError}</p>}
          <div className="automation-form-actions automation-config-footer">
            <button type="button" disabled={isMaa ? !canSaveMaa : !canCreateTask} onClick={() => void create()}>
              {saving ? '保存中…' : isMaa ? '保存 MAA 日程' : executorKind === 'script' ? '授权并创建' : '创建任务'}
            </button>
          </div>
        </fieldset>
        <Dialog open={scriptDialog !== null} title={scriptDialog === 'options' ? '运行选项' : '脚本说明'}
          onClose={() => { if (!pickingPath) setScriptDialog(null); }}>
          {scriptDialog === 'options' ? (
            <fieldset className="automation-form automation-script-form automation-script-options-form" aria-label="脚本运行选项" disabled={pickingPath || saving}>
              <label>参数（每行一个）<textarea value={scriptArgs} onChange={e => setScriptArgs(e.target.value)} rows={3} placeholder={'--profile\nC:\\Tools\\daily.json'} /></label>
              <div className="automation-path-field">
                <label htmlFor="automation-working-dir">工作目录（选填）</label>
                <div className="automation-path-input">
                  <input id="automation-working-dir" value={workingDir} onChange={e => setWorkingDir(e.target.value)} placeholder="默认使用副本目录" />
                  <Button onClick={() => void choosePath(true)}>选择目录</Button>
                </div>
              </div>
              <label>超时（秒）<input inputMode="numeric" value={timeoutSeconds} onChange={e => setTimeoutSeconds(e.target.value)} /><small>10–3600 秒。</small></label>
              {error && <p className="automation-error" role="alert">{error}</p>}
            </fieldset>
          ) : (
            <>
              <p className="automation-script-guidance">支持 Python、Node.js、PowerShell 和批处理。AngelBot 保留原文件，只保存脚本副本。配置和模块需自行准备，更新源文件后请重新添加脚本。工作目录只指定启动位置。</p>
              <p className="automation-script-guidance">参数每行一个，空行忽略，按原样传入。批处理（.bat/.cmd）不接受引号或 shell 元字符。AngelBot 不传入模型密钥。</p>
              <p className="automation-script-guidance">暂停只影响后续运行。脚本结束或超时会回收由它启动的进程。运行记录保留输出和退出码。若脚本只启动软件，请在软件里确认结果。</p>
            </>
          )}
          <div className="automation-form-actions"><Button variant="primary" disabled={pickingPath} onClick={() => setScriptDialog(null)}>返回配置</Button></div>
        </Dialog>
      </section>}
      {pageError && !cardDialog && <p className="automation-error" role="alert">{pageError}</p>}
      {target && loaded && !targetItem && <p className="automation-error" role="status">无法定位该事项；它可能已删除或归属工作区已改变。下方仍可查看其他任务。</p>}

      {!createOpen && <section className="automation-list-section" aria-label="自动化任务">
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
          const restartRunId = localAutomation && latestRun?.status === 'attention_required' && latestRun.ownerReviewedAt == null ? latestRun.id : undefined;
          const unresolvedLocalRun = restartRunId !== undefined;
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
          const reminderNeedsAttention = isReminder && latestRun?.status === 'needs_attention';
          const reminderSuppressed = isReminder && latestRun?.status === 'skipped';
          const runPresentation = statusPresentation(item, latestRun);
          const presentation: AutomationStatusPresentation = awaitingManualReceipt ? {
            label: pendingRun ? '正在确认执行状态' : '执行未确认', state: unconfirmedRun ? 'attention' : 'pending',
            ...(item.triggerKind !== 'once' && { scheduleLabel: item.enabled ? '下次执行' : '计划', scheduleValue: nextTrigger(item) }),
            notice: unconfirmedRun ? '请先核对实际状态，AngelBot 不会自动重试。' : undefined,
          } : runPresentation;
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
                : item.executorKind === 'script' ? item.scriptPath?.split(/[\\/]/).pop() || '未配置脚本' : '其他执行方式';
          const description = item.executorKind === 'agent' || isReminder ? item.prompt?.trim() : undefined;
          const taskDescription = description && description !== item.title.trim() ? item.prompt : undefined;
          const firstLine = description?.split(/\r\n|\r|\n/, 1)[0].trimEnd() ?? '';
          const descriptionPreview = Array.from(firstLine);
          const summaryText = descriptionPreview.length > 60 || description !== firstLine
            ? `${descriptionPreview.slice(0, 60).join('')}…` : firstLine;
          const targeted = targetItem?.id === item.id;
          const skipped = item.lastSkippedAt != null && latestRun?.status !== 'skipped'
            && (!latestRun || item.lastSkippedAt >= latestRun.startedAt)
            ? `未启动 · ${formatTime(item.lastSkippedAt)}` : null;
          const missed = item.lastMissedAt != null ? `已错过 · 原定 ${formatTime(item.lastMissedAt)}` : null;
          // The dashboard can retain an actionable or older effective run
          // alongside the latest missed slot. Keep actions bound to that run.
          const missedIsPrimary = shouldPrioritizeMissedSlot(item.lastMissedAt, presentation.state);
          const statusLabel = missedIsPrimary ? '已错过' : presentation.label;
          const workspaceAction = shouldPrioritizeMissedSlot(item.lastMissedAt, runPresentation.state)
            ? undefined : runPresentation.workspaceAction;
          const showPriorRun = missedIsPrimary && latestRun != null && latestRun.status !== 'missed';
          const resultLabel = awaitingManualReceipt ? '最近记录（未确认是本次）' : activeAgentReceipt ? '本次运行'
            : localIssue ? '本次记录' : showPriorRun ? '上次执行' : '最近结果';
          const resultSummary = latestRun?.summary?.trim();
          const resultText = latestRun && (!missedIsPrimary || showPriorRun)
            && !(isReminder && latestRun.status === 'completed' && !awaitingManualReceipt && !showPriorRun)
            ? latestRun.status === 'completed' && !awaitingManualReceipt
              ? [showPriorRun && presentation.label, formatTime(latestRun.startedAt), automationExitCode(latestRun)].filter(Boolean).join(' · ')
              : resultSummary && resultSummary !== statusLabel ? latestRun.summary : formatTime(latestRun.startedAt)
            : null;
          const tasksSummary = resultText && item.executorKind === 'maa' ? maaTaskSummary(latestRun?.maaTasks) : undefined;
          const occurrenceNotice = !missedIsPrimary && latestRun?.status !== 'missed'
            ? missed || (latestRun && skipped ? `另有一次${skipped}` : skipped) : null;
          const guidance = missedIsPrimary ? undefined : presentation.notice;
          const plannedReminderAt = !missedIsPrimary && latestRun && delayedReminderPlannedAt(item.executorKind, latestRun);
          const dailyTime = item.triggerKind === 'schedule' ? normalizeDailySchedule(item.triggerValue) : null;
          const showSchedule = Boolean(presentation.scheduleValue && presentation.scheduleValue !== statusLabel
            && !(missedIsPrimary && item.triggerKind === 'once') && !(dailyTime && item.nextRunAt == null && item.enabled));
          const showTriggerText = dailyTime !== null || (item.triggerKind !== 'once' && Boolean(item.triggerValue.trim())
            && !(item.triggerKind === 'startup' && item.enabled && showSchedule));
          const timeUnavailable = item.triggerKind === 'once' ? '一次性任务暂不支持更改时间。'
            : item.triggerKind === 'startup' ? '此任务在登录 Windows 时执行。' : '仅支持更改每天执行的时间。';
          const planDisabledReason = reminderTriggered ? '提醒已触发。'
            : reminderNeedsAttention ? '请先检查 Windows 通知。'
            : reminderSuppressed ? '本次提醒未发送。'
            : isBusy ? '正在处理。'
            : !item.enabled && (unresolvedLocalRun || awaitingManualReceipt) ? '请先核对运行状态。' : undefined;
          const recommendEnablingPlan = pausedAgent && item.triggerKind !== 'once' && !activeAgentRun && !planDisabledReason;
          const stopAvailable = activeLocalRun?.stopControl === 'available';
          const showStoppingState = activeLocalRun?.stopControl === 'requested' && awaitingManualReceipt;
          const workspaceActionIsDirect = Boolean(!awaitingManualReceipt && activeAgentRun && workspaceAction && resultWorkspaceId);
          const workspaceActionContext = awaitingManualReceipt && workspaceAction && resultWorkspaceId
            ? '可前往工作区处理已记录的运行。本次请求仍未确认。' : undefined;
          const executionDisabledReason = isBusy ? '正在处理。' : pendingRun ? '正在确认执行状态。'
            : activeLocalRun ? '当前运行尚未结束。'
            : activeAgentRun ? '当前任务尚未结束。' : pausedAgent ? '请先启用计划。' : undefined;
          const canConfirmRestart = dialog?.kind === 'restart' && restartRunId === dialog.runId
            && !executionDisabledReason && !awaitingManualReceipt;
          const openCardDialog = (next: AutomationCardPanel) => {
            setConfirmationError(null);
            setCardDialog({ automationId: item.id, workspaceId: item.workspaceId, fromDetails: dialog?.kind === 'description', ...next });
          };
          const workspaceActionButton = workspaceAction && resultWorkspaceId && <Button type="button" variant="primary"
            aria-label={workspace ? `前往 ${workspace.kind === 'personal' ? 'AngelBot 日常' : workspace.name} ${workspaceAction}` : undefined}
            aria-description={workspaceActionContext}
            onClick={() => {
              setCardDialog(null);
              void openOwningWorkspace(resultWorkspaceId);
            }}>{workspaceAction}</Button>;
          const checkStatusButton = unconfirmedRun && <Button type="button" variant="primary" onClick={() => {
            setError(null);
            void load();
          }}>核对状态</Button>;
          const detailsOpen = dialog?.kind === 'description' || dialog?.fromDetails;
          const cancelConfirmation = () => {
            if (!isBusy) setCardDialog(dialog?.fromDetails ? { automationId: item.id, workspaceId: item.workspaceId, kind: 'description' } : null);
          };
          const switchReason = recoveryRunId ? (recoveryDisabled ? '请先核对运行状态。' : undefined) : planDisabledReason;
          const triggeredOnce = reminderTriggered && item.triggerKind === 'once';
          const schedule = rowSchedule(item, dailyTime, triggeredOnce);
          const executor = automationExecutor(item.executorKind);
          const summary = taskDescription ? summaryText : item.executorKind === 'script' && item.scriptPath ? sourceLabel : null;
          return <article key={item.id} ref={targeted ? targetCard : undefined} tabIndex={targeted ? -1 : undefined} aria-label={item.title} className={`automation-card automation-plan-row${targeted ? ' automation-card-target' : ''}`}>
            <div className="automation-plan-content">
              {executor && <span className="automation-executor-icon" data-executor={item.executorKind} aria-hidden="true">
                <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{executor.glyph}</svg>
              </span>}
              <div className="automation-plan-text">
                <h3 className="automation-card-title">{item.title}</h3>
                {(executor || summary) && <p className="automation-card-description">
                  {executor && <span>{executor.label}</span>}
                  {executor && summary && <span aria-hidden="true"> · </span>}
                  {summary && <span>{summary}</span>}
                </p>}
              </div>
            </div>
            <div className="automation-plan-next" aria-label="执行计划">
              <svg className="automation-plan-clock" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"><circle cx="12" cy="12" r="8.5" /><path d="M12 7v5h4" /></svg>
              <strong>{schedule.time}</strong><small>{schedule.cadence}</small>
            </div>
            <div className="automation-plan-controls">
              <button type="button" aria-label={`${item.title} 任务详情`} aria-haspopup="dialog"
                onClick={() => openCardDialog({ kind: 'description' })}>详情</button>
              {triggeredOnce ? <span className="automation-plan-settled" aria-hidden="true">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="m3 8 3.2 3.2L13 4.5" /></svg>
              </span> : <button type="button" role="switch" className="automation-plan-switch" aria-label={`${item.title} 计划`}
                aria-checked={item.enabled} disabled={Boolean(switchReason)} title={switchReason || (item.enabled ? '暂停计划' : '启用计划')}
                aria-description={switchReason} aria-haspopup={recoveryRunId ? 'dialog' : undefined}
                onClick={() => recoveryRunId ? openCardDialog({ kind: 'recover', runId: recoveryRunId }) : void perform(item.id, () => setAutomationEnabled(item.id, !item.enabled))}>
                <span aria-hidden="true" />
              </button>}
            </div>
            {detailsOpen && <AutomationHistory item={item} focusHistory={dialog?.kind === 'description' && dialog.focusHistory}
              runId={dialog?.kind === 'description' ? dialog.runId : undefined}
              revision={`${latestRun?.id}:${latestRun?.status}:${latestRun?.stopControl}:${latestRun?.notificationStatus}:${latestRun?.ownerReviewedAt}:${item.lastSkippedAt}:${item.lastMissedAt}:${unconfirmedRun}`}
              onClose={() => setCardDialog(null)}>
              <div className="automation-card-reading">
                <header className="automation-card-heading">
                  <div className="automation-card-title-line">
                    <div className="automation-card-state">
                      <span className={`automation-status ${missedIsPrimary ? 'verify' : presentation.state === 'completed' ? 'enabled' : presentation.state === 'attention' ? 'attention' : presentation.state === 'verify' ? 'verify' : ''}`}><i aria-hidden="true" />{statusLabel}</span>
                      {missedIsPrimary && <span className="automation-missed-time">原定 <time>{formatTime(item.lastMissedAt ?? undefined)}</time></span>}
                    </div>
                  </div>
                  <IconButton className="automation-delete" label={`删除 ${item.title}`} disabled={deleteDisabled}
                    aria-haspopup="dialog" onClick={() => openCardDialog({ kind: 'delete' })}>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M3 6h18M9 6V3h6v3M5 6l1 14h12l1-14M10 10v6m4-6v6" />
                    </svg>
                  </IconButton>
                </header>
                <div className="automation-card-facts">
                  <p className={`automation-path${item.executorKind === 'script' ? ' is-file' : ''}`} title={item.executorKind === 'script' ? item.scriptPath ?? sourceLabel : sourceLabel}>
                    {(item.executorKind === 'agent' || item.executorKind === 'script') && <span>{executor?.label} · </span>}
                    <span>{sourceLabel}</span>
                  </p>
                  {showTriggerText && <p className="automation-trigger">{dailyTime ?? item.triggerValue}</p>}
                  {showSchedule && <dl className="automation-summary-facts automation-card-schedule">
                    <dt>{presentation.scheduleLabel}</dt>
                    <dd>{presentation.scheduleValue}</dd>
                  </dl>}
                </div>
                {resultText && <dl className="automation-summary-facts automation-card-receipt">
                  <dt>{resultLabel}</dt>
                  <dd className="automation-card-result" title={resultText}>{resultText}</dd>
                </dl>}
                {tasksSummary && <dl className="automation-summary-facts automation-card-receipt">
                  <dt>MAA 任务回执</dt><dd>{tasksSummary}</dd>
                </dl>}
                {(guidance || occurrenceNotice || plannedReminderAt || showStoppingState) && <div className="automation-issue-guidance">
                  {guidance && <span>{guidance}</span>}
                  {occurrenceNotice && <span>{occurrenceNotice}</span>}
                  {plannedReminderAt && <span>原定 {formatTime(plannedReminderAt)}</span>}
                  {showStoppingState && <span>正在停止</span>}
                </div>}
              </div>
              <footer className="automation-actions">
                {dailyTime ? <AutomationTimePicker value={item.triggerValue} taskTitle={item.title} disabled={isBusy} skipIfLate={localAutomation}
                  onChange={async (time, expected) => {
                    await updateAutomationDailyTime(item.id, expected, time);
                    await load();
                  }} /> : <Button type="button" variant="secondary" className="secondary automation-card-time" disabled title={timeUnavailable}
                    aria-label={`更改 ${item.title} 的执行时间`} aria-description={timeUnavailable}>更改时间</Button>}
                {recoveryRunId ? <button type="button" className="automation-action-primary" disabled={recoveryDisabled} aria-haspopup="dialog"
                  onClick={() => openCardDialog({ kind: 'recover', runId: recoveryRunId })}>恢复定时</button>
                  : <button type="button" className={recommendEnablingPlan ? 'automation-action-primary' : 'secondary'} disabled={Boolean(planDisabledReason)} title={planDisabledReason} aria-description={planDisabledReason}
                    onClick={() => void perform(item.id, () => setAutomationEnabled(item.id, !item.enabled))}>{item.enabled ? '暂停计划' : '启用计划'}</button>}
                {stopAvailable ? <button type="button" className="secondary" disabled={isBusy}
                  onClick={() => void perform(item.id, () => stopAutomationRun(item.id, activeLocalRun.id))}>停止本次执行</button>
                  : checkStatusButton || (workspaceActionIsDirect && workspaceActionButton) || <button type="button"
                    className={prioritizeHistory || workspaceAction ? 'secondary' : 'automation-action-primary'}
                    disabled={Boolean(executionDisabledReason)} title={executionDisabledReason} aria-description={executionDisabledReason}
                    aria-haspopup={unresolvedLocalRun ? 'dialog' : undefined}
                    onClick={() => {
                      if (restartRunId !== undefined) openCardDialog({ kind: 'restart', runId: restartRunId });
                      else void runNow(item.id);
                    }}>{unresolvedLocalRun ? '重新运行' : '立即执行'}</button>}
              </footer>
              {workspaceActionContext && <p className="automation-history-workspace-context">{workspaceActionContext}</p>}
              {!workspaceActionIsDirect && workspaceActionButton}
              {stopAvailable && checkStatusButton}
              {pageError && <p className="automation-error" role="alert">{pageError}</p>}
            </AutomationHistory>}
            {dialog?.kind === 'recover' && <ConfirmDialog
              open
              title={`恢复「${item.title}」的后续计划`}
              body={recoveryRunId === dialog.runId ? `${presentation.notice ?? '请确认本次运行已结束。'}从下个计划时间恢复，错过的执行不补跑。` : '运行状态已改变。请关闭后核对当前任务。'}
              confirmLabel="已核对，恢复计划"
              loading={isBusy}
              confirmDisabled={recoveryDisabled || recoveryRunId !== dialog.runId}
              error={confirmationError}
              onCancel={cancelConfirmation}
              onConfirm={() => {
                if (!recoveryDisabled && recoveryRunId === dialog.runId) void confirmCardAction(dialog, () => restoreAutomationSchedule(item.id, dialog.runId));
              }}
            />}
            {dialog?.kind === 'restart' && <ConfirmDialog
              open
              title={`重新运行「${item.title}」？`}
              body={restartRunId === dialog.runId
                ? `请先确认之前的${item.executorKind === 'maa' ? ' MAA 队列' : '脚本'}已结束。确认后会立即发起一次新运行。`
                : '运行状态已改变。请关闭后核对当前任务。'}
              confirmLabel="确认重新运行"
              confirmDisabled={!canConfirmRestart}
              error={confirmationError}
              onCancel={cancelConfirmation}
              onConfirm={() => { if (canConfirmRestart) void runNow(item.id, dialog); }}
            />}
            {dialog?.kind === 'delete' && <ConfirmDialog
              open
              title={`删除 ${item.title}？`}
              body="删除任务及运行记录，并取消后续计划。"
              confirmLabel="删除任务"
              danger
              loading={isBusy}
              confirmDisabled={deleteDisabled}
              error={confirmationError}
              onCancel={cancelConfirmation}
              onConfirm={() => { if (!deleteDisabled) void confirmCardAction(dialog, () => deleteAutomation(item.id)); }}
            />}
          </article>;
        })}</div>}
        <footer className="automation-list-footer">
          {items.some(item => item.enabled && item.triggerKind === 'schedule') && <p className="automation-schedule-note">定时任务需保持 AngelBot 运行。</p>}
          <button ref={refreshButton} className="automation-refresh" type="button" aria-label="刷新" title="刷新任务" onClick={() => { setError(null); void load(); }}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M20 8a8 8 0 0 0-14-2L3.5 9m0-5v5h5M4 16a8 8 0 0 0 14 2l2.5-3m0 5v-5h-5" /></svg>
          </button>
        </footer>
      </section>}
    </main>
  );
}
