import { Component, Fragment, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useCallback, type ErrorInfo, type ReactNode, type Ref } from 'react';
import { changeFollowUps, MODEL_RETRY_STATUS, useMessagesStore, type LiveBlock, type QueuedFollowUp } from '$stores/messages';
import type { QueueAction } from '$lib/commands/composer-queue';
import { FollowUpQueue } from './Composer/FollowUpQueue';
import { useSessionsStore } from '$stores/sessions';
import { projectCandidatesForMessage, useWorkspacesStore } from '$stores/workspaces';
import { resolveWorkspaceIntent, type Workspace } from '$lib/commands/workspace';
import { usePreferencesStore } from '$stores/preferences';
import { useSettingsStore } from '$stores/settings';
import { ComposerInput, type ComposerInputHandle, type ComposerRouteDecision, type ComposerRouteProject, type ComposerSendResult } from './Composer/ComposerInput';
import { ChatEmptyState, ChatKnowledgeSuggestion, ChatStarterPrompts } from './ChatArea/ChatEmptyState';
import { AUTOMATIONS_UPDATED_EVENT } from '$lib/automation-events';
import type { ChatReplyTarget } from '$lib/chat-reply-notification';
import { ChatHeader } from './ChatArea/ChatHeader';
import { MessageTime } from './ChatArea/MessageTime';
import { ConversationNavigation } from './ChatArea/ConversationNavigation';
import { findTranscriptRow, messagePageBounds, TRANSCRIPT_PAGE_SIZE, useTranscriptWindow } from './ChatArea/useTranscriptWindow';
import { latestResultToReview, unknownResultCalls } from './ChatArea/pendingResultReview';
import { approvalLabel, isAwaitingApproval, latestConversationMessage, TASK_RECOVERY_LABELS } from './ChatArea/mainTaskActivity';
import type { WorkspaceView } from './RightPanel';
import { useThinkingEffortStore } from '$stores/thinkingEffort';
import { resolveConversationModelOptions, useConversationModelOptionsStore } from '$stores/conversationModelOptions';
import { sendMessage, resolveAgentConfirmation, interruptAgent, pauseAgent, resumeAgent, submitSteeringMessage } from '$lib/commands';
import { continueAgentTask, deleteMessage, editAndResendMessage, getMessagePage, searchConversationPage, type MessagePage, type ForegroundInteractionPayload } from '$lib/commands/message';
import { getWorkspaceTaskUnderstanding, type TaskDecisionProjection } from '$lib/commands/task-understanding';
import { MessageActions } from './MessageActions';
import { ContentBlockRenderer, groupBlocksIntoSegments } from './ContentBlockRenderer';
import { locateWorkspaceFile, MessageMarkdown, WorkspaceFileLink, workspaceFilePath } from './MessageMarkdown';
import { completedReplyDeliveries, ReplyFileDelivery } from './CompletedFileTask';
import {
  authoritativeToolResultsByCallId,
  contentBlocksFromDurableEvents,
  getDurableAgentRunEvents,
  subscribeAgentSessionEvents,
} from '$lib/commands/agent-event';
import type { Message, ToolCall, ToolResult, TextAttachment } from '$types';
import { TextAttachmentDetails } from './TextAttachmentDetails';
import { personalityCardForModel } from '$lib/tavern-card';
import { extractSecureWebSearchSetup } from '$lib/web-search-setup';
import { WorkspaceActivityCapsule } from './WorkspaceActivityCapsule';
import { TaskDecisionCard } from './TaskDecisionCard';
import { RuntimeHealthNotice } from './RuntimeHealthNotice';
import { UpdateNotice } from './UpdateNotice';
import { ModelConfigurationNotice } from './ChatArea/ModelConfigurationNotice';
import { formatModelSendError, getModelConfigReadiness, openCurrentModelConnection } from '$lib/model-config';
import { getToolDisplayName, isMemoryDiagnosticTool, parseMcpToolIdentity } from '$lib/tool-display';
import { desktopActionOperation, desktopConfirmationOperation, getToolConfirmationSummary, requiresDesktopActionPreview, requiresDesktopConfirmationPreview } from '$lib/tool-confirmation';
import { isResultUnknown, toolActionReceipt, UNKNOWN_ACTION_CONFIRMATION, unknownCommandReason } from '$lib/tool-action-result';
import { DesktopActionApproval, type DesktopApprovalRecheck, type DesktopApprovalResolution } from './DesktopActionApproval';
import { ToolActionApproval } from './ToolActionApproval';
import { Button, Dialog, IconButton } from '../ui';

const TIMELINE_REPLAY_CONCURRENCY = 4;
const RECENT_TIMELINE_LIMIT = 6;
const EMPTY_FOLLOW_UPS: QueuedFollowUp[] = [];

const isStopPending = (sessionId: string) => useMessagesStore.getState().stoppingSessions.has(sessionId);

function followUpsCanContinue(reply: Message) {
  return reply.role === 'assistant' && Boolean(reply.content.trim())
    && (!reply.taskRun || reply.taskRun.status === 'completed')
    && ![...authoritativeToolResultsByCallId(reply.toolResults ?? []).values()]
      .some((result) => result.confirmationRequired && result.confirmationStatus === 'pending');
}

// ─── Tool Display Helpers ──────────────────────────────────────────────────────

function formatArgValue(v: unknown): string {
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v); } catch { return String(v); }
}

// ─── Tool Executing Indicator ─────────────────────────────────────────────────

const INTERNAL_TOOL_NAMES = new Set(['record_task_understanding', 'pending_user_message']);
const isInternalTool = (toolName: string) => INTERNAL_TOOL_NAMES.has(toolName);
const isRestrictedNetworkExploration = (toolName: string) => toolName === 'delegate_network_exploration';

/**
 * A failed confirmation IPC request has not changed the durable decision.
 * Restore its local control instead of presenting a false terminal result.
 */
export function restoreRetryableLiveConfirmation(
  blocks: LiveBlock[],
  callId: string,
): LiveBlock[] {
  return blocks.map((block) => (
    block.kind === 'tool_call' && block.callId === callId
      ? {
          ...block,
          status: 'needs_approval',
          error: '确认处理失败，请重新检查后重试',
        }
      : block
  ));
}

function markUnknownLiveConfirmation(blocks: LiveBlock[], callId: string): LiveBlock[] {
  return blocks.map((block) => block.kind === 'tool_call' && block.callId === callId
    ? { ...block, status: 'failed', error: UNKNOWN_ACTION_CONFIRMATION }
    : block);
}

function markUnknownPersistedConfirmation(messageId: string, callId: string): void {
  useMessagesStore.setState((state) => ({
    messages: state.messages.map((message) => {
      if (message.id !== messageId) return message;
      const toolName = message.toolCalls?.find((tool) => tool.id === callId)?.name;
      if (!toolName || (toolName !== 'run_project_command'
        && !requiresDesktopActionPreview(toolName) && !toolName.startsWith('mcp_'))) return message;
      const result: ToolResult = {
        callId,
        toolName,
        success: false,
        output: UNKNOWN_ACTION_CONFIRMATION,
        error: UNKNOWN_ACTION_CONFIRMATION,
        confirmationRequired: false,
        confirmationStatus: 'unknown',
      };
      return {
        ...message,
        toolResults: [...(message.toolResults ?? []).filter((item) => item.callId !== callId), result],
        taskRun: message.taskRun ? {
          ...message.taskRun,
          status: 'needs_attention',
          confirmationState: 'unknown',
          resumable: false,
        } : undefined,
      };
    }),
  }));
}

const ToolExecutingIndicator = ({ toolName }: { toolName: string }) => {
  if (isInternalTool(toolName) || isMemoryDiagnosticTool(toolName)) return null;
  return (
    <div className="tool-executing-indicator">
      <span className="spinner spinner-sm"></span>
      <span>正在执行 <strong>{getToolDisplayName(toolName)}</strong>…</span>
    </div>
  );
};

/** Small inline SVG icon for badge status */
function InlineStatusIcon({ status }: { status: string }) {
  if (status === 'completed') {
    return (
      <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
        <path d="M2 5.5L4 7.5L8 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (status === 'failed') {
    return (
      <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
        <path d="M3 3L7 7M7 3L3 7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    );
  }
  if (status === 'needs_approval') {
    return (
      <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
        <circle cx="5" cy="5" r="4" stroke="currentColor" strokeWidth="1.2" />
        <rect x="4" y="4" width="2" height="2" rx="0.5" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
      <circle cx="5" cy="5" r="3.5" stroke="currentColor" strokeWidth="1" opacity="0.4" />
      <circle cx="5" cy="5" r="2" fill="currentColor" />
    </svg>
  );
}


function parseToolArguments(tool: ToolCall): Record<string, unknown> {
  try {
    if (typeof tool.arguments === 'string') {
      return JSON.parse(tool.arguments);
    }
    if (typeof tool.arguments === 'object' && tool.arguments !== null) {
      return tool.arguments as Record<string, unknown>;
    }
  } catch {
    return { raw: tool.arguments };
  }
  return {};
}

class AgentRunDetailsBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Agent run details failed to render', error, info);
  }

  render() {
    if (this.state.failed) {
      return <div className="agent-run-details-fallback" role="status">技术详情暂时无法显示；对话和运行记录仍可继续使用。</div>;
    }
    return this.props.children;
  }
}

function truncateTechnicalOutput(output: unknown, limit = 4_000): string {
  const text = typeof output === 'string' ? output : formatArgValue(output);
  return text.length > limit ? `${text.slice(0, limit)}\n… 输出已截断` : text;
}

function isFailedToolResult(toolName: string, result?: ToolResult): boolean {
  return result?.success === false
    && result.confirmationStatus !== 'pending'
    && result.confirmationStatus !== 'cancelled'
    && result.confirmationStatus !== 'rejected'
    && toolActionReceipt(toolName, result)?.status !== 'result_unknown';
}

function isChatVisibleTool(toolName: string, result?: ToolResult) {
  return !isInternalTool(toolName) && (!isMemoryDiagnosticTool(toolName) || (result && (
    isFailedToolResult(toolName, result) || isAwaitingApproval(result) || isResultUnknown(result)
    || result.confirmationStatus === 'rejected' || result.verification?.matched === false
  )));
}

function isRetainedHistoryReceipt(tool: ToolCall, result?: ToolResult) {
  // Mirror the host's retained_original_history_receipt. A local checkpoint
  // that had no effect is diagnostic detail, unlike a tool failure or denial.
  if (tool.name !== 'context_compaction' || !/^context-compaction-(?:0|[1-9]\d*)$/.test(tool.id)
    || result?.toolName !== tool.name || result.callId !== tool.id || result.success
    || result.confirmationRequired || result.confirmationStatus || result.verification?.matched === false
    || result.output !== 'Context compaction failed: checkpoint did not reduce the context; original history retained') return false;
  const args = parseToolArguments(tool);
  const tokens = args.before_tokens;
  return Object.keys(args).length === 1 && typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens > 0;
}

const AgentStepTechnicalDetails = ({
  tool,
  result,
  recalled,
}: {
  tool: ToolCall;
  result?: ToolResult;
  recalled: string[];
}) => {
  const [argumentsOpen, setArgumentsOpen] = useState(false);
  const [outputOpen, setOutputOpen] = useState(false);
  const pendingDesktopOperation = desktopConfirmationOperation(tool.name, tool.arguments);
  const redactPendingDesktopAction = requiresDesktopConfirmationPreview(tool.name, tool.arguments)
    && result?.confirmationRequired && result.confirmationStatus === 'pending';
  const redactNetworkScope = isRestrictedNetworkExploration(tool.name) || redactPendingDesktopAction;
  const args = redactNetworkScope ? {} : parseToolArguments(tool);
  const output = result?.success ? result.output : result?.error ?? result?.output;
  const failed = result?.success === false && result.confirmationStatus !== 'rejected';

  return (
    <div className="agent-step-technical-details">
      {redactNetworkScope ? (
        <div className="agent-step-arguments">
          <code>{tool.name}</code>
          <div className="agent-step-args">
            <span>{redactPendingDesktopAction
              ? pendingDesktopOperation === 'image'
                ? '授权应用以实时预检卡片为准；本次核对不读取或截取窗口。'
              : pendingDesktopOperation !== 'draft' && pendingDesktopOperation !== 'field'
                ? '目标窗口和待操作控件以实时预检卡片为准。'
                : '目标窗口和待填写内容以实时预检卡片为准。'
              : getToolConfirmationSummary(tool.name, tool.arguments)}</span>
          </div>
        </div>
      ) : (
        <>
          <button
            type="button"
            className="agent-step-detail-toggle"
            aria-expanded={argumentsOpen}
            onClick={() => setArgumentsOpen((open) => !open)}
          >
            {argumentsOpen ? '收起调用参数' : '查看调用参数'}
          </button>
          {argumentsOpen && (
            <div className="agent-step-arguments">
              <code>{tool.name}</code>
              {Object.keys(args).length > 0 && (
                <div className="agent-step-args">
                  {Object.entries(args).map(([key, value]) => (
                    <span key={key}>
                      <strong>{key}</strong>: {formatArgValue(value)}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      )}

      {recalled.length > 0 && (
        <div className="agent-recalled-memories">
          <span className="agent-recalled-label">已检索的记忆</span>
          {recalled.map((memory, memoryIndex) => (
            <div className="agent-recalled-memory" key={`${tool.id}-${memoryIndex}`}>
              {memory}
            </div>
          ))}
          <div>
            <button type="button" className="agent-step-detail-toggle"
              onClick={() => window.dispatchEvent(new CustomEvent('open-settings', { detail: 'memory' }))}>
              查看与更正已保存的记忆
            </button>
          </div>
        </div>
      )}

      {!redactNetworkScope && result && recalled.length === 0 && output != null && (
        <div className={`agent-step-output ${failed ? 'error' : ''}`}>
          {failed && result.error && !editConflict(tool.name, result) && (
            <div className="agent-step-output-summary">{truncateTechnicalOutput(result.error, 600)}</div>
          )}
          {/* Issue #102: post-call verifier mismatch — render a red note
              that calls out the disk-truth gap. Soft warning, not a hard
              block. */}
          {result.success && result.verification && result.verification.matched === false && (
            <div className="agent-step-verification-mismatch">
              [验证失败] {result.verification.target} —{' '}
              {result.verification.note || '工具声称成功，但磁盘上未找到产物'}
            </div>
          )}
          <button
            type="button"
            className="agent-step-detail-toggle"
            aria-expanded={outputOpen}
            onClick={() => setOutputOpen((open) => !open)}
          >
            {outputOpen ? '收起工具输出' : '查看工具输出'}
          </button>
          {outputOpen && <pre>{truncateTechnicalOutput(output)}</pre>}
        </div>
      )}
    </div>
  );
};

function getStepVerb(toolName: string) {
  return getToolDisplayName(toolName);
}

function ToolActionReceipts({
  toolCalls = [],
  toolResults = [],
  showUnknown = true,
}: {
  toolCalls?: ToolCall[];
  toolResults?: ToolResult[];
  showUnknown?: boolean;
}) {
  const results = authoritativeToolResultsByCallId(toolResults);
  const receipts = toolCalls.flatMap((tool) => {
    const receipt = toolActionReceipt(tool.name, results.get(tool.id));
    return receipt && (showUnknown || receipt.status !== 'result_unknown') ? [{ tool, receipt }] : [];
  });
  if (receipts.length === 0) return null;

  return (
    <div className="desktop-action-receipts" role="list" aria-label="操作结果">
      {receipts.map(({ tool, receipt }) => (
        <div className={`desktop-action-receipt desktop-action-receipt--${receipt.status}`} role="listitem" key={tool.id}>
          <div className="desktop-action-receipt-heading">
            <strong>{getToolDisplayName(tool.name)}</strong>
            <span>{receipt.label}</span>
          </div>
          <p>{receipt.explanation}</p>
        </div>
      ))}
    </div>
  );
}

// Only collapse complete host-authored notices on matching saved runs.
// Preserve the message itself for copying, export, search and continuation.
const INTERRUPTED_NOTICE = '上次运行中断，进度已保留。';
const AUTO_CONTINUE_STATUS = '正在继续上次任务';
// A failed IPC may already have reached the host. Never retry it on rerender
// or another visit to this chat. The host owns durable admission across boots.
const attemptedStartupReplies = new Set<string>();

const MODEL_NOTICES = new Map([
  ['模型请求未能完成。任务状态已安全保留，请检查模型连接后继续。', '模型请求未完成'],
  ['模型请求未完成。请检查模型连接，恢复后可继续任务。', '模型请求未完成'],
  ['模型服务连接失败或请求超时。请检查网络与系统代理，连接恢复后可继续任务。', '连接失败或超时，请检查网络与系统代理'],
  ['模型输出中途断开。连接恢复后可继续任务。', '模型回复中断'],
  ['等待模型服务响应超时。请检查网络，连接恢复后可继续任务。', '模型响应超时，请检查网络'],
  ['模型服务暂时不可用。服务恢复后可继续任务。', '模型服务暂时不可用'],
  ['模型请求过于频繁。稍等片刻后可继续任务。', '模型请求过于频繁，请稍后再试'],
]);

function compactRunTitle(message: Message) {
  const run = message.taskRun;
  if (message.role !== 'assistant' || run?.id !== message.id) return;
  const text = message.content.trim();
  if (run.status === 'needs_attention' && text === INTERRUPTED_NOTICE) return '上次进度已保留';
  if (run.status === 'stopped' && text === '本次运行已停止。已完成的操作记录已保留；结果未确认的操作请先核对，不会自动重试。') {
    return TASK_RECOVERY_LABELS.stopped;
  }
  if (run.status === 'needs_attention' || run.status === 'provider_unavailable' || run.status === 'failed') {
    return MODEL_NOTICES.get(text.replace(/\s*此前已完成的操作结果已保留，不会自动重做。$/u, ''));
  }
}

function RunTitle({ children, stopped = false }: { children: ReactNode; stopped?: boolean }) {
  return (
    <strong className="task-recovery-title">
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5">
        <circle cx="10" cy="10" r="8" />
        {stopped ? <rect x="7" y="7" width="6" height="6" rx="1" fill="currentColor" stroke="none" />
          : <path d="M10 6v5m0 3v.1" strokeLinecap="round" />}
      </svg>
      {children}
    </strong>
  );
}

function ResultReviewCard({ message, onOpenFiles, cardRef }: {
  message: Message;
  onOpenFiles?: () => void;
  cardRef?: Ref<HTMLElement>;
}) {
  const calls = unknownResultCalls(message);
  const call = calls.length === 1 ? calls[0] : undefined;
  const file = call && ['write_file', 'edit_file'].includes(call.name)
    ? workspaceFilePath(parseToolArguments(call).path)
    : null;
  const allWorkspaceActions = calls.every(({ name }) => ['run_project_command', 'write_file', 'edit_file'].includes(name));
  const commandReason = call?.name === 'run_project_command'
    ? unknownCommandReason(authoritativeToolResultsByCallId(message.toolResults ?? []).get(call.id))
    : undefined;
  const detail = commandReason ?? (call?.name === 'prepare_message_draft' ? '草稿可能已写入。请先到目标应用核对。'
    : call?.name === 'set_trusted_app_text' ? '输入框可能已改动。请先到目标应用核对。'
    : allWorkspaceActions ? '工作区文件可能已改动。请先核对实际结果，再决定下一步。'
    : '操作可能已经生效。请先核对目标应用或服务，再决定下一步。');
  return (
    <section className="task-recovery-card task-result-review" aria-label="核对操作结果"
      tabIndex={cardRef ? -1 : undefined} ref={cardRef}>
      <div className="task-recovery-header">
        <RunTitle>结果待核对</RunTitle>
        {onOpenFiles && allWorkspaceActions && (
          <button type="button" onClick={file ? event => locateWorkspaceFile(file, event.currentTarget) : onOpenFiles}>
            {file ? '核对目标文件' : '查看工作区文件'}
          </button>
        )}
      </div>
      <p>{detail}</p>
      {file && <p className="task-result-review__path">{file}</p>}
    </section>
  );
}

type TaskRecoveryAction = 'continue' | 'resultsOnly';
// Keep the affordance aligned with foreground_results_reply.rs; the backend
// still decides eligibility from the authoritative journal.
const RESULTS_REPLY_SOURCES = new Set(['read_file', 'list_workspace_items', 'recall_conversation', 'read_conversation', 'read_tool_result']);

function hasSavedWebSearchSource(output: string | undefined): boolean {
  try {
    const data = JSON.parse(output ?? '');
    return data?.kind === 'web_search_evidence' && data.trust === 'untrusted_external'
      && typeof data.provider === 'string' && typeof data.truncated === 'boolean'
      && Array.isArray(data.results) && data.results.some((item: unknown) => {
        if (typeof item !== 'object' || !item) return false;
        const { title, url, snippet } = item as Record<string, unknown>;
        if (typeof title !== 'string' || typeof snippet !== 'string' || typeof url !== 'string' || url.length > 2048) return false;
        try {
          const source = new URL(url);
          return ['https:', 'http:'].includes(source.protocol) && !!source.hostname && !source.username && !source.password;
        } catch { return false; }
      });
  } catch { return false; }
}

function taskRecoveryState(message: Message) {
  const results = [...authoritativeToolResultsByCallId(message.toolResults ?? []).values()];
  const unknown = results.some(isResultUnknown);
  const awaitingApproval = results.some(isAwaitingApproval);
  const successful = results.filter((result) => result.success
    && !isInternalTool(result.toolName) && result.toolName !== 'agent_loop'
    && result.confirmationStatus !== 'rejected' && result.confirmationStatus !== 'pending' && result.confirmationStatus !== 'cancelled'
    && result.verification?.matched !== false);
  const run = message.taskRun;
  let action: TaskRecoveryAction | undefined;
  if (run?.id === message.id && run.confirmationState !== 'pending' && !unknown && !awaitingApproval) {
    if (run.resumable) action = 'continue';
    else if (run.status === 'provider_unavailable' && run.resumable === false
      && successful.some(result => RESULTS_REPLY_SOURCES.has(result.toolName)
        || (result.toolName === 'web_search' && hasSavedWebSearchSource(result.output)))) action = 'resultsOnly';
  }
  const canCheckWrittenFiles = run?.status === 'provider_unavailable' && run.confirmationState !== 'pending'
    && action !== 'continue' && !unknown && !awaitingApproval
    && successful.some(result => result.toolName === 'write_file' || result.toolName === 'edit_file');
  return { lastSuccess: successful.filter((result) => !isMemoryDiagnosticTool(result.toolName)).at(-1), unknown, action, canCheckWrittenFiles };
}

function approvedWriteBeforeModelFailure(message: Message, messages: readonly Message[]): string | null {
  if (!message.parentId || message.taskRun?.id !== message.id || message.taskRun.confirmationState === 'pending'
    || (message.taskRun.status !== 'provider_unavailable' && !message.modelRequestFailed)) return null;
  const index = messages.indexOf(message);
  if (index < 1) return null;
  const parent = latestConversationMessage(messages.slice(0, index), message.sessionId);
  if (parent?.role !== 'assistant' || parent.id !== message.parentId || parent.taskRun?.id !== parent.id
    || parent.taskRun.confirmationState !== 'approved') return null;

  const parentResults = authoritativeToolResultsByCallId(parent.toolResults ?? []);
  const currentResults = authoritativeToolResultsByCallId(message.toolResults ?? []);
  if ([...parentResults.values(), ...currentResults.values()].some(result => isResultUnknown(result) || isAwaitingApproval(result))) return null;
  const write = parent.toolCalls?.filter(call => call.name === 'write_file' || call.name === 'edit_file').at(-1);
  if (write?.name !== 'write_file') return null;
  const receipt = parentResults.get(write.id);
  const latest = currentResults.get(write.id) ?? receipt;
  if (![receipt, latest].every(result => result?.toolName === write.name && result.success
    && result.confirmationStatus === 'approved' && result.verification?.matched !== false)) return null;
  return workspaceFilePath(parseToolArguments(write).path);
}

function TaskRecoveryCard({ message, disabled, notice, onRecover, canLocateFiles, approvedWrite, cardRef, byInput, record }: {
  message: Message;
  disabled: boolean;
  notice?: string;
  onRecover: (action: TaskRecoveryAction) => void;
  canLocateFiles: boolean;
  approvedWrite: string | null;
  cardRef: Ref<HTMLElement>;
  byInput: boolean;
  record?: ReactNode;
}) {
  const { lastSuccess, unknown, action, canCheckWrittenFiles } = taskRecoveryState(message);
  const fileOperation = lastSuccess && ['read_file', 'write_file', 'edit_file'].includes(lastSuccess.toolName)
    ? message.toolCalls?.find((tool) => tool.id === lastSuccess.callId && tool.name === lastSuccess.toolName)
    : undefined;
  const path = fileOperation && parseToolArguments(fileOperation)?.path;
  const lastFile = typeof path === 'string' && path.trim() ? path.trim().replace(/\s+/g, ' ') : '';
  const files = message.taskFacts?.modifiedFiles ?? [];
  const lastFilePath = canLocateFiles ? workspaceFilePath(path) : null;
  const lastFileLabel = lastFile.length > 120 ? `${lastFile.slice(0, 120)}…` : lastFile;
  const showLastFileLink = lastFilePath && !files.some(file => workspaceFilePath(file) === lastFilePath);
  const inheritedFile = approvedWrite && approvedWrite !== workspaceFilePath(path)
    && !files.some(file => workspaceFilePath(file) === approvedWrite) ? approvedWrite : null;
  const summary = byInput && message.content.split(/[。\n]/u, 1)[0].trim();
  const title = compactRunTitle(message);
  const stopped = message.taskRun?.status === 'stopped';
  const modelIssue = message.taskRun?.status === 'provider_unavailable' || message.modelRequestFailed
    || (title && !stopped && message.content.trim() !== INTERRUPTED_NOTICE);

  return (
    <section className={byInput ? 'task-recovery-card task-recovery-card--by-input' : 'task-recovery-card'}
      aria-label="任务恢复" tabIndex={-1} ref={cardRef} data-tone={unknown ? 'review' : stopped ? 'quiet' : 'attention'}>
      <div className="task-recovery-header">
        <RunTitle stopped={stopped && !unknown}>{unknown ? '结果待核对' : title
          ?? (byInput ? (summary && summary.length <= 60 ? summary : '上次模型请求未完成')
            : TASK_RECOVERY_LABELS[message.taskRun?.status ?? ''])}</RunTitle>
        {modelIssue && <button type="button" onClick={openCurrentModelConnection}>检查模型连接</button>}
        {action && <button type="button" className="task-recovery-resume" disabled={disabled} onClick={() => onRecover(action)}>
          {action === 'resultsOnly' ? '用已有结果回答' : '继续任务'}
        </button>}
        {record}
      </div>
      {lastSuccess && <p>
        最近成功 · {getToolDisplayName(lastSuccess.toolName)}
        {lastFile && <> · {showLastFileLink ? <WorkspaceFileLink path={lastFilePath}>{lastFileLabel}</WorkspaceFileLink> : lastFileLabel}</>}
      </p>}
      {inheritedFile && <p>中断前已写入 · {canLocateFiles
        ? <WorkspaceFileLink path={inheritedFile}>{inheritedFile}</WorkspaceFileLink> : inheritedFile}</p>}
      {files.length > 0 && <ul aria-label="本轮已修改的文件">
        {files.map((path) => {
          const relativePath = workspaceFilePath(path);
          return <li key={path}>
            {relativePath && canLocateFiles ? <button type="button" className="message-file-link"
              title={`在工作台中定位 ${relativePath}`}
              onClick={event => locateWorkspaceFile(relativePath, event.currentTarget)}>
              {path}
            </button> : path}
          </li>;
        })}
      </ul>}
      {unknown && <p>请先核对实际结果。</p>}
      {canCheckWrittenFiles && <p>连接恢复后，发「继续」即可核对已写文件，接着处理剩余事项。</p>}
      {notice && <p role="alert">{notice}</p>}
    </section>
  );
}

function focusRecoveryCard(card: HTMLElement) {
  card.scrollIntoView?.({ block: 'nearest' });
  card.focus({ preventScroll: true });
}

// Only known pre-write conflicts can promise that this edit did not run.
function editConflict(toolName: string, result?: ToolResult) {
  if (toolName !== 'edit_file' || !result || result.success || isResultUnknown(result)
    || isAwaitingApproval(result) || result.confirmationStatus === 'rejected' || result.confirmationStatus === 'cancelled') return null;
  const reason = result.error || result.output || '';
  if (reason.includes('old_string 在文件中未找到')) {
    return { title: '没找到原文，这处未改', hint: '直接说「重读最新文件，接着改」即可。' };
  }
  if (reason.includes('old_string 匹配多处')) {
    return { title: '原文出现多次，这处未改', hint: '告诉我改哪一处，比如「只改下午那一项」。' };
  }
  return null;
}

/** A user-visible explanation of an audited action, never hidden chain-of-thought. */
function getStepContext(tool: ToolCall, result?: ToolResult) {
  if (result?.confirmationRequired && result.confirmationStatus === 'pending') {
    if (desktopConfirmationOperation(tool.name, tool.arguments) === 'image') return '等待核对授权应用与窗口图像观察范围。';
    const desktopOperation = desktopActionOperation(tool.name, tool.arguments);
    if (requiresDesktopActionPreview(tool.name)) return desktopOperation !== 'draft' && desktopOperation !== 'field'
      ? '等待核对目标窗口和待操作控件。'
      : '等待核对目标窗口和待填写内容。';
    return getToolConfirmationSummary(tool.name, tool.arguments);
  }
  if (result?.confirmationStatus === 'rejected') return '你已拒绝这项操作；未执行该请求，不会自动重试。';
  if (isRestrictedNetworkExploration(tool.name)) {
    if (result?.success === false) return '受限联网探索委派未能建立。';
    if (result?.success) return '已创建受限联网探索委派。';
    return '正在准备受限联网探索委派。';
  }
  const desktopReceipt = toolActionReceipt(tool.name, result);
  if (desktopReceipt) return desktopReceipt.explanation;
  if (result?.success === false) return editConflict(tool.name, result)?.title ?? result.error ?? result.output ?? '该操作未能完成。';
  try {
    const args = JSON.parse(tool.arguments) as Record<string, unknown>;
    const path = typeof args.path === 'string' ? args.path : undefined;
    const query = typeof args.query === 'string' ? args.query : undefined;
    const command = typeof args.command === 'string' ? args.command : undefined;
    if (path) return path;
    if (query) return query.length > 96 ? `${query.slice(0, 96)}…` : query;
    if (command) return command;
  } catch {
    // Raw arguments stay available in technical details; the timeline remains safe.
  }
  return result?.success ? '已完成并记录结果。' : '正在执行此操作。';
}

function getRecoveryHint(toolName: string, result?: ToolResult) {
  const conflict = editConflict(toolName, result);
  if (conflict) return conflict.hint;
  const detail = `${result?.error ?? ''}\n${result?.output ?? ''}`.toLowerCase();
  if (toolName === 'write_file' && /missing (field|required argument)|arguments are invalid/.test(detail)) {
    return '检查操作参数是否包含目标路径和内容，然后重试。';
  }
  if (toolName === 'write_file') return '检查工作目录，并确认目标路径位于允许的工作区内。';
  if (toolName === 'recall_memories') return '换个更具体的说法，或去资料库「关于我」查看记忆。';
  const mcp = parseMcpToolIdentity(toolName);
  if (mcp) return `检查服务“${mcp.server}”是否仍在运行并提供“${mcp.tool}”，然后重试。`;
  if (toolName.startsWith('mcp_')) return '检查外部服务是否仍在运行并向当前工作区启用，然后重试。';
  return '检查本次操作的参数，调整请求后重新执行。';
}

function parseRecalledMemories(output: string) {
  const trimmed = output.trim();
  if (!trimmed || /^(?:no .*memor|本次没有找到相关记忆|本次沒有找到相關記憶)/i.test(trimmed)) return [];
  return trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function getStepStatusLabel(needsApproval: boolean, success: boolean | undefined, resultLabel?: string) {
  if (needsApproval) return '等待确认';
  if (success === undefined) return '执行中';
  return resultLabel ?? (success ? '已完成' : '需要处理');
}

/**
 * AgentRunSteps — integrated tool call display for desktop UX.
 *
 * Design goals:
 * - Important states and approval controls stay in the message flow.
 * - The execution record opens separately so the reply does not move.
 */
const AgentRunSteps = ({
  toolCalls = [],
  toolResults = [],
  taskCompleted,
  recordOnly = false,
  reviewShown = false,
  sessionId,
  messageId,
  desktopRecheck,
  onResolveConfirmation,
}: {
  toolCalls?: ToolCall[];
  toolResults?: ToolResult[];
  taskCompleted: boolean;
  recordOnly?: boolean;
  reviewShown?: boolean;
  sessionId?: string;
  messageId: string;
  desktopRecheck?: DesktopApprovalRecheck;
  onResolveConfirmation?: (
    messageId: string,
    callId: string,
    decision: 'approved' | 'rejected',
    previewId?: string,
  ) => DesktopApprovalResolution | Promise<DesktopApprovalResolution>;
}) => {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const validToolCalls = Array.isArray(toolCalls)
    ? toolCalls.filter((tool): tool is ToolCall => Boolean(tool && tool.id && tool.name))
    : [];
  const visibleCallIds = new Set(validToolCalls.map((tool) => tool.id));
  const safeToolResults = Array.isArray(toolResults)
    ? toolResults.filter((result) => visibleCallIds.has(result.callId))
    : [];

  // Every aggregate is derived from the same settled map used by the cards.
  // Otherwise duplicate persisted rows for A could make unfinished B look
  // complete, or let a stale pending row revive a terminal confirmation.
  const resultMap = authoritativeToolResultsByCallId(safeToolResults);
  const safeToolCalls = validToolCalls.filter((tool) => {
    const result = resultMap.get(tool.id);
    return isChatVisibleTool(tool.name, result) && !(taskCompleted && isRetainedHistoryReceipt(tool, result));
  });
  if (safeToolCalls.length === 0) return null;
  const effectiveToolResults = safeToolCalls.flatMap((tool) => {
    const result = resultMap.get(tool.id);
    return result ? [result] : [];
  });

  // Check for pending confirmations and failures
  const hasPendingConfirmation = safeToolCalls.some((tool) => {
    const result = resultMap.get(tool.id);
    return result?.confirmationRequired && result.confirmationStatus === 'pending';
  });
  const hasUnknownActionResult = safeToolCalls.some((tool) =>
    toolActionReceipt(tool.name, resultMap.get(tool.id))?.status === 'result_unknown'
  );
  const failedCalls = safeToolCalls.filter((tool) => isFailedToolResult(tool.name, resultMap.get(tool.id)));
  const hasFailure = failedCalls.length > 0;
  const conflict = failedCalls.length === 1 && editConflict(failedCalls[0].name, resultMap.get(failedCalls[0].id));
  const hasRejection = effectiveToolResults.some((result) => result.confirmationStatus === 'rejected');
  const completedCount = effectiveToolResults.filter((r) => r.success).length;
  const terminalCount = completedCount
    + effectiveToolResults.filter((result) => result.confirmationStatus === 'cancelled').length;
  const isPassive = !hasPendingConfirmation && !hasFailure && !hasRejection && terminalCount === safeToolCalls.length;

  // Successful implementation details are not part of the user's main
  // conversation. The final assistant response and project worktree carry the
  // result; only confirmations, rejections, failures, or genuinely incomplete work need
  // to interrupt the reading flow.
  if (isPassive) return null;

  // Unknown results and outstanding approvals still take precedence over
  // a completed task. Known failed receipts stay available as history.
  const [summaryStatus, summaryText] = hasUnknownActionResult && reviewShown ? ['details', '操作待核对']
    : hasUnknownActionResult ? ['unknown', '有操作结果待核对']
    : hasPendingConfirmation ? ['needs_approval', '等待确认']
    : hasFailure ? (taskCompleted ? ['completed', '任务已完成'] : ['failed', conflict ? conflict.title : '有步骤失败'])
    : hasRejection ? ['cancelled', '已按你的决定取消操作']
    : ['running', `${completedCount}/${safeToolCalls.length} 已完成`];

  return (
    <div className="agent-run-integrated">
      {/* Compact badge row — primary display */}
      {hasPendingConfirmation && (
      <div className="agent-run-badges">
        {safeToolCalls.filter((tool) => {
          const result = resultMap.get(tool.id);
          return result?.confirmationRequired && result.confirmationStatus === 'pending';
        }).map((tool) => {
          const result = resultMap.get(tool.id);
          const needsApproval = result?.confirmationRequired && result.confirmationStatus === 'pending';
          const status: 'running' | 'completed' | 'failed' | 'needs_approval' =
            needsApproval
              ? 'needs_approval'
              : result?.success === false
                ? 'failed'
                : result?.success === true
                  ? 'completed'
                  : 'running';
          const desktopOperation = desktopConfirmationOperation(tool.name, tool.arguments);
          const needsDesktopPreview = requiresDesktopConfirmationPreview(tool.name, tool.arguments);

          return (
            <div key={tool.id} className={`agent-run-badge-row agent-run-badge-row--${status}`} data-approval-call={tool.id} tabIndex={-1}>
              <span className={`agent-inline-badge agent-inline-badge--${status}`}>
                <InlineStatusIcon status={status} />
                <span>{getStepVerb(tool.name)}</span>
              </span>
              {needsApproval && needsDesktopPreview && onResolveConfirmation && (
                <DesktopActionApproval
                  sessionId={sessionId}
                  messageId={messageId}
                  callId={tool.id}
                  operation={desktopOperation}
                  layout="compact"
                  recheck={desktopRecheck}
                  approvalBlocked={hasUnknownActionResult}
                  onResolve={(decision, previewId) => onResolveConfirmation(messageId, tool.id, decision, previewId)}
                />
              )}
              {needsApproval && !needsDesktopPreview && onResolveConfirmation && (
                <ToolActionApproval
                  toolName={tool.name}
                  arguments={tool.arguments}
                  layout="compact"
                  approvalBlocked={hasUnknownActionResult}
                  onResolve={(decision) => onResolveConfirmation(messageId, tool.id, decision)}
                />
              )}
            </div>
          );
        })}
      </div>
      )}

      <button
        type="button"
        className={`agent-run-disclosure agent-run-disclosure--${summaryStatus}`}
        aria-haspopup="dialog"
        aria-expanded={detailsOpen}
        onClick={() => setDetailsOpen(true)}
      >
        {!recordOnly && <>
          <span className="agent-run-disclosure-title">{summaryText}</span>
          <span className="agent-run-disclosure-count">{safeToolCalls.length} 项</span>
        </>}
        <span className="agent-run-disclosure-action">查看执行记录</span>
      </button>

      <Dialog className="agent-run-dialog agent-run-integrated" open={detailsOpen} title="执行记录" onClose={() => setDetailsOpen(false)}>
        <ol className="agent-step-list">
          {safeToolCalls.map((tool) => {
            const result = resultMap.get(tool.id);
            const success = result?.success;
            const needsApproval = result?.confirmationRequired && result.confirmationStatus === 'pending';
            const rejected = result?.confirmationStatus === 'rejected';
            const recalled = tool.name === 'recall_memories' && result?.success
              ? parseRecalledMemories(result.output)
              : [];

            return (
              <li
                key={tool.id}
                className={`agent-step ${needsApproval ? 'approval' : rejected ? 'cancelled' : success === false ? 'error' : success === true ? 'success' : 'pending'}`}
              >
                <div className="agent-step-index">{safeToolCalls.indexOf(tool) + 1}</div>
                <div className="agent-step-body">
                  <div className="agent-step-topline">
                    <span className="agent-step-title">{getStepVerb(tool.name)}</span>
                    <span className="agent-step-status">
                      {rejected ? '已拒绝' : getStepStatusLabel(Boolean(needsApproval), success, toolActionReceipt(tool.name, result)?.label)}
                    </span>
                  </div>
                  <p className="agent-step-context">{getStepContext(tool, result)}</p>

                  <AgentRunDetailsBoundary>
                    <AgentStepTechnicalDetails tool={tool} result={result} recalled={recalled} />
                  </AgentRunDetailsBoundary>

                  {!taskCompleted && result?.success === false && !needsApproval && !rejected && !toolActionReceipt(tool.name, result) && (
                    <div className="agent-step-recovery">
                      <span>此操作未完成：{getRecoveryHint(tool.name, result)}</span>
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
        <div className="agent-run-dialog-footer">
          <Button variant="ghost" size="small" onClick={() => setDetailsOpen(false)}>关闭</Button>
        </div>
      </Dialog>
    </div>
  );
};

// ─── Message Bubble ───────────────────────────────────────────────────────────

function completedTimelineText(blocks: LiveBlock[]): string {
  return groupBlocksIntoSegments(blocks)
    .flatMap((segment) => segment.kind === 'text' ? [segment.content.trim()] : [])
    .filter(Boolean)
    .join('\n\n');
}

function timelineCandidates(messages: readonly Message[], sessionId: string) {
  const latest = latestConversationMessage(messages, sessionId);
  const candidates = new Set<string>();
  let hasFollowingToolRow = false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.sessionId !== sessionId) continue;
    if (message.role === 'tool') {
      hasFollowingToolRow = true;
    } else if (message.role === 'user' || message.role === 'assistant') {
      if (message.role === 'assistant' && (message.toolCalls?.length || message.toolResults?.length
        || message.timelineBlocks?.length || hasFollowingToolRow
        || (message === latest && message.taskRun?.status === 'needs_attention'))) {
        candidates.add(message.id);
      }
      hasFollowingToolRow = false;
    }
  }
  return candidates;
}

function withoutReplayedToolRows(messages: Message[]) {
  let replayingAssistantTurn = false;
  return messages.filter((message) => {
    if (message.role === 'user') replayingAssistantTurn = false;
    if (message.role === 'assistant') replayingAssistantTurn = Boolean(message.timelineBlocks?.length);
    return message.role !== 'tool' || !replayingAssistantTurn;
  });
}

function retainUnchangedTimelines(source: Message[], previous: Message[], sessionId: string) {
  const latestId = latestConversationMessage(source, sessionId)?.id;
  const hydrated = new Map(previous.filter((message) => message.timelineBlocks?.length || message.modelRequestFailed)
    .map((message) => [message.id, message]));
  return source.map((message) => {
    const prior = hydrated.get(message.id);
    if (!prior || prior.sessionId !== sessionId || message.timelineBlocks?.length) return message;
    const { timelineBlocks, modelRequestFailed, ...saved } = prior;
    const { timelineBlocks: _timeline, modelRequestFailed: _failure, ...fresh } = message;
    // A refreshed durable approval or receipt always outranks cached event
    // decoration. Preserve an existing timeline only for the same reply data.
    const keys = Object.keys(fresh) as (keyof typeof fresh)[];
    if (keys.length !== Object.keys(saved).length || keys.some((key) =>
      JSON.stringify(fresh[key]) !== JSON.stringify(saved[key]))) return message;
    if (!modelRequestFailed || message.id === latestId) return prior;
    return timelineBlocks ? { ...fresh, timelineBlocks } : message;
  });
}

async function readMessageTimeline(sessionId: string, message: Message, latest: boolean): Promise<Message> {
  const events = (await getDurableAgentRunEvents(sessionId, message.id))
    .filter((event) => event.run_id === message.id && event.session_id === sessionId);
  const modelRequestFailed = latest && message.taskRun?.status === 'needs_attention'
    && events.some(({ payload }) => {
      if (payload.type !== 'Error') return false;
      const code = (payload.data as { code?: string } | null)?.code;
      return typeof code === 'string' && code.startsWith('Llm');
    });
  const timelineBlocks = contentBlocksFromDurableEvents(events, message.toolResults);
  if (!timelineBlocks.length) return modelRequestFailed ? { ...message, modelRequestFailed } : message;

  // Append terminal text saved on the reply when no text delta carried it.
  const finalText = message.content.trim();
  const emittedText = timelineBlocks.filter((block) => block.kind === 'text').map((block) => block.content).join('');
  if (finalText && !emittedText.includes(finalText)) {
    const lastBlock = timelineBlocks[timelineBlocks.length - 1];
    timelineBlocks.push({
      kind: 'text',
      index: lastBlock.index + 1,
      iterationId: lastBlock.iterationId + 1,
      content: message.content,
    });
  }
  return modelRequestFailed ? { ...message, timelineBlocks, modelRequestFailed } : { ...message, timelineBlocks };
}

function HistoricalRunDetails({ message, onLoad }: {
  message: Message;
  onLoad: (message: Message) => Promise<Message | undefined>;
}) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<{ source: Message; result: Message }>();
  const [loading, setLoading] = useState(false);
  const load = async () => {
    setLoading(true);
    try {
      const result = await onLoad(message);
      if (result) setLoaded({ source: message, result });
    } finally {
      setLoading(false);
    }
  };
  const loadedCurrent = loaded?.source === message;
  const blocks = message.timelineBlocks ?? (loadedCurrent ? loaded.result.timelineBlocks : undefined);
  const resultMap = authoritativeToolResultsByCallId(message.toolResults ?? []);
  const retained = new Set(message.taskRun?.status === 'completed' ? message.toolCalls
    ?.filter((tool) => isRetainedHistoryReceipt(tool, resultMap.get(tool.id))).map((tool) => tool.id) : []);
  const steps = blocks?.filter((block): block is Extract<LiveBlock, { kind: 'tool_call' }> =>
    block.kind === 'tool_call' && !isInternalTool(block.toolName) && block.toolName !== 'agent_loop'
    && !retained.has(block.callId)
    && (!isMemoryDiagnosticTool(block.toolName) || block.status === 'failed' || block.status === 'needs_approval'));
  if ((message.toolCalls?.length || resultMap.size || blocks?.some((block) => block.kind === 'tool_call')) && !steps?.length
    && !message.toolCalls?.some((tool) => !retained.has(tool.id) && isChatVisibleTool(tool.name, resultMap.get(tool.id)))
    && ![...resultMap.values()].some((result) => !retained.has(result.callId) && isChatVisibleTool(result.toolName, result))) return null;
  return <div className="agent-run-integrated">
    <Button variant="ghost" size="small" className="agent-run-history-trigger" aria-haspopup="dialog" onClick={() => {
      setOpen(true);
      if (!blocks && !loadedCurrent && !loading) void load();
    }}>查看运行过程</Button>
    <Dialog className="agent-run-dialog" open={open} title="运行过程" onClose={() => setOpen(false)}>
      {loading ? <p role="status">正在读取运行记录…</p>
        : !blocks && !loadedCurrent ? <Button size="small" onClick={() => void load()}>重新读取运行记录</Button>
          : steps?.length ? <ol aria-label="已记录的运行步骤">
            {steps.map((step) => <li key={step.index}>{getToolDisplayName(step.toolName)} · {{
              running: '结束状态未记录', completed: '完成', failed: '失败', needs_approval: '曾等待确认',
            }[step.status]}</li>)}
          </ol> : <p>没有可显示的运行步骤。</p>}
      <div className="agent-run-dialog-footer">
        <Button variant="ghost" size="small" onClick={() => setOpen(false)}>关闭</Button>
      </div>
    </Dialog>
  </div>;
}

/** Hide only the empty shell of tool details that are already intentionally hidden. */
function isEmptySuccessfulToolTurn(message: Message): boolean {
  if (message.role !== 'assistant' || message.content.trim()
    || completedTimelineText(message.timelineBlocks ?? [])
    || message.metadata?.isToolExecuting || !message.toolCalls?.length) return false;
  const results = authoritativeToolResultsByCallId(message.toolResults ?? []);
  return message.toolCalls.every((tool) => {
    const result = results.get(tool.id);
    return result?.success
      && (!result.confirmationStatus || result.confirmationStatus === 'approved')
      && !toolActionReceipt(tool.name, result);
  });
}

// ─── Personality Mapping ──────────────────────────────────────────────────────

function mapPreferences(prefs: {
  communication: { preferredTone: string[]; dislikedWords: string[]; petPeeves: string[] };
  habits: { greetingStyle: string; responseLength: string; responseLanguage?: string; useLongTermMemory?: boolean };
  topics: { interests: string[]; avoidTopics: string[] };
  learnedAt: number; evolutionEnabled: boolean;
}) {
  return {
    responseLength: prefs.habits.responseLength || 'medium',
    responseLanguage: prefs.habits.responseLanguage || 'auto',
    useLongTermMemory: prefs.habits.useLongTermMemory ?? true,
    interests: prefs.topics.interests,
    avoidTopics: prefs.topics.avoidTopics,
    dislikedWords: prefs.communication.dislikedWords,
    petPeeves: prefs.communication.petPeeves,
    evolutionEnabled: prefs.evolutionEnabled,
  };
}

function currentForegroundInteraction(sessionId: string): ForegroundInteractionPayload {
  const { activeProfile: profile, activeApiConfig } = useSettingsStore.getState();
  const { effort, legacyEffort } = useThinkingEffortStore.getState();
  const { conversations, defaultFastMode } = useConversationModelOptionsStore.getState();
  const options = resolveConversationModelOptions(activeApiConfig, conversations[sessionId], { effort, legacyEffort, fastMode: defaultFastMode });
  const { roleBackground, ...personality } = personalityCardForModel(profile);
  return {
    personality: { ...personality, description: roleBackground },
    preferences: mapPreferences(usePreferencesStore.getState().preferences),
    thinkingEffort: options.thinkingEffort,
    modelOverride: options.model?.id,
    fastMode: options.fastMode,
  };
}

// ─── Main ChatArea Component ──────────────────────────────────────────────────

function titleFromFirstUserMessage(content: string) {
  const normalized = content.replace(/\s+/g, ' ').trim();
  const characters = Array.from(normalized);
  return characters.length > 40 ? `${characters.slice(0, 40).join('')}…` : normalized;
}

type PauseAction = {
  sessionId: string;
  generation: number;
  stopEpoch: number;
  pending: boolean;
  paused: boolean;
  error?: string;
};

export interface DelegationChatActions {
  reveal(messageId: string, callId: string): void;
  apply(sessionId: string, messageId: string, callId: string): Promise<void>;
}

export function ChatArea({ onToggleWorkbench, onOpenWorkbenchView, onOpenDelegation, delegationActions, workbenchOpen = false, replyTarget, unreadReply, onUnreadReplyVisible, onReplyNavigationFinished }: {
  onToggleWorkbench?: () => void;
  delegationActions?: Ref<DelegationChatActions>;
  onOpenDelegation?: (id: string) => void;
  onOpenWorkbenchView?: (view: WorkspaceView) => void;
  workbenchOpen?: boolean;
  replyTarget?: ChatReplyTarget | null;
  unreadReply?: ChatReplyTarget;
  onUnreadReplyVisible?: (target: ChatReplyTarget) => void;
  onReplyNavigationFinished?: (target: ChatReplyTarget) => void;
}) {
  const session = useSessionsStore((state) => state.activeSession);
  const activeWorkspaceId = useWorkspacesStore((state) => state.activeWorkspaceId);
  const activeWorkspaceKind = useWorkspacesStore((state) => (
    state.workspaces.find((workspace) => workspace.id === state.activeWorkspaceId)?.kind ?? null
  ));
  const messages = useMessagesStore((state) => state.messages);
  const olderTimelineIds = useMemo(() => {
    if (!session?.id) return new Set<string>();
    return new Set([...timelineCandidates(messages, session.id)].slice(RECENT_TIMELINE_LIMIT));
  }, [messages, session?.id]);
  const latestMessage = latestConversationMessage(messages, session?.id);
  const resultToReview = useMemo(() => latestResultToReview(messages, session?.id), [messages, session?.id]);
  const deliveryScope = useId();
  const replyDeliveries = useMemo(() => session?.id ? completedReplyDeliveries(messages, session.id) : null, [messages, session?.id]);
  const recoveryMessage = latestMessage?.role === 'assistant'
    && TASK_RECOVERY_LABELS[latestMessage.taskRun?.status ?? ''] ? latestMessage : undefined;
  const approvedWrite = recoveryMessage ? approvedWriteBeforeModelFailure(recoveryMessage, messages) : null;
  const [recoveryNotice, setRecoveryNotice] = useState<{ messageId: string; text: string } | null>(null);
  const checkedModelFailure = useRef<string | null>(null);
  useEffect(() => {
    if (!recoveryMessage || checkedModelFailure.current === recoveryMessage.id
      || (recoveryMessage.taskRun?.status !== 'provider_unavailable' && !recoveryMessage.modelRequestFailed)) return;
    checkedModelFailure.current = recoveryMessage.id;
    // A revoked/expired plan may have been invalidated during this turn.
    // Recheck local metadata once; never sign in or retry the failed task.
    void useSettingsStore.getState().refreshApiConfigReadiness();
  }, [recoveryMessage]);
  const input = useMessagesStore((state) => state.inputSessionId === session?.id ? state.input : '');
  const setInput = useMessagesStore((state) => state.setInput);
  const activateInput = useMessagesStore((state) => state.activateInput);
  const clearSubmittedInput = useMessagesStore((state) => state.clearSubmittedInput);
  const draftSaveFailed = useMessagesStore((state) => session ? state.draftSaveErrors.has(session.id) : false);
  const loadMessages = useMessagesStore((state) => state.loadMessages);
  const appendMessage = useMessagesStore((state) => state.appendMessage);
  const addToolResult = useMessagesStore((state) => state.addToolResult);
  const onMessageSent = useMessagesStore((state) => state.onMessageSent);
  const clearMessages = useMessagesStore((state) => state.clearMessages);
  const subscribeToAgentEvents = useMessagesStore((state) => state.subscribeToAgentEvents);
  const unsubscribeFromAgentEvents = useMessagesStore((state) => state.unsubscribeFromAgentEvents);
  const clearLiveActivity = useMessagesStore((state) => state.clearLiveActivity);
  const streamingText = useMessagesStore((state) => state.streamingText);
  const reconnecting = useMessagesStore((state) => state.liveStatus === MODEL_RETRY_STATUS);
  const autoTurn = useRef<number | null>(null);
  const restartCandidate = useRef<{ sessionId: string; messageId: string; generation: number } | null>(null);
  const modelReady = useSettingsStore(state => state.apiConfigLoaded && (import.meta.env.VITE_ANGELBOT_DESKTOP_E2E === '1'
    || getModelConfigReadiness(state.activeApiConfig, true, state.apiConfigLoadError).kind === 'ready'));
  const preferencesReady = usePreferencesStore(state => !state.memoryControlsBusy && !state.memoryControlsError);
  const liveBlocks = useMessagesStore((state) => state.liveBlocks);
  const liveToolSteps = useMessagesStore((state) => state.liveToolSteps);
  const runningTool = Object.values(liveToolSteps)
    .filter((step) => step.status === 'running' && isChatVisibleTool(step.toolName)).at(-1);
  const runningToolLabel = runningTool && !liveBlocks.some((block) =>
    block.kind === 'tool_call' && block.callId === runningTool.callId)
    ? getToolDisplayName(runningTool.toolName) : null;
  const liveMessageId = useMessagesStore((state) => state.liveMessageId);
  // The persisted step and the live stream may describe the same pending call.
  // Let the live card own its confirmation so the user sees one decision and
  // only one backend target preflight is started for that call.
  const livePendingCallIds = new Set<string>();
  let approvalTool: string | undefined;
  let inlineTool: string | undefined;
  for (const block of liveBlocks) {
    if (block.kind !== 'tool_call') continue;
    if (block.status === 'needs_approval') {
      livePendingCallIds.add(block.callId);
      approvalTool ??= block.toolName;
    } else if (workbenchOpen && block.status === 'running' && isChatVisibleTool(block.toolName)) {
      inlineTool = block.toolName;
    }
  }
  const pendingProjectMessageRef = useRef<{
    text: string; files: TextAttachment[]; workspaceId: string; sessionId: string | null; sourceSessionId?: string; sourceInputToken: object;
    resolve: (result: ComposerSendResult) => void;
  } | null>(null);
  const [routeVersion, setRouteVersion] = useState(0);
  const routingRequest = useRef<object | null>(null);
  const [routingBusy, setRoutingBusy] = useState(false);
  const [routeNotice, setRouteNotice] = useState<{ workspaceId: string; name: string; sourceWorkspaceId: string; error?: string } | null>(null);
  useEffect(() => {
    routingRequest.current = null;
    setRoutingBusy(false);
  }, [session?.id, activeWorkspaceId]);
  useEffect(() => () => {
    const pending = pendingProjectMessageRef.current;
    pendingProjectMessageRef.current = null;
    routingRequest.current = null;
    pending?.resolve('not_sent');
  }, []);
  const composerInputRef = useRef<ComposerInputHandle>(null);
  const [resolvingCallId, setResolvingCallId] = useState<string | null>(null);
  const approvalInFlight = useRef<string | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);
  const [historyAction, setHistoryAction] = useState<{
    sessionId: string; generation: number; pending: boolean; error?: boolean;
    kind?: 'load';
    notice?: string;
    edit?: { messageId: string; sourceContent: string; content: string };
  } | null>(null);
  const historyAttempt = useRef<symbol | null>(null);
  const [pauseAction, setPauseAction] = useState<PauseAction | null>(null);
  const pauseAttemptRef = useRef<PauseAction | null>(null);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [taskDecision, setTaskDecision] = useState<TaskDecisionProjection | null>(null);
  const isStreamingRef = useRef(false);
  // Session changes and new foreground chains take ownership of Main's UI;
  // older refreshes/finally blocks cannot overwrite that newer owner.
  const sessionGenerationRef = useRef(0);
  const stopEpochRef = useRef(0);
  const isStopping = useMessagesStore((state) => Boolean(session?.id && state.stoppingSessions.has(session.id)));
  const showRunControls = isStreaming || isStopping;
  const queuedFollowUps = useMessagesStore((state) => state.queuedFollowUps[session?.id ?? ''] ?? EMPTY_FOLLOW_UPS);
  const readyFollowUps = useRef<{ sessionId: string; generation: number; stopEpoch: number } | null>(null);
  const dispatchingFollowUps = useRef(new Set<string>());
  const [dispatchingFollowUp, setDispatchingFollowUp] = useState<string | null>(null);
  const waitingFollowUps = queuedFollowUps.filter((item) => item.id !== dispatchingFollowUp);
  const [queueError, setQueueError] = useState<{ sessionId: string; text: string } | null>(null);
  const [editingFollowUp, setEditingFollowUp] = useState<{ id: string; text: string } | null>(null);
  const addingFollowUp = useRef<{ sessionId: string; text: string; id: string } | null>(null);
  const updateQueue = useCallback(async (sessionId: string, action: QueueAction) => {
    try {
      const items = await changeFollowUps(sessionId, action);
      setQueueError((error) => error?.sessionId === sessionId ? null : error);
      return items;
    } catch (cause) {
      setQueueError({ sessionId, text: cause instanceof Error ? cause.message : String(cause) });
      return null;
    }
  }, []);
  useEffect(() => {
    setEditingFollowUp(null);
    if (session?.id) void updateQueue(session.id, { kind: 'read' });
  }, [session?.id, updateQueue]);
  isStreamingRef.current = isStreaming;

  // The backend returns a bounded, read-only projection. Personal space and
  // stale workspace state intentionally clear the card rather than showing a
  // decision from another project.
  useEffect(() => {
    if (!activeWorkspaceId || activeWorkspaceKind !== 'project') {
      setTaskDecision(null);
      return;
    }
    let cancelled = false;
    getWorkspaceTaskUnderstanding(activeWorkspaceId)
      .then((view) => {
        if (cancelled) return;
        setTaskDecision(view.action === 'ask' ? view.decision : null);
      })
      .catch(() => {
        if (!cancelled) setTaskDecision(null);
      });
    return () => { cancelled = true; };
  }, [activeWorkspaceId, activeWorkspaceKind, messages.length]);

  useEffect(() => {
    const sessionId = session?.id;
    if (!sessionId) return;
    const onReferenceFile = (event: Event) => {
      const { path, workspaceId } = (event as CustomEvent<{ path?: unknown; workspaceId?: unknown }>).detail ?? {};
      if (typeof path !== 'string' || !path.trim() || /[\r\n]/.test(path)) return;
      const { input, inputSessionId } = useMessagesStore.getState();
      if ((workspaceId !== undefined && workspaceId !== activeWorkspaceId)
        || useWorkspacesStore.getState().activeWorkspaceId !== activeWorkspaceId
        || useSessionsStore.getState().activeSessionId !== sessionId || inputSessionId !== sessionId) return;

      const reference = `[引用文件: ${path.trim()}]`;
      const lines = input.split(/\r?\n/);
      let draft = input;
      if (!lines.includes(reference)) {
        const separator = input && !input.endsWith('\n') ? '\n' : '';
        draft = `${input}${separator}${reference}\n`;
      } else if (lines.at(-1) === reference) {
        draft += '\n';
      }
      setInput(draft, true);
      composerInputRef.current?.focus('end');
    };
    window.addEventListener('angelbot:reference-file', onReferenceFile);
    return () => window.removeEventListener('angelbot:reference-file', onReferenceFile);
  }, [activeWorkspaceId, session?.id, setInput]);

  const isCurrentSessionGeneration = (sessionId: string, generation: number) =>
    sessionGenerationRef.current === generation
    && useSessionsStore.getState().activeSessionId === sessionId;
  const currentPauseAction = pauseAction
    && isCurrentSessionGeneration(pauseAction.sessionId, pauseAction.generation)
    && pauseAction.stopEpoch === stopEpochRef.current ? pauseAction : null;
  const isPaused = currentPauseAction?.paused ?? false;
  const runStatus = isStopping ? '正在停止…' : currentPauseAction?.error ? '运行状态未确认'
    : currentPauseAction?.pending ? `正在请求${isPaused ? '继续运行' : '暂停'}…`
      : isPaused ? '已暂停' : reconnecting ? MODEL_RETRY_STATUS
        : runningToolLabel && runningToolLabel !== runningTool?.toolName ? `正在${runningToolLabel}`
          : isStreaming && autoTurn.current === sessionGenerationRef.current && !liveBlocks.length && !streamingText
            ? AUTO_CONTINUE_STATUS : null;
  const currentHistoryAction = historyAction?.sessionId === session?.id
    && historyAction?.generation === sessionGenerationRef.current ? historyAction : null;
  const historyBlocked = Boolean(currentHistoryAction?.pending || currentHistoryAction?.error);

  const [transcriptTail, setTranscriptTail] = useState<ReturnType<typeof messagePageBounds> | null>(null);
  const transcriptTailRef = useRef<typeof transcriptTail>(null);
  const preserveReadingWindowRef = useRef<((messages: Message[], bounds: NonNullable<typeof transcriptTail>) => void) | null>(null);
  const updateTranscriptTail = useCallback((tail: typeof transcriptTail) => {
    transcriptTailRef.current = tail;
    setTranscriptTail(tail);
  }, []);
  const commitTailPage = useCallback((page: MessagePage, incoming = page.messages,
    mode: 'replace' | 'refresh' | 'append' = 'replace') => {
    const bounds = messagePageBounds(page);
    const earlier = transcriptTailRef.current;
    const previous = useMessagesStore.getState().messages;
    let merged = incoming;
    if (earlier && !page.reset && mode === 'append') {
      // Replace optimistic rows by client ID; do not grow the default window
      // indefinitely when the user stays in the same conversation.
      merged = [...new Map([...previous, ...incoming].map(message => [message.id, message])).values()];
      const clipped = merged.length > TRANSCRIPT_PAGE_SIZE;
      if (clipped) merged = merged.slice(-TRANSCRIPT_PAGE_SIZE);
      bounds.firstId = clipped ? merged[0]?.id : earlier.firstId ?? bounds.firstId;
      bounds.lastId ??= earlier.lastId;
      bounds.hasOlder = clipped || earlier.hasOlder;
    }
    if (earlier && mode !== 'replace' && bounds.firstId !== earlier.firstId && bounds.lastId !== earlier.lastId) {
      preserveReadingWindowRef.current?.(previous, earlier);
    }
    updateTranscriptTail(bounds);
    loadMessages(withoutReplayedToolRows(merged));
  }, [loadMessages, updateTranscriptTail]);

  const hydrateTimelineBlocks = useCallback(async (
    sessionId: string, source: Message[], stillCurrent: () => boolean,
    onHydrated?: (saved: Message, hydrated: Message) => void,
  ) => {
    const latestId = latestConversationMessage(source, sessionId)?.id;
    const recent = new Set([...timelineCandidates(source, sessionId)].slice(0, RECENT_TIMELINE_LIMIT));
    const pending: number[] = [];
    for (let index = source.length - 1; index >= 0; index -= 1) {
      const message = source[index];
      const needsRecoveryDetails = message.id === latestId && message.taskRun?.status === 'needs_attention'
        && !message.modelRequestFailed;
      if (recent.has(message.id) && (needsRecoveryDetails || (!message.timelineBlocks?.length && !message.modelRequestFailed))) {
        pending.push(index);
      }
    }
    const hydrated = [...source];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(TIMELINE_REPLAY_CONCURRENCY, pending.length) }, async () => {
      while (next < pending.length && stillCurrent()) {
        const index = pending[next++];
        const message = source[index];
        try {
          hydrated[index] = await readMessageTimeline(sessionId, message, message.id === latestId);
          if (hydrated[index] !== message && stillCurrent()) onHydrated?.(message, hydrated[index]);
        } catch {
          // The saved reply remains usable without its optional timeline.
        }
      }
    }));
    return withoutReplayedToolRows(hydrated);
  }, []);

  // Restore this session's text before painting. Attachments have their own
  // scope and never become part of the saved text draft.
  useLayoutEffect(() => { activateInput(session?.id ?? null); }, [session?.id, activateInput]);

  // The selected conversation observes durable replies independently of the
  // local streaming turn, which may have left this view before it completed.
  useLayoutEffect(() => {
    const sessionId = session?.id;
    const generation = ++sessionGenerationRef.current;
    clearMessages();
    updateTranscriptTail(null);
    setIsStreaming(false);
    setPauseAction(null);
    pauseAttemptRef.current = null;
    setResolvingCallId(null);
    historyAttempt.current = null;
    setHistoryAction(null);

    if (!sessionId) return;
    const attempt = Symbol();
    historyAttempt.current = attempt;
    setHistoryAction({ sessionId, generation, kind: 'load', pending: true, notice: '正在读取对话记录…' });
    let disposed = false;
    let ready = false;
    let reading = false;
    let dirty = true;
    const endedMessages = new Set<string>();
    const syncHistory = async () => {
      if (reading || disposed) return;
      reading = true;
      try {
        while (dirty && !disposed) {
          dirty = false;
          const initial = historyAttempt.current === attempt;
          const readGeneration = sessionGenerationRef.current;
          const transcript = useMessagesStore.getState().messages;
          const current = () => !disposed && isCurrentSessionGeneration(sessionId, readGeneration)
            && (initial ? historyAttempt.current === attempt : !historyAttempt.current && !isStreamingRef.current
              && useMessagesStore.getState().messages === transcript);
          if (!current()) continue;
          try {
            const lastId = transcriptTailRef.current?.lastId;
            const updatesExisting = transcript.some(message => endedMessages.has(message.id));
            const afterId = !initial && !updatesExisting ? lastId : undefined;
            endedMessages.clear();
            const page = await getMessagePage(sessionId, afterId ? { afterId } : undefined);
            if (!current()) continue;
            const msgs = page.messages;
            const preserved = retainUnchangedTimelines(msgs, transcript, sessionId);
            if (initial && !page.hasNewer && page.autoContinueMessageId) {
              restartCandidate.current = { sessionId, messageId: page.autoContinueMessageId, generation };
            }
            commitTailPage(page, preserved, initial ? 'replace' : afterId ? 'append' : 'refresh');
            setHistoryAction((state) => state?.kind === 'load' && state.sessionId === sessionId
              && state.generation === readGeneration ? null : state);
            if (initial) {
              historyAttempt.current = null;
              const active = useSessionsStore.getState().activeSession;
              const firstUserMessage = msgs.find((message) => message.role === 'user');
              if (!page.hasOlder && active && !active.title.trim() && firstUserMessage) {
                const nextTitle = titleFromFirstUserMessage(firstUserMessage.content);
                if (nextTitle) useSessionsStore.getState().updateSessionTitle(sessionId, nextTitle);
              }
            }
            const snapshotCurrent = () => !disposed && !dirty
              && isCurrentSessionGeneration(sessionId, readGeneration);
            void hydrateTimelineBlocks(sessionId, preserved, snapshotCurrent, (saved, hydrated) => {
              const current = useMessagesStore.getState().messages;
              if (current.includes(saved)) {
                loadMessages(withoutReplayedToolRows(current.map((message) => message === saved ? hydrated : message)));
              }
            });
          } catch {
            // A failed background refresh does not replace visible history.
            if (initial && current()) setHistoryAction({ sessionId, generation, kind: 'load', pending: false, error: true,
              notice: '暂时无法读取对话记录。输入草稿已保留，请重新载入后继续。' });
          } finally {
            if (initial && historyAttempt.current === attempt) historyAttempt.current = null;
          }
        }
      } finally {
        reading = false;
      }
    };
    const subscription = subscribeAgentSessionEvents(sessionId, (event) => {
      // Main publishes MessageEnd only after saving the reply. One read in
      // flight plus a dirty bit closes the snapshot/event race without polling.
      if (event.type !== 'MessageEnd' || disposed || isStreamingRef.current) return;
      const id = (event.data as { message_id?: unknown } | null)?.message_id;
      if (typeof id === 'string') endedMessages.add(id);
      dirty = true;
      if (ready) void syncHistory();
    });
    const start = () => { ready = true; return syncHistory(); };
    // Dev HTTP has no native event bridge, but opening history still works.
    void subscription.ready.then(start, start);
    return () => {
      disposed = true;
      subscription.unsubscribe();
      restartCandidate.current = null;
      historyAttempt.current = null;
      sessionGenerationRef.current++;
    };
  }, [session?.id, clearMessages, loadMessages, hydrateTimelineBlocks, updateTranscriptTail, commitTailPage]);

  useEffect(() => () => unsubscribeFromAgentEvents(), [session?.id, unsubscribeFromAgentEvents]);

  const [streamingMsgId, setStreamingMsgId] = useState<string | null>(null);
  // Keep the workbench tied to the same visible turn as the run controls.
  // Never infer ongoing work from retained blocks after the reply settles.
  const toolLabel = inlineTool && getToolDisplayName(inlineTool);
  const pending = livePendingCallIds.size > 0 && !isStopping;
  const turnLabel = pending ? approvalLabel(approvalTool)
    : runStatus ?? (toolLabel && toolLabel !== inlineTool ? `正在${toolLabel}` : '正在处理请求');
  const turnId = showRunControls && latestMessage?.id === streamingMsgId ? streamingMsgId : null;
  useLayoutEffect(() => {
    if (!workbenchOpen || !session?.id || !turnId) return;
    const liveTurn = { sessionId: session.id, messageId: turnId, label: turnLabel, pending };
    useMessagesStore.setState({ liveTurn });
    return () => {
      if (useMessagesStore.getState().liveTurn === liveTurn) useMessagesStore.setState({ liveTurn: null });
    };
  }, [workbenchOpen, session?.id, turnId, turnLabel, pending]);
  const isVisibleMessage = useCallback((message: Message) => message.sessionId === session?.id && (
    (isStreaming && message.id === streamingMsgId) || message.id === recoveryMessage?.id || message.id === resultToReview?.id
    || message.id === replyTarget?.messageId || message.id === unreadReply?.messageId
    || olderTimelineIds.has(message.id) || !isEmptySuccessfulToolTurn(message)
  ), [session?.id, isStreaming, streamingMsgId, recoveryMessage?.id, resultToReview?.id, olderTimelineIds, replyTarget?.messageId, unreadReply?.messageId]);
  const { containerRef, windowMessages, renderedMessages, hasOlder, hasNewer, hasMoreNewer, paging, pagingError, loadAdjacent, jumpToMessage, returnToLatest, preserveReadingWindow,
    updateHistoricalMessage, updateFollowLatest, scrollToLatestIfFollowing } = useTranscriptWindow({ sessionId: session?.id, messages, tail: transcriptTail,
      visible: isVisibleMessage,
      captureOwner: () => {
        const sessionId = session?.id;
        const generation = sessionGenerationRef.current;
        return () => Boolean(sessionId && isCurrentSessionGeneration(sessionId, generation));
      },
      onTailPage: commitTailPage,
    });
  const recoveryCardRef = useRef<HTMLElement>(null);
  const pendingRecoveryFocus = useRef<string | null>(null);
  const [offscreenRecoveryId, setOffscreenRecoveryId] = useState<string | null>(null);
  const recoveryCardId = !showRunControls && recoveryMessage?.id !== resultToReview?.id
    ? recoveryMessage?.id : undefined;
  const latestReviewId = !showRunControls && resultToReview?.id === latestMessage?.id
    ? resultToReview?.id : undefined;
  const recoveryByInput = Boolean(activeWorkspaceKind === 'personal' && !hasNewer && recoveryCardId && recoveryMessage
    && (recoveryMessage.taskRun?.status === 'provider_unavailable' || recoveryMessage.modelRequestFailed)
    && !compactRunTitle(recoveryMessage)
    && !approvedWrite && !recoveryMessage.taskFacts?.modifiedFiles?.length && !taskRecoveryState(recoveryMessage).lastSuccess);
  const currentActionCardId = latestReviewId ?? (recoveryByInput ? undefined : recoveryCardId);
  useLayoutEffect(() => {
    const card = recoveryCardRef.current;
    if (!card || !currentActionCardId || hasNewer) return;
    if (pendingRecoveryFocus.current === currentActionCardId) {
      pendingRecoveryFocus.current = null;
      focusRecoveryCard(card);
    }
    if (typeof IntersectionObserver === 'undefined') return;
    let disposed = false;
    const observer = new IntersectionObserver(entries => {
      const item = entries.find(entry => entry.target === card);
      if (!disposed && item) setOffscreenRecoveryId(item.isIntersecting ? null : currentActionCardId);
    }, { root: containerRef.current });
    observer.observe(card);
    return () => { disposed = true; observer.disconnect(); };
  }, [containerRef, hasNewer, currentActionCardId, latestReviewId]);

  const revealRecoveryCard = () => {
    if (!currentActionCardId) return;
    const card = recoveryCardRef.current;
    if (card && !hasNewer) {
      focusRecoveryCard(card);
    } else {
      pendingRecoveryFocus.current = currentActionCardId;
      void Promise.resolve(jumpToMessage(currentActionCardId, false, true)).then(located => {
        if (!located && pendingRecoveryFocus.current === currentActionCardId) pendingRecoveryFocus.current = null;
      });
    }
  };
  const replyJump = useRef<ChatReplyTarget | null>(null);
  const [missingReplySession, setMissingReplySession] = useState<string | null>(null);
  useEffect(() => {
    if (!replyTarget || replyTarget.sessionId !== session?.id || replyJump.current === replyTarget
      || paging || historyAttempt.current) return;
    replyJump.current = replyTarget;
    setMissingReplySession(null);
    const generation = sessionGenerationRef.current;
    void Promise.resolve(jumpToMessage(replyTarget.messageId, true, true)).then(located => {
      if (replyJump.current !== replyTarget || !isCurrentSessionGeneration(replyTarget.sessionId, generation)) return;
      if (!located) setMissingReplySession(replyTarget.sessionId);
      onReplyNavigationFinished?.(replyTarget);
    });
  }, [replyTarget, session?.id, historyAction, paging, jumpToMessage, onReplyNavigationFinished]);
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container || !unreadReply || !onUnreadReplyVisible || unreadReply.sessionId !== session?.id
      || unreadReply.workspaceId !== activeWorkspaceId || historyAction?.pending
      || !renderedMessages.some(message => message.id === unreadReply.messageId && message.role === 'assistant')
      || typeof IntersectionObserver === 'undefined') return;
    const row = findTranscriptRow(container, unreadReply.messageId);
    if (!row) return;
    let intersecting = false;
    let disposed = false;
    const acknowledge = () => {
      if (!disposed && intersecting && row.isConnected && document.visibilityState === 'visible'
        && getComputedStyle(row).visibility === 'visible'
        && document.hasFocus() && useSessionsStore.getState().activeSessionId === unreadReply.sessionId
        && useWorkspacesStore.getState().activeWorkspaceId === unreadReply.workspaceId) onUnreadReplyVisible(unreadReply);
    };
    const observer = new IntersectionObserver(entries => {
      intersecting = entries.some(entry => entry.target === row && entry.isIntersecting && entry.intersectionRatio > 0);
      acknowledge();
    }, { root: container });
    observer.observe(row);
    window.addEventListener('focus', acknowledge);
    window.addEventListener('resize', acknowledge);
    document.addEventListener('visibilitychange', acknowledge);
    return () => {
      disposed = true;
      observer.disconnect();
      window.removeEventListener('focus', acknowledge);
      window.removeEventListener('resize', acknowledge);
      document.removeEventListener('visibilitychange', acknowledge);
    };
  }, [activeWorkspaceId, containerRef, historyAction?.pending, onUnreadReplyVisible, renderedMessages, session?.id, unreadReply, workbenchOpen]);
  useLayoutEffect(() => {
    preserveReadingWindowRef.current = preserveReadingWindow;
    return () => { preserveReadingWindowRef.current = null; };
  }, [preserveReadingWindow]);
  const windowDeliveries = useMemo(() => hasNewer && session?.id ? completedReplyDeliveries(windowMessages, session.id) : replyDeliveries,
    [hasNewer, session?.id, windowMessages, replyDeliveries]);
  const windowTimelineIds = useMemo(() => hasNewer && session?.id ? timelineCandidates(windowMessages, session.id) : olderTimelineIds,
    [hasNewer, session?.id, windowMessages, olderTimelineIds]);
  const readHistoricalTimeline = async (message: Message) => {
    const { sessionId } = message;
    const generation = sessionGenerationRef.current;
    try {
      const hydrated = await readMessageTimeline(sessionId, message, false);
      if (!isCurrentSessionGeneration(sessionId, generation)) return;
      const current = useMessagesStore.getState().messages;
      const inHistoricalWindow = updateHistoricalMessage(message, hydrated);
      if (current.includes(message)) {
        if (hydrated !== message) {
          loadMessages(withoutReplayedToolRows(current.map(saved => saved === message ? hydrated : saved)));
        }
        return hydrated;
      }
      if (inHistoricalWindow) return hydrated;
    } catch {
      // The saved reply is still readable. The disclosure can retry the journal.
    }
  };
  useEffect(() => {
    const onReviewResult = (event: Event) => {
      const id = (event as CustomEvent<unknown>).detail;
      if (typeof id === 'string' && (id === resultToReview?.id || (latestMessage?.role === 'assistant' && id === latestMessage.id))) {
        void jumpToMessage(id, true, true);
      }
    };
    window.addEventListener('angelbot:review-result-in-chat', onReviewResult);
    return () => window.removeEventListener('angelbot:review-result-in-chat', onReviewResult);
  }, [jumpToMessage, resultToReview, latestMessage]);
  const pendingApproval = hasNewer && !renderedMessages.some(message => message.id === latestMessage?.id)
    && (livePendingCallIds.size > 0 || latestMessage?.taskRun?.status === 'awaiting_confirmation'
    || [...authoritativeToolResultsByCallId(latestMessage?.toolResults ?? []).values()]
      .some((result) => result.confirmationRequired && result.confirmationStatus === 'pending'));

  // Auto-scroll on new messages only when the reader has not intentionally
  // navigated away from the bottom of the conversation.
  useEffect(() => {
    scrollToLatestIfFollowing();
  }, [renderedMessages, streamingText, liveBlocks, liveToolSteps, scrollToLatestIfFollowing]);

  const confirmationPlaceholderRef = useRef<{ id: string; generation: number } | null>(null);
  const [failedDesktopPreview, setFailedDesktopPreview] = useState<Omit<DesktopApprovalRecheck, 'onRecheck'> | null>(null);
  const desktopRecheck = failedDesktopPreview ? {
    ...failedDesktopPreview,
    onRecheck: () => setFailedDesktopPreview((current) => current === failedDesktopPreview ? null : current),
  } : undefined;

  const canStartSend = (text: string, files: TextAttachment[], queued: boolean) =>
    Boolean((text.trim() || files.length) && session?.id && !isStreamingRef.current && !historyAttempt.current
      && !historyBlocked && !routingRequest.current && !isStopPending(session.id)
      && (queued || !dispatchingFollowUps.current.has(session.id)));

  const sendFromComposer = async (text: string, files: TextAttachment[] = [], selectedProject?: ComposerRouteProject | null): Promise<ComposerSendResult | ComposerRouteDecision> => {
    if (!session?.id || !canStartSend(text, files, false)) return 'not_sent';
    readyFollowUps.current = null;
    const workspaceState = useWorkspacesStore.getState();
    if (selectedProject !== undefined) {
      if (!selectedProject) return onSend(text, files);
      const destination = workspaceState.workspaces.find(item => item.kind === 'project' && item.id === selectedProject.id
        && item.name === selectedProject.name && item.activeSessionId === selectedProject.activeSessionId);
      return destination ? onSend(text, files, true, undefined, destination, selectedProject.activeSessionId) : 'not_sent';
    }

    const { displayContent } = extractSecureWebSearchSetup(text);
    const candidates = projectCandidatesForMessage(displayContent, workspaceState.workspaces, workspaceState.activeWorkspaceId);
    if (!candidates.length) return onSend(text, files);
    const sourceSession = session.id;
    const sourceGeneration = sessionGenerationRef.current;
    const { inputToken } = useMessagesStore.getState();
    const isCurrent = () => isCurrentSessionGeneration(sourceSession, sourceGeneration)
      && useWorkspacesStore.getState().activeWorkspaceId === workspaceState.activeWorkspaceId
      && useMessagesStore.getState().inputToken === inputToken;
    const request = {};
    const ownsRequest = () => routingRequest.current === request && isCurrent();
    const ask = (message: string): ComposerRouteDecision => ({ message, projects: candidates, isCurrent });
    let destination: Workspace | undefined;
    routingRequest.current = request;
    setRoutingBusy(true);
    try {
      const intent = await resolveWorkspaceIntent(sourceSession, displayContent);
      if (!ownsRequest()) return 'not_sent';
      if (intent.kind === 'clarify') return ask('这条请求的归属还不明确。');
      if (intent.kind === 'project') {
        destination = useWorkspacesStore.getState().workspaces.find(item => item.id === intent.projectId && item.kind === 'project');
        if (!destination || !candidates.some(item => item.id === intent.projectId)) return ask('项目目录已变化，请选择归属空间。');
      }
    } catch (cause) {
      return ownsRequest() ? ask(cause instanceof Error ? cause.message : '暂时无法确认项目归属。') : 'not_sent';
    } finally {
      if (routingRequest.current === request) {
        routingRequest.current = null;
        setRoutingBusy(false);
      }
    }
    return onSend(text, files, true, undefined, destination);
  };

  const onSend = async (text: string, files: TextAttachment[] = [], clearSubmittedDraft = true, queueId?: string,
    route?: Workspace, expectedTargetSessionId?: string): Promise<ComposerSendResult> => {
    if (!session?.id || !canStartSend(text, files, Boolean(queueId))) return 'not_sent';
    readyFollowUps.current = null;
    const secureWebSearch = extractSecureWebSearchSetup(text);
    const { inputToken, inputLocalOnly } = useMessagesStore.getState();
    if (route) {
      // Routing occurs before a turn begins, so the original text and every
      // later tool/file operation belong to the project's single Main session.
      if (pendingProjectMessageRef.current) return 'not_sent';
      const sourceSessionId = session.id;
      const workspaceState = useWorkspacesStore.getState();
      return new Promise<ComposerSendResult>((resolve) => {
        const pending = { text, files, workspaceId: route.id, sessionId: null as string | null, sourceSessionId,
          sourceInputToken: inputToken, resolve };
        pendingProjectMessageRef.current = pending;
        // Keep the source draft until the routed turn is actually accepted.
        const opening = expectedTargetSessionId
          ? workspaceState.openWorkspace(route.id, expectedTargetSessionId) : workspaceState.openWorkspace(route.id);
        void opening.then((accepted) => {
          if (pendingProjectMessageRef.current !== pending) return;
          if (!accepted) {
            pendingProjectMessageRef.current = null;
            resolve('not_sent');
            return;
          }
          const currentWorkspace = useWorkspacesStore.getState();
          const currentSession = useSessionsStore.getState();
          const targetSessionId = currentWorkspace.workspaces.find((item) => item.id === route.id)?.activeSessionId;
          if (currentWorkspace.activeWorkspaceId !== route.id || !targetSessionId
            || (expectedTargetSessionId && targetSessionId !== expectedTargetSessionId)
            || currentSession.activeSessionId !== targetSessionId) {
            pendingProjectMessageRef.current = null;
            resolve('not_sent');
            return;
          }
          pending.sessionId = targetSessionId;
          setRouteNotice({ workspaceId: route.id, name: route.name, sourceWorkspaceId: workspaceState.activeWorkspaceId! });
          setRouteVersion((version) => version + 1);
        }).catch(() => {
          if (pendingProjectMessageRef.current === pending) pendingProjectMessageRef.current = null;
          resolve('not_sent');
        });
      });
    }
    const messageContent = secureWebSearch.displayContent;
    const sessionId = session.id;
    const generation = ++sessionGenerationRef.current;
    const stopEpoch = stopEpochRef.current;
    // Clear only the draft submitted by this caller, synchronously before
    // subscription can yield. Routed turns do not own the destination draft.
    setPauseAction(null);
    pauseAttemptRef.current = null;
    const clearedToken = {};
    if (clearSubmittedDraft) clearSubmittedInput(sessionId, text, inputToken, clearedToken);
    const restoreUnsentInput = () => {
      if (clearSubmittedDraft && !queueId && useMessagesStore.getState().inputToken === clearedToken) {
        setInput(messageContent, inputLocalOnly || Boolean(secureWebSearch.setup));
      }
    };
    clearLiveActivity();
    useMessagesStore.getState().setLiveStatus('正在理解你的请求');
    try { await subscribeToAgentEvents(sessionId); }
    catch {
      if (isCurrentSessionGeneration(sessionId, generation)) restoreUnsentInput();
      return 'not_sent';
    }
    if (!isCurrentSessionGeneration(sessionId, generation)) return 'not_sent';
    returnToLatest();
    const tailId = transcriptTailRef.current?.lastId;
    // A stopped approval can settle its original row while the next turn
    // runs. Refresh that receipt too; the ordinary path reads only new rows.
    const beforeSend = useMessagesStore.getState().messages;
    const persistedTail = beforeSend.find(message => message.id === tailId);
    const previousReply = persistedTail?.role === 'assistant' ? persistedTail
      : latestConversationMessage(beforeSend.filter(message => message.id !== confirmationPlaceholderRef.current?.id), sessionId);
    const maySettleInPlace = previousReply?.taskRun?.status === 'awaiting_confirmation'
      || [...authoritativeToolResultsByCallId(previousReply?.toolResults ?? []).values()]
        .some(result => result.confirmationRequired && result.confirmationStatus === 'pending');
    const cursor = tailId && !maySettleInPlace ? { afterId: tailId } : undefined;
    const refreshMode = cursor ? 'append' : tailId ? 'refresh' : 'replace';
    isStreamingRef.current = true;
    setIsStreaming(true);
    const userMessage = {
      id: queueId ?? crypto.randomUUID(),
      sessionId,
      role: 'user' as const,
      content: messageContent,
      ...(files.length ? { textAttachments: files } : {}),
      createdAt: Date.now(),
    };
    appendMessage(userMessage);
    onMessageSent(userMessage);

    // Immediately insert a placeholder assistant bubble for streaming text
    const placeholderId = crypto.randomUUID();
    setStreamingMsgId(placeholderId);
    appendMessage({
      id: placeholderId,
      sessionId,
      role: 'assistant',
      content: '',
      createdAt: Date.now(),
    });

    try {
      const reply = await sendMessage({
        sessionId,
        clientMessageId: userMessage.id,
        role: 'user',
        content: messageContent,
        textAttachments: files,
        ...currentForegroundInteraction(sessionId),
        webSearchSetup: secureWebSearch.setup,
      });
      if (isCurrentSessionGeneration(sessionId, generation)) {
        // Replace the placeholder with the actual reply
        useMessagesStore.getState().removeMessage(placeholderId);
        // The backend owns durable message IDs and may enrich the reply with
        // task-run data. Reloading the completed turn keeps later edit/delete
        // actions bound to persisted rows rather than optimistic placeholders.
        try {
          const page = await getMessagePage(sessionId, cursor);
          const refreshedMessages = await hydrateTimelineBlocks(sessionId, page.messages,
            () => isCurrentSessionGeneration(sessionId, generation));
          if (isCurrentSessionGeneration(sessionId, generation)) {
            commitTailPage(page, refreshedMessages, refreshMode);
            if (!refreshedMessages.some(message => message.id === reply.id)) appendMessage(reply);
          }
        } catch {
          if (isCurrentSessionGeneration(sessionId, generation)) appendMessage(reply);
        }
      }
      if (isCurrentSessionGeneration(sessionId, generation) && stopEpoch === stopEpochRef.current && followUpsCanContinue(reply)) {
        readyFollowUps.current = { sessionId, generation, stopEpoch };
      }
      return 'accepted';
    } catch (err) {
      console.error('[ChatArea] sendMessage error:', err);
      let accepted = false;
      let durableOutcomeVisible = false;
      if (isCurrentSessionGeneration(sessionId, generation)) {
        useMessagesStore.getState().removeMessage(placeholderId);
        // A model/transport failure can occur after the user turn was saved.
        // Only the durable client ID decides whether the submitted snapshot
        // was accepted. Never automatically retry an uncertain send.
        try {
          const page = await getMessagePage(sessionId, cursor);
          if (page.reset && !page.messages.some(message => message.id === userMessage.id)) {
            const submitted = await getMessagePage(sessionId, { aroundId: userMessage.id });
            if (submitted.messages.some(message => message.id === userMessage.id && message.sessionId === sessionId && message.role === 'user')) accepted = true;
          }
          const durableMessages = page.messages;
          if (!isCurrentSessionGeneration(sessionId, generation)) return 'unknown';
          accepted ||= durableMessages.some((message) => message.id === userMessage.id
            && message.sessionId === sessionId && message.role === 'user');
          if (accepted) {
            const refreshedMessages = await hydrateTimelineBlocks(sessionId, durableMessages,
              () => isCurrentSessionGeneration(sessionId, generation));
            if (isCurrentSessionGeneration(sessionId, generation)) {
              commitTailPage(page, refreshedMessages, refreshMode);
              // The saved result of this exact turn can settle a lost
              // transport response, regardless of whether the model succeeded.
              durableOutcomeVisible = refreshedMessages.some((message) =>
                message.sessionId === sessionId && message.role === 'assistant'
                && message.parentId === userMessage.id && Boolean(message.content.trim())
                && message.taskRun?.id === message.id
                && ['completed', 'needs_attention', 'provider_unavailable', 'failed'].includes(message.taskRun.status));
            }
          } else useMessagesStore.getState().removeMessage(userMessage.id);
        } catch { /* Unknown persistence: retain attachments for user inspection. */ }
        if (!isCurrentSessionGeneration(sessionId, generation)) return 'unknown';
        if (!accepted) restoreUnsentInput();
        if (!durableOutcomeVisible) appendMessage({
          id: crypto.randomUUID(),
          sessionId,
          role: 'assistant',
          content: formatModelSendError(err),
          createdAt: Date.now(),
        });
      }
      return accepted ? 'accepted' : 'unknown';
    } finally {
      // A live confirmation may take over this anchor before send returns.
      // Other stale requests still clean only their own optimistic message.
      if (confirmationPlaceholderRef.current?.id !== placeholderId) useMessagesStore.getState().removeMessage(placeholderId);
      if (isCurrentSessionGeneration(sessionId, generation)) {
        setIsStreaming(false);
        isStreamingRef.current = false;
        setStreamingMsgId(null);
        window.dispatchEvent(new Event(AUTOMATIONS_UPDATED_EVENT));
      }
    }
  };

  const onAbort = async () => {
    const sessionId = session?.id;
    if (!sessionId || !isStreamingRef.current || isStopPending(sessionId)) return;
    const generation = sessionGenerationRef.current;
    useMessagesStore.setState((state) => ({ stoppingSessions: new Set(state.stoppingSessions).add(sessionId) }));
    // Fence continuation immediately; interrupt IPC may be slow or lost.
    stopEpochRef.current += 1;
    readyFollowUps.current = null;
    unsubscribeFromAgentEvents();
    setIsStreaming(false);
    setPauseAction(null);
    pauseAttemptRef.current = null;
    setResolvingCallId(null);
    try {
      await interruptAgent(sessionId);
    } catch {
      if (isCurrentSessionGeneration(sessionId, generation)) appendMessage({
        id: crypto.randomUUID(), sessionId, role: 'assistant', createdAt: Date.now(),
        content: '未能确认停止请求，Agent 可能仍在执行。请先核对运行状态与操作结果，不要重复提交原任务。',
      });
    } finally {
      useMessagesStore.setState((state) => {
        const stoppingSessions = new Set(state.stoppingSessions);
        stoppingSessions.delete(sessionId);
        return { stoppingSessions };
      });
      if (isCurrentSessionGeneration(sessionId, generation)) composerInputRef.current?.focus();
    }
  };

  const onContinueTask = async (messageId: string, action: TaskRecoveryAction, automatic = false) => {
    const sessionId = session?.id;
    if (!sessionId || isStreamingRef.current || historyBlocked || historyAttempt.current || routingRequest.current
      || resolvingCallId || dispatchingFollowUps.current.has(sessionId) || isStopPending(sessionId)) return;
    const source = latestConversationMessage(useMessagesStore.getState().messages, sessionId);
    if (source?.id !== messageId || taskRecoveryState(source).action !== action) return;
    const resultsOnly = action === 'resultsOnly';
    const { activeApiConfig, apiConfigLoaded, apiConfigLoadError } = useSettingsStore.getState();
    const readiness = getModelConfigReadiness(activeApiConfig, apiConfigLoaded, apiConfigLoadError);
    if (import.meta.env.VITE_ANGELBOT_DESKTOP_E2E !== '1'
      && (readiness.kind === 'needs-credentials' || readiness.kind === 'invalid')) {
      if (!automatic) openCurrentModelConnection();
      return;
    }

    const generation = ++sessionGenerationRef.current;
    const stopEpoch = stopEpochRef.current;
    const current = () => isCurrentSessionGeneration(sessionId, generation);
    const placeholderId = crypto.randomUUID();
    readyFollowUps.current = null;
    setRecoveryNotice(null);
    setPauseAction(null);
    pauseAttemptRef.current = null;
    clearLiveActivity();
    if (automatic) autoTurn.current = generation;
    useMessagesStore.getState().setLiveStatus(automatic ? AUTO_CONTINUE_STATUS : resultsOnly ? '正在根据已有结果回答' : '正在继续任务');
    isStreamingRef.current = true;
    setIsStreaming(true);
    try {
      await subscribeToAgentEvents(sessionId);
      if (!current() || stopEpoch !== stopEpochRef.current) return;
      if (automatic) {
        const latest = latestConversationMessage(useMessagesStore.getState().messages, sessionId);
        if (latest?.id !== messageId || latest.taskRun?.status !== 'needs_attention'
          || taskRecoveryState(latest).action !== 'continue') return;
      }
      setStreamingMsgId(placeholderId);
      appendMessage({ id: placeholderId, sessionId, role: 'assistant', content: '', createdAt: Date.now() });
      let reply: Message | undefined;
      try {
        if (automatic) attemptedStartupReplies.add(messageId);
        reply = await continueAgentTask({
          sessionId, messageId, interaction: currentForegroundInteraction(sessionId),
          ...(automatic ? { automatic: true } : {}), ...(resultsOnly ? { resultsOnly: true } : {}),
        });
      } catch (error) {
        if (current() && stopEpoch === stopEpochRef.current) {
          setRecoveryNotice({ messageId, text: formatModelSendError(error) });
        }
      }
      if (!current()) return;
      try {
        const page = await getMessagePage(sessionId);
        const refreshed = await hydrateTimelineBlocks(sessionId, page.messages, current);
        if (!refreshed.some((message) => message.id === messageId)
          || (reply && !refreshed.some((message) => message.id === reply?.id))) {
          throw new Error('Continuation history is not confirmed');
        }
        if (current()) commitTailPage(page, refreshed, 'refresh');
      } catch {
        if (!current()) return;
        if (reply) appendMessage(reply);
        else setHistoryAction({ sessionId, generation, pending: false, error: true, kind: 'load',
          notice: '未能核对任务状态，请重新载入对话。' });
      }
      if (!resultsOnly && reply && current() && stopEpoch === stopEpochRef.current && followUpsCanContinue(reply)) {
        readyFollowUps.current = { sessionId, generation, stopEpoch };
      }
    } catch {
      if (current() && stopEpoch === stopEpochRef.current) {
        setRecoveryNotice({ messageId, text: '未能连接到任务运行状态，请重试。' });
      }
    } finally {
      if (confirmationPlaceholderRef.current?.id !== placeholderId) useMessagesStore.getState().removeMessage(placeholderId);
      if (current()) {
        isStreamingRef.current = false;
        setIsStreaming(false);
        setStreamingMsgId(null);
        window.dispatchEvent(new Event(AUTOMATIONS_UPDATED_EVENT));
      }
    }
  };

  useEffect(() => {
    const candidate = restartCandidate.current;
    if (!candidate || !modelReady || !preferencesReady || historyBlocked) return;
    restartCandidate.current = null;
    const { sessionId, messageId, generation } = candidate;
    if (!isCurrentSessionGeneration(sessionId, generation) || attemptedStartupReplies.has(messageId)
      || recoveryMessage?.id !== messageId || recoveryMessage.taskRun?.status !== 'needs_attention'
      || resultToReview?.id === messageId || pending || showRunControls || routingBusy || pendingProjectMessageRef.current) return;
    void onContinueTask(messageId, 'continue', true);
  });

  const togglePause = async () => {
    if (!session?.id || !isStreamingRef.current || isStopPending(session.id)) return;
    const sessionId = session.id;
    const generation = sessionGenerationRef.current;
    const stopEpoch = stopEpochRef.current;
    const previous = pauseAttemptRef.current;
    if (previous?.sessionId === sessionId && previous.generation === generation
      && previous.stopEpoch === stopEpoch) return;
    const attempt: PauseAction = { sessionId, generation, stopEpoch, pending: true, paused: isPaused };
    const targetPaused = !isPaused;
    pauseAttemptRef.current = attempt;
    setPauseAction(attempt);
    const current = () => pauseAttemptRef.current === attempt && isStreamingRef.current
      && isCurrentSessionGeneration(sessionId, generation) && stopEpochRef.current === stopEpoch;
    try {
      if (targetPaused) await pauseAgent(sessionId); else await resumeAgent(sessionId);
      if (current()) {
        setPauseAction({ ...attempt, paused: targetPaused, pending: false });
      }
    } catch {
      if (current()) setPauseAction({ ...attempt, pending: false,
        error: `未能确认${targetPaused ? '暂停' : '继续运行'}，请核对当前任务状态；不会自动重试。`,
      });
    } finally {
      if (pauseAttemptRef.current === attempt) pauseAttemptRef.current = null;
    }
  };

  const onSteer = async (text: string) => {
    const { liveMessageId: replyId, inputToken } = useMessagesStore.getState();
    if (!session?.id || !replyId) throw new Error('当前轮暂时无法接收引导。');
    if (isStopPending(session.id)) throw new Error('正在停止，请稍候。');
    await submitSteeringMessage(session.id, replyId, text);
    clearSubmittedInput(session.id, text, inputToken);
  };
  const onFollowUp = async (text: string) => {
    if (!session?.id) throw new Error('会话不可用。');
    if (isStopPending(session.id)) throw new Error('正在停止，请稍候。');
    const previous = addingFollowUp.current;
    const submission = previous?.sessionId === session.id && previous.text === text
      ? previous : { sessionId: session.id, text, id: crypto.randomUUID() };
    addingFollowUp.current = submission;
    await changeFollowUps(session.id, { kind: 'add', id: submission.id, text });
    if (addingFollowUp.current === submission) addingFollowUp.current = null;
  };

  const sendNextFollowUp = async () => {
    const sessionId = session?.id;
    const next = queuedFollowUps[0];
    if (!sessionId || !next || next.unconfirmed || next.id === editingFollowUp?.id || isStreamingRef.current
      || dispatchingFollowUps.current.has(sessionId) || isStopPending(sessionId)) return;
    dispatchingFollowUps.current.add(sessionId);
    setDispatchingFollowUp(next.id);
    const generation = sessionGenerationRef.current;
    const stopEpoch = stopEpochRef.current;
    try {
      const items = await updateQueue(sessionId, { kind: 'claim', id: next.id });
      const claimed = items?.find(item => item.id === next.id && item.unconfirmed);
      if (!claimed) return;
      const result = isCurrentSessionGeneration(sessionId, generation) && stopEpoch === stopEpochRef.current
        ? await onSend(claimed.text, [], false, claimed.id) : 'not_sent';
      // A saved user turn atomically consumes its queue row. Only release a
      // claim if this window knows the send never reached the backend.
      await updateQueue(sessionId, result === 'not_sent'
        ? { kind: 'release', id: next.id } : { kind: 'read' });
    } finally {
      dispatchingFollowUps.current.delete(sessionId);
      setDispatchingFollowUp((id) => id === next.id ? null : id);
    }
  };

  useEffect(() => {
    if (showRunControls || dispatchingFollowUp || historyBlocked || routingBusy || !queuedFollowUps.length
      || (editingFollowUp && editingFollowUp.id === queuedFollowUps[0]?.id)) return;
    const ready = readyFollowUps.current;
    if (!ready) return;
    readyFollowUps.current = null;
    if (ready.sessionId === session?.id && ready.generation === sessionGenerationRef.current && ready.stopEpoch === stopEpochRef.current) {
      void sendNextFollowUp();
    }
  });

  /**
   * Confirmation handler used by ContentBlockRenderer. It resolves the tool
   * call through the existing pipeline and waits for the backend result before
   * refreshing the inline state.
   */
  const onBlockResolveConfirmation = (
    callId: string,
    decision: 'approved' | 'rejected',
    previewId?: string,
  ): DesktopApprovalResolution | Promise<DesktopApprovalResolution> => {
    const messageId = useMessagesStore.getState().liveMessageId;
    if (messageId) return onResolveConfirmation(messageId, callId, decision, previewId);
  };

  useEffect(() => {
    const routedMessage = pendingProjectMessageRef.current;
    if (!routedMessage?.sessionId) return;
    if (currentHistoryAction?.kind === 'load' && currentHistoryAction.pending) return;
    pendingProjectMessageRef.current = null;
    if (activeWorkspaceId !== routedMessage.workspaceId || session?.id !== routedMessage.sessionId) {
      routedMessage.resolve('not_sent');
      return;
    }
    const sending = onSend(routedMessage.text, routedMessage.files, false);
    const routedGeneration = sessionGenerationRef.current;
    void sending.then((result) => {
      if (result === 'accepted') {
        const sourceSessionId = routedMessage.sourceSessionId;
        if (sourceSessionId) clearSubmittedInput(sourceSessionId, routedMessage.text, routedMessage.sourceInputToken);
      }
      if (result !== 'accepted' && isCurrentSessionGeneration(routedMessage.sessionId!, routedGeneration)
        && useWorkspacesStore.getState().activeWorkspaceId === routedMessage.workspaceId
        && useSessionsStore.getState().activeSessionId === routedMessage.sessionId) {
        composerInputRef.current?.restoreFiles(routedMessage.files);
      }
      routedMessage.resolve(result);
    });
  }, [session?.id, activeWorkspaceId, routeVersion, currentHistoryAction?.kind, currentHistoryAction?.pending, clearSubmittedInput]);

  const onResolveConfirmation = async (
    messageId: string,
    callId: string,
    decision: 'approved' | 'rejected',
    previewId?: string,
    reportFailure = false,
  ): Promise<DesktopApprovalResolution> => {
    if (!session?.id || resolvingCallId || approvalInFlight.current === session.id) {
      if (reportFailure) throw new Error('当前确认正在处理，请稍候。');
      return;
    }
    if (isStopPending(session.id)) throw new Error('正在停止，请稍候。');
    const sessionId = session.id;
    const generation = ++sessionGenerationRef.current;
    const stopEpoch = stopEpochRef.current;
    const stillCurrent = () => isCurrentSessionGeneration(sessionId, generation)
      && stopEpoch === stopEpochRef.current;
    const loadConfirmationHistory = (page: MessagePage) => {
      const refreshed = page.messages;
      commitTailPage(page, refreshed, 'refresh');
      const latest = latestConversationMessage(refreshed, sessionId);
      if (latest?.role !== 'assistant' || latest.taskRun?.status !== 'needs_attention') return;
      // Show the receipt and continuation immediately. Only read the latest
      // recovery journal for the optional connection action.
      void hydrateTimelineBlocks(sessionId, [latest], stillCurrent).then(([hydrated]) => {
        if (!stillCurrent() || !hydrated.modelRequestFailed) return;
        const current = useMessagesStore.getState().messages;
        const last = latestConversationMessage(current, sessionId);
        if (last?.id !== latest.id || last.taskRun?.status !== 'needs_attention' || last.modelRequestFailed) return;
        loadMessages(current.map((message) => message === last ? { ...message, modelRequestFailed: true } : message));
      });
    };
    setPauseAction(null);
    pauseAttemptRef.current = null;
    const liveTool = useMessagesStore.getState().liveBlocks.find((block): block is Extract<LiveBlock, { kind: 'tool_call' }> =>
      block.kind === 'tool_call' && block.callId === callId);
    const toolName = useMessagesStore.getState().messages.find((message) => message.id === messageId)
      ?.toolCalls?.find((call) => call.id === callId)?.name
      ?? liveTool?.toolName;
    approvalInFlight.current = sessionId;
    setResolvingCallId(callId);
    let resolved = false;
    let placeholderId: string | null = null;
    let unsuccessfulReceipt = false;
    try {
      if (decision === 'approved') {
        // Resolution owns both the approved action and any backend continuation.
        // Keep the streaming anchor if its original send returns while
        // subscribing. That send must no longer clean up the shared anchor.
        const existingPlaceholder = useMessagesStore.getState().messages.find((message) =>
          message.id === streamingMsgId && message.sessionId === sessionId
          && message.role === 'assistant' && !message.content);
        if (existingPlaceholder) {
          placeholderId = existingPlaceholder.id;
          confirmationPlaceholderRef.current = { id: placeholderId, generation };
        }
        // The retained live trace can reappear inside the new placeholder.
        // This call is now resolving, not asking for approval again: otherwise
        // its remounted card starts a target read that competes with execution.
        useMessagesStore.setState((state) => ({
          liveBlocks: state.liveBlocks.map((block) => block.kind === 'tool_call'
            && block.callId === callId && block.status === 'needs_approval'
            ? { ...block, status: 'running' } : block),
        }));
        await subscribeToAgentEvents(sessionId);
        if (!isCurrentSessionGeneration(sessionId, generation) || stopEpoch !== stopEpochRef.current) return;
        if (hasNewer) returnToLatest();
        if (!placeholderId) {
          placeholderId = crypto.randomUUID();
          appendMessage({ id: placeholderId, sessionId, role: 'assistant', content: '', createdAt: Date.now() });
          confirmationPlaceholderRef.current = { id: placeholderId, generation };
        }
        setStreamingMsgId(placeholderId);
        setIsStreaming(true);
      }
      const result = await resolveAgentConfirmation({
        sessionId,
        messageId,
        callId,
        decision,
        previewId,
        ...(decision === 'approved' ? { interaction: currentForegroundInteraction(sessionId) } : {}),
      });
      resolved = true;
      unsuccessfulReceipt = !result.success || isResultUnknown(result);
      if (isCurrentSessionGeneration(sessionId, generation)) {
        addToolResult(messageId, result);
      }

      if (isCurrentSessionGeneration(sessionId, generation)) {
        clearLiveActivity();
        const page = await getMessagePage(sessionId);
        if (!isCurrentSessionGeneration(sessionId, generation)) return;
        loadConfirmationHistory(page);
        const reply = page.messages.find((message) => message.id === messageId);
        if (decision === 'approved' && reply?.taskRun?.status === 'completed'
          && stopEpoch === stopEpochRef.current && followUpsCanContinue(reply)) {
          readyFollowUps.current = { sessionId, generation, stopEpoch };
        }
      }
    } catch (err) {
      console.error('[ChatArea] resolve confirmation error:', err);
      if (isCurrentSessionGeneration(sessionId, generation)) {
        try {
          const page = await getMessagePage(sessionId);
          if (isCurrentSessionGeneration(sessionId, generation)) {
            const durableTurn = page.messages.find((message) => message.id === messageId && message.sessionId === sessionId);
            const durableResult = authoritativeToolResultsByCallId(durableTurn?.toolResults ?? []).get(callId);
            const stillPending = durableResult?.confirmationRequired && durableResult.confirmationStatus === 'pending';
            const recheckRequired = !resolved && decision === 'approved' && previewId && stillPending;
            // Record before replacing the live renderer with its durable card.
            // This is UI-only evidence, not a retryable/unknown tool result.
            if (recheckRequired) setFailedDesktopPreview({ sessionId, messageId, callId, previewId });
            clearLiveActivity();
            loadConfirmationHistory(page);
            if (recheckRequired) return 'recheck_required';
          }
        } catch {
          if (!isCurrentSessionGeneration(sessionId, generation)) return;
          const mayHaveExecuted = toolName === 'run_project_command' || toolName?.startsWith('mcp_')
            || Boolean(previewId && toolName && requiresDesktopActionPreview(toolName));
          if (!resolved && decision === 'approved' && (previewId || mayHaveExecuted)) {
            if (mayHaveExecuted) {
              markUnknownPersistedConfirmation(messageId, callId);
              useMessagesStore.setState((state) => ({ liveBlocks: markUnknownLiveConfirmation(state.liveBlocks, callId) }));
            }
            if (previewId) throw err;
          } else if (!resolved) {
            useMessagesStore.setState((state) => ({ liveBlocks: restoreRetryableLiveConfirmation(state.liveBlocks, callId) }));
            addToolResult(messageId, {
              callId,
              toolName: 'confirmation',
              success: false,
              output: 'Failed to resolve confirmation. Please try again.',
              error: 'Failed to resolve confirmation. Please try again.',
              confirmationRequired: true,
              confirmationStatus: 'pending',
            });
          }
        }
      }
      if (reportFailure) throw err;
    } finally {
      if (approvalInFlight.current === sessionId) approvalInFlight.current = null;
      if (placeholderId) {
        const owner = confirmationPlaceholderRef.current;
        if (owner?.id !== placeholderId || owner.generation === generation) useMessagesStore.getState().removeMessage(placeholderId);
        if (owner?.id === placeholderId && owner.generation === generation) confirmationPlaceholderRef.current = null;
      }
      if (isCurrentSessionGeneration(sessionId, generation)) {
        setResolvingCallId(null);
        setIsStreaming(false);
        setStreamingMsgId(null);
        window.dispatchEvent(new Event(AUTOMATIONS_UPDATED_EVENT));
      }
    }
    if (reportFailure && unsuccessfulReceipt) throw new Error('未取得成功的写入回执，请核对任务结果。');
  };

  useImperativeHandle(delegationActions, () => ({
    reveal(messageId, callId) { void jumpToMessage(messageId, true, true, callId); },
    async apply(sessionId, messageId, callId) {
      const isActive = () => session?.id === sessionId && useSessionsStore.getState().activeSessionId === sessionId;
      if (!isActive()) throw new Error('请重新打开该任务所在的会话。');
      const page = await getMessagePage(sessionId, { aroundId: messageId });
      const turn = page.messages.find(m => m.sessionId === sessionId && m.id === messageId);
      const receipt = authoritativeToolResultsByCallId(turn?.toolResults ?? []).get(callId);
      if (!isActive() || !turn || !turn.toolCalls?.some(call => call.id === callId && call.name === 'materialize_delegated_change')
        || !receipt?.confirmationRequired || receipt.toolName !== 'materialize_delegated_change' || receipt.confirmationStatus !== 'pending') {
        throw new Error('写入确认已变化，请刷新任务。');
      }
      if (unknownResultCalls(turn).length) throw new Error('请先回到这条消息核对未确认的操作结果。');
      await onResolveConfirmation(messageId, callId, 'approved', undefined, true);
    },
  }));

  // ── Message action handlers ─────────────────────────────────────────────────

  const messagesRef = useRef(messages);
  messagesRef.current = windowMessages;

  const handleEditMessage = useCallback(async (messageId: string, newContent: string) => {
    if (!session?.id || isStreamingRef.current || isStopPending(session.id) || historyAttempt.current || historyBlocked) return;
    const sessionId = session.id;
    const generation = ++sessionGenerationRef.current;
    const stopEpoch = stopEpochRef.current;
    const attempt = Symbol();
    historyAttempt.current = attempt;
    const current = () => historyAttempt.current === attempt && isCurrentSessionGeneration(sessionId, generation);
    const transcript = messagesRef.current;
    const edit = { messageId, sourceContent: transcript.find((message) => message.id === messageId)?.content ?? '', content: newContent };
    const placeholderId = crypto.randomUUID();
    setHistoryAction({ sessionId, generation, pending: true, edit });
    try {
      setIsStreaming(true);
      setStreamingMsgId(placeholderId);
      clearLiveActivity();
      useMessagesStore.getState().setLiveStatus('正在基于编辑后的消息重新生成');
      await subscribeToAgentEvents(sessionId);
      if (!current()) return;
      returnToLatest();
      const editedIndex = transcript.findIndex((message) => message.id === messageId);
      if (editedIndex >= 0) {
        // Backend atomically replaces the edited turn and its later branch.
        // Keep the replacement user turn visible while its new assistant
        // response streams. This avoids a blank gap between pressing resend
        // and receiving the durable transcript back from the backend.
        const editedMessage = {
          ...transcript[editedIndex],
          content: newContent,
        };
        useMessagesStore.setState({
          messages: [
            ...transcript.slice(0, editedIndex),
            editedMessage,
            {
              id: placeholderId,
              sessionId,
              role: 'assistant',
              content: '',
              createdAt: Date.now(),
            },
          ],
        });
      }
      const reply = await editAndResendMessage({
        sessionId,
        messageId,
        content: newContent,
        ...currentForegroundInteraction(sessionId),
      });
      if (current()) {
        useMessagesStore.getState().removeMessage(placeholderId);
        try {
          const page = await getMessagePage(sessionId);
          const durableMessages = page.messages;
          if (!current()) return;

          // Never let a transient or inconsistent reload erase the local
          // replacement turn. The backend preserves `messageId` on a resend;
          // its absence is therefore a recoverable refresh failure, not an
          // empty conversation.
          if (!durableMessages.some((message) => message.id === messageId && message.role === 'user' && message.content === newContent)) {
            throw new Error('Edited turn not confirmed');
          }

          const hydrated = await hydrateTimelineBlocks(sessionId, durableMessages, current);
          if (!current()) return;
          commitTailPage(page, hydrated);
          setHistoryAction(null);
          if (stopEpoch === stopEpochRef.current && followUpsCanContinue(reply)) {
            readyFollowUps.current = { sessionId, generation, stopEpoch };
          }
        } catch {
          if (!current()) return;
          appendMessage(reply);
          setHistoryAction({ sessionId, generation, pending: false, error: true, edit });
        }
      }
    } catch {
      if (current()) {
        // A failed transport/model request may already have replaced history.
        // Read the durable branch, never restore the pre-send snapshot as fact
        // and never retry the edit automatically.
        try {
          const page = await getMessagePage(sessionId);
          const hydrated = await hydrateTimelineBlocks(sessionId, page.messages, current);
          if (!current()) return;
          clearLiveActivity();
          commitTailPage(page, hydrated);
          setHistoryAction({ sessionId, generation, pending: false,
            notice: '未能确认重新生成结果；已载入保存记录，请先核对任务状态。',
            edit: hydrated.some((message) => message.id === messageId && message.role === 'user'
              && message.content === edit.sourceContent && message.content !== newContent) ? edit : undefined });
        } catch {
          if (current()) setHistoryAction({ sessionId, generation, pending: false, error: true, edit });
        }
      }
    } finally {
      if (confirmationPlaceholderRef.current?.id !== placeholderId) useMessagesStore.getState().removeMessage(placeholderId);
      if (isCurrentSessionGeneration(sessionId, generation)) {
        setIsStreaming(false);
        setStreamingMsgId(null);
        window.dispatchEvent(new Event(AUTOMATIONS_UPDATED_EVENT));
      }
      if (historyAttempt.current === attempt) historyAttempt.current = null;
    }
  }, [session?.id, historyBlocked, clearLiveActivity, subscribeToAgentEvents, appendMessage, hydrateTimelineBlocks, commitTailPage, returnToLatest]);

  // Omitting messageId only reloads history; it never retries an edit or delete
  // whose outcome is unknown. Both paths preserve the same generation owner.
  const handleHistoryAction = useCallback(async (messageId?: string) => {
    if (!session?.id || isStreaming || isStopPending(session.id) || historyAttempt.current) return;
    if (messageId && currentHistoryAction?.error) return;
    if (messageId && !confirm('删除这条消息及其后续分支？已执行的操作不会撤销，删除记录无法恢复。')) return;
    const sessionId = session.id;
    const generation = sessionGenerationRef.current;
    const edit = messageId ? undefined : currentHistoryAction?.edit;
    const loadingHistory = currentHistoryAction?.kind === 'load';
    const attempt = Symbol();
    historyAttempt.current = attempt;
    const current = () => historyAttempt.current === attempt && isCurrentSessionGeneration(sessionId, generation);
    setHistoryAction({ sessionId, generation, pending: true, edit,
      ...(loadingHistory ? { kind: 'load', notice: '正在重新读取对话记录…' } : {}) });
    try {
      if (messageId) await deleteMessage(messageId);
      if (!current()) return;
      const page = await getMessagePage(sessionId);
      const hydrated = await hydrateTimelineBlocks(sessionId, page.messages, current);
      if (current()) {
        if (!isStreamingRef.current) {
          clearLiveActivity();
          returnToLatest();
          commitTailPage(page, hydrated);
        }
        setHistoryAction(edit && hydrated.some((message) => message.id === edit.messageId && message.role === 'user'
          && message.content === edit.sourceContent && message.content !== edit.content)
          ? { sessionId, generation, pending: false, edit, notice: '已载入保存记录；未采用的修改保留在编辑框中，发送前请先核对任务结果。' }
          : null);
      }
    } catch {
      if (current()) setHistoryAction({ sessionId, generation, pending: false, error: true, edit,
        ...(loadingHistory ? { kind: 'load', notice: '暂时无法读取对话记录。输入草稿已保留，请重新载入后继续。' } : {}) });
    } finally {
      if (historyAttempt.current === attempt) historyAttempt.current = null;
    }
  }, [session?.id, isStreaming, currentHistoryAction?.error, currentHistoryAction?.edit, currentHistoryAction?.kind, clearLiveActivity, hydrateTimelineBlocks, commitTailPage, returnToLatest]);

  const handleCopyMessage = useCallback((_messageId: string) => {
    // Clipboard write is handled inside MessageActions; this is just a callback hook
  }, []);

  const showEmptyState = messages.length === 0 && !historyBlocked;
  const renderRecoveryCard = (record?: ReactNode) => recoveryCardId && recoveryMessage && (
    <TaskRecoveryCard message={recoveryMessage} disabled={historyBlocked || routingBusy || Boolean(resolvingCallId)}
      notice={recoveryNotice?.messageId === recoveryCardId ? recoveryNotice.text : undefined}
      onRecover={(action) => { void onContinueTask(recoveryCardId, action); }}
      canLocateFiles={Boolean(onToggleWorkbench || onOpenWorkbenchView)}
      approvedWrite={approvedWrite} cardRef={recoveryCardRef} byInput={recoveryByInput} record={record} />
  );

  return (
    <main className="main-with-nav">
      <div className={activeWorkspaceKind === 'personal' ? 'chat-area chat-area--daily' : 'chat-area'}>
        <RuntimeHealthNotice renderHeader={(runtimeStatus) => <ChatHeader
          onToggleWorkbench={onToggleWorkbench} workbenchOpen={workbenchOpen} runtimeStatus={runtimeStatus} />} />
        {missingReplySession && missingReplySession === session?.id && <aside className="workspace-route-notice" role="status">
          <span>暂时无法定位通知对应的回复，可以查看当前对话。</span>
          <button type="button" aria-label="关闭回复定位提示" onClick={() => setMissingReplySession(null)}>×</button>
        </aside>}
        {routeNotice && routeNotice.workspaceId === activeWorkspaceId && <aside className="workspace-route-notice" role="status"><span>{routeNotice.error || <>当前位于 <strong>{routeNotice.name}</strong> 项目，使用它独立的上下文。</>}</span><button type="button" onClick={() => { void useWorkspacesStore.getState().openWorkspace(routeNotice.sourceWorkspaceId).catch(() => setRouteNotice(current => current ? { ...current, error: '暂时无法返回日常，请重试；项目任务未取消。' } : null)); }}>返回日常，项目任务继续</button><button type="button" aria-label="关闭切换提示" onClick={() => setRouteNotice(null)}>×</button></aside>}
        <UpdateNotice />
        <TaskDecisionCard decision={taskDecision} />
      <div className={`chat-main${showEmptyState ? ' chat-main--empty' : ''}`}>
      <div className={`chat-transcript${(hasOlder || renderedMessages.some(message => message.role === 'user')) ? ' chat-transcript--indexed' : ''}`}>
      <div className="messages" ref={containerRef} onScroll={updateFollowLatest}>
        {showEmptyState && <ChatEmptyState />}
        {pagingError && <p className="conversation-page" role="status">{pagingError}</p>}
        {hasOlder && <button className="conversation-page" type="button" aria-disabled={paging} onClick={(event) => loadAdjacent('older', event.detail === 0, event.currentTarget)}>加载更早消息</button>}
        {renderedMessages.map((message, index) => {
          const reviewingResult = !showRunControls && message.id === resultToReview?.id;
          const compactTitle = !(isStreaming && message.id === streamingMsgId) && compactRunTitle(message);
          // A failed agent_loop receipt describes the terminal notice itself.
          // Keep its log, but do not mark successful tools as a second failure.
          const recordOnly = Boolean(compactTitle && !reviewingResult
            && message.toolResults?.some(result => result.toolName === 'agent_loop' && !result.success)
            && message.toolResults.every(result => result.toolName === 'agent_loop' || result.success));
          const steps = message.role === 'assistant' && (message.toolCalls?.length ?? 0) > 0 && (
            !message.timelineBlocks?.length
            || message.toolResults?.some((result) =>
              result.confirmationStatus === 'pending' || result.confirmationStatus === 'rejected'
              || isFailedToolResult(result.toolName, result))
          ) && (
            <AgentRunSteps
              toolCalls={isStreaming && liveMessageId
                && (message.id === streamingMsgId || message.id === liveMessageId)
                ? message.toolCalls?.filter((tool) => !livePendingCallIds.has(tool.id))
                : message.toolCalls}
              toolResults={message.toolResults}
              recordOnly={recordOnly}
              taskCompleted={message.taskRun?.status === 'completed'}
              reviewShown={!showRunControls && message.id === resultToReview?.id}
              sessionId={session?.id}
              messageId={message.id}
              desktopRecheck={desktopRecheck}
              onResolveConfirmation={isStopping ? undefined : onResolveConfirmation}
            />
          );
          const inlineRecovery = !hasNewer && !recoveryByInput && message.id === recoveryCardId;
          const delivery = onOpenWorkbenchView && !reviewingResult && !(isStreaming && message.id === streamingMsgId)
            ? windowDeliveries?.get(message.id)?.map((file, index) => ({ ...file, buttonId: `${deliveryScope}-${message.id}-${index}` })) : undefined;
          return (
          <Fragment key={message.id}>
          <div className={`message-row ${message.role}`} data-conversation-message-id={message.id}
            role="group" aria-label={message.role === 'assistant' ? 'AngelBot 回复' : message.role === 'user' ? '用户消息' : undefined}>
            <div className={`message-content ${(
              message.timelineBlocks?.length
              || (isStreaming && message.role === 'assistant' && message.id === streamingMsgId && liveBlocks.length)
              || (message.role === 'assistant' && (message.toolCalls?.length ?? 0) > 0)
            ) ? 'message-content--agent-turn' : ''}`}>
              {!recordOnly && steps}

              {message.role === 'user' && Boolean(message.textAttachments?.length) && (
                <div className="message-text-attachments" aria-label="已发送文本附件">
                  {message.textAttachments?.map((file, index) => (
                    <TextAttachmentDetails key={index} file={file} />
                  ))}
                </div>
              )}

              {message.role === 'assistant' && !(isStreaming && message.id === streamingMsgId) && (
                <>
                  {message.toolCalls?.filter((tool) => tool.name === 'pending_user_message').map((tool) => {
                    const { content } = parseToolArguments(tool);
                    return typeof content === 'string' && (
                      <p key={tool.id} className="composer-steering-receipt"><strong>引导</strong> {content}</p>
                    );
                  })}
                  <ToolActionReceipts toolCalls={message.toolCalls} toolResults={message.toolResults}
                    showUnknown={showRunControls || message.id !== resultToReview?.id} />
                </>
              )}

              {/* Live streaming is rendered through ContentBlockRenderer below; no separate timeline needed. */}

              {/* Live streaming: unified ContentBlock stream (text + inline tool cards).
                  Replaces both the standalone text panel and the parallel LiveAgentActivity
                  timeline so reasoning and tool calls are rendered in arrival order. */}
              {isStreaming && message.role === 'assistant' && message.id === streamingMsgId && liveBlocks.length ? (
                <div className="message-bubble message-bubble--content-stream">
                  <ContentBlockRenderer
                    blocks={liveBlocks}
                    sessionId={session?.id}
                    messageId={liveMessageId ?? undefined}
                    desktopRecheck={desktopRecheck}
                    onResolveConfirmation={onBlockResolveConfirmation}
                  />
                </div>
              ) : compactTitle ? (
                !inlineRecovery && <div className="task-recovery-header task-recovery-history">
                  <RunTitle stopped={message.taskRun?.status === 'stopped'}>{compactTitle}</RunTitle>
                  {recordOnly && steps}
                </div>
              ) : message.timelineBlocks?.length ? (
                <div className="message-bubble message-bubble--completed-agent-turn">
                  {message.content.trim() ? (
                    <div className="message-prose">
                      <MessageMarkdown content={message.content} deliveredFiles={delivery} />
                    </div>
                  ) : completedTimelineText(message.timelineBlocks) ? (
                    <div className="message-prose">
                      <MessageMarkdown content={completedTimelineText(message.timelineBlocks)} deliveredFiles={delivery} />
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className={message.role === 'assistant' ? 'message-bubble message-prose' : 'message-bubble'}>
                  <MessageMarkdown content={message.id === streamingMsgId ? streamingText : message.content} deliveredFiles={delivery} />
                </div>
              )}

              {message.metadata?.isToolExecuting && message.metadata.executingTool && (
                <ToolExecutingIndicator toolName={message.metadata.executingTool} />
              )}

              {reviewingResult ? (
                <ResultReviewCard message={message}
                  onOpenFiles={onOpenWorkbenchView ? () => onOpenWorkbenchView('files') : undefined}
                  cardRef={message.id === latestReviewId ? recoveryCardRef : undefined} />
              ) : delivery ? <ReplyFileDelivery files={delivery} /> : null}

              {inlineRecovery && renderRecoveryCard(recordOnly && steps)}

              {windowTimelineIds.has(message.id) && <HistoricalRunDetails message={message} onLoad={readHistoricalTimeline} />}

              <div className="message-footer">
                <MessageTime timestamp={message.createdAt} fromUser={message.role === 'user'}
                  previous={activeWorkspaceKind === 'personal' ? renderedMessages[index - 1]?.createdAt : undefined} />
                <MessageActions
                  message={message}
                  disabled={(showRunControls || historyBlocked) && message.role === 'user'}
                  recoveredEditContent={!historyBlocked && currentHistoryAction?.edit?.messageId === message.id
                    && currentHistoryAction.edit.sourceContent === message.content ? currentHistoryAction.edit.content : undefined}
                  isStreaming={isStreaming && message.id === streamingMsgId}
                  onEdit={handleEditMessage}
                  onDelete={handleHistoryAction}
                  onCopy={handleCopyMessage}
                />
              </div>
            </div>
          </div>
          </Fragment>
        ); })}
        {hasMoreNewer && <button className="conversation-page" type="button" aria-disabled={paging} onClick={(event) => loadAdjacent('newer', event.detail === 0, event.currentTarget)}>加载较新消息</button>}
      </div>
      <ConversationNavigation key={session?.id ?? 'none'} messages={renderedMessages} renderedMessages={renderedMessages} sessionId={session?.id}
        evidenceMessages={windowMessages} replyDeliveries={windowDeliveries ?? undefined}
        loadSearchPage={transcriptTail?.hasOlder || hasNewer ? searchConversationPage : undefined}
        containerRef={containerRef} showReturnToLatest={hasNewer} onJumpToMessage={jumpToMessage} onReturnToLatest={returnToLatest} />
      </div>
      <div className="composer">
        <WorkspaceActivityCapsule
          reviewInConversation={!showRunControls && Boolean(resultToReview)}
          workbenchOpen={workbenchOpen} onOpenDelegation={onOpenDelegation}
          onOpenTasks={onOpenWorkbenchView ? () => onOpenWorkbenchView('activity') : undefined} />
        {resultToReview && !showRunControls && (resultToReview.id !== latestMessage?.id || hasNewer
          || offscreenRecoveryId === resultToReview.id) && (
          <div className="chat-history-feedback">
            <button type="button" onClick={latestReviewId ? revealRecoveryCard
              : () => jumpToMessage(resultToReview.id, true, true)}>查看待核对结果</button>
          </div>
        )}
        {recoveryCardId && !recoveryByInput && (hasNewer || offscreenRecoveryId === recoveryCardId) && (
          <div className="chat-history-feedback">
            <button type="button" onClick={revealRecoveryCard}>查看任务恢复</button>
          </div>
        )}
        {pendingApproval && latestMessage && <div className="chat-history-feedback" role="status">
          <button type="button" onClick={() => jumpToMessage(latestMessage.id, true, true)}>查看待确认操作</button>
        </div>}
        {currentHistoryAction && <div className="chat-history-feedback" role={currentHistoryAction.pending ? 'status' : 'alert'}>
          <span>{currentHistoryAction.pending ? currentHistoryAction.notice ?? '正在更新对话记录…' : currentHistoryAction.notice
            ?? '未能确认删除或更新对话，请重新载入后核对结果，勿直接重复删除或发送。'}</span>
          {currentHistoryAction.error && <button type="button" onClick={() => { void handleHistoryAction(); }}>重新载入对话</button>}
        </div>}
        {draftSaveFailed && <p className="chat-history-feedback" role="status">未能将草稿更新保存到本机，重新打开前请先复制需要保留的内容。</p>}
        {recoveryByInput ? renderRecoveryCard() : !showRunControls && <ModelConfigurationNotice />}
        <ComposerInput
          ref={composerInputRef}
          value={input}
          onChange={(text) => setInput(text, showRunControls)}
          onSend={sendFromComposer}
          sessionId={session?.id}
          scopeKey={`${activeWorkspaceId ?? ''}:${session?.id ?? ''}`}
          queueContent={session && <FollowUpQueue key={session.id} items={waitingFollowUps}
            editing={editingFollowUp} setEditing={setEditingFollowUp}
            update={action => updateQueue(session.id, action)}
            error={queueError?.sessionId === session.id ? queueError.text : undefined}
            showSend={!isStreaming}
            sendDisabled={Boolean(isStopping || dispatchingFollowUp || historyBlocked || routingBusy || queuedFollowUps[0]?.unconfirmed || editingFollowUp?.id === queuedFollowUps[0]?.id)}
            sendNext={() => void sendNextFollowUp()} focusComposer={() => composerInputRef.current?.focus()} />}
          idleContent={showEmptyState && <>
            <ChatStarterPrompts isProject={activeWorkspaceKind === 'project'}
              onDraftSelect={(prompt) => composerInputRef.current?.insertIfEmpty(prompt)} />
            <ChatKnowledgeSuggestion onDismiss={() => composerInputRef.current?.focus()} />
          </>}
          onCancelRouting={routingBusy ? () => { routingRequest.current = null; setRoutingBusy(false); } : undefined}
          runControls={showRunControls && runStatus && (
            <div className="agent-run-controls">
              <div className="agent-run-status" role="status">{runStatus}</div>
              {currentPauseAction?.error && <p className="agent-run-error" role="alert">{currentPauseAction.error}</p>}
            </div>
          )}
          runAction={showRunControls && (
            <IconButton tooltip size="small" className={isPaused ? 'agent-run-resume' : 'agent-run-pause'}
              label={isPaused ? '继续运行' : '暂停'} onClick={togglePause}
              disabled={isStopping} busy={currentPauseAction?.pending}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                {isPaused ? <path d="M5 2.75 13 8l-8 5.25z" /> : <path d="M4 3h3v10H4zM9 3h3v10H9z" />}
              </svg>
            </IconButton>
          )}
          onStop={onAbort}
          stopPending={isStopping}
          onSteer={onSteer}
          onFollowUp={onFollowUp}
          isStreaming={showRunControls}
          soundEnabled={soundEnabled}
          onSoundToggle={() => setSoundEnabled((v) => !v)}
          disabled={!session || (historyBlocked && currentHistoryAction?.kind !== 'load')}
          sendDisabled={isStopping || historyBlocked || routingBusy || (!isStreaming && Boolean(dispatchingFollowUp))}
        />
      </div>
      </div>
      </div>
    </main>
  );
}
