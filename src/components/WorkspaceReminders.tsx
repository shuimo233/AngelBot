import { useId } from 'react';
import { automationExitCode, automationOutcome, delayedReminderPlannedAt } from '$lib/automation-outcome';
import type { WorkspaceAutomationStatus } from '$lib/commands/automation';
import { useNavigationStore } from '$stores/navigation';
import { useWorkspaceAutomationOverview } from '$stores/workspaceAutomationOverview';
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

function pendingAutomations(automations: WorkspaceAutomationStatus[], workspaceId?: string | null): WorkspaceAutomationStatus[] {
  return scopedAutomations(automations, workspaceId)
    .filter((item) => item.enabled && isValidTimestamp(item.nextRunAt))
    .sort((a, b) => (a.nextRunAt! - b.nextRunAt!) || a.id.localeCompare(b.id));
}

/** Enabled schedules due today, including overdue items not yet triggered. */
export function pickTodayAutomations(
  automations: WorkspaceAutomationStatus[],
  now: Date = new Date(),
  workspaceId?: string | null,
): WorkspaceAutomationStatus[] {
  return pendingAutomations(automations, workspaceId)
    .filter((item) => isSameLocalDay(new Date(item.nextRunAt! * 1000), now))
    .slice(0, MAX_REMINDERS);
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
  return {
    item, run, skippedAt, missedAt, plannedAt,
    timestamp: Math.max(run?.startedAt ?? 0, skippedAt ?? 0, missedAt ?? 0),
    outcome: run ? automationOutcome(item.executorKind, run) : null,
  };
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
  defaultOpen?: boolean;
  compact?: boolean;
}

/** Read-only automation recall for the one Main conversation; never schedules work. */
export function WorkspaceReminders({ workspaceId, defaultOpen = false, compact = false }: WorkspaceRemindersProps) {
  const { overview: currentSnapshot, failed: refreshFailed, refresh } = useWorkspaceAutomationOverview(workspaceId);
  const setPage = useNavigationStore((state) => state.setPage);
  const openAutomation = useNavigationStore((state) => state.openAutomation);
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
    const active = results.filter(({ outcome }) => outcome?.state === 'attention' || outcome?.state === 'pending');
    if (!active.length && !refreshFailed) return null;
    const summary = refreshFailed ? '自动化 · 暂未更新' : [
      '自动化', confirmationCount > 0 && `${confirmationCount} 项待确认`, attentionCount > 0 && `${attentionCount} 项需处理`,
      runningCount > 0 && `${runningCount} 项进行中`, queuedCount > 0 && `${queuedCount} 项排队中`,
    ].filter(Boolean).join(' · ');
    const result = !refreshFailed && active.length === 1 ? active[0] : null;
    return <button type="button" className="workspace-automation-indicator"
      onClick={() => result ? openAutomation({ automationId: result.item.id, workspaceId }) : setPage('tasks')}
      title={result ? `${summary} · ${result.item.title}` : summary}>
      {summary}
    </button>;
  }
  if (!pending.length && !triggered.length && !results.length && !refreshFailed && !currentSnapshot?.truncated) return null;

  return (
    <details key={workspaceId} className="workspace-reminders" open={defaultOpen}>
      <summary className="workspace-reminders-summary">
        <span id={headingId} className="workspace-reminders-title">事项回看</span>
        <span className="workspace-reminders-counts">
          {currentSnapshot ? <>待执行 {pending.length} · 今日已触发 {triggered.length}
            {missedTodayCount > 0 && <> · 今日错过 {missedTodayCount} 项</>}
            {confirmationCount > 0 && <> · 待确认 {confirmationCount}</>}
            {attentionCount > 0 && <> · 需要处理 {attentionCount}</>}
            {runningCount > 0 && <> · 等待结果 {runningCount}</>}
            {verifyCount > 0 && <> · 待核对 {verifyCount}</>}
            {completedCount > 0 && <> · 已完成 {completedCount}</>}
            {refreshFailed && <> · 暂未更新</>}
          </> : '暂时无法读取'}
        </span>
      </summary>
      <div className="workspace-reminders-content" aria-labelledby={headingId}>
        {refreshFailed && <p className="workspace-reminders-note" role="status">
          暂时无法刷新事项{currentSnapshot ? '，以下保留上次读取的结果' : ''}；聊天仍可继续。
        </p>}
        {results.length > 0 && (
          <section className="workspace-reminders-section" aria-label="运行结果">
            <h3 className="messages-empty-section-title">运行结果</h3>
            <ul className="messages-empty-list workspace-reminders-list workspace-reminders-results">
              {results.slice(0, MAX_REMINDERS).map(({ item, run, outcome, skippedAt, missedAt, plannedAt }) => (
                <li key={item.id}>
                  <span className="messages-empty-item-name" title={item.title}>{item.title}</span>
                  <div className="workspace-reminders-result-detail">
                    {run && outcome && <>
                      <span className={outcome.state === 'attention' ? 'workspace-reminders-attention' : 'messages-empty-item-meta'}>
                        {outcome.label}{item.executorKind === 'script' && ['completed', 'failed'].includes(run.status) && run.exitCode != null ? ` · ${automationExitCode(run)}` : ''}
                        {isValidTimestamp(run.startedAt) && ` · ${displayTime(run.startedAt, now)}`}
                      </span>
                      {isValidTimestamp(plannedAt) && <p className="workspace-reminders-note">原定 {displayTime(plannedAt, now)}</p>}
                      {outcome.guidance && <p className="workspace-reminders-note">{outcome.guidance}</p>}
                    </>}
                    {skippedAt && <p className="workspace-reminders-note">
                      {run ? '另有一次未启动' : '未启动'} · {displayTime(skippedAt, now)}
                    </p>}
                    {missedAt && <p className="workspace-reminders-note">已错过 · 原定 {displayTime(missedAt, now)}</p>}
                  </div>
                  <button type="button" onClick={() => openAutomation({
                    automationId: item.id, workspaceId: item.workspaceId, showHistory: !outcome?.workspaceAction,
                  })} aria-label={`查看 ${item.title} 的${outcome?.workspaceAction ? '任务详情' : '运行记录'}`}>
                    {outcome?.workspaceAction ? '查看任务' : '查看记录'}
                  </button>
                </li>
              ))}
            </ul>
            {results.length > MAX_REMINDERS && <p className="workspace-reminders-note">仅展示最近 {MAX_REMINDERS} 项结果，优先显示需要处理和等待结果的事项。</p>}
          </section>
        )}
        {pending.length > 0 && (
          <section className="workspace-reminders-section" aria-label="待执行">
            <h3 className="messages-empty-section-title">待执行</h3>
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
            <h3 className="messages-empty-section-title">今日已触发</h3>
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
              每项显示最近一次触发{triggered.length > MAX_REMINDERS ? `，仅展示最近 ${MAX_REMINDERS} 项` : ''}；不代表任务已完成或系统通知已送达。
            </p>
          </section>
        )}
        {currentSnapshot?.truncated && <p className="workspace-reminders-note">当前仅显示部分事项；完整记录请查看自动化页。</p>}
        <div className="workspace-reminders-actions">
          <button type="button" onClick={() => setPage('tasks')}>查看自动化页</button>
          <button type="button" onClick={refresh}>刷新</button>
        </div>
      </div>
    </details>
  );
}
