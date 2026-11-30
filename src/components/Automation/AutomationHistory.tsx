import { useEffect, useState, type ReactNode } from 'react';
import { automationExitCode, automationOutcome, delayedReminderPlannedAt, maaTaskName, maaTaskResultLabel } from '$lib/automation-outcome';
import { getAutomationRun, getAutomationRuns, type Automation, type AutomationDashboardItem, type AutomationRun } from '$lib/commands/automation';
import { Button, Dialog } from '../../ui';
import { useReceiptNotices } from '$stores/automationReceiptNotices';

function HistoryEntries({ item, runId, revision }: { item: AutomationDashboardItem; runId?: string; revision?: string }) {
  const { id: automationId, workspaceId, executorKind } = item;
  const [attempt, setAttempt] = useState(0);
  const [outputRun, setOutputRun] = useState<AutomationRun | null>(null);
  const [result, setResult] = useState<AutomationRun[] | 'loading' | 'error'>('loading');
  const latestRunId = item.latestRun?.id;

  useEffect(() => {
    if (!workspaceId || executorKind !== 'maa' || !Array.isArray(result)) return;
    const receipt = result.find(run => run.id === latestRunId);
    if (receipt && automationOutcome(executorKind, receipt).unconfirmedTaskCount) {
      useReceiptNotices.getState().acknowledge(workspaceId, automationId, receipt.id);
    }
  }, [automationId, workspaceId, executorKind, latestRunId, result]);

  useEffect(() => {
    let current = true;
    async function loadRuns() {
      if (!runId) return getAutomationRuns(automationId);
      const run = workspaceId && await getAutomationRun(workspaceId, automationId, runId);
      return run ? [run] : [];
    }
    void loadRuns().then(runs => {
      if (current) setResult(runs);
    }).catch(() => {
      if (current) setResult('error');
    });
    return () => { current = false; };
  }, [automationId, workspaceId, runId, attempt, revision]);

  if (result === 'loading') return <p role="status">正在读取运行记录…</p>;
  if (result === 'error') return <div>
    <p role="alert">无法读取运行记录。</p>
    <Button onClick={() => { setResult('loading'); setAttempt(value => value + 1); }}>重试</Button>
  </div>;
  if (result.length === 0) return runId ? <p role="status">找不到这次运行记录。</p> : <p>尚无运行记录</p>;

  return <>
    {result.map(run => {
      const outcome = automationOutcome(executorKind, run);
      const startedAt = new Date(run.startedAt * 1000);
      const startedDateTime = Number.isFinite(startedAt.getTime()) ? startedAt.toISOString() : undefined;
      const plannedAt = run.status === 'missed' ? run.scheduledAt : delayedReminderPlannedAt(executorKind, run);
      const exitCode = automationExitCode(run);
      const summary = executorKind === 'notification' && run.status === 'completed' && run.summary === '本地提醒已触发'
        ? outcome.guidance : run.summary;
      return <div className="automation-history-entry" key={run.id}>
        <p><strong>{outcome.label}</strong> · {run.status === 'missed' && '记录于 '}<time dateTime={startedDateTime}>{startedAt.toLocaleString()}</time>{exitCode && ` · ${exitCode}`}</p>
        {plannedAt != null && <p>原定 <time>{new Date(plannedAt * 1000).toLocaleString()}</time></p>}
        {summary?.trim() && summary.trim() !== outcome.label && <p>{summary}</p>}
        {runId && outcome.guidance && outcome.guidance !== summary && <p>{outcome.guidance}</p>}
        {executorKind === 'maa' && run.maaTasks?.items.length ? <>
          <ul className="automation-history-tasks" aria-label="MAA 任务回执">
            {run.maaTasks.items.map(task => <li key={task.taskId}>{maaTaskName(task)} · {maaTaskResultLabel(task)}</li>)}
          </ul>
          {run.maaTasks.omitted > 0 && <p>还有 {run.maaTasks.omitted} 项超出记录上限。</p>}
        </> : null}
        {run.ownerReviewedAt != null && <p>已核对，计划已恢复 · <time>{new Date(run.ownerReviewedAt * 1000).toLocaleString()}</time></p>}
        {run.output?.trim() && <Button size="small" aria-haspopup="dialog" onClick={() => setOutputRun(run)}>查看输出</Button>}
      </div>;
    })}
    {result.length === 20 && <p className="automation-state-note">最多显示 20 条，当前及待处理记录优先。</p>}
    <Dialog open={outputRun !== null} title="运行输出" className="automation-history-dialog" onClose={() => setOutputRun(null)}>
      {outputRun && <pre className="automation-run-output" tabIndex={0}>{outputRun.output}</pre>}
      <div className="automation-history-actions"><Button onClick={() => setOutputRun(null)}>关闭输出</Button></div>
    </Dialog>
  </>;
}

function TaskDetails({ item }: { item: Automation }) {
  if (item.executorKind !== 'script' && item.executorKind !== 'maa') {
    return <p className="automation-description-full">{item.prompt?.trim() ? item.prompt : '未填写任务说明。'}</p>;
  }
  return <dl className="automation-detail-fields">
    {item.executorKind === 'script' ? <>
      <dt>脚本副本</dt><dd><code>{item.scriptPath || '未配置脚本'}</code></dd>
      {item.workingDir && <><dt>工作目录</dt><dd><code>{item.workingDir}</code></dd></>}
      {!!item.scriptArgs?.length && <><dt>启动参数</dt><dd>
        <ol>{item.scriptArgs.map((argument, index) => <li key={index}><code>{argument || '""'}</code></li>)}</ol>
      </dd></>}
    </> : <>
      <dt>执行内容</dt><dd>MAA 当前勾选的任务队列</dd>
      {item.permissionSummary && <><dt>已授予的权限</dt><dd>{item.permissionSummary}</dd></>}
    </>}
    {item.timeoutSeconds > 0 && <><dt>超时</dt><dd>{item.timeoutSeconds} 秒</dd></>}
  </dl>;
}

/** Evidence is loaded only on demand; it never decides the card's current state. */
export function AutomationHistory({ item, revision, onClose, children, focusHistory = false, runId }: {
  item: AutomationDashboardItem;
  revision: string;
  onClose: () => void;
  children: ReactNode;
  focusHistory?: boolean;
  runId?: string;
}) {
  return <Dialog open title={<>{item.title}<span className="automation-description-kind"> · {runId ? '本次运行' : '任务详情'}</span></>}
    onClose={onClose} className="automation-history-dialog automation-description-dialog" initialFocusSelector={focusHistory && !runId ? '.automation-history-records' : '.automation-history-content'}>
    {runId ? <section className="automation-history-content" tabIndex={0} aria-label="本次运行">
      <HistoryEntries key={runId} item={item} runId={runId} revision={item.latestRun?.id === runId ? revision : undefined} />
    </section> : <section className="automation-history-content" tabIndex={0} aria-label="任务详情">
      <TaskDetails item={item} />
      {children}
      <section className="automation-history-records" tabIndex={-1} aria-label="运行记录"
        onFocus={event => { if (event.target === event.currentTarget) event.currentTarget.scrollIntoView?.({ block: 'nearest' }); }}><h4>运行记录</h4>
        <HistoryEntries key={revision} item={item} />
      </section>
    </section>}
    <div className="automation-history-actions"><Button onClick={onClose}>关闭</Button></div>
  </Dialog>;
}
