import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { automationExitCode, delayedReminderPlannedAt, maaTaskName, maaTaskResultLabel } from '$lib/automation-outcome';
import { getAutomationRun, getAutomationRunSummaries, type Automation, type AutomationDashboardItem, type AutomationRun, type AutomationRunSummary } from '$lib/commands/automation';
import { Button, Dialog } from '../../ui';
import { canDismissReceipt, useReceiptNotices } from '$stores/automationReceiptNotices';
import { automationRunStatus } from './automationRunStatus';
import { formatScheduleTime } from './dailySchedule';
import './AutomationHistory.css';

type RunReview = {
  disabled: boolean;
  open: (runId: string) => void;
};

function RunEvidence({ item, run, review }: { item: AutomationDashboardItem; run: AutomationRun; review: RunReview }) {
  const outcome = automationRunStatus(item, run);
  const startedAt = new Date(run.startedAt * 1000);
  const plannedAt = run.status === 'missed' ? run.scheduledAt : delayedReminderPlannedAt(item.executorKind, run);
  const summary = item.executorKind === 'notification' && run.summary === '本地提醒已触发' && run.status === 'completed'
    ? outcome.guidance : run.summary;
  const guidance = run.status === 'failed' && item.executorKind === 'script' ? '请核对实际结果。'
    : run.status === 'failed' && item.executorKind === 'maa' && outcome.label === 'MAA 执行失败' ? undefined : outcome.guidance;
  const receiptNeedsReview = run.id === item.scheduleRecoveryRunId && run.status === 'attention_required' && run.ownerReviewedAt == null;

  useEffect(() => {
    if (item.workspaceId && item.latestRun?.id === run.id && canDismissReceipt(run.status, outcome.unconfirmedTaskCount)) {
      useReceiptNotices.getState().acknowledge(item.workspaceId, item.id, run.id);
    }
  }, [item.workspaceId, item.id, item.latestRun?.id, run.id, run.status, outcome.unconfirmedTaskCount]);

  return <div className="automation-history-entry">
    <h4 className={`automation-status ${outcome.tone}`}>
      <i aria-hidden="true" />{outcome.label}
    </h4>
    <p className="automation-run-time">{run.status === 'missed' && '记录于 '}<time>{startedAt.toLocaleString()}</time>
      {run.exitCode != null && ` · ${item.scriptSteps?.length ? '脚本' : ''}${automationExitCode(run)}`}</p>
    {plannedAt != null && <p>原定 <time>{new Date(plannedAt * 1000).toLocaleString()}</time></p>}
    {summary?.trim() && summary.trim() !== outcome.label && <p>{summary}</p>}
    {guidance && !summary?.includes(guidance) && <p>{guidance}</p>}
    {!!item.scriptSteps?.length && ['failed', 'timed_out', 'interrupted'].includes(run.status) &&
      <p>部分步骤可能已执行。重新运行会从第一个脚本开始。</p>}
    {item.executorKind === 'maa' && run.maaTasks?.items.length ? <>
      <ul className="automation-history-tasks" aria-label="MAA 任务回执">
        {run.maaTasks.items.map(task => <li key={task.taskId} data-state={task.status}>{maaTaskName(task)} · {maaTaskResultLabel(task)}</li>)}
      </ul>
      {run.maaTasks.omitted > 0 && <p>还有 {run.maaTasks.omitted} 项超出记录上限。</p>}
    </> : null}
    {run.ownerReviewedAt != null && <p>已核对，计划已恢复 · <time>{new Date(run.ownerReviewedAt * 1000).toLocaleString()}</time></p>}
    {receiptNeedsReview && <Button variant="primary" disabled={review.disabled} aria-haspopup="dialog" onClick={() => review.open(run.id)}>核对状态</Button>}
    {run.output?.trim() && <section className="automation-output-block" aria-label="运行输出">
      <h5>运行输出</h5><pre className="automation-run-output" tabIndex={0}>{run.output}</pre>
    </section>}
  </div>;
}

function HistoryEntries({ item, runId, revision, refreshVersion, review, selectedId, onSelect }: {
  item: AutomationDashboardItem; runId?: string; revision: string; refreshVersion: number; review: RunReview;
  selectedId?: string; onSelect: (id: string) => void;
}) {
  const automationId = item.id;
  const workspaceId = item.workspaceId ?? undefined;
  const [page, setPage] = useState<{ revision: string; attempt: number; rows: AutomationRunSummary[] | 'error' }>();
  const [linked, setLinked] = useState<AutomationRunSummary>();
  const [listAttempt, setListAttempt] = useState(0);
  const [exactAttempt, setExactAttempt] = useState(0);
  const list = page?.revision === revision && page.attempt === listAttempt ? page.rows : 'loading';
  const lookupId = selectedId ?? (Array.isArray(list) ? list[0]?.id : undefined);
  const [scoped, setScoped] = useState<{ id: string; revision: string; attempt: number; receipt: AutomationRun | null | 'error' }>();
  useEffect(() => {
    let current = true;
    void getAutomationRunSummaries(automationId).then(rows => {
      if (current) setPage({ revision, attempt: listAttempt, rows });
    }).catch(() => { if (current) setPage({ revision, attempt: listAttempt, rows: 'error' }); });
    return () => { current = false; };
  }, [automationId, revision, refreshVersion, listAttempt]);

  useEffect(() => {
    if (!lookupId) return;
    let current = true;
    void getAutomationRun(workspaceId, automationId, lookupId).then(run => {
      if (!current) return;
      const receipt = run?.id === lookupId ? run : null;
      setScoped({ id: lookupId, revision, attempt: exactAttempt, receipt });
      if (lookupId === runId) {
        if (receipt) {
          const { output: _output, ...summary } = receipt;
          setLinked(summary);
        } else setLinked(undefined);
      }
    }).catch(() => { if (current) setScoped({ id: lookupId, revision, attempt: exactAttempt, receipt: 'error' }); });
    return () => { current = false; };
  }, [automationId, workspaceId, lookupId, runId, revision, refreshVersion, exactAttempt]);

  const selectedReceipt = scoped?.id === lookupId ? scoped?.receipt : undefined;
  const exact = scoped?.revision === revision && scoped.attempt === exactAttempt ? selectedReceipt : undefined;
  // Keep the list buttons mounted while refreshed receipts are in flight.
  const rows = Array.isArray(page?.rows) ? [...page.rows] : [];
  for (const pinned of [linked, typeof selectedReceipt === 'object' ? selectedReceipt : null]) {
    if (pinned && !rows.some(row => row.id === pinned.id)) rows.push(pinned);
  }
  rows.sort((left, right) => right.startedAt - left.startedAt);
  const activeRow = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const row = activeRow.current;
    const nav = row?.parentElement;
    if (!row || !nav) return;
    const reveal = () => {
      const item = row.getBoundingClientRect();
      const list = nav.getBoundingClientRect();
      nav.scrollLeft += Math.min(0, item.left - list.left) + Math.max(0, item.right - list.right);
      nav.scrollTop += Math.min(0, item.top - list.top) + Math.max(0, item.bottom - list.bottom);
    };
    reveal();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(reveal);
    observer?.observe(nav);
    return () => observer?.disconnect();
  }, [lookupId, list, linked]);
  return <div className="automation-run-browser">
    <nav className="automation-run-list" aria-label="选择运行">
      {list === 'error' && <div role="alert">无法读取运行列表。<Button size="small" onClick={() => setListAttempt(value => value + 1)}>重试列表</Button></div>}
      {rows.map(run => {
        const status = automationRunStatus(item, run);
        const missedSlot = run.status === 'missed' ? run.scheduledAt : undefined;
        const time = missedSlot ?? run.startedAt;
        const selected = lookupId === run.id;
        return <button key={run.id} type="button" aria-pressed={selected} ref={selected ? activeRow : undefined} onClick={() => onSelect(run.id)}>
          <time title={(missedSlot != null ? '原定 ' : '') + new Date(time * 1000).toLocaleString()}>{formatScheduleTime(time)}</time>
          <span className={`automation-status ${status.tone}`}><i aria-hidden="true" />{status.label}</span>
        </button>;
      })}
      {Array.isArray(list) && list.length === 20 && <small>列表显示最近及待处理的 20 条记录。</small>}
    </nav>
    <section className="automation-run-detail" aria-label="回执详情" tabIndex={0}>
      {exact && exact !== 'error' ? <RunEvidence item={item} run={exact} review={review} />
        : exact === 'error' ? <div><p role="alert">无法读取运行记录。</p><Button onClick={() => setExactAttempt(value => value + 1)}>重试</Button></div>
        : exact === null ? <p role="status">找不到这次运行记录。</p>
        : lookupId || list === 'loading' ? <p role="status">正在读取运行记录…</p>
        : list !== 'error' && <p role="status">尚无运行记录</p>}
    </section>
  </div>;
}

function TaskDetails({ item, planSetting }: { item: Automation; planSetting?: ReactNode }) {
  if (item.executorKind !== 'script' && item.executorKind !== 'maa') {
    return <section className="automation-plan-config"><h4>任务说明</h4>
      <p className="automation-description-full">{item.prompt?.trim() ? item.prompt : '未填写任务说明。'}</p>
    </section>;
  }
  return <section className="automation-plan-config"><h4>执行配置</h4>
    <dl className="automation-detail-fields">
      {item.executorKind === 'script' ? <>
        {(item.scriptSteps?.length ? item.scriptSteps : [item]).map((step, index) =>
          <Fragment key={index}>
            <dt>{item.scriptSteps?.length ? '脚本 ' + (index + 1) : '脚本副本'}</dt><dd><code>{step.scriptPath || '未配置脚本'}</code></dd>
            {step.workingDir && <><dt>工作目录</dt><dd><code>{step.workingDir}</code></dd></>}
            {!!step.scriptArgs?.length && <><dt>启动参数</dt><dd>
              <ol>{step.scriptArgs.map((argument, i) => <li key={i}><code>{argument || '""'}</code></li>)}</ol>
            </dd></>}
          </Fragment>)}
        {item.modelInstruction && <>
          <dt>AngelBot</dt><dd className="automation-description-full">{item.modelInstruction}</dd>
          <dt>输入</dt><dd>所有脚本成功后的标准输出</dd>
        </>}
      </> : <>
        <dt>执行内容</dt><dd>MAA 当前勾选的任务队列</dd>
        {item.permissionSummary && <><dt>已授予的权限</dt><dd>{item.permissionSummary}</dd></>}
      </>}
      {item.timeoutSeconds > 0 && <><dt>超时</dt><dd>{item.timeoutSeconds} 秒</dd></>}
    </dl>
    {planSetting}
  </section>;
}

export function AutomationHistory({ item, revision, refreshVersion, onClose, children, planSetting, focusHistory = false, runId, review }: {
  item: AutomationDashboardItem;
  revision: string;
  refreshVersion: number;
  onClose: () => void;
  children: ReactNode;
  planSetting?: ReactNode;
  focusHistory?: boolean;
  runId?: string;
  review: RunReview;
}) {
  const [tab, setTab] = useState<'plan' | 'history'>(runId || focusHistory ? 'history' : 'plan');
  const [selectedId, setSelectedId] = useState(runId);
  const groupId = useId();
  return <Dialog open title={<>{item.title}<span className="automation-description-kind"> · 任务详情</span></>}
    onClose={onClose} className="automation-history-dialog automation-description-dialog" initialFocusSelector="[role='tab'][aria-selected='true']">
    <div role="tablist" aria-label="任务详情视图" className="automation-detail-tabs">
      {(['plan', 'history'] as const).map(id => <button key={id} type="button" role="tab" id={groupId + id}
        aria-selected={tab === id} aria-controls={groupId + '-panel'} tabIndex={tab === id ? 0 : -1}
        onClick={() => setTab(id)} onKeyDown={event => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const next = event.key === 'Home' ? 'plan' : event.key === 'End' ? 'history' : id === 'plan' ? 'history' : 'plan';
          setTab(next);
          document.getElementById(groupId + next)?.focus();
        }}>{id === 'plan' ? '计划' : '运行记录'}</button>)}
    </div>
    <div role="tabpanel" id={groupId + '-panel'} aria-labelledby={groupId + tab} className="automation-detail-panel">
      {tab === 'plan' ? <section className="automation-history-content" tabIndex={0} aria-label="任务详情">
        {children}<TaskDetails item={item} planSetting={planSetting} />
      </section> : <section className="automation-history-content automation-receipts-panel" aria-label={runId ? '本次运行' : '运行记录'}>
        <HistoryEntries key={JSON.stringify([item.id, item.workspaceId])} item={item} revision={revision} refreshVersion={refreshVersion} runId={runId} review={review} selectedId={selectedId} onSelect={setSelectedId} />
      </section>}
    </div>
    <div className="automation-history-actions"><Button onClick={onClose}>关闭</Button></div>
  </Dialog>;
}
