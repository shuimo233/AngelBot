import { useEffect, useState } from 'react';
import { automationExitCode, automationOutcome, delayedReminderPlannedAt } from '$lib/automation-outcome';
import { getAutomationRuns, type AutomationRun } from '$lib/commands/automation';
import { Button, Dialog } from '../../ui';

interface HistoryProps {
  automationId: string;
  executorKind: string;
}

function HistoryEntries({ automationId, executorKind }: HistoryProps) {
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
    <Button onClick={() => { setResult('loading'); setAttempt(value => value + 1); }}>重试读取记录</Button>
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
        {run.output && <pre tabIndex={0} aria-label="运行输出">{run.output}</pre>}
      </div>;
    })}
    {result.length === 20 && <p className="automation-state-note">显示 20 条记录，优先保留当前及待处理回执。</p>}
  </>;
}

/** Evidence is loaded only on demand; it never decides the card's current state. */
export function AutomationHistory({ taskTitle, scriptPath, revision, onClose, ...props }: HistoryProps & {
  taskTitle: string;
  scriptPath?: string;
  revision: string;
  onClose: () => void;
}) {
  return <Dialog open title={`${taskTitle} · 运行记录与输出`} onClose={onClose} className="automation-history-dialog">
    <section className="automation-history-content" tabIndex={0} aria-label="运行记录">
      {scriptPath && <dl className="automation-execution-path"><dt>脚本副本</dt><dd><code>{scriptPath}</code></dd></dl>}
      <HistoryEntries key={revision} {...props} />
    </section>
    <div className="automation-history-actions"><Button onClick={onClose}>关闭</Button></div>
  </Dialog>;
}
