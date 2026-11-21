import { useEffect, useState } from 'react';
import { automationExitCode, automationOutcome, delayedReminderPlannedAt } from '$lib/automation-outcome';
import { getAutomationRuns, type AutomationRun } from '$lib/commands/automation';

interface HistoryProps {
  automationId: string;
  executorKind: string;
  scheduleRecovery?: { runId: string; disabled: boolean; confirm: () => void };
}

function HistoryEntries({ automationId, executorKind, scheduleRecovery }: HistoryProps) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<AutomationRun[] | 'loading' | 'error'>('loading');

  useEffect(() => {
    let current = true;
    void getAutomationRuns(automationId).then(runs => {
      if (current) setResult(runs);
    }).catch(() => {
      if (current) setResult('error');
    });
    return () => { current = false; };
  }, [automationId, attempt]);

  if (result === 'loading') return <p role="status">正在读取运行记录…</p>;
  if (result === 'error') return <div>
    <p role="alert">无法读取运行记录，当前任务状态未改变。</p>
    <button type="button" onClick={() => { setResult('loading'); setAttempt(value => value + 1); }}>重试读取记录</button>
  </div>;
  if (result.length === 0) return <p>尚无运行记录</p>;

  return <>
    {result.map(run => {
      const outcome = automationOutcome(executorKind, run);
      const startedAt = new Date(run.startedAt * 1000);
      const startedDateTime = Number.isFinite(startedAt.getTime()) ? startedAt.toISOString() : undefined;
      const plannedAt = run.status === 'missed' ? run.scheduledAt : delayedReminderPlannedAt(executorKind, run);
      const exitCode = automationExitCode(run);
      return <div className="automation-history-entry" key={run.id}>
        <p><strong>{outcome.label}</strong> · {run.status === 'missed' && '记录于 '}<time dateTime={startedDateTime}>{startedAt.toLocaleString()}</time>{exitCode && ` · ${exitCode}`}</p>
        {plannedAt != null && <p>原定 <time>{new Date(plannedAt * 1000).toLocaleString()}</time></p>}
        {run.summary && <p>{run.summary}</p>}
        {run.ownerReviewedAt != null && <p>已核对实际状态并恢复后续计划 · <time>{new Date(run.ownerReviewedAt * 1000).toLocaleString()}</time></p>}
        {run.output && <pre>{run.output}</pre>}
        {scheduleRecovery?.runId === run.id && run.status === 'attention_required' && run.ownerReviewedAt == null && (
          <div className="automation-schedule-recovery">
            <p>确认本次已结束后，可从下一个计划时间恢复。已错过的执行不会补跑。</p>
            <button type="button" className="secondary" disabled={scheduleRecovery.disabled} onClick={scheduleRecovery.confirm}>已核对，恢复后续计划</button>
          </div>
        )}
      </div>;
    })}
    {result.length === 20 && <p className="automation-state-note">显示 20 条记录，优先保留当前及待处理回执。</p>}
  </>;
}

/** Evidence is loaded only on demand; it never decides the card's current state. */
export function AutomationHistory({ revision, ...props }: HistoryProps & { revision: string }) {
  const [open, setOpen] = useState(false);

  return <details className="automation-output" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>运行记录与输出</summary>
    {open && <HistoryEntries key={`${props.automationId}:${revision}`} {...props} />}
  </details>;
}
