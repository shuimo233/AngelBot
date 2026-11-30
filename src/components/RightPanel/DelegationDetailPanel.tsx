import { useEffect, useMemo, useRef, useState } from 'react';
import {
  getWorkspaceDelegationDetail,
  type WorkspaceActivityItem,
  type WorkspaceDelegationDetail,
} from '$lib/commands/workspace-activity';
import { useWorkspaceActivityStore } from '$stores/workspaceActivity';
import { DocumentReadingPreview, documentPreviewKind } from '../DocumentReadingPreview';
import { buildDelegationDiff } from './delegation-diff';
import { SourcePreview } from './SourcePreview';
import './DelegationDetailPanel.css';

interface Props {
  workspaceId: string;
  sessionId: string;
  delegationId: string;
  item?: WorkspaceActivityItem;
  cursor?: number;
  onBack: () => void;
  onReview: (messageId: string, toolCallId: string) => void;
  onApply: (messageId: string, toolCallId: string) => Promise<void>;
}

type Preview = WorkspaceDelegationDetail['previews'][number];
const statuses: Record<WorkspaceActivityItem['status'], string> = {
  running: '执行中', queued: '等待执行', awaitingConfirmation: '等待确认',
  awaitingSummary: '整理结果中', awaitingReview: '审校中', materializationPending: '等待写入',
  needsDecision: '需要处理', completed: '已完成', failed: '未完成', cancelled: '已取消', unknown: '状态待核对',
};

function FullVersions({ file, delivered }: { file: Preview; delivered: boolean }) {
  const [afterVersion, setAfterVersion] = useState(delivered);
  const showAfter = file.after !== null && (afterVersion || file.before === null);
  return <>
    <div className="delegation-views" role="group" aria-label="文件版本">
      {file.before !== null && <button aria-pressed={!showAfter} onClick={() => setAfterVersion(false)}>{file.after === null ? '删除前内容' : '改动前'}</button>}
      {file.after !== null && <button aria-pressed={showAfter} onClick={() => setAfterVersion(true)}>改动后</button>}
    </div>
    <p className="delegation-note">改动范围较大，按完整版本查看。</p>
    <SourcePreview path={file.path} content={(showAfter ? file.after : file.before) ?? ''} />
  </>;
}

function SourceComparison({ file, delivered }: { file: Preview; delivered: boolean }) {
  const readable = file.after !== null && Boolean(documentPreviewKind(file.path));
  const [view, setView] = useState<'diff' | 'reading' | 'source'>(delivered ? (readable ? 'reading' : 'source') : 'diff');
  const [selected, setSelected] = useState(0);
  const comparison = useMemo(() => buildDelegationDiff(file.before, file.after), [file.before, file.after]);
  if (!comparison && !readable) return <FullVersions file={file} delivered={delivered} />;
  const hunks = comparison?.hunks ?? [];
  const position = Math.min(selected, Math.max(0, hunks.length - 1));
  const current = hunks[position];
  return <>
    <div className="delegation-views" role="group" aria-label="文件视图">
      <button aria-pressed={view === 'diff'} onClick={() => setView('diff')}>改动对比</button>
      {readable && <button aria-pressed={view === 'reading'} onClick={() => setView('reading')}>阅读</button>}
      <button aria-pressed={view === 'source'} onClick={() => setView('source')}>{file.after === null ? '删除前内容' : readable ? '源码' : '文件内容'}</button>
    </div>
    {view === 'reading' && file.after !== null
      ? <div className="delegation-reading"><DocumentReadingPreview path={file.path} content={file.after} allowWorkspaceLinks={delivered} /></div>
      : view === 'source' ? <SourcePreview path={file.path} content={file.after ?? file.before ?? ''} />
      : !comparison ? <FullVersions file={file} delivered={delivered} />
      : current ? <>
        {hunks.length > 1 && <nav className="delegation-diff-nav" aria-label="改动导航">
          <span role="status" aria-label="当前改动">{position + 1} / {hunks.length}</span>
          <button type="button" disabled={position === 0} onClick={() => setSelected(position - 1)}>上一处</button>
          <button type="button" disabled={position === hunks.length - 1} onClick={() => setSelected(position + 1)}>下一处</button>
        </nav>}
        <div key={position} className="delegation-code" tabIndex={0} aria-label="文件改动">
          {current.lines.map((line, index) => <div key={index} className={'delegation-line ' + line.type}>
            <span aria-hidden="true" title={line.type === 'removed' ? '原文件行号' : '修改后行号'}>{line.number}</span>
            <code>{line.type === 'added' ? '+' : line.type === 'removed' ? '−' : ' '} {line.text}</code>
          </div>)}
        </div>
      </> : <p className="delegation-note">{file.before === null ? '新增空文件' : file.after === null ? '删除空文件' : '文件内容相同'}</p>}
  </>;
}

export function DelegationDetailPanel(props: Props) {
  return <Detail key={JSON.stringify([props.workspaceId, props.sessionId, props.delegationId])} {...props} />;
}

const previewIssueText: Record<NonNullable<WorkspaceDelegationDetail['previewIssue']>['reason'], string> = {
  too_large: '文件超过 32 KiB 预览上限。',
  binary: '二进制文件，无法显示文本预览。',
  non_utf8: '文件使用非 UTF-8 编码，无法显示文本预览。',
  not_regular: '此路径不是普通文件，无法预览。',
  missing: '审校快照中找不到此文件。',
  unavailable: '暂时无法读取此文件的审校快照。',
};

function Detail({ workspaceId, sessionId, delegationId, item, cursor, onBack, onReview, onApply }: Props) {
  const [detail, setDetail] = useState<WorkspaceDelegationDetail | null>(null);
  const [loadedPath, setLoadedPath] = useState<string>();
  const [error, setError] = useState('');
  const [applyError, setApplyError] = useState('');
  const [revision, setRevision] = useState(0);
  const [filePath, setFilePath] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState('');
  const lock = useRef(false);
  const title = useRef<HTMLHeadingElement>(null);
  const decision = useWorkspaceActivityStore(s => s.workspaceId === workspaceId && s.sessionId === sessionId
    ? s.projection?.pendingDecisions.find(d => d.workId === delegationId) : undefined);
  useEffect(() => { title.current?.focus(); }, []);
  useEffect(() => {
    let current = true;
    getWorkspaceDelegationDetail(workspaceId, sessionId, delegationId, filePath).then(result => {
      if (current) {
        setDetail(result);
        setLoadedPath(filePath ?? result.files[0]);
        setError('');
      }
    }).catch(() => { if (current) { setDetail(null); setError('暂时无法读取这项任务'); } });
    return () => { current = false; };
  }, [workspaceId, sessionId, delegationId, filePath, cursor, item?.updatedAt, revision]);
  const work = detail?.item ?? item;
  const path = filePath ?? detail?.files[0];
  const preview = detail?.previews.find(p => p.path === path);
  const previewIssue = detail?.previewIssue;
  const issueText = previewIssue && previewIssue.path === path ? previewIssueText[previewIssue.reason] : '此文件暂无可用预览';
  const fileCount = detail?.files.length ?? 0;
  const approval = detail?.approval;
  const writable = approval && detail.handoffStatus === 'confirmation_pending';
  const applied = detail?.handoffStatus === 'materialized';
  const writing = busy || (!!approval && approval.callId === submitted);
  const label = applied ? '已写入项目' : writable ? '待写入' : work ? (work.status === 'running' && work.activity || statuses[work.status]) : '';
  async function apply() {
    if (!writable || writing || lock.current) return;
    lock.current = true; setBusy(true); setApplyError('');
    try {
      await onApply(approval.messageId, approval.callId);
      setSubmitted(approval.callId);
    } catch (reason) { setApplyError(reason instanceof Error ? reason.message : '写入结果待核对'); }
    finally { lock.current = false; setBusy(false); setRevision(value => value + 1); }
  }
  return <section className="delegation-detail" aria-label="委派任务详情">
    <div className="delegation-content">
      <button type="button" className="delegation-back" onClick={onBack}>‹ 任务列表</button>
      <h3 ref={title} tabIndex={-1}>{work?.goal || '任务详情'}</h3>
      {label && <p className="delegation-phase">{label}</p>}
      {error ? <div role="alert">{error} <button onClick={() => { setFilePath(undefined); setRevision(n => n + 1); }}>重新读取</button></div>
        : !detail ? <p role="status">正在读取任务…</p> : <>
          {work?.summary && work.summary !== work.goal && <p className="delegation-summary">{work.summary}</p>}
          {decision && <div className="delegation-questions">
            {[...new Set([...decision.questions, ...decision.risks])].filter(Boolean).map(text => <p key={text}>{text}</p>)}
          </div>}
          {detail.files.length > 0 && <section aria-label="改动文件" className="delegation-files">
            <h4>改动文件 <small>{detail.files.length}</small></h4>
            {detail.files.length > 1 && <div className="delegation-picker" aria-label="选择文件">{detail.files.map(p =>
              <button key={p} aria-pressed={p === path} onClick={() => setFilePath(p)}>{p}</button>)}</div>}
            <div className="delegation-document">
              <div className="delegation-path"><strong>{path?.split('/').pop()}</strong>
                {path?.includes('/') && <span>{path.slice(0, path.lastIndexOf('/') + 1)}</span>}</div>
              {loadedPath !== path ? <p role="status" className="delegation-note">正在读取文件…</p>
                : preview ? <SourceComparison key={JSON.stringify([path, applied])} file={preview} delivered={applied} />
                  : <p className="delegation-note">{issueText}
                    {previewIssue?.path === path && previewIssue?.reason === 'unavailable' &&
                      <button type="button" className="delegation-link" onClick={() => setRevision(n => n + 1)}>重读文件</button>}
                  </p>}
            </div>
          </section>}
          {detail.files.length === 0 && work?.status === 'completed' && !work.summary && <p className="delegation-summary">这次任务没有记录交付文件。</p>}
          {work?.reviewerStatus === 'passed' && <p className="delegation-reviewed">✓ 独立审校已通过</p>}
        </>}
    </div>
    {approval && <footer className="delegation-footer">
      <button className="delegation-link" onClick={() => onReview(approval.messageId, approval.callId)}>在对话中查看</button>
      {writable && <button className="delegation-apply" disabled={writing} onClick={() => void apply()}>{busy ? '写入中…' : writing ? '已提交' : fileCount > 1 ? `写入全部 ${fileCount} 个文件` : '写入项目'}</button>}
      {applyError && <p role="alert">{applyError}</p>}
    </footer>}
  </section>;
}
