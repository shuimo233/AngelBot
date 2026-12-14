/**
 * Message commands - typed wrappers around Tauri IPC
 */
import { invoke, isTauriRuntime } from '../invoke';
import { announceDevChatRepliesUpdate } from '../chat-reply-notification';
import type { DesktopConfirmationOperation } from './desktop';
import type { ThinkingEffort } from '$stores/thinkingEffort';
import type {
  Message,
  PendingConfirmationFact,
  PersonalityTemplate,
  TaskFacts,
  ToolCall,
  ToolResult,
  TextAttachment,
} from '$types';

type UnknownRecord = Record<string, unknown>;

export type ReplyExportOutcome = { status: 'cancelled' } | { status: 'saved'; name: string; bytes: number };

/** One explicit native picker, no model-selected destination or folder grant. */
export async function saveMessageReply(sessionId: string, messageId: string): Promise<ReplyExportOutcome> {
  if (!isTauriRuntime()) throw new Error('请在 AngelBot 桌面应用中保存回复。');
  const errors: Record<string, string> = {
    REPLY_UNAVAILABLE: '回复尚未保存或已发生变化，请刷新会话后再试。',
    REPLY_TOO_LARGE: '回复超过 2 MiB，暂不能保存为文件；原回复未改变。',
    INVALID_DESTINATION: '请选择 Markdown（.md）或文本（.txt）新文件。',
    FILE_EXISTS: '目标文件已存在，未覆盖任何内容；请换一个文件名。',
  };
  try {
    const result = await invoke<ReplyExportOutcome>('save_message_reply', { sessionId, messageId });
    if (result?.status === 'cancelled') return { status: 'cancelled' };
    if (result?.status === 'saved' && typeof result.name === 'string' && result.name.length > 0
      && !/[\\/:\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(result.name)
      && /\.(md|txt)$/i.test(result.name)
      && Number.isSafeInteger(result.bytes) && result.bytes > 0 && result.bytes <= 2 * 1024 * 1024) {
      return { status: 'saved', name: result.name, bytes: result.bytes };
    }
    throw new Error('Invalid export receipt');
  } catch (error) {
    const code = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
    throw new Error(Object.prototype.hasOwnProperty.call(errors, code) ? errors[code] : '未能确认保存结果，请先检查所选位置；原回复未改变。');
  }
}

/** Extract explicitly selected document bytes into the read-only snapshot contract. */
export async function extractDocumentText(name: string, dataBase64: string): Promise<TextAttachment> {
  try {
    return await invoke('extract_document_text', { req: { name, dataBase64 } });
  } catch (error) {
    // Native Tauri rejects with a string; the dev proxy rejects with Error.
    // Keep the backend's fixed, user-safe explanation in either runtime.
    throw new Error(typeof error === 'string' ? error : error instanceof Error ? error.message : '文档读取未能完成，请重新选择。');
  }
}

function asRecord(value: unknown): UnknownRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as UnknownRecord
    : null;
}

function field(record: UnknownRecord, camelCase: string, snakeCase: string) {
  return record[camelCase] ?? record[snakeCase];
}

function stringArray(value: unknown) {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined;
}

function normalizePendingConfirmation(value: unknown): PendingConfirmationFact | undefined {
  const raw = asRecord(value);
  if (!raw) return undefined;
  const callId = field(raw, 'callId', 'call_id');
  const toolName = field(raw, 'toolName', 'tool_name');
  const requestedAt = field(raw, 'requestedAt', 'requested_at');
  if (typeof callId !== 'string' || typeof toolName !== 'string') return undefined;
  return {
    callId,
    toolName,
    arguments: raw.arguments ?? {},
    requestedAt: typeof requestedAt === 'number' ? requestedAt : 0,
  };
}

/**
 * Normalize the durable Rust task-facts shape at the IPC seam. The database
 * intentionally keeps snake_case JSON, while React callers use camelCase.
 * Pending confirmations are projected into the same ToolResult interface as
 * completed calls so the conversation has one rendering and resolution path.
 */
export function normalizeMessageContract(message: Message): Message {
  const rawFacts = asRecord(message.taskFacts);
  if (!rawFacts) return message;

  // The compact task-run projection is updated atomically with confirmation
  // resolution. Prefer it over a stale pre-fix facts row so old local data
  // cannot leave actionable controls on screen after a rejection.
  const pendingConfirmation = message.taskRun?.confirmationState === 'rejected'
    || message.taskRun?.confirmationState === 'approved'
    ? undefined
    : normalizePendingConfirmation(field(rawFacts, 'pendingConfirmation', 'pending_confirmation'));
  const plan = Array.isArray(rawFacts.plan)
    ? rawFacts.plan.flatMap((value) => {
      const raw = asRecord(value);
      if (!raw || typeof raw.id !== 'string' || typeof raw.description !== 'string' || typeof raw.status !== 'string') {
        return [];
      }
      return [{
        id: raw.id,
        description: raw.description,
        dependsOn: stringArray(field(raw, 'dependsOn', 'depends_on')),
        status: raw.status,
      }];
    })
    : undefined;
  const verificationEvidence = Array.isArray(field(rawFacts, 'verificationEvidence', 'verification_evidence'))
    ? (field(rawFacts, 'verificationEvidence', 'verification_evidence') as unknown[]).flatMap((value) => {
      const raw = asRecord(value);
      const exitCode = raw ? field(raw, 'exitCode', 'exit_code') : undefined;
      const verifiedAt = raw ? field(raw, 'verifiedAt', 'verified_at') : undefined;
      if (!raw || typeof raw.command !== 'string' || typeof exitCode !== 'number'
        || typeof raw.summary !== 'string' || typeof verifiedAt !== 'number') return [];
      return [{ command: raw.command, exitCode, summary: raw.summary, verifiedAt }];
    })
    : undefined;
  const rawBinding = asRecord(field(rawFacts, 'providerBinding', 'provider_binding'));
  const providerId = rawBinding ? field(rawBinding, 'providerId', 'provider_id') : undefined;
  const modelId = rawBinding ? field(rawBinding, 'modelId', 'model_id') : undefined;
  const taskFacts: TaskFacts = {
    goal: typeof rawFacts.goal === 'string' ? rawFacts.goal : '',
    plan,
    completedSteps: stringArray(field(rawFacts, 'completedSteps', 'completed_steps')),
    failedSteps: stringArray(field(rawFacts, 'failedSteps', 'failed_steps')),
    modifiedFiles: stringArray(field(rawFacts, 'modifiedFiles', 'modified_files')),
    verificationEvidence,
    pendingConfirmation,
    repairAttempts: field(rawFacts, 'repairAttempts', 'repair_attempts') as number | undefined,
    noProgressCount: field(rawFacts, 'noProgressCount', 'no_progress_count') as number | undefined,
    contextSummary: field(rawFacts, 'contextSummary', 'context_summary') as string | undefined,
    providerAttempts: field(rawFacts, 'providerAttempts', 'provider_attempts') as number | undefined,
    providerBinding: typeof providerId === 'string' && typeof modelId === 'string'
      ? { providerId, modelId }
      : undefined,
    terminalReason: field(rawFacts, 'terminalReason', 'terminal_reason') as TaskFacts['terminalReason'],
  };

  const existingCalls = message.toolCalls ?? [];
  const toolCalls: ToolCall[] = !pendingConfirmation || existingCalls.some((call) => call.id === pendingConfirmation.callId)
    ? existingCalls
    : [...existingCalls, {
      id: pendingConfirmation.callId,
      name: pendingConfirmation.toolName,
      arguments: JSON.stringify(pendingConfirmation.arguments),
    }];
  const existingResults = message.toolResults ?? [];
  let toolResults: ToolResult[] = existingResults;
  if (pendingConfirmation && !existingResults.some((result) => result.callId === pendingConfirmation.callId)) {
    toolResults = [...existingResults, {
      callId: pendingConfirmation.callId,
      toolName: pendingConfirmation.toolName,
      success: false,
      output: '等待用户确认',
      confirmationRequired: true,
      confirmationStatus: 'pending',
    }];
  } else if (!pendingConfirmation && message.taskRun?.confirmationState === 'rejected'
    && existingCalls.length > 0 && existingResults.length === 0) {
    const rejectedCall = existingCalls[existingCalls.length - 1];
    toolResults = [{
      callId: rejectedCall.id,
      toolName: rejectedCall.name,
      success: false,
      output: '用户已拒绝此操作',
      confirmationRequired: false,
      confirmationStatus: 'rejected',
    }];
  }

  return { ...message, taskFacts, toolCalls, toolResults };
}

/** Flat structure matching backend PreferencesPayload */
export interface FlatPreferences {
  responseLength?: string;
  useLongTermMemory?: boolean;
  interests?: string[];
  avoidTopics?: string[];
  dislikedWords?: string[];
  petPeeves?: string[];
  evolutionEnabled?: boolean;
}

export interface ForegroundInteractionPayload {
  personality?: PersonalityPayload;
  preferences?: FlatPreferences | null;
  thinkingEffort?: ThinkingEffort;
  modelOverride?: string;
  fastMode?: boolean;
}

export interface SendMessageArgs extends ForegroundInteractionPayload {
  sessionId: string;
  /** Stable client-generated ID used for the persisted user turn. */
  clientMessageId?: string;
  role: 'user' | 'assistant';
  content: string;
  textAttachments?: TextAttachment[];
  /** Sensitive credential envelope. It is never included in `content`. */
  webSearchSetup?: {
    provider: string;
    apiKey: string;
    endpoint?: string;
  } | null;
}

export async function getMessages(sessionId: string): Promise<Message[]> {
  return (await invoke<Message[]>('get_messages', { sessionId })).map(normalizeMessageContract);
}

export type MessagePageCursor =
  | { beforeId: string; afterId?: never; aroundId?: never; newerId?: never }
  | { afterId: string; beforeId?: never; aroundId?: never; newerId?: never }
  | { aroundId: string; beforeId?: never; afterId?: never; newerId?: never }
  | { newerId: string; beforeId?: never; afterId?: never; aroundId?: never };

export interface MessagePage {
  messages: Message[];
  hasOlder: boolean;
  hasNewer: boolean;
  /** Only a fresh tail projection may nominate an interrupted foreground reply. */
  autoContinueMessageId?: string;
  reset?: boolean;
}

export async function getMessagePage(sessionId: string, cursor?: MessagePageCursor): Promise<MessagePage> {
  const page = await invoke<MessagePage>('get_message_page', { sessionId, ...cursor });
  return { ...page, messages: page.messages.map(normalizeMessageContract) };
}

export interface ConversationSearchHit {
  id: string;
  text: string;
  role: 'user' | 'assistant';
  createdAt: number;
}

export interface ConversationSearchPage {
  results: ConversationSearchHit[];
  nextBeforeId: string | null;
}

export function searchConversationPage(args: { sessionId: string; query: string; beforeId?: string }): Promise<ConversationSearchPage> {
  return invoke<ConversationSearchPage>('search_conversation_page', { ...args });
}

/** Foreground persona projection, shared by send and edit/resend. */
export type PersonalityPayload = Partial<Pick<PersonalityTemplate, 'id' | 'name' | 'description' | 'greeting' | 'traits'>> & {
  supplement?: string;
  interactionHabits?: string;
  dialogueExamples?: string;
};

export async function sendMessage(args: SendMessageArgs): Promise<Message> {
  return normalizeMessageContract(await invoke<Message>('send_message', {
    req: {
      sessionId: args.sessionId,
      clientMessageId: args.clientMessageId ?? null,
      role: args.role,
      content: args.content,
      textAttachments: args.textAttachments ?? [],
      personality: args.personality ?? null,
      preferences: args.preferences ?? null,
      thinkingEffort: args.thinkingEffort ?? null,
      modelOverride: args.modelOverride ?? null,
      fastMode: args.fastMode ?? null,
      webSearchSetup: args.webSearchSetup ?? null,
    },
  }).finally(announceDevChatRepliesUpdate));
}

export async function resolveAgentConfirmation(args: {
  sessionId: string;
  messageId: string;
  callId: string;
  decision: 'approved' | 'rejected';
  /** Required for approving a backend-preflighted desktop action. */
  previewId?: string;
  interaction?: ForegroundInteractionPayload;
}): Promise<ToolResult> {
  // The Tauri command receives a single `req` payload. Keep the production
  // IPC shape aligned with the dev HTTP command gateway.
  return invoke<ToolResult>('resolve_agent_confirmation', { req: args }).finally(announceDevChatRepliesUpdate);
}

/** One-use, short-lived server-attested target for a pending desktop action. */
export interface DesktopActionPreview {
  previewId: string;
  operation: DesktopConfirmationOperation;
  appDisplayName: string;
  executableName: string;
  windowTitle: string | null;
  controlName: string | null;
  text: string | null;
  /** Exact option bound to the backend preview; only present for choose. */
  option?: string | null;
  /** Local-only preview pixels; never a persisted tool result or task fact. */
  image?: { imageDataUrl: string; width: number; height: number; x: number; y: number } | null;
  /** Unix milliseconds; approvals must be made before this instant. */
  expiresAt: number;
}

// Live and persisted cards can overlap during one bounded native scan. Share
// only that unfinished read, never a settled single-use approval preview.
const pendingDesktopPreflights = new Map<string, Promise<DesktopActionPreview>>();

export async function preflightPendingDesktopAction(args: {
  sessionId: string;
  messageId: string;
  callId: string;
}): Promise<DesktopActionPreview> {
  const key = JSON.stringify([args.sessionId, args.messageId, args.callId]);
  const active = pendingDesktopPreflights.get(key);
  if (active) return active;
  const request: Promise<DesktopActionPreview> = invoke<DesktopActionPreview>('preflight_pending_desktop_action', args)
    .finally(() => { if (pendingDesktopPreflights.get(key) === request) pendingDesktopPreflights.delete(key); });
  pendingDesktopPreflights.set(key, request);
  return request;
}

/** Start a fresh, bounded follow-up slice from an auditable task run. */
export async function continueAgentTask(args: {
  sessionId: string;
  messageId: string;
  interaction?: ForegroundInteractionPayload;
  /** Require the host to consume the startup marker in the admission transaction. */
  automatic?: true;
  /** Ask for a fresh reply from saved receipts, without running tools again. */
  resultsOnly?: boolean;
}): Promise<Message> {
  return normalizeMessageContract(await invoke<Message>('continue_agent_task', { req: args }).finally(announceDevChatRepliesUpdate));
}

export async function cancelAgentTask(args: {
  sessionId: string;
  messageId: string;
}): Promise<void> {
  return invoke<void>('cancel_agent_task', { req: args }).finally(announceDevChatRepliesUpdate);
}

export async function deleteMessage(messageId: string): Promise<void> {
  return invoke<void>('delete_message', { messageId }).finally(announceDevChatRepliesUpdate);
}

export async function updateMessageContent(messageId: string, content: string): Promise<void> {
  return invoke<void>('update_message_content', { messageId, content });
}

/** Edit a user turn and replace its later transcript with a newly generated reply. */
export async function editAndResendMessage(args: ForegroundInteractionPayload & {
  sessionId: string;
  messageId: string;
  content: string;
}): Promise<Message> {
  return normalizeMessageContract(await invoke<Message>('edit_and_resend_message', {
    req: {
      sessionId: args.sessionId,
      messageId: args.messageId,
      content: args.content,
      personality: args.personality ?? null,
      preferences: args.preferences ?? null,
      thinkingEffort: args.thinkingEffort ?? null,
      modelOverride: args.modelOverride ?? null,
      fastMode: args.fastMode ?? null,
    },
  }).finally(announceDevChatRepliesUpdate));
}
