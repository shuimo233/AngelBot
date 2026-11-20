import { useEffect, useState } from 'react';
import { automationExitCode, automationOutcome } from '$lib/automation-outcome';
import { getAutomationRuns, type AutomationRun } from '$lib/commands/automation';

function HistoryEntries({ automationId, executorKind }: { automationId: string; executorKind: string }) {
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
      const exitCode = automationExitCode(run);
      return <div className="automation-history-entry" key={run.id}>
        <p><strong>{outcome.label}</strong> · <time>{startedAt.toLocaleString()}</time>{exitCode && ` · ${exitCode}`}</p>
        {run.summary && <p>{run.summary}</p>}
        {run.output && <pre>{run.output}</pre>}
      </div>;
    })}
    {result.length === 20 && <p className="automation-state-note">显示 20 条记录，优先保留当前及待处理回执。</p>}
  </>;
}

/** Evidence is loaded only on demand; it never decides the card's current state. */
export function AutomationHistory({ automationId, executorKind, revision }: { automationId: string; executorKind: string; revision: string }) {
  const [open, setOpen] = useState(false);

  return <details className="automation-output" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>运行记录与输出</summary>
    {open && <HistoryEntries key={`${automationId}:${revision}`} automationId={automationId} executorKind={executorKind} />}
  </details>;
}
