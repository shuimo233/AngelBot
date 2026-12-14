import { Fragment, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createAutomation, createMaaAutomation, deleteAutomation, getAutomationDashboard, restoreAutomationSchedule, runAutomationNow, setAutomationEnabled, setMaaAutoUpdate, stopAutomationRun, updateAutomationDailyTime, type Automation, type AutomationDashboardItem, type AutomationRunRequest, type AutomationRunSummary } from '$lib/commands/automation';
import type { TrustedDesktopApp } from '$lib/commands/desktop';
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
import { automationRunStatus } from './automationRunStatus';
import { AutomationTimePicker } from './AutomationTimePicker';
import { AutomationLocalTarget } from './AutomationLocalTarget';
import { automationExecutor } from './automationExecutor';
import { ConfirmDialog } from '../common/ConfirmDialog';
import { ScriptSequence, newScript, toScriptStep, type ScriptDraft } from './ScriptSequence';
import { Button, Dialog, IconButton, RadioChoices, Switch } from '../../ui';
import './AutomationPage.css';

const formatTime = formatScheduleTime;
const nextTrigger = (item: Automation) => !item.enabled ? '已暂停' : item.triggerKind === 'startup' ? '下次 Windows 登录' : formatTime(item.nextRunAt);

const SCRIPT_PERMISSION_SUMMARY = '仅执行已配置的本地脚本；输出和退出码会保存在运行记录中。';
const DASHBOARD_LOAD_ERROR = '无法加载自动化任务，请刷新重试。';
const taskModeOptions = [
  { value: 'agent', label: '使用模型', example: '整理资料、生成周报' },
  { value: 'script', label: '不使用模型', example: '运行脚本或已授权的应用任务' },
  { value: 'pipeline', label: '脚本 + 模型', example: '收集数据后生成简报' },
] as const;
const triggerOptions = [{ value: 'schedule', label: '每天定时' }, { value: 'startup', label: '登录 Windows 时' }] as const;
const maaUpdateLabel = '允许 MAA 官方更新器自动更新';
const errorMessage = (cause: unknown, fallback: string) =>
  cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : fallback;

const pendingRunsKey = 'angelbot.automation.pending-runs';
const pendingRunsChanged = 'angelbot:automation-pending-runs-changed';
const maxPendingRuns = 100;
const dashboardGroups = ['待处理', '进行中', '最近结果', '计划任务'] as const;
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
  tone?: string;
  label: string;
  scheduleLabel?: string;
  scheduleValue?: string;
  state?: ReturnType<typeof automationOutcome>['state'];
  workspaceAction?: ReturnType<typeof automationOutcome>['workspaceAction'];
  notice?: string;
};

type RestartConfirmation = { kind: 'restart'; runId: string };
type AutomationCardPanel = { kind: 'description'; focusHistory?: boolean; runId?: string } | { kind: 'delete' } | { kind: 'recover'; runId: string } | RestartConfirmation;
type DetailPanel = Extract<AutomationCardPanel, { kind: 'description' }>;
type AutomationCardDialog = AutomationCardPanel & Pick<Automation, 'workspaceId'> & { automationId: string; fromDetails?: DetailPanel };

function returnFromConfirmation(dialog: AutomationCardDialog): AutomationCardDialog | null {
  return dialog.fromDetails && dialog.kind !== 'delete'
    ? { automationId: dialog.automationId, workspaceId: dialog.workspaceId, ...dialog.fromDetails }
    : null;
}

function statusPresentation(item: Automation, latestRun: AutomationRunSummary | null): AutomationStatusPresentation {
  const isReminder = item.executorKind === 'notification';
  if (latestRun) {
    const outcome = automationRunStatus(item, latestRun);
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
      label: outcome.label, tone: outcome.tone, ...schedule, notice: outcome.guidance, workspaceAction: outcome.workspaceAction,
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
  const [executorKind, setExecutorKind] = useState<typeof taskModeOptions[number]['value'] | ''>('');
  const pipeline = executorKind === 'pipeline';
  const [maaApp, setMaaApp] = useState<TrustedDesktopApp | null>(null);
  const runsScripts = pipeline || (executorKind === 'script' && !maaApp);
  const [allowAutoUpdate, setAllowAutoUpdate] = useState(false);
  const [launchEmulator, setLaunchEmulator] = useState(false);
  const selectLocalTarget = (app: TrustedDesktopApp | null) => {
    setMaaApp(app);
    setAllowAutoUpdate(false);
    setLaunchEmulator(false);
    if (app) setTriggerKind('schedule');
    setError(null);
  };
  const [prompt, setPrompt] = useState('');
  const [workspaceId, setWorkspaceId] = useState(useWorkspacesStore.getState().activeWorkspaceId || '');
  const [autostart, setAutostartReady] = useState<boolean | null>(null);
  const [startupDialog, setStartupDialog] = useState(false);
  const [startupError, setStartupError] = useState<string | null>(null);
  const [changingAutostart, setChangingAutostart] = useState(false);
  const autostartInFlight = useRef(false);
  const [steps, setSteps] = useState<ScriptDraft[]>(() => [newScript()]);
  const [trialRequest, setTrialRequest] = useState<AutomationRunRequest | null>(null);
  const [modelInstruction, setModelInstruction] = useState('');
  const [stepIndex, setStepIndex] = useState(0);
  const editing = steps[stepIndex];
  const editStep = (index: number, patch: Partial<ScriptDraft>) =>
    setSteps(current => current.map((step, i) => i === index ? { ...step, ...patch } : step));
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
  const [runResponseErrors, setRunResponseErrors] = useState<Record<string, { runId: string; message: string }>>({});
  const unconfirmedRequests = useSyncExternalStore(subscribePendingRuns, getPendingRuns);
  const [actionError, setError] = useState<string | null>(null);
  const [taskErrors, setTaskErrors] = useState<Record<string, { title: string; message: string }>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const error = actionError ?? loadError;
  const pageError = !createOpen ? error : actionError || scriptDialog === 'options' ? null : loadError;
  const setPage = useNavigationStore((state) => state.setPage);
  const target = useNavigationStore((state) => state.automationTarget);
  const openWorkspace = useWorkspacesStore((state) => state.openWorkspace);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const detailButtons = useRef(new Map<string, HTMLButtonElement>());
  const targetCard = useRef<HTMLElement>(null);
  const focusedTarget = useRef<typeof target>(null);
  const pageTop = useRef<HTMLElement>(null);
  const stepTitle = useRef<HTMLHeadingElement>(null);
  const targetItem = target && items.find(item => item.id === target.automationId && item.workspaceId === target.workspaceId);
  const requestsByTask = new Map(unconfirmedRequests.map(request => [request.automationId, request]));
  const taskRows = items.map(item => {
    const pendingRequest = requestsByTask.get(item.id);
    const pendingRun = pendingRunIds.includes(item.id);
    const unconfirmedRun = !!pendingRequest && !pendingRun;
    const runPresentation = statusPresentation(item, item.latestRun);
    const presentation: AutomationStatusPresentation = pendingRequest ? {
      label: pendingRun ? '正在确认执行状态' : '执行未确认', state: unconfirmedRun ? 'attention' : 'pending',
      ...(item.triggerKind !== 'once' && { scheduleLabel: item.enabled ? '下次执行' : '计划', scheduleValue: nextTrigger(item) }),
      notice: unconfirmedRun ? '请先核对实际状态，AngelBot 不会自动重试。' : undefined,
    } : runPresentation;
    const missedIsPrimary = shouldPrioritizeMissedSlot(item.lastMissedAt, presentation.state);
    const needsAttention = missedIsPrimary || presentation.state === 'attention' || presentation.state === 'verify'
      || (!pendingRequest && item.latestRun?.status === 'missed');
    const group = needsAttention ? '待处理' : presentation.state === 'pending' ? '进行中'
      : item.latestRun ? '最近结果' : '计划任务';
    // A blocked decision or a failed execution deserves attention ahead of a missed slot.
    const awaitingDecision = unconfirmedRun || (!pendingRequest && item.latestRun?.status === 'awaiting_confirmation');
    const actionNeeded = !missedIsPrimary && presentation.state === 'attention';
    const observedAt = (missedIsPrimary ? item.lastMissedAt : item.latestRun?.startedAt) ?? 0;
    return { item, pendingRequest, pendingRun, unconfirmedRun, runPresentation, presentation, missedIsPrimary,
      needsAttention, group, awaitingDecision, actionNeeded, observedAt } as const;
  }).sort((a, b) => dashboardGroups.indexOf(a.group) - dashboardGroups.indexOf(b.group)
    || Number(b.awaitingDecision) - Number(a.awaitingDecision)
    || Number(b.actionNeeded) - Number(a.actionNeeded) || b.observedAt - a.observedAt);
  const leadingGroup = taskRows[0]?.group;
  const trialReady = !createOpen && trialRequest && items.some(item => item.id === trialRequest.automationId);
  useEffect(() => {
    if (trialReady && trialRequest) {
      detailButtons.current.get(trialRequest.automationId)?.focus();
    }
  }, [trialReady, trialRequest]);

  useEffect(() => {
    if (!createOpen) {
      setScriptDialog(null);
      setMaaApp(null);
      setAllowAutoUpdate(false);
      setLaunchEmulator(false);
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

  const requestedHistoryVersion = useRef(0);
  const [historyVersion, setHistoryVersion] = useState(0);
  const [reads] = useState(() => createProjectionRefresh({
    read: async (_: null) => {
      // Wait for both branches even on failure, so the trailing refresh cannot
      // start a second copy of an IPC read that is still in flight.
      const version = requestedHistoryVersion.current;
      const [dashboard, availableWorkspaces] = await Promise.allSettled([
        getAutomationDashboard(getPendingRuns()), getWorkspaces(),
      ]);
      return { dashboard, availableWorkspaces, version };
    },
    onSuccess: (_, { dashboard, availableWorkspaces, version }) => {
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
      setHistoryVersion(version);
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
  // Explicit refreshes can concern an older receipt without changing the dashboard head.
  // A five-second poll below only refreshes history when the overview actually changes.
  const load = useCallback(() => {
    requestedHistoryVersion.current++;
    return reads.request(null);
  }, [reads]);

  useEffect(() => {
    const refresh = () => { void load(); };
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
  }, [reads, load]);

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
  const nextDailyRun = createOpen && triggerKind === 'schedule' ? previewNextDailyRun(triggerValue) : null;
  const selectedWorkspace = workspaces.find(workspace => workspace.id === workspaceId);
  const canUseDestination = workspacesReady && !!selectedWorkspace;
  const canCreateTask = !!title.trim() && (triggerKind !== 'startup' || autostart === true)
    && (runsScripts ? steps.every(step => !!step.path.trim()) && (!pipeline || !!modelInstruction.trim())
      : canUseDestination && (!!maaApp || !!prompt.trim()));
  const showStartupSetting = startupDialog || (createOpen && !!executorKind && triggerKind === 'startup');
  useEffect(() => {
    if (!showStartupSetting) return;
    let active = true;
    setAutostartReady(null);
    setStartupError(null);
    void getAutostart().then(value => { if (active) setAutostartReady(value); })
      .catch(cause => { if (active) setStartupError(errorMessage(cause, '无法读取开机启动状态。')); });
    return () => { active = false; };
  }, [showStartupSetting, startupRevision]);

  const changeAutostart = async (enabled: boolean) => {
    if (autostartInFlight.current) return;
    autostartInFlight.current = true;
    setChangingAutostart(true);
    setStartupError(null);
    try {
      await setAutostart(enabled);
      setAutostartReady(enabled);
    } catch (cause) {
      setStartupError(errorMessage(cause, '无法更改开机启动。'));
    } finally { autostartInFlight.current = false; setChangingAutostart(false); }
  };

  const choosePath = async (directory: boolean, index = stepIndex) => {
    if (pickerInFlight.current) return;
    pickerInFlight.current = true;
    setPickingPath(true);
    setError(null);
    try {
      const selected = await openDialog({
        directory, multiple: false, defaultPath: (directory ? steps[index].directory : steps[index].path).trim() || undefined,
        title: directory ? '选择脚本工作目录' : '选择自动化脚本',
        ...(directory ? {} : { filters: [{ name: '本地脚本', extensions: ['py', 'js', 'mjs', 'cjs', 'ps1', 'bat', 'cmd'] }] }),
      });
      if (typeof selected !== 'string') return;
      editStep(index, directory ? { directory: selected } : { path: selected });
    } catch (cause) {
      setError(errorMessage(cause, '无法选择路径。'));
    } finally {
      pickerInFlight.current = false;
      setPickingPath(false);
    }
  };

  const create = async (trial = false) => {
    if (!executorKind || (trial && !runsScripts) || createInFlight.current || pickingPath || changingAutostart || !canCreateTask) return;
    const dailyTriggerValue = triggerKind === 'startup' ? '登录 Windows 后' : normalizeDailySchedule(triggerValue);
    if (!dailyTriggerValue) {
      setError('请选择有效的执行时间。');
      return;
    }
    const timeout = maaApp ? 3600 : executorKind === 'agent' ? 300 : Number(timeoutSeconds);
    if (!Number.isInteger(timeout) || timeout < 10 || timeout > 3600) {
      setError('超时须填写 10–3600 秒之间的整数。');
      return;
    }
    createInFlight.current = true;
    setSaving(true);
    setError(null);
    try {
      if (maaApp) {
        await createMaaAutomation({
          title: title.trim(), triggerValue: dailyTriggerValue, workspaceId, appId: maaApp.id,
          expectedApp: { executablePath: maaApp.executablePath, revision: maaApp.updatedAt },
          launchEmulator, allowAutoUpdate, timeoutSeconds: timeout,
        });
      } else {
        const sequence = steps.map(toScriptStep);
        const shared = { title: title.trim(), triggerKind, triggerValue: dailyTriggerValue, timeoutSeconds: timeout };
        const created = await createAutomation(executorKind === 'agent' ? {
          ...shared, executorKind, workspaceId, prompt: prompt.trim(), scriptArgs: [],
          scriptPath: undefined, workingDir: undefined,
          permissionSummary: '由归属空间的主 Agent 处理，沿用该空间现有权限和风险确认。',
        } : {
          ...shared, executorKind: 'script', prompt: '',
          permissionSummary: pipeline ? '按顺序执行本地脚本，成功后将标准输出发给当前模型。结果保存在运行记录中。' : SCRIPT_PERMISSION_SUMMARY,
          ...(pipeline || sequence.length > 1 ? { scriptSteps: sequence, scriptArgs: [] } : sequence[0]),
          ...(pipeline && { modelInstruction: modelInstruction.trim() }),
          ...(trial && { enabled: false }),
        });
        if (trial) {
          // Save paused atomically. A missing response is never a reason to replay this run.
          if (created?.id && created.enabled === false) {
            // Desktop execution can take minutes. Keep the stop action reachable.
            const request = { automationId: created.id, runId: crypto.randomUUID() };
            setTrialRequest(request);
            void runNow(created.id, undefined, request);
          } else {
            setError('未能确认任务已暂停，未发起试跑。请先检查计划。');
          }
        }
      }
      setSteps([newScript()]); setStepIndex(0); setModelInstruction('');
      setCreateOpen(false);
      setTitle(''); setPrompt(''); setExecutorKind('');
      await load();
    } catch (cause) {
      setError(errorMessage(cause, '无法创建自动化任务。'));
    } finally {
      createInFlight.current = false;
      setSaving(false);
    }
  };

  const setTaskError = (id: string, message: string | null) => setTaskErrors(current => {
    if (message) return { ...current, [id]: { title: items.find(item => item.id === id)?.title ?? '自动化任务', message } };
    if (!(id in current)) return current;
    const remaining = { ...current };
    delete remaining[id];
    return remaining;
  });

  const perform = async (id: string, action: () => Promise<void>, showError = (message: string | null) => setTaskError(id, message)) => {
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
    setTaskError(dialog.automationId, null);
    if (!await perform(dialog.automationId, action, setConfirmationError)) return;
    setCardDialog(current => current === dialog ? returnFromConfirmation(dialog) : current);
    requestAnimationFrame(() => {
      if (document.activeElement !== document.body) return;
      const index = taskRows.findIndex(({ item }) => item.id === dialog.automationId);
      const nearby = [...taskRows.slice(index), ...taskRows.slice(0, index).reverse()];
      const next = nearby.map(({ item }) => detailButtons.current.get(item.id)).find(Boolean);
      (next ?? refreshButton.current)?.focus({ preventScroll: true });
    });
  };

  const runNow = async (id: string, restart?: AutomationCardDialog & RestartConfirmation, trial?: AutomationRunRequest) => {
    const pending = getPendingRuns();
    if (actionRequestsInFlight.current.has(id) || runRequestsInFlight.current.has(id)
      || pending.some(request => request.automationId === id)) return;
    if (pending.length >= maxPendingRuns) {
      const message = '待核对的自动化运行过多，请先刷新运行记录。';
      if (restart) setConfirmationError(message);
      else setTaskError(id, message);
      return;
    }
    setTaskError(id, null);
    const request = trial ?? { automationId: id, runId: crypto.randomUUID() };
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
      if (result.status === 'rejected') setTaskError(id, result.error);
    } catch (cause) {
      await load();
      const message = errorMessage(cause, '执行请求未收到确认，请刷新查看运行记录。');
      setRunResponseErrors(current => ({ ...current, [id]: { runId: request.runId, message } }));
    } finally {
      runRequestsInFlight.current.delete(id);
      setPendingRunIds(current => current.filter(candidate => candidate !== id));
    }
  };

  const openOwningWorkspace = async (id: string, workspaceId: string) => {
    const navigation = useNavigationStore.getState();
    setTaskError(id, null);
    try {
      const accepted = await openWorkspace(workspaceId);
      if (!accepted || navigation !== useNavigationStore.getState()) return;
      setPage('chat');
    } catch (cause) {
      setTaskError(id, errorMessage(cause, '无法打开归属工作区。'));
    }
  };

  const startupControl = import.meta.env.MODE === 'desktop-trial' ? <p className="settings-muted">试用版仅手动启动。</p> : <>
    {autostart === null && startupError
      ? <Button variant="secondary" onClick={() => setStartupRevision(value => value + 1)}>刷新启动状态</Button>
      : <Button variant="secondary" disabled={autostart === null || changingAutostart} onClick={() => void changeAutostart(!autostart)}>
        {changingAutostart ? '设置中…' : autostart ? '关闭开机启动' : autostart === null ? '读取中…' : '启用开机启动'}
      </Button>}
    {startupError && <p role="alert" className="automation-error">{startupError}</p>}
  </>;

  return (
    <main ref={pageTop} className={`automation-page${createOpen ? ' automation-page--editing' : ''}`} aria-label="自动化">
      <header className="automation-header">
        <h1 id="automation-page-title" ref={createOpen ? stepTitle : undefined} tabIndex={createOpen ? -1 : undefined}>{createOpen ? '添加自动化' : '自动化'}</h1>
        <div className="automation-header-actions">
          {!createOpen && <Button variant="ghost" onClick={startInConversation}>在对话里交代</Button>}
          <Button variant={createOpen ? 'secondary' : 'primary'} className="automation-create-toggle" disabled={saving || pickingPath || changingAutostart} aria-expanded={createOpen} onClick={() => { setTrialRequest(null); setCreateOpen(open => !open); setError(null); }}>
            {!createOpen && <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><path d="M8 3v10M3 8h10" /></svg>}
            {createOpen ? '返回任务' : '添加自动化'}
          </Button>
        </div>
      </header>
      {workspaceStatus === 'unavailable' && (!createOpen || executorKind === 'agent' || maaApp) && <div className="automation-error">
        <span role="status">{createOpen ? '工作区读取失败，请刷新后选择。' : '工作区读取失败，显示的名称可能已过期。'}</span>
        {createOpen && <> <button type="button" className="secondary" onClick={() => void load()}>刷新工作区</button></>}
      </div>}
      {createOpen && <section className="automation-create-card" aria-labelledby="automation-page-title">
        <fieldset className="automation-form automation-script-form" aria-label="自动化配置" disabled={saving || pickingPath || changingAutostart}>
          <section className="automation-config-section" aria-labelledby="automation-mode-title">
            <h2 id="automation-mode-title">执行方式</h2>
            <div className="automation-config-fields automation-config-fields--stacked">
              <div className="automation-mode-choices" role="radiogroup" aria-labelledby="automation-mode-title">
                {taskModeOptions.map(({ value, label, example }) => <label key={value} className="automation-mode-choice">
                  <input type="radio" name="automation-task-mode" value={value} checked={executorKind === value}
                    aria-label={label} aria-describedby={`automation-mode-${value}-example`}
                    onChange={() => { setExecutorKind(value); selectLocalTarget(null); }} />
                  <strong>{label}</strong>
                  <small id={`automation-mode-${value}-example`}>{example}</small>
                </label>)}
              </div>
            </div>
          </section>
          {executorKind && <>
          <section className="automation-config-section" aria-labelledby="automation-executor-title">
            <h2 id="automation-executor-title">任务</h2>
            <div className="automation-config-fields">
              {executorKind === 'script' && <AutomationLocalTarget value={maaApp} onChange={selectLocalTarget} />}
              {executorKind === 'agent' && <label className="automation-config-full">任务说明<textarea rows={2} value={prompt} onChange={e => setPrompt(e.target.value)} placeholder="整理明天的安排，给我一份清单" /></label>}
              <label>任务名称<input value={title} onChange={e => setTitle(e.target.value)} placeholder={maaApp ? '明日方舟日常' : executorKind === 'agent' ? '明日安排' : pipeline ? '项目工作简报' : '整理下载目录'} /></label>
              {(executorKind === 'agent' || maaApp) && <label>{maaApp ? '归属空间' : '结果发到'}<select value={selectedWorkspace?.id ?? ''} disabled={!workspacesReady} onChange={e => setWorkspaceId(e.target.value)}>
                <option value="">选择日常或项目</option>
                {workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
              </select></label>}
            </div>
          </section>
          {runsScripts && <ScriptSequence steps={steps} timeout={timeoutSeconds} onChange={setSteps}
            onChoose={index => void choosePath(false, index)}
            onOptions={index => { setStepIndex(index); setScriptDialog('options'); }}
            onHelp={() => setScriptDialog('instructions')}
            instruction={pipeline ? modelInstruction : undefined} onInstruction={setModelInstruction} />}
          <section className="automation-config-section" aria-labelledby="automation-trigger-title">
            <h2 id="automation-trigger-title">时间</h2>
            <div className="automation-config-fields">
              {!maaApp && <div className="automation-choice-field"><span>触发方式</span>
                <RadioChoices label="触发方式" value={triggerKind} options={triggerOptions}
                  onChange={setTriggerKind} />
              </div>}
              {triggerKind === 'schedule'
                ? <AutomationTimePicker value={triggerValue} skipIfLate={executorKind !== 'agent'} onChange={setTriggerValue} />
                : <div className="automation-startup-setting">
                  <strong>AngelBot 开机启动</strong>
                  {startupControl}
                  <small>{autostart
                    ? '暂停任务后，AngelBot 仍会开机启动。'
                    : '启用后才能保存此任务。'}</small>
                </div>}
            </div>
          </section>
          <section className="automation-config-section" aria-labelledby="automation-run-title">
            <h2 id="automation-run-title">运行与授权</h2>
            <div className="automation-run-details">
              {maaApp && <>
                <Switch label="按需启动 MAA 配置的模拟器" checked={launchEmulator} onChange={e => setLaunchEmulator(e.target.checked)} />
                <Switch label={maaUpdateLabel} checked={allowAutoUpdate} onChange={e => setAllowAutoUpdate(e.target.checked)} />
              </>}
              <p>{maaApp ? '到点执行 MAA 中已勾选的任务。' : pipeline
                ? '脚本以当前 Windows 用户权限运行。仅授权可将标准输出发给当前模型的脚本，勿包含密钥或隐私。'
                : executorKind === 'script'
                ? '脚本副本以当前 Windows 用户权限运行，无需逐次确认。输出见运行记录。'
                : '使用默认模型，沿用所选空间的权限和确认规则。'}</p>
              <small>预计首次运行 · {triggerKind === 'startup' ? '下次登录 Windows' : nextDailyRun?.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) ?? '请选择有效时间'}</small>
            </div>
          </section>
          {actionError && scriptDialog !== 'options' && <p className="automation-error" role="alert">{actionError}</p>}
          <div className="automation-form-actions automation-config-footer">
            {runsScripts && <>
              <small>试跑会真实执行一次，计划保持暂停。</small>
              <Button disabled={!canCreateTask || saving} onClick={() => void create(true)}>授权并试跑</Button>
            </>}
            <Button variant="primary" disabled={!canCreateTask} busy={saving} onClick={() => void create()}>
              {saving ? '保存中…' : executorKind === 'agent' ? '创建任务' : '授权并创建'}
            </Button>
          </div>
          </>}
        </fieldset>
        <Dialog open={scriptDialog !== null} title={scriptDialog === 'options' ? '运行选项' : '脚本说明'}
          onClose={() => { if (!pickingPath) setScriptDialog(null); }}>
          {scriptDialog === 'options' ? (
            <fieldset className="automation-form automation-script-form automation-script-options-form" aria-label="脚本运行选项" disabled={pickingPath || saving}>
              {steps.length > 1 && <legend>第 {stepIndex + 1} 步 · {editing.path.split(/[\\/]/).pop() || "未选脚本"}</legend>}
              <label>参数（每行一个）<textarea value={editing.args} onChange={e => editStep(stepIndex, { args: e.target.value })} rows={3} placeholder={'--profile\nC:\\Tools\\daily.json'} /></label>
              <div className="automation-path-field">
                <label htmlFor="automation-working-dir">工作目录（选填）</label>
                <div className="automation-path-input">
                  <input id="automation-working-dir" value={editing.directory} onChange={e => editStep(stepIndex, { directory: e.target.value })} placeholder="默认使用副本目录" />
                  <Button onClick={() => void choosePath(true)}>选择目录</Button>
                </div>
              </div>
              <label>超时（秒）<input inputMode="numeric" value={timeoutSeconds} onChange={e => setTimeoutSeconds(e.target.value)} /><small>10–3600 秒，整个任务共用。</small></label>
              {error && <p className="automation-error" role="alert">{error}</p>}
            </fieldset>
          ) : (
            <>
              <p className="automation-script-guidance">支持 Python、Node.js、PowerShell 和批处理。仅复制脚本，保留原文件。配置和模块需自备，更新脚本后请重新添加。</p>
              <p className="automation-script-guidance">工作目录仅指定启动位置。参数逐行原样传入，忽略空行。批处理（.bat/.cmd）不接受引号或 shell 元字符。AngelBot 不传入模型密钥。</p>
              {pipeline && <p className="automation-script-guidance">只将标准输出交给模型，不附加启动参数或错误流。合计超过 16 KiB、非 UTF-8、无内容或检测到常见凭据时停止。请先检查脚本输出，自动检测可能遗漏敏感信息。</p>}
              <p className="automation-script-guidance">暂停只影响后续运行。脚本结束或超时会回收子进程。运行记录保留输出和退出码。若脚本只启动应用，请在应用内核对结果。</p>
            </>
          )}
          <div className="automation-form-actions"><Button variant="primary" disabled={pickingPath} onClick={() => setScriptDialog(null)}>返回配置</Button></div>
        </Dialog>
      </section>}
      {trialRequest && !createOpen && !trialReady && loadError && <p className="automation-error" role="alert">试跑状态未核对，请刷新后查看，避免重复运行。</p>}
      {pageError && !cardDialog && <p className="automation-error" role="alert">{pageError}</p>}
      {!createOpen && !cardDialog && Object.entries(taskErrors)
        .filter(([id]) => !items.some(item => item.id === id))
        .map(([id, failure]) => <p key={id} className="automation-error" role="alert">{failure.title} · {failure.message}</p>)}
      {target && loaded && !targetItem && <p className="automation-error" role="status">找不到这项任务。它可能已删除或移至其他工作区。</p>}

      {!createOpen && <section className="automation-list-section" aria-label="自动化任务">
        {!loaded ? !loadError && <p role="status">正在读取自动化任务…</p> : items.length === 0 ? <p className="automation-empty">暂无自动化任务</p> : <div className="automation-grid">{taskRows.map(({ item, pendingRequest, pendingRun, unconfirmedRun, runPresentation, presentation, missedIsPrimary, needsAttention, group }, index) => {
          const isBusy = busyIds.has(item.id);
          const latestRun = item.latestRun;
          const localAutomation = item.executorKind === 'script' || item.executorKind === 'maa';
          const activeLocalRun = localAutomation && latestRun?.status === 'running' ? latestRun : undefined;
          const activeAgentReceipt = item.executorKind === 'agent' && latestRun && ['running', 'queued', 'awaiting_confirmation'].includes(latestRun.status) ? latestRun : undefined;
          const awaitingManualReceipt = pendingRequest !== undefined;
          const responseError = runResponseErrors[item.id];
          const currentResponseError = responseError && (pendingRequest?.runId === responseError.runId || activeLocalRun?.id === responseError.runId)
            ? responseError.message : null;
          const taskError = taskErrors[item.id]?.message;
          const detailError = [pageError, taskError, currentResponseError].filter(Boolean).join(' ');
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
          const executor = automationExecutor(item.executorKind);
          const executorLabel = item.modelInstruction ? '脚本 + 模型'
            : item.scriptSteps?.length ? (item.scriptSteps.length + ' 步脚本') : executor?.label;
          const description = item.executorKind === 'agent' || isReminder ? item.prompt?.trim() : item.modelInstruction?.trim();
          const taskDescription = description && description !== item.title.trim() ? description : undefined;
          const firstLine = description?.split(/\r\n|\r|\n/, 1)[0].trimEnd() ?? '';
          const descriptionPreview = Array.from(firstLine);
          const summaryText = descriptionPreview.length > 60 || description !== firstLine
            ? `${descriptionPreview.slice(0, 60).join('')}…` : firstLine;
          const targeted = targetItem?.id === item.id;
          const isTrial = !item.enabled && trialRequest?.automationId === item.id
            && (trialRequest.runId === latestRun?.id || trialRequest.runId === pendingRequest?.runId);
          const skipped = item.lastSkippedAt != null && latestRun?.status !== 'skipped'
            && (!latestRun || item.lastSkippedAt >= latestRun.startedAt)
            ? `未启动 · ${formatTime(item.lastSkippedAt)}` : null;
          const missed = item.lastMissedAt != null ? `已错过 · 原定 ${formatTime(item.lastMissedAt)}` : null;
          // The dashboard can retain an older effective run alongside the latest missed slot.
          const statusLabel = missedIsPrimary ? '已错过' : presentation.label;
          const workspaceAction = shouldPrioritizeMissedSlot(item.lastMissedAt, runPresentation.state)
            ? undefined : runPresentation.workspaceAction;
          const showPriorRun = missedIsPrimary && latestRun != null && latestRun.status !== 'missed';
          const resultLabel = awaitingManualReceipt ? '最近记录（未确认是本次）' : activeAgentReceipt || activeLocalRun ? '本次运行'
            : showPriorRun ? '上次执行' : '最近记录';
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
          const planValue = dailyTime && item.enabled && item.nextRunAt == null ? '时间待核对'
            : presentation.scheduleValue ?? (item.triggerKind === 'once' ? '仅这一次' : nextTrigger(item));
          const receiptTime = latestRun && !missedIsPrimary && !awaitingManualReceipt && !activeLocalRun && !activeAgentReceipt
            ? formatTime(latestRun.startedAt) : undefined;
          const cadence = dailyTime ?? (item.triggerKind === 'once' || (item.triggerKind === 'startup' && item.enabled)
            ? undefined : item.triggerValue.trim());
          const separateReceipt = Boolean(latestRun || awaitingManualReceipt || missed || occurrenceNotice || guidance);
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
            const fromDetails = dialog?.kind === 'description' ? { kind: 'description' as const, focusHistory: dialog.focusHistory, runId: dialog.runId } : undefined;
            setCardDialog({ automationId: item.id, workspaceId: item.workspaceId, fromDetails, ...next });
          };
          const workspaceActionButton = workspaceAction && resultWorkspaceId && <Button type="button" variant="primary"
            aria-label={workspace ? `前往 ${workspace.kind === 'personal' ? 'AngelBot 日常' : workspace.name} ${workspaceAction}` : undefined}
            aria-description={workspaceActionContext}
            onClick={() => {
              setCardDialog(null);
              void openOwningWorkspace(item.id, resultWorkspaceId);
            }}>{workspaceAction}</Button>;
          const refreshRunStatus = () => {
            setError(null);
            void load();
          };
          const checkStatusButton = unconfirmedRun && <Button type="button" variant="primary" onClick={refreshRunStatus}>核对状态</Button>;
          const detailPanel = dialog?.kind === 'description' ? dialog : dialog?.fromDetails;
          const cancelConfirmation = () => {
            if (!isBusy) setCardDialog(dialog?.fromDetails ? { automationId: item.id, workspaceId: item.workspaceId, ...dialog.fromDetails } : null);
          };
          const switchReason = recoveryRunId ? (recoveryDisabled ? '请先核对运行状态。' : undefined) : planDisabledReason;
          const triggeredOnce = reminderTriggered && item.triggerKind === 'once';
          const schedule = rowSchedule(item, dailyTime, triggeredOnce);
          const summary = taskDescription ? summaryText : item.executorKind === 'script' && item.scriptPath ? sourceLabel : null;
          const deleteButton = <IconButton className="automation-delete" label={`删除 ${item.title}`} disabled={deleteDisabled}
            aria-haspopup="dialog" onClick={() => openCardDialog({ kind: 'delete' })}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 6h18M9 6V3h6v3M5 6l1 14h12l1-14M10 10v6m4-6v6" />
            </svg>
          </IconButton>;
          const showRowResult = Boolean(latestRun || awaitingManualReceipt || missedIsPrimary);
          const canRunFromRow = !separateReceipt && item.enabled && item.triggerKind === 'schedule'
            && (item.executorKind === 'agent' || localAutomation);
          const openRunHistory = () => openCardDialog({
            kind: 'description',
            focusHistory: true,
            // For a missed occurrence use the history list, where the missed
            // slot and the retained older receipt have separate entries.
            runId: missedIsPrimary ? undefined : latestRun?.id,
          });
          const rowAction = unconfirmedRun
            ? { label: '核对状态', action: refreshRunStatus }
            : !awaitingManualReceipt && workspaceAction && resultWorkspaceId
              ? { label: workspaceAction, action: () => void openOwningWorkspace(item.id, resultWorkspaceId) }
              : stopAvailable
                ? { label: '停止本次执行', action: () => void perform(item.id, () => stopAutomationRun(item.id, activeLocalRun.id)) }
                : showRowResult && !awaitingManualReceipt
                  ? { label: '查看记录', action: openRunHistory, dialog: true }
                  : canRunFromRow
                    ? { label: '立即执行', action: () => void runNow(item.id) }
                    : undefined;
          const groupHeading = index === 0 ? leadingGroup
            : group !== leadingGroup && taskRows[index - 1]?.group === leadingGroup ? '其他任务' : undefined;
          const reason = needsAttention && !missedIsPrimary && !awaitingManualReceipt && latestRun
            && ['failed', 'timed_out', 'interrupted', 'awaiting_confirmation'].includes(latestRun.status)
            ? resultSummary?.split(/\r\n|\r|\n/, 1)[0] : undefined;
          const showReason = reason && reason !== statusLabel && reason !== item.title;
          const failedReceipt = latestRun && ['failed', 'interrupted', 'timed_out'].includes(latestRun.status);
          const inlineReceipt = needsAttention && !missedIsPrimary && !awaitingManualReceipt && latestRun
            && (failedReceipt || (workspaceAction && resultWorkspaceId));
          const receiptButton = inlineReceipt && <button type="button" className="automation-receipt-link" aria-haspopup="dialog"
            aria-label={`${item.title} · 查看记录`} onClick={openRunHistory}>查看记录</button>;
          const nextAction = inlineReceipt && rowAction?.dialog ? undefined : rowAction;
          return <Fragment key={item.id}>
            {groupHeading && <h2 className="automation-list-group-title">{groupHeading}</h2>}
            <article ref={targeted ? targetCard : undefined} tabIndex={targeted ? -1 : undefined} aria-label={item.title} className={`automation-card automation-plan-row${index === 0 && group !== '计划任务' ? ' automation-plan-lead' : ''}${targeted ? ' automation-card-target' : ''}`}>
            <div className="automation-plan-content">
              {executor && <span className="automation-executor-icon" data-executor={item.executorKind} aria-hidden="true">
                <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{executor.glyph}</svg>
              </span>}
              <div className="automation-plan-text">
                <h3 className="automation-card-title"><button type="button" className="automation-title-link" ref={button => {
                  if (button) detailButtons.current.set(item.id, button);
                  else detailButtons.current.delete(item.id);
                }} aria-label={`${item.title} 任务详情`} aria-haspopup="dialog"
                  onClick={() => openCardDialog({ kind: 'description' })}>{item.title}</button></h3>
                {showReason ? <div className="automation-reason-line">
                  <p className="automation-reason-preview">{reason}</p>{receiptButton}
                </div> : (executor || summary) && <p className="automation-card-description">
                  {executor && <span>{executorLabel}</span>}
                  {executor && summary && <span aria-hidden="true"> · </span>}
                  {summary && <span>{summary}</span>}
                </p>}
                {showRowResult && <div className="automation-row-outcome" aria-label={awaitingManualReceipt ? '当前请求' : '最近结果'}>
                  <span className={`automation-status ${missedIsPrimary || unconfirmedRun ? 'verify' : presentation.tone ?? ''}`}><i aria-hidden="true" />{statusLabel}</span>
                  {receiptTime && !missedIsPrimary && <time className="automation-receipt-time">{receiptTime}</time>}
                  {!showReason && receiptButton}
                </div>}
              </div>
            </div>
            <div className="automation-plan-next" aria-label="执行计划">
              <svg className="automation-plan-clock" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"><circle cx="12" cy="12" r="8.5" /><path d="M12 7v5h4" /></svg>
              <strong>{schedule.time}</strong><small>{isTrial ? '试跑 · 计划暂停' : schedule.cadence}</small>
            </div>
            <div className="automation-plan-controls">
              {nextAction && <button type="button" className="automation-row-action" disabled={isBusy}
                aria-label={`${item.title} · ${nextAction.label}`} aria-haspopup={nextAction.dialog ? 'dialog' : undefined}
                onClick={nextAction.action}>{nextAction.label}</button>}
              <div className="automation-plan-management" role="group" aria-label={`${item.title} 计划管理`}>
              {triggeredOnce ? <span className="automation-plan-settled" aria-hidden="true">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="m3 8 3.2 3.2L13 4.5" /></svg>
              </span> : <button type="button" role="switch" className="automation-plan-switch ui-switch-field--tactile" aria-label={`${item.title} 计划`}
                aria-checked={item.enabled} disabled={Boolean(switchReason)} title={switchReason || (item.enabled ? '暂停计划' : '启用计划')}
                aria-description={switchReason} aria-haspopup={recoveryRunId ? 'dialog' : undefined}
                onClick={() => recoveryRunId ? openCardDialog({ kind: 'recover', runId: recoveryRunId }) : void perform(item.id, () => setAutomationEnabled(item.id, !item.enabled))}>
                <span className="ui-switch-control" aria-hidden="true"><span className="ui-switch-track" /></span>
              </button>}
              {!detailPanel && deleteButton}
              </div>
            </div>
            {taskError && !cardDialog && <p className="automation-error" role="alert">{taskError}</p>}
            {detailPanel && <AutomationHistory key={detailPanel.runId ?? String(!!detailPanel.focusHistory)} item={item} focusHistory={detailPanel.focusHistory}
              runId={detailPanel.runId} refreshVersion={historyVersion}
              planSetting={item.executorKind === 'maa' && <Switch label={maaUpdateLabel} checked={item.maaAutoUpdate === true}
                disabled={isBusy} onChange={e => {
                  const enabled = e.target.checked;
                  void perform(item.id, () => setMaaAutoUpdate(item.id, enabled));
                }} />}
              review={{ disabled: recoveryDisabled, open: runId => openCardDialog({ kind: 'recover', runId }) }}
              revision={`${latestRun?.id}:${latestRun?.status}:${latestRun?.stopControl}:${latestRun?.notificationStatus}:${latestRun?.ownerReviewedAt}:${item.lastSkippedAt}:${item.lastMissedAt}:${unconfirmedRun}`}
              onClose={() => setCardDialog(null)}>
              <header className="automation-card-heading">
                <div>
                  <dl className="automation-plan-overview">
                    <dt>{presentation.scheduleLabel ?? '计划'}</dt>
                    <dd className={!separateReceipt && planValue === statusLabel ? 'automation-status' : undefined}>{planValue}</dd>
                  </dl>
                  <p className="automation-plan-metadata">
                    {cadence && <span>{cadence}</span>}
                    <span title={item.executorKind === 'script' ? item.scriptPath ?? sourceLabel : undefined}>
                      {(item.executorKind === 'agent' || item.executorKind === 'script') && <span>{executorLabel} · </span>}
                      <span>{sourceLabel}</span>
                    </span>
                  </p>
                </div>
                {deleteButton}
              </header>
              <div className="automation-actions" role="group" aria-label="任务操作">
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
                    }}>{unresolvedLocalRun ? '重新运行' : item.scriptSteps?.length && latestRun ? '从头运行' : '立即执行'}</button>}
                {!workspaceActionIsDirect && workspaceActionButton}
                {stopAvailable && checkStatusButton}
              </div>
              {workspaceActionContext && <p className="automation-history-workspace-context">{workspaceActionContext}</p>}
              {detailError && <p className="automation-error" role="alert">{detailError}</p>}
              {separateReceipt && <section className="automation-plan-receipt" aria-label="运行状态">
                {(latestRun || awaitingManualReceipt || missedIsPrimary || reminderTriggered) && <div className="automation-card-state">
                  <span>{awaitingManualReceipt ? '当前请求' : missedIsPrimary ? '最近时段' : resultLabel}</span>
                  <span className={`automation-status ${missedIsPrimary || unconfirmedRun ? 'verify' : presentation.tone ?? ''}`}><i aria-hidden="true" />{statusLabel}</span>
                  {receiptTime && !resultText?.includes(receiptTime) && !(reminderTriggered && planValue === receiptTime) &&
                    <time className="automation-receipt-time">{receiptTime}</time>}
                  {missedIsPrimary && <span className="automation-missed-time">原定 <time>{formatTime(item.lastMissedAt ?? undefined)}</time></span>}
                </div>}
                {resultText && (awaitingManualReceipt || showPriorRun ? <dl className="automation-summary-facts">
                  <dt>{resultLabel}</dt><dd className="automation-card-result" title={resultText}>{resultText}</dd>
                </dl> : <p className="automation-card-result" title={resultText}>{resultText}</p>)}
                {tasksSummary && <dl className="automation-summary-facts"><dt>MAA 任务回执</dt><dd>{tasksSummary}</dd></dl>}
                {(guidance || occurrenceNotice || plannedReminderAt || showStoppingState) && <div className="automation-issue-guidance">
                  {guidance && guidance !== resultText && <span>{guidance}</span>}
                  {occurrenceNotice && <span>{occurrenceNotice}</span>}
                  {plannedReminderAt && <span>原定 {formatTime(plannedReminderAt)}</span>}
                  {showStoppingState && <span>正在停止</span>}
                </div>}
              </section>}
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
            </article>
          </Fragment>;
        })}</div>}
        <footer className="automation-list-footer">
          {items.some(item => item.enabled && item.triggerKind === 'schedule') && <p className="automation-schedule-note">定时任务需保持 AngelBot 运行。</p>}
          <Button size="small" variant="ghost" aria-haspopup="dialog" onClick={() => setStartupDialog(true)}>登录自启设置</Button>
          <button ref={refreshButton} className="automation-refresh" type="button" aria-label="刷新" title="刷新任务" onClick={() => { setError(null); setTaskErrors({}); void load(); }}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M20 8a8 8 0 0 0-14-2L3.5 9m0-5v5h5M4 16a8 8 0 0 0 14 2l2.5-3m0 5v-5h-5" /></svg>
          </button>
        </footer>
      </section>}
      <Dialog open={startupDialog} title="登录自启设置" onClose={() => { if (!changingAutostart) setStartupDialog(false); }}>
        <div className="automation-startup-setting">
          <p>登录 Windows 后自动打开 AngelBot。</p>
          {startupControl}
        </div>
        <div className="automation-form-actions">
          <Button variant="secondary" disabled={changingAutostart} onClick={() => setStartupDialog(false)}>关闭</Button>
        </div>
      </Dialog>
    </main>
  );
}
