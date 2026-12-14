import { authoritativeToolResultsByCallId } from '$lib/commands/agent-event';
import { getToolDisplayName } from '$lib/tool-display';
import type { Message, ToolResult } from '$types';

export const TASK_RECOVERY_LABELS: Readonly<Partial<Record<string, string>>> = {
  needs_attention: '任务未完成',
  continue_suggested: '任务可继续',
  stopped: '任务已停止',
  paused: '任务已暂停',
  failed: '任务失败',
  provider_unavailable: '模型连接不可用',
};

export function latestConversationMessage(messages: readonly Message[], sessionId: string | undefined) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.sessionId === sessionId && (message.role === 'assistant' || message.role === 'user')) return message;
  }
}

export function isAwaitingApproval(result: ToolResult) {
  return result.confirmationStatus === 'pending'
    || (!result.success && /^(?:Error: )?Confirmation required/.test(result.output ?? ''));
}

export function approvalLabel(name?: string) {
  const tool = name && getToolDisplayName(name);
  return tool && tool !== name ? `待确认 · ${tool}` : '等待你确认';
}

export function savedMainActivity(message: Message | undefined) {
  if (message?.role !== 'assistant' || message.taskRun?.status === 'completed') return null;
  const status = message.taskRun?.status;
  const pending = [...authoritativeToolResultsByCallId(message.toolResults ?? []).values()].find(isAwaitingApproval);
  const goal = message.taskRun?.goal.trim().slice(0, 160);
  const base = { messageId: message.id, goal };
  if (pending || status === 'awaiting_confirmation') {
    return { ...base, state: 'pending', label: approvalLabel(pending?.toolName) };
  }
  if (status === 'running') return { ...base, state: 'running', label: '任务进行中' };
  const label = TASK_RECOVERY_LABELS[status ?? ''];
  if (!label) return null;
  const failed = status === 'provider_unavailable' || status === 'failed';
  return { ...base, state: failed ? 'failed' : 'attention', label };
}
