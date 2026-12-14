import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createRef, useState } from 'react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComposerInput, type ComposerInputProps, type ComposerInputHandle, type ComposerSendResult } from './ComposerInput';
import {
  chatgptPlanModels,
  getAgentExecutionPermission,
  getSessionExecutionPermission,
  setSessionExecutionPermission,
  type AgentExecutionPermission,
  setAgentExecutionPermission,
} from '$lib/commands/settings';
import { useThinkingEffortStore } from '$stores/thinkingEffort';
import { useConversationModelOptionsStore } from '$stores/conversationModelOptions';
import { useExecutionPermissionStore } from '$stores/executionPermission';
import { usePreferencesStore } from '$stores/preferences';
import { useSettingsStore } from '$stores/settings';
import { ExecutionPermissionSettings } from '../Settings/pages/ExecutionPermissionSettings';
import { extractDocumentText } from '$lib/commands/message';

vi.mock('$lib/commands/message', () => ({ extractDocumentText: vi.fn() }));

vi.mock('$lib/commands/settings', () => ({
  chatgptPlanModels: vi.fn(),
  getAgentExecutionPermission: vi.fn(),
  getSessionExecutionPermission: vi.fn(),
  setSessionExecutionPermission: vi.fn(),
  setAgentExecutionPermission: vi.fn(),
}));

const sessionRead = vi.mocked(getSessionExecutionPermission);
const sessionWrite = vi.mocked(setSessionExecutionPermission);
const getPermissionMock = vi.mocked(getAgentExecutionPermission);
const setPermissionMock = vi.mocked(setAgentExecutionPermission);

describe('ComposerInput execution permission', () => {
  const originalSettings = useSettingsStore.getState();
  afterEach(() => {
    useSettingsStore.setState(originalSettings);
    useExecutionPermissionStore.setState(useExecutionPermissionStore.getInitialState());
  });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('MODE', 'development');
    useExecutionPermissionStore.setState({ sessions: {} });
    sessionRead.mockResolvedValue(null);
    sessionWrite.mockImplementation(async (_, option) => option);
    setPermissionMock.mockImplementation(async (permission) => permission);
    useThinkingEffortStore.setState({ effort: 'medium', legacyEffort: false });
    useConversationModelOptionsStore.setState({ defaultFastMode: undefined, conversations: {} });
    useSettingsStore.setState({ activeApiConfig: {
      ...useSettingsStore.getInitialState().activeApiConfig,
      provider: 'openai', model: 'gpt-6-luna', protocol: 'openai_responses',
      reasoning: { options: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'medium' },
    } });
    useExecutionPermissionStore.setState({ permission: null, loading: true, saving: false, error: null });
  });

  it('recovers the persisted permission after an initial settings read failure', async () => {
    getPermissionMock
      .mockRejectedValueOnce(new Error('Dev HTTP is still starting'))
      .mockResolvedValue('full_access');

    render(
      <ComposerInput sessionId="startup"
        value=""
        onChange={vi.fn()}
        onSend={vi.fn()}
        isStreaming={false}
        soundEnabled={false}
        onSoundToggle={vi.fn()}
      />,
    );

    await waitFor(() => expect(getPermissionMock).toHaveBeenCalledTimes(2), { timeout: 3_000 });
    await userEvent.setup().click(screen.getByRole('button', { name: /^对话选项 .*完全访问$/ }));
    await userEvent.setup().click(screen.getByRole('button', { name: '更改执行权限 · 完全访问' }));
    const permission = within(screen.getByRole('group', { name: '执行权限' }));
    const fullAccess = permission.getByRole('button', { name: '完全访问' });
    expect(fullAccess).toHaveAttribute('aria-pressed', 'true');
    expect(fullAccess).toHaveAccessibleDescription('自动调用已授权工具。受保护操作仍需确认。');
    expect(permission.getByRole('button', { name: '工作区自动' })).toHaveAccessibleDescription(/已授权目录新建、修改或覆盖文件.*已启用的 MCP/);
  });

  it('keeps advanced model and reasoning choices behind one clear disclosure', async () => {
    const user = userEvent.setup();
    getPermissionMock.mockResolvedValue('ask');

    render(
      <ComposerInput
        sessionId="configured-session"
        value=""
        onChange={vi.fn()}
        onSend={vi.fn()}
        isStreaming={false}
        soundEnabled={false}
        onSoundToggle={vi.fn()}
      />,
    );

    expect(screen.queryByRole('button', { name: '深入' })).not.toBeInTheDocument();
    const options = screen.getByRole('button', { name: /^对话选项 / });
    expect(screen.queryByText('请求批准')).not.toBeInTheDocument();
    await user.click(options);
    expect(screen.getByRole('button', { name: '深入' })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: '可用工具' })).not.toBeInTheDocument();
    const permissions = screen.getByRole('button', { name: '更改执行权限 · 请求批准' });
    expect(screen.queryByRole('button', { name: '完全访问' })).not.toBeInTheDocument();
    await user.click(permissions);
    expect(screen.getByRole('button', { name: '请求批准' })).toHaveAttribute('aria-pressed', 'true');
    await user.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: '更改执行权限 · 请求批准' })).toHaveFocus();
    const slider = screen.getByRole('slider', { name: '思考强度' });
    expect(slider).toHaveAttribute('aria-valuetext', '平衡');
    fireEvent.change(slider, { target: { value: '3' } });
    expect(slider).toHaveAttribute('aria-valuetext', '深入');

    await user.click(screen.getByRole('button', { name: '超高' }));
    expect(useConversationModelOptionsStore.getState().conversations['configured-session']?.thinkingEffort).toBe('xhigh');
    expect(useThinkingEffortStore.getState().effort).toBe('medium');
    const reasoningModel = useSettingsStore.getState().activeApiConfig;
    act(() => useSettingsStore.setState({ activeApiConfig: {
      ...reasoningModel, model: 'gpt-4.1', reasoning: { options: [], default_effort: null },
    } }));
    expect(screen.queryByRole('button', { name: '超高' })).not.toBeInTheDocument();
    expect(screen.getByText('当前模型没有可调的思考强度。')).toBeInTheDocument();
    act(() => useSettingsStore.setState({ activeApiConfig: reasoningModel }));
    const restoredEffort = screen.getByRole('button', { name: '超高' });
    expect(restoredEffort).toHaveAttribute('aria-pressed', 'true');
    restoredEffort.focus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('button', { name: '深入' })).not.toBeInTheDocument();
    expect(options).toHaveFocus();
  });

  it('keeps account model choices, thinking and speed scoped to a conversation', async () => {
    const user = userEvent.setup();
    getPermissionMock.mockResolvedValue('ask');
    vi.mocked(chatgptPlanModels).mockResolvedValue([
      { id: 'gpt-6-sol', name: 'Sol', reasoning: { options: ['medium', 'ultra'], default_effort: 'medium' }, fast_mode_supported: true },
      { id: 'known-without-controls', name: '基础模型', fast_mode_supported: false },
    ]);
    useSettingsStore.setState(state => ({ activeApiConfig: { ...state.activeApiConfig,
      authMode: 'chatgpt_plan', planEnabled: true, credentialRef: 'fixture', fastModeSupported: true,
    } }));
    useConversationModelOptionsStore.setState({ defaultFastMode: true });
    const { rerender } = render(<AttachmentComposer sessionId="session-one" scopeKey="session-one" />);
    await user.click(screen.getByRole('button', { name: /^对话选项 / }));
    const models = screen.getByRole('combobox', { name: '会话模型' });
    await waitFor(() => expect(models).toBeEnabled());
    await user.selectOptions(models, 'gpt-6-sol');
    await user.click(screen.getByRole('button', { name: '极高' }));
    const speed = screen.getByRole('switch', { name: '快速模式' });
    expect(speed).toBeChecked();
    await user.click(speed);
    expect(speed).not.toBeChecked();
    expect(screen.getByRole('button', { name: '极高' })).toHaveAttribute('aria-pressed', 'true');
    expect(useConversationModelOptionsStore.getState().conversations['session-one']).toMatchObject({
      model: { id: 'gpt-6-sol' }, thinkingEffort: 'ultra', fastMode: false,
    });
    await user.click(screen.getByRole('button', { name: '恢复默认快速模式' }));
    expect(speed).toBeChecked();
    expect(speed).toHaveFocus();
    await user.selectOptions(models, 'known-without-controls');
    expect(screen.queryByRole('group', { name: '思考强度' })).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: '快速模式' })).not.toBeInTheDocument();
    await user.selectOptions(models, 'gpt-6-sol');
    expect(screen.getByRole('button', { name: '极高' })).toHaveAttribute('aria-pressed', 'true');
    rerender(<AttachmentComposer sessionId="session-two" scopeKey="session-two" />);
    await user.click(screen.getByRole('button', { name: /^对话选项 / }));
    expect(screen.getByRole('combobox', { name: '会话模型' })).toHaveValue('');
    expect(screen.getByRole('switch', { name: '快速模式' })).toBeChecked();
    expect(within(screen.getByRole('group', { name: '快速模式' })).getByText('跟随默认')).toBeInTheDocument();
    expect(useSettingsStore.getState().activeApiConfig.model).toBe('gpt-6-luna');
    expect(setPermissionMock).not.toHaveBeenCalled();
  });

  it('shows the provider model name and one control per supported effort, keeping the draft on setup', async () => {
    const user = userEvent.setup();
    getPermissionMock.mockResolvedValue('workspace_auto');
    useSettingsStore.setState(state => ({ activeApiConfig: {
      ...state.activeApiConfig, provider: 'anthropic', model: 'claude-sonnet-4-20250514',
      reasoning: { options: ['low', 'medium'], default_effort: 'medium' },
    } }));
    render(<AttachmentComposer sessionId="sonnet" />);
    const draft = screen.getByRole('textbox');
    await user.type(draft, '保留草稿');
    await user.click(await screen.findByRole('button', { name: '对话选项 Claude Sonnet 4 工作区自动' }));
    const group = within(screen.getByRole('group', { name: '思考强度' }));
    expect(group.getAllByRole('button')).toHaveLength(2);
    expect(group.getByRole('button', { name: '平衡' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(group.getByRole('button', { name: '低' }));
    await user.click(group.getByRole('button', { name: '恢复默认思考强度' }));
    expect(group.getByRole('button', { name: '平衡' })).toHaveAttribute('aria-pressed', 'true');
    expect(group.getByRole('button', { name: '平衡' })).toHaveFocus();
    expect(useConversationModelOptionsStore.getState().conversations.sonnet?.thinkingEffort).toBeUndefined();
    const opened = vi.fn();
    window.addEventListener('open-settings', opened);
    try {
      await user.click(screen.getByRole('button', { name: '更改模型 Claude Sonnet 4' }));
      expect(opened).toHaveBeenCalledWith(expect.objectContaining({ detail: { page: 'api', connection: 'current' } }));
      expect(screen.queryByRole('group', { name: '思考强度' })).not.toBeInTheDocument();
      expect(draft).toHaveValue('保留草稿');
    } finally {
      window.removeEventListener('open-settings', opened);
    }
  });

  it('keeps the previous permission selected on a failed save and returns after retry', async () => {
    const user = userEvent.setup();
    getPermissionMock.mockResolvedValue('ask');
    sessionWrite.mockRejectedValueOnce(new Error('busy'));
    render(<AttachmentComposer sessionId="permissions" />);
    await user.click(screen.getByRole('button', { name: /^对话选项 / }));
    await user.click(await screen.findByRole('button', { name: '更改执行权限 · 请求批准' }));
    expect(screen.getByText('仅此会话')).toBeVisible();
    const choice = screen.getByRole('button', { name: '工作区自动' });
    await user.click(choice);
    expect(screen.getByRole('alert')).toHaveTextContent('未能保存');
    expect(screen.getByRole('button', { name: '请求批准' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(choice);
    expect(await screen.findByRole('button', { name: '更改执行权限 · 工作区自动' })).toHaveFocus();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(sessionWrite).toHaveBeenCalledTimes(2);
    expect(sessionWrite).toHaveBeenLastCalledWith('permissions', 'workspace_auto');
    expect(setPermissionMock).not.toHaveBeenCalled();
  });

  it('isolates overrides, pins an explicit choice and can return to the changing default', async () => {
    const user = userEvent.setup();
    const stored = new Map<string, AgentExecutionPermission>();
    sessionRead.mockImplementation(async id => stored.get(id) ?? null);
    sessionWrite.mockImplementation(async (id, value) => {
      if (value) stored.set(id, value);
      else stored.delete(id);
      return value;
    });
    let defaultPermission: AgentExecutionPermission = 'ask';
    getPermissionMock.mockImplementation(async () => defaultPermission);
    setPermissionMock.mockImplementation(async next => {
      defaultPermission = next;
      return next;
    });
    const renderSession = (id: string) => <AttachmentComposer sessionId={id} scopeKey={id} />;
    const { rerender } = render(renderSession('daily'));
    const open = async (mode: string) => {
      await user.click(screen.getByRole('button', { name: /^对话选项 / }));
      await user.click(await screen.findByRole('button', { name: '更改执行权限 · ' + mode }));
    };
    await open('请求批准');
    await user.click(screen.getByRole('button', { name: '完全访问' }));
    expect(stored.get('daily')).toBe('full_access');
    expect(setPermissionMock).not.toHaveBeenCalled();
    rerender(renderSession('project'));
    await open('请求批准');
    await user.click(screen.getByRole('button', { name: '请求批准' }));
    expect(stored.get('project')).toBe('ask');
    await act(() => useExecutionPermissionStore.getState().save('workspace_auto'));
    expect(screen.getByRole('button', { name: '更改执行权限 · 请求批准' })).toBeEnabled();
    rerender(renderSession('daily'));
    await open('完全访问');
    await user.click(screen.getByRole('button', { name: '恢复默认 · 工作区自动' }));
    expect(sessionWrite).toHaveBeenLastCalledWith('daily', null);
    expect(screen.getByRole('button', { name: '更改执行权限 · 工作区自动' })).toHaveFocus();
    await act(() => useExecutionPermissionStore.getState().save('ask'));
    expect(screen.getByRole('button', { name: '更改执行权限 · 请求批准' })).toBeEnabled();
    expect(stored.has('daily')).toBe(false);
  });

  it('isolates late replies and never presents a failed session read as inherited access', async () => {
    const user = userEvent.setup();
    getPermissionMock.mockResolvedValue('full_access');
    let release!: (permission: AgentExecutionPermission) => void;
    sessionRead.mockReturnValueOnce(new Promise(resolve => { release = resolve; }))
      .mockRejectedValueOnce(new Error('missing session')).mockResolvedValue('ask');
    const { rerender } = render(<AttachmentComposer sessionId="slow" />);
    rerender(<AttachmentComposer sessionId="offline" />);
    await user.click(screen.getByRole('button', { name: /^对话选项 / }));
    expect(await screen.findByRole('alert')).toHaveTextContent('无法读取会话权限');
    expect(screen.getByRole('button', { name: '更改执行权限 · 未读取' })).toBeDisabled();
    expect(screen.queryByText('完全访问')).toBeNull();
    await user.click(screen.getByRole('button', { name: '重新读取' }));
    await act(async () => release('full_access'));
    expect(await screen.findByRole('button', { name: '更改执行权限 · 请求批准' })).toBeEnabled();
    expect(sessionWrite).not.toHaveBeenCalled();
  });

  it('does not send a draft until the active session permission has been saved', async () => {
    const user = userEvent.setup();
    getPermissionMock.mockResolvedValue('full_access');
    let finish!: (p: AgentExecutionPermission) => void;
    sessionWrite.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const send = vi.fn(() => 'accepted' as const);
    useSettingsStore.setState(state => ({
      apiConfigLoaded: true, activeApiConfig: { ...state.activeApiConfig, hasApiKey: true },
    }));
    render(<AttachmentComposer sessionId="save" onSend={send} />);
    const draft = screen.getByRole('textbox');
    await user.type(draft, '等权限保存完');
    await user.click(screen.getByRole('button', { name: /^对话选项 / }));
    await user.click(await screen.findByRole('button', { name: '更改执行权限 · 完全访问' }));
    await user.click(screen.getByRole('button', { name: '请求批准' }));
    await user.click(draft);
    await user.keyboard('{Enter}');
    expect(send).not.toHaveBeenCalled();
    expect(draft).toHaveValue('等权限保存完');
    await act(async () => finish('ask'));
    await user.keyboard('{Enter}');
    expect(send).toHaveBeenCalledOnce();
  });

  it('updates the composer when the shared settings page commits a permission change', async () => {
    getPermissionMock.mockResolvedValue('ask');
    const user = userEvent.setup();
    render(<>
      <ComposerInput
        value=""
        onChange={vi.fn()}
        onSend={vi.fn()}
        isStreaming={false}
        soundEnabled={false}
        onSoundToggle={vi.fn()}
      />
      <ExecutionPermissionSettings />
    </>);

    await waitFor(() => expect(useExecutionPermissionStore.getState().permission).toBe('ask'));
    await user.click(screen.getByRole('button', { name: '完全访问' }));
    await screen.findByRole('button', { name: /^对话选项 .*完全访问$/ });
  });
});

it('keeps the first draft while opening model setup', async () => {
  const state = useSettingsStore.getState();
  useSettingsStore.setState({
    activeApiConfig: { ...state.activeApiConfig, authMode: 'api_key', hasApiKey: false, apiKey: '' },
    apiConfigLoaded: true,
    apiConfigLoadError: null,
  });
  const opened = vi.fn();
  const send = vi.fn();
  window.addEventListener('open-settings', opened);
  try {
    render(<AttachmentComposer onSend={send} />);
    const draft = screen.getByRole('textbox', { name: '消息输入' });
    expect(screen.getByRole('button', { name: '发送' })).toHaveAccessibleDescription('先打开模型设置，保留草稿');
    await userEvent.setup().type(draft, '整理一下今天的安排{Enter}');
    expect(opened).toHaveBeenCalledWith(expect.objectContaining({ detail: 'api' }));
    expect(send).not.toHaveBeenCalled();
    expect(draft).toHaveValue('整理一下今天的安排');
  } finally {
    window.removeEventListener('open-settings', opened);
    useSettingsStore.setState(state);
  }
});

function AttachmentComposer({ composerRef, ...props }: Partial<ComposerInputProps> & { composerRef?: React.Ref<ComposerInputHandle> }) {
  const [value, setValue] = useState('');
  return <ComposerInput ref={composerRef} value={value} onChange={setValue} onSend={() => 'accepted'}
    isStreaming={false}
    soundEnabled={false} onSoundToggle={() => {}} scopeKey="session-one" {...props} />;
}

describe('ComposerInput text files', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('MODE', 'test');
    useExecutionPermissionStore.setState({ permission: 'ask', loading: false, saving: false, error: null });
  });

  it('shows starter actions only for a model-ready, idle draft without files', async () => {
    const user = userEvent.setup();
    const original = useSettingsStore.getState();
    const config = { ...useSettingsStore.getInitialState().activeApiConfig, provider: 'anthropic' as const, model: 'configured', apiKey: '', hasApiKey: false };
    useSettingsStore.setState({ activeApiConfig: config, apiConfigLoaded: true, apiConfigLoadError: null });
    try {
      render(<AttachmentComposer idleContent={<button type="button">起始示例</button>} />);
      expect(screen.queryByRole('button', { name: '起始示例' })).not.toBeInTheDocument();
      act(() => useSettingsStore.setState({ activeApiConfig: { ...config, hasApiKey: true } }));
      expect(screen.getByRole('button', { name: '起始示例' })).toBeVisible();
      await user.upload(screen.getByLabelText('选择文本附件'), new File(['snapshot'], 'draft.txt'));
      await screen.findByText('draft.txt');
      expect(screen.queryByRole('button', { name: '起始示例' })).not.toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: '移除附件 draft.txt' }));
      expect(screen.getByRole('button', { name: '起始示例' })).toBeVisible();
      await user.type(screen.getByRole('textbox', { name: '消息输入' }), '有内容');
      expect(screen.queryByRole('button', { name: '起始示例' })).not.toBeInTheDocument();
    } finally {
      act(() => useSettingsStore.setState(original));
    }
  });

  it.each([
    ['not_sent', false], ['not_sent', true], ['unknown', false], ['unknown', true],
  ] as const)('preserves an unsent or unconfirmed draft without conflating delivery (%s, attachment=%s)', async (result, hasAttachment) => {
    const user = userEvent.setup();
    const onSend = vi.fn(() => result);
    render(<AttachmentComposer onSend={onSend} />);
    if (hasAttachment) {
      await user.upload(screen.getByLabelText('选择文本附件'), new File(['keep this snapshot'], 'draft.txt'));
      await screen.findByText('draft.txt');
    }
    await user.type(screen.getByRole('textbox'), '保留这份草稿');
    await user.click(screen.getByRole('button', { name: '发送' }));

    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent(result === 'not_sent' ? '尚未发送' : '未确认送达');
    expect(notice).not.toHaveTextContent(result === 'not_sent' ? '未确认送达' : '尚未发送');
    expect(screen.getByRole('textbox')).toHaveValue('保留这份草稿');
    if (hasAttachment) {
      expect(notice).toHaveTextContent('附件仍保留');
      expect(screen.getByText('draft.txt')).toBeInTheDocument();
    } else {
      expect(notice).toHaveTextContent('草稿仍保留');
      expect(notice).not.toHaveTextContent('附件');
    }
    if (result === 'unknown') {
      expect(notice).toHaveTextContent('请先核对会话记录');
      expect(notice).not.toHaveTextContent('重试');
    }
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('permits file-only messages, discloses model sharing and restores snapshots after rejected acceptance', async () => {
    const user = userEvent.setup();
    let accept: (value: ComposerSendResult) => void = () => {};
    const onSend = vi.fn(() => new Promise<ComposerSendResult>((resolve) => { accept = resolve; }));
    render(<AttachmentComposer onSend={onSend} />);
    await user.upload(screen.getByLabelText('选择文本附件'), new File(['one,two\n1,2'], 'tasks.csv'));
    expect(await screen.findByText('tasks.csv')).toBeInTheDocument();
    expect(screen.getByText('正文随消息发给模型。')).toBeVisible();
    expect(screen.queryByLabelText('附件文字 tasks.csv')).not.toBeInTheDocument();
    const trigger = screen.getByRole('button', { name: '预览附件 tasks.csv' });
    expect(trigger).toHaveAccessibleDescription('CSV 文本 · 11 B');
    trigger.focus();
    await user.keyboard('{Enter}');
    const dialog = screen.getByRole('dialog', { name: 'tasks.csv' });
    expect(dialog).toBeVisible();
    expect(screen.getByLabelText('附件文字 tasks.csv')).toBeVisible();
    await waitFor(() => expect(within(dialog).getByLabelText('附件文字 tasks.csv')).toHaveFocus());
    expect(screen.getByLabelText('附件文字 tasks.csv').textContent).toBe('one,two\n1,2');
    expect(onSend).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByLabelText('附件文字 tasks.csv')).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
    await user.click(screen.getByRole('button', { name: '发送' }));
    expect(onSend).toHaveBeenCalledWith('', [{ name: 'tasks.csv', text: 'one,two\n1,2' }]);
    expect(screen.queryByText('tasks.csv')).not.toBeInTheDocument();
    await act(async () => accept('unknown'));
    expect(screen.getByRole('alert')).toHaveTextContent('附件仍保留');
    expect(screen.getByText('tasks.csv')).toBeInTheDocument();
    expect(screen.queryByLabelText('附件文字 tasks.csv')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '发送' }));
    await act(async () => accept('accepted'));
    expect(screen.queryByText('tasks.csv')).not.toBeInTheDocument();
  });

  it('copies only the exact reference snapshot and keeps the preview open if the clipboard fails', async () => {
    const user = userEvent.setup();
    const text = '列一,列二\r\n<原文>,  保留空格  ';
    const copied = vi.spyOn(navigator.clipboard, 'writeText')
      .mockRejectedValueOnce(new Error('clipboard unavailable'))
      .mockResolvedValueOnce(undefined);
    const onSend = vi.fn(() => 'accepted' as const);
    try {
      const composerRef = createRef<ComposerInputHandle>();
      render(<AttachmentComposer composerRef={composerRef} onSend={onSend} />);
      act(() => composerRef.current?.restoreFiles([{ name: '原文.csv', text, referenceOnly: true }]));
      const trigger = screen.getByRole('button', { name: '预览附件 原文.csv' });
      await user.click(trigger);
      const preview = within(screen.getByRole('dialog', { name: '原文.csv' }));
      expect(preview.getByText(/只读快照.*按需读取/)).toBeVisible();
      const copy = preview.getByRole('button', { name: '复制原文' });
      await user.click(copy);
      expect(copy).toHaveTextContent('复制失败，重试');
      await user.click(copy);
      expect(copy).toHaveTextContent('已复制');
      expect(copied).toHaveBeenCalledTimes(2);
      expect(copied).toHaveBeenLastCalledWith(text);
      await user.click(preview.getByRole('button', { name: '关闭' }));
      expect(trigger).toHaveFocus();
      expect(screen.getByRole('checkbox', { name: '按需读取 原文.csv' })).toBeChecked();
      expect(onSend).not.toHaveBeenCalled();
      await user.click(trigger);
      expect(screen.getByRole('button', { name: '复制原文' })).toHaveTextContent('复制原文');
    } finally { copied.mockRestore(); }
  });

  it('keeps an opted-in attachment as a reference through a rejected send and a memory setting change', async () => {
    const previous = usePreferencesStore.getState().preferences;
    const setReader = (enabled: boolean) => act(() => usePreferencesStore.setState({
      preferences: { ...previous, habits: { ...previous.habits, useLongTermMemory: enabled } },
    }));
    setReader(true);
    try {
      const user = userEvent.setup();
      const onSend = vi.fn<ComposerInputProps['onSend']>()
        .mockReturnValueOnce('not_sent').mockReturnValueOnce('accepted');
      render(<AttachmentComposer onSend={onSend} />);
      await user.upload(screen.getByLabelText('选择文本附件'), [
        new File(['reference text'], 'reference.txt'), new File(['inline text'], 'inline.txt'),
      ]);
      const reference = await screen.findByRole('checkbox', { name: '按需读取 reference.txt' });
      const inline = screen.getByRole('checkbox', { name: '按需读取 inline.txt' });
      expect(reference).not.toBeChecked();
      await user.click(reference);
      expect(reference).toBeChecked();
      expect(inline).not.toBeChecked();
      setReader(false);
      expect(reference).toBeChecked();
      expect(inline).toBeDisabled();
      expect(screen.getByText(/普通附件正文随消息发给模型。.*按需附件仅有引用，正文不可读/)).toBeVisible();

      await user.click(screen.getByRole('button', { name: '发送' }));
      expect(onSend).toHaveBeenNthCalledWith(1, '', [
        { name: 'reference.txt', text: 'reference text', referenceOnly: true },
        { name: 'inline.txt', text: 'inline text' },
      ]);
      const restored = await screen.findByRole('checkbox', { name: '按需读取 reference.txt' });
      expect(restored).toBeChecked();
      await user.click(restored);
      await user.click(screen.getByRole('button', { name: '发送' }));
      expect(onSend).toHaveBeenNthCalledWith(2, '', [
        { name: 'reference.txt', text: 'reference text' },
        { name: 'inline.txt', text: 'inline text' },
      ]);
    } finally {
      act(() => usePreferencesStore.setState({ preferences: previous }));
    }
  });

  it('rejects unsupported pasted or selected files instead of displaying a misleading image preview', async () => {
    const user = userEvent.setup({ applyAccept: false });
    const onSend = vi.fn(() => 'accepted' as const);
    render(<AttachmentComposer onSend={onSend} />);
    await user.upload(screen.getByLabelText('选择文本附件'), new File(['picture'], 'photo.png', { type: 'image/png' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('图片及旧版 Word/Excel 暂不支持');
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    const input = screen.getByPlaceholderText('给 AngelBot 发消息…');
    fireEvent.paste(input, { clipboardData: { items: [{ kind: 'file', getAsFile: () => new File(['old document'], 'work.doc') }] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('暂不支持');
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();

    // A failed batch must identify its bad document and preserve the old draft,
    // without quietly accepting the other file from the same selection.
    await user.type(input, '整理资料');
    await user.upload(screen.getByLabelText('选择文本附件'), new File(['existing'], 'existing.txt'));
    await screen.findByText('existing.txt');
    for (const source of ['selection', 'drop', 'paste']) {
      vi.mocked(extractDocumentText).mockRejectedValueOnce(new Error('XLSX 含公式，请导出所需工作表为 CSV。'));
      const files = [new File(['good'], 'good.txt'), new File(['PK'], 'budget.xlsx')];
      if (source === 'selection') await user.upload(screen.getByLabelText('选择文本附件'), files);
      else if (source === 'drop') fireEvent.drop(input, { dataTransfer: { files } });
      else fireEvent.paste(input, { clipboardData: { items: files.map((file) => ({ kind: 'file', getAsFile: () => file })) } });
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('无法添加“budget.xlsx”：XLSX 含公式'));
      expect(screen.getByRole('alert')).toHaveTextContent('本次附件未添加，原有附件和草稿已保留');
      expect(screen.getByText('existing.txt')).toBeInTheDocument();
      expect(screen.queryByText('good.txt')).not.toBeInTheDocument();
      expect(screen.queryByText('budget.xlsx')).not.toBeInTheDocument();
      expect(input).toHaveValue('整理资料');
      expect(screen.getByRole('button', { name: '发送' })).toBeEnabled();
      expect(onSend).not.toHaveBeenCalled();
    }
    await user.upload(screen.getByLabelText('选择文本附件'), new File(['corrected'], 'budget.csv'));
    await screen.findByText('budget.csv');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '发送' }));
    expect(onSend).toHaveBeenCalledWith('整理资料', [
      { name: 'existing.txt', text: 'existing' }, { name: 'budget.csv', text: 'corrected' },
    ]);
  });

  it('waits for document extraction before sending and discloses each limited scope', async () => {
    const user = userEvent.setup();
    for (const [extension, notice] of [['docx', /DOCX 只读取正文和表格文字/], ['xlsx', /XLSX 读取保存的原始单元格值/], ['pdf', /PDF 按页提取文字/]] as const) {
      let finish: (value: { name: string; text: string }) => void = () => {};
      vi.mocked(extractDocumentText).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      const onSend = vi.fn(() => 'unknown' as const);
      const { unmount } = render(<AttachmentComposer onSend={onSend} />);
      const name = `arrangements.${extension}`;
      await user.upload(screen.getByLabelText('选择文本附件'), new File(['PK'], name));
      await waitFor(() => expect(extractDocumentText).toHaveBeenCalledWith(name, 'UEs='));
      expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
      expect(screen.getByText(/正在读取文件文字/)).toBeVisible();
      const snapshot = { name, text: `【${extension.toUpperCase()} 文字快照】\n正文` };
      await act(async () => finish(snapshot));
      expect(screen.getByText('正文随消息发给模型。')).toBeVisible();
      expect(screen.queryByText(notice)).not.toBeInTheDocument();
      await user.click(screen.getByText(name));
      expect(screen.getByText(notice)).toBeVisible();
      expect(screen.getByLabelText(`附件文字 ${name}`)).toHaveAccessibleDescription(notice);
      await user.click(within(screen.getByRole('dialog', { name })).getByRole('button', { name: '关闭' }));
      expect(screen.getByRole('button', { name: '预览附件 ' + name })).toHaveFocus();
      await user.click(screen.getByRole('button', { name: '发送' }));
      expect(onSend).toHaveBeenCalledWith('', [snapshot]);
      expect(screen.getByRole('alert')).toHaveTextContent('附件仍保留');
      expect(screen.getByText(name)).toBeInTheDocument();
      unmount();
    }
  });

  it('keeps later draft text and files when an older send finishes, and never drops files on streaming Enter', async () => {
    const user = userEvent.setup();
    let accept: (value: ComposerSendResult) => void = () => {};
    const onSend = vi.fn(() => new Promise<ComposerSendResult>((resolve) => { accept = resolve; }));
    const onSteer = vi.fn();
    const onFollowUp = vi.fn();
    const props = { onSend, onSteer, onFollowUp };
    const { rerender } = render(<AttachmentComposer {...props} />);
    await user.upload(screen.getByLabelText('选择文本附件'), new File(['first'], 'first.txt'));
    await screen.findByText('first.txt');
    await user.click(screen.getByRole('button', { name: '发送' }));
    rerender(<AttachmentComposer {...props} isStreaming />);
    await user.upload(screen.getByLabelText('选择文本附件'), new File(['next'], 'next.txt'));
    await screen.findByText('next.txt');
    const input = screen.getByRole('textbox');
    await user.type(input, '下一条{Enter}');
    expect(input).toHaveValue('下一条');
    expect(onSteer).not.toHaveBeenCalled();
    expect(onFollowUp).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '排队' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '引导' })).toBeDisabled();
    await act(async () => accept('accepted'));
    expect(screen.queryByText('first.txt')).not.toBeInTheDocument();
    expect(screen.getByText('next.txt')).toBeInTheDocument();
    expect(input).toHaveValue('下一条');
  });

  it('allows text-only steering while submitted files are in flight, and restores them if admission fails', async () => {
    const user = userEvent.setup();
    let accept: (value: ComposerSendResult) => void = () => {};
    const onSend = vi.fn(() => new Promise<ComposerSendResult>((resolve) => { accept = resolve; }));
    const onSteer = vi.fn();
    const { rerender } = render(<AttachmentComposer onSend={onSend} onSteer={onSteer} />);
    await user.upload(screen.getByLabelText('选择文本附件'), new File(['submitted'], 'submitted.txt'));
    await screen.findByText('submitted.txt');
    await user.click(screen.getByRole('button', { name: '发送' }));
    rerender(<AttachmentComposer onSend={onSend} onSteer={onSteer} isStreaming />);
    expect(screen.queryByText(/附件已暂存/)).not.toBeInTheDocument();
    await user.type(screen.getByRole('textbox'), '先给简短结果');
    expect(screen.getByRole('button', { name: '引导' })).toBeEnabled();
    await user.keyboard('{Enter}');
    expect(onSteer).toHaveBeenCalledWith('先给简短结果');
    expect(onSend).toHaveBeenCalledWith('', [{ name: 'submitted.txt', text: 'submitted' }]);
    await act(async () => accept('unknown'));
    expect(screen.getByText('submitted.txt')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('附件仍保留');
  });

  it('shows running send actions only for a draft and keeps Enter, Shift+Enter, and Ctrl+Shift+Enter distinct', async () => {
    const user = userEvent.setup();
    const onSteer = vi.fn();
    const onFollowUp = vi.fn();
    const onStop = vi.fn();
    render(<AttachmentComposer isStreaming runAction={<button type="button">暂停</button>}
      onSteer={onSteer} onFollowUp={onFollowUp} onStop={onStop} />);
    const input = screen.getByRole('textbox');
    const stop = screen.getByRole('button', { name: '停止运行' });
    expect(screen.getByRole('button', { name: '暂停' }).nextElementSibling).toBe(stop);
    expect(screen.queryByRole('button', { name: '排队' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '引导' })).not.toBeInTheDocument();

    await user.type(input, '先检查{Shift>}{Enter}{/Shift}再总结');
    expect(input).toHaveValue('先检查\n再总结');
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(onSteer).not.toHaveBeenCalled();
    await user.keyboard('{Enter}');
    expect(onFollowUp).toHaveBeenCalledWith('先检查\n再总结');
    expect(onSteer).not.toHaveBeenCalled();
    expect(input).toHaveValue('');
    expect(screen.queryByRole('button', { name: '排队' })).not.toBeInTheDocument();

    await user.type(input, '先补充资料');
    await user.keyboard('{Control>}{Shift>}{Enter}{/Shift}{/Control}');
    expect(onSteer).toHaveBeenCalledWith('先补充资料');
    expect(input).toHaveValue('');

    await user.type(input, '修改当前步骤');
    await user.click(screen.getByRole('button', { name: '引导' }));
    expect(onSteer).toHaveBeenLastCalledWith('修改当前步骤');
    expect(onFollowUp).toHaveBeenCalledTimes(1);
    expect(input).toHaveFocus();
    await user.keyboard('生成明细');
    await user.click(screen.getByRole('button', { name: '排队' }));
    expect(onFollowUp).toHaveBeenLastCalledWith('生成明细');
    expect(input).toHaveFocus();
    expect(screen.getByRole('button', { name: '停止运行' })).toBe(stop);
    await user.click(stop);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('keeps stop available while a queued draft is pending and respects a later focus change', async () => {
    const user = userEvent.setup();
    let settle!: () => void;
    render(<><AttachmentComposer isStreaming onFollowUp={() => new Promise<void>(resolve => { settle = resolve; })} onStop={() => {}} />
      <button type="button">查看工作台</button></>);
    const input = screen.getByRole('textbox');
    await user.type(input, '处理下一项');
    const queue = screen.getByRole('button', { name: '排队' });
    // The embedded WebView driver focuses the target after dispatching the click.
    act(() => { queue.click(); queue.focus(); });
    await waitFor(() => expect(input).toHaveFocus());
    expect(screen.getByRole('button', { name: '停止运行' })).toBeEnabled();
    const other = screen.getByRole('button', { name: '查看工作台' });
    await user.click(other);
    await act(async () => settle());
    expect(input).toHaveValue('');
    expect(other).toHaveFocus();
  });

  it('follows the running Enter preference, with the alternate shortcut and a single-action fallback', async () => {
    const user = userEvent.setup();
    const onSteer = vi.fn();
    const onFollowUp = vi.fn();
    const previous = usePreferencesStore.getState().runningEnterAction;
    try {
      const { rerender } = render(<AttachmentComposer isStreaming onSteer={onSteer} onFollowUp={onFollowUp} />);
      const input = screen.getByRole('textbox');
      await user.type(input, '先看日志');
      const steer = screen.getByRole('button', { name: '引导' });
      const queue = screen.getByRole('button', { name: '排队' });
      expect(queue).toHaveAttribute('aria-keyshortcuts', 'Enter');
      act(() => usePreferencesStore.setState({ runningEnterAction: 'steer' }));
      expect(steer).toHaveAttribute('aria-keyshortcuts', 'Enter');
      expect(steer).toHaveTextContent('↵');
      expect(queue).not.toHaveTextContent('↵');
      expect(queue).toHaveAttribute('aria-keyshortcuts', 'Control+Shift+Enter Meta+Shift+Enter');
      await user.keyboard('{Enter}');
      expect(onSteer).toHaveBeenCalledWith('先看日志');
      await user.type(input, '生成周报{Meta>}{Shift>}{Enter}{/Shift}{/Meta}');
      expect(onFollowUp).toHaveBeenCalledWith('生成周报');
      await user.type(input, '整理附件');
      await user.click(screen.getByRole('button', { name: '排队' }));
      expect(onFollowUp).toHaveBeenLastCalledWith('整理附件');

      rerender(<AttachmentComposer isStreaming onFollowUp={onFollowUp} />);
      await user.type(input, '仅排队');
      expect(screen.getByRole('button', { name: '排队' })).toHaveAttribute('aria-keyshortcuts', 'Enter');
      await user.keyboard('{Enter}');
      expect(onFollowUp).toHaveBeenLastCalledWith('仅排队');
      expect(onSteer).toHaveBeenCalledTimes(1);
    } finally {
      act(() => usePreferencesStore.setState({ runningEnterAction: previous }));
    }
  });

  it('retains an unacknowledged steering draft when the run ends', async () => {
    const user = userEvent.setup();
    let reject!: (error: Error) => void;
    const onSteer = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
    render(<AttachmentComposer isStreaming onSteer={onSteer} />);
    const input = screen.getByRole('textbox');
    await user.type(input, '换个方向{Enter}');
    expect(input).toHaveValue('换个方向');
    expect(screen.getByRole('button', { name: '引导' })).toBeDisabled();
    await act(async () => reject(new Error('当前轮已结束。')));
    expect(screen.getByRole('alert')).toHaveTextContent('草稿已保留');
    expect(input).toHaveValue('换个方向');
  });

  it('drops late reads and staged files on any scope change, even when returning to the original scope', async () => {
    const user = userEvent.setup();
    const readers: FileReader[] = [];
    const read = vi.spyOn(FileReader.prototype, 'readAsArrayBuffer').mockImplementation(function (this: FileReader) { readers.push(this); });
    try {
      const composerRef = createRef<ComposerInputHandle>();
      const { rerender } = render(<AttachmentComposer scopeKey="one" composerRef={composerRef} />);
      act(() => composerRef.current?.restoreFiles([{ name: 'staged.txt', text: 'private staged snapshot' }]));
      await user.click(screen.getByText('staged.txt'));
      expect(screen.getByLabelText('附件文字 staged.txt')).toBeVisible();
      await user.upload(screen.getByLabelText('选择文本附件'), new File(['private'], 'private.txt'));
      expect(readers).toHaveLength(1);
      rerender(<AttachmentComposer scopeKey="two" />);
      rerender(<AttachmentComposer scopeKey="one" />);
      await act(async () => {
        Object.defineProperty(readers[0], 'result', { value: new TextEncoder().encode('private').buffer });
        readers[0].dispatchEvent(new ProgressEvent('load'));
      });
      expect(screen.queryByText('private.txt')).not.toBeInTheDocument();
      expect(screen.queryByText('private staged snapshot')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
    } finally { read.mockRestore(); }
  });

  it('preserves a newly retyped identical text draft while text-only steering stays available', async () => {
    const user = userEvent.setup();
    let accept: (value: ComposerSendResult) => void = () => {};
    const onSend = () => new Promise<ComposerSendResult>((resolve) => { accept = resolve; });
    const onSteer = vi.fn();
    const { rerender } = render(<AttachmentComposer onSend={onSend} onSteer={onSteer} />);
    const input = screen.getByRole('textbox');
    await user.type(input, '继续');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await user.clear(input);
    await user.type(input, '继续');
    rerender(<AttachmentComposer onSend={onSend} onSteer={onSteer} isStreaming />);
    expect(screen.getByRole('button', { name: '引导' })).toBeEnabled();
    await act(async () => accept('accepted'));
    expect(input).toHaveValue('继续');
    await user.keyboard('{Enter}');
    expect(onSteer).toHaveBeenCalledWith('继续');
  });

  it('merges rapid selections and removes exact snapshots', async () => {
    const user = userEvent.setup();
    render(<AttachmentComposer />);
    const input = screen.getByLabelText('选择文本附件');
    fireEvent.change(input, { target: { files: [new File(['one'], 'one.txt')] } });
    fireEvent.change(input, { target: { files: [new File(['two'], 'two.txt')] } });
    await screen.findByText('one.txt');
    await screen.findByText('two.txt');
    await user.click(screen.getByText('one.txt'));
    expect(screen.getByLabelText('附件文字 one.txt')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '移除附件 one.txt' }));
    expect(screen.queryByText('one.txt')).not.toBeInTheDocument();
    expect(screen.getByText('two.txt')).toBeInTheDocument();
    expect(screen.queryByLabelText('附件文字 two.txt')).not.toBeInTheDocument();
    await user.click(screen.getByText('two.txt'));
    expect(screen.getByLabelText('附件文字 two.txt')).toBeVisible();
    fireEvent.change(input, { target: { files: [new File(['<img src=x onerror="throw 1">\n**plain text**'], 'two.txt')] } });
    await waitFor(() => expect(within(screen.getByLabelText('待发送文本附件')).getAllByText('two.txt')).toHaveLength(2));
    await user.click(screen.getAllByRole('button', { name: '移除附件 two.txt' })[0]);
    expect(screen.queryByLabelText('附件文字 two.txt')).not.toBeInTheDocument();
    await user.click(screen.getByText('two.txt'));
    expect(screen.getByLabelText('附件文字 two.txt').textContent).toBe('<img src=x onerror="throw 1">\n**plain text**');
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });

  it('merges rejected routed snapshots without replacing a later draft, and reports cap conflicts', async () => {
    const user = userEvent.setup();
    const composerRef = createRef<ComposerInputHandle>();
    render(<AttachmentComposer composerRef={composerRef} />);
    await user.upload(screen.getByLabelText('选择文本附件'), new File(['next'], 'next.txt'));
    await screen.findByText('next.txt');
    act(() => composerRef.current?.restoreFiles([{ name: 'rejected.txt', text: 'old snapshot' }]));
    expect(screen.getByText('next.txt')).toBeInTheDocument();
    expect(screen.getByText('rejected.txt')).toBeInTheDocument();
    act(() => composerRef.current?.restoreFiles(Array.from({ length: 4 }, (_, index) => ({ name: `overflow-${index}.txt`, text: 'old' }))));
    expect(screen.getByRole('alert')).toHaveTextContent('现有草稿未被覆盖');
    expect(screen.getByText('next.txt')).toBeInTheDocument();
    expect(screen.getByText('rejected.txt')).toBeInTheDocument();
    expect(screen.queryByText('overflow-0.txt')).not.toBeInTheDocument();
  });
});
