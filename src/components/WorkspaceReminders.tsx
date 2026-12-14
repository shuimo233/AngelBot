import { useId, useState } from 'react';
import { automationOutcome, delayedReminderPlannedAt, maaTaskSummary, shouldPrioritizeMissedSlot } from '$lib/automation-outcome';
import type { WorkspaceAutomationStatus } from '$lib/commands/automation';
import { useNavigationStore } from '$stores/navigation';
import { canDismissReceipt, receiptNoticeKey, useReceiptNotices } from '$stores/automationReceiptNotices';
import { useWorkspaceAutomationOverview } from '$stores/workspaceAutomationOverview';
import { Button, Dialog } from '../ui';
import './WorkspaceReminders.css';

const MAX_REMINDERS = 3;

function isSameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear()
    && a.getMonth() === b.getMonth()
    && a.getDate() === b.getDate();
}

function isValidTimestamp(value: number | null | undefined): value is number {
  return typeof value === 'number' && value > 0 && Number.isFinite(value)
    && Number.isFinite(new Date(value * 1000).getTime());
}

/** Missing workspace identity must never fall back to a global reminder list. */
function scopedAutomations(automations: WorkspaceAutomationStatus[], workspaceId?: string | null): WorkspaceAutomationStatus[] {
  if (!workspaceId) return [];
  const byId = new Map<string, WorkspaceAutomationStatus>();
  for (const item of automations) {
    if (item.workspaceId === workspaceId && item.id && !byId.has(item.id)) {
      byId.set(item.id, item);
    }
  }
  return [...byId.values()];
}

export function pendingAutomations(automations: WorkspaceAutomationStatus[], workspaceId?: string | null): WorkspaceAutomationStatus[] {
  return scopedAutomations(automations, workspaceId)
    .filter((item) => item.enabled && isValidTimestamp(item.nextRunAt))
    .sort((a, b) => (a.nextRunAt! - b.nextRunAt!) || a.id.localeCompare(b.id));
}

/** Each automation contributes only its latest recorded trigger, not delivery proof. */
export function pickTodayTriggeredAutomations(
  automations: WorkspaceAutomationStatus[],
  now: Date = new Date(),
  workspaceId?: string | null,
): WorkspaceAutomationStatus[] {
  return scopedAutomations(automations, workspaceId)
    .filter((item) => isValidTimestamp(item.lastRunAt)
      && item.lastRunAt * 1000 <= now.getTime()
      && isSameLocalDay(new Date(item.lastRunAt * 1000), now))
    .sort((a, b) => (b.lastRunAt! - a.lastRunAt!) || a.id.localeCompare(b.id));
}

function executorLabel(item: WorkspaceAutomationStatus): string {
  if (item.executorKind === 'notification') return '本地提醒';
  if (item.executorKind === 'script') return '脚本任务';
  if (item.executorKind === 'maa') return 'MAA 队列';
  return '自动任务';
}

function resultPriority(outcome: ReturnType<typeof automationOutcome> | null): number {
  return outcome?.state === 'attention' ? 0 : outcome?.state === 'pending' ? 1 : 2;
}

function resultFor(item: WorkspaceAutomationStatus) {
  const run = item.latestRun;
  const skippedAt = isValidTimestamp(item.lastSkippedAt) && run?.status !== 'skipped'
    && (!run || item.lastSkippedAt >= run.startedAt) ? item.lastSkippedAt : null;
  const missedAt = isValidTimestamp(item.lastMissedAt) ? item.lastMissedAt : null;
  const plannedAt = run && delayedReminderPlannedAt(item.executorKind, run);
  const recorded = run ? automationOutcome(item.executorKind, run) : null;
  const missedIsLatest = shouldPrioritizeMissedSlot(missedAt, recorded?.state);
  return {
    item, run, skippedAt, missedAt, plannedAt,
    timestamp: Math.max(run?.startedAt ?? 0, skippedAt ?? 0, missedAt ?? 0),
    outcome: missedIsLatest ? null : recorded,
    previousResult: missedIsLatest ? recorded?.label : undefined,
    tasksSummary: !missedIsLatest && item.executorKind === 'maa' ? maaTaskSummary(run?.maaTasks) : undefined,
  };
}

function chatNotice({ item, run, outcome }: ReturnType<typeof resultFor>) {
  if (!run || !outcome) return null;
  const dismissible = canDismissReceipt(run.status, outcome.unconfirmedTaskCount);
  const approval = run.status === 'awaiting_confirmation';
  const review = (run.status === 'attention_required' && run.ownerReviewedAt == null)
    || (outcome.state === 'verify' && run.status !== 'completed');
  if (!dismissible && !review && outcome.state !== 'attention') return null;
  const label = approval ? '等你确认' : review ? '结果待核对'
    : outcome.unconfirmedTaskCount ? `${outcome.unconfirmedTaskCount} 项待核对` : outcome.label;
  return { item, run, label, dismissible, history: review || dismissible,
    priority: approval ? 0 : review ? 1 : dismissible ? 3 : 2 };
}

function displayTime(timestamp: number, now: Date): string {
  const date = new Date(timestamp * 1000);
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return isSameLocalDay(date, now)
    ? `今天 ${time}`
    : `${date.toLocaleDateString([], { month: 'numeric', day: 'numeric' })} ${time}`;
}

export interface WorkspaceRemindersProps {
  workspaceId: string | null | undefined;
  compact?: boolean;
}

/** Read-only automation recall for the one Main conversation; never schedules work. */
export function WorkspaceReminders(props: WorkspaceRemindersProps) {
  return <WorkspaceRemindersContent key={props.workspaceId} {...props} />;
}

function WorkspaceRemindersContent({ workspaceId, compact = false }: WorkspaceRemindersProps) {
  const { overview: currentSnapshot, failed: refreshFailed, refresh } = useWorkspaceAutomationOverview(workspaceId);
  const setPage = useNavigationStore((state) => state.setPage);
  const openAutomation = useNavigationStore((state) => state.openAutomation);
  const [showDetails, setShowDetails] = useState(false);
  const seenReceipts = useReceiptNotices(state => state.seen);
  const headingId = useId();

  if (!workspaceId) return null;
  if (!currentSnapshot && !refreshFailed) return null;
  const now = new Date();
  const items = scopedAutomations(currentSnapshot?.items ?? [], workspaceId);
  const pending = pendingAutomations(items, workspaceId);
  const triggered = pickTodayTriggeredAutomations(items, now, workspaceId);
  const results = items.map(resultFor).filter(({ run, skippedAt, missedAt }) => run || skippedAt || missedAt)
    .sort((a, b) => resultPriority(a.outcome) - resultPriority(b.outcome)
      || b.timestamp - a.timestamp || a.item.id.localeCompare(b.item.id));
  const confirmationCount = results.filter(({ run }) => run?.status === 'awaiting_confirmation').length;
  const attentionCount = results.filter(({ outcome, run }) => outcome?.state === 'attention' && run?.status !== 'awaiting_confirmation').length;
  const runningCount = results.filter(({ run }) => run?.status === 'running').length;
  const queuedCount = results.filter(({ run }) => run?.status === 'queued').length;
  const completedCount = results.filter(({ outcome }) => outcome?.state === 'completed').length;
  const verifyCount = results.filter(({ outcome }) => outcome?.state === 'verify').length;
  const missedTodayCount = items.filter(({ mostRecentMissAt }) =>
    isValidTimestamp(mostRecentMissAt) && isSameLocalDay(new Date(mostRecentMissAt * 1000), now),
  ).length;
  if (compact) {
    if (refreshFailed) {
      return <span className="workspace-automation-notice">
        <button type="button" className="workspace-automation-indicator" onClick={() => setPage('tasks')}>
          自动化 · 暂未更新
        </button>
      </span>;
    }

    const notices = results.map(chatNotice)
      .filter(notice => notice !== null)
      .filter(({ item, run, dismissible }) => !dismissible || seenReceipts[receiptNoticeKey(workspaceId, item.id)] !== run.id)
      .sort((a, b) => a.priority - b.priority || b.run.startedAt - a.run.startedAt);
    const first = notices[0];
    if (!first) return null;
    const { item, run, label, dismissible, history } = first;
    const otherCount = notices.length - confirmationCount;
    const summary = [
      '自动化', confirmationCount > 0 && `${confirmationCount} 项待确认`, otherCount > 0 && `${otherCount} 项需处理`,
      runningCount > 0 && `${runningCount} 项进行中`, queuedCount > 0 && `${queuedCount} 项排队中`,
    ].filter(Boolean).join(' · ');
    const remaining = notices.length - 1;
    const name = `${item.title} · ${label}`;
    const more = remaining ? `，另有 ${remaining} 项待处理` : '';
    return <span className="workspace-automation-notice">
      <button type="button" className="workspace-automation-indicator workspace-automation-receipt"
        aria-label={name + more}
        title={`${name}${more} · ${history ? '查看本次运行记录' : '查看任务'}\n${summary}`}
        onClick={() => openAutomation({ automationId: item.id, workspaceId, ...(history ? { showHistory: true, runId: run.id } : {}) })}>
        <span>{item.title}</span><strong>{label}</strong>
        {remaining > 0 && <small>+{remaining}</small>}
      </button>
      {dismissible && <button type="button" className="workspace-automation-indicator workspace-automation-dismiss"
        aria-label={`收起${item.title}的本次提醒`} title="收起本次提醒"
        onClick={() => useReceiptNotices.getState().acknowledge(workspaceId, item.id, run.id)}>×</button>}
    </span>;
  }
  const hasRecords = pending.length > 0 || triggered.length > 0 || results.length > 0;
  const refreshNotice = currentSnapshot ? '暂时无法刷新事项，保留上次读取的结果。' : '暂时无法读取事项，聊天仍可继续。';

  return (
    <section className="workbench-record workspace-reminders" aria-labelledby={headingId}>
      <div className="workbench-record__summary">
        <h2 id={headingId} className="workbench-record__title">事项回看</h2>
        {currentSnapshot && (
          !hasRecords && !currentSnapshot.truncated && !refreshFailed
            ? <p className="workbench-record__meta">暂无近期安排</p>
            : <p className="workbench-record__meta">
            待执行 {pending.length} · 今日已触发 {triggered.length}
            {missedTodayCount > 0 && <> · 今日错过 {missedTodayCount} 项</>}
            {confirmationCount > 0 && <> · 待确认 {confirmationCount}</>}
            {attentionCount > 0 && <> · 需要处理 {attentionCount}</>}
            {runningCount > 0 && <> · 等待结果 {runningCount}</>}
            {queuedCount > 0 && <> · 排队中 {queuedCount}</>}
            {verifyCount > 0 && <> · 待核对 {verifyCount}</>}
            {completedCount > 0 && <> · 已完成 {completedCount}</>}
            {refreshFailed && <> · 暂未更新</>}
          </p>
        )}
        {refreshFailed && <p className="workspace-reminders-note" role={showDetails ? undefined : 'status'}>{refreshNotice}</p>}
      </div>
      <div className="workbench-record__actions">
        <Button variant="ghost" size="small" aria-haspopup="dialog" onClick={() => setShowDetails(true)}>查看事项</Button>
        <Button variant="ghost" size="small" onClick={() => setPage('tasks')}>查看自动化页</Button>
        <Button variant="ghost" size="small" onClick={refresh}>刷新事项</Button>
      </div>
      <Dialog open={showDetails} title="事项记录" className="workbench-record-dialog"
        onClose={() => setShowDetails(false)} initialFocusSelector=".workbench-record-dialog__close">
        <Button size="small" className="workbench-record-dialog__close" onClick={() => setShowDetails(false)}>关闭</Button>
        <div className="workbench-record-dialog__body workspace-reminders-content" tabIndex={0} role="region" aria-label="事项记录内容">
          {refreshFailed && <p className="workspace-reminders-note" role="status">{refreshNotice}</p>}
          {!hasRecords && currentSnapshot && !currentSnapshot.truncated && <p className="workspace-reminders-note">当前没有事项记录。</p>}
          {results.length > 0 && (
            <section className="workspace-reminders-section" aria-label="运行结果">
              <h4>运行结果</h4>
              <ul className="messages-empty-list workspace-reminders-list workspace-reminders-results">
                {results.slice(0, MAX_REMINDERS).map(({ item, run, outcome, skippedAt, missedAt, plannedAt, previousResult, tasksSummary }) => (
                  <li key={item.id}>
                    <span className="messages-empty-item-name" title={item.title}>{item.title}</span>
                    <div className="workspace-reminders-result-detail">
                      {run && outcome && <>
                        <span className={outcome.state === 'attention' ? 'workspace-reminders-attention' : 'messages-empty-item-meta'}>
                          {outcome.label}
                          {isValidTimestamp(run.startedAt) && ` · ${displayTime(run.startedAt, now)}`}
                        </span>
                        {isValidTimestamp(plannedAt) && <p className="workspace-reminders-note">原定 {displayTime(plannedAt, now)}</p>}
                        {tasksSummary && <p className="workspace-reminders-note">{tasksSummary}</p>}
                        {outcome.guidance && <p className="workspace-reminders-note">{outcome.guidance}</p>}
                      </>}
                      {skippedAt && <p className="workspace-reminders-note">
                        {run ? '另有一次未启动' : '未启动'} · {displayTime(skippedAt, now)}
                      </p>}
                      {missedAt && <p className={outcome ? 'workspace-reminders-note' : 'messages-empty-item-meta'}>已错过 · 原定 {displayTime(missedAt, now)}</p>}
                      {previousResult && run && isValidTimestamp(run.startedAt) && <p className="workspace-reminders-note">
                        上次执行 · {previousResult} · {displayTime(run.startedAt, now)}
                      </p>}
                    </div>
                    {outcome?.workspaceAction && <Button size="small" onClick={() => {
                      setShowDetails(false);
                      openAutomation({ automationId: item.id, workspaceId: item.workspaceId });
                    }} aria-label={`查看 ${item.title} 的任务详情`}>查看任务</Button>}
                    <Button size="small" onClick={() => {
                      setShowDetails(false);
                      openAutomation({ automationId: item.id, workspaceId: item.workspaceId, showHistory: true, runId: outcome ? run?.id : item.lastOccurrenceRunId });
                    }} aria-label={`查看 ${item.title} 的运行记录`}>
                      查看记录
                    </Button>
                  </li>
                ))}
              </ul>
              {results.length > MAX_REMINDERS && <p className="workspace-reminders-note">仅展示最近 {MAX_REMINDERS} 项结果，优先显示需要处理和等待结果的事项。</p>}
            </section>
          )}
          {pending.length > 0 && (
            <section className="workspace-reminders-section" aria-label="待执行">
              <h4>待执行</h4>
              <ul className="messages-empty-list workspace-reminders-list">
                {pending.slice(0, MAX_REMINDERS).map((item) => (
                  <li key={item.id}>
                    <span className="messages-empty-item-name" title={item.title}>{item.title}</span>
                    <span className="messages-empty-item-meta">
                      {executorLabel(item)} · {displayTime(item.nextRunAt!, now)}
                    </span>
                  </li>
                ))}
              </ul>
              {pending.length > MAX_REMINDERS && <p className="workspace-reminders-note">仅显示最近 {MAX_REMINDERS} 条待执行事项</p>}
            </section>
          )}
          {triggered.length > 0 && (
            <section className="workspace-reminders-section" aria-label="今日已触发">
              <h4>今日已触发</h4>
              <ul className="messages-empty-list workspace-reminders-list">
                {triggered.slice(0, MAX_REMINDERS).map((item) => (
                  <li key={item.id}>
                    <span className="messages-empty-item-name" title={item.title}>{item.title}</span>
                    <span className="messages-empty-item-meta">
                      已触发 · {displayTime(item.lastRunAt!, now)}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="workspace-reminders-note">
                每项显示最近一次触发{triggered.length > MAX_REMINDERS ? `，仅展示最近 ${MAX_REMINDERS} 项` : ''}。请在运行结果核对本次状态。
              </p>
            </section>
          )}
          {currentSnapshot?.truncated && <p className="workspace-reminders-note">当前仅显示部分事项；完整记录请查看自动化页。</p>}
        </div>
      </Dialog>
    </section>
  );
}
