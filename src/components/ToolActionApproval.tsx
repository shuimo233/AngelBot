import { useEffect, useState } from 'react';
import { getDesktopTrustedApps, type TrustedDesktopApp } from '$lib/commands/desktop';
import { applicationIdForToolConfirmation, CODEX_DELEGATION_NOTICE, codexDelegationGoal, fileEditForPreview, fileWriteForPreview, getToolConfirmationSummary, mcpArgumentsForPreview, memoryContentForPreview, projectCommandForPreview } from '$lib/tool-confirmation';
import { DocumentReadingPreview, documentPreviewKind } from './DocumentReadingPreview';
import { IconButton } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { parseMcpToolIdentity } from '$lib/tool-display';
import { PENDING_ACTIONS_BLOCKED_MESSAGE } from '$lib/tool-action-result';
import '../styles/content-block-renderer.css';

let appLookupInFlight: Promise<TrustedDesktopApp[]> | undefined;

function readPendingTrustedApps() {
  appLookupInFlight ??= getDesktopTrustedApps().finally(() => { appLookupInFlight = undefined; });
  return appLookupInFlight;
}

type TrustedAppTarget = { app: TrustedDesktopApp; distinguishByPath: boolean };

function PendingEditPreview({ path, before, after }: { path: string; before: string; after: string }) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return <div className="edit-approval-summary">
    <bdi title={path}>{path.split(/[\\/]/).at(-1) || path}</bdi>
    <button type="button" className="document-approval-entry edit-approval-entry" aria-haspopup="dialog"
      onClick={() => setOpen(true)}>查看修改</button>
    <Dialog open={open} title={`修改预览 · ${path}`} className="edit-approval-dialog" onClose={close}
      initialFocusSelector=".edit-approval-changes" headerActions={
        <IconButton size="small" label="关闭预览" onClick={close}>
          <svg viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            <path d="m6 6 12 12M18 6 6 18" />
          </svg>
        </IconButton>
      }>
      <div className="edit-approval-changes" role="region" aria-label="修改前后对照" tabIndex={0}>
        <h4>拟替换片段</h4>
        <pre>{before}</pre>
        <h4>替换为</h4>
        {after === '' ? <p>删除该片段</p> : <pre>{after}</pre>}
      </div>
    </Dialog>
  </div>;
}

function PendingDocumentPreview({ path, content }: { path: string; content: string }) {
  const [view, setView] = useState<'reading' | 'source' | null>(null);

  return <>
    <button type="button" className="document-approval-entry" aria-haspopup="dialog" onClick={() => setView('reading')}>预览文档</button>
    <Dialog open={view !== null} title={path} className="document-approval-dialog" overlayClassName="document-approval-backdrop" onClose={() => setView(null)}>
      <div className="document-approval-toolbar">
        <button type="button" onClick={() => setView(view === 'reading' ? 'source' : 'reading')}>
          {view === 'reading' ? '查看原文' : '阅读预览'}
        </button>
        <button type="button" onClick={() => setView(null)}>关闭预览</button>
      </div>
      <div className="document-approval-page" role="region" aria-label="拟写入的正文" tabIndex={0} key={view}>
        {view === 'source' ? <pre>{content}</pre> : <DocumentReadingPreview path={path} content={content} allowWorkspaceLinks={false} />}
      </div>
    </Dialog>
  </>;
}

/** Displays the pending payload, not a disk-state or permission attestation.
 * The caller retains the exact message/call identity; execution rechecks scope.
 * Desktop actions keep their separate backend-attested preview.
 */
export function ToolActionApproval({
  toolName, arguments: args, layout, reason, approvalBlocked = false, onResolve,
}: {
  toolName: string;
  arguments: unknown;
  layout: 'compact' | 'stream';
  reason?: string;
  approvalBlocked?: boolean;
  onResolve: (decision: 'approved' | 'rejected') => unknown;
}) {
  const compact = layout === 'compact';
  const [inputOpen, setInputOpen] = useState(false);
  const appId = applicationIdForToolConfirmation(toolName, args);
  const [target, setTarget] = useState<TrustedAppTarget | null>(null);
  const matchedTarget = target?.app.id === appId ? target : null;

  useEffect(() => {
    if (appId === null) return;
    let active = true;
    void readPendingTrustedApps().then((apps) => {
      if (!active) return;
      const app = apps.find((entry) => entry.id === appId);
      const distinguishByPath = app !== undefined && apps.some((entry) => entry.id !== app.id
        && entry.displayName.toLowerCase() === app.displayName.toLowerCase());
      setTarget(app ? { app, distinguishByPath } : null);
    }).catch(() => { if (active) setTarget(null); });
    return () => { active = false; };
  }, [appId]);
  const isMemory = toolName === 'remember_fact';
  const isWrite = toolName === 'write_file';
  const isEdit = toolName === 'edit_file';
  const isCommand = toolName === 'run_project_command';
  const isCodex = toolName === 'delegate_codex_change';
  const goal = isCodex ? codexDelegationGoal(args) : null;
  const write = isWrite ? fileWriteForPreview(args) : null;
  const edit = isEdit ? fileEditForPreview(args) : null;
  const readable = write && write.content.trim() && documentPreviewKind(write.path);
  const content = isMemory ? memoryContentForPreview(args)
    : isWrite ? write?.content ?? null
    : isCommand ? projectCommandForPreview(args) : null;
  const previewLabel = isMemory ? '拟保存的长期记忆' : isCommand ? '拟运行的命令和参数' : isEdit ? '本次修改' : '拟写入的正文';
  const mcp = parseMcpToolIdentity(toolName);
  const mcpInput = mcp ? mcpArgumentsForPreview(args) : null;
  const missingPreview = isEdit ? !edit : (isWrite || isMemory || isCommand) && content === null;
  const unavailable = missingPreview || (mcp !== null && mcpInput === null) || (isCodex && !goal);

  return (
    <div className={compact ? 'agent-run-text-confirmation' : 'content-block-tool-confirmation'} data-document-approval={readable ? true : undefined}>
      <div className={compact ? 'agent-run-confirmation-summary' : 'content-block-tool-confirmation-summary'}>
        {isCodex ? <>
          <strong>{goal ?? '未提供任务目标'}</strong>
          <p className="content-block-tool-confirmation-warning">{CODEX_DELEGATION_NOTICE}</p>
        </> : edit ? <PendingEditPreview key={edit.path} {...edit} />
          : <span>{getToolConfirmationSummary(toolName, args, matchedTarget?.app)}</span>}
        {readable && <PendingDocumentPreview key={write.path} path={write.path} content={write.content} />}
        {matchedTarget?.distinguishByPath && (
          <div className="content-block-tool-confirmation-preview">
            <strong>已登记程序路径</strong>
            <pre role="region" aria-label="已登记程序路径" tabIndex={0}>{matchedTarget.app.executablePath}</pre>
          </div>
        )}
        {mcp && (
          <div className="content-block-tool-confirmation-preview">
            <button type="button" className="agent-step-detail-toggle" aria-expanded={inputOpen} onClick={() => setInputOpen((open) => !open)}>
              {inputOpen ? '收起本次输入' : '查看本次输入'}
            </button>
            {inputOpen && <>
              <pre role="region" aria-label="本次外部工具输入" tabIndex={0}>{mcpInput ?? '无法解析本次输入，请拒绝并重新生成。'}</pre>
              <p className="content-block-tool-confirmation-warning">常见凭据字段已隐藏，其他输入可能含私人内容。输入不证明服务安全、执行后果或任务已完成。</p>
            </>}
          </div>
        )}
        {content !== null && (
          <div className="content-block-tool-confirmation-preview">
            {!readable && <>
              <strong>{previewLabel}</strong>
              <pre role="region" aria-label={previewLabel} tabIndex={0}>{content}</pre>
            </>}
            {!isCommand && <p className="content-block-tool-confirmation-warning">
              {isMemory ? '确认后，相关对话可能引用这条内容。可在记忆设置中暂停召回。' : content === ''
                ? '正文为空，将创建空文件或清空已有文件。'
                : readable ? '同名文件可能被覆盖。' : '将写入以上完整正文；同名文件可能被覆盖。'}
            </p>}
          </div>
        )}
        {missingPreview && (
          <p className="content-block-tool-confirmation-warning" role="alert">
            无法预览{previewLabel}，请拒绝这次请求并重新生成；不会自动重试。
          </p>
        )}
      </div>
      {approvalBlocked && <p role="status">{PENDING_ACTIONS_BLOCKED_MESSAGE}</p>}
      <div className={compact ? 'agent-run-badge-actions' : 'content-block-tool-actions'}>
        <button
          type="button"
          className={compact ? 'agent-inline-btn agent-inline-btn--approve' : 'content-block-tool-btn content-block-tool-btn--approve'}
          disabled={unavailable || approvalBlocked}
          onClick={() => { if (!approvalBlocked) void onResolve('approved'); }}
          title={reason}
        >
          {isCodex ? '交给 Codex' : compact ? '允许一次' : '允许'}
        </button>
        <button
          type="button"
          className={compact ? 'agent-inline-btn agent-inline-btn--reject' : 'content-block-tool-btn content-block-tool-btn--reject'}
          onClick={() => { void onResolve('rejected'); }}
          title={reason}
        >
          {isCodex ? '这次不用' : '拒绝'}
        </button>
      </div>
    </div>
  );
}
