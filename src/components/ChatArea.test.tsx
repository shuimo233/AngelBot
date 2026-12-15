import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createRef, StrictMode } from 'react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatArea, type DelegationChatActions, restoreRetryableLiveConfirmation } from '$components/ChatArea';
import { workspaceFilePathFromHref } from '$components/MessageMarkdown';
import { ContentBlockRenderer } from '$components/ContentBlockRenderer';
import { AUTOMATIONS_UPDATED_EVENT } from '$lib/automation-events';
import { useSessionsStore } from '$stores/sessions';
import { useWorkspacesStore } from '$stores/workspaces';
import { useWorkspaceActivityStore } from '$stores/workspaceActivity';
import { useMessagesStore, type LiveBlock } from '$stores/messages';
import { fromRustConfig, useSettingsStore } from '$stores/settings';
import { useThinkingEffortStore } from '$stores/thinkingEffort';
import { usePreferencesStore } from '$stores/preferences';
import type { Message } from '$types';
import type { WorkspaceAutomationStatus } from '$lib/commands/automation';
import type { ApiProviderConfig } from '$lib/commands/settings';
import * as messageCommands from '$lib/commands/message';
import * as agentEvents from '$lib/commands/agent-event';
import * as queueCommands from '$lib/commands/composer-queue';
import * as workspaceCommands from '$lib/commands/workspace';

const automationFixture = vi.hoisted(() => ({ items: [] as WorkspaceAutomationStatus[] }));
// This suite drives the desktop composer. Browser event polling has separate
// cursor/recovery coverage and must not consume these ordered transcript IPC fixtures.
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
const quotaNotice = '当前模型用量已达限制。任务状态已安全保留，请检查服务商额度，恢复后发送新消息继续；不会自动重做已完成操作或切换计费来源。';

// The work capsule owns its own projection polling and has dedicated tests.
// ChatArea tests exercise transcript and composer behavior without consuming
// their ordered IPC fixtures through an unrelated child component.
vi.mock('./WorkspaceActivityCapsule', () => ({
  WorkspaceActivityCapsule: () => null,
}));

vi.mock('$lib/commands/session', () => ({
  updateSessionTitle: vi.fn(),
  getContextUsage: () => Promise.resolve({
    activeMessageCount: 0,
    totalMessageCount: 0,
    estimatedTokens: 0,
    contextLimit: 128000,
    isCompressed: false,
  }),
}));

// The header reads automations and the empty state reads knowledge; keep them off the
// fetch-based IPC path so existing call-count assertions stay valid. Plain
// functions survive this file's vi.restoreAllMocks() in beforeEach. The fixture
// also exercises real reminder recall without changing the ordered fetch mocks.
vi.mock('$lib/commands/automation', () => ({
  getWorkspaceAutomationOverview: () => Promise.resolve({ items: automationFixture.items, truncated: false }),
}));
vi.mock('$lib/commands/memory', () => ({
  getMemories: () => Promise.resolve([]),
}));
vi.mock('$lib/commands/usage', () => ({
  getSessionUsage: () => Promise.resolve([]),
}));

const makeSession = (id: string, title: string) => ({
  id, title, createdAt: Date.now(), updatedAt: Date.now(), contextVersion: 0,
});

// Keep the transcript fixtures shared with the existing send/approval tests.
// The long-history regression below tests the actual typed IPC path separately.
function fixturePage(rows: Message[], cursor?: messageCommands.MessagePageCursor): messageCommands.MessagePage {
  const target = cursor?.beforeId ?? cursor?.afterId ?? cursor?.aroundId ?? cursor?.newerId;
  const at = rows.findIndex(row => row.id === target);
  const reset = Boolean(cursor && (at < 0 || (cursor.afterId && rows.length - at > 81)));
  const tail = Math.max(0, rows.length - 80);
  let start = tail;
  let end = rows.length;
  if (!reset && cursor?.beforeId) { start = Math.max(0, at - 80); end = at; }
  if (!reset && cursor?.afterId) start = at + 1;
  if (!reset && cursor?.newerId) { start = at + 1; end = Math.min(rows.length, start + 80); }
  if (!reset && cursor?.aroundId) { start = Math.max(0, Math.min(at - 40, tail)); end = Math.min(rows.length, start + 80); }
  return { messages: rows.slice(start, end), hasOlder: start > 0, hasNewer: end < rows.length, reset };
}

function desktopApprovalFixture() {
  const pending: Message = {
    id: 'desktop-turn', sessionId: 'session-1', role: 'assistant', content: '请核对输入框。', createdAt: Date.now(),
    taskRun: { id: 'desktop-turn', goal: 'Fill and check', status: 'awaiting_confirmation',
      plan: [], confirmationState: 'pending', resumable: true, stepCount: 1, completedStepCount: 0 },
    toolCalls: [{ id: 'field-call', name: 'set_trusted_app_text', arguments: '{"field_ref":"mock-field-ref","text":"计划内容"}' }],
    toolResults: [{ callId: 'field-call', toolName: 'set_trusted_app_text', success: false,
      output: 'Confirmation required', confirmationRequired: true, confirmationStatus: 'pending' }],
  };
  const approved: Message = { ...pending,
    taskRun: { ...pending.taskRun!, status: 'continue_suggested', confirmationState: 'approved', completedStepCount: 1 },
    toolResults: [{ callId: 'field-call', toolName: 'set_trusted_app_text', success: true,
      output: 'Confirmation approved: {"status":"verified"}', confirmationRequired: false, confirmationStatus: 'approved' }],
  };
  const preview = { previewId: 'field-preview', operation: 'field', appDisplayName: '便笺', executableName: 'notes.exe',
    windowTitle: '当前记录', controlName: '正文', text: '计划内容', expiresAt: Date.now() + 60_000 };
  return { pending, approved, preview };
}

describe('Main Agent file citations', () => {
  it('accepts only project-relative angelbot-file links', () => {
    expect(workspaceFilePathFromHref('angelbot-file:src%2Fmain.ts')).toBe('src/main.ts');
    expect(workspaceFilePathFromHref('angelbot-file:docs%2F%E7%94%9F%E6%B4%BB%20%E5%B0%8F%E7%BB%93%231.md')).toBe('docs/生活 小结#1.md');
    expect(workspaceFilePathFromHref('angelbot-file:C%3A%2Fprivate%2Fnotes.txt')).toBeNull();
    expect(workspaceFilePathFromHref('angelbot-file:notes.txt%3Aprivate')).toBeNull();
    expect(workspaceFilePathFromHref('angelbot-file:notes%0A.txt')).toBeNull();
    expect(workspaceFilePathFromHref('angelbot-file:/src%2Fmain.ts')).toBeNull();
    expect(workspaceFilePathFromHref('angelbot-file:..%2Fsecrets.txt')).toBeNull();
    expect(workspaceFilePathFromHref('angelbot-file:src%5Cmain.ts')).toBeNull();
    expect(workspaceFilePathFromHref('file:///D:/Projects/demo/main.ts')).toBeNull();
  });
});

describe('ChatArea', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(queueCommands, 'composerQueue').mockImplementation(async (sessionId, action) => {
      if (action.kind !== 'read') throw new Error('No queue mutation fixture');
      return useMessagesStore.getState().queuedFollowUps[sessionId] ?? [];
    });
    vi.spyOn(messageCommands, 'getMessagePage').mockImplementation(async (sessionId, cursor) =>
      fixturePage(await messageCommands.getMessages(sessionId), cursor));
    automationFixture.items = [];
    useMessagesStore.setState((state) => ({
      ...state,
      messages: [],
      input: '',
      inputSessionId: null,
      inputLocalOnly: false,
      inputToken: {},
      draftInputs: {},
      queuedFollowUps: {},
      stoppingSessions: new Set(),
      toolExecuting: false,
      executingTool: null,
      streamingText: '',
      liveBlocks: [],
      liveMessageId: null,
      liveStatus: '',
      toolProgress: {},
    }));
    useSessionsStore.setState({ sessions: [], activeSessionId: null, activeSession: null });
    useWorkspacesStore.setState({ workspaces: [], activeWorkspaceId: null });
    const profile = { ...useSettingsStore.getInitialState().profile, name: 'Test', tone: 'friendly', greeting: '' } as const;
    useSettingsStore.setState({
      profile,
      activeProfile: profile,
      activeApiConfig: { provider: 'anthropic', model: 'claude-sonnet-4-20250514', baseUrl: '', apiKey: '', hasApiKey: true, maxTokens: 4096, temperature: 0.7,
        reasoning: { options: ['low', 'medium'], default_effort: 'medium' } },
      apiConfigLoaded: true,
      apiConfigLoadError: null,
    });
    useThinkingEffortStore.setState({ effort: 'medium', legacyEffort: false });
    usePreferencesStore.setState({
      preferences: { communication: { preferredTone: [], dislikedWords: [], petPeeves: [] }, habits: { greetingStyle: '', responseLength: 'medium', responseLanguage: 'auto' }, topics: { interests: [], avoidTopics: [] }, learnedAt: Date.now(), evolutionEnabled: true },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: [] }))
    );
  });

  it('resolves the exact workbench writeback through the conversation and rejects stale or unrelated approvals', async () => {
    const session = makeSession('writeback-main', 'Project');
    useSessionsStore.setState({ activeSession: session, activeSessionId: session.id, sessions: [session] });
    const call = { id: 'apply-candidate', name: 'materialize_delegated_change', arguments: '{"delivery_id":"candidate"}' };
    const pending = { callId: call.id, toolName: call.name, success: false, output: 'Confirmation required',
      confirmationRequired: true, confirmationStatus: 'pending' };
    const saved: Message = { id: 'candidate-turn', sessionId: session.id, createdAt: 1, role: 'assistant',
      content: '等待写入', toolCalls: [call], toolResults: [pending] };
    vi.spyOn(messageCommands, 'getMessages').mockImplementation(async () => [saved]);
    const resolve = vi.spyOn(messageCommands, 'resolveAgentConfirmation').mockImplementation(async () => {
      const receipt = { ...pending, success: true, output: '已写入', confirmationStatus: 'approved' };
      saved.toolResults = [receipt];
      return receipt;
    });
    const actions = createRef<DelegationChatActions>();
    render(<ChatArea delegationActions={actions} />);
    await expect(actions.current!.apply('other-session', saved.id, call.id)).rejects.toThrow();
    await expect(actions.current!.apply(session.id, saved.id, 'other-call')).rejects.toThrow();
    expect(resolve).not.toHaveBeenCalled();
    await act(async () => { await actions.current!.apply(session.id, saved.id, call.id); });
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ sessionId: session.id, messageId: saved.id, callId: call.id, decision: 'approved' }));
    await expect(actions.current!.apply(session.id, saved.id, call.id)).rejects.toThrow();
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('locates the saved reply named by a notification outside the latest transcript page', async () => {
    const session = makeSession('session-1', 'Project Main');
    useSessionsStore.setState({ sessions: [session], activeSession: session, activeSessionId: session.id });
    const rows: Message[] = Array.from({ length: 100 }, (_, index) => ({
      id: `saved-${index}`, sessionId: session.id, role: 'assistant', content: `已保存回复 ${index}`, createdAt: index,
    }));
    vi.spyOn(messageCommands, 'getMessages').mockResolvedValue(rows);
    const target = { workspaceId: 'project', sessionId: session.id, messageId: 'saved-2' };
    const located = vi.fn();
    const seen = vi.fn();
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const observe = vi.fn();
    const viewChanged = vi.fn<(entries: Partial<IntersectionObserverEntry>[]) => void>();
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: typeof viewChanged) { viewChanged.mockImplementation(callback); }
      observe = observe;
      disconnect() {}
    });
    useWorkspacesStore.setState({ activeWorkspaceId: target.workspaceId });
    try {
      const { container } = render(<ChatArea replyTarget={target} unreadReply={target}
        onReplyNavigationFinished={located} onUnreadReplyVisible={seen} />);

      await waitFor(() => expect(located).toHaveBeenCalledOnce());
      expect(located).toHaveBeenCalledWith(target);
      expect(messageCommands.getMessagePage).toHaveBeenNthCalledWith(1, session.id, undefined);
      expect(messageCommands.getMessagePage).toHaveBeenNthCalledWith(2, session.id, { aroundId: 'saved-2' });
      const row = container.querySelector('[data-conversation-message-id="saved-2"]')!;
      expect(row).toBeInTheDocument();
      expect(observe).toHaveBeenCalledWith(row);
      expect(seen).not.toHaveBeenCalled();
      viewChanged([{ target: row, isIntersecting: true, intersectionRatio: 1 }]);
      expect(seen).not.toHaveBeenCalled();
      focus.mockReturnValue(true);
      fireEvent.focus(window);
      expect(seen).toHaveBeenCalledWith(target);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps a locally failed live confirmation retryable instead of marking the action complete', () => {
    const blocks: LiveBlock[] = [{
      kind: 'tool_call',
      index: 0,
      iterationId: 0,
      status: 'completed',
      callId: 'confirmation-call',
      toolName: 'write_file',
      arguments: { path: 'notes.txt', content: 'hello' },
    }];
    const restored = restoreRetryableLiveConfirmation(blocks, 'confirmation-call');

    expect(restored).toMatchObject([{
      kind: 'tool_call',
      status: 'needs_approval',
      error: '确认处理失败，请重新检查后重试',
    }]);
    render(<ContentBlockRenderer blocks={restored} onResolveConfirmation={vi.fn()} />);
    expect(screen.getByRole('button', { name: '允许' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '拒绝' })).toBeInTheDocument();
  });

  it('shows first-use guidance when no session is selected', () => {
    render(<ChatArea />);

    expect(screen.getByText(/^(早上好|下午好|晚上好)$/)).toBeInTheDocument();
    expect(screen.getByPlaceholderText('给 AngelBot 发消息…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
  });

  it('renders selected session title', async () => {
    useSessionsStore.setState({
      sessions: [],
      activeSessionId: 'session-1',
      activeSession: makeSession('session-1', 'Demo'),
    });
    render(<ChatArea />);
    expect(screen.getByRole('heading', { name: 'Demo' })).toBeInTheDocument();
    expect(screen.queryByText(/0 条消息/)).not.toBeInTheDocument();
  });

  it('uses the saved conversation style and persona notes for each new message', async () => {
    const user = userEvent.setup();
    const session = makeSession('persona-session', '日常');
    useSessionsStore.setState({ activeSessionId: session.id, activeSession: session, sessions: [session] });
    useSettingsStore.getState().updateProfile({ bio: '先说结论。', interactionHabits: '少用术语。', personaNotes: 'SELECTED_PERSONA_NOTES', characterCard: {
      specVersion: '2.0', personality: '', mesExample: '我：好久不见。你：回来啦。', systemPrompt: 'RAW_SYSTEM_DO_NOT_SEND',
      postHistoryInstructions: '', alternateGreetings: [], creatorNotes: '', creator: '', tags: [],
      rawData: { scenario: 'RAW_SCENARIO_DO_NOT_SEND', character_book: { entries: [{ content: 'RAW_BOOK_DO_NOT_SEND' }] } },
    } });
    useSettingsStore.getState().persistProfile();
    useSettingsStore.getState().updateProfile({ bio: '先听我说。', interactionHabits: '先接一句。', dialogueExamples: '', personaNotes: 'UNSAVED_PERSONA_NOTES' });
    const submitted: Record<string, unknown>[] = [];
    let durable: Message[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd, args } = JSON.parse(String(init?.body ?? '{}'));
      if (cmd === 'get_messages') return new Response(JSON.stringify({ ok: true, data: durable }));
      if (cmd === 'send_message') {
        submitted.push(args.req);
        const reply: Message = { id: `reply-${submitted.length}`, sessionId: session.id, role: 'assistant', content: `回复 ${submitted.length}`, createdAt: submitted.length };
        durable = [...durable, { id: args.req.clientMessageId, sessionId: session.id, role: 'user', content: args.req.content, createdAt: submitted.length }, reply];
        return new Response(JSON.stringify({ ok: true, data: reply }));
      }
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    render(<ChatArea />);
    await user.type(screen.getByRole('textbox'), '工作问题');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await screen.findByText('回复 1');
    expect(submitted[0]).toMatchObject({ personality: { description: '角色描述：\n先说结论。',
      interactionHabits: '少用术语。', dialogueExamples: '我：好久不见。你：回来啦。', supplement: 'SELECTED_PERSONA_NOTES' } });
    act(() => {
      useSettingsStore.getState().updateProfile({ personaNotes: '' });
      useSettingsStore.getState().persistProfile();
    });
    await user.type(screen.getByRole('textbox'), '另一个问题');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await screen.findByText('回复 2');
    expect(submitted[1]).toMatchObject({ personality: { description: '角色描述：\n先听我说。',
      interactionHabits: '先接一句。', dialogueExamples: '', supplement: '' } });
    expect(JSON.stringify(submitted)).not.toMatch(/RAW_BOOK_DO_NOT_SEND|RAW_SYSTEM_DO_NOT_SEND|RAW_SCENARIO_DO_NOT_SEND/);
  });

  it('sends file-only snapshots from Personal space without routing from file contents, and reloads compact history', async () => {
    const user = userEvent.setup();
    const personalSession = makeSession('personal-session', '日常');
    const otherSession = makeSession('other-session', '项目');
    const workspaces = [
      { id: 'personal', name: '日常', kind: 'personal' as const, activeSessionId: personalSession.id, createdAt: 1, updatedAt: 1 },
      { id: 'project', name: 'Named Project', kind: 'project' as const, activeSessionId: otherSession.id, createdAt: 1, updatedAt: 1 },
    ];
    let durable: Message[] = [];
    const submitted: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd, args } = JSON.parse(String(init?.body ?? '{}'));
      if (cmd === 'get_messages') return new Response(JSON.stringify({ ok: true, data: args.sessionId === personalSession.id ? durable : [] }));
      if (cmd === 'send_message') {
        submitted.push(args.req);
        const reply: Message = { id: 'file-reply', sessionId: args.req.sessionId, role: 'assistant', content: '已读完整文本。', createdAt: 1 };
        durable = [{ id: args.req.clientMessageId, sessionId: args.req.sessionId, role: 'user', content: args.req.content,
          textAttachments: args.req.textAttachments, createdAt: 1 }, reply];
        return new Response(JSON.stringify({ ok: true, data: reply }));
      }
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    useWorkspacesStore.setState({ activeWorkspaceId: 'personal', workspaces });
    useSessionsStore.setState({ activeSessionId: personalSession.id, activeSession: personalSession, sessions: [personalSession, otherSession] });
    render(<ChatArea />);
    await user.upload(screen.getByLabelText('选择文本附件'), new File(['Named Project,不要改原文件'], 'daily.csv'));
    await screen.findByText('daily.csv');
    await user.click(screen.getByText('daily.csv'));
    const preview = screen.getByLabelText('附件文字 daily.csv');
    expect(preview).toBeVisible();
    const previewText = preview.textContent;
    await user.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: '预览附件 daily.csv' })).toHaveFocus();
    expect(submitted).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: '发送' }));
    await screen.findByText('已读完整文本。');
    expect(submitted).toMatchObject([{ sessionId: personalSession.id, content: '', textAttachments: [{ name: 'daily.csv', text: 'Named Project,不要改原文件' }] }]);
    expect(useWorkspacesStore.getState().activeWorkspaceId).toBe('personal');
    expect(screen.queryByLabelText('待发送文本附件')).not.toBeInTheDocument();
    const history = screen.getByLabelText('已发送文本附件');
    expect(within(history).getByText('daily.csv')).toBeInTheDocument();
    await user.click(within(history).getByText('daily.csv'));
    const dialog = screen.getByRole('dialog', { name: 'daily.csv' });
    expect(within(dialog).getByText('Named Project,不要改原文件')).toBeVisible();
    expect(within(dialog).getByLabelText('附件文字 daily.csv').textContent).toBe(previewText);
    expect(within(history).queryByText('Named Project,不要改原文件')).not.toBeInTheDocument();
    act(() => {
      useWorkspacesStore.setState({ activeWorkspaceId: 'project' });
      useSessionsStore.setState({ activeSessionId: otherSession.id, activeSession: otherSession });
    });
    await waitFor(() => expect(screen.queryByLabelText('已发送文本附件')).not.toBeInTheDocument());
    expect(dialog).not.toBeInTheDocument();
    act(() => {
      useWorkspacesStore.setState({ activeWorkspaceId: 'personal' });
      useSessionsStore.setState({ activeSessionId: personalSession.id, activeSession: personalSession });
    });
    expect(await screen.findByText('daily.csv')).toBeInTheDocument();
  });

  it('retains the first question and attachment until the model connection is saved', async () => {
    const user = userEvent.setup();
    const session = makeSession('first-model', '日常');
    const saved: ApiProviderConfig = {
      provider: 'anthropic', model: 'claude-sonnet-4-20250514', base_url: 'https://api.anthropic.com',
      api_key: '', has_api_key: true, max_tokens: 4096, temperature: 0.7,
    };
    const unconfigured = fromRustConfig({ ...saved, has_api_key: false });
    useSettingsStore.setState({ apiConfig: unconfigured, activeApiConfig: unconfigured });
    useSessionsStore.setState({ activeSessionId: session.id, activeSession: session, sessions: [session] });
    const openSettings = vi.spyOn(window, 'dispatchEvent');
    const submitted = vi.fn();
    let durable: Message[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd, args } = JSON.parse(String(init?.body ?? '{}'));
      if (cmd === 'load_api_config') return new Response(JSON.stringify({ ok: true, data: saved }));
      if (cmd === 'get_messages') return new Response(JSON.stringify({ ok: true, data: durable }));
      if (cmd === 'send_message') {
        submitted(args.req);
        const reply: Message = {
          id: 'first-reply', sessionId: session.id, role: 'assistant', content: '读到了第一份附件。', createdAt: 1,
        };
        durable = [{ id: args.req.clientMessageId, sessionId: session.id, role: 'user', content: args.req.content,
          textAttachments: args.req.textAttachments, createdAt: 1 }, reply];
        return new Response(JSON.stringify({ ok: true, data: reply }));
      }
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    render(<ChatArea />);
    const composer = screen.getByRole('textbox');
    await user.upload(screen.getByLabelText('选择文本附件'), new File(['first snapshot'], 'first.txt'));
    await screen.findByText('first.txt');
    await user.type(composer, '概括这份资料。{Enter}');
    expect(openSettings).toHaveBeenCalledWith(expect.objectContaining({ type: 'open-settings', detail: 'api' }));

    act(() => useSettingsStore.getState().updateApiConfig({ apiKey: 'synthetic-fixture-key' }));
    await user.click(screen.getByRole('button', { name: '发送' }));
    expect(openSettings.mock.calls.filter(([event]) => event.type === 'open-settings')).toHaveLength(2);
    expect(submitted).not.toHaveBeenCalled();
    expect(useMessagesStore.getState().messages).toEqual([]);
    expect(composer).toHaveValue('概括这份资料。');
    expect(within(screen.getByLabelText('待发送文本附件')).getByText('first.txt')).toBeVisible();

    await act(() => useSettingsStore.getState().persistApiConfig());
    expect(submitted).not.toHaveBeenCalled();
    await user.click(composer);
    await user.keyboard('{Enter}');
    await screen.findByText('读到了第一份附件。');
    expect(submitted).toHaveBeenCalledTimes(1);
    expect(submitted).toHaveBeenCalledWith(expect.objectContaining({
      content: '概括这份资料。', textAttachments: [{ name: 'first.txt', text: 'first snapshot' }],
    }));
    expect(composer).toHaveValue('');
    expect(screen.queryByLabelText('待发送文本附件')).not.toBeInTheDocument();
  });

  it.each([false, true])('rechecks saved model readiness after provider failure without touching the draft or retrying (%s)', async (connected) => {
    const user = userEvent.setup();
    const session = makeSession('model-failure', 'Model failure');
    const plan: ApiProviderConfig = {
      provider: 'openai', model: 'gpt-6-luna', base_url: 'https://api.openai.com/v1',
      api_key: '', has_api_key: false, max_tokens: 4096, temperature: 0.7,
      protocol: 'openai_responses', auth_mode: 'chatgpt_plan', credential_ref: 'opaque-account',
      plan_connected: true, plan_enabled: true,
    };
    const saved = fromRustConfig(plan);
    const draft = { ...saved, model: 'unsaved-draft-model' };
    useSettingsStore.setState({ apiConfig: draft, activeApiConfig: saved, apiConfigLoaded: true, apiConfigLoadError: null });
    const failed: Message = {
      id: 'failed-provider-turn', sessionId: session.id, role: 'assistant',
      content: quotaNotice, createdAt: 2,
      taskRun: { id: 'failed-provider-turn', goal: 'Check automations', status: 'provider_unavailable',
        plan: [], confirmationState: 'none', resumable: false, stepCount: 1, completedStepCount: 1 },
      toolResults: [{ callId: 'known-read', toolName: 'list_automations', success: true, output: '[]' }],
    };
    let durable: Message[] = [];
    const commands: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd, args } = JSON.parse(String(init?.body ?? '{}'));
      commands.push(cmd);
      if (cmd === 'get_messages') return new Response(JSON.stringify({ ok: true, data: durable }));
      if (cmd === 'send_message') {
        durable = [{ id: args.req.clientMessageId, sessionId: session.id, role: 'user', content: args.req.content, createdAt: 1 }, failed];
        return new Response(JSON.stringify({ ok: true, data: failed }));
      }
      if (cmd === 'load_api_config') return new Response(JSON.stringify({ ok: true,
        data: { ...plan, plan_connected: connected, plan_enabled: connected, plan_account_label: 'observed-account' } }));
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    useSessionsStore.setState({ activeSessionId: session.id, activeSession: session, sessions: [session] });
    render(<ChatArea />);
    expect(screen.queryByText('连接 ChatGPT 套餐后即可开始对话')).not.toBeInTheDocument();
    await user.type(screen.getByRole('textbox'), '查看自动化');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await screen.findByText(failed.content);
    await waitFor(() => expect(useSettingsStore.getState().activeApiConfig.planAccountLabel).toBe('observed-account'));
    expect(useSettingsStore.getState().activeApiConfig).toMatchObject({
      model: plan.model, credentialRef: plan.credential_ref, authMode: 'chatgpt_plan', planEnabled: connected,
    });
    expect(useSettingsStore.getState().apiConfig).toBe(draft);
    if (!connected) expect(screen.getByText('连接 ChatGPT 套餐后即可开始对话')).toBeVisible();
    else expect(screen.queryByText('连接 ChatGPT 套餐后即可开始对话')).not.toBeInTheDocument();
    await act(async () => { useMessagesStore.getState().loadMessages([...durable]); });
    expect(screen.getByText(quotaNotice)).toBeVisible();
    expect(screen.queryByText(/请检查模型连接/)).not.toBeInTheDocument();
    expect(commands.filter((cmd) => cmd === 'load_api_config')).toHaveLength(1);
    expect(commands.filter((cmd) => cmd === 'send_message')).toHaveLength(1);
    expect(commands.some((cmd) => cmd === 'save_api_config' || cmd.startsWith('chatgpt_plan_'))).toBe(false);
  });

  it.each(['read_file', 'web_search'] as const)('answers from a saved %s receipt and allows retry without changing the draft or queued work', async (source) => {
    const session = makeSession('receipt-only', 'Recovery');
    const isSearch = source === 'web_search';
    const searchOutput = JSON.stringify({ kind: 'web_search_evidence', trust: 'untrusted_external', provider: 'tavily',
      results: [{ title: '展馆公告', url: 'https://example.test/notice', snippet: 'PRIVATE_SEARCH_SNIPPET' }], truncated: false });
    const request: Message = { id: 'receipt-user', sessionId: session.id, role: 'user', content: isSearch ? '查找本周展馆公告' : '阅读周末清单并概括', createdAt: 1 };
    const failed: Message = {
      id: 'receipt-provider-failure', parentId: request.id, sessionId: session.id, role: 'assistant', content: '模型连接中断。', createdAt: 2,
      taskRun: { id: 'receipt-provider-failure', goal: request.content, status: 'provider_unavailable',
        plan: [source], confirmationState: 'none', resumable: false, stepCount: 1, completedStepCount: 1 },
      toolCalls: [{ id: 'read-receipt', name: source, arguments: isSearch ? '{"query":"展馆公告"}' : '{"path":"docs/周末清单.md"}' }],
      toolResults: [{ callId: 'read-receipt', toolName: source, success: true, output: isSearch ? searchOutput : 'PRIVATE_FILE_CONTENT' }],
    };
    const answered: Message = { id: 'answered-from-receipt', parentId: failed.id, sessionId: session.id, role: 'assistant', content: isSearch ? '依据已保存的展馆公告，没有重新核对最新情况。' : '周六出门，周日休息。', createdAt: 3 };
    const activeConfig: ApiProviderConfig = { provider: 'anthropic', model: 'test-model', api_key: '', has_api_key: true, base_url: '', max_tokens: 4096, temperature: 0.7 };
    const config = fromRustConfig(activeConfig);
    useSettingsStore.setState({ apiConfig: config, activeApiConfig: config, apiConfigLoaded: true, apiConfigLoadError: null });
    const queued = [{ id: 'unrelated-follow-up', text: '不要因整理回执而自动发送' }];
    useMessagesStore.setState({ queuedFollowUps: { [session.id]: queued } });

    const calls: Array<{ cmd: string; args: { req?: Record<string, unknown> } }> = [];
    let history = [request, failed];
    let complete!: (response: Response) => void;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { cmd, args } = JSON.parse(String(init?.body));
      calls.push({ cmd, args });
      if (cmd === 'continue_agent_task') return new Promise<Response>(resolve => { complete = resolve; });
      return new Response(JSON.stringify({ ok: true, data: cmd === 'load_api_config' ? activeConfig : cmd === 'get_messages' ? history : [] }));
    });
    useSessionsStore.setState({ activeSessionId: session.id, activeSession: session, sessions: [session] });
    const user = userEvent.setup();
    const locator = vi.fn();
    window.addEventListener('angelbot:locate-file', locator);
    try {
      render(<ChatArea onOpenWorkbenchView={vi.fn()} />);
      const recovery = await screen.findByRole('region', { name: '任务恢复' });
      expect(within(recovery).queryByRole('button', { name: '继续任务' })).not.toBeInTheDocument();
      expect(recovery).not.toHaveTextContent('PRIVATE_FILE_CONTENT');
      expect(recovery).not.toHaveTextContent('PRIVATE_SEARCH_SNIPPET');
      if (!isSearch) {
        await user.click(within(recovery).getByRole('button', { name: '在工作台中定位 docs/周末清单.md' }));
        expect(locator).toHaveBeenCalledWith(expect.objectContaining({ detail: { path: 'docs/周末清单.md' } }));
      }
      const input = screen.getByRole('textbox', { name: '消息输入' });
      await user.type(input, '这条草稿还没写完');
      const continueCalls = () => calls.filter(call => call.cmd === 'continue_agent_task');
      const action = () => screen.getByRole('button', { name: '用已有结果回答' });
      await user.click(action());
      await screen.findByRole('group', { name: '运行控制' });
      await waitFor(() => expect(continueCalls()).toHaveLength(1));
      expect(continueCalls()[0].args.req).toMatchObject({ sessionId: session.id, messageId: failed.id, resultsOnly: true });
      await act(async () => complete(new Response(JSON.stringify({ ok: false, error: '模型仍无法连接' }))));
      expect(within(await screen.findByRole('region', { name: '任务恢复' })).getByRole('alert')).toHaveTextContent('模型仍无法连接');
      expect(input).toHaveValue('这条草稿还没写完');
      expect(action()).toBeEnabled();

      await user.click(action());
      await waitFor(() => expect(continueCalls()).toHaveLength(2));
      expect(continueCalls()[1].args.req).toMatchObject({ sessionId: session.id, messageId: failed.id, resultsOnly: true });
      history = [request, failed, answered];
      await act(async () => complete(new Response(JSON.stringify({ ok: true, data: answered }))));
      expect(await screen.findByText(answered.content)).toBeInTheDocument();
      expect(screen.getByText(failed.content)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '用已有结果回答' })).not.toBeInTheDocument();
      expect(input).toHaveValue('这条草稿还没写完');
      expect(useMessagesStore.getState().queuedFollowUps[session.id]).toEqual(queued);
      expect(calls.some(call => ['send_message', 'resolve_agent_confirmation'].includes(call.cmd))).toBe(false);
    } finally {
      window.removeEventListener('angelbot:locate-file', locator);
    }
  });

  it.each(['agent_loop', 'write_file', 'list_automations', 'unknown outcome', 'pending approval', 'empty search', 'failed search'] as const)('does not offer a receipt-only answer with %s', async (reason) => {
    const session = makeSession('blocked-receipt-only', 'Recovery');
    const known = { callId: 'known', toolName: 'read_file', success: true, output: 'existing result' };
    const results: Message['toolResults'] = reason === 'unknown outcome'
      ? [known, { callId: 'unknown', toolName: 'run_project_command', success: false, output: 'Error: {"code":"RESULT_UNKNOWN"}' }]
      : reason === 'pending approval'
        ? [known, { callId: 'pending', toolName: 'write_file', success: false, output: 'Confirmation required', confirmationStatus: 'pending' }]
        : reason === 'empty search' || reason === 'failed search'
          ? [{ ...known, toolName: 'web_search', success: reason === 'empty search', output: JSON.stringify({ kind: 'web_search_evidence',
            trust: 'untrusted_external', provider: 'tavily', results: reason === 'empty search' ? []
              : [{ title: '不应引用', url: 'https://example.test', snippet: '' }], truncated: false }) }]
          : [{ ...known, toolName: reason }];
    const reply: Message = { id: 'blocked-answer', sessionId: session.id, role: 'assistant', content: '模型无法连接。', createdAt: 1,
      taskRun: { id: 'blocked-answer', goal: '整理现有结果', status: 'provider_unavailable', plan: [],
        confirmationState: 'none', resumable: false, stepCount: results.length, completedStepCount: 1 }, toolResults: results };
    vi.spyOn(messageCommands, 'getMessages').mockResolvedValue([reply]);
    useSessionsStore.setState({ activeSessionId: session.id, activeSession: session, sessions: [session] });
    render(<ChatArea />);
    const recovery = await screen.findByRole('region', { name: '任务恢复' });
    if (reason === 'write_file') {
      expect(recovery).toHaveTextContent('最近成功 · 写入文件');
      expect(recovery).toHaveTextContent('核对已写文件');
    } else {
      expect(recovery).not.toHaveTextContent('核对已写文件');
    }
    expect(screen.queryByRole('button', { name: '用已有结果回答' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '继续任务' })).not.toBeInTheDocument();
  });

  it.each([
    { persisted: false, rejection: 'Error', failure: 'none' },
    { persisted: true, rejection: 'string', failure: 'none' },
    { persisted: true, rejection: 'string', failure: 'current' },
    { persisted: false, rejection: 'Error', failure: 'current-without-user' },
    { persisted: true, rejection: 'string', failure: 'wrong-parent' },
    { persisted: true, rejection: 'Error', failure: 'wrong-session' },
    { persisted: true, rejection: 'Error', failure: 'wrong-task' },
    { persisted: true, rejection: 'string', failure: 'completed' },
    { persisted: true, rejection: 'string', failure: 'running' },
    { persisted: true, rejection: 'Error', failure: 'awaiting_confirmation' },
    { persisted: true, rejection: 'string', failure: 'empty-content' },
    { persisted: true, rejection: 'Error', failure: 'reload-failed' },
    { persisted: true, rejection: 'string', failure: 'load-failed' },
  ])('preserves a quota notice and the accepted snapshot after $rejection rejection ($persisted, $failure)', async ({ persisted, rejection, failure }) => {
    const user = userEvent.setup();
    const session = makeSession('failure-session', 'Failure');
    let durable: Message[] = [];
    let sendCount = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd } = JSON.parse(String(init?.body ?? '{}'));
      if (cmd === 'get_messages') return new Response(JSON.stringify(
        failure === 'reload-failed' && sendCount > 0
          ? { ok: false, error: 'History reload unavailable' }
          : { ok: true, data: durable }));
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    vi.spyOn(messageCommands, 'sendMessage').mockImplementation(async (args) => {
      sendCount++;
      if (!args.clientMessageId) throw new Error('Expected the durable client message ID');
      if (persisted) durable = [{ id: args.clientMessageId, sessionId: session.id, role: 'user',
        content: args.content, textAttachments: args.textAttachments, createdAt: 1 }];
      if (failure !== 'none') durable.push({
        id: 'durable-failed-reply', sessionId: failure === 'wrong-session' ? 'another-session' : session.id,
        role: 'assistant', parentId: failure === 'wrong-parent' ? 'older-user' : args.clientMessageId,
        content: failure === 'empty-content' ? '' : quotaNotice, createdAt: 2,
        taskRun: { id: failure === 'wrong-task' ? 'another-run' : 'durable-failed-reply', goal: args.content,
          status: ['completed', 'running', 'awaiting_confirmation'].includes(failure) ? failure : 'needs_attention',
          plan: [], confirmationState: 'none', resumable: true, stepCount: 0, completedStepCount: 0 },
      });
      throw rejection === 'string' ? quotaNotice : new Error(quotaNotice);
    });
    const originalLoadMessages = useMessagesStore.getState().loadMessages;
    if (failure === 'load-failed') useMessagesStore.setState({ loadMessages: (messages) => {
      if (messages.some((message) => message.id === 'durable-failed-reply')) throw new Error('Visible history hydration failed');
      originalLoadMessages(messages);
    } });
    try {
      useSessionsStore.setState({ activeSessionId: session.id, activeSession: session, sessions: [session] });
      render(<ChatArea />);
      await user.upload(screen.getByLabelText('选择文本附件'), new File(['important'], 'keep.txt'));
      await screen.findByText('keep.txt');
      await user.type(screen.getByRole('textbox'), '请处理这份文本');
      await user.click(screen.getByRole('button', { name: '发送' }));
      if (failure === 'current' || failure === 'completed') {
        expect(await screen.findByText(quotaNotice)).toBeVisible();
        expect(screen.queryByText(`发送失败：${quotaNotice}`)).not.toBeInTheDocument();
      } else expect(await screen.findByText(`发送失败：${quotaNotice}`)).toBeVisible();
      expect(screen.queryByText(/请检查模型连接/)).not.toBeInTheDocument();
      if (persisted && failure !== 'reload-failed') {
        expect(screen.queryByLabelText('待发送文本附件')).not.toBeInTheDocument();
        expect(screen.getByLabelText('已发送文本附件')).toHaveTextContent('keep.txt');
        expect(screen.getByRole('textbox')).toHaveValue('');
      } else {
        expect(await screen.findByRole('alert')).toHaveTextContent('附件仍保留');
        expect(screen.getByRole('alert')).toHaveTextContent('未确认送达');
        expect(screen.getByRole('alert')).not.toHaveTextContent('尚未发送');
        expect(screen.getByLabelText('待发送文本附件')).toHaveTextContent('keep.txt');
        if (failure === 'reload-failed') expect(screen.getByLabelText('已发送文本附件')).toHaveTextContent('keep.txt');
        else expect(screen.queryByLabelText('已发送文本附件')).not.toBeInTheDocument();
        expect(screen.getByRole('textbox')).toHaveValue('请处理这份文本');
      }
      expect(sendCount).toBe(1);
    } finally {
      useMessagesStore.setState({ loadMessages: originalLoadMessages });
    }
  });

  it.each([
    ['completed', '这条回复已经保存。'],
    ['provider_unavailable', '模型连接中断，请检查模型设置。'],
  ] as const)('reconciles a saved %s reply when the foreground response is lost, including after reopening', async (status, resultText) => {
    const user = userEvent.setup();
    const session = makeSession('interrupted-transport', 'Daily');
    const other = makeSession('other-conversation', 'Other');
    const select = (activeSession: typeof session) => useSessionsStore.setState({
      sessions: [session, other], activeSessionId: activeSession.id, activeSession,
    });
    const durable: Message[] = [];
    const otherReply: Message = { id: 'other-reply', sessionId: other.id, role: 'assistant', content: '另一个会话的回复。', createdAt: 1 };
    const read = vi.spyOn(messageCommands, 'getMessages').mockImplementation(async id => id === session.id ? [...durable] : [otherReply]);
    let settleFirst!: () => void;
    const send = vi.spyOn(messageCommands, 'sendMessage').mockImplementation(async args => {
      const first = durable.length === 0;
      const reply: Message = {
        id: first ? 'first-reply' : 'next-reply', sessionId: session.id, role: 'assistant', parentId: args.clientMessageId,
        content: first ? resultText : '后续消息处理成功。', createdAt: durable.length + 2,
      };
      reply.taskRun = { id: reply.id, goal: args.content, status: first ? status : 'completed', plan: [],
        confirmationState: 'none', resumable: false, stepCount: 0, completedStepCount: 0 };
      const commit = () => durable.push({
        id: args.clientMessageId!, sessionId: session.id, role: 'user', content: args.content, createdAt: reply.createdAt - 1,
      }, reply);
      if (first) return new Promise((_resolve, reject) => { settleFirst = () => { commit(); reject(new Error('前台传输断开')); }; });
      commit();
      return reply;
    });
    const submit = async (text: string) => {
      await user.type(screen.getByRole('textbox'), text);
      await user.click(screen.getByRole('button', { name: '发送' }));
    };
    select(session);
    render(<ChatArea />);
    await waitFor(() => expect(read).toHaveBeenCalledWith(session.id));
    await submit('第一条日常消息');
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    act(() => useMessagesStore.getState().updateStreamingText('尚未完成的流式片段'));
    expect(await screen.findByText('尚未完成的流式片段')).toBeVisible();
    await act(async () => settleFirst());

    expect(await screen.findByText(resultText)).toBeVisible();
    expect(screen.queryByText('尚未完成的流式片段')).not.toBeInTheDocument();
    expect(screen.queryByText(/发送失败.*前台传输断开/)).not.toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('');
    await submit('后续日常消息');
    expect(await screen.findByText('后续消息处理成功。')).toBeVisible();
    expect(send).toHaveBeenCalledTimes(2);
    expect(durable.filter(row => row.role === 'user').map(row => row.content)).toEqual(['第一条日常消息', '后续日常消息']);

    act(() => select(other));
    expect(await screen.findByText(otherReply.content)).toBeVisible();
    expect(screen.queryByText(resultText)).not.toBeInTheDocument();
    act(() => select(session));
    expect(await screen.findByText(resultText)).toBeVisible();
    expect(screen.getAllByText('后续消息处理成功。')).toHaveLength(1);
    expect(screen.queryByText(/发送失败.*前台传输断开/)).not.toBeInTheDocument();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('does not clear a newer draft when delayed event subscription completes', async () => {
    const user = userEvent.setup();
    const session = makeSession('subscribe-session', 'Delayed subscribe');
    const originalSubscribe = useMessagesStore.getState().subscribeToAgentEvents;
    let release: () => void = () => {};
    const subscribe = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    let sentText = '';
    let durable: Message[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd, args } = JSON.parse(String(init?.body ?? '{}'));
      if (cmd === 'get_messages') return new Response(JSON.stringify({ ok: true, data: durable }));
      if (cmd === 'send_message') {
        sentText = args.req.content;
        const reply: Message = { id: 'delayed-reply', sessionId: session.id, role: 'assistant', content: '原始请求已完成。', createdAt: 1 };
        durable = [reply];
        return new Response(JSON.stringify({ ok: true, data: reply }));
      }
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    useMessagesStore.setState({ subscribeToAgentEvents: subscribe });
    useSessionsStore.setState({ activeSessionId: session.id, activeSession: session, sessions: [session] });
    try {
      render(<ChatArea />);
      const input = screen.getByRole('textbox');
      await user.type(input, '原始请求');
      await user.click(screen.getByRole('button', { name: '发送' }));
      expect(subscribe).toHaveBeenCalledWith(session.id);
      expect(input).toHaveValue('');
      await user.type(input, '下一条草稿');
      await act(async () => release());
      await screen.findByText('原始请求已完成。');
      expect(sentText).toBe('原始请求');
      expect(input).toHaveValue('下一条草稿');
    } finally { useMessagesStore.setState({ subscribeToAgentEvents: originalSubscribe }); }
  });

  it('does not dispatch when event subscription fails or imply an unknown delivery', async () => {
    const user = userEvent.setup();
    const session = makeSession('subscribe-failure', 'Unsent draft');
    const originalSubscribe = useMessagesStore.getState().subscribeToAgentEvents;
    const send = vi.spyOn(messageCommands, 'sendMessage');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ok: true, data: [] })));
    useMessagesStore.setState({ subscribeToAgentEvents: vi.fn().mockRejectedValue(new Error('Events unavailable')) });
    useSessionsStore.setState({ activeSessionId: session.id, activeSession: session, sessions: [session] });
    try {
      render(<ChatArea />);
      await user.upload(screen.getByLabelText('选择文本附件'), new File(['keep this snapshot'], 'unsent.txt'));
      await screen.findByText('unsent.txt');
      await user.type(screen.getByRole('textbox'), '请保留未发送的内容');
      await user.click(screen.getByRole('button', { name: '发送' }));

      expect(await screen.findByRole('alert')).toHaveTextContent('尚未发送');
      expect(screen.getByRole('alert')).not.toHaveTextContent('未确认送达');
      expect(screen.getByRole('textbox')).toHaveValue('请保留未发送的内容');
      expect(screen.getByLabelText('待发送文本附件')).toHaveTextContent('unsent.txt');
      expect(send).not.toHaveBeenCalled();
    } finally { useMessagesStore.setState({ subscribeToAgentEvents: originalSubscribe }); }
  });

  it.each(['daily', 'clarify', 'error'] as const)('sends a project mention in daily only after the route is known (%s)', async (decision) => {
    const user = userEvent.setup();
    const session = makeSession('daily-main', '日常');
    useWorkspacesStore.setState({ activeWorkspaceId: 'personal', workspaces: [
      { id: 'personal', name: '日常', kind: 'personal', activeSessionId: session.id, createdAt: 1, updatedAt: 1 },
      { id: 'project', name: 'Named Project', kind: 'project', activeSessionId: 'project-main', createdAt: 1, updatedAt: 1 },
    ] });
    useSessionsStore.setState({ activeSession: session, activeSessionId: session.id, sessions: [session] });
    const resolve = vi.spyOn(workspaceCommands, 'resolveWorkspaceIntent');
    if (decision === 'error') resolve.mockRejectedValue(new Error('归属判断暂不可用'));
    else resolve.mockResolvedValue({ kind: decision });
    const sent: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { cmd, args } = JSON.parse(String(init?.body));
      if (cmd === 'send_message') {
        sent.push(args.req);
        return new Response(JSON.stringify({ ok: true, data: { id: 'reply', sessionId: session.id, role: 'assistant', content: '继续聊。', createdAt: 1 } }));
      }
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    render(<ChatArea />);
    const text = '想到 Named Project 就有些紧张，先陪我聊聊';
    await user.upload(screen.getByLabelText('选择文本附件'), new File(['daily snapshot'], 'daily.txt'));
    await screen.findByText('daily.txt');
    await user.type(screen.getByRole('textbox'), text);
    await user.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(resolve).toHaveBeenCalledWith(session.id, text));
    if (decision !== 'daily') {
      const daily = await screen.findByRole('button', { name: '在日常中发送' });
      const project = screen.getByRole('button', { name: '发到 Named Project' });
      expect(sent).toHaveLength(0);
      expect(screen.getByRole('textbox')).toHaveValue(text);
      expect(screen.getByLabelText('待发送文本附件')).toHaveTextContent('daily.txt');
      expect(daily.closest('[role="group"]')).toHaveTextContent('尚未发送');
      expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
      act(() => { daily.click(); daily.click(); project.click(); });
    }
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ sessionId: session.id, content: text,
      textAttachments: [{ name: 'daily.txt', text: 'daily snapshot' }] });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(useWorkspacesStore.getState().activeWorkspaceId).toBe('personal');
  });

  it.each(['return', 'text', 'attachment', 'workspace'] as const)('invalidates a pending route choice after a %s change', async (change) => {
    const user = userEvent.setup();
    const source = makeSession('daily-main', '日常');
    const project = makeSession('project-main', 'Named Project');
    useWorkspacesStore.setState({ activeWorkspaceId: 'personal', workspaces: [
      { id: 'personal', name: '日常', kind: 'personal', activeSessionId: source.id, createdAt: 1, updatedAt: 1 },
      { id: 'project', name: 'Named Project', kind: 'project', activeSessionId: project.id, createdAt: 1, updatedAt: 1 },
    ] });
    useSessionsStore.setState({ activeSession: source, activeSessionId: source.id, sessions: [source, project] });
    vi.spyOn(workspaceCommands, 'resolveWorkspaceIntent').mockResolvedValue({ kind: 'clarify' });
    const send = vi.spyOn(messageCommands, 'sendMessage');
    render(<ChatArea />);
    await user.upload(screen.getByLabelText('选择文本附件'), new File(['keep this'], 'draft.txt'));
    await screen.findByText('draft.txt');
    const input = screen.getByRole('textbox');
    await user.type(input, '请看看 Named Project');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await screen.findByRole('button', { name: '发到 Named Project' });

    if (change === 'return') {
      await user.click(screen.getByRole('button', { name: '返回编辑' }));
      await waitFor(() => expect(input).toHaveFocus());
      expect(input).toHaveValue('请看看 Named Project');
      expect(screen.getByLabelText('待发送文本附件')).toHaveTextContent('draft.txt');
    } else if (change === 'text') {
      await user.type(input, '，改一下');
      expect(screen.getByLabelText('待发送文本附件')).toHaveTextContent('draft.txt');
    } else if (change === 'attachment') {
      await user.click(screen.getByRole('button', { name: '移除附件 draft.txt' }));
      expect(input).toHaveValue('请看看 Named Project');
    } else {
      act(() => {
        useWorkspacesStore.setState({ activeWorkspaceId: 'project' });
        useSessionsStore.setState({ activeSession: project, activeSessionId: project.id });
      });
      expect(useMessagesStore.getState().draftInputs[source.id]?.text).toBe('请看看 Named Project');
    }

    expect(screen.queryByRole('button', { name: '在日常中发送' })).not.toBeInTheDocument();
    expect(send).not.toHaveBeenCalled();
  });

  it('discards a late ownership decision after the source draft changes', async () => {
    const user = userEvent.setup();
    const session = makeSession('daily-main', '日常');
    useWorkspacesStore.setState({ activeWorkspaceId: 'personal', workspaces: [
      { id: 'personal', name: '日常', kind: 'personal', activeSessionId: session.id, createdAt: 1, updatedAt: 1 },
      { id: 'project', name: 'Named Project', kind: 'project', activeSessionId: 'project-main', createdAt: 1, updatedAt: 1 },
    ] });
    useSessionsStore.setState({ activeSession: session, activeSessionId: session.id, sessions: [session] });
    let finish!: (intent: workspaceCommands.WorkspaceIntent) => void;
    vi.spyOn(workspaceCommands, 'resolveWorkspaceIntent').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const fetch = vi.mocked(globalThis.fetch);
    render(<ChatArea />);
    await user.type(screen.getByRole('textbox'), '请继续 Named Project');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await screen.findByRole('button', { name: '取消判断' });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '我改主意了' } });
    await act(async () => { finish({ kind: 'project', projectId: 'project' }); });
    expect(screen.getByRole('textbox')).toHaveValue('我改主意了');
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).cmd)).not.toContain('send_message');
    expect(useWorkspacesStore.getState().activeWorkspaceId).toBe('personal');
  });

  it.each(['automatic', 'chosen', 'drift', 'unavailable'] as const)('routes prompt and files only to the exact bound project session (%s)', async (route) => {
    const drift = route === 'drift';
    const resolve = vi.spyOn(workspaceCommands, 'resolveWorkspaceIntent').mockResolvedValue(route === 'automatic'
      ? { kind: 'project', projectId: 'project' } : { kind: 'clarify' });
    const user = userEvent.setup();
    const personalSession = makeSession('route-personal', '日常');
    const projectSession = makeSession('route-project', 'Named Project');
    const workspaces = [
      { id: 'personal', name: '日常', kind: 'personal' as const, activeSessionId: personalSession.id, createdAt: 1, updatedAt: 1 },
      { id: 'project', name: 'Named Project', kind: 'project' as const, activeSessionId: projectSession.id, createdAt: 1, updatedAt: 1 },
    ];
    const originalOpen = useWorkspacesStore.getState().openWorkspace;
    const sent: Record<string, unknown>[] = [];
    let durable: Message[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd, args } = JSON.parse(String(init?.body ?? '{}'));
      if (cmd === 'get_messages') return new Response(JSON.stringify({ ok: true, data: durable }));
      if (cmd === 'send_message') {
        sent.push(args.req);
        const reply: Message = { id: 'routed-reply', sessionId: projectSession.id, role: 'assistant', content: '项目内已读附件。', createdAt: 1 };
        durable = [{ id: args.req.clientMessageId, sessionId: projectSession.id, role: 'user', content: args.req.content, textAttachments: args.req.textAttachments, createdAt: 1 }, reply];
        return new Response(JSON.stringify({ ok: true, data: reply }));
      }
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    const open = vi.fn(async () => {
      if (route === 'unavailable') return false;
      useSessionsStore.setState({ activeSessionId: drift ? 'wrong-session' : projectSession.id,
        activeSession: drift ? makeSession('wrong-session', 'Wrong') : projectSession });
      useWorkspacesStore.setState({ activeWorkspaceId: 'project' });
      return true;
    });
    useWorkspacesStore.setState({ activeWorkspaceId: 'personal', workspaces, openWorkspace: open });
    useSessionsStore.setState({ activeSessionId: personalSession.id, activeSession: personalSession, sessions: [personalSession, projectSession] });
    useMessagesStore.getState().activateInput(projectSession.id);
    useMessagesStore.getState().setInput('项目中未发送的草稿');
    useMessagesStore.getState().activateInput(personalSession.id);
    try {
      render(<ChatArea />);
      await user.upload(screen.getByLabelText('选择文本附件'), new File(['Unrelated Project data'], 'input.md'));
      await screen.findByText('input.md');
      await user.type(screen.getByRole('textbox'), '请在 Named Project 检查附件');
      await user.click(screen.getByRole('button', { name: '发送' }));
      if (route !== 'automatic') {
        const sendToProject = await screen.findByRole('button', { name: '发到 Named Project' });
        expect(sent).toHaveLength(0);
        await user.click(sendToProject);
      }
      await waitFor(() => expect(open).toHaveBeenCalledWith(...(route === 'automatic' ? ['project'] : ['project', projectSession.id])));
      expect(resolve).toHaveBeenCalledTimes(1);
      if (route === 'unavailable') {
        expect(await screen.findByRole('alert')).toHaveTextContent('消息尚未发送');
        expect(screen.getByRole('textbox')).toHaveValue('请在 Named Project 检查附件');
        expect(screen.getByLabelText('待发送文本附件')).toHaveTextContent('input.md');
        expect(sent).toHaveLength(0);
        expect(useWorkspacesStore.getState().activeWorkspaceId).toBe('personal');
      } else if (drift) {
        await waitFor(() => expect(screen.getByRole('button', { name: '发送' })).toBeDisabled());
        expect(sent).toEqual([]);
        expect(screen.queryByText('input.md')).not.toBeInTheDocument();
      } else {
        await screen.findByText('项目内已读附件。');
        expect(sent).toMatchObject([{ sessionId: projectSession.id, content: '请在 Named Project 检查附件',
          textAttachments: [{ name: 'input.md', text: 'Unrelated Project data' }] }]);
        expect(screen.getByLabelText('已发送文本附件')).toHaveTextContent('input.md');
        expect(screen.getByRole('textbox')).toHaveValue('项目中未发送的草稿');
        await waitFor(() => expect(useMessagesStore.getState().draftInputs[personalSession.id]).toBeUndefined());
      }
    } finally { useWorkspacesStore.setState({ openWorkspace: originalOpen }); }
  });

  it('never restores a late failed project-route draft after leaving and returning to its source', async () => {
    vi.spyOn(workspaceCommands, 'resolveWorkspaceIntent').mockResolvedValue({ kind: 'project', projectId: 'project' });
    const user = userEvent.setup();
    const personalSession = makeSession('route-source', '日常');
    const otherSession = makeSession('route-other', 'Other');
    const originalOpen = useWorkspacesStore.getState().openWorkspace;
    let rejectOpen: (reason: Error) => void = () => {};
    const open = vi.fn(() => new Promise<boolean>((_resolve, reject) => { rejectOpen = reject; }));
    useWorkspacesStore.setState({ activeWorkspaceId: 'personal', openWorkspace: open, workspaces: [
      { id: 'personal', name: '日常', kind: 'personal', activeSessionId: personalSession.id, createdAt: 1, updatedAt: 1 },
      { id: 'project', name: 'Named Project', kind: 'project', activeSessionId: 'target', createdAt: 1, updatedAt: 1 },
      { id: 'other', name: 'Other', kind: 'project', activeSessionId: otherSession.id, createdAt: 1, updatedAt: 1 },
    ] });
    useSessionsStore.setState({ activeSessionId: personalSession.id, activeSession: personalSession, sessions: [personalSession, otherSession] });
    try {
      render(<ChatArea />);
      await user.upload(screen.getByLabelText('选择文本附件'), new File(['private old request'], 'old.txt'));
      await screen.findByText('old.txt');
      await user.type(screen.getByRole('textbox'), '交给 Named Project 处理');
      await user.click(screen.getByRole('button', { name: '发送' }));
      expect(open).toHaveBeenCalledWith('project');
      act(() => {
        useWorkspacesStore.setState({ activeWorkspaceId: 'other' });
        useSessionsStore.setState({ activeSessionId: otherSession.id, activeSession: otherSession });
      });
      act(() => {
        useWorkspacesStore.setState({ activeWorkspaceId: 'personal' });
        useSessionsStore.setState({ activeSessionId: personalSession.id, activeSession: personalSession });
      });
      expect(screen.getByRole('textbox')).toHaveValue('交给 Named Project 处理');
      await user.clear(screen.getByRole('textbox'));
      await user.type(screen.getByRole('textbox'), '新的日常草稿');
      await act(async () => rejectOpen(new Error('Project unavailable')));
      expect(screen.getByRole('textbox')).toHaveValue('新的日常草稿');
      expect(screen.queryByText('old.txt')).not.toBeInTheDocument();
      expect(screen.queryByText('交给 Named Project 处理')).not.toBeInTheDocument();
    } finally { useWorkspacesStore.setState({ openWorkspace: originalOpen }); }
  });

  it('keeps historical schedules out of chat while refreshing scoped live automation signals', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 9, 3, 15, 0, 0));
    try {
      const user = userEvent.setup();
      const session = makeSession('session-1', 'Current project');
      const now = Math.floor(Date.now() / 1000);
      const reminder: WorkspaceAutomationStatus = {
        id: 'triggered-reminder', title: '回看当前项目进展',
        triggerKind: 'once', triggerValue: '2026-10-03T16:00:00', enabled: true,
        executorKind: 'notification', workspaceId: 'project-current', nextRunAt: now + 3600,
        lastRunAt: null, latestRun: null, lastSkippedAt: null, maaConfig: null,
      };
      const cancellable = { ...reminder, id: 'cancelled-reminder', title: '取消后不应再待提醒' };
      const otherWorkspace = { ...reminder, id: 'other-reminder', title: '其他空间的私有提醒', workspaceId: 'project-other' };
      automationFixture.items = [reminder, cancellable, otherWorkspace];
      let messages: Message[] = [{
        id: 'existing-reply', sessionId: session.id, role: 'assistant',
        content: '已有的主对话仍然可读。', createdAt: now,
      }];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
        const { cmd } = JSON.parse(String(init?.body ?? '{}')) as { cmd?: string };
        if (cmd === 'get_messages') return new Response(JSON.stringify({ ok: true, data: messages }));
        if (cmd === 'send_message') {
          automationFixture.items = automationFixture.items.map((item) => item.id === cancellable.id
            ? { ...item, enabled: false, nextRunAt: null }
            : item.latestRun ? { ...item, latestRun: { ...item.latestRun, status: 'needs_attention' } } : item);
          const reply: Message = {
            id: 'cancel-reply', sessionId: session.id, role: 'assistant',
            content: '已取消剩余提醒。', createdAt: now,
          };
          messages = [...messages, reply];
          return new Response(JSON.stringify({ ok: true, data: reply }));
        }
        return new Response(JSON.stringify({ ok: true, data: [] }));
      });
      useWorkspacesStore.setState({
        activeWorkspaceId: 'project-current',
        workspaces: [{
          id: 'project-current', name: 'Current project', kind: 'project',
          activeSessionId: session.id, createdAt: now, updatedAt: now,
        }],
      });
      useSessionsStore.setState({ sessions: [session], activeSessionId: session.id, activeSession: session });

      render(<ChatArea />);
      expect(await screen.findByText('已有的主对话仍然可读。')).toBeInTheDocument();
      expect(screen.queryByText('事项回看')).not.toBeInTheDocument();
      expect(screen.queryByText(reminder.title)).not.toBeInTheDocument();
      expect(screen.queryByText(cancellable.title)).not.toBeInTheDocument();
      expect(screen.queryByText(otherWorkspace.title)).not.toBeInTheDocument();

      automationFixture.items = [
        { ...reminder, enabled: false, nextRunAt: null, lastRunAt: now - 1,
          latestRun: {id:'live-run',status:'running',startedAt:now-1,summary:'',exitCode:null} },
        cancellable, otherWorkspace,
      ];
      await act(async () => { fireEvent(window, new Event(AUTOMATIONS_UPDATED_EVENT)); });
      expect(screen.queryByRole('button', { name: /自动化 ·|回看当前项目进展/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('region',{name:'今日已触发'})).not.toBeInTheDocument();

      // Completion of a real ChatArea send refreshes recall after the backend
      // cancels a reminder; no manual refresh event is supplied for this phase.
      await user.type(screen.getByPlaceholderText('给 AngelBot 发消息…'), '取消剩余提醒');
      await user.click(screen.getByRole('button', { name: '发送' }));
      expect(await screen.findByText('已取消剩余提醒。')).toBeInTheDocument();
      expect(await screen.findByRole('button', { name: '回看当前项目进展 · 需要处理' })).toBeVisible();
      expect(screen.queryByText(cancellable.title)).not.toBeInTheDocument();
      expect(screen.queryByText(otherWorkspace.title)).not.toBeInTheDocument();
      automationFixture.items = automationFixture.items.map(item => item.latestRun
        ? {...item, latestRun:{...item.latestRun,status:'completed'}} : item);
      act(() => fireEvent(window,new Event(AUTOMATIONS_UPDATED_EVENT)));
      await waitFor(() => expect(screen.queryByRole('button', { name: /自动化 ·|回看当前项目进展/ })).not.toBeInTheDocument());
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses inline message editing without a separate branch button or branch-tree query', async () => {
    const user = userEvent.setup();
    const session = makeSession('editable-history', '日常');
    vi.spyOn(messageCommands, 'getMessages').mockResolvedValue([
      { id: 'past-request', sessionId: session.id, role: 'user', content: '此前的要求', createdAt: 1 },
    ]);
    useSessionsStore.setState({ sessions: [session], activeSessionId: session.id, activeSession: session });
    render(<ChatArea />);
    await screen.findByText('此前的要求');
    expect(screen.queryByRole('button', { name: '查看会话分支' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '查看对话历史与分支' })).not.toBeInTheDocument();
    expect(vi.mocked(fetch).mock.calls.some(([, init]) =>
      JSON.parse(String(init?.body ?? '{}')).cmd === 'get_branch_tree')).toBe(false);
    await user.click(screen.getByRole('button', { name: '编辑' }));
    expect(screen.getByRole('textbox', { name: '编辑后的消息内容' })).toHaveValue('此前的要求');
    expect(screen.getByRole('button', { name: '重新发送' })).toBeEnabled();
  });

  it('keeps old attention as a scoped workbench count rather than another conversation card', async () => {
    const session = makeSession('attention-main', '日常');
    useSessionsStore.setState({ activeSessionId: session.id, activeSession: session, sessions: [session] });
    useWorkspacesStore.setState({ activeWorkspaceId: 'personal', workspaces: [{
      id: 'personal', name: '日常', kind: 'personal', activeSessionId: session.id, createdAt: 1, updatedAt: 1,
    }] });
    const previousActivity = useWorkspaceActivityStore.getState();
    useWorkspaceActivityStore.setState({ workspaceId: 'personal', sessionId: session.id, error: null,
      projection: { workspaceId: 'personal', cursor: 1, work: [], pendingDecisions: [],
        attention: { openCount: 2, message: '旧任务需要继续处理' } } });
    const openWorkbench = vi.fn();
    try {
      const { container } = render(<ChatArea onToggleWorkbench={openWorkbench} />);
      const count = container.querySelector('.chat-header-attention-count');
      expect(count).toHaveTextContent('2');
      expect(screen.queryByText('旧任务需要继续处理')).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: '打开工作台' }));
      expect(openWorkbench).toHaveBeenCalledTimes(1);
      act(() => useWorkspaceActivityStore.setState({ sessionId: 'previous-main' }));
      expect(container.querySelector('.chat-header-attention-count')).toBeNull();
      act(() => useWorkspaceActivityStore.setState({ sessionId: session.id, error: '状态读取失败' }));
      expect(container.querySelector('.chat-header-attention-count')).toBeNull();
      act(() => {
        useWorkspaceActivityStore.setState({ error: null });
        useSessionsStore.setState({ activeSessionId: 'new-main', activeSession: makeSession('new-main', 'New') });
      });
      expect(container.querySelector('.chat-header-attention-count')).toBeNull();
    } finally {
      act(() => useWorkspaceActivityStore.setState(previousActivity));
    }
  });

  it('routes a safe Main-Agent file citation to the workbench locator', async () => {
    const session = makeSession('session-1', 'Demo');
    const assistantMessage: Message = {
      id: 'assistant-file-citation',
      sessionId: session.id,
      role: 'assistant',
      content: '[查看项目计划](angelbot-file:docs%2Fplan.md)',
      createdAt: Date.now(),
    };
    useSessionsStore.setState({ sessions: [], activeSessionId: session.id, activeSession: session });
    const located = vi.fn();
    window.addEventListener('angelbot:locate-file', located);

    render(<ChatArea />);
    act(() => useMessagesStore.setState((state) => ({ ...state, messages: [assistantMessage] })));
    fireEvent.click(screen.getByRole('button', { name: '在工作台中定位 docs/plan.md' }));

    expect(located).toHaveBeenCalledTimes(1);
    expect((located.mock.calls[0][0] as CustomEvent).detail).toEqual({ path: 'docs/plan.md' });
    window.removeEventListener('angelbot:locate-file', located);
  });

  it('shows one open action per delivered file and distinguishes saved files from readback', async () => {
    const session = makeSession('session-delivery', 'Demo');
    const write = (id: string, path: string) => ({ id, name: 'write_file', arguments: JSON.stringify({ path }) });
    const written = write('write-report', 'docs\\周末清单.md');
    const plain = write('write-archive', 'archive/周末清单.md');
    const outside = write('write-outside', '../outside.txt');
    const read = { id: 'read-report', name: 'read_file', arguments: written.arguments };
    const receipt = (call: typeof written) => ({ callId: call.id, toolName: call.name, output: 'PRIVATE_RECEIPT', success: true });
    const pending: Message = { id: 'awaiting-write', sessionId: session.id, role: 'assistant', content: '', createdAt: 1, toolCalls: [written], toolResults: [{ ...receipt(written), success: false, confirmationStatus: 'pending' }] };
    const completed: Message = {
      id: 'answer-delivery', parentId: pending.id, sessionId: session.id, role: 'assistant', createdAt: 2,
      content: '交给你这份[清单](angelbot-file:docs%2F%E5%91%A8%E6%9C%AB%E6%B8%85%E5%8D%95.md)。',
      taskRun: { id: 'delivery-task', goal: '整理报告', status: 'completed', plan: [], confirmationState: 'approved', resumable: false, stepCount: 4, completedStepCount: 4 },
      toolCalls: [read, plain, outside], toolResults: [{ ...receipt(written), confirmationStatus: 'approved' }, receipt(read), receipt(plain), receipt(outside)],
    };
    const chat: Message = { id: 'ordinary-chat', sessionId: session.id, role: 'assistant', content: '随便聊聊。', createdAt: 3 };
    vi.spyOn(messageCommands, 'getMessages').mockResolvedValue([pending, completed, chat]);
    useSessionsStore.setState({ activeSessionId: session.id, activeSession: session });
    const located = vi.fn();
    window.addEventListener('angelbot:locate-file', located);
    const { rerender } = render(<ChatArea onOpenWorkbenchView={vi.fn()} />);
    try {
      const delivery = await screen.findByRole('list', { name: '本次交付文件' });
      const report = screen.getByRole('button', { name: '在工作台中定位 docs/周末清单.md' });
      const archive = within(delivery).getByRole('button', { name: '在工作台中定位 archive/周末清单.md' });
      expect(within(delivery).getAllByText('周末清单.md')).toHaveLength(2);
      expect(within(report).getByText('docs')).toBeVisible();
      expect(within(archive).getByText('archive')).toBeVisible();
      expect(report).toHaveAccessibleDescription('已写入并读回');
      expect(archive).toHaveAccessibleDescription('已写入');
      expect(screen.queryByText(/outside.txt|PRIVATE_RECEIPT/)).not.toBeInTheDocument();
      const user = userEvent.setup();
      const reference = screen.getByText('清单', { selector: 'label' });
      expect(reference).toHaveAttribute('for', report.id);
      report.focus();
      rerender(<ChatArea onOpenWorkbenchView={vi.fn()} />);
      expect(reference.isConnected).toBe(true);
      expect(screen.getByText('清单', { selector: 'label' })).toBe(reference);
      expect(screen.getByRole('button', { name: '在工作台中定位 docs/周末清单.md' })).toBe(report);
      expect(report).toHaveFocus();
      await user.click(reference);
      expect(located).toHaveBeenNthCalledWith(1, expect.objectContaining({ target: report, detail: { path: 'docs/周末清单.md' } }));
      await user.tab();
      expect(archive).toHaveFocus();
      await user.keyboard('{Enter}');
      expect(located).toHaveBeenNthCalledWith(2, expect.objectContaining({ target: archive, detail: { path: 'archive/周末清单.md' } }));
      expect(located).toHaveBeenCalledTimes(2);
      expect(screen.getAllByRole('list', { name: '本次交付文件' })).toHaveLength(1);
    } finally {
      window.removeEventListener('angelbot:locate-file', located);
    }
  });

  it('offers the explicitly delivered command report once, using its later read receipt', async () => {
    const session = makeSession('report-session', '周报');
    const call = (id: string, name: string, args: Record<string, unknown>) => ({ id, name, arguments: JSON.stringify(args) });
    const calls = [
      call('script', 'write_file', { path: 'report.py' }),
      call('run', 'run_project_command', { command: 'python', args: ['report.py'] }),
      call('input', 'read_file', { path: 'input/weekly.md' }),
      call('read', 'read_file', { path: 'reports/weekly.md' }),
      call('unmentioned', 'read_file', { path: 'scratch.md' }),
    ];
    const [script, run, input, read, unmentioned] = calls.map(({ id, name }) => ({
      callId: id, toolName: name, success: true, output: 'receipt',
    }));
    const toolResults = [script, { ...run, success: false, confirmationStatus: 'pending' }, input,
      { ...run, confirmationStatus: 'approved', output: 'Confirmation approved: {"code":"COMMAND_EXITED","exit_code":0,"stdout":"scratch.md"}' },
      read, unmentioned];
    const answer: Message = {
      id: 'report', sessionId: session.id, role: 'assistant', createdAt: 2, toolCalls: calls, toolResults,
      content: '合计 62。[周报][report]。数据源见[原始记录](angelbot-file:input%2Fweekly.md)。\n\n' +
        '示例：`[草稿](angelbot-file:scratch.md)`\n\n[report]: angelbot-file:reports%2Fweekly.md',
      taskRun: { id: 'report', goal: '整理周报', status: 'completed', plan: [], confirmationState: 'none',
        resumable: false, stepCount: 5, completedStepCount: 5 },
    };
    vi.spyOn(messageCommands, 'getMessages').mockResolvedValue([answer]);
    useSessionsStore.setState({ activeSessionId: session.id, activeSession: session });
    render(<ChatArea onOpenWorkbenchView={vi.fn()} />);
    const delivery = await screen.findByRole('list', { name: '本次交付文件' });
    expect(within(delivery).getAllByRole('button')).toHaveLength(1);
    const report = screen.getByRole('button', { name: '在工作台中定位 reports/weekly.md' });
    expect(delivery).toContainElement(report);
    expect(report).toHaveAccessibleDescription('已读回');
    expect(within(report).getByText('reports')).toBeVisible();
  });

  it('opens the right delivery when two replies mention the same file', async () => {
    const session = makeSession('repeat-report', 'Demo');
    const rows: Message[] = ['first', 'second'].map((id, index) => ({
      id, sessionId: session.id, role: 'assistant', createdAt: index + 1,
      content: '[打开周报](angelbot-file:reports%2Fweekly.md)',
      taskRun: { id, goal: '整理周报', status: 'completed', plan: [], confirmationState: 'none', resumable: false, stepCount: 1, completedStepCount: 1 },
      toolCalls: [{ id, name: 'write_file', arguments: '{"path":"reports/weekly.md"}' }],
      toolResults: [{ callId: id, toolName: 'write_file', output: 'ok', success: true }],
    }));
    vi.spyOn(messageCommands, 'getMessages').mockResolvedValue(rows);
    useSessionsStore.setState({ activeSessionId: session.id, activeSession: session });
    const { container } = render(<ChatArea onOpenWorkbenchView={vi.fn()} />);
    await screen.findAllByRole('list', { name: '本次交付文件' });
    const user = userEvent.setup();
    const located = vi.fn();
    container.addEventListener('angelbot:locate-file', located);
    for (const [index, message] of rows.entries()) {
      const row = within(container.querySelector<HTMLElement>(`[data-conversation-message-id="${message.id}"]`)!);
      const button = row.getByRole('button', { name: '在工作台中定位 reports/weekly.md' });
      await user.click(row.getByText('打开周报', { selector: 'label' }));
      expect(located).toHaveBeenNthCalledWith(index + 1, expect.objectContaining({ target: button }));
    }
    expect(located).toHaveBeenCalledTimes(2);
  });

  it.each(['write_file', 'edit_file'])('delivers a successful %s from its receipt without prompting again', async (toolName) => {
    const session = makeSession('session-hidden-file-index', 'Demo');
    const common = { sessionId: session.id, createdAt: 2 };
    const taskRun = { id: 'indexed-delivery', goal: '继续', status: 'completed', plan: [], confirmationState: 'none', resumable: false, stepCount: 1, completedStepCount: 1 };
    const rows: Message[] = [
      { ...common, id: 'short-question', role: 'user', content: '继续' },
      { ...common, id: 'hidden-write', parentId: 'short-question', role: 'assistant', content: '',
        toolCalls: [{ id: 'write', name: toolName, arguments: '{"path":"docs/清单.md"}' }],
        toolResults: [{ callId: 'write', toolName, success: true, output: '仅回执内容' }],
        taskFacts: { goal: '继续', modifiedFiles: ['隐藏回执.txt'] } },
      { ...common, id: 'visible-result', parentId: 'hidden-write', role: 'assistant', content: '整理好了。', taskRun },
    ];
    vi.spyOn(messageCommands, 'getMessages').mockResolvedValue(rows);
    useSessionsStore.setState({ activeSessionId: session.id, activeSession: session });
    const { container } = render(<ChatArea onOpenWorkbenchView={vi.fn()} />);
    const index = await screen.findByRole('button', { name: '定位第 1 条：继续 · 清单.md' });
    const delivery = screen.getByRole('list', { name: '本次交付文件' });
    expect(within(delivery).getByRole('button', { name: '在工作台中定位 docs/清单.md' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /^(允许|允许一次|预览文档)$/ })).not.toBeInTheDocument();
    expect(container.querySelector('[data-conversation-message-id="hidden-write"]')).not.toBeInTheDocument();
    fireEvent.mouseEnter(index);
    expect(screen.getByRole('tooltip')).toHaveTextContent('继续 · 清单.md');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '搜索当前对话' }));
    const dialog = screen.getByRole('dialog');
    await waitFor(() => expect(within(dialog).getByRole('searchbox')).toHaveFocus());
    await user.paste('隐藏回执.txt');
    expect(within(dialog).getByRole('status')).toHaveTextContent('当前对话没有匹配的消息');
  });

  it('reconciles a background reply that commits while reopening its conversation', async () => {
    const project = makeSession('project-main', 'Project');
    const daily = makeSession('daily-main', 'Daily');
    const select = (session: typeof project) => useSessionsStore.setState({
      sessions: [project, daily], activeSessionId: session.id, activeSession: session,
    });
    const callbacks = new Map<string, (event: agentEvents.AgentEvent) => void>();
    vi.spyOn(agentEvents, 'subscribeAgentSessionEvents').mockImplementation((sessionId, callback) => {
      callbacks.set(sessionId, callback);
      return { ready: Promise.resolve(), unsubscribe: () => callbacks.delete(sessionId) };
    });
    let finishReopen!: (messages: Message[]) => void;
    const reopening = new Promise<Message[]>((resolve) => { finishReopen = resolve; });
    let projectReads = 0;
    const message = (sessionId: string, content: string): Message => ({
      id: sessionId, sessionId, role: 'assistant', content, createdAt: Date.now(),
    });
    vi.spyOn(messageCommands, 'getMessages').mockImplementation(async (sessionId) => {
      if (sessionId === daily.id) return [message(daily.id, 'Daily only')];
      if (++projectReads === 2) return reopening;
      return [message(project.id, projectReads === 1 ? 'Previous project reply' : 'New durable project reply')];
    });

    select(project);
    render(<ChatArea />);
    expect(await screen.findByText('Previous project reply')).toBeInTheDocument();
    act(() => select(daily));
    expect(await screen.findByText('Daily only')).toBeInTheDocument();
    expect(callbacks.has(project.id)).toBe(false);

    act(() => select(project));
    await waitFor(() => expect(projectReads).toBe(2));
    const projectObserver = callbacks.get(project.id)!;
    const finished = { type: 'MessageEnd', data: { message_id: project.id, full_text: 'Not the durable transcript' } };
    await act(async () => {
      projectObserver?.(finished);
      projectObserver?.(finished);
    });
    expect(projectReads).toBe(2);
    finishReopen([message(project.id, 'Previous project reply')]);
    expect(await screen.findByText('New durable project reply')).toBeInTheDocument();
    expect(screen.queryByText('Not the durable transcript')).not.toBeInTheDocument();
    expect(projectReads).toBe(3);

    act(() => select(daily));
    expect(await screen.findByText('Daily only')).toBeInTheDocument();
    await act(async () => projectObserver?.(finished));
    expect(projectReads).toBe(3);
    expect(screen.queryByText('New durable project reply')).not.toBeInTheDocument();
  });

  it('bounds durable timeline reads and stops scheduling them after leaving a conversation', async () => {
    const project = makeSession('project-main', 'Project');
    const daily = makeSession('daily-main', 'Daily');
    const select = (session: typeof project) => useSessionsStore.setState({
      sessions: [project, daily], activeSessionId: session.id, activeSession: session,
    });
    const pendingReads: Array<() => void> = [];
    const events = vi.spyOn(agentEvents, 'getDurableAgentRunEvents').mockImplementation(() =>
      new Promise((resolve) => pendingReads.push(() => resolve([]))));
    vi.spyOn(messageCommands, 'getMessages').mockImplementation(async (sessionId) =>
      sessionId === project.id ? Array.from({ length: 8 }, (_, index): Message => ({
        id: `tool-reply-${index}`, sessionId, role: 'assistant', content: `Project reply ${index}`, createdAt: Date.now(),
        toolCalls: [{ id: `read-${index}`, name: 'read_file', arguments: '{}' }],
      })) : [{ id: 'daily-reply', sessionId, role: 'assistant', content: 'Daily reply', createdAt: Date.now() }]);

    select(project);
    render(<ChatArea />);
    await waitFor(() => expect(events).toHaveBeenCalledTimes(4));
    expect(await screen.findByText('Project reply 7')).toBeVisible();
    expect(screen.getByRole('textbox', { name: '消息输入' })).toBeEnabled();
    act(() => select(daily));
    expect(await screen.findByText('Daily reply')).toBeInTheDocument();
    await act(async () => { pendingReads.forEach((resolve) => resolve()); });
    expect(events).toHaveBeenCalledTimes(4);
    expect(screen.queryByText('Project reply 0')).not.toBeInTheDocument();
  });

  it('loads an older run only when opened, keeping its saved reply and private details separate', async () => {
    const session = makeSession('session-1', 'Daily');
    const saved = Array.from({ length: 9 }, (_, index): Message => ({
      id: 'run-' + index, sessionId: session.id, role: 'assistant', content: 'Saved reply ' + index, createdAt: index + 1,
      toolCalls: [{ id: 'read-' + index, name: 'read_file', arguments: '{}' }],
      toolResults: [{ callId: 'read-' + index, toolName: 'read_file', success: true, output: 'receipt' }],
    }));
    const events = vi.spyOn(agentEvents, 'getDurableAgentRunEvents').mockImplementation(async (sessionId, runId) => {
      if (runId !== 'run-0') return [];
      return ['ToolCallStart', 'ToolCallResult'].map((kind, index) => ({
        id: kind, run_id: runId, session_id: sessionId, sequence: index + 1, event_type: 'ContentBlock', created_at: 1,
        payload: { type: 'ContentBlock', data: {
          index, iteration_id: 0, block: { kind, data: { call_id: 'read-0', tool_name: 'read_file',
            arguments: { path: 'private-argument.txt' }, success: true, output: 'private-output' } },
        } },
      }));
    });
    vi.spyOn(messageCommands, 'getMessages').mockResolvedValue(saved);
    useSessionsStore.setState({ sessions: [session], activeSession: session, activeSessionId: session.id });
    render(<ChatArea />);

    const olderReply = (await screen.findByText('Saved reply 0')).closest('.message-row') as HTMLElement;
    const trigger = within(olderReply).getByRole('button', { name: '查看运行过程' });
    await waitFor(() => expect(events.mock.calls.map(([, runId]) => runId))
      .toEqual(['run-8', 'run-7', 'run-6', 'run-5', 'run-4', 'run-3']));
    await userEvent.click(trigger);
    const dialog = screen.getByRole('dialog', { name: '运行过程' });
    expect(await within(dialog).findByText('读取文件 · 完成')).toBeVisible();
    expect(events).toHaveBeenLastCalledWith(session.id, 'run-0');
    expect(within(olderReply).getByText('Saved reply 0')).toBeVisible();
    expect(olderReply).not.toHaveTextContent(/private-argument|private-output/);
    expect(dialog).not.toHaveTextContent(/private-argument|private-output/);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: '运行过程' })).not.toBeInTheDocument();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('does not render a stale message load after switching sessions', async () => {
    const firstSession = makeSession('session-1', 'First');
    const secondSession = makeSession('session-2', 'Second');
    let resolveFirstLoad: (response: Response) => void;
    const firstLoad = new Promise<Response>((resolve) => {
      resolveFirstLoad = resolve;
    });

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      const { args } = JSON.parse(init?.body as string) as { args: { sessionId: string } };
      if (args.sessionId === firstSession.id) return firstLoad;
      return Promise.resolve(new Response(JSON.stringify({
        ok: true,
        data: [{
          id: 'second-message',
          sessionId: secondSession.id,
          role: 'assistant',
          content: 'Current session message',
          createdAt: Date.now(),
        }],
      })));
    });

    useSessionsStore.setState({
      sessions: [firstSession, secondSession],
      activeSessionId: firstSession.id,
      activeSession: firstSession,
    });
    render(<ChatArea />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    act(() => {
      useSessionsStore.setState({
        sessions: [firstSession, secondSession],
        activeSessionId: secondSession.id,
        activeSession: secondSession,
      });
    });
    expect(await screen.findByText('Current session message')).toBeInTheDocument();

    resolveFirstLoad!(new Response(JSON.stringify({
      ok: true,
      data: [{
        id: 'first-message',
        sessionId: firstSession.id,
        role: 'assistant',
        content: 'Stale session message',
        createdAt: Date.now(),
      }],
    })));

    await waitFor(() => {
      expect(screen.queryByText('Stale session message')).not.toBeInTheDocument();
      expect(screen.getByText('Current session message')).toBeInTheDocument();
    });
  });

  it('follows a reflowed conversation only while reading the latest reply', async ({ onTestFinished }) => {
    const observers = new Set<() => void>();
    vi.stubGlobal('ResizeObserver', class {
      constructor(private resize: () => void) {}
      observe(element: Element) { if (element.matches('.messages')) observers.add(this.resize); }
      unobserve() { this.disconnect(); }
      disconnect() { observers.delete(this.resize); }
    });
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const session = makeSession('reflow', 'Reflow');
    useSessionsStore.setState({ sessions: [session], activeSessionId: session.id, activeSession: session });
    vi.spyOn(messageCommands, 'getMessages').mockResolvedValue([{
      id: 'reply', sessionId: session.id, role: 'assistant', content: 'A long reply', createdAt: Date.now(),
    }]);
    const { container, unmount } = render(<ChatArea />);
    await screen.findByText('A long reply');
    const transcript = container.querySelector<HTMLElement>('.messages')!;
    Object.defineProperties(transcript, {
      scrollHeight: { configurable: true, value: 1400 },
      clientHeight: { configurable: true, value: 400 },
    });
    transcript.scrollTop = 800;
    act(() => observers.forEach(resize => resize()));
    expect(transcript.scrollTop).toBe(transcript.scrollHeight);
    transcript.scrollTop = 200;
    fireEvent.scroll(transcript);
    act(() => observers.forEach(resize => resize()));
    expect(transcript.scrollTop).toBe(200);
    unmount();
    expect(observers.size).toBe(0);
  });

  it('keeps the decision to read older messages scoped to the current conversation', async () => {
    const firstSession = makeSession('session-1', 'First');
    const secondSession = makeSession('session-2', 'Second');
    vi.spyOn(messageCommands, 'getMessages').mockImplementation(async (sessionId) => [{
      id: `${sessionId}-reply`, sessionId, role: 'assistant',
      content: `Saved reply for ${sessionId}`, createdAt: Date.now(),
    }]);
    useSessionsStore.setState({
      sessions: [firstSession, secondSession], activeSessionId: firstSession.id, activeSession: firstSession,
    });
    const { container } = render(<ChatArea />);
    await screen.findByText('Saved reply for session-1');
    const transcript = container.querySelector<HTMLElement>('.messages')!;
    Object.defineProperties(transcript, {
      scrollHeight: { configurable: true, value: 1200 },
      clientHeight: { configurable: true, value: 400 },
    });
    transcript.scrollTop = 0;
    fireEvent.scroll(transcript);
    const latest = await screen.findByRole('button', { name: '回到最底部' });
    act(() => useMessagesStore.getState().appendMessage({
      id: 'first-new-reply', sessionId: firstSession.id, role: 'assistant',
      content: 'An update must not interrupt reading older messages.', createdAt: Date.now(),
    }));
    expect(transcript.scrollTop).toBe(0);

    await userEvent.click(latest);
    expect(transcript.scrollTop).toBe(transcript.scrollHeight);
    act(() => useMessagesStore.getState().appendMessage({
      id: 'first-latest-reply', sessionId: firstSession.id, role: 'assistant', content: '继续跟随新消息', createdAt: Date.now(),
    }));
    expect(transcript.scrollTop).toBe(transcript.scrollHeight);

    act(() => useSessionsStore.setState({ activeSessionId: secondSession.id, activeSession: secondSession }));
    await screen.findByText('Saved reply for session-2');
    await waitFor(() => expect(transcript.scrollTop).toBe(transcript.scrollHeight));
  });

  it('paginates a 2,000-message transcript through the typed IPC and preserves old jumps and the live leaf', async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] });
    onTestFinished(() => { vi.useRealTimers(); });
    const firstSession = makeSession('session-1', 'First');
    const secondSession = makeSession('session-2', 'Second');
    const transcriptFor = (sessionId: string) => Array.from({ length: 2_000 }, (_, index): Message => ({
      id: `${sessionId}-${index}`, sessionId, role: index % 2 === 0 ? 'user' : 'assistant',
      content: index === 1 ? `归档编号 ${sessionId}：[归档材料](angelbot-file:docs%2Farchive.md)` : `消息 ${index} ${sessionId}`, createdAt: index + 1,
      ...(index === 1 ? { toolCalls: [{ id: 'old-file-read', name: 'read_file', arguments: '{"path":"docs/archive.md"}' }],
        toolResults: [{ callId: 'old-file-read', toolName: 'read_file', success: true, output: '旧文件内容' }] } : {}),
    }));
    const durable = transcriptFor(firstSession.id);
    const pendingWrite: Message = {
      id: 'weekly-report', sessionId: firstSession.id, role: 'assistant', content: '周报已整理好，等你确认写入。', createdAt: 2_001,
      taskRun: { id: 'weekly-report', goal: '整理周报', status: 'awaiting_confirmation',
        plan: [], confirmationState: 'pending', resumable: true, stepCount: 1, completedStepCount: 0 },
      toolCalls: [{ id: 'write-weekly-report', name: 'write_file', arguments: '{"path":"docs/weekly.md","content":"本周已完成资料整理。"}' }],
      toolResults: [{ callId: 'write-weekly-report', toolName: 'write_file', success: false,
        output: 'Confirmation required', confirmationRequired: true, confirmationStatus: 'pending' }],
    };
    const completedWrite: Message = {
      ...pendingWrite,
      content: '周报已保存：[周报.md](angelbot-file:docs%2Fweekly.md)',
      taskRun: { ...pendingWrite.taskRun!, status: 'completed', confirmationState: 'approved', resumable: false, completedStepCount: 1 },
      toolResults: [{ callId: 'write-weekly-report', toolName: 'write_file', success: true,
        output: 'Confirmation approved: file written', confirmationRequired: false, confirmationStatus: 'approved' }],
    };
    let finishApproval!: () => void;
    const approvalPending = new Promise<void>((resolve) => { finishApproval = resolve; });
    onTestFinished(() => { finishApproval(); });
    const taskDispatches: { command: string; req: unknown }[] = [];
    let finishSecondLoad!: (messages: Message[]) => void;
    const secondLoad = new Promise<Message[]>((resolve) => { finishSecondLoad = resolve; });
    vi.mocked(messageCommands.getMessagePage).mockRestore();
    const reads: { command: string; args: Record<string, unknown>; count?: number }[] = [];
    const journalReads: string[] = [];
    const subscriptions = new Map<string, (event: agentEvents.AgentEvent) => void>();
    vi.spyOn(agentEvents, 'subscribeAgentSessionEvents').mockImplementation((sessionId, observer) => {
      subscriptions.set(sessionId, observer);
      return { ready: Promise.resolve(), unsubscribe: () => subscriptions.delete(sessionId) };
    });
    vi.mocked(fetch).mockImplementation(async (_url, init) => {
      const { cmd, args } = JSON.parse(String(init?.body ?? '{}'));
      let data: unknown = [];
      if (cmd === 'get_message_page') {
        const read = { command: cmd, args, count: undefined as number | undefined };
        reads.push(read);
        const rows = args.sessionId === secondSession.id ? await secondLoad : durable;
        const page = fixturePage(rows, args);
        read.count = page.messages.length;
        data = page;
      } else if (cmd === 'search_conversation_page') {
        const results = args.sessionId === firstSession.id && args.query === 'docs/archive.md'
          ? [{ id: 'session-1-1', role: 'assistant', text: 'docs/archive.md', createdAt: 2 }] : [];
        reads.push({ command: cmd, args, count: results.length });
        data = { results, nextBeforeId: null };
      } else if (cmd === 'get_messages') {
        reads.push({ command: cmd, args });
        throw new Error('Search must never fetch the full transcript');
      } else if (cmd === 'get_agent_run_events') {
        journalReads.push(args.runId);
        data = ['ToolCallStart', 'ToolCallResult'].map((kind, index) => ({
          id: kind, run_id: args.runId, session_id: args.sessionId, sequence: index + 1, event_type: 'ContentBlock', created_at: 1,
          payload: { type: 'ContentBlock', data: { index, iteration_id: 0,
            block: { kind, data: { call_id: 'old-file-read', tool_name: 'read_file', arguments: { path: 'docs/archive.md' }, success: true, output: 'receipt' } } } },
        }));
      } else if (cmd === 'resolve_agent_confirmation') {
        taskDispatches.push({ command: cmd, req: args.req });
        await approvalPending;
        durable[durable.indexOf(pendingWrite)] = completedWrite;
        data = completedWrite.toolResults![0];
      } else if (cmd === 'continue_agent_task') {
        taskDispatches.push({ command: cmd, req: args.req });
      } else if (cmd === 'send_message') {
        taskDispatches.push({ command: cmd, req: args.req });
        const { sessionId, clientMessageId, content } = args.req ?? args;
        data = { id: 'durable-reply', sessionId, role: 'assistant', content: '新回复已保存', createdAt: 2_003 };
        durable.push({ id: clientMessageId, sessionId, role: 'user', content, createdAt: 2_002 }, data as Message);
      }
      return new Response(JSON.stringify({ ok: true, data }));
    });
    useSessionsStore.setState({ sessions: [firstSession, secondSession], activeSessionId: firstSession.id, activeSession: firstSession });
    const { container } = render(<ChatArea onOpenWorkbenchView={vi.fn()} />);
    const scroller = container.querySelector<HTMLDivElement>('.messages')!;
    const composer = within(container.querySelector<HTMLElement>('.composer')!);
    const rows = () => container.querySelectorAll('[data-conversation-message-id]');
    const row = (id: string) => container.querySelector<HTMLElement>(`[data-conversation-message-id="${id}"]`);
    const pageButton = (text: string) => within(scroller).getByText(text, { selector: 'button.conversation-page' });
    const latestButton = () => screen.getByLabelText('回到最底部', { selector: 'button' });
    await act(async () => {});
    expect(row('session-1-1999')).toBeInTheDocument();
    expect(rows()).toHaveLength(80);
    expect(row('session-1-1')).toBeNull();
    expect(reads).toEqual([{ command: 'get_message_page', args: { sessionId: firstSession.id }, count: 80 }]);

    const findArchive = async () => {
      fireEvent.click(screen.getByLabelText('搜索当前对话', { selector: 'button' }));
      const search = within(screen.getByRole('dialog', { name: '搜索当前对话' }));
      fireEvent.change(search.getByRole('searchbox'), { target: { value: 'docs/archive.md' } });
      await act(async () => { await vi.runOnlyPendingTimersAsync(); });
      await act(async () => { fireEvent.click(search.getByRole('button', { name: /docs\/archive\.md/ })); });
      act(() => { vi.advanceTimersToNextFrame(); });
      expect(row('session-1-1')).toHaveFocus();
      expect(reads.at(-2)).toEqual({ command: 'search_conversation_page', args: { sessionId: firstSession.id, query: 'docs/archive.md' }, count: 1 });
      expect(reads.at(-1)).toEqual({ command: 'get_message_page', args: { sessionId: firstSession.id, aroundId: 'session-1-1' }, count: 80 });
    };
    await findArchive();
    expect(rows()).toHaveLength(80);
    expect(row('session-1-1999')).toBeNull();
    expect(row('session-1-1')).toHaveTextContent('归档材料');
    expect(journalReads).toHaveLength(0);
    const oldRow = within(row('session-1-1')!);
    const journal = oldRow.getByRole('button', { name: '查看运行过程' });
    await act(async () => {
      fireEvent.click(journal);
    });
    const journalDialog = within(screen.getByRole('dialog', { name: '运行过程' }));
    expect(journalDialog.getByRole('list', { name: '已记录的运行步骤' })).toHaveTextContent('读取文件 · 完成');
    expect(journalReads).toEqual(['session-1-1']);
    fireEvent.click(journalDialog.getByRole('button', { name: '关闭' }));
    expect(oldRow.getByRole('button', { name: '在工作台中定位 docs/archive.md' })).toBeVisible();
    await act(async () => { fireEvent.click(pageButton('加载较新消息')); });
    expect(rows()).toHaveLength(160);
    expect(reads.at(-1)).toEqual({ command: 'get_message_page', args: { sessionId: firstSession.id, newerId: 'session-1-79' }, count: 80 });

    expect(latestButton()).toBeVisible();
    durable.push(pendingWrite);
    await act(async () => subscriptions.get(firstSession.id)?.({ type: 'MessageEnd', data: { message_id: pendingWrite.id } }));
    const pendingApproval = composer.getByRole('button', { name: '查看待确认操作' });
    expect(reads.at(-1)).toEqual({ command: 'get_message_page', args: { sessionId: firstSession.id, afterId: 'session-1-1999' }, count: 1 });
    expect(row(pendingWrite.id)).toBeNull();
    fireEvent.click(pendingApproval);
    const approvalRow = row(pendingWrite.id)!;
    expect(approvalRow).toHaveTextContent('周报已整理好，等你确认写入。');
    act(() => { vi.advanceTimersToNextFrame(); });
    expect(approvalRow).toHaveFocus();
    expect(row('session-1-1999')).toBeInTheDocument();
    expect(rows()).toHaveLength(80);
    expect(reads.filter(read => read.command === 'search_conversation_page')).toHaveLength(1);

    const approval = within(approvalRow);
    expect(approvalRow).toHaveTextContent('docs/weekly.md');
    const previewButton = approval.getByRole('button', { name: '预览文档' });
    fireEvent.click(previewButton);
    const previewDialog = screen.getByRole('dialog', { name: 'docs/weekly.md' });
    expect(approvalRow).not.toContainElement(previewDialog);
    expect(within(previewDialog).getByRole('region', { name: '拟写入的正文' })).toHaveTextContent('本周已完成资料整理。');
    fireEvent.click(within(previewDialog).getByRole('button', { name: '关闭预览' }));
    expect(taskDispatches).toEqual([]);
    expect(screen.getAllByRole('button', { name: '允许一次' })).toHaveLength(1);
    await act(async () => { fireEvent.click(approval.getByRole('button', { name: '允许一次' })); });
    expect(taskDispatches).toEqual([{ command: 'resolve_agent_confirmation', req: expect.objectContaining({
      sessionId: firstSession.id, messageId: pendingWrite.id, callId: 'write-weekly-report', decision: 'approved',
    }) }]);
    expect(composer.getByRole('button', { name: '停止运行' })).toBeVisible();
    await act(async () => { finishApproval(); });
    const completedRow = within(row(completedWrite.id)!);
    expect(completedRow.getByText('周报.md', { exact: true })).toBeVisible();
    const deliveredFile = within(completedRow.getByRole('list', { name: '本次交付文件' }))
      .getByRole('button', { name: '在工作台中定位 docs/weekly.md' });
    expect(deliveredFile).toBeVisible();
    const onLocateFile = vi.fn();
    window.addEventListener('angelbot:locate-file', onLocateFile, { once: true });
    onTestFinished(() => window.removeEventListener('angelbot:locate-file', onLocateFile));
    fireEvent.click(deliveredFile);
    expect(onLocateFile).toHaveBeenCalledTimes(1);
    expect(onLocateFile).toHaveBeenCalledWith(expect.objectContaining({ detail: { path: 'docs/weekly.md' } }));
    expect(screen.queryByRole('button', { name: '允许一次' })).not.toBeInTheDocument();
    expect(composer.queryByRole('button', { name: '查看待确认操作' })).not.toBeInTheDocument();
    expect(composer.queryByRole('button', { name: '停止运行' })).not.toBeInTheDocument();
    expect(taskDispatches).toHaveLength(1);

    await findArchive();
    await act(async () => useSessionsStore.setState({ activeSessionId: secondSession.id, activeSession: secondSession }));
    expect(reads.at(-1)?.args).toEqual({ sessionId: secondSession.id });
    await act(async () => useSessionsStore.setState({ activeSessionId: firstSession.id, activeSession: firstSession }));
    expect(row('session-1-1999')).toBeInTheDocument();
    await act(async () => finishSecondLoad(transcriptFor(secondSession.id)));
    expect(row('session-1-1')).toBeNull();
    expect(row('session-2-1999')).toBeNull();
    expect(rows()).toHaveLength(80);

    scroller.scrollTop = 400;
    const anchor = row('session-1-1921')!;
    vi.spyOn(anchor, 'getBoundingClientRect').mockImplementation(() =>
      new DOMRect(0, [...rows()].indexOf(anchor) * 20 - scroller.scrollTop, 0, 20));
    const originalTop = anchor.getBoundingClientRect().top;
    await act(async () => { fireEvent.click(pageButton('加载更早消息')); });
    expect(rows()).toHaveLength(160);
    expect(anchor.getBoundingClientRect().top).toBe(originalTop);
    expect(reads.at(-1)).toEqual({ command: 'get_message_page', args: { sessionId: firstSession.id, beforeId: 'session-1-1921' }, count: 80 });
    expect(reads.filter(read => read.command === 'search_conversation_page')).toHaveLength(2);

    durable.push({ id: 'new-during-browse', sessionId: firstSession.id, role: 'assistant', content: '阅读时的新消息', createdAt: 2_002 });
    await act(async () => subscriptions.get(firstSession.id)?.({ type: 'MessageEnd', data: { message_id: 'new-during-browse' } }));
    expect(useMessagesStore.getState().messages.at(-1)?.id).toBe('new-during-browse');
    expect(rows()).toHaveLength(160);
    expect(anchor.getBoundingClientRect().top).toBe(originalTop);
    expect(row('new-during-browse')).toBeNull();
    fireEvent.click(latestButton());
    expect(row('new-during-browse')).toBeInTheDocument();
    expect(rows()).toHaveLength(80);

    expect(row(completedWrite.id)).toHaveTextContent('周报已保存');
    const input = composer.getByRole('textbox', { name: '消息输入' });
    fireEvent.change(input, { target: { value: '正常发送' } });
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(row('durable-reply')).toHaveTextContent('新回复已保存');
    expect(reads.at(-1)).toEqual({ command: 'get_message_page', args: { sessionId: firstSession.id, afterId: 'new-during-browse' }, count: 2 });
    expect(rows()).toHaveLength(80);
    expect(screen.getAllByText('正常发送')).toHaveLength(1);
    expect(taskDispatches.map(({ command }) => command)).toEqual(['resolve_agent_confirmation', 'send_message']);
    expect(reads.filter(read => read.command === 'get_messages')).toHaveLength(0);
  }, 15_000);

  it('appends a workbench reference once on its own line, keeping draft whitespace, privacy and typing focus', async () => {
    const user = userEvent.setup();
    const session = makeSession('session-1', 'Project');
    useSessionsStore.setState({ activeSessionId: session.id, activeSession: session });
    useWorkspacesStore.setState({ activeWorkspaceId: 'project' });
    render(<ChatArea />);
    const input = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '消息输入' });
    const draft = '  - 集合时间要再核对一下  \n\n';
    fireEvent.change(input, { target: { value: draft } });
    const reference = () => fireEvent(window, new CustomEvent('angelbot:reference-file', {
      detail: { path: 'notes.md', workspaceId: 'project' },
    }));
    reference();
    const referenced = `${draft}[引用文件: notes.md]\n`;
    expect(input).toHaveValue(referenced);
    expect(input).toHaveFocus();
    const { inputToken } = useMessagesStore.getState();
    input.setSelectionRange(0, 1);
    input.blur();
    reference();
    expect(input).toHaveFocus();
    expect(useMessagesStore.getState().inputToken).toBe(inputToken);
    await user.keyboard('请对照');
    reference();
    expect(input).toHaveValue(`${referenced}请对照`);
    expect(useMessagesStore.getState().inputLocalOnly).toBe(true);
  });

  it('rejects stale workspace and session references and accepts legacy events without a workspace ID', async () => {
    const first = makeSession('session-1', 'First');
    const second = makeSession('session-2', 'Second');
    useSessionsStore.setState({ sessions: [first, second], activeSessionId: first.id, activeSession: first });
    useWorkspacesStore.setState({ activeWorkspaceId: 'project' });
    render(<ChatArea />);
    const input = screen.getByRole('textbox', { name: '消息输入' });
    const draft = '提到了 [引用文件: notes.md]';
    fireEvent.change(input, { target: { value: draft } });
    fireEvent(window, new CustomEvent('angelbot:reference-file', { detail: { path: 'private.md', workspaceId: 'other' } }));
    expect(input).toHaveValue(draft);
    expect(useMessagesStore.getState().inputLocalOnly).toBe(false);
    fireEvent(window, new CustomEvent('angelbot:reference-file', { detail: { path: 'notes.md' } }));
    const referenced = `${draft}\n[引用文件: notes.md]\n`;
    expect(input).toHaveValue(referenced);
    act(() => {
      useSessionsStore.setState({ activeSessionId: second.id, activeSession: second });
      window.dispatchEvent(new CustomEvent('angelbot:reference-file', { detail: { path: 'stale.md', workspaceId: 'project' } }));
    });
    expect(screen.getByRole('textbox', { name: '消息输入' })).toHaveValue('');
    act(() => useSessionsStore.setState({ activeSessionId: first.id, activeSession: first }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: '消息输入' })).toHaveValue(referenced));
    expect(useMessagesStore.getState().inputLocalOnly).toBe(true);
  });

  it('keeps text and file-reference drafts in their original session across switches and remounts', async () => {
    const firstSession = makeSession('session-1', 'First');
    const secondSession = makeSession('session-2', 'Second');
    useSessionsStore.setState({
      sessions: [firstSession, secondSession],
      activeSessionId: firstSession.id,
      activeSession: firstSession,
    });
    const { unmount } = render(<ChatArea />);

    act(() => useMessagesStore.getState().setInput('[引用文件: notes.md]'));
    expect(useMessagesStore.getState().input).toBe('[引用文件: notes.md]');
    const submittedToken = useMessagesStore.getState().inputToken;
    act(() => {
      useMessagesStore.getState().setInput('');
      useMessagesStore.getState().setInput('[引用文件: notes.md]');
      useMessagesStore.getState().clearSubmittedInput(firstSession.id, '[引用文件: notes.md]', submittedToken);
    });
    expect(useMessagesStore.getState().input).toBe('[引用文件: notes.md]');

    act(() => {
      useSessionsStore.setState({
        sessions: [firstSession, secondSession],
        activeSessionId: secondSession.id,
        activeSession: secondSession,
      });
    });

    await waitFor(() => expect(useMessagesStore.getState().input).toBe(''));
    act(() => useMessagesStore.getState().setInput('第二个项目的草稿'));
    act(() => useSessionsStore.setState({ activeSessionId: firstSession.id, activeSession: firstSession }));
    await waitFor(() => expect(useMessagesStore.getState().input).toBe('[引用文件: notes.md]'));
    unmount();
    render(<ChatArea />);
    expect(useMessagesStore.getState().input).toBe('[引用文件: notes.md]');
    act(() => useSessionsStore.setState({ activeSessionId: secondSession.id, activeSession: secondSession }));
    await waitFor(() => expect(useMessagesStore.getState().input).toBe('第二个项目的草稿'));
  });

  it('shows failed history reads without an empty-chat claim and retries only the read while retaining text', async () => {
    const session = makeSession('session-1', 'Saved Main');
    useSessionsStore.setState({ activeSessionId: session.id, activeSession: session });
    const getHistory = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { cmd } = JSON.parse(String(init?.body));
      if (cmd === 'get_messages') return new Response(JSON.stringify({ ok: false, error: 'temporary read failure' }));
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    render(<ChatArea />);
    await screen.findByText('暂时无法读取对话记录。输入草稿已保留，请重新载入后继续。');
    expect(screen.getByRole('textbox')).toBeEnabled();
    await userEvent.type(screen.getByRole('textbox'), '未发送的内容');
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
    expect(screen.queryByText('直接说出想处理的事。需要具体项目文件时，AngelBot 会切换到对应项目再继续。')).not.toBeInTheDocument();
    getHistory.mockImplementation(async (_url, init) => {
      const { cmd } = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ ok: true, data: cmd === 'get_messages' ? [{
        id: 'saved', sessionId: session.id, role: 'assistant', content: '原有记录', createdAt: 1,
      }] : [] }));
    });
    fireEvent.click(screen.getByRole('button', { name: '重新载入对话' }));
    await screen.findByText('原有记录');
    expect(useMessagesStore.getState().input).toBe('未发送的内容');
    expect(screen.getByRole('button', { name: '发送' })).toBeEnabled();
    expect(getHistory.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).cmd)).not.toContain('send_message');
  });

  it.each(['switch', 'leave'] as const)('does not dispatch a late project route after the user chooses to %s', async (action) => {
    vi.spyOn(workspaceCommands, 'resolveWorkspaceIntent').mockResolvedValue({ kind: 'project', projectId: 'project' });
    const user = userEvent.setup();
    const source = makeSession('source-main', '日常');
    const target = makeSession('target-main', 'Named Project');
    const other = makeSession('other-main', 'Other');
    const workspaces = [
      { id: 'personal', name: '日常', kind: 'personal' as const, activeSessionId: source.id, createdAt: 1, updatedAt: 1 },
      { id: 'project', name: 'Named Project', kind: 'project' as const, activeSessionId: target.id, createdAt: 1, updatedAt: 1 },
      { id: 'other', name: 'Other', kind: 'project' as const, activeSessionId: other.id, createdAt: 1, updatedAt: 1 },
    ];
    let finishOpen!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { finishOpen = resolve; });
    const commands: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { cmd, args } = JSON.parse(String(init?.body));
      commands.push(cmd);
      if (cmd === 'open_workspace') {
        if (args.id === 'project') return pending;
        return new Response(JSON.stringify({ ok: true, data: { workspace: workspaces[2], session: other } }));
      }
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    useWorkspacesStore.setState({ workspaces, activeWorkspaceId: 'personal' });
    useSessionsStore.setState({ sessions: [source], activeSessionId: source.id, activeSession: source });
    const frame = render(<ChatArea />);
    await user.type(screen.getByRole('textbox'), '请在 Named Project 检查资料');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(commands).toContain('open_workspace'));
    if (action === 'switch') await act(async () => { await useWorkspacesStore.getState().openWorkspace('other'); });
    else frame.unmount();
    await act(async () => { finishOpen(new Response(JSON.stringify({ ok: true, data: { workspace: workspaces[1], session: target } }))); });
    if (action === 'switch') {
      expect(useWorkspacesStore.getState().activeWorkspaceId).toBe('other');
      expect(useSessionsStore.getState().activeSessionId).toBe(other.id);
      expect(screen.getByRole('textbox')).toHaveValue('');
      expect(useMessagesStore.getState().draftInputs[source.id]?.text).toBe('请在 Named Project 检查资料');
    } else expect(useMessagesStore.getState().input).toBe('请在 Named Project 检查资料');
    expect(commands).not.toContain('send_message');
  });

  it('does not send when input is empty', async () => {
    useSessionsStore.setState({
      sessions: [],
      activeSessionId: 'session-1',
      activeSession: makeSession('session-1', 'Demo'),
    });
    render(<ChatArea />);
    // With no messages, no avatar 'U' renders; check the composer area exists instead
    await waitFor(() => expect(screen.queryByPlaceholderText('给 AngelBot 发消息…')).toBeInTheDocument());
    // Send button must be disabled when no input
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
  });

  it('sends without throwing when a session is active', async () => {
    const session = makeSession('session-1', 'Demo');
    const assistantReply: Message = {
      id: 'assistant-1',
      sessionId: session.id,
      role: 'assistant',
      content: 'Reply received',
      createdAt: Date.now(),
    };
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: [] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: assistantReply })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: [
        { id: 'user-1', sessionId: session.id, role: 'user', content: 'hello', createdAt: Date.now() },
        assistantReply,
      ] })));

    useSessionsStore.setState({
      sessions: [session],
      activeSessionId: session.id,
      activeSession: session,
    });

    render(<ChatArea />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    await userEvent.type(screen.getByPlaceholderText('给 AngelBot 发消息…'), 'hello');
    await userEvent.click(screen.getByRole('button', { name: '发送' }));

    expect(await screen.findByText('Reply received')).toBeInTheDocument();
    const sendRequest = JSON.parse(fetchMock.mock.calls[1][1]?.body as string) as {
      cmd: string;
      args: { req: { clientMessageId?: string } };
    };
    expect(sendRequest.cmd).toBe('send_message');
    expect(sendRequest.args.req.clientMessageId).toEqual(expect.any(String));
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('reloads deleted branches without replaying unknown deletions or crossing workspaces', async () => {
    const session = makeSession('session-1', 'Demo');
    const original: Message[] = [
      { id: 'prefix-user', sessionId: session.id, role: 'user', content: 'Retained question', createdAt: 1 },
      { id: 'prefix-reply', sessionId: session.id, role: 'assistant', content: 'Retained reply', createdAt: 2 },
      { id: 'delete-user', sessionId: session.id, role: 'user', content: 'Delete this branch', createdAt: 3 },
      { id: 'delete-reply', sessionId: session.id, role: 'assistant', content: 'Deleted branch reply', createdAt: 4 },
    ];
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: original })));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    useSessionsStore.setState({ sessions: [session], activeSessionId: session.id, activeSession: session });
    render(<ChatArea />);
    await screen.findByText('Delete this branch');
    await userEvent.click(screen.getAllByRole('button', { name: '删除' })[1]);
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('后续分支'));
    expect(fetch).toHaveBeenCalledTimes(1);

    let finish!: (response: Response) => void;
    fetch.mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: original.slice(0, 2) })));
    confirm.mockReturnValue(true);
    await userEvent.click(screen.getAllByRole('button', { name: '删除' })[1]);
    expect(screen.getByText('正在更新对话记录…')).toBeVisible();
    expect(screen.getByPlaceholderText('给 AngelBot 发消息…')).toBeDisabled();
    for (const button of screen.getAllByRole('button', { name: '删除' })) expect(button).toBeDisabled();
    for (const button of screen.getAllByRole('button', { name: '复制' })) expect(button).toBeEnabled();
    await userEvent.click(screen.getAllByRole('button', { name: '删除' })[1]);
    expect(confirm).toHaveBeenCalledTimes(2);
    await act(async () => finish(new Response(JSON.stringify({ ok: true, data: null }))));
    await waitFor(() => expect(screen.queryByText('Delete this branch')).not.toBeInTheDocument());
    expect(screen.queryByText('Deleted branch reply')).not.toBeInTheDocument();
    expect(screen.getByText('Retained reply')).toBeVisible();
    expect(screen.getByPlaceholderText('给 AngelBot 发消息…')).toBeEnabled();

    // The delete may have committed even when its subsequent projection fails.
    fetch.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: null })))
      .mockRejectedValueOnce(new Error('PRIVATE_HISTORY_DIAGNOSTIC'));
    await userEvent.click(screen.getByRole('button', { name: '删除' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('未能确认删除或更新对话');
    expect(screen.queryByText(/PRIVATE_HISTORY_DIAGNOSTIC/)).not.toBeInTheDocument();
    expect(screen.getByText('Retained question')).toBeVisible();
    expect(screen.getByRole('button', { name: '删除' })).toBeDisabled();
    expect(screen.getByPlaceholderText('给 AngelBot 发消息…')).toBeDisabled();
    fetch.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: [] })));
    await userEvent.click(screen.getByRole('button', { name: '重新载入对话' }));
    await waitFor(() => expect(screen.queryByText('Retained question')).not.toBeInTheDocument());
    const deleteCalls = () => fetch.mock.calls.filter(([, init]) => JSON.parse(String(init?.body)).cmd === 'delete_message');
    expect(deleteCalls()).toHaveLength(2);
    expect(confirm).toHaveBeenCalledTimes(3);

    act(() => useMessagesStore.getState().loadMessages(original));
    fetch.mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve; }));
    await userEvent.click(screen.getAllByRole('button', { name: '删除' })[1]);
    const other = makeSession('session-2', 'Other');
    fetch.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: [
      { id: 'other-user', sessionId: other.id, role: 'user', content: 'Other workspace history', createdAt: 1 },
    ] })));
    act(() => useSessionsStore.setState({ sessions: [session, other], activeSessionId: other.id, activeSession: other }));
    await screen.findByText('Other workspace history');
    await act(async () => finish(new Response(JSON.stringify({ ok: true, data: null }))));
    expect(screen.getByText('Other workspace history')).toBeVisible();
    expect(screen.queryByText('正在更新对话记录…')).not.toBeInTheDocument();
    expect(screen.queryByText('Delete this branch')).not.toBeInTheDocument();
    expect(deleteCalls()).toHaveLength(3);
  });

  it('keeps the edited user message visible while its replacement reply is pending', async () => {
    const session = makeSession('session-1', 'Demo');
    const originalMessages: Message[] = [
      { id: 'user-1', sessionId: session.id, role: 'user', content: 'Original user message', createdAt: Date.now() },
      { id: 'assistant-1', sessionId: session.id, role: 'assistant', content: 'Original reply', createdAt: Date.now() + 1 },
    ];
    let resolveReply!: (response: Response) => void;
    const pendingReply = new Promise<Response>((resolve) => {
      resolveReply = resolve;
    });
    const replacement: Message = { id: 'assistant-2', sessionId: session.id, role: 'assistant', content: 'Replacement reply', createdAt: Date.now() + 2 };
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: originalMessages })))
      .mockReturnValueOnce(pendingReply)
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: [{ ...originalMessages[0], content: 'Edited user message' }, replacement] })));
    const confirm = vi.spyOn(window, 'confirm');
    useSessionsStore.setState({
      sessions: [session],
      activeSessionId: session.id,
      activeSession: session,
    });

    render(<ChatArea />);
    await screen.findByText('Original user message');
    await userEvent.click(screen.getByRole('button', { name: '编辑' }));
    const editor = screen.getByRole('textbox', { name: '编辑后的消息内容' });
    await userEvent.clear(editor);
    await userEvent.type(editor, 'Edited user message');
    await userEvent.click(screen.getByRole('button', { name: '重新发送' }));

    expect(await screen.findByText('Edited user message')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '编辑' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '删除' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: '编辑' }));
    await userEvent.click(screen.getByRole('button', { name: '删除' }));
    expect(screen.queryByRole('textbox', { name: '编辑后的消息内容' })).not.toBeInTheDocument();
    expect(confirm).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);

    resolveReply(new Response(JSON.stringify({
      ok: true,
      data: replacement,
    })));
    expect(await screen.findByText('Replacement reply')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: '编辑' })).toBeEnabled());
    expect(screen.getByRole('button', { name: '删除' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '复制' })).toBeEnabled();
  });

  it('reconciles failed edits against saved history without replaying the request', async () => {
    const session = makeSession('session-1', 'Demo');
    const original: Message[] = [
      { id: 'user-1', sessionId: session.id, role: 'user', content: 'Original user message', createdAt: 1 },
      { id: 'assistant-1', sessionId: session.id, role: 'assistant', content: 'Original reply', createdAt: 2 },
    ];
    const saved: Message[] = [
      { ...original[0], content: 'Edited user message', createdAt: 3 },
      { id: 'assistant-2', sessionId: session.id, role: 'assistant', content: 'Saved partial reply', createdAt: 4 },
    ];
    let transcript = original;
    let commitEdit = true;
    let failRead = false;
    let readPending: Promise<Response> | undefined;
    let pendingReads = 0;
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { cmd } = JSON.parse(String(init?.body));
      if (cmd === 'get_messages') {
        if (failRead) throw new Error('PRIVATE_HISTORY_DIAGNOSTIC');
        if (readPending) { pendingReads += 1; return readPending; }
        return new Response(JSON.stringify({ ok: true, data: transcript }));
      }
      if (cmd === 'edit_and_resend_message') {
        if (commitEdit) transcript = saved;
        return new Response(JSON.stringify({ ok: false, error: 'PRIVATE_RESEND_DIAGNOSTIC' }));
      }
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    useSessionsStore.setState({ sessions: [session], activeSessionId: session.id, activeSession: session });
    render(<ChatArea />);
    await screen.findByText('Original user message');
    await userEvent.click(screen.getByRole('button', { name: '编辑' }));
    await userEvent.clear(screen.getByRole('textbox', { name: '编辑后的消息内容' }));
    await userEvent.type(screen.getByRole('textbox', { name: '编辑后的消息内容' }), 'Edited user message');
    await userEvent.click(screen.getByRole('button', { name: '重新发送' }));
    await waitFor(() => expect(fetch.mock.calls.filter(([, init]) => JSON.parse(String(init?.body)).cmd !== 'get_agent_events').map(([, init]) => JSON.parse(String(init?.body)).cmd))
      .toEqual(['get_messages', 'edit_and_resend_message', 'get_messages']));
    expect(await screen.findByText('Saved partial reply')).toBeVisible();
    expect(screen.getByText('Edited user message')).toBeVisible();
    expect(screen.queryByText('Original reply')).not.toBeInTheDocument();
    expect(screen.queryByText(/PRIVATE_RESEND_DIAGNOSTIC/)).not.toBeInTheDocument();
    const editCalls = () => fetch.mock.calls.filter(([, init]) => JSON.parse(String(init?.body)).cmd === 'edit_and_resend_message');
    expect(editCalls()).toHaveLength(1);

    // A pre-admission rejection keeps the durable old branch and the new draft,
    // without overwriting a separate composer draft or retrying the edit.
    transcript = original;
    commitEdit = false;
    act(() => useMessagesStore.getState().loadMessages(original));
    await userEvent.type(screen.getByPlaceholderText('给 AngelBot 发消息…'), 'Separate draft');
    await userEvent.click(screen.getByRole('button', { name: '编辑' }));
    await userEvent.clear(screen.getByRole('textbox', { name: '编辑后的消息内容' }));
    await userEvent.type(screen.getByRole('textbox', { name: '编辑后的消息内容' }), 'Edited user message');
    await userEvent.click(screen.getByRole('button', { name: '重新发送' }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: '编辑后的消息内容' })).toHaveValue('Edited user message'));
    expect(screen.getByText('Original reply')).toBeVisible();
    expect(screen.getByPlaceholderText('给 AngelBot 发消息…')).toHaveValue('Separate draft');
    expect(screen.getByRole('alert')).toHaveTextContent('已载入保存记录');
    expect(editCalls()).toHaveLength(2);

    // Cancelling a recovered edit must not let an unrelated later deletion
    // resurrect that discarded draft through the shared reload path.
    act(() => useMessagesStore.getState().loadMessages([...original,
      { id: 'later-user', sessionId: session.id, role: 'user', content: 'Unrelated later turn', createdAt: 5 },
    ]));
    await userEvent.click(screen.getByRole('button', { name: '取消' }));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await userEvent.click(screen.getAllByRole('button', { name: '删除' })[1]);
    await waitFor(() => expect(screen.queryByText('Unrelated later turn')).not.toBeInTheDocument());
    expect(screen.queryByRole('textbox', { name: '编辑后的消息内容' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '编辑' }));
    expect(screen.getByRole('textbox', { name: '编辑后的消息内容' })).toHaveValue('Original user message');
    await userEvent.clear(screen.getByRole('textbox', { name: '编辑后的消息内容' }));
    await userEvent.type(screen.getByRole('textbox', { name: '编辑后的消息内容' }), 'Edited user message');

    // A lost read is not proof that the old branch survived. Only a read-only
    // reload can unblock history/composer; it must not dispatch another edit.
    failRead = true;
    await userEvent.click(screen.getByRole('button', { name: '重新发送' }));
    expect(await screen.findByRole('button', { name: '重新载入对话' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '编辑' })).toBeDisabled();
    expect(screen.getByPlaceholderText('给 AngelBot 发消息…')).toBeDisabled();
    expect(screen.queryByText(/PRIVATE_HISTORY_DIAGNOSTIC/)).not.toBeInTheDocument();
    expect(editCalls()).toHaveLength(3);
    failRead = false;
    await userEvent.click(screen.getByRole('button', { name: '重新载入对话' }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: '编辑后的消息内容' })).toHaveValue('Edited user message'));
    expect(screen.getByRole('button', { name: '重新发送' })).toBeEnabled();
    expect(screen.getByPlaceholderText('给 AngelBot 发消息…')).toHaveValue('Separate draft');
    expect(editCalls()).toHaveLength(3);

    // The same unknown-outcome recovery also discovers a committed replacement,
    // and must not reopen the old draft over that actual branch.
    commitEdit = true;
    failRead = true;
    await userEvent.click(screen.getByRole('button', { name: '重新发送' }));
    await screen.findByRole('button', { name: '重新载入对话' });
    expect(editCalls()).toHaveLength(4);
    failRead = false;
    await userEvent.click(screen.getByRole('button', { name: '重新载入对话' }));
    expect(await screen.findByText('Saved partial reply')).toBeVisible();
    expect(screen.queryByRole('textbox', { name: '编辑后的消息内容' })).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText('给 AngelBot 发消息…')).toBeEnabled();
    expect(editCalls()).toHaveLength(4);

    // A late read from a failed edit cannot replace a newer workspace.
    transcript = original;
    commitEdit = false;
    act(() => useMessagesStore.getState().loadMessages(original));
    let finishRead!: (value: Response) => void;
    readPending = new Promise<Response>((resolve) => { finishRead = resolve; });
    await userEvent.click(screen.getByRole('button', { name: '编辑' }));
    await userEvent.clear(screen.getByRole('textbox', { name: '编辑后的消息内容' }));
    await userEvent.type(screen.getByRole('textbox', { name: '编辑后的消息内容' }), 'Edited user message');
    await userEvent.click(screen.getByRole('button', { name: '重新发送' }));
    await waitFor(() => expect(pendingReads).toBe(1));
    await userEvent.click(within(screen.getByLabelText('运行控制')).getByRole('button', { name: '停止运行' }));
    expect(screen.getByRole('button', { name: '编辑' })).toBeDisabled();
    expect(screen.getByPlaceholderText('给 AngelBot 发消息…')).toBeDisabled();
    const other = makeSession('session-2', 'Other');
    transcript = [{ id: 'other-user', sessionId: other.id, role: 'user', content: 'Other workspace history', createdAt: 1 }];
    readPending = undefined;
    act(() => useSessionsStore.setState({ sessions: [session, other], activeSessionId: other.id, activeSession: other }));
    await screen.findByText('Other workspace history');
    await act(async () => finishRead(new Response(JSON.stringify({ ok: true, data: original }))));
    expect(screen.getByText('Other workspace history')).toBeVisible();
    expect(screen.queryByText('Original reply')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: '编辑后的消息内容' })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(editCalls()).toHaveLength(5);
  });

  it('does not erase the edited transcript when the post-resend reload is empty', async () => {
    const session = makeSession('session-1', 'Demo');
    const originalMessages: Message[] = [
      { id: 'user-1', sessionId: session.id, role: 'user', content: 'Original user message', createdAt: Date.now() },
      { id: 'assistant-1', sessionId: session.id, role: 'assistant', content: 'Original reply', createdAt: Date.now() + 1 },
    ];
    const replacementReply: Message = {
      id: 'assistant-2', sessionId: session.id, role: 'assistant', content: 'Replacement reply', createdAt: Date.now() + 2,
    };
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: originalMessages })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: replacementReply })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: [] })));
    useSessionsStore.setState({
      sessions: [session],
      activeSessionId: session.id,
      activeSession: session,
    });

    render(<ChatArea />);
    await screen.findByText('Original user message');
    await userEvent.click(screen.getByRole('button', { name: '编辑' }));
    const editor = screen.getByRole('textbox', { name: '编辑后的消息内容' });
    await userEvent.clear(editor);
    await userEvent.type(editor, 'Edited user message');
    await userEvent.click(screen.getByRole('button', { name: '重新发送' }));

    expect(await screen.findByText('Replacement reply')).toBeInTheDocument();
    expect(screen.getByText('Edited user message')).toBeInTheDocument();
    expect(screen.queryByText('Original user message')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('未能确认删除或更新对话');
    expect(screen.getByRole('button', { name: '编辑' })).toBeDisabled();
    expect(screen.getByPlaceholderText('给 AngelBot 发消息…')).toBeDisabled();
    fetch.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: [
      { ...originalMessages[0], content: 'Edited user message' }, replacementReply,
    ] })));
    await userEvent.click(screen.getByRole('button', { name: '重新载入对话' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '编辑' })).toBeEnabled());
    expect(screen.getAllByText('Replacement reply')).toHaveLength(1);
    expect(fetch.mock.calls.filter(([, init]) => JSON.parse(String(init?.body)).cmd === 'edit_and_resend_message')).toHaveLength(1);
  });

  it('keeps normal reply phases quiet but reports reconnection and tool progress once', async () => {
    const session = makeSession('session-1', 'Demo');
    let resolveReply!: (response: Response) => void;
    const pendingReply = new Promise<Response>((resolve) => {
      resolveReply = resolve;
    });
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: [] })))
      .mockReturnValueOnce(pendingReply)
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: [
        { id: 'user-1', sessionId: session.id, role: 'user', content: 'stream this', createdAt: Date.now() },
        { id: 'assistant-1', sessionId: session.id, role: 'assistant', content: 'Done', createdAt: Date.now() },
      ] })));
    useSessionsStore.setState({
      sessions: [session],
      activeSessionId: session.id,
      activeSession: session,
    });

    render(<ChatArea workbenchOpen />);
    await userEvent.type(await screen.findByPlaceholderText('给 AngelBot 发消息…'), 'stream this');
    await userEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(screen.getByLabelText('运行控制')).toBeInTheDocument());

    const controls = within(screen.getByRole('group', { name: '运行控制' }));
    for (const phase of ['正在规划下一步', '正在生成回复', '正在整理结果']) {
      act(() => useMessagesStore.getState().setLiveStatus(phase));
      expect(screen.queryByText(phase)).not.toBeInTheDocument();
      expect(controls.queryByRole('status')).not.toBeInTheDocument();
    }
    act(() => useMessagesStore.getState().setLiveStatus('连接中断，正在自动重连…'));
    expect(controls.getByRole('status')).toHaveTextContent('自动重连');
    expect(useMessagesStore.getState().liveTurn?.label).toContain('自动重连');
    expect(controls.getByRole('button', { name: '停止运行' })).toBeEnabled();
    expect(controls.getByRole('button', { name: '暂停' })).toBeEnabled();
    expect(screen.getAllByRole('button', { name: '停止运行' })).toEqual([controls.getByRole('button', { name: '停止运行' })]);
    act(() => useMessagesStore.setState({
      liveStatus: '正在调用 read_file',
      liveToolSteps: { read: { callId: 'read', toolName: 'read_file', arguments: {}, status: 'running' } },
    }));
    expect(controls.getByRole('status')).toHaveTextContent('正在读取文件');
    expect(screen.queryByText('正在调用 read_file')).not.toBeInTheDocument();
    act(() => useMessagesStore.setState({
      liveBlocks: [{ kind: 'tool_call', index: 0, iterationId: 0, callId: 'read', toolName: 'read_file',
        arguments: { path: 'notes.md' }, status: 'running' }],
    }));
    expect(controls.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByText('读取文件')).toBeVisible();
    expect(useMessagesStore.getState().liveTurn).toMatchObject({
      sessionId: session.id, label: '正在读取文件', pending: false,
    });
    expect(screen.queryByTitle('停止生成 (Esc)')).not.toBeInTheDocument();

    resolveReply(new Response(JSON.stringify({
      ok: true,
      data: { id: 'assistant-1', sessionId: session.id, role: 'assistant', content: 'Done', createdAt: Date.now() },
    })));
    expect(await screen.findByText('Done')).toBeInTheDocument();
    expect(useMessagesStore.getState().liveTurn).toBeNull();
  });

  it.each(['needs_attention', 'provider_unavailable'])('continues the last interrupted task from its durable reply and preserves the composer draft (%s)', async (status) => {
    const session = makeSession('continue-task-session', 'Recovery');
    const request: Message = {
      id: 'original-task', sessionId: session.id, role: 'user', content: '生成并核对清单', createdAt: 1,
    };
    const interrupted: Message = {
      id: 'interrupted-task', sessionId: session.id, parentId: request.id, role: 'assistant',
      content: '连接中断。', createdAt: 2,
      toolCalls: [
        { id: 'read', name: 'read_file', arguments: '{"path":"reports/source.csv"}' },
        { id: 'write', name: 'write_file', arguments: '{"path":"reports/summary.csv","content":"private draft"}' },
        { id: 'unverified', name: 'edit_file', arguments: '{"path":"reports/unverified.csv"}' },
      ],
      toolResults: [
        { callId: 'read', toolName: 'read_file', success: true, output: 'source file contents' },
        { callId: 'write', toolName: 'write_file', success: true, output: '文件已写入', confirmationStatus: 'approved' },
        { callId: 'unverified', toolName: 'edit_file', success: true, output: '文件已修改',
          verification: { kind: 'file_exists', target: 'reports/unverified.csv', declaredExistence: true,
            actualExistence: false, source: 'work_dir', matched: false } },
      ],
      taskRun: { id: 'interrupted-task', goal: request.content, status, plan: ['read_file', 'write_file', 'edit_file'],
        confirmationState: 'none', resumable: true, stepCount: 3, completedStepCount: 2 },
      taskFacts: { goal: request.content, modifiedFiles: ['reports/summary.csv'] },
    };
    const completed: Message = {
      id: 'continued-task', sessionId: session.id, parentId: interrupted.id, role: 'assistant',
      content: '已读回核对清单。', createdAt: 3,
    };
    let history = [request, interrupted];
    const invocations: { cmd: string; args: any }[] = [];
    let complete!: (response: Response) => void;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { cmd, args } = JSON.parse(String(init?.body));
      invocations.push({ cmd, args });
      if (cmd === 'continue_agent_task') return new Promise<Response>((resolve) => { complete = resolve; });
      if (cmd === 'get_agent_run_events' && args.runId === interrupted.id) {
        return new Response(JSON.stringify({ ok: true, data: [{
          id: 'interruption', run_id: interrupted.id, session_id: session.id, sequence: 1,
          event_type: 'Error', payload: { type: 'Error', data: { code: 'LlmResponseInterrupted' } }, created_at: 2,
        }] }));
      }
      return new Response(JSON.stringify({ ok: true, data: cmd === 'get_messages' ? history : [] }));
    });
    useSessionsStore.setState({ sessions: [session], activeSessionId: session.id, activeSession: session });
    const user = userEvent.setup();
    const located = vi.fn();
    const openSettings = vi.fn();
    window.addEventListener('angelbot:locate-file', located);
    window.addEventListener('open-settings', openSettings);
    try {
      render(<ChatArea onToggleWorkbench={vi.fn()} />);
      const recovery = await screen.findByRole('region', { name: '任务恢复' });
      expect(within(recovery).getByText(/最近成功/)).toHaveTextContent('写入文件 · reports/summary.csv');
      expect(recovery).not.toHaveTextContent(/private draft|source file contents|reports\/unverified\.csv/);
      const input = screen.getByRole('textbox', { name: '消息输入' });
      await user.type(input, '保留这条草稿');
      await user.click(within(recovery).getByRole('button', { name: '检查模型连接' }));
      expect(openSettings).toHaveBeenCalledWith(expect.objectContaining({ detail: { page: 'api', connection: 'current' } }));
      expect(input).toHaveValue('保留这条草稿');
      expect(invocations.some(({ cmd }) => cmd === 'send_message' || cmd === 'continue_agent_task')).toBe(false);
      await user.click(within(recovery).getByRole('button', { name: 'reports/summary.csv' }));
      expect(located).toHaveBeenCalledWith(expect.objectContaining({ detail: { path: 'reports/summary.csv' } }));
      expect(within(recovery).queryByRole('button', { name: '用已有结果回答' })).not.toBeInTheDocument();
      await user.click(within(recovery).getByRole('button', { name: '继续任务' }));
      await screen.findByRole('group', { name: '运行控制' });
      await waitFor(() => expect(invocations.filter(({ cmd }) => cmd === 'continue_agent_task')).toHaveLength(1));
      expect(invocations.find(({ cmd }) => cmd === 'continue_agent_task')?.args.req).toMatchObject({
        sessionId: session.id, messageId: interrupted.id,
      });
      expect(invocations.find(({ cmd }) => cmd === 'continue_agent_task')?.args.req).not.toHaveProperty('resultsOnly');
      history = [request, interrupted, completed];
      await act(async () => complete(new Response(JSON.stringify({ ok: true, data: completed }))));
      expect(await screen.findByText(completed.content)).toBeInTheDocument();
      expect(screen.getByText(interrupted.content)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '继续任务' })).not.toBeInTheDocument();
      expect(invocations.some(({ cmd }) => cmd === 'send_message')).toBe(false);
      expect(input).toHaveValue('保留这条草稿');
    } finally {
      window.removeEventListener('angelbot:locate-file', located);
      window.removeEventListener('open-settings', openSettings);
    }
  });

  it('shows the model connection action after approval without delaying the saved recovery receipt', async () => {
    const session = makeSession('approval-model-recovery', 'Recovery');
    const tool = { id: 'write', name: 'write_file', arguments: '{"path":"report.csv","content":"draft"}' };
    const pending: Message = {
      id: 'pending-write', sessionId: session.id, role: 'assistant', content: '确认写入', createdAt: 1,
      toolCalls: [tool],
      toolResults: [{ callId: tool.id, toolName: tool.name, success: false, output: 'Confirmation required',
        confirmationRequired: true, confirmationStatus: 'pending' }],
    };
    const receipt = { callId: tool.id, toolName: tool.name, success: true, output: '文件已写入', confirmationStatus: 'approved' };
    const interrupted: Message = {
      id: 'failed-followup', parentId: pending.id, sessionId: session.id, role: 'assistant', content: '模型连接中断。', createdAt: 2,
      toolCalls: [tool], toolResults: [receipt],
      taskRun: { id: 'failed-followup', goal: '生成报告', status: 'needs_attention', plan: [tool.name],
        confirmationState: 'none', resumable: true, stepCount: 2, completedStepCount: 1 },
    };
    let history = [pending];
    let finishJournal!: (response: Response) => void;
    const calls: string[] = [];
    const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { cmd, args } = JSON.parse(String(init?.body));
      calls.push(cmd);
      if (cmd === 'get_messages') return ok(history);
      if (cmd === 'resolve_agent_confirmation') {
        history = [{ ...pending, toolResults: [receipt] }, interrupted];
        return ok(receipt);
      }
      if (cmd === 'get_agent_run_events' && args.runId === interrupted.id) {
        return new Promise<Response>((resolve) => { finishJournal = resolve; });
      }
      return ok([]);
    });
    useSessionsStore.setState({ sessions: [session], activeSessionId: session.id, activeSession: session });
    render(<ChatArea />);
    await userEvent.click(await screen.findByRole('button', { name: /^允许(?:一次)?$/ }));
    const recovery = await screen.findByRole('region', { name: '任务恢复' });
    expect(within(recovery).getByText(/最近成功/)).toHaveTextContent('写入文件 · report.csv');
    expect(within(recovery).getByRole('button', { name: '继续任务' })).toBeEnabled();
    expect(within(recovery).queryByRole('button', { name: '检查模型连接' })).not.toBeInTheDocument();
    await act(async () => finishJournal(ok([{
      id: 'model-error', run_id: interrupted.id, session_id: session.id, sequence: 1,
      event_type: 'Error', payload: { type: 'Error', data: { code: 'LlmTransportError' } }, created_at: 2,
    }])));
    expect(await within(recovery).findByRole('button', { name: '检查模型连接' })).toBeEnabled();
    expect(calls.filter((cmd) => cmd === 'resolve_agent_confirmation')).toHaveLength(1);
    expect(calls).not.toContain('continue_agent_task');
  });

  it.each(['approved', 'rejected', 'unknown', 'later unknown', 'unverified', 'file edit', 'separate request'] as const)(
    'only links the immediately approved write after a model failure (%s)', async (result) => {
      const session = makeSession('approval-receipt', 'Recovery');
      const request: Message = { id: 'request', sessionId: session.id, role: 'user', content: '先写清单，再核对明细。', createdAt: 1 };
      const name = result === 'file edit' ? 'edit_file' : 'write_file';
      const approved: Message = {
        id: 'approved', sessionId: session.id, parentId: request.id, role: 'assistant', content: '', createdAt: 2,
        taskRun: { id: 'approved', goal: request.content, status: 'continue_suggested', plan: [],
          confirmationState: 'approved', resumable: true, stepCount: 1, completedStepCount: 1 },
        toolCalls: [{ id: 'write', name, arguments: '{"path":"reports/first.csv","content":"internal content"}' }],
        toolResults: [{ callId: 'write', toolName: name, success: result !== 'unknown',
          output: result === 'unknown' ? 'Error: {"code":"RESULT_UNKNOWN"}' : '已写入',
          confirmationStatus: result === 'rejected' ? 'rejected' : 'approved',
          ...(result === 'unverified' ? { verification: { kind: 'file_exists', target: 'reports/first.csv',
            declaredExistence: true, actualExistence: false, source: 'work_dir', matched: false } } : {}) }],
      };
      const failure: Message = {
        id: 'failed', parentId: approved.id, sessionId: session.id, role: 'assistant', content: '模型请求未能完成。', createdAt: 4,
        taskRun: { id: 'failed', goal: request.content, status: 'needs_attention', plan: [],
          confirmationState: 'none', resumable: true, stepCount: 0, completedStepCount: 0 },
        modelRequestFailed: true,
        ...(result === 'later unknown' ? { toolResults: [{ callId: 'write', toolName: name, success: false,
          output: 'Error: {"code":"RESULT_UNKNOWN"}' }] } : {}),
      };
      const laterRequest: Message[] = result === 'separate request'
        ? [{ ...request, id: 'different-request', content: '改为核对别的文件。', createdAt: 3 }] : [];
      vi.spyOn(messageCommands, 'getMessages').mockResolvedValue([request, approved, ...laterRequest, failure]);
      useSessionsStore.setState({ activeSessionId: session.id, activeSession: session, sessions: [session] });
      const locate = vi.fn();
      window.addEventListener('angelbot:locate-file', locate);
      try {
        render(<ChatArea onToggleWorkbench={vi.fn()} />);
        const recovery = await screen.findByRole('region', { name: '任务恢复' });
        const label = '在工作台中定位 reports/first.csv';
        if (result === 'approved') {
          expect(recovery).toHaveTextContent('中断前已写入');
          await userEvent.click(within(recovery).getByRole('button', { name: label }));
          expect(locate).toHaveBeenCalledWith(expect.objectContaining({ detail: { path: 'reports/first.csv' } }));
        } else {
          expect(within(recovery).queryByRole('button', { name: label })).not.toBeInTheDocument();
          expect(recovery).not.toHaveTextContent('reports/first.csv');
        }
        if (result === 'later unknown') expect(recovery).toHaveTextContent('结果待核对');
        expect(recovery).not.toHaveTextContent('internal content');
      } finally { window.removeEventListener('angelbot:locate-file', locate); }
    },
  );

  it('uses the final receipt for recovery after reopening a conversation with a replayed unknown result', async () => {
    const session = makeSession('reopened-result-recovery', 'Recovery');
    const task: Message = {
      id: 'interrupted-after-write', sessionId: session.id, role: 'assistant', createdAt: 1,
      content: '模型在写入后中断。',
      toolCalls: [{ id: 'write', name: 'write_file', arguments: '{"path":"summary.txt"}' }],
      toolResults: [
        { callId: 'write', toolName: 'write_file', success: false, confirmationStatus: 'approved',
          output: 'Error: {"code":"RESULT_UNKNOWN"}' },
        { callId: 'write', toolName: 'write_file', success: true, confirmationStatus: 'approved',
          output: '已确认写入 summary.txt' },
      ],
      taskRun: { id: 'interrupted-after-write', goal: '写入清单', status: 'provider_unavailable',
        plan: [], confirmationState: 'none', resumable: true, stepCount: 1, completedStepCount: 1 },
    };
    const completed: Message = {
      id: 'recovered-result', sessionId: session.id, parentId: task.id, role: 'assistant',
      content: '已核对清单。', createdAt: 2,
    };
    let saved = [task];
    const continueTask = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { cmd, args } = JSON.parse(String(init?.body));
      if (cmd === 'continue_agent_task') {
        continueTask(args.req);
        saved = [task, completed];
      }
      const data = cmd === 'get_messages' ? saved : cmd === 'continue_agent_task' ? completed : [];
      return new Response(JSON.stringify({ ok: true, data }));
    });
    useSessionsStore.setState({ sessions: [session], activeSessionId: session.id, activeSession: session });
    const view = render(<ChatArea />);
    await screen.findByRole('region', { name: '任务恢复' });
    view.unmount();
    render(<ChatArea />);
    const recovery = await screen.findByRole('region', { name: '任务恢复' });
    expect(recovery).toHaveTextContent('模型连接不可用');
    expect(recovery).toHaveTextContent('最近成功 · 写入文件 · summary.txt');
    expect(screen.queryByText('结果待核对')).not.toBeInTheDocument();
    await userEvent.click(within(recovery).getByRole('button', { name: '继续任务' }));
    expect(await screen.findByText(completed.content)).toBeInTheDocument();
    expect(continueTask).toHaveBeenCalledTimes(1);
    expect(continueTask).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: session.id, messageId: task.id,
    }));
    expect(screen.queryByRole('region', { name: '任务恢复' })).not.toBeInTheDocument();
  });

  function interruptedPage(id: string) {
    const session = makeSession(id, '周报');
    useSessionsStore.setState({ sessions: [session], activeSessionId: session.id, activeSession: session });
    const task: Message = {
      id: `interrupted-${id}`, sessionId: id, role: 'assistant', parentId: 'request', createdAt: 2,
      content: '上次运行中断，进度已保留。',
      taskRun: { id: `interrupted-${id}`, goal: '更新周报', status: 'needs_attention',
        plan: [], confirmationState: 'none', resumable: true, stepCount: 0, completedStepCount: 0 },
    };
    const request: Message = { id: 'request', sessionId: id, role: 'user', createdAt: 1, content: '更新周报' };
    const page = { ...fixturePage([request, task]), autoContinueMessageId: task.id };
    vi.mocked(messageCommands.getMessagePage).mockResolvedValue(page);
    return { task, page };
  }

  it('resumes the marked reply once after startup hydration, preserving the draft, current preferences and original request', async () => {
    const { page, task } = interruptedPage('cold-boot');
    useMessagesStore.getState().registerDraft(task.sessionId, { text: '下次再聊', revision: 1 });
    useSettingsStore.setState({ apiConfigLoaded: false });
    usePreferencesStore.setState({ memoryControlsBusy: true });
    const prefs = usePreferencesStore.getState().preferences;
    usePreferencesStore.setState({ preferences: { ...prefs, habits: { ...prefs.habits, useLongTermMemory: false } } });
    let complete!: (reply: Message) => void;
    const resume = vi.spyOn(messageCommands, 'continueAgentTask').mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    const send = vi.spyOn(messageCommands, 'sendMessage');
    render(<StrictMode><ChatArea /></StrictMode>);
    await screen.findByText('更新周报');
    expect(resume).not.toHaveBeenCalled();
    act(() => useSettingsStore.setState({ apiConfigLoaded: true }));
    expect(resume).not.toHaveBeenCalled();
    act(() => usePreferencesStore.setState({ memoryControlsBusy: false }));
    await screen.findByText('正在继续上次任务');
    act(() => useMessagesStore.getState().setLiveStatus('正在分析任务并规划下一步'));
    expect(screen.getByText('正在继续上次任务')).toBeVisible();
    expect(screen.getByRole('button', { name: '停止运行' })).toBeEnabled();
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({
      messageId: task.id, sessionId: task.sessionId, automatic: true,
      interaction: expect.objectContaining({ preferences: expect.objectContaining({ useLongTermMemory: false }) }),
    }));
    const completed: Message = { id: 'continued', sessionId: task.sessionId, role: 'assistant', parentId: task.id, createdAt: 3, content: '周报已更新。' };
    vi.mocked(messageCommands.getMessagePage).mockResolvedValue(fixturePage([...page.messages, completed]));
    await act(async () => complete(completed));
    await screen.findByText(completed.content);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(screen.getAllByRole('group', { name: '用户消息' })).toHaveLength(1);
    expect(screen.queryByRole('region', { name: '任务恢复' })).not.toBeInTheDocument();
    expect(screen.getByText('上次进度已保留')).toBeInTheDocument();
    expect(useMessagesStore.getState().input).toBe('下次再聊');
  });

  it.each(['switch', 'newer message'])('abandons startup when the event subscription is overtaken by a %s', async kind => {
    const original = useMessagesStore.getState().subscribeToAgentEvents;
    let connected!: () => void;
    const subscribe = vi.fn(() => new Promise<void>(resolve => { connected = resolve; }));
    useMessagesStore.setState({ subscribeToAgentEvents: subscribe });
    try {
      const { task } = interruptedPage(`switch-startup-${kind}`);
      const resume = vi.spyOn(messageCommands, 'continueAgentTask');
      render(<ChatArea />);
      await waitFor(() => expect(subscribe).toHaveBeenCalledWith(task.sessionId));
      if (kind === 'switch') {
        const other = makeSession('other', '另一个项目');
        vi.mocked(messageCommands.getMessagePage).mockResolvedValue(fixturePage([]));
        act(() => useSessionsStore.setState({ sessions: [other], activeSessionId: other.id, activeSession: other }));
      } else {
        act(() => useMessagesStore.getState().appendMessage({
          id: 'other', sessionId: task.sessionId, role: 'user', content: '先做别的', createdAt: 3,
        }));
      }
      await act(async () => connected());
      expect(resume).not.toHaveBeenCalled();
    } finally { useMessagesStore.setState({ subscribeToAgentEvents: original }); }
  });

  it('does not retry a failed startup continuation automatically when revisiting the chat', async () => {
    const { task } = interruptedPage('blocked-boot');
    const resume = vi.spyOn(messageCommands, 'continueAgentTask').mockRejectedValue(new Error('暂时无法继续'));
    const view = render(<ChatArea />);
    await screen.findByText(/暂时无法继续/);
    view.unmount();
    render(<ChatArea />);
    await userEvent.click(await screen.findByRole('button', { name: '继续任务' }));
    await screen.findByText(/暂时无法继续/);
    expect(resume.mock.calls.map(([input]) => [input.messageId, input.automatic])).toEqual([[task.id, true], [task.id, undefined]]);
  });

  it.each(['stale', 'unknown', 'stopped', 'pending', 'unmarked'])('does not auto-resume a %s reply', async kind => {
    const { task, page } = interruptedPage(kind);
    if (kind === 'stale') page.messages.push({ id: 'other', sessionId: kind, role: 'user', content: '另一件事', createdAt: 3 });
    if (kind === 'unknown') task.toolResults = [{ callId: 'call', toolName: 'write_file', success: false, output: 'Error: {"code":"RESULT_UNKNOWN"}' }];
    if (kind === 'stopped') task.taskRun!.status = 'stopped';
    if (kind === 'pending') task.taskRun!.confirmationState = 'pending';
    if (kind === 'unmarked') vi.mocked(messageCommands.getMessagePage).mockResolvedValue(fixturePage(page.messages));
    const resume = vi.spyOn(messageCommands, 'continueAgentTask');
    render(<ChatArea />);
    await screen.findByText('更新周报');
    expect(resume).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps the current task action reachable while reading history (result needs review: %s)', async (unknown) => {
    const session = makeSession('recovery-navigation', 'Recovery');
    const older = Array.from({ length: 100 }, (_, index): Message => ({
      id: `recovery-history-${index}`, sessionId: session.id, role: 'user',
      content: `历史消息 ${index}`, createdAt: index,
    }));
    const task: Message = {
      id: 'recoverable-latest', sessionId: session.id, role: 'assistant', content: '模型暂时不可用。', createdAt: 101,
      taskRun: { id: 'recoverable-latest', goal: '读取记录', status: 'provider_unavailable',
        plan: [], confirmationState: 'none', resumable: true, stepCount: 2, completedStepCount: 1 },
      ...(unknown ? {
        toolCalls: [{ id: 'write', name: 'write_file', arguments: '{"path":"summary.txt"}' }],
        toolResults: [{ callId: 'write', toolName: 'write_file', success: false,
          output: 'Error: {"code":"RESULT_UNKNOWN"}' }],
      } : {}),
    };
    const cardName = unknown ? '核对操作结果' : '任务恢复';
    const openCard = unknown ? '查看待核对结果' : '查看任务恢复';
    const onOpenWorkbenchView = vi.fn();
    vi.spyOn(messageCommands, 'getMessages').mockResolvedValue([...older, task]);
    const changeVisibility = vi.fn<(entries: Partial<IntersectionObserverEntry>[]) => void>();
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: typeof changeVisibility) { changeVisibility.mockImplementation(callback); }
      observe() {}
      disconnect() {}
    });
    useSessionsStore.setState({ sessions: [session], activeSessionId: session.id, activeSession: session });
    try {
      const view = render(<ChatArea onOpenWorkbenchView={onOpenWorkbenchView} />);
      const recovery = await screen.findByRole('region', { name: cardName });
      expect(screen.queryByRole('button', { name: openCard })).not.toBeInTheDocument();
      act(() => changeVisibility([{ target: recovery, isIntersecting: false }]));
      await userEvent.click(screen.getByRole('button', { name: openCard }));
      expect(recovery).toHaveFocus();
      act(() => changeVisibility([{ target: recovery, isIntersecting: true }]));
      expect(screen.queryByRole('button', { name: openCard })).not.toBeInTheDocument();

      view.rerender(<ChatArea onOpenWorkbenchView={onOpenWorkbenchView}
        replyTarget={{ sessionId: session.id, workspaceId: 'project', messageId: older[1].id }} />);
      await screen.findByText(older[1].content);
      expect(screen.queryByRole('region', { name: cardName })).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: openCard }));
      const restored = await screen.findByRole('region', { name: cardName });
      expect(restored).toHaveFocus();
      expect(within(restored).getByRole('button', { name: unknown ? '核对目标文件' : '继续任务' })).toBeEnabled();
      expect(vi.mocked(fetch).mock.calls.some(([, init]) => /continue_agent_task|send_message/.test(String(init?.body)))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['Error: {"code":"RESULT_UNKNOWN","message":"Inspect the target"}', true],
    ['The command printed the literal RESULT_UNKNOWN and exited with an error', false],
  ])('offers continuation only for known results (%s)', async (output, unknown) => {
    const session = makeSession('unknown-task-session', 'Recovery');
    const reply: Message = {
      id: 'unknown-task', sessionId: session.id, role: 'assistant', content: '连接在操作后中断。', createdAt: 1,
      toolCalls: [{ id: 'action', name: 'write_file', arguments: '{"path":"report.csv"}' }],
      toolResults: [
        { callId: 'read', toolName: 'read_file', success: true, output: 'source file contents' },
        { callId: 'action', toolName: 'write_file', success: false, output },
      ],
      taskRun: { id: 'unknown-task', goal: '生成报表', status: 'needs_attention', plan: ['write_file'],
        confirmationState: 'none', resumable: true, stepCount: 1, completedStepCount: 0 },
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { cmd } = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ ok: true, data: cmd === 'get_messages' ? [reply] : [] }));
    });
    useSessionsStore.setState({ sessions: [session], activeSessionId: session.id, activeSession: session });
    const openWorkbenchView = vi.fn();
    const located = vi.fn();
    window.addEventListener('angelbot:locate-file', located, { once: true });
    render(<ChatArea onOpenWorkbenchView={openWorkbenchView} />);
    const recovery = await screen.findByRole('region', { name: unknown ? '核对操作结果' : '任务恢复' });
    expect(within(recovery).getByText(unknown ? '结果待核对' : '任务未完成')).toBeInTheDocument();
    if (unknown) {
      expect(recovery).toHaveTextContent('report.csv');
      expect(within(recovery).queryByText(/最近成功/)).not.toBeInTheDocument();
      await userEvent.click(within(recovery).getByRole('button', { name: '核对目标文件' }));
      expect(located).toHaveBeenCalledWith(expect.objectContaining({ detail: { path: 'report.csv' } }));
      expect(openWorkbenchView).not.toHaveBeenCalled();
    } else {
      expect(within(recovery).getByText(/最近成功/)).toHaveTextContent('读取文件');
    }
    window.removeEventListener('angelbot:locate-file', located);
    expect(within(recovery).queryByRole('button', { name: '检查模型连接' })).not.toBeInTheDocument();
    const button = within(recovery).queryByRole('button', { name: '继续任务' });
    if (unknown) expect(button).not.toBeInTheDocument();
    else expect(button).toBeEnabled();
  });

  it.each([
    { reasons: [undefined], detail: '工作区文件可能已改动' },
    { reasons: ['命令执行超时\n（5 秒）'], detail: '命令执行超时 （5 秒）' },
    { reasons: ['先前原因', '另一个命令的原因'], detail: '工作区文件可能已改动' },
  ])('returns to an earlier result and opens workspace files without running the command again ($detail)', async ({ reasons, detail }) => {
    const session = makeSession('return-review-session', 'Review');
    const reply: Message = {
      id: 'return-review-message', sessionId: session.id, role: 'assistant', content: '归档操作已发出。', createdAt: 2,
      toolCalls: reasons.map((_, i) => ({ id: 'archive-' + i, name: 'run_project_command', arguments: '{"command":"python","args":["archive.py"]}' })),
      toolResults: reasons.map((message, i) => ({ callId: 'archive-' + i, toolName: 'run_project_command', success: false,
        output: 'Error: ' + JSON.stringify({ code: 'RESULT_UNKNOWN', message }) })),
      taskRun: { id: 'return-review-message', goal: '归档资料', status: 'needs_attention', plan: [],
        confirmationState: 'none', resumable: false, stepCount: 1, completedStepCount: 0 },
    };
    const otherReply: Message = { id: 'other-reply', sessionId: session.id, role: 'assistant', content: '日程已整理。', createdAt: 3,
      taskRun: { ...reply.taskRun!, id: 'other-reply', status: 'completed', goal: '整理日程' } };
    const commands: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { cmd } = JSON.parse(String(init?.body));
      commands.push(cmd);
      return new Response(JSON.stringify({ ok: true, data: cmd === 'get_messages' ? [reply, otherReply] : [] }));
    });
    useSessionsStore.setState({ sessions: [session], activeSessionId: session.id, activeSession: session });
    const open = vi.fn();
    render(<ChatArea onOpenWorkbenchView={open} />);
    await userEvent.click(await screen.findByRole('button', { name: '查看待核对结果' }));
    const review = screen.getByRole('region', { name: '核对操作结果' });
    expect(review).toHaveTextContent(detail);
    if (reasons.length > 1) expect(review).not.toHaveTextContent('另一个命令的原因');
    await userEvent.click(within(review).getByRole('button', { name: '查看工作区文件' }));
    expect(open).toHaveBeenCalledWith('files');
    expect(screen.queryByText('run_project_command')).not.toBeInTheDocument();
    expect(commands).not.toContain('continue_agent_task');
    expect(commands).not.toContain('resolve_agent_confirmation');
  });

  it('dispatches one queued follow-up per successful turn and preserves the rest after stopping', async () => {
    const session = makeSession('queue-session', 'Queue');
    let saved: queueCommands.QueuedFollowUp[] = [];
    vi.mocked(queueCommands.composerQueue).mockImplementation(async (sessionId, action) => {
      expect(sessionId).toBe(session.id);
      if (action.kind === 'add') saved.push({ id: action.id, text: action.text });
      if (action.kind === 'claim') saved = saved.map((item) => item.id === action.id ? { ...item, unconfirmed: true } : item);
      if (action.kind === 'edit') saved = saved.map((item) => item.id === action.id ? { ...item, text: action.text } : item);
      if (action.kind === 'remove') saved = saved.filter(item => item.id !== action.id);
      return structuredClone(saved);
    });
    const sends: { text: string; complete: (response: Response) => void }[] = [];
    let finishInterrupt!: (response: Response) => void;
    const stopping = new Promise<Response>((resolve) => { finishInterrupt = resolve; });
    const interruptRequested = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { cmd, args } = JSON.parse(String(init?.body));
      if (cmd === 'send_message') {
        expect(args.req.sessionId).toBe(session.id);
        if (sends.length > 0) {
          expect(saved[0]).toEqual({ id: args.req.clientMessageId, text: args.req.content, unconfirmed: true });
          saved = saved.slice(1); // The committed user row consumes this exact ID.
        }
        return new Promise<Response>((complete) => sends.push({ text: args.req.content, complete }));
      }
      if (cmd === 'interrupt_agent') {
        interruptRequested(args.sessionId);
        return stopping;
      }
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    useSessionsStore.setState({ sessions: [session], activeSessionId: session.id, activeSession: session });
    const user = userEvent.setup();
    const view = render(<ChatArea />);
    const input = await screen.findByRole('textbox', { name: '消息输入' });
    await user.type(input, 'initial{Enter}');
    await screen.findByRole('group', { name: '运行控制' });
    await user.type(input, '配置联网搜索 tavily dummy-value{Enter}');
    expect(await screen.findByText(/联网搜索凭据请在当前任务结束后直接发送/)).toBeInTheDocument();
    expect(input).toHaveValue('配置联网搜索 tavily dummy-value');
    expect(saved).toHaveLength(0);
    await user.clear(input);
    await user.type(input, 'first queued{Enter}second queued{Shift>}{Enter}{/Shift}keep this line{Enter}retained draft');
    const queue = screen.getByRole('region', { name: '待发送队列' });
    const manage = within(queue).getByRole('button', { name: /待发 2 条.*first queued/ });
    expect(within(queue).queryByText('second queued keep this line')).not.toBeInTheDocument();
    await user.click(manage);
    const panel = screen.getByRole('dialog', { name: '待发消息' });
    expect(within(panel).getByText('second queued keep this line')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: '待发消息' })).not.toBeInTheDocument();
    expect(manage).toHaveFocus();
    expect(sends.map((item) => item.text)).toEqual(['initial']);

    const reply = (id: string) => new Response(JSON.stringify({
      ok: true, data: { id, sessionId: session.id, role: 'assistant', content: 'Done', createdAt: Date.now() },
    }));
    await act(async () => sends[0].complete(reply('initial-reply')));
    await waitFor(() => expect(sends.map((item) => item.text)).toEqual(['initial', 'first queued']));
    act(() => useSettingsStore.setState(state => ({ activeApiConfig: { ...state.activeApiConfig, hasApiKey: false } })));
    expect(screen.queryByRole('button', { name: '连接模型' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '停止运行' }));
    expect(await screen.findByText('正在停止…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '停止运行' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '停止运行' }));
    expect(interruptRequested).toHaveBeenCalledTimes(1);
    expect(interruptRequested).toHaveBeenCalledWith(session.id);
    await act(async () => sends[1].complete(reply('follow-up-reply')));
    expect(screen.getByText('正在停止…')).toBeInTheDocument();
    expect(within(queue).getByRole('button', { name: '发送下一条' })).toBeDisabled();
    await user.type(input, '{Enter}');
    expect(sends).toHaveLength(2);
    expect(within(queue).queryByText('first queued')).not.toBeInTheDocument();
    expect(within(queue).getByRole('button', { name: /待发 1 条.*second queued keep this line/ })).toBeInTheDocument();
    expect(input).toHaveValue('retained draft');
    view.unmount();
    useMessagesStore.setState({ queuedFollowUps: {} });
    render(<ChatArea />);
    expect(await screen.findByText('正在停止…')).toBeInTheDocument();
    const restoredQueue = await screen.findByRole('region', { name: '待发送队列' });
    expect(within(restoredQueue).getByRole('button', { name: '发送下一条' })).toBeDisabled();
    await act(async () => finishInterrupt(new Response(JSON.stringify({ ok: true, data: null }))));
    expect(screen.queryByText('正在停止…')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '连接模型' })).toBeVisible();
    expect(within(restoredQueue).getByRole('button', { name: '发送下一条' })).toBeEnabled();
    expect(screen.getByRole('textbox', { name: '消息输入' })).toHaveValue('retained draft');
    await user.click(within(restoredQueue).getByRole('button', { name: /待发 1 条/ }));
    const restoredPanel = screen.getByRole('dialog', { name: '待发消息' });
    await user.click(within(restoredPanel).getByRole('button', { name: '编辑第 1 条待发消息' }));
    const editor = within(restoredPanel).getByRole('textbox', { name: '待发消息内容' });
    expect(editor).toHaveValue('second queued\nkeep this line');
    await user.type(editor, '{End} after reopen');
    await user.click(within(restoredPanel).getByRole('button', { name: '保存' }));
    expect(await within(restoredPanel).findByText('second queued keep this line after reopen')).toBeInTheDocument();
    expect(saved[0].text).toBe('second queued\nkeep this line after reopen');
    await user.click(within(restoredPanel).getByRole('button', { name: '编辑第 1 条待发消息' }));
    const secondEdit = within(restoredPanel).getByRole('textbox', { name: '待发消息内容' });
    await user.clear(secondEdit);
    await user.type(secondEdit, '设置 Web Search exa dummy-value');
    await user.click(within(restoredPanel).getByRole('button', { name: '保存' }));
    expect(within(restoredPanel).getByRole('alert')).toHaveTextContent('未能更新待发队列');
    expect(secondEdit).toHaveValue('设置 Web Search exa dummy-value');
    expect(saved[0].text).toBe('second queued\nkeep this line after reopen');
    await user.click(within(restoredPanel).getByRole('button', { name: '取消' }));
    await user.click(within(restoredPanel).getByRole('button', { name: '移除第 1 条待发消息' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: '待发送队列' })).toBeNull());
    await user.click(within(restoredPanel).getByRole('button', { name: '关闭' }));
    expect(screen.getByRole('textbox', { name: '消息输入' })).toHaveFocus();
    expect(saved).toEqual([]);
    expect(sends).toHaveLength(2);
  });

  it('restores an unconfirmed send without dispatching it again', async () => {
    const session = makeSession('uncertain-send', 'Queue');
    useSessionsStore.setState({ sessions: [session], activeSessionId: session.id, activeSession: session });
    const queue = vi.mocked(queueCommands.composerQueue).mockResolvedValue([{ id: 'unsure', text: '整理账单', unconfirmed: true }]);
    render(<ChatArea />);
    const restored = await screen.findByRole('region', { name: '待发送队列' });
    expect(restored).toHaveTextContent('送达待核对');
    expect(within(restored).getByRole('button', { name: '发送下一条' })).toBeDisabled();
    expect(queue.mock.calls.every(([,action]) => action.kind === 'read')).toBe(true);
    expect(vi.mocked(fetch).mock.calls.some(([,init]) => JSON.parse(String(init?.body)).cmd === 'send_message')).toBe(false);
  });

  it('fences late pause responses across sessions and stopped foreground runs', async () => {
    const first = makeSession('pause-A', 'First');
    const second = makeSession('pause-B', 'Second');
    const running: { sessionId: string; complete: (response: Response) => void }[] = [];
    let finishFirst!: (response: Response) => void;
    let finishSecond!: (response: Response) => void;
    const firstPause = new Promise<Response>((resolve) => { finishFirst = resolve; });
    const secondPause = new Promise<Response>((resolve) => { finishSecond = resolve; });
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { cmd, args } = JSON.parse(String(init?.body));
      if (cmd === 'send_message') return new Promise<Response>((complete) => { running.push({ sessionId: args.req.sessionId, complete }); });
      if (cmd === 'pause_agent') return args.sessionId === first.id ? firstPause : secondPause;
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    useSessionsStore.setState({ sessions: [first, second], activeSessionId: first.id, activeSession: first });
    render(<ChatArea />);
    const send = async (text: string) => {
      await waitFor(() => expect(screen.getByPlaceholderText('给 AngelBot 发消息…')).toBeEnabled());
      await userEvent.type(screen.getByPlaceholderText('给 AngelBot 发消息…'), text);
      await waitFor(() => expect(screen.getByRole('button', { name: '发送' })).toBeEnabled());
      await userEvent.click(screen.getByRole('button', { name: '发送' }));
      await screen.findByLabelText('运行控制');
    };
    try {
      await send('Task A');
      await userEvent.click(screen.getByRole('button', { name: '暂停' }));
      act(() => useSessionsStore.setState({ activeSessionId: second.id, activeSession: second }));
      await send('Task B');
      await userEvent.click(screen.getByRole('button', { name: '暂停' }));
      await act(async () => finishFirst(new Response(JSON.stringify({ ok: true, data: null }))));
      expect(screen.getByRole('button', { name: '暂停' })).toBeDisabled();
      expect(screen.queryByText('已暂停')).not.toBeInTheDocument();
      await userEvent.click(within(screen.getByLabelText('运行控制')).getByRole('button', { name: '停止运行' }));
      // Main's stopped request settles before the composer admits a new run;
      // the independently delayed pause acknowledgement remains in flight.
      await act(async () => running[1].complete(new Response(JSON.stringify({ ok: true, data: {
        id: 'stopped-B', sessionId: second.id, role: 'assistant', content: 'Stopped', createdAt: 1,
      } }))));
      await send('New B run');
      await act(async () => finishSecond(new Response(JSON.stringify({ ok: true, data: null }))));
      expect(screen.getByRole('button', { name: '暂停' })).toBeEnabled();
      expect(screen.queryByText('已暂停')).not.toBeInTheDocument();
      expect(fetch.mock.calls.filter(([, init]) => JSON.parse(String(init?.body)).cmd === 'pause_agent')).toHaveLength(2);
    } finally {
      finishFirst(new Response(JSON.stringify({ ok: true, data: null })));
      finishSecond(new Response(JSON.stringify({ ok: true, data: null })));
      for (const [index, run] of running.entries()) await act(async () => run.complete(new Response(JSON.stringify({
        ok: true, data: { id: `pause-reply-${index}`, sessionId: run.sessionId, role: 'assistant', content: 'Done', createdAt: 1 },
      }))));
    }
  });

  it('guards in-flight pause controls and shows safe pause or resume failures', async () => {
    const session = makeSession('pause-failure', 'Demo');
    let finishReply!: (response: Response) => void;
    let finishPause!: (response: Response) => void;
    const pendingReply = new Promise<Response>((resolve) => { finishReply = resolve; });
    const pendingPause = new Promise<Response>((resolve) => { finishPause = resolve; });
    let pauses = 0;
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { cmd } = JSON.parse(String(init?.body));
      if (cmd === 'send_message') return pendingReply;
      if (cmd === 'pause_agent') return ++pauses === 1 ? pendingPause : new Response(JSON.stringify({ ok: true, data: null }));
      if (cmd === 'resume_agent') return new Response(JSON.stringify({ ok: false, error: 'PRIVATE_RESUME_DIAGNOSTIC' }));
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    useSessionsStore.setState({ sessions: [session], activeSessionId: session.id, activeSession: session });
    render(<ChatArea />);
    await userEvent.type(screen.getByPlaceholderText('给 AngelBot 发消息…'), 'Run a task');
    await userEvent.click(screen.getByRole('button', { name: '发送' }));
    await screen.findByLabelText('运行控制');
    try {
      const button = screen.getByRole('button', { name: '暂停' });
      act(() => { fireEvent.click(button); fireEvent.click(button); });
      expect(pauses).toBe(1);
      expect(button).toBeDisabled();
      const controls = within(screen.getByRole('group', { name: '运行控制' }));
      expect(controls.getByRole('status')).toHaveTextContent('正在请求暂停');
      expect(controls.getByRole('button', { name: '停止运行' })).toBeEnabled();
      await act(async () => finishPause(new Response(JSON.stringify({ ok: false, error: 'PRIVATE_PAUSE_DIAGNOSTIC' }))));
      expect(await screen.findByRole('alert')).toHaveTextContent('未能确认暂停');
      expect(controls.getByRole('status')).toHaveTextContent('运行状态未确认');
      expect(screen.queryByText(/PRIVATE_/)).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: '暂停' }));
      const resume = await controls.findByRole('button', { name: '继续运行' });
      expect(resume).toBe(button);
      expect(controls.getByRole('status')).toHaveTextContent('已暂停');
      await userEvent.click(resume);
      expect(await screen.findByRole('alert')).toHaveTextContent('未能确认继续运行');
      expect(screen.queryByText(/PRIVATE_/)).not.toBeInTheDocument();
      expect(fetch.mock.calls.filter(([, init]) => JSON.parse(String(init?.body)).cmd === 'resume_agent')).toHaveLength(1);
    } finally {
      finishPause(new Response(JSON.stringify({ ok: true, data: null })));
      await act(async () => finishReply(new Response(JSON.stringify({ ok: true, data: {
        id: 'pause-finished', sessionId: session.id, role: 'assistant', content: 'Done', createdAt: 1,
      } }))));
    }
  });

  it.each(['field', 'image'])('renders one $0 approval and preflight when persisted and live views share a pending call', async (operation) => {
    const isImage = operation === 'image';
    const toolName = isImage ? 'observe_trusted_app_window' : 'set_trusted_app_text';
    const toolArguments = isImage ? { mode: 'image', app_id: 'forged-app' } : { text: 'model text' };
    const session = makeSession('session-1', 'Demo');
    let resolveReply!: (response: Response) => void;
    const pendingReply = new Promise<Response>((resolve) => { resolveReply = resolve; });
    let preflights = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd } = JSON.parse(String(init?.body ?? '{}')) as { cmd?: string };
      if (cmd === 'send_message') return pendingReply;
      if (cmd === 'preflight_pending_desktop_action') {
        preflights += 1;
        return new Response(JSON.stringify({ ok: true, data: {
          previewId: 'one-preview', operation, appDisplayName: '记事本',
          executableName: 'notepad.exe', windowTitle: isImage ? null : '工作记录', controlName: isImage ? null : '正文',
          text: isImage ? null : '后端预检的内容', expiresAt: Date.now() + 60_000,
        } }));
      }
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    useSessionsStore.setState({ sessions: [session], activeSessionId: session.id, activeSession: session });

    render(<ChatArea />);
    await userEvent.type(await screen.findByPlaceholderText('给 AngelBot 发消息…'), '填写一个输入框');
    await userEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(screen.getByLabelText('运行控制')).toBeInTheDocument());
    const assistant = useMessagesStore.getState().messages.find((message) => message.role === 'assistant');
    expect(assistant).toBeDefined();
    act(() => useMessagesStore.setState((state) => ({
      messages: state.messages.map((message) => message.id === assistant!.id ? {
        ...message,
        toolCalls: [{ id: 'field-call', name: toolName, arguments: JSON.stringify(toolArguments) }],
        toolResults: [{
          callId: 'field-call', toolName, success: false,
          output: 'Confirmation required', confirmationRequired: true, confirmationStatus: 'pending',
        }],
      } : message),
      liveBlocks: [{
        kind: 'tool_call', index: 0, iterationId: 0, status: 'needs_approval',
        callId: 'field-call', toolName, arguments: toolArguments,
      }],
      liveMessageId: assistant!.id,
    })));

    expect(await screen.findByText(isImage ? /已核对授权应用：记事本（notepad.exe）/ : '后端预检的内容')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: isImage ? '允许发送图像一次' : '允许' })).toHaveLength(1);
    expect(preflights).toBe(1);
    expect(screen.queryByText('model text')).not.toBeInTheDocument();
    expect(screen.queryByText('forged-app')).not.toBeInTheDocument();

    resolveReply(new Response(JSON.stringify({ ok: true, data: {
      id: assistant!.id, sessionId: session.id, role: 'assistant', content: '已结束', createdAt: Date.now(),
    } })));
    await waitFor(() => expect(screen.queryByLabelText('运行控制')).not.toBeInTheDocument());
  });

  it('renders markdown content', async () => {
    const messages: Message[] = [{
      id: 'msg-1',
      sessionId: 'session-1',
      role: 'assistant',
      content: '```python\nprint("hello")\n```',
      createdAt: Date.now(),
    }];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd } = JSON.parse(String(init?.body ?? '{}')) as { cmd?: string };
      return new Response(JSON.stringify({
        ok: true,
        data: cmd === 'get_messages' ? messages : [],
      }));
    });
    useSessionsStore.setState({
      sessions: [],
      activeSessionId: 'session-1',
      activeSession: makeSession('session-1', 'Demo'),
    });
    render(<ChatArea />);
    expect(await screen.findByText(/hello/)).toBeDefined();
  });

  it('renders streaming markdown from each incoming delta before the reply completes', async () => {
    const session = makeSession('session-1', 'Demo');
    let resolveReply!: (response: Response) => void;
    const pendingReply = new Promise<Response>((resolve) => {
      resolveReply = resolve;
    });
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: [] })))
      .mockReturnValueOnce(pendingReply)
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: [
        { id: 'user-1', sessionId: session.id, role: 'user', content: 'stream this', createdAt: Date.now() },
        { id: 'assistant-1', sessionId: session.id, role: 'assistant', content: 'Done', createdAt: Date.now() },
      ] })));
    useSessionsStore.setState({
      sessions: [session],
      activeSessionId: session.id,
      activeSession: session,
    });

    render(<ChatArea />);
    await userEvent.type(screen.getByPlaceholderText('给 AngelBot 发消息…'), 'stream this');
    await userEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => expect(useMessagesStore.getState().messages).toHaveLength(2));
    expect(screen.queryByRole('button', { name: '复制' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '保存回复…' })).not.toBeInTheDocument();
    act(() => useMessagesStore.getState().updateStreamingText('# Streaming title'));

    expect(await screen.findByRole('heading', { name: 'Streaming title' })).toBeInTheDocument();

    act(() => useMessagesStore.getState().updateStreamingText('# Streaming title\n\n**Second delta**'));
    expect(await screen.findByText('Second delta')).toHaveProperty('tagName', 'STRONG');
    expect(screen.getByLabelText('运行控制')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '复制' })).not.toBeInTheDocument();

    resolveReply(new Response(JSON.stringify({
      ok: true,
      data: { id: 'assistant-1', sessionId: session.id, role: 'assistant', content: 'Done', createdAt: Date.now() },
    })));
    expect(await screen.findByText('Done')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '复制' })).toBeVisible();
    expect(screen.getByRole('button', { name: '保存回复…' })).toBeVisible();
  });

  it.each([
    ['old_string 在文件中未找到', '没找到原文，这处未改', '重读最新文件'],
    ['old_string 匹配多处，未修改', '原文出现多次，这处未改', '告诉我改哪一处'],
  ])('explains a refused partial edit and keeps the raw output available: %s', async (reason, title, hint) => {
    const user = userEvent.setup();
    const error = `Confirmation could not complete 'edit_file': Error: ${reason}`;
    useSessionsStore.setState({ activeSessionId: 'session-1', activeSession: makeSession('session-1', 'Demo') });
    const messages: Message[] = [{
      id: 'stale', sessionId: 'session-1', role: 'assistant', content: '', createdAt: Date.now(),
      taskRun: { id: 'stale', goal: '续改', status: 'needs_attention', plan: [],
        confirmationState: 'none', resumable: true, stepCount: 1, completedStepCount: 0 },
      toolCalls: [{ id: 'edit', name: 'edit_file', arguments: '{"path":"notes.md"}' }],
      toolResults: [{ callId: 'edit', toolName: 'edit_file', success: false, output: error, error }],
    }];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true, data: messages }));
    useMessagesStore.setState({ messages });
    render(<ChatArea />);
    await user.click(await screen.findByRole('button', { name: new RegExp(title) }));
    const log = within(screen.getByRole('dialog', { name: '执行记录' }));
    expect(log.getByText(new RegExp(hint))).toBeVisible();
    expect(log.queryByText(error)).not.toBeInTheDocument();
    await user.click(log.getByRole('button', { name: '查看工具输出' }));
    expect(log.getByText(error)).toBeVisible();
  });

  it('condenses the host model failure without losing the execution record or original copy', async () => {
    const user = userEvent.setup();
    const session = makeSession('model-notice', 'Recovery');
    const message: Message = {
      id: 'notice', sessionId: session.id, role: 'assistant', createdAt: 1,
      content: '模型请求未完成。请检查模型连接，恢复后可继续任务。 此前已完成的操作结果已保留，不会自动重做。',
      taskRun: { id: 'notice', goal: '查看自动化', status: 'provider_unavailable', plan: [],
        confirmationState: 'none', resumable: false, stepCount: 2, completedStepCount: 1 },
      toolCalls: [{ id: 'read', name: 'list_automations', arguments: '{}' },
        { id: 'terminal', name: 'agent_loop', arguments: '{}' }],
      toolResults: [{ callId: 'read', toolName: 'list_automations', success: true, output: '[]' },
        { callId: 'terminal', toolName: 'agent_loop', success: false, output: 'model error' }],
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { cmd } = JSON.parse(String(init?.body));
      return Response.json({ ok: true, data: cmd === 'get_messages' ? [message] : [] });
    });
    useSessionsStore.setState({ sessions: [session], activeSessionId: session.id, activeSession: session });
    render(<ChatArea />);
    const card = await screen.findByRole('region', { name: '任务恢复' });
    expect(screen.getAllByText('模型请求未完成')).toHaveLength(1);
    expect(screen.queryByText(/此前已完成的操作结果已保留|有步骤失败/)).not.toBeInTheDocument();
    expect(within(card).getByRole('button', { name: '检查模型连接' })).toBeEnabled();
    expect(card).toHaveTextContent('最近成功');
    await user.click(screen.getByRole('button', { name: '复制' }));
    expect(await navigator.clipboard.readText()).toBe(message.content);
    await user.click(within(card).getByRole('button', { name: '查看执行记录' }));
    expect(screen.getByRole('dialog', { name: '执行记录' })).toBeVisible();
  });

  it('keeps historical failure and stop markers compact without treating quoted replies as notices', async () => {
    const session = makeSession('notice-history', 'Recovery');
    const failure = '模型请求未能完成。任务状态已安全保留，请检查模型连接后继续。';
    const stop = '本次运行已停止。已完成的操作记录已保留；结果未确认的操作请先核对，不会自动重试。';
    const items: Message[] = [
      { id: 'm1', sessionId: session.id, role: 'assistant', createdAt: 1, content: failure,
        taskRun: { id: 'm1', status: 'needs_attention', goal: '', plan: [],
          confirmationState: 'none', resumable: true, stepCount: 0, completedStepCount: 0 } },
      { id: 'm2', sessionId: session.id, role: 'assistant', createdAt: 2, content: stop,
        taskRun: { id: 'm2', status: 'stopped', goal: '', plan: [],
          confirmationState: 'none', resumable: false, stepCount: 0, completedStepCount: 0 } },
      { id: 'm3', sessionId: session.id, role: 'user', createdAt: 3, content: stop },
      { id: 'm4', sessionId: session.id, role: 'assistant', createdAt: 4, content: failure,
        taskRun: { id: 'm4', status: 'completed', goal: '', plan: [],
          confirmationState: 'none', resumable: false, stepCount: 0, completedStepCount: 0 } },
    ];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { cmd } = JSON.parse(String(init?.body));
      return Response.json({ ok: true, data: cmd === 'get_messages' ? items : [] });
    });
    useSessionsStore.setState({ sessions: [session], activeSessionId: session.id, activeSession: session });
    render(<ChatArea />);
    expect(await screen.findByText('任务已停止')).toBeVisible();
    expect(screen.getByText('模型请求未完成')).toBeVisible();
    expect(screen.getByText(stop)).toBeVisible();
    expect(screen.getByText(failure)).toBeVisible();
    expect(screen.queryByRole('region', { name: '任务恢复' })).not.toBeInTheDocument();
  });

  it.each([
    ['needs_attention', '有步骤失败'],
    ['completed', '任务已完成'],
  ] as const)('keeps the failed receipt available without misreporting task status: %s', async (status, summary) => {
    const user = userEvent.setup();
    const messages: Message[] = [{
      id: 'msg-steps',
      sessionId: 'session-1',
      role: 'assistant',
      content: 'I checked the context.',
      createdAt: Date.now(),
      taskRun: { id: 'msg-steps', goal: 'Check the context', status, plan: [],
        confirmationState: 'none', resumable: status === 'needs_attention', stepCount: 2, completedStepCount: 1 },
      timelineBlocks: [{
        kind: 'tool_call', index: 0, iterationId: 0,
        callId: 'call-2', toolName: 'write_file', arguments: {}, status: 'failed',
      }],
      toolCalls: [
        {
          id: 'call-1',
          name: 'recall_memories',
          arguments: JSON.stringify({ query: 'Rust preference' }),
        },
        {
          id: 'call-2',
          name: 'write_file',
          arguments: JSON.stringify({ path: 'notes.txt' }),
        },
      ],
      toolResults: [
        {
          callId: 'call-1',
          toolName: 'recall_memories',
          success: true,
          output: '[preference] User likes Rust (importance 8)',
        },
        {
          callId: 'call-2',
          toolName: 'write_file',
          success: false,
          output: 'Path escapes sandbox',
          error: 'Path escapes sandbox',
        },
      ],
    }];
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: messages }))
    );
    useSessionsStore.setState({
      sessions: [],
      activeSessionId: 'session-1',
      activeSession: makeSession('session-1', 'Demo'),
    });
    // ChatArea reads from Zustand store, not from fetch response
    useMessagesStore.setState({ messages });

    render(<ChatArea />);

    const disclosure = await screen.findByRole('button', { name: new RegExp(summary) });
    expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    if (status === 'completed') expect(screen.queryByRole('button', { name: /有步骤失败/ })).not.toBeInTheDocument();
    expect(screen.queryByText('查询记忆')).not.toBeInTheDocument();
    expect(screen.queryByText('[preference] User likes Rust (importance 8)')).not.toBeInTheDocument();

    await user.click(disclosure);

    expect(disclosure).toHaveAttribute('aria-expanded', 'true');
    const taskDialog = screen.getByRole('dialog', { name: '执行记录' });
    expect(taskDialog).toBeVisible();
    expect(within(taskDialog).queryByText('查询记忆')).not.toBeInTheDocument();
    expect(screen.getByText('写入文件')).toBeInTheDocument();
    expect(Boolean(screen.queryByText(/此操作未完成：检查工作目录/))).toBe(status === 'needs_attention');
    expect(screen.queryByText('Path escapes sandbox', { selector: 'pre' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '查看工具输出' }));
    expect(screen.getByText('Path escapes sandbox', { selector: 'pre' })).toBeInTheDocument();
    await user.click(within(taskDialog).getByRole('button', { name: '关闭' }));
    await user.click(screen.getByLabelText(/^对话用量/));
    await user.click(screen.getByRole('button', { name: '上下文诊断' }));
    const diagnostics = screen.getByRole('dialog', { name: '本轮上下文' });
    expect(within(diagnostics).getByRole('region', { name: '使用的记忆' })).toHaveTextContent('User likes Rust');
  });

  it('keeps retrieval and original-history fallback out of a completed ordinary answer', async () => {
    const user = userEvent.setup();
    const tools = ['recall_conversation', 'read_conversation'];
    const messages: Message[] = [{
      id: 'memory-only', sessionId: 'session-1', role: 'assistant', content: '最终安排是朱红芽箱。', createdAt: Date.now(),
      taskRun: { id: 'memory-only', goal: '核对安排', status: 'completed', plan: [], confirmationState: 'none',
        resumable: false, stepCount: 3, completedStepCount: 3 },
      toolCalls: [...tools.map((name) => ({ id: name, name, arguments: '{}' })),
        { id: 'context-compaction-2', name: 'context_compaction', arguments: '{"before_tokens":8192}' }],
      toolResults: [...tools.map((toolName) => ({ callId: toolName, toolName, success: true, output: '原文证据，仅用于诊断' })),
        { callId: 'context-compaction-2', toolName: 'context_compaction', success: false,
          output: 'Context compaction failed: checkpoint did not reduce the context; original history retained' }],
    }];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd } = JSON.parse(String(init?.body ?? '{}')) as { cmd?: string };
      return new Response(JSON.stringify({ ok: true, data: cmd === 'get_messages' ? messages : [] }));
    });
    useSessionsStore.setState({ sessions: [], activeSessionId: 'session-1', activeSession: makeSession('session-1', 'Demo') });
    useMessagesStore.setState({ messages });
    render(<ChatArea />);
    expect(await screen.findByText('最终安排是朱红芽箱。')).toBeVisible();
    expect(screen.queryByRole('button', { name: /查看执行记录|查看运行过程/ })).not.toBeInTheDocument();
    expect(screen.queryByText('原文证据，仅用于诊断')).not.toBeInTheDocument();
    await user.click(screen.getByLabelText(/^对话用量/));
    await user.click(screen.getByRole('button', { name: '上下文诊断' }));
    const diagnostics = screen.getByRole('dialog', { name: '本轮上下文' });
    expect(within(diagnostics).getByText('查找对话原文')).toBeVisible();
    expect(within(diagnostics).getByText('核对对话原文')).toBeVisible();
    await user.click(within(diagnostics).getAllByText('查看结果')[0]);
    expect(within(diagnostics).getAllByText('原文证据，仅用于诊断', { selector: 'pre' })[0]).toBeVisible();
  });

  it('keeps completed persisted tool actions out of the conversation', async () => {
    const messages: Message[] = [{
      id: 'msg-tool-row',
      sessionId: 'session-1',
      role: 'assistant',
      content: 'I checked the directory.',
      createdAt: Date.now(),
      toolCalls: [{
        id: 'call-read',
        name: 'read_file',
        arguments: JSON.stringify({ path: 'README.md' }),
      }],
      toolResults: [{
        callId: 'call-read',
        toolName: 'read_file',
        success: true,
        output: 'contents',
      }],
    }];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd } = JSON.parse(String(init?.body ?? '{}')) as { cmd?: string };
      return new Response(JSON.stringify({
        ok: true,
        data: cmd === 'get_messages' ? messages : [],
      }));
    });
    useSessionsStore.setState({
      sessions: [],
      activeSessionId: 'session-1',
      activeSession: makeSession('session-1', 'Demo'),
    });
    useMessagesStore.setState({ messages });

    const { container } = render(<ChatArea />);

    await screen.findByText('I checked the directory.');
    expect(container.querySelector('.message-content--agent-turn')).toBeInTheDocument();
    expect(screen.queryByText('读取文件')).not.toBeInTheDocument();
    expect(container.querySelector('.agent-run-badge-row')).not.toBeInTheDocument();
    expect(container.querySelector('.agent-run-integrated')).not.toBeInTheDocument();
    expect(screen.queryByText(/动作已完成/)).not.toBeInTheDocument();
  });

  it('keeps completed tool audit out of the conversation while preserving the final answer', async () => {
    const messages: Message[] = [{
      id: 'msg-completed-timeline',
      sessionId: 'session-1',
      role: 'assistant',
      content: 'Final answer for the user.',
      createdAt: Date.now(),
      timelineBlocks: [
        { kind: 'text', index: 0, iterationId: 0, content: 'intermediate agent narration' },
        {
          kind: 'tool_call',
          index: 1,
          iterationId: 0,
          callId: 'call-read',
          toolName: 'read_file',
          arguments: {},
          status: 'completed',
        },
      ],
    }];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd } = JSON.parse(String(init?.body ?? '{}')) as { cmd?: string };
      return new Response(JSON.stringify({
        ok: true,
        data: cmd === 'get_messages' ? messages : [],
      }));
    });
    useSessionsStore.setState({
      sessions: [],
      activeSessionId: 'session-1',
      activeSession: makeSession('session-1', 'Demo'),
    });
    useMessagesStore.setState({ messages });

    render(<ChatArea />);

    expect(await screen.findByText('Final answer for the user.')).toBeInTheDocument();
    expect(screen.queryByText('已处理')).not.toBeInTheDocument();
    expect(screen.queryByText('intermediate agent narration')).not.toBeInTheDocument();
    expect(screen.queryByText('read_file')).not.toBeInTheDocument();
  });

  it('keeps a successful multi-action run focused on its final answer', async () => {
    const toolCalls = Array.from({ length: 4 }, (_, index) => ({
      id: `call-${index}`,
      name: 'read_file',
      arguments: JSON.stringify({ path: `file-${index}.txt` }),
    }));
    const messages: Message[] = [{
      id: 'msg-compact-steps', sessionId: 'session-1', role: 'assistant', content: '', createdAt: Date.now(),
      toolCalls,
      toolResults: toolCalls.map((tool) => ({ callId: tool.id, toolName: tool.name, success: true, output: 'ok' })),
    }, {
      id: 'msg-final-answer', sessionId: 'session-1', role: 'assistant', content: 'Done', createdAt: Date.now(),
    }];
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ok: true, data: messages })));
    useSessionsStore.setState({ sessions: [], activeSessionId: 'session-1', activeSession: makeSession('session-1', 'Demo') });
    useMessagesStore.setState({ messages });

    render(<ChatArea />);

    expect(await screen.findByText('Done')).toBeInTheDocument();
    expect(screen.queryByText('读取文件')).not.toBeInTheDocument();
    expect(screen.queryByText('read_file')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '查看调用参数' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /有步骤失败/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '复制' })).toHaveLength(1);
  });

  it('loads a durable journal only for the assistant owning its following tool rows', async () => {
    const messages: Message[] = [
      { id: 'ordinary-old', sessionId: 'session-1', role: 'assistant', content: '此前的普通回复', createdAt: 1 },
      { id: 'next-user', sessionId: 'session-1', role: 'user', content: '处理这项事务', createdAt: 2 },
      { id: 'tool-owner', sessionId: 'session-1', role: 'assistant', content: '已核对这项事务', createdAt: 3 },
      { id: 'tool-row', sessionId: 'session-1', role: 'tool', content: 'synthetic receipt', createdAt: 3 },
      { id: 'last-user', sessionId: 'session-1', role: 'user', content: '然后继续聊天', createdAt: 4 },
      { id: 'ordinary-last', sessionId: 'session-1', role: 'assistant', content: '结束的普通回复', createdAt: 5 },
    ];
    const loadedRuns: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd, args } = JSON.parse(init?.body as string) as { cmd: string; args?: { runId?: string } };
      if (cmd === 'get_messages') return new Response(JSON.stringify({ ok: true, data: messages }));
      if (cmd === 'get_agent_run_events') {
        loadedRuns.push(args?.runId ?? 'missing-run');
      }
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    useSessionsStore.setState({ sessions: [], activeSessionId: 'session-1', activeSession: makeSession('session-1', 'Demo') });
    render(<ChatArea />);
    expect(await screen.findByText('结束的普通回复')).toBeInTheDocument();
    await waitFor(() => expect(loadedRuns).toContain('tool-owner'));
    expect(loadedRuns).toEqual(['tool-owner']);
  });

  it('preserves streamed plan paragraphs when a file action waits for approval', async () => {
    const messages: Message[] = [{
      id: 'msg-approval',
      sessionId: 'session-1',
      role: 'assistant',
      content: '',
      createdAt: Date.now(),
      toolCalls: [{
        id: 'call-approval',
        name: 'write_file',
        arguments: JSON.stringify({ path: 'notes.txt', content: 'hello' }),
      }],
      toolResults: [{
        callId: 'call-approval',
        toolName: 'write_file',
        success: false,
        output: "Confirmation required before executing side-effect tool 'write_file'.",
        error: "Confirmation required before executing side-effect tool 'write_file'.",
        confirmationRequired: true,
        confirmationStatus: 'pending',
      }],
    }];
    const fragments = ['### 执', '行', '计划', '\n\n1', '. ', '读取', ' rules.md', '。\n2. ', '写入汇总。'];
    const events = fragments.map((content, index) => ({
      run_id: 'msg-approval', session_id: 'session-1',
      payload: { type: 'ContentBlock', data: { index, iteration_id: 0, block: { kind: 'Text', data: { content } } } },
    }));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd } = JSON.parse(String(init?.body ?? '{}'));
      return new Response(JSON.stringify({ ok: true, data: cmd === 'get_messages' ? messages : cmd === 'get_agent_run_events' ? events : [] }));
    });
    useSessionsStore.setState({
      sessions: [],
      activeSessionId: 'session-1',
      activeSession: makeSession('session-1', 'Demo'),
    });
    useMessagesStore.setState({ messages });

    render(<ChatArea />);

    // Integrated badge shows the tool verb in Chinese
    expect(await screen.findByText('写入文件')).toBeInTheDocument();
    // Confirmation buttons are inline in the badge row
    expect(screen.getByText('写入项目文件：notes.txt')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: '拟写入的正文' })).toHaveTextContent('hello');
    expect(screen.getByRole('button', { name: '允许一次' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '拒绝' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: '执行计划' })).toBeInTheDocument();
    expect(screen.getByText('读取 rules.md。')).toBeInTheDocument();
    expect(screen.getByText('写入汇总。')).toBeInTheDocument();
    // No verbose "audit trail" intro text
    expect(screen.queryByText(/以下是 AngelBot/)).not.toBeInTheDocument();
  });

  it('keeps approved desktop failures visible after the final timeline without exposing raw data or retry controls', async () => {
    const messages: Message[] = [{
      id: 'msg-desktop-failure', sessionId: 'session-1', role: 'assistant',
      content: '请检查目标应用。', createdAt: Date.now(),
      toolCalls: [{ id: 'open', name: 'open_trusted_app', arguments: '{"app_id":"PRIVATE_APP"}' },
        { id: 'image', name: 'observe_trusted_app_window', arguments: '{"app_id":"PRIVATE_APP","mode":"image"}' }],
      toolResults: [{ callId: 'open', toolName: 'open_trusted_app', success: false,
        output: 'PRIVATE_OUTPUT', error: 'PRIVATE_ERROR_PATH',
        confirmationRequired: true, confirmationStatus: 'approved' },
        { callId: 'image', toolName: 'observe_trusted_app_window', success: false,
          output: 'Error: FRAME_CHANGED: PRIVATE_FRAME_DETAILS',
          confirmationRequired: true, confirmationStatus: 'approved' }],
      timelineBlocks: [{ kind: 'text', index: 0, iterationId: 0, content: '请检查目标应用。' }],
    }];
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ok: true, data: messages })));
    useSessionsStore.setState({ sessions: [], activeSessionId: 'session-1', activeSession: makeSession('session-1', 'Demo') });
    useMessagesStore.setState({ messages });

    render(<ChatArea />);

    const receipts = await screen.findByRole('list', { name: '操作结果' });
    expect(receipts).toHaveTextContent('操作未完成');
    expect(receipts).toHaveTextContent('重试前请先核对');
    expect(receipts).toHaveTextContent('未取得窗口图像');
    expect(receipts).toHaveTextContent('等待窗口稳定后重新发起观察');
    expect(screen.queryByText(/PRIVATE/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /重试|允许一次|查看工具输出/ })).not.toBeInTheDocument();
  });

  it('keeps desktop dispatch and verified draft outcomes visible in a completed turn', async () => {
    const calls = [
      { id: 'app', name: 'open_trusted_app', arguments: '{"app_id":"notes"}' },
      { id: 'settings', name: 'open_windows_setting', arguments: '{"page":"sound"}' },
      { id: 'file', name: 'reveal_workspace_item', arguments: '{"path":"notes.txt"}' },
      { id: 'draft', name: 'prepare_message_draft', arguments: '{"app_id":"notes","text":"private draft"}' },
    ];
    const messages: Message[] = [{
      id: 'msg-desktop-results',
      sessionId: 'session-1',
      role: 'assistant',
      content: '已处理桌面操作。',
      createdAt: Date.now(),
      toolCalls: calls,
      toolResults: calls.map((call) => ({
        callId: call.id,
        toolName: call.name,
        success: true,
        output: JSON.stringify({ status: call.id === 'draft' ? 'verified' : 'dispatched', target: call.id }),
      })),
      timelineBlocks: [{ kind: 'text', index: 0, iterationId: 0, content: '已处理桌面操作。' }],
    }];
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ok: true, data: messages })));
    useSessionsStore.setState({ sessions: [], activeSessionId: 'session-1', activeSession: makeSession('session-1', 'Demo') });
    useMessagesStore.setState({ messages });

    render(<ChatArea />);

    const receipts = await screen.findByRole('list', { name: '操作结果' });
    expect(receipts.querySelectorAll('[role="listitem"]')).toHaveLength(4);
    expect(screen.getAllByText('已发出请求')).toHaveLength(3);
    expect(screen.getByText('已请求文件管理器定位；尚未确认窗口已显示。')).toBeInTheDocument();
    expect(screen.getByText('草稿已填写并校验；AngelBot 未点击发送，目标应用可能自动保存。')).toBeInTheDocument();
    expect(screen.queryByText('已完成并记录结果。')).not.toBeInTheDocument();
    expect(screen.queryByText('private draft')).not.toBeInTheDocument();
  });

  it('shows a successful desktop result even when an older turn has no durable timeline', async () => {
    const messages: Message[] = [{
      id: 'msg-legacy-desktop',
      sessionId: 'session-1',
      role: 'assistant',
      content: '已尝试打开应用。',
      createdAt: Date.now(),
      toolCalls: [{ id: 'open', name: 'open_trusted_app', arguments: '{"app_id":"notes"}' }],
      toolResults: [{ callId: 'open', toolName: 'open_trusted_app', success: true, output: '{"status":"dispatched"}' }],
    }];
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ok: true, data: messages })));
    useSessionsStore.setState({ sessions: [], activeSessionId: 'session-1', activeSession: makeSession('session-1', 'Demo') });
    useMessagesStore.setState({ messages });

    render(<ChatArea />);

    expect(await screen.findByRole('list', { name: '操作结果' })).toHaveTextContent('已发出请求');
    expect(screen.getByText('已向 Windows 发出打开请求；尚未确认目标窗口已就绪。')).toBeInTheDocument();
  });

  it('asks the user to inspect a stopped draft whose outcome is unknown', async () => {
    const messages: Message[] = [{
      id: 'msg-unknown-draft',
      sessionId: 'session-1',
      role: 'assistant',
      content: '请检查目标应用。',
      createdAt: Date.now(),
      taskRun: {
        id: 'msg-unknown-draft', goal: 'Save draft', status: 'needs_attention',
        plan: ['prepare_message_draft'], confirmationState: 'none', resumable: false,
        stepCount: 1, completedStepCount: 0,
      },
      toolCalls: [{ id: 'draft', name: 'prepare_message_draft', arguments: '{"app_id":"notes","text":"private draft"}' }],
      toolResults: [{
        callId: 'draft', toolName: 'prepare_message_draft', success: false,
        output: '', error: 'Error: {"code":"RESULT_UNKNOWN","message":"cancelled after dispatch"}',
      }],
    }];
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ok: true, data: messages })));
    useSessionsStore.setState({ sessions: [], activeSessionId: 'session-1', activeSession: makeSession('session-1', 'Demo') });
    useMessagesStore.setState({ messages });

    render(<ChatArea />);

    expect(await screen.findByRole('region', { name: '核对操作结果' })).toHaveTextContent('草稿可能已写入。请先到目标应用核对。');
    expect(screen.queryByRole('button', { name: /有操作结果待核对/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('list', { name: '操作结果' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /查看执行记录/ })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('private draft')).not.toBeInTheDocument();
    act(() => useMessagesStore.getState().addToolResult(messages[0].id, messages[0].toolResults![0]));
    expect(useMessagesStore.getState().messages[0].taskRun?.resumable).toBe(false);
  });

  it('keeps a superseded confirmation out of the reading flow', async () => {
    const messages: Message[] = [{
      id: 'msg-cancelled-confirmation',
      sessionId: 'session-1',
      role: 'assistant',
      content: '这项操作需要确认。',
      createdAt: Date.now(),
      toolCalls: [{
        id: 'call-cancelled-confirmation',
        name: 'open_windows_setting',
        arguments: JSON.stringify({ page: 'sound' }),
      }],
      toolResults: [{
        callId: 'call-cancelled-confirmation',
        toolName: 'open_windows_setting',
        success: false,
        output: 'Confirmation cancelled: a newer user message superseded this action.',
        error: 'Confirmation cancelled: a newer user message superseded this action.',
        confirmationRequired: false,
        confirmationStatus: 'cancelled',
      }],
      timelineBlocks: [{ kind: 'text', index: 0, iterationId: 0, content: '这项操作需要确认。' }],
    }];
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: messages })),
    );
    useSessionsStore.setState({
      sessions: [],
      activeSessionId: 'session-1',
      activeSession: makeSession('session-1', 'Demo'),
    });
    useMessagesStore.setState({ messages });

    render(<ChatArea />);

    expect(await screen.findByText('这项操作需要确认。')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '允许一次' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '拒绝' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /有步骤失败/ })).not.toBeInTheDocument();
  });

  it('keeps a second confirmation actionable when its sibling was cancelled', async () => {
    const messages: Message[] = [{
      id: 'msg-multiple-confirmations',
      sessionId: 'session-1',
      role: 'assistant',
      content: '两项操作需要确认。',
      createdAt: Date.now(),
      toolCalls: [
        {
          id: 'call-cancelled',
          name: 'open_windows_setting',
          arguments: JSON.stringify({ page: 'sound' }),
        },
        {
          id: 'call-still-pending',
          name: 'write_file',
          arguments: JSON.stringify({ path: 'todo.txt', content: 'later' }),
        },
      ],
      toolResults: [
        {
          callId: 'call-cancelled',
          toolName: 'open_windows_setting',
          success: false,
          output: 'Confirmation cancelled: a newer user message superseded this action.',
          confirmationStatus: 'cancelled',
        },
        // A stale replay must not revive the first confirmation.
        {
          callId: 'call-cancelled',
          toolName: 'open_windows_setting',
          success: false,
          output: 'Confirmation required before executing side-effect tool.',
          confirmationRequired: true,
          confirmationStatus: 'pending',
        },
        {
          callId: 'call-still-pending',
          toolName: 'write_file',
          success: false,
          output: 'Confirmation required before executing side-effect tool.',
          confirmationRequired: true,
          confirmationStatus: 'pending',
        },
      ],
    }];
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: messages })),
    );
    useSessionsStore.setState({
      sessions: [],
      activeSessionId: 'session-1',
      activeSession: makeSession('session-1', 'Demo'),
    });
    useMessagesStore.setState({ messages });

    render(<ChatArea />);

    expect(await screen.findByText('写入项目文件：todo.txt')).toBeInTheDocument();
    expect(screen.queryByText('打开 Windows 设置：声音')).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '允许一次' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: '拒绝' })).toHaveLength(1);
  });

  it('does not hide an unfinished action because another result was replayed twice', async () => {
    const messages: Message[] = [{
      id: 'msg-duplicate-cancelled-result',
      sessionId: 'session-1',
      role: 'assistant',
      content: '还有一项操作正在处理。',
      createdAt: Date.now(),
      toolCalls: [
        { id: 'call-cancelled', name: 'open_windows_setting', arguments: JSON.stringify({ page: 'sound' }) },
        { id: 'call-unsettled', name: 'read_file', arguments: JSON.stringify({ path: 'todo.txt' }) },
      ],
      toolResults: [
        {
          callId: 'call-cancelled',
          toolName: 'open_windows_setting',
          success: false,
          output: 'Confirmation cancelled: a newer user message superseded this action.',
          confirmationStatus: 'cancelled',
        },
        {
          callId: 'call-cancelled',
          toolName: 'open_windows_setting',
          success: false,
          output: 'Confirmation cancelled: a newer user message superseded this action.',
          confirmationStatus: 'cancelled',
        },
      ],
    }];
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: messages })),
    );
    useSessionsStore.setState({
      sessions: [],
      activeSessionId: 'session-1',
      activeSession: makeSession('session-1', 'Demo'),
    });
    useMessagesStore.setState({ messages });

    render(<ChatArea />);

    expect(await screen.findByText('0/2 已完成')).toBeInTheDocument();
  });

  it('redacts delegated-network queries and URL paths in every confirmation display', async () => {
    const messages: Message[] = [{
      id: 'msg-network-approval',
      sessionId: 'session-1',
      role: 'assistant',
      content: '需要确认一个受限联网探索。',
      createdAt: Date.now(),
      toolCalls: [{
        id: 'call-network-approval',
        name: 'delegate_network_exploration',
        arguments: JSON.stringify({
          goal: 'private goal must not render',
          explorer_operations: [
            { kind: 'search', provider_host: 'search.example.com', query: 'private medical question' },
            { kind: 'fetch', url: 'https://docs.example.com/private/path?token=secret-value', method: 'GET' },
          ],
        }),
      }],
      toolResults: [{
        callId: 'call-network-approval',
        toolName: 'delegate_network_exploration',
        success: false,
        output: 'Confirmation required before delegated network exploration.',
        error: 'Confirmation required before delegated network exploration.',
        confirmationRequired: true,
        confirmationStatus: 'pending',
      }],
    }];
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: messages })),
    );
    useSessionsStore.setState({
      sessions: [],
      activeSessionId: 'session-1',
      activeSession: makeSession('session-1', 'Demo'),
    });
    useMessagesStore.setState({ messages });

    render(<ChatArea />);

    const summary = '委派受限联网探索：站点 search.example.com、docs.example.com；操作 搜索、抓取；上限为最多 12 次网络操作、单次响应 512 KiB、最多 3 次重定向';
    expect(await screen.findByText('联网委派')).toBeInTheDocument();
    expect(screen.getByText(summary)).toBeInTheDocument();
    expect(screen.queryByText('private goal must not render')).not.toBeInTheDocument();
    expect(screen.queryByText('private medical question')).not.toBeInTheDocument();
    expect(screen.queryByText('https://docs.example.com/private/path?token=secret-value')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /等待确认/ }));

    expect(screen.queryByRole('button', { name: '查看调用参数' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '查看工具输出' })).not.toBeInTheDocument();
    expect(screen.queryByText('private goal must not render')).not.toBeInTheDocument();
    expect(screen.queryByText('private medical question')).not.toBeInTheDocument();
    expect(screen.queryByText('https://docs.example.com/private/path?token=secret-value')).not.toBeInTheDocument();
  });

  it('identifies a pending app launch by registered name and shows its path for duplicate names', async () => {
    const appId = 'app-4cf38990-4f7d-4a28-baf4-2aa69cc842ba';
    const executablePath = 'C:\\Preview\\Second\\notes.exe';
    const launch = { id: 'launch-app', name: 'open_trusted_app', arguments: JSON.stringify({
      app_id: appId, displayName: '模型填的名字', executablePath: 'C:/Forged/notes.exe',
    }) };
    const messages: Message[] = [{
      id: 'msg-app-confirmation', sessionId: 'session-1', role: 'assistant', content: '需要确认打开应用。',
      createdAt: Date.now(), toolCalls: [launch], toolResults: [{
        callId: launch.id, toolName: launch.name, success: false, output: 'Confirmation required',
        confirmationRequired: true, confirmationStatus: 'pending',
      }],
    }];
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd } = JSON.parse(String(init?.body ?? '{}'));
      calls.push(cmd);
      const data = cmd === 'get_desktop_trusted_apps' ? [
        { id: 'other-notes', displayName: '便笺', executablePath: 'C:/Preview/First/notes.exe' },
        { id: appId, displayName: '便笺', executablePath },
      ] : messages;
      return new Response(JSON.stringify({ ok: true, data }));
    });
    useSessionsStore.setState({ activeSessionId: 'session-1', activeSession: makeSession('session-1', 'Demo') });
    useMessagesStore.setState({ messages });

    const { rerender } = render(<ChatArea />);
    const title = await screen.findByText('打开已信任应用：便笺');
    const card = within(title.closest<HTMLElement>('.agent-run-text-confirmation')!);
    expect(card.getByRole('region', { name: '已登记程序路径' })).toHaveTextContent(executablePath);
    expect(card.queryByText(/模型填的名字|Forged/)).not.toBeInTheDocument();
    const initialLookups = calls.filter((cmd) => cmd === 'get_desktop_trusted_apps').length;
    expect(initialLookups).toBeGreaterThan(0);
    rerender(<ChatArea />);
    expect(calls.filter((cmd) => cmd === 'get_desktop_trusted_apps')).toHaveLength(initialLookups);
  });

  it('keeps task-run approvals actionable without an abstract run summary', async () => {
    const messages: Message[] = [{
      id: 'msg-task-run',
      sessionId: 'session-1',
      role: 'assistant',
      content: 'I need approval before writing.',
      createdAt: Date.now(),
      taskRun: {
        id: 'msg-task-run',
        goal: 'Update my notes',
        status: 'awaiting_confirmation',
        plan: ['write_file'],
        confirmationState: 'pending',
        resumable: true,
        stepCount: 1,
        completedStepCount: 0,
      },
      toolCalls: [{
        id: 'call-approval',
        name: 'write_file',
        arguments: JSON.stringify({ path: 'notes.txt', content: 'hello' }),
      }],
      toolResults: [{
        callId: 'call-approval',
        toolName: 'write_file',
        success: false,
        output: "Confirmation required before executing side-effect tool 'write_file'.",
        error: "Confirmation required before executing side-effect tool 'write_file'.",
        confirmationRequired: true,
        confirmationStatus: 'pending',
      }],
    }];
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: messages }))
    );
    useSessionsStore.setState({
      sessions: [],
      activeSessionId: 'session-1',
      activeSession: makeSession('session-1', 'Demo'),
    });
    useMessagesStore.setState({ messages });

    render(<ChatArea />);

    expect(await screen.findByText('I need approval before writing.')).toBeInTheDocument();
    expect(screen.getByText('写入文件')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '允许一次' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '拒绝' })).toBeEnabled();
    expect(screen.queryByText('Update my notes')).not.toBeInTheDocument();
    expect(screen.queryByText('运行摘要')).not.toBeInTheDocument();
  });

  it('does not render abstract task cards for persisted task state', async () => {
    const messages: Message[] = [
      {
        id: 'assistant-task-1',
        sessionId: 'session-1',
        role: 'assistant',
        content: 'Waiting for approval.',
        createdAt: Date.now(),
        taskRun: {
          id: 'task-1',
          goal: 'Update my notes',
          status: 'awaiting_confirmation',
          plan: ['write_file'],
          confirmationState: 'pending',
          resumable: true,
          stepCount: 1,
          completedStepCount: 0,
        },
      },
      {
        id: 'assistant-task-2',
        sessionId: 'session-1',
        role: 'assistant',
        content: 'The check needs attention.',
        createdAt: Date.now() + 1,
        taskRun: {
          id: 'task-2',
          goal: 'Verify project health',
          status: 'needs_attention',
          plan: ['verify_result'],
          confirmationState: 'none',
          resumable: true,
          stepCount: 2,
          completedStepCount: 1,
        },
      },
    ];
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: messages }))
    );
    useSessionsStore.setState({
      sessions: [],
      activeSessionId: 'session-1',
      activeSession: makeSession('session-1', 'Demo'),
    });

    render(<ChatArea />);

    expect(await screen.findByText('Waiting for approval.')).toBeInTheDocument();
    expect(screen.queryByLabelText('运行摘要')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('任务队列')).not.toBeInTheDocument();
  });

  it.each([
    { backendContinued: false, switchSession: false },
    { backendContinued: true, switchSession: false },
    { backendContinued: true, switchSession: true },
  ])('approves a pending step without repeating a backend-composed continuation: $backendContinued, switched: $switchSession', async ({ backendContinued, switchSession }) => {
    const messages: Message[] = [{
      id: 'msg-approval',
      sessionId: 'session-1',
      role: 'assistant',
      content: 'This action needs approval.',
      createdAt: Date.now(),
      toolCalls: [{
        id: 'call-approval',
        name: 'write_file',
        arguments: JSON.stringify({ path: 'notes.txt', content: 'hello' }),
      }],
      toolResults: [{
        callId: 'call-approval',
        toolName: 'write_file',
        success: false,
        output: "Confirmation required before executing side-effect tool 'write_file'.",
        error: "Confirmation required before executing side-effect tool 'write_file'.",
        confirmationRequired: true,
        confirmationStatus: 'pending',
      }],
    }];
    const resumedMessages: Message[] = [{
      ...messages[0],
      taskRun: {
        id: 'msg-approval', goal: 'Write project note', status: 'continue_suggested',
        plan: [], confirmationState: 'approved', resumable: true,
        stepCount: 1, completedStepCount: 1,
      },
      toolResults: [{
        ...messages[0].toolResults![0],
        success: true,
        output: 'Confirmation approved: file written',
        error: undefined,
        confirmationRequired: false,
        confirmationStatus: 'approved',
      }],
    }];
    const continuedMessage: Message = {
      id: 'msg-continued', sessionId: 'session-1', role: 'assistant',
      content: 'The approved task is complete.', createdAt: Date.now() + 1,
    };
    const refreshedMessages = backendContinued ? [...resumedMessages, continuedMessage] : resumedMessages;
    const otherSession = makeSession('session-2', 'Other workspace');
    const otherMessage: Message = {
      id: 'other-message', sessionId: otherSession.id, role: 'assistant',
      content: 'This is the other workspace.', createdAt: Date.now(),
    };
    const originalSubscribe = useMessagesStore.getState().subscribeToAgentEvents;
    const subscribe = vi.fn().mockResolvedValue(undefined);
    useMessagesStore.setState({ subscribeToAgentEvents: subscribe });
    let finishResolution!: () => void;
    const resolutionPending = new Promise<void>((resolve) => { finishResolution = resolve; });
    let confirmationResolved = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd: command, args } = JSON.parse(init?.body as string);
      if (command === 'resolve_agent_confirmation') {
        expect(subscribe).toHaveBeenCalledWith('session-1');
        expect(args.req).toMatchObject({ sessionId: 'session-1', messageId: 'msg-approval', callId: 'call-approval', decision: 'approved' });
        expect(useMessagesStore.getState().messages.filter((message) => message.role === 'assistant' && !message.content))
          .toMatchObject([{ sessionId: 'session-1' }]);
        await resolutionPending;
        confirmationResolved = true;
        return new Response(JSON.stringify({
          ok: true,
          data: {
            callId: 'call-approval',
            toolName: 'write_file',
            success: true,
            output: 'Confirmation approved: file written',
            confirmationRequired: false,
            confirmationStatus: 'approved',
          },
        }));
      }
      if (command === 'get_messages') {
        return new Response(JSON.stringify({
          ok: true,
          data: args.sessionId === otherSession.id ? [otherMessage] : confirmationResolved ? refreshedMessages : messages,
        }));
      }
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    useSessionsStore.setState({
      sessions: [],
      activeSessionId: 'session-1',
      activeSession: makeSession('session-1', 'Demo'),
    });
    useMessagesStore.setState({ messages });

    try {
      render(<ChatArea />);
      await userEvent.click(await screen.findByRole('button', { name: '允许一次' }));
      expect(await screen.findByRole('button', { name: '停止运行' })).toBeInTheDocument();
      if (switchSession) {
        act(() => useSessionsStore.setState({ activeSessionId: otherSession.id, activeSession: otherSession }));
        expect(await screen.findByText(otherMessage.content)).toBeInTheDocument();
      }
      await act(async () => finishResolution());

      await waitFor(() => expect(screen.queryByRole('button', { name: '停止运行' })).not.toBeInTheDocument());
      const commands = vi.mocked(globalThis.fetch).mock.calls.map(([, init]) =>
        (JSON.parse(init?.body as string) as { cmd: string }).cmd,
      );
      expect(commands).toContain('resolve_agent_confirmation');
      expect(commands.filter((command) => command === 'resolve_agent_confirmation')).toHaveLength(1);
      expect(commands.filter((command) => command === 'continue_agent_task')).toHaveLength(0);
      if (switchSession) {
        expect(screen.getByText(otherMessage.content)).toBeInTheDocument();
        expect(screen.queryByText(continuedMessage.content)).not.toBeInTheDocument();
        expect(useMessagesStore.getState().messages).toEqual([otherMessage]);
        act(() => useSessionsStore.setState({ activeSessionId: 'session-1', activeSession: makeSession('session-1', 'Demo') }));
        expect(await screen.findByText(continuedMessage.content)).toBeInTheDocument();
      }
      // After approval, successful tool audit leaves the main conversation.
      expect(screen.queryByRole('button', { name: '允许一次' })).not.toBeInTheDocument();
      expect(screen.queryByText(/动作已完成/)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '技术详情' })).not.toBeInTheDocument();
      if (backendContinued) expect(screen.getByText(continuedMessage.content)).toBeInTheDocument();
      expect(useMessagesStore.getState().messages.filter((message) => message.role === 'assistant' && !message.content)).toHaveLength(0);
    } finally {
      finishResolution();
      useMessagesStore.setState({ subscribeToAgentEvents: originalSubscribe });
    }
  });

  it.each(['refresh', 'refresh-stop-failed', 'refresh-new-run', 'resolution-new-run'])('fences the stopped desktop chain without clearing a newer Main run: %s', async (stage) => {
    const { pending, approved, preview } = desktopApprovalFixture();
    const resolving = stage === 'resolution-new-run';
    const newRun = stage.endsWith('new-run');
    const newReply: Message = { id: 'new-main-reply', sessionId: 'session-1', role: 'assistant',
      content: '新的事项已处理。', createdAt: Date.now() + 1 };
    const originalSubscribe = useMessagesStore.getState().subscribeToAgentEvents;
    useMessagesStore.setState({ subscribeToAgentEvents: vi.fn().mockResolvedValue(undefined) });
    let finishRefresh!: (response: Response) => void;
    let finishInterrupt!: (response: Response) => void;
    let finishResolution!: () => void;
    let finishNewRun!: (response: Response) => void;
    const refreshing = new Promise<Response>((resolve) => { finishRefresh = resolve; });
    const interrupting = new Promise<Response>((resolve) => { finishInterrupt = resolve; });
    const resolutionPending = new Promise<void>((resolve) => { finishResolution = resolve; });
    const newRunning = new Promise<Response>((resolve) => { finishNewRun = resolve; });
    const refreshRequested = vi.fn();
    const resolutionRequested = vi.fn();
    let resolved = false;
    let newStarted = false;
    let newFinished = false;
    let newUserId = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd, args } = JSON.parse(init?.body as string);
      if (cmd === 'preflight_pending_desktop_action') return new Response(JSON.stringify({ ok: true, data: preview }));
      if (cmd === 'resolve_agent_confirmation') {
        resolutionRequested();
        if (resolving) await resolutionPending;
        resolved = true;
        return new Response(JSON.stringify({ ok: true, data: approved.toolResults![0] }));
      }
      if (cmd === 'get_messages') {
        if (newFinished) return new Response(JSON.stringify({ ok: true, data: [approved,
          { id: newUserId, sessionId: 'session-1', role: 'user', content: '处理新的事项', createdAt: Date.now() }, newReply] }));
        if (!resolved) return new Response(JSON.stringify({ ok: true, data: [pending] }));
        refreshRequested();
        return resolving ? new Response(JSON.stringify({ ok: true, data: [approved] })) : refreshing;
      }
      if (cmd === 'interrupt_agent') return interrupting;
      if (cmd === 'send_message') {
        newStarted = true;
        newUserId = args.req.clientMessageId;
        const response = await newRunning;
        newFinished = true;
        return response;
      }
      return new Response(JSON.stringify({ ok: true, data: approved }));
    });
    useSessionsStore.setState({ sessions: [], activeSessionId: 'session-1', activeSession: makeSession('session-1', 'Demo') });
    try {
      render(<ChatArea />);
      await screen.findByText('计划内容');
      await userEvent.click(screen.getByRole('button', { name: '允许一次' }));
      await waitFor(() => expect(resolving ? resolutionRequested : refreshRequested).toHaveBeenCalledTimes(1));
      // The stop fence must take effect before interrupt IPC returns.
      fireEvent.click(within(screen.getByLabelText('运行控制')).getByRole('button', { name: '停止运行' }));
      if (stage === 'refresh-stop-failed') {
        await act(async () => finishInterrupt(new Response(JSON.stringify({ ok: false, error: 'owned stop rejection' }))));
        expect(await screen.findByText('未能确认停止请求，Agent 可能仍在执行。请先核对运行状态与操作结果，不要重复提交原任务。')).toBeInTheDocument();
      }
      if (newRun) {
        expect(await screen.findByText('正在停止…')).toBeInTheDocument();
        await act(async () => finishInterrupt(new Response(JSON.stringify({ ok: true, data: null }))));
        await userEvent.type(screen.getByPlaceholderText('给 AngelBot 发消息…'), '处理新的事项');
        await userEvent.click(screen.getByRole('button', { name: '发送' }));
        await waitFor(() => expect(newStarted).toBe(true));
        act(() => useMessagesStore.setState({ liveMessageId: newReply.id,
          liveBlocks: [{ kind: 'text', index: 0, iterationId: 0, content: '正在处理新的事项。' }] }));
        expect(await screen.findByText('正在处理新的事项。')).toBeInTheDocument();
      }
      await act(async () => {
        finishRefresh(new Response(JSON.stringify({ ok: true, data: [approved] })));
        finishResolution();
      });
      if (!resolving) {
        await waitFor(() => expect(useMessagesStore.getState().messages.find((message) => message.id === pending.id)
          ?.toolResults?.[0].confirmationStatus).toBe('approved'));
        expect(screen.getByRole('list', { name: '操作结果' })).toHaveTextContent('已校验');
      } else {
        // The old IPC cannot write into the new run's projection. Its receipt
        // returns through the new run's authoritative timeline refresh below.
        expect(useMessagesStore.getState().messages.find((message) => message.id === pending.id)
          ?.toolResults?.[0].confirmationStatus).toBe('pending');
      }
      const commands = vi.mocked(globalThis.fetch).mock.calls.map(([, init]) => JSON.parse(init?.body as string).cmd);
      expect(commands.filter((command) => command === 'continue_agent_task')).toHaveLength(0);
      if (newRun) {
        expect(screen.getByText('正在处理新的事项。')).toBeInTheDocument();
        expect(screen.getByLabelText('运行控制')).toBeInTheDocument();
        expect(useMessagesStore.getState().messages.filter((message) => message.role === 'assistant' && !message.content)).toHaveLength(1);
        await act(async () => finishNewRun(new Response(JSON.stringify({ ok: true, data: newReply }))));
        await screen.findByText(newReply.content);
        expect(screen.getByRole('list', { name: '操作结果' })).toHaveTextContent('已校验');
        expect(useMessagesStore.getState().messages.filter((message) => message.role === 'assistant' && !message.content)).toHaveLength(0);
        expect(useSessionsStore.getState().activeSessionId).toBe('session-1');
      }
    } finally {
      await act(async () => {
        finishRefresh(new Response(JSON.stringify({ ok: true, data: [approved] })));
        finishInterrupt(new Response(JSON.stringify({ ok: true, data: null })));
        finishResolution();
        finishNewRun(new Response(JSON.stringify({ ok: true, data: newReply })));
      });
      useMessagesStore.setState({ subscribeToAgentEvents: originalSubscribe });
    }
  });

  it('does not duplicate desktop target reads when the live approval becomes durable', async () => {
    const { pending, preview } = desktopApprovalFixture();
    const originalSubscribe = useMessagesStore.getState().subscribeToAgentEvents;
    useMessagesStore.setState({ subscribeToAgentEvents: vi.fn().mockResolvedValue(undefined) });
    let finishSend!: () => void;
    let finishPreview!: () => void;
    const sending = new Promise<void>((resolve) => { finishSend = resolve; });
    const inspecting = new Promise<void>((resolve) => { finishPreview = resolve; });
    let sent = false;
    let durable = false;
    let previewReady = false;
    let preflights = 0;
    const commands: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd } = JSON.parse(init?.body as string);
      commands.push(cmd);
      if (cmd === 'send_message') {
        sent = true;
        await sending;
        return new Response(JSON.stringify({ ok: true, data: pending }));
      }
      if (cmd === 'preflight_pending_desktop_action') {
        preflights++;
        // Match the native adapter's one-at-a-time, bounded observation gate.
        if (preflights > 1 && !previewReady) return new Response(JSON.stringify({ ok: false,
          error: 'TARGET_BUSY: Another trusted desktop operation is in progress' }));
        await inspecting;
        return new Response(JSON.stringify({ ok: true, data: preview }));
      }
      return new Response(JSON.stringify({ ok: true, data: cmd === 'get_messages' && durable ? [pending] : [] }));
    });
    useSessionsStore.setState({ sessions: [], activeSessionId: 'session-1', activeSession: makeSession('session-1', 'Demo') });
    try {
      render(<ChatArea workbenchOpen />);
      await userEvent.type(screen.getByPlaceholderText('给 AngelBot 发消息…'), '填写当前记录');
      await userEvent.click(screen.getByRole('button', { name: '发送' }));
      await waitFor(() => expect(sent).toBe(true));
      act(() => useMessagesStore.setState({ liveMessageId: pending.id, liveBlocks: [{
        kind: 'tool_call', index: 0, iterationId: 0, status: 'needs_approval',
        callId: 'field-call', toolName: 'set_trusted_app_text', arguments: { field_ref: 'mock-field-ref', text: '计划内容' },
      }] }));
      await waitFor(() => expect(preflights).toBe(1));
      expect(useMessagesStore.getState().liveTurn).toMatchObject({
        sessionId: 'session-1', pending: true, label: '待确认 · 修改应用输入框',
      });
      durable = true;
      await act(async () => finishSend());
      await screen.findByText(pending.content);
      expect(useMessagesStore.getState().liveTurn).toBeNull();
      previewReady = true;
      await act(async () => finishPreview());
      expect(preflights).toBe(1);
      await screen.findByText('计划内容');
      expect(screen.getByRole('button', { name: /^允许/ })).toBeEnabled();
      expect(screen.queryByRole('button', { name: '重新核对' })).not.toBeInTheDocument();
      expect(commands).not.toContain('resolve_agent_confirmation');
    } finally {
      await act(async () => { finishSend(); finishPreview(); });
      act(() => useMessagesStore.setState({ subscribeToAgentEvents: originalSubscribe }));
    }
  });

  it.each(['persisted', 'live'])('renders approved desktop continuation in the same conversation before its next confirmation settles: %s', async (source) => {
    const { pending, approved, preview } = desktopApprovalFixture();
    const next: Message = { ...pending, id: 'next-desktop-turn', content: '正在重新观察目标窗口。',
      taskRun: { ...pending.taskRun!, id: 'next-desktop-turn' },
      toolCalls: [{ id: 'check-call', name: 'operate_trusted_app_control', arguments: '{"action":"check","control_ref":"fresh-toggle-ref"}' }],
      toolResults: [{ callId: 'check-call', toolName: 'operate_trusted_app_control', success: false,
        output: 'Confirmation required', confirmationRequired: true, confirmationStatus: 'pending' }],
    };
    const nextApproved: Message = { ...next,
      taskRun: { ...next.taskRun!, status: 'continue_suggested', confirmationState: 'approved', completedStepCount: 1 },
      toolResults: [{ callId: 'check-call', toolName: 'operate_trusted_app_control', success: true,
        output: 'Confirmation approved: {"status":"verified","action":"check"}', confirmationRequired: false, confirmationStatus: 'approved' }],
    };
    const final: Message = { id: 'desktop-final', sessionId: 'session-1', role: 'assistant', content: '输入框与复选框已核对。', createdAt: Date.now() + 1 };
    const originalSubscribe = useMessagesStore.getState().subscribeToAgentEvents;
    useMessagesStore.setState({ subscribeToAgentEvents: vi.fn().mockResolvedValue(undefined) });
    let finishContinuation!: () => void;
    let finishSend!: () => void;
    const continuing = new Promise<void>((resolve) => { finishContinuation = resolve; });
    const sending = new Promise<void>((resolve) => { finishSend = resolve; });
    let sendStarted = false;
    let phase = 0;
    const preflightCalls: string[] = [];
    const continuationRequested = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd, args } = JSON.parse(init?.body as string);
      if (cmd === 'send_message') {
        sendStarted = true;
        await sending;
        return new Response(JSON.stringify({ ok: true, data: pending }));
      }
      if (cmd === 'preflight_pending_desktop_action') {
        preflightCalls.push(args.callId);
        return new Response(JSON.stringify({ ok: true, data: args.callId === 'field-call'
          ? preview : { ...preview, previewId: 'check-preview', operation: 'check', controlName: '确认项', text: null } }));
      }
      if (cmd === 'resolve_agent_confirmation') {
        phase = args.req.callId === 'field-call' ? 1 : 3;
        continuationRequested();
        if (phase === 1) { await continuing; phase = 2; }
        else phase = 4;
        return new Response(JSON.stringify({ ok: true, data: phase === 2 ? approved.toolResults![0] : nextApproved.toolResults![0] }));
      }
      const messages = phase === 0 ? source === 'live' ? [] : [pending] : phase === 1 ? [approved] : phase === 2 ? [approved, next]
        : phase === 3 ? [approved, nextApproved] : [approved, nextApproved, final];
      return new Response(JSON.stringify({ ok: true, data: cmd === 'get_messages' ? messages : [] }));
    });
    useSessionsStore.setState({ sessions: [], activeSessionId: 'session-1', activeSession: makeSession('session-1', 'Demo') });
    try {
      render(<ChatArea />);
      if (source === 'live') {
        await userEvent.type(screen.getByPlaceholderText('给 AngelBot 发消息…'), '处理当前窗口');
        await userEvent.click(screen.getByRole('button', { name: '发送' }));
        await waitFor(() => expect(sendStarted).toBe(true));
      }
      // A finished send retains its last live trace. Approving the durable
      // card must not revive that old approval in the new streaming anchor.
      act(() => useMessagesStore.setState({ liveMessageId: pending.id, liveBlocks: [{
        kind: 'tool_call', index: 0, iterationId: 0, status: 'needs_approval',
        callId: 'field-call', toolName: pending.toolCalls![0].name,
        arguments: JSON.parse(pending.toolCalls![0].arguments),
      }] }));
      await screen.findByText('计划内容');
      await userEvent.click(screen.getByRole('button', { name: /^允许/ }));
      await waitFor(() => expect(continuationRequested).toHaveBeenCalledTimes(1));
      expect(preflightCalls.filter((call) => call === 'field-call')).toHaveLength(1);
      await act(async () => finishSend());
      expect(useMessagesStore.getState().messages.filter((message) => message.role === 'assistant' && !message.content)).toHaveLength(1);
      act(() => useMessagesStore.setState({ liveMessageId: next.id,
        liveBlocks: [{ kind: 'text', index: 0, iterationId: 0, content: next.content }] }));
      expect(await screen.findByText(next.content)).toBeInTheDocument();
      expect(useSessionsStore.getState().activeSessionId).toBe(pending.sessionId);
      await act(async () => finishContinuation());
      await screen.findByText(/已核对目标：便笺（notes.exe） · 当前记录 · 确认项/);
      expect(screen.getAllByText(next.content)).toHaveLength(1);
      expect(screen.getAllByRole('button', { name: '允许勾选复选框一次' })).toHaveLength(1);
      await userEvent.click(screen.getByRole('button', { name: '允许勾选复选框一次' }));
      await screen.findByText(final.content);
      expect(continuationRequested).toHaveBeenCalledTimes(2);
      expect(vi.mocked(globalThis.fetch).mock.calls.map(([, init]) => JSON.parse(init?.body as string).cmd))
        .not.toContain('continue_agent_task');
      const approvals = vi.mocked(globalThis.fetch).mock.calls.map(([, init]) => JSON.parse(init?.body as string))
        .filter((request) => request.cmd === 'resolve_agent_confirmation').map((request) => request.args.req);
      expect(approvals.map((request) => [request.callId, request.previewId])).toEqual([
        ['field-call', 'field-preview'], ['check-call', 'check-preview'],
      ]);
      expect(screen.queryByRole('button', { name: /^允许/ })).not.toBeInTheDocument();
    } finally {
      await act(async () => { finishContinuation(); finishSend(); });
      useMessagesStore.setState({ subscribeToAgentEvents: originalSubscribe });
    }
  });

  it.each([
    { operation: 'field', source: 'persisted' }, { operation: 'image', source: 'persisted' },
    { operation: 'field', source: 'live' }, { operation: 'image', source: 'live' },
  ])('invalidates a consumed $operation preview from $source only when failed approval refresh proves the same call remains pending', async ({ operation, source }) => {
    const { pending, approved, preview } = desktopApprovalFixture();
    const isImage = operation === 'image';
    if (isImage) {
      for (const message of [pending, approved]) {
        message.toolCalls![0] = { id: 'field-call', name: 'observe_trusted_app_window', arguments: '{"mode":"image","app_id":"notes"}' };
        message.toolResults![0].toolName = 'observe_trusted_app_window';
      }
    }
    const readyText = isImage ? /已核对授权应用：便笺/ : '计划内容';
    const button = /^允许/;
    const originalSubscribe = useMessagesStore.getState().subscribeToAgentEvents;
    useMessagesStore.setState({ subscribeToAgentEvents: vi.fn().mockResolvedValue(undefined) });
    let preflights = 0;
    let approvals = 0;
    let sendStarted = false;
    let finishSend!: () => void;
    const sending = new Promise<void>((resolve) => { finishSend = resolve; });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd, args } = JSON.parse(init?.body as string);
      if (cmd === 'send_message') {
        sendStarted = true;
        await sending;
        return new Response(JSON.stringify({ ok: true, data: pending }));
      }
      if (cmd === 'preflight_pending_desktop_action') {
        preflights += 1;
        return new Response(JSON.stringify({ ok: true, data: { ...preview, operation,
          windowTitle: isImage ? null : preview.windowTitle, controlName: isImage ? null : preview.controlName,
          text: isImage ? null : preview.text, previewId: `preview-${preflights}` } }));
      }
      if (cmd === 'resolve_agent_confirmation') {
        approvals += 1;
        if (approvals === 1) throw new Error('Trusted application changed; inspect the target again');
        expect(args.req.previewId).toBe('preview-2');
        return new Response(JSON.stringify({ ok: true, data: approved.toolResults![0] }));
      }
      return new Response(JSON.stringify({ ok: true, data: cmd === 'get_messages'
        ? source === 'live' && approvals === 0 ? []
          : approvals < 2 ? [pending] : [{ ...approved, taskRun: undefined }] : [] }));
    });
    useSessionsStore.setState({ sessions: [], activeSessionId: 'session-1', activeSession: makeSession('session-1', 'Demo') });
    try {
      render(<ChatArea />);
      if (source === 'live') {
        await userEvent.type(screen.getByPlaceholderText('给 AngelBot 发消息…'), '处理当前窗口');
        await userEvent.click(screen.getByRole('button', { name: '发送' }));
        await waitFor(() => expect(sendStarted).toBe(true));
        act(() => useMessagesStore.setState({ liveMessageId: pending.id, liveBlocks: [{
          kind: 'tool_call', index: 0, iterationId: 0, status: 'needs_approval',
          callId: 'field-call', toolName: pending.toolCalls![0].name,
          arguments: JSON.parse(pending.toolCalls![0].arguments),
        }] }));
      }
      await screen.findByText(readyText);
      await userEvent.click(screen.getByRole('button', { name: button }));
      await waitFor(() => expect(screen.queryByLabelText('运行控制')).not.toBeInTheDocument());
      expect(approvals).toBe(1);
      expect(preflights).toBe(1);
      expect(screen.getByRole('button', { name: button })).toBeDisabled();
      expect(screen.getByRole('alert')).toHaveTextContent('重新核对');
      expect(useMessagesStore.getState().messages[0].toolResults?.[0].confirmationStatus).toBe('pending');
      await userEvent.click(screen.getByRole('button', { name: '重新核对' }));
      await screen.findByText(readyText);
      await userEvent.click(screen.getByRole('button', { name: button }));
      await waitFor(() => expect(approvals).toBe(2));
      expect(preflights).toBe(2);
    } finally {
      await act(async () => finishSend());
      useMessagesStore.setState({ subscribeToAgentEvents: originalSubscribe });
    }
  });

  it('does not continue the agent after an approved draft has an unknown result', async () => {
    useSettingsStore.setState((state) => ({ activeProfile: { ...state.activeProfile, name: 'Mira', personaNotes: '热茶' } }));
    usePreferencesStore.setState((state) => ({ preferences: { ...state.preferences, evolutionEnabled: false,
      habits: { ...state.preferences.habits, responseLanguage: 'en-US', useLongTermMemory: false } } }));
    const pending: Message = {
      id: 'msg-draft-confirmation',
      sessionId: 'session-1',
      role: 'assistant',
      content: '请确认填写草稿。',
      createdAt: Date.now(),
      toolCalls: [{
        id: 'draft-call', name: 'prepare_message_draft',
        arguments: JSON.stringify({ app_id: 'forged-app', text: 'model-authored draft' }),
      }],
      toolResults: [{
        callId: 'draft-call', toolName: 'prepare_message_draft', success: false,
        output: "Confirmation required before executing side-effect tool 'prepare_message_draft'.",
        confirmationRequired: true, confirmationStatus: 'pending',
      }],
    };
    const settled: Message = {
      ...pending,
      toolResults: [{
        callId: 'draft-call', toolName: 'prepare_message_draft', success: false,
        output: 'Error: {"code":"RESULT_UNKNOWN","message":"inspect before retrying"}',
        error: 'Error: {"code":"RESULT_UNKNOWN","message":"inspect before retrying"}',
        confirmationRequired: false,
      }],
    };
    let resolved = false;
    let resolvedPreviewId: string | undefined;
    let interaction: unknown;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd: command, args } = JSON.parse(init?.body as string) as {
        cmd: string;
        args?: { req?: { previewId?: string; interaction?: unknown } };
      };
      if (command === 'preflight_pending_desktop_action') {
        return new Response(JSON.stringify({ ok: true, data: {
          previewId: 'attested-preview-1', operation: 'draft', appDisplayName: '便笺', executableName: 'notes.exe',
          windowTitle: '当前便笺', controlName: '正文', text: 'private draft',
          expiresAt: Date.now() + 60_000,
        } }));
      }
      if (command === 'resolve_agent_confirmation') {
        resolved = true;
        resolvedPreviewId = args?.req?.previewId;
        interaction = args?.req?.interaction;
        return new Response(JSON.stringify({ ok: true, data: settled.toolResults![0] }));
      }
      if (command === 'get_messages') {
        return new Response(JSON.stringify({ ok: true, data: resolved ? [settled] : [pending] }));
      }
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    useSessionsStore.setState({
      sessions: [], activeSessionId: 'session-1', activeSession: makeSession('session-1', 'Demo'),
    });
    useMessagesStore.setState({ messages: [pending] });

    render(<ChatArea />);
    expect(await screen.findByText('private draft')).toBeInTheDocument();
    expect(screen.getByText(/便笺（notes.exe）/)).toBeInTheDocument();
    expect(screen.queryByText('model-authored draft')).not.toBeInTheDocument();
    expect(screen.queryByText('forged-app')).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: '允许一次' }));
    expect(await screen.findByRole('button', { name: /有操作结果待核对/ })).toBeInTheDocument();
    expect(resolvedPreviewId).toBe('attested-preview-1');
    expect(interaction).toMatchObject({ personality: { name: 'Mira', supplement: '热茶' },
      preferences: { responseLanguage: 'en-US', useLongTermMemory: false, evolutionEnabled: false }, thinkingEffort: 'medium' });
    const commands = vi.mocked(globalThis.fetch).mock.calls.map(([, init]) =>
      (JSON.parse(init?.body as string) as { cmd: string }).cmd,
    );
    expect(commands).not.toContain('continue_agent_task');
  });

  it('does not allow approval of a persisted desktop draft without backend preflight', async () => {
    const pending: Message = {
      id: 'msg-draft-missing-text',
      sessionId: 'session-1',
      role: 'assistant',
      content: '请确认填写草稿。',
      createdAt: Date.now(),
      toolCalls: [{ id: 'draft-call', name: 'prepare_message_draft', arguments: '{"app_id":"notes"}' }],
      toolResults: [{
        callId: 'draft-call', toolName: 'prepare_message_draft', success: false,
        output: 'Confirmation required', confirmationRequired: true, confirmationStatus: 'pending',
      }],
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const command = (JSON.parse(init?.body as string) as { cmd: string }).cmd;
      if (command === 'get_messages') {
        return new Response(JSON.stringify({ ok: true, data: [pending] }));
      }
      if (command === 'preflight_pending_desktop_action') {
        return new Response(JSON.stringify({ ok: false, error: 'No unique edit target' }));
      }
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    useSessionsStore.setState({
      sessions: [], activeSessionId: 'session-1', activeSession: makeSession('session-1', 'Demo'),
    });
    useMessagesStore.setState({ messages: [pending] });

    render(<ChatArea />);
    expect(await screen.findByRole('alert')).toHaveTextContent('无法核对目标窗口或草稿内容');
    expect(screen.getByRole('button', { name: '允许一次' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '拒绝' })).toBeEnabled();
  });

  it('shows explicit clearing only from attested generic field text in a persisted confirmation', async () => {
    const pending: Message = {
      id: 'msg-field-confirmation', sessionId: 'session-1', role: 'assistant',
      content: '请核对输入框。', createdAt: Date.now(),
      toolCalls: [{ id: 'field-call', name: 'set_trusted_app_text', arguments: JSON.stringify({
        app_id: 'forged-app', field_ref: 'forged-ref', text: 'model-authored text',
      }) }],
      toolResults: [{
        callId: 'field-call', toolName: 'set_trusted_app_text', success: false,
        output: 'Confirmation required', confirmationRequired: true, confirmationStatus: 'pending',
      }],
    };
    let approvedPreviewId: string | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd, args } = JSON.parse(init?.body as string) as {
        cmd: string; args?: { req?: { previewId?: string } };
      };
      if (cmd === 'get_messages') return new Response(JSON.stringify({ ok: true, data: [pending] }));
      if (cmd === 'preflight_pending_desktop_action') {
        return new Response(JSON.stringify({ ok: true, data: {
          previewId: 'attested-field', operation: 'field', appDisplayName: '记事本',
          executableName: 'notepad.exe', windowTitle: '当前记录', controlName: '正文',
          text: '', expiresAt: Date.now() + 60_000,
        } }));
      }
      if (cmd === 'resolve_agent_confirmation') {
        approvedPreviewId = args?.req?.previewId;
        return new Response(JSON.stringify({ ok: true, data: {
          callId: 'field-call', toolName: 'set_trusted_app_text', success: true,
          output: '{"status":"verified"}',
        } }));
      }
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    useSessionsStore.setState({
      sessions: [], activeSessionId: 'session-1', activeSession: makeSession('session-1', 'Demo'),
    });
    useMessagesStore.setState({ messages: [pending] });

    render(<ChatArea />);
    expect(await screen.findByText('待确认操作：清空输入框')).toBeInTheDocument();
    expect(screen.getByText(/将删除这个输入框中的全部内容/)).toHaveTextContent('无法通过 AngelBot 自动恢复');
    expect(screen.getByText(/将修改这一个输入框/)).toBeInTheDocument();
    expect(screen.queryByText('model-authored text')).not.toBeInTheDocument();
    expect(screen.queryByText('forged-app')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '允许清空一次' }));
    await waitFor(() => expect(approvedPreviewId).toBe('attested-field'));
  });

  it.each([
    { action: 'invoke', label: '调用控件' }, { action: 'select', label: '选中控件' },
    { action: 'choose', label: '选择下拉项' },
    { action: 'expand', label: '展开控件' }, { action: 'collapse', label: '收起控件' },
    { action: 'scrollup', label: '向上小幅滚动' }, { action: 'scrolldown', label: '向下小幅滚动' },
    { action: 'check', label: '勾选复选框' }, { action: 'uncheck', label: '取消勾选复选框' },
    { action: 'image', label: '发送图像' },
  ])('uses the same attested approval for a persisted $action request', async ({ action, label }) => {
    const isImage = action === 'image';
    const toolName = isImage ? 'observe_trusted_app_window' : 'operate_trusted_app_control';
    const targetName = action === 'scrollup' || action === 'scrolldown' ? '正文浏览区' : '发送';
    const pending: Message = {
      id: 'msg-invoke-confirmation', sessionId: 'session-1', role: 'assistant',
      content: '请核对控件。', createdAt: Date.now(),
      toolCalls: [{ id: 'invoke-call', name: toolName, arguments: JSON.stringify(isImage
        ? { app_id: 'forged-app', mode: 'image', name: 'FORGED_TARGET', data: 'RAW_IMAGE_CANARY' }
        : { app_id: 'forged-app', control_ref: 'forged-ref', action, name: 'Safe button', option: 'FORGED_OPTION' }) }],
      toolResults: [{
        callId: 'invoke-call', toolName, success: false,
        output: 'Confirmation required', confirmationRequired: true, confirmationStatus: 'pending',
      }],
    };
    let approvedPreviewId: string | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd, args } = JSON.parse(init?.body as string) as {
        cmd: string; args?: { req?: { previewId?: string } };
      };
      if (cmd === 'get_messages') return new Response(JSON.stringify({ ok: true, data: [pending] }));
      if (cmd === 'preflight_pending_desktop_action') {
        return new Response(JSON.stringify({ ok: true, data: {
          previewId: 'attested-invoke', operation: action, appDisplayName: '邮件',
          executableName: 'mail.exe', windowTitle: isImage ? null : '新邮件', controlName: isImage ? null : targetName,
          option: action === 'choose' ? '归档' : null,
          text: null, expiresAt: Date.now() + 60_000,
        } }));
      }
      if (cmd === 'resolve_agent_confirmation') {
        approvedPreviewId = args?.req?.previewId;
        return new Response(JSON.stringify({ ok: true, data: {
          callId: 'invoke-call', toolName, success: true,
          output: isImage ? '已观察已授权应用的单个窗口图像。' : JSON.stringify({ status: action === 'invoke' ? 'dispatched' : 'verified', action,
            ...(action === 'choose' ? { choice: { controlName: targetName, option: '归档', expanded: false } } : {}) }),
        } }));
      }
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    useSessionsStore.setState({
      sessions: [], activeSessionId: 'session-1', activeSession: makeSession('session-1', 'Demo'),
    });
    useMessagesStore.setState({ messages: [pending] });

    render(<ChatArea />);
    expect(await screen.findByText(isImage ? /已核对授权应用：邮件（mail.exe）/ : new RegExp(`邮件（mail.exe） · 新邮件 · ${targetName}`))).toBeInTheDocument();
    expect(screen.getByText(isImage ? /窗口可能包含私人内容/ : /可能触发发送、删除等后果/)).toBeInTheDocument();
    if (action === 'check' || action === 'uncheck') {
      expect(screen.getByText(/已达到目标状态则不重复操作；最多切换一次/)).toBeInTheDocument();
    }
    if (action === 'choose') {
      expect(screen.getByText(/将选择选项“归档”/)).toHaveTextContent('本次批准包含展开、精确选择、状态核验及收起');
      expect(screen.getByText(/只接受该下拉框中唯一可见的匹配选项/)).toBeInTheDocument();
    }
    expect(screen.queryByText(/FORGED_OPTION/)).not.toBeInTheDocument();
    expect(screen.queryByText('将填写的内容')).not.toBeInTheDocument();
    expect(screen.queryByText('forged-app')).not.toBeInTheDocument();
    expect(screen.queryByText('Safe button')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /等待确认/ }));
    expect(screen.getByText(isImage ? '授权应用以实时预检卡片为准；本次核对不读取或截取窗口。' : '目标窗口和待操作控件以实时预检卡片为准。')).toBeInTheDocument();
    expect(screen.queryByText('forged-ref')).not.toBeInTheDocument();
    expect(screen.queryByText('Safe button')).not.toBeInTheDocument();
    expect(screen.queryByText(/FORGED_TARGET|RAW_IMAGE_CANARY|未命名窗口|未命名控件/)).not.toBeInTheDocument();
    await userEvent.click(within(screen.getByRole('dialog', { name: '执行记录' })).getByRole('button', { name: '关闭' }));
    await userEvent.click(screen.getByRole('button', { name: `允许${label}一次` }));
    await waitFor(() => expect(approvedPreviewId).toBe('attested-invoke'));
  });

  it.each([undefined, '', 'x'.repeat(81)])('refuses an incomplete attested dropdown option: %j', async (option) => {
    const pending: Message = {
      id: 'msg-choice-confirmation', sessionId: 'session-1', role: 'assistant', content: '', createdAt: Date.now(),
      toolCalls: [{ id: 'choice-call', name: 'operate_trusted_app_control', arguments: '{"action":"choose","option":"MODEL_OPTION"}' }],
      toolResults: [{ callId: 'choice-call', toolName: 'operate_trusted_app_control', success: false,
        output: 'Confirmation required', confirmationRequired: true, confirmationStatus: 'pending' }],
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd } = JSON.parse(init?.body as string) as { cmd: string };
      return new Response(JSON.stringify({ ok: true, data: cmd === 'get_messages' ? [pending]
        : cmd === 'preflight_pending_desktop_action' ? {
          previewId: 'incomplete-choice', operation: 'choose', appDisplayName: '列表验收', executableName: 'fixture.exe',
          windowTitle: '选项', controlName: '下拉框', text: null, option, expiresAt: Date.now() + 60_000,
        } : [] }));
    });
    useSessionsStore.setState({ sessions: [], activeSessionId: 'session-1', activeSession: makeSession('session-1', 'Demo') });
    useMessagesStore.setState({ messages: [pending] });
    render(<ChatArea />);
    expect(await screen.findByRole('alert')).toHaveTextContent('无法核对');
    expect(screen.getByRole('button', { name: '允许选择下拉项一次' })).toBeDisabled();
    expect(screen.queryByText(/MODEL_OPTION/)).not.toBeInTheDocument();
  });

  it.each([
    { toolName: 'operate_trusted_app_control', arguments: '{}' },
    { toolName: 'operate_trusted_app_control', arguments: '{"action":"unknown"}' },
    { toolName: 'operate_trusted_app_control', arguments: '{"action":"ScrollUp"}' },
    { toolName: 'operate_trusted_app_control', arguments: '{"action":"scroll_up"}' },
    { toolName: 'operate_trusted_app_control', arguments: '{"action":"toggle"}' },
    { toolName: 'operate_trusted_app_control', arguments: '{"action":"Check"}' },
    { toolName: 'invoke_trusted_app_control', arguments: '{"action":"invoke"}' },
    { toolName: 'observe_trusted_app_window', arguments: '{"mode":"Image"}' },
    { toolName: 'observe_trusted_app_window', arguments: '{' },
  ])('fails closed for persisted invalid or legacy $toolName without target inspection', async ({ toolName, arguments: args }) => {
    const pending: Message = {
      id: 'msg-blocked-control', sessionId: 'session-1', role: 'assistant', content: '', createdAt: Date.now(),
      toolCalls: [{ id: 'blocked-call', name: toolName, arguments: args }],
      toolResults: [{ callId: 'blocked-call', toolName, success: false, output: 'Confirmation required',
        confirmationRequired: true, confirmationStatus: 'pending' }],
    };
    const commands: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd } = JSON.parse(init?.body as string) as { cmd: string };
      commands.push(cmd);
      return new Response(JSON.stringify({ ok: true, data: cmd === 'get_messages' ? [pending] : [] }));
    });
    useSessionsStore.setState({ sessions: [], activeSessionId: 'session-1', activeSession: makeSession('session-1', 'Demo') });
    useMessagesStore.setState({ messages: [pending] });
    render(<ChatArea />);
    expect(await screen.findByRole('alert')).toHaveTextContent('请求动作缺失、无效或已停用');
    expect(screen.getByRole('button', { name: '允许一次' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: '重新核对' })).not.toBeInTheDocument();
    expect(commands).not.toContain('preflight_pending_desktop_action');
    expect(commands).not.toContain('resolve_agent_confirmation');
  });

  it.each([
    { toolName: 'set_trusted_app_text', operation: 'field', text: '', button: '允许清空一次',
      explanation: '操作停止后输入框可能已改变；请先去目标应用核对，勿自动重试。' },
    { toolName: 'operate_trusted_app_control', operation: 'invoke', text: null, button: '允许调用控件一次',
      explanation: '操作停止后控件可能已被触发；请重新观察目标确认结果，勿自动重试。' },
    { toolName: 'operate_trusted_app_control', operation: 'select', text: null, button: '允许选中控件一次',
      explanation: '操作停止后控件可能已被触发；请重新观察目标确认结果，勿自动重试。' },
    { toolName: 'operate_trusted_app_control', operation: 'expand', text: null, button: '允许展开控件一次',
      explanation: '操作停止后控件可能已被触发；请重新观察目标确认结果，勿自动重试。' },
    { toolName: 'operate_trusted_app_control', operation: 'collapse', text: null, button: '允许收起控件一次',
      explanation: '操作停止后控件可能已被触发；请重新观察目标确认结果，勿自动重试。' },
    { toolName: 'operate_trusted_app_control', operation: 'choose', text: null, button: '允许选择下拉项一次',
      explanation: '操作停止后控件可能已被触发；请重新观察目标确认结果，勿自动重试。' },
    { toolName: 'operate_trusted_app_control', operation: 'scrollup', text: null, button: '允许向上小幅滚动一次',
      explanation: '操作停止后控件可能已被触发；请重新观察目标确认结果，勿自动重试。' },
    { toolName: 'operate_trusted_app_control', operation: 'scrolldown', text: null, button: '允许向下小幅滚动一次',
      explanation: '操作停止后控件可能已被触发；请重新观察目标确认结果，勿自动重试。' },
    { toolName: 'operate_trusted_app_control', operation: 'check', text: null, button: '允许勾选复选框一次',
      explanation: '操作停止后控件可能已被触发；请重新观察目标确认结果，勿自动重试。' },
    { toolName: 'operate_trusted_app_control', operation: 'uncheck', text: null, button: '允许取消勾选复选框一次',
      explanation: '操作停止后控件可能已被触发；请重新观察目标确认结果，勿自动重试。' },
    { toolName: 'mcp_browser__browser_click_a1b2c3d4', operation: 'mcp', text: null, button: '允许一次',
      explanation: '外部操作可能已部分生效；请先检查目标应用或服务，再决定是否发起新操作。不要重复批准或自动重试。' },
    { toolName: 'run_project_command', operation: 'command', text: null, button: '允许一次',
      explanation: '命令可能已经改变工作区。请先核对文件和运行结果，再决定是否发起新的命令。' },
  ])('does not repeat $operation approval when both confirmation and refresh fail', async ({ toolName, operation, text, button, explanation }) => {
    const pending: Message = {
      id: 'msg-field-uncertain', sessionId: 'session-1', role: 'assistant',
      content: '请核对输入框。', createdAt: Date.now(),
      taskRun: {
        id: 'msg-field-uncertain', goal: 'Fill field', status: 'awaiting_confirmation',
        plan: [], confirmationState: 'pending', resumable: true,
        stepCount: 1, completedStepCount: 0,
      },
      toolCalls: [{ id: 'field-call', name: toolName, arguments: JSON.stringify(
        operation === 'command' ? { command: 'python', args: ['verify.py'] } : { action: operation, text: 'model text' },
      ) }],
      toolResults: [{
        callId: 'field-call', toolName, success: false,
        output: 'Confirmation required', confirmationRequired: true, confirmationStatus: 'pending',
      }],
    };
    let approvalAttempted = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd } = JSON.parse(init?.body as string) as { cmd: string };
      if (cmd === 'get_messages') {
        if (approvalAttempted) throw new Error('durable refresh unavailable');
        return new Response(JSON.stringify({ ok: true, data: [pending] }));
      }
      if (cmd === 'preflight_pending_desktop_action') {
        return new Response(JSON.stringify({ ok: true, data: {
          previewId: 'field-preview', operation, appDisplayName: '记事本',
          executableName: 'notepad.exe', windowTitle: '当前记录', controlName: '正文',
          option: operation === 'choose' ? '第二项' : null,
          text, expiresAt: Date.now() + 60_000,
        } }));
      }
      if (cmd === 'resolve_agent_confirmation') {
        approvalAttempted = true;
        throw new Error('IPC result lost');
      }
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    useSessionsStore.setState({
      sessions: [], activeSessionId: 'session-1', activeSession: makeSession('session-1', 'Demo'),
    });
    useMessagesStore.setState({ messages: [pending] });

    render(<ChatArea />);
    if (operation !== 'mcp' && operation !== 'command') await screen.findByText(/已核对目标：记事本/);
    await userEvent.click(await screen.findByRole('button', { name: button }));

    const review = await screen.findByRole('region', { name: '核对操作结果' });
    expect(review).toHaveTextContent(operation === 'command' ? '工作区文件可能已改动'
      : operation === 'field' ? '输入框可能已改动'
      : '操作可能已经生效');
    expect(screen.queryByText(explanation)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: button })).not.toBeInTheDocument();
    const local = useMessagesStore.getState().messages.find((message) => message.id === pending.id);
    expect(local?.toolResults?.find((result) => result.callId === 'field-call')?.error).toContain('RESULT_UNKNOWN');
    expect(local?.taskRun?.resumable).toBe(false);
  });

  it('blocks remaining approvals while an earlier write remains unknown', async () => {
    const unknown = {
      callId: 'field-call', toolName: 'set_trusted_app_text', success: false,
      output: 'Error: {"code":"RESULT_UNKNOWN","message":"inspect field"}',
      error: 'Error: {"code":"RESULT_UNKNOWN","message":"inspect field"}',
      confirmationRequired: false,
    };
    const pending: Message = {
      id: 'msg-two-steps', sessionId: 'session-1', role: 'assistant',
      content: '还有一步等待确认。', createdAt: Date.now(),
      toolCalls: [
        { id: 'field-call', name: 'set_trusted_app_text', arguments: '{}' },
        { id: 'file-call', name: 'write_file', arguments: '{"path":"notes.txt","content":"ok"}' },
      ],
      toolResults: [unknown, {
        callId: 'file-call', toolName: 'write_file', success: false,
        output: 'Confirmation required', confirmationRequired: true, confirmationStatus: 'pending',
      }],
    };
    const settled: Message = {
      ...pending,
      taskRun: {
        id: pending.id, goal: 'Two steps', status: 'needs_attention',
        plan: [], confirmationState: 'approved', resumable: false,
        stepCount: 2, completedStepCount: 1,
      },
      toolResults: [unknown, {
        callId: 'file-call', toolName: 'write_file', success: true,
        output: 'Confirmation approved: file written', confirmationRequired: false,
        confirmationStatus: 'approved',
      }],
    };
    let approved = false;
    const commands: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { cmd } = JSON.parse(init?.body as string) as { cmd: string };
      commands.push(cmd);
      if (cmd === 'get_messages') return new Response(JSON.stringify({ ok: true, data: approved ? [settled] : [pending] }));
      if (cmd === 'resolve_agent_confirmation') {
        approved = true;
        return new Response(JSON.stringify({ ok: true, data: settled.toolResults![1] }));
      }
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    useSessionsStore.setState({
      sessions: [], activeSessionId: 'session-1', activeSession: makeSession('session-1', 'Demo'),
    });
    useMessagesStore.setState({ messages: [pending] });

    render(<ChatArea />);
    const allow = await screen.findByRole('button', { name: '允许一次' });
    expect(allow).toBeDisabled();
    await userEvent.click(allow);
    expect(commands).not.toContain('resolve_agent_confirmation');
    expect(commands).not.toContain('continue_agent_task');
    expect(screen.getByText('操作停止后输入框可能已改变；请先去目标应用核对，勿自动重试。')).toBeInTheDocument();
  });

  it('rejects a pending side-effect step without presenting the user decision as a failure', async () => {
    const messages: Message[] = [{
      id: 'msg-approval',
      sessionId: 'session-1',
      role: 'assistant',
      content: 'This action needs approval.',
      createdAt: Date.now(),
      toolCalls: [{
        id: 'call-approval',
        name: 'write_file',
        arguments: JSON.stringify({ path: 'notes.txt', content: 'hello' }),
      }],
      toolResults: [{
        callId: 'call-approval',
        toolName: 'write_file',
        success: false,
        output: "Confirmation required before executing side-effect tool 'write_file'.",
        error: "Confirmation required before executing side-effect tool 'write_file'.",
        confirmationRequired: true,
        confirmationStatus: 'pending',
      }],
    }];
    const resumedMessages: Message[] = [{
      ...messages[0],
      toolResults: [{
        ...messages[0].toolResults![0],
        output: "Confirmation rejected: user rejected side-effect tool 'write_file'.",
        error: "Confirmation rejected: user rejected side-effect tool 'write_file'.",
        confirmationRequired: false,
        confirmationStatus: 'rejected',
      }],
    }];
    let confirmationResolved = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const command = (JSON.parse(init?.body as string) as { cmd: string }).cmd;
      if (command === 'resolve_agent_confirmation') {
        confirmationResolved = true;
        return new Response(JSON.stringify({
          ok: true,
          data: {
            callId: 'call-approval',
            toolName: 'write_file',
            success: false,
            output: "Confirmation rejected: user rejected side-effect tool 'write_file'.",
            error: "Confirmation rejected: user rejected side-effect tool 'write_file'.",
            confirmationRequired: false,
            confirmationStatus: 'rejected',
          },
        }));
      }
      if (command === 'get_messages') {
        return new Response(JSON.stringify({
          ok: true,
          data: confirmationResolved ? resumedMessages : messages,
        }));
      }
      return new Response(JSON.stringify({ ok: true, data: [] }));
    });
    useSessionsStore.setState({
      sessions: [],
      activeSessionId: 'session-1',
      activeSession: makeSession('session-1', 'Demo'),
    });
    useMessagesStore.setState({ messages });

    render(<ChatArea />);
    await userEvent.click(await screen.findByRole('button', { name: '拒绝' }));

    await waitFor(() => {
      const commands = vi.mocked(globalThis.fetch).mock.calls.map(([, init]) =>
        (JSON.parse(init?.body as string) as { cmd: string }).cmd,
      );
      expect(commands).toContain('resolve_agent_confirmation');
    });
    const commands = vi.mocked(globalThis.fetch).mock.calls.map(([, init]) =>
      (JSON.parse(init?.body as string) as { cmd: string }).cmd,
    );
    expect(commands).not.toContain('continue_agent_task');
    // The rejected action remains visible, but rejection is not an execution failure.
    expect(await screen.findByText('已按你的决定取消操作')).toBeInTheDocument();
    expect(screen.queryByText('有步骤失败')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '拒绝' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /已按你的决定取消操作/ }));
    expect(screen.getByText('已拒绝')).toBeInTheDocument();
    expect(screen.getByText('你已拒绝这项操作；未执行该请求，不会自动重试。')).toBeInTheDocument();
    expect(screen.queryByText(/此操作未完成：/)).not.toBeInTheDocument();
    const rejection = "Confirmation rejected: user rejected side-effect tool 'write_file'.";
    expect(screen.queryByText(rejection)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '查看工具输出' }));
    expect(screen.getByText(rejection)).toBeInTheDocument();
    expect(document.querySelector('.agent-step-output.error')).toBeNull();

    // An actual failed action in the same turn must not be hidden by a rejection.
    useMessagesStore.setState({ messages: [{
      ...resumedMessages[0],
      toolCalls: [...resumedMessages[0].toolCalls!, { id: 'failed-read', name: 'read_file', arguments: '{}' }],
      toolResults: [...resumedMessages[0].toolResults!, {
        callId: 'failed-read', toolName: 'read_file', success: false, output: 'File unavailable',
      }],
    }] });
    expect(await screen.findByText('有步骤失败')).toBeInTheDocument();
  });
});
