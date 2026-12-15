import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { chatgptPlanStatus, chatgptPlanSignIn, chatgptPlanChangeAccount, chatgptPlanModels, chatgptPlanCancelSignIn, chatgptPlanDisconnect, testModelConnection, saveApiConfig } from '$lib/commands/settings';
import { useSettingsStore } from '$stores/settings';
import { useThemeStore } from '$stores/theme';
import { useConversationModelOptionsStore } from '$stores/conversationModelOptions';
import { useThinkingEffortStore } from '$stores/thinkingEffort';
import type { ApiConfig } from '$types';
import { ALL_PROVIDERS, getProviderMeta } from '$lib/providers';
import { ApiSettings } from './ApiSettings';

vi.mock('$lib/commands/settings', () => ({
  testModelConnection: vi.fn(), loadApiConfig: vi.fn(), saveApiConfig: vi.fn(),
  chatgptPlanStatus: vi.fn(), chatgptPlanSignIn: vi.fn(), chatgptPlanChangeAccount: vi.fn(), chatgptPlanModels: vi.fn(),
  chatgptPlanCancelSignIn: vi.fn(), chatgptPlanDisconnect: vi.fn(),
}));

async function openConnection(user: ReturnType<typeof userEvent.setup>, provider = useSettingsStore.getState().apiConfig.provider) {
  const confirmDiscard = async () => {
    const discard = screen.queryByRole('dialog', { name: '放弃未保存的配置？' });
    if (discard) await user.click(within(discard).getByRole('button', { name: '放弃修改' }));
  };
  const back = screen.queryByRole('button', { name: '返回' });
  if (back) {
    await user.click(back);
    await confirmDiscard();
  }
  const name = provider === useSettingsStore.getState().activeApiConfig.provider
    ? '配置当前连接' : getProviderMeta(provider).name;
  await user.click(screen.getByRole('button', { name }));
  await confirmDiscard();
  const dialog = await screen.findByRole('dialog', { name: `${getProviderMeta(provider).name}连接` });
  await waitFor(() => expect(within(dialog).getByRole('button', { name: '返回' })).toHaveFocus());
  return dialog;
}

describe('ApiSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.mocked(chatgptPlanChangeAccount).mockReset();
    vi.mocked(testModelConnection).mockResolvedValue({ toolRoundTrip: 'verified' });
    vi.mocked(chatgptPlanStatus).mockResolvedValue({ connected: false, planEnabled: false, needsSignIn: true, credentialRef: null, accountLabel: null });
    vi.mocked(chatgptPlanModels).mockResolvedValue([{ id: 'account-model', name: 'Account model' }]);
    useThinkingEffortStore.setState({ effort: 'medium', legacyEffort: false });
    useConversationModelOptionsStore.setState({ defaultFastMode: undefined, conversations: {} });
    useSettingsStore.setState({
      apiConfigLoaded: true,
      apiConfigLoadError: null,
      apiConfig: {
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
        baseUrl: 'https://api.anthropic.com',
        apiKey: '',
        hasApiKey: false,
        credentialSource: 'none',
        maxTokens: 4096,
        temperature: 0.7,
      },
      activeApiConfig: { provider: 'anthropic', model: 'claude-sonnet-4-20250514', baseUrl: 'https://api.anthropic.com', apiKey: '', hasApiKey: true, credentialSource: 'keychain', maxTokens: 4096, temperature: 0.7 },
    });
  });

  it('keeps local brand marks decorative and tied to each service, including after a theme change', () => {
    const original = useThemeStore.getState().resolvedTheme;
    const { container } = render(<ApiSettings />);
    const current = screen.getByRole('region', { name: '当前连接' });
    const directory = screen.getByRole('region', { name: '服务商' });
    for (const { id, name } of ALL_PROVIDERS) {
      const entry = id === 'anthropic' ? current : within(directory).getByRole('button', { name });
      const mark = entry.querySelector('[data-mark]');
      expect(mark).toHaveAttribute('data-mark', id);
      expect(mark).toHaveAttribute('aria-hidden', 'true');
      const icon = mark?.querySelector('img');
      if (id === 'custom') {
        expect(icon).toBeNull();
        expect(mark?.querySelector('svg')).not.toBeNull();
      } else {
        expect(icon).toHaveAttribute('alt', '');
        expect(mark).not.toHaveAttribute('data-artwork');
        expect(decodeURIComponent(icon?.getAttribute('src') ?? '')).toMatch(/<text [^>]+>[A-Z]{1,2}<\/text>/);
        expect(icon?.getAttribute('src')).toMatch(/^\/(?!\/)|^data:image\//);
      }
    }
    const openAiMark = container.querySelector('[data-mark="openai"] img');
    const src = openAiMark?.getAttribute('src');
    try {
      act(() => useThemeStore.setState({ resolvedTheme: original === 'light' ? 'dark' : 'light' }));
      expect(openAiMark?.getAttribute('src')).not.toBe(src);
    } finally {
      act(() => useThemeStore.setState({ resolvedTheme: original }));
    }
  });

  it('finds a vendor by model or alias, preserves search on return, and clears it with Escape', async () => {
    const user = userEvent.setup();
    useSettingsStore.setState(state => ({ apiConfig: state.activeApiConfig }));
    render(<ApiSettings />);
    const directory = within(screen.getByRole('region', { name: '服务商' }));
    const search = directory.getByRole('searchbox', { name: '搜索厂商或模型' });
    expect(directory.getAllByRole('button')).toHaveLength(ALL_PROVIDERS.length - 1);
    const group = (name: string) => within(directory.getByRole('group', { name }));
    expect(group('模型厂商').getByRole('button', { name: 'DeepSeek' })).toBeEnabled();
    expect(group('托管与聚合').getByRole('button', { name: 'OpenRouter' })).toBeEnabled();
    expect(group('本地与自定义').getByRole('button', { name: '自定义 API' })).toBeEnabled();
    await user.type(search, '千问');
    expect(directory.getAllByRole('group')).toHaveLength(1);
    const qwen = directory.getByRole('button', { name: getProviderMeta('qwen').name });
    await user.click(qwen);
    expect(screen.getByRole('dialog').querySelector('[data-mark]')).toHaveAttribute('data-mark', 'qwen');
    expect(document.querySelector('.model-current [data-mark]')).toHaveAttribute('data-mark', 'anthropic');
    expect(screen.getByLabelText('API 地址')).toHaveValue(getProviderMeta('qwen').defaultBaseUrl);
    expect(screen.getByLabelText('API Key')).toHaveValue('');
    expect(screen.getByRole('button', { name: '测试连接' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '返回' }));
    await waitFor(() => expect(qwen).toHaveFocus());
    expect(search).toHaveValue('千问');
    await user.clear(search);
    await user.type(search, 'grok');
    expect(directory.getByRole('button', { name: getProviderMeta('xai').name })).toBeEnabled();
    await user.type(search, ' missing');
    expect(directory.getByRole('status')).toHaveTextContent('没有匹配');
    await user.keyboard('{Escape}');
    expect(search).toHaveValue('');
    expect(testModelConnection).not.toHaveBeenCalled();
    expect(saveApiConfig).not.toHaveBeenCalled();
  });

  it('isolates the selected connection and sends its own model, endpoint and credential for a test only', async () => {
    const user = userEvent.setup();
    useSettingsStore.setState(state => ({ apiConfig: state.activeApiConfig }));
    render(<ApiSettings />);
    const meta = getProviderMeta('moonshot');
    await openConnection(user, meta.id);
    await user.click(screen.getByRole('button', { name: '生成参数' }));
    expect(screen.queryByRole('spinbutton', { name: /Temperature/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: '返回模型设置' }));
    await user.type(screen.getByLabelText('API Key'), 'isolated-example');
    await user.click(screen.getByRole('button', { name: '测试连接' }));
    expect(testModelConnection).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'moonshot', model: meta.models[0].value, base_url: meta.defaultBaseUrl, api_key: 'isolated-example',
    }));
    expect(useSettingsStore.getState().activeApiConfig.provider).toBe('anthropic');
    expect(saveApiConfig).not.toHaveBeenCalled();
  });

  it('keeps the connection test unavailable until required credentials exist', async () => {
    const user = userEvent.setup();
    render(<ApiSettings />);
    await openConnection(userEvent.setup());

    expect(screen.getAllByText('需要 API Key')).not.toHaveLength(0);
    expect(screen.getByRole('button', { name: '测试连接' })).toBeDisabled();

    await openConnection(user, 'ollama');

    expect(screen.getByLabelText('API 地址')).toHaveAccessibleDescription('请先启动本地模型服务。');
    expect(screen.queryByLabelText('API Key')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '测试连接' })).toBeEnabled();
  });

  it('presents connections first and loads credential fields in the selected dialog', async () => {
    const user = userEvent.setup();
    useSettingsStore.setState(state => ({ activeApiConfig: state.apiConfig }));
    render(<ApiSettings saveAction={<button type="button">保存</button>} />);

    expect(screen.getByRole('region', { name: '服务商' })).toBeVisible();
    expect(screen.queryByLabelText('API Key')).not.toBeInTheDocument();
    await openConnection(user);
    expect(screen.getByLabelText('API Key')).toHaveAccessibleDescription('密钥保存在系统凭据库。');
    expect(screen.getByLabelText('API 地址')).toBeVisible();
    expect(screen.getByLabelText('默认模型')).toBeVisible();
    expect(screen.getByRole('button', { name: '测试连接' })).toBeDisabled();
    expect(screen.getByRole('region', { name: '连接测试' })).toContainElement(screen.getByRole('button', { name: '保存' }));
    await openConnection(user, 'openai');
    expect(screen.getByRole('combobox', { name: '协议' })).toBeEnabled();
    expect(screen.getByRole('combobox', { name: '默认模型' })).toBeEnabled();
    expect(screen.queryByRole('spinbutton', { name: '最大输出 Token' })).not.toBeInTheDocument();
    expect(saveApiConfig).not.toHaveBeenCalled();
  });

  it('returns from a connection editor without enabling it or retaining a discarded key', async () => {
    const user = userEvent.setup();
    useSettingsStore.setState(state => ({ apiConfig: state.activeApiConfig }));
    const active = useSettingsStore.getState().activeApiConfig;
    render(<ApiSettings />);
    const name = getProviderMeta('openai').name;
    const entry = screen.getByRole('button', { name });
    await user.click(entry);
    const editor = await screen.findByRole('dialog', { name: `${name}连接` });
    expect(useSettingsStore.getState().activeApiConfig).toBe(active);
    await waitFor(() => expect(screen.getByRole('button', { name: '返回' })).toHaveFocus());
    await user.type(within(editor).getByLabelText('API Key'), 'test-discarded-secret');
    await user.keyboard('{Escape}');
    const prompt = screen.getByRole('dialog', { name: '放弃未保存的配置？' });
    await user.click(within(prompt).getByRole('button', { name: '放弃修改' }));
    expect(editor).not.toBeInTheDocument();
    expect(entry).toHaveFocus();
    expect(useSettingsStore.getState().apiConfig).toBe(active);
    expect(useSettingsStore.getState().apiConfig.apiKey).toBe('');
    expect(saveApiConfig).not.toHaveBeenCalled();
  });

  it('asks for a required custom endpoint before the secret bound to it', async () => {
    const user = userEvent.setup();
    render(<ApiSettings />);
    await openConnection(user, 'custom');
    const endpoint = screen.getByLabelText('API 地址');
    const key = screen.getByLabelText('API Key');
    expect(endpoint.compareDocumentPosition(key) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.type(endpoint, 'https://gateway.example/v1');
    await user.type(key, 'synthetic-custom-key');
    await user.type(screen.getByRole('combobox', { name: '默认模型' }), 'my-model');
    await user.click(screen.getByRole('button', { name: '测试连接' }));
    expect(testModelConnection).toHaveBeenCalledWith(expect.objectContaining({
      base_url: 'https://gateway.example/v1', api_key: 'synthetic-custom-key', model: 'my-model',
    }));
  });

  it('keeps connection fields visible and edits generation parameters in a keyboard-accessible draft dialog', async () => {
    const user = userEvent.setup();
    useSettingsStore.setState(state => ({ apiConfig: { ...state.apiConfig, hasApiKey: true, credentialSource: 'keychain' } }));
    render(<ApiSettings />);
    await openConnection(userEvent.setup());
    expect(screen.getByLabelText('默认模型')).toBeVisible();
    const endpoint = screen.getByLabelText('API 地址');
    expect(endpoint).toBeVisible();
    await user.type(endpoint, '/gateway');
    expect(endpoint).toHaveValue('https://api.anthropic.com/gateway');
    const generation = screen.getByRole('button', { name: '生成参数' });
    generation.focus();
    await user.keyboard('{Enter}');
    const dialog = await screen.findByRole('dialog', { name: '生成参数' });
    fireEvent.change(within(dialog).getByRole('spinbutton', { name: '最大输出 Token' }), { target: { value: '8192' } });
    await user.keyboard('{Escape}');
    expect(dialog).not.toBeInTheDocument();
    expect(generation).toHaveFocus();
    expect(useSettingsStore.getState().apiConfig.maxTokens).toBe(8192);
    expect(useSettingsStore.getState().activeApiConfig.maxTokens).toBe(4096);
    expect(saveApiConfig).not.toHaveBeenCalled();
  });

  it('shows the runtime protocol and applies the provider default endpoint', async () => {
    const user = userEvent.setup();
    render(<ApiSettings />);
    await openConnection(userEvent.setup());

    expect(screen.getByText('Anthropic Messages')).toBeInTheDocument();
    expect(screen.getByText('外部模型服务')).toBeInTheDocument();

    await openConnection(user, 'google');

    expect(screen.getByText('OpenAI 兼容')).toBeInTheDocument();
    expect(screen.getByDisplayValue(
      'https://generativelanguage.googleapis.com/v1beta/openai',
    )).toBeInTheDocument();
  });

  it('offers visible provider model choices while retaining manual model identifiers', async () => {
    const user = userEvent.setup();
    render(<ApiSettings />);
    await openConnection(userEvent.setup());
    await openConnection(user, 'deepseek');
    const choices = screen.getByRole('combobox', { name: '默认模型' });
    await user.click(choices);
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    expect(choices).toHaveValue('deepseek-flash');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    await user.clear(choices);
    await user.type(choices, 'custom-new-model');
    expect(choices).toHaveValue('custom-new-model');
    await user.tab();
    await user.click(choices);
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: /DeepSeek.*连接/ })).toBeVisible();
    expect(choices).toHaveFocus();
    expect(useSettingsStore.getState().apiConfig.model).toBe('custom-new-model');
    expect(saveApiConfig).not.toHaveBeenCalled();
  });

  it('keeps saved reasoning and speed defaults independent and hides them for an unmatched draft model', async () => {
    const config: ApiConfig = { ...useSettingsStore.getState().activeApiConfig,
      provider: 'openai', model: 'gpt-6', baseUrl: 'https://api.openai.com/v1', protocol: 'openai_responses',
      reasoning: { options: ['low', 'medium', 'ultra'], default_effort: 'low' }, fastModeSupported: true,
    };
    useSettingsStore.setState({ activeApiConfig: config, apiConfig: config });
    useThinkingEffortStore.setState({ effort: undefined, legacyEffort: false });
    const user = userEvent.setup();
    render(<ApiSettings />);
    await openConnection(userEvent.setup());
    const speed = within(screen.getByRole('radiogroup', { name: '默认快速模式' }));
    const thinking = within(screen.getByRole('radiogroup', { name: '默认思考强度' }));
    expect(speed.getByRole('radio', { name: '跟随连接' })).toBeChecked();
    await user.click(speed.getByRole('radio', { name: '快速' }));
    expect(thinking.getByRole('radio', { name: '低' })).toBeChecked();
    await user.click(thinking.getByRole('radio', { name: '极高' }));
    await user.click(speed.getByRole('radio', { name: '标准' }));
    expect(useThinkingEffortStore.getState().effort).toBe('ultra');
    expect(useConversationModelOptionsStore.getState().defaultFastMode).toBe(false);
    expect(saveApiConfig).not.toHaveBeenCalled();
    await user.clear(screen.getByLabelText('默认模型'));
    await user.type(screen.getByLabelText('默认模型'), 'unconfirmed-model');
    expect(screen.queryByRole('radiogroup', { name: '默认快速模式' })).not.toBeInTheDocument();
    expect(screen.queryByRole('radiogroup', { name: '默认思考强度' })).not.toBeInTheDocument();
  });

  it('preserves the legacy DeepSeek default until explicitly selecting a native level', async () => {
    const config: ApiConfig = { ...useSettingsStore.getState().activeApiConfig,
      provider: 'deepseek', model: 'deepseek-v4-pro', baseUrl: 'https://api.deepseek.com',
      reasoning: { options: ['none', 'low', 'high', 'max'], default_effort: 'high' },
    };
    useSettingsStore.setState({ activeApiConfig: config, apiConfig: config });
    localStorage.setItem('angelbot-thinking-effort', JSON.stringify({ state: { effort: 'high' }, version: 0 }));
    await useThinkingEffortStore.persist.rehydrate();
    const user = userEvent.setup();
    render(<ApiSettings />);
    await openConnection(userEvent.setup());
    expect(screen.getByRole('radio', { name: '最高' })).toBeChecked();
    expect(screen.queryByRole('radio', { name: '平衡' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: '深入' }));
    expect(useThinkingEffortStore.getState()).toMatchObject({ effort: 'high', legacyEffort: false });
    expect(screen.getByRole('radio', { name: '深入' })).toBeChecked();
  });

  it('keeps a manually chosen model when the account catalog arrives late', async () => {
    const user = userEvent.setup();
    vi.mocked(chatgptPlanStatus).mockResolvedValue({ connected: true, planEnabled: true, needsSignIn: false, credentialRef: 'offline-ref', accountLabel: 'offline-account' });
    let resolve!: (models: Awaited<ReturnType<typeof chatgptPlanModels>>) => void;
    vi.mocked(chatgptPlanModels).mockImplementation(() => new Promise((done) => { resolve = done; }));
    render(<ApiSettings />);
    await openConnection(userEvent.setup());
    await openConnection(user, 'openai');
    await user.selectOptions(screen.getByLabelText('认证方式'), 'chatgpt_plan');
    await waitFor(() => expect(chatgptPlanModels).toHaveBeenCalledOnce());
    expect(screen.getByRole('combobox', { name: '默认模型' })).toHaveAccessibleDescription('正在读取账号模型…');
    await user.clear(screen.getByLabelText('默认模型'));
    await user.type(screen.getByLabelText('默认模型'), 'manual-authorized-model');
    await act(async () => { resolve([{ id: 'account-model', name: 'Account model' }]); });
    const choices = screen.getByRole('combobox', { name: '默认模型' });
    expect(choices).toBeEnabled();
    expect(screen.getByLabelText('默认模型')).toHaveValue('manual-authorized-model');
    await user.tab();
    await user.click(choices);
    await user.click(screen.getByRole('option', { name: /Account model/ }));
    expect(screen.getByLabelText('默认模型')).toHaveValue('account-model');
    expect(saveApiConfig).not.toHaveBeenCalled();
  });

  it.each(['failed', 'empty'] as const)('distinguishes a %s account catalog from a missing model capability', async (outcome) => {
    const user = userEvent.setup();
    vi.mocked(chatgptPlanStatus).mockResolvedValue({ connected: true, planEnabled: true, needsSignIn: false, credentialRef: 'offline-ref', accountLabel: 'offline-account' });
    if (outcome === 'failed') vi.mocked(chatgptPlanModels).mockRejectedValueOnce(new Error('offline catalog unavailable'));
    else vi.mocked(chatgptPlanModels).mockResolvedValueOnce([]);
    render(<ApiSettings />);
    await openConnection(userEvent.setup());
    await openConnection(user, 'openai');
    await user.selectOptions(screen.getByLabelText('认证方式'), 'chatgpt_plan');
    await screen.findByText(outcome === 'failed' ? /无法读取账号模型列表/ : '账号未提供候选，可手动填写。');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(screen.getByLabelText('默认模型')).toBeEnabled();
    expect(screen.getByRole('button', { name: '测试连接' })).toBeEnabled();
    if (outcome === 'failed') expect(screen.getByRole('alert')).toHaveTextContent('offline catalog unavailable');
    expect(saveApiConfig).not.toHaveBeenCalled();
  });

  it('explains environment-managed credentials instead of offering a misleading edit', async () => {
    useSettingsStore.setState((state) => ({
      apiConfig: {
        ...state.apiConfig,
        hasApiKey: true,
        credentialSource: 'environment',
      },
      activeApiConfig: { ...state.activeApiConfig, credentialSource: 'environment' },
    }));

    render(<ApiSettings />);
    await openConnection(userEvent.setup());

    expect(screen.getByLabelText('API Key')).toBeDisabled();
    expect(screen.getByLabelText('API Key')).toHaveAccessibleDescription(/当前由环境变量 ANTHROPIC_API_KEY 管理/);
  });

  it('requires a new key after changing the endpoint in a configured form', async () => {
    const user = userEvent.setup();
    useSettingsStore.setState((state) => ({
      apiConfig: { ...state.apiConfig, hasApiKey: true, credentialSource: 'environment' },
      activeApiConfig: { ...state.activeApiConfig, credentialSource: 'environment' },
    }));
    render(<ApiSettings />);
    await openConnection(userEvent.setup());
    const endpoint = screen.getByLabelText('API 地址');
    const key = screen.getByLabelText('API Key');
    const test = screen.getByRole('button', { name: '测试连接' });
    expect(key).toBeDisabled();

    await user.clear(endpoint);
    await user.type(endpoint, 'https://new-endpoint.example/v1');
    expect(key).toBeEnabled();
    expect(test).toBeDisabled();
    await user.type(key, 'synthetic-new-key');
    await user.click(test);
    expect(testModelConnection).toHaveBeenCalledWith(expect.objectContaining({
      base_url: 'https://new-endpoint.example/v1',
      api_key: 'synthetic-new-key',
    }));

    await user.type(endpoint, '/alternate');
    expect(key).toHaveValue('');
    expect(test).toBeDisabled();
  });

  it('focuses a malformed API address from the test action and keeps remote errors with the test', async () => {
    const user = userEvent.setup();
    render(<ApiSettings />);
    await openConnection(user);
    const endpoint = screen.getByLabelText('API 地址');
    const key = screen.getByLabelText('API Key');
    const testButton = screen.getByRole('button', { name: '测试连接' });

    await user.clear(endpoint);
    await user.type(endpoint, 'invalid-address');
    expect(endpoint).not.toHaveAttribute('aria-invalid');
    await user.tab();
    expect(endpoint).toHaveAttribute('aria-invalid', 'true');
    expect(endpoint).toHaveAccessibleDescription(/HTTP 或 HTTPS 地址/);
    expect(screen.getByText('检查 API 地址')).toBeVisible();
    await user.type(key, 'synthetic-key');
    testButton.focus();
    await user.keyboard('{Enter}');

    expect(endpoint).toHaveFocus();
    expect(endpoint).toHaveValue('invalid-address');
    expect(key).toHaveValue('synthetic-key');
    expect(testModelConnection).not.toHaveBeenCalled();

    await user.clear(endpoint);
    await user.type(endpoint, 'https://gateway.example/v1');
    expect(endpoint).not.toHaveAttribute('aria-invalid');
    expect(key).toHaveValue('');
    expect(testButton).toBeDisabled();
    await user.type(key, 'synthetic-replacement-key');
    vi.mocked(testModelConnection).mockRejectedValueOnce(new Error('暂时无法连接服务。'));
    await user.click(testButton);

    expect(testModelConnection).toHaveBeenCalledWith(expect.objectContaining({
      base_url: 'https://gateway.example/v1', api_key: 'synthetic-replacement-key',
    }));
    const testPanel = within(screen.getByRole('region', { name: '连接测试' }));
    expect(await testPanel.findByRole('alert')).toHaveTextContent('暂时无法连接服务。');
    expect(endpoint).not.toHaveAttribute('aria-invalid');
    expect(saveApiConfig).not.toHaveBeenCalled();
  });

  it('tests the current unsaved form without exposing a stored key', async () => {
    const user = userEvent.setup();
    useSettingsStore.setState((state) => ({
      apiConfig: {
        ...state.apiConfig,
        hasApiKey: true,
        credentialSource: 'keychain',
      },
    }));

    render(<ApiSettings />);
    await openConnection(userEvent.setup());
    const testPanel = within(screen.getByRole('region', { name: '连接测试' }));
    const testButton = testPanel.getByRole('button', { name: '测试连接' });
    expect(testButton).toHaveAccessibleDescription(/最多 3 次请求.*可能消耗额度.*测试不会保存/);
    await user.click(testButton);

    await waitFor(() => expect(testModelConnection).toHaveBeenCalledWith(expect.objectContaining({
      base_url: 'https://api.anthropic.com', api_key: '', provider: 'anthropic', model: 'claude-sonnet-4-20250514',
    })));
    expect(testPanel.getByText('对话和工具调用均已通过验证')).toHaveAttribute('data-state', 'success');

    for (const [status, detail] of [
      ['notObserved', '本次未收到工具调用。可核对模型或协议后重试。'],
      ['invalidCall', '工具调用格式或参数不合要求。请核对模型和协议。'],
      ['invalidResult', '模型未能根据工具结果完成回复。'],
      ['requestFailed', '工具验证请求失败。可检查服务状态后重试。'],
      ['timedOut', '工具验证在 60 秒内未完成。可稍后重试。'],
    ] as const) {
      vi.mocked(testModelConnection).mockResolvedValue({ toolRoundTrip: status });
      await user.click(screen.getByRole('button', { name: '测试连接' }));
      await waitFor(() => expect(screen.getByText(detail)).toBeInTheDocument());
      expect(within(screen.getByRole('region', { name: '连接测试' })).getByText('对话连接正常，工具往返未验证')).toBeInTheDocument();
      expect(screen.getByText('对话连接正常，工具往返未验证')).toHaveAttribute('data-state', 'partial');
      expect(screen.queryByText('对话和工具调用均已通过验证')).not.toBeInTheDocument();
      expect(saveApiConfig).not.toHaveBeenCalled();
    }
  });

  it('allows custom protocols and explicit no-auth without an API key', async () => {
    const user = userEvent.setup(); render(<ApiSettings />);
    await openConnection(userEvent.setup());
    await openConnection(user, 'custom');
    await user.selectOptions(screen.getByLabelText('协议'), 'anthropic_messages');
    await user.selectOptions(screen.getByLabelText('认证方式'), 'none');
    await user.type(screen.getByLabelText('默认模型'), 'local-model');
    await user.type(screen.getByLabelText('API 地址'), 'http://localhost:1234');
    expect(screen.queryByLabelText('API Key')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '测试连接' }));
    expect(testModelConnection).toHaveBeenCalledWith(expect.objectContaining({ protocol: 'anthropic_messages', auth_mode: 'none', model: 'local-model' }));
  });

  it('does not start OAuth on selection and fixes the plan route without showing keys', async () => {
    const user = userEvent.setup(); render(<ApiSettings />);
    await openConnection(userEvent.setup());
    await openConnection(user, 'openai');
    await user.selectOptions(screen.getByLabelText('认证方式'), 'chatgpt_plan');
    await waitFor(() => expect(chatgptPlanStatus).toHaveBeenCalled());
    expect(chatgptPlanSignIn).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('API Key')).not.toBeInTheDocument();
    expect(screen.getByLabelText('API 地址')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('API 地址')).toHaveValue('https://api.openai.com/v1');
    expect(screen.getByLabelText('协议')).toBeDisabled();
    expect(screen.getByRole('button', { name: '测试连接' })).toBeDisabled();
    expect(within(screen.getByRole('region', { name: 'ChatGPT 套餐' })).getByText(/不会切换到 API 计费/)).toBeVisible();
  });

  it('shows protected status failures and restores the saved plan through a status-only retry', async () => {
    const user = userEvent.setup();
    const plan = {
      ...useSettingsStore.getState().apiConfig,
      provider: 'openai' as const, model: 'gpt-6-luna',
      baseUrl: 'https://api.openai.com/v1', protocol: 'openai_responses' as const,
      authMode: 'chatgpt_plan' as const, credentialRef: 'saved-ref',
      planConnected: true, planEnabled: true,
    };
    useSettingsStore.setState({ apiConfig: plan, activeApiConfig: plan });
    vi.mocked(chatgptPlanStatus).mockRejectedValueOnce('资料正在迁移或需要恢复。');
    vi.mocked(chatgptPlanStatus).mockResolvedValueOnce({
      connected: true, planEnabled: true, needsSignIn: false,
      credentialRef: 'saved-ref', accountLabel: 'saved-account',
    });
    render(<ApiSettings />);
    await openConnection(userEvent.setup());

    const testPanel = within(screen.getByRole('region', { name: '连接测试' }));
    expect(await testPanel.findByText('无法读取 ChatGPT 连接状态')).toBeInTheDocument();
    expect(screen.getByText('无法读取账号状态')).toBeInTheDocument();
    expect(useSettingsStore.getState().activeApiConfig).toMatchObject({
      credentialRef: 'saved-ref', planEnabled: false, planStatusError: '资料正在迁移或需要恢复。',
    });
    expect(screen.queryByText('尚未连接 ChatGPT 账号')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Continue with ChatGPT' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '重新检查连接状态' }));
    expect(await screen.findByText('saved-account · 已授权套餐用量')).toBeInTheDocument();
    expect(useSettingsStore.getState().activeApiConfig).toMatchObject({
      credentialRef: 'saved-ref', planEnabled: true, planStatusError: null,
    });
    expect(chatgptPlanSignIn).not.toHaveBeenCalled();
    expect(saveApiConfig).not.toHaveBeenCalled();
  });

  it('requires explicit sign-in, loads the authorized account catalog and does not save or auto-switch models', async () => {
    const user = userEvent.setup();
    vi.mocked(chatgptPlanSignIn).mockResolvedValue({ connected: true, planEnabled: true, needsSignIn: false, credentialRef: 'opaque-account-ref', accountLabel: 'offline-account' });
    render(<ApiSettings />);
    await openConnection(userEvent.setup());
    await openConnection(user, 'openai');
    await user.selectOptions(screen.getByLabelText('认证方式'), 'chatgpt_plan');
    const button = await screen.findByRole('button', { name: 'Continue with ChatGPT' });
    await waitFor(() => expect(button).toBeEnabled());
    const chosenModel = useSettingsStore.getState().apiConfig.model;
    await user.click(button);
    await waitFor(() => expect(chatgptPlanModels).toHaveBeenCalled());
    expect(screen.getByRole('dialog', { name: 'ChatGPT 套餐授权说明' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '知道了' }));
    expect(useSettingsStore.getState().apiConfig.model).toBe(chosenModel);
    expect(saveApiConfig).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().apiConfig.credentialRef).toBe('opaque-account-ref');
    expect(useSettingsStore.getState().activeApiConfig).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-4-20250514', hasApiKey: true });
    expect(useSettingsStore.getState().activeApiConfig.authMode).not.toBe('chatgpt_plan');
    expect(screen.getByRole('button', { name: '测试连接' })).toBeEnabled();
    await user.clear(screen.getByLabelText('默认模型'));
    await user.type(screen.getByLabelText('默认模型'), 'manual-authorized-model');
    await user.click(screen.getByRole('button', { name: '测试连接' }));
    expect(testModelConnection).toHaveBeenCalledWith(expect.objectContaining({ provider: 'openai', protocol: 'openai_responses', auth_mode: 'chatgpt_plan', credential_ref: 'opaque-account-ref', api_key: '', model: 'manual-authorized-model' }));
  });

  it('offers explicit cancellation without applying a late login result', async () => {
    const user = userEvent.setup();
    let resolve: ((status: Awaited<ReturnType<typeof chatgptPlanSignIn>>) => void) | undefined;
    vi.mocked(chatgptPlanSignIn).mockImplementation(() => new Promise((done) => { resolve = done; }));
    render(<ApiSettings />);
    await openConnection(userEvent.setup());
    await openConnection(user, 'openai');
    await user.selectOptions(screen.getByLabelText('认证方式'), 'chatgpt_plan');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue with ChatGPT' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Continue with ChatGPT' }));
    await user.click(screen.getByRole('button', { name: '取消登录' }));
    expect(chatgptPlanCancelSignIn).toHaveBeenCalledOnce();
    await act(async () => { resolve?.({ connected: true, planEnabled: true, needsSignIn: false, accountLabel: 'late', credentialRef: 'late-ref' }); });
    await waitFor(() => expect(screen.queryByText(/late ·/)).not.toBeInTheDocument());
    expect(useSettingsStore.getState().apiConfig.credentialRef).toBeNull();
  });

  it('refreshes local status when revocation reports an error after disconnect', async () => {
    const user = userEvent.setup();
    vi.mocked(chatgptPlanStatus).mockResolvedValueOnce({ connected: true, planEnabled: true, needsSignIn: false, accountLabel: 'connected', credentialRef: 'old-ref' });
    vi.mocked(chatgptPlanDisconnect).mockRejectedValue(new Error('remote revocation unavailable'));
    render(<ApiSettings />);
    await openConnection(userEvent.setup());
    await openConnection(user, 'openai');
    await user.selectOptions(screen.getByLabelText('认证方式'), 'chatgpt_plan');
    await waitFor(() => expect(screen.getByRole('button', { name: '断开 ChatGPT 连接' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: '断开 ChatGPT 连接' }));
    await waitFor(() => expect(chatgptPlanStatus).toHaveBeenCalledTimes(2));
    expect(useSettingsStore.getState().apiConfig.credentialRef).toBeNull();
    expect(screen.getByRole('button', { name: '测试连接' })).toBeDisabled();
  });

  it('does not mark an edited model as tested when an old test finishes late', async () => {
    const user = userEvent.setup();
    let resolve: ((report: Awaited<ReturnType<typeof testModelConnection>>) => void) | undefined;
    vi.mocked(testModelConnection).mockImplementation(() => new Promise((done) => { resolve = done; }));
    useSettingsStore.setState((state) => ({ apiConfig: { ...state.apiConfig, hasApiKey: true } }));
    render(<ApiSettings />);
    await openConnection(userEvent.setup());
    await user.click(screen.getByRole('button', { name: '测试连接' }));
    await user.clear(screen.getByLabelText('默认模型'));
    await user.type(screen.getByLabelText('默认模型'), 'edited-model');
    await act(async () => { resolve?.({ toolRoundTrip: 'verified' }); });
    expect(within(screen.getByRole('region', { name: '连接测试' })).getByText('尚未测试')).toBeInTheDocument();
    expect(screen.queryByText('对话和工具调用均已通过验证')).not.toBeInTheDocument();
  });

  it('does not apply an old disconnect result after a new plan lifecycle starts', async () => {
    const user = userEvent.setup();
    const connected = { connected: true, planEnabled: true, needsSignIn: false, accountLabel: 'new-account', credentialRef: 'new-ref' };
    vi.mocked(chatgptPlanStatus).mockResolvedValue(connected);
    let resolve: ((status: Awaited<ReturnType<typeof chatgptPlanDisconnect>>) => void) | undefined;
    vi.mocked(chatgptPlanDisconnect).mockImplementation(() => new Promise((done) => { resolve = done; }));
    render(<ApiSettings />);
    await openConnection(userEvent.setup());
    await openConnection(user, 'openai');
    await user.selectOptions(screen.getByLabelText('认证方式'), 'chatgpt_plan');
    await waitFor(() => expect(screen.getByRole('button', { name: '断开 ChatGPT 连接' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: '断开 ChatGPT 连接' }));
    await user.selectOptions(screen.getByLabelText('认证方式'), 'api_key');
    await user.selectOptions(screen.getByLabelText('认证方式'), 'chatgpt_plan');
    await waitFor(() => expect(chatgptPlanStatus).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(useSettingsStore.getState().apiConfig.credentialRef).toBe('new-ref'));
    await act(async () => { resolve?.({ connected: false, planEnabled: false, needsSignIn: true, accountLabel: null, credentialRef: null }); });
    expect(useSettingsStore.getState().apiConfig.credentialRef).toBe('new-ref');
    expect(useSettingsStore.getState().apiConfig.planEnabled).toBe(true);
  });

  it('preserves the old account when an explicit account change is cancelled', async () => {
    const user = userEvent.setup();
    const oldAccount = { connected: true, planEnabled: true, needsSignIn: false, accountLabel: 'original-account', credentialRef: 'original-ref' };
    useSettingsStore.setState((state) => ({ activeApiConfig: { ...state.activeApiConfig, provider: 'openai', model: 'saved-model', baseUrl: 'https://api.openai.com/v1', protocol: 'openai_responses', authMode: 'chatgpt_plan', credentialRef: 'original-ref', planEnabled: true, planConnected: true } }));
    vi.mocked(chatgptPlanStatus).mockResolvedValue(oldAccount);
    let resolve: ((status: Awaited<ReturnType<typeof chatgptPlanChangeAccount>>) => void) | undefined;
    vi.mocked(chatgptPlanChangeAccount).mockImplementation(() => new Promise((done) => { resolve = done; }));
    render(<ApiSettings />);
    await openConnection(userEvent.setup());
    await openConnection(user, 'openai');
    await user.selectOptions(screen.getByLabelText('认证方式'), 'chatgpt_plan');
    await waitFor(() => expect(screen.getByRole('button', { name: '更换账号' })).toBeEnabled());
    expect(chatgptPlanChangeAccount).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '更换账号' }));
    expect(chatgptPlanChangeAccount).toHaveBeenCalledOnce();
    await user.click(screen.getByRole('button', { name: '取消登录' }));
    expect(chatgptPlanCancelSignIn).toHaveBeenCalledOnce();
    await act(async () => { resolve?.({ ...oldAccount, accountLabel: 'late-replacement', credentialRef: 'late-ref' }); });
    expect(useSettingsStore.getState().apiConfig.credentialRef).toBe('original-ref');
    expect(useSettingsStore.getState().apiConfig.planEnabled).toBe(true);
    expect(useSettingsStore.getState().activeApiConfig).toMatchObject({ credentialRef: 'original-ref', model: 'saved-model', planEnabled: true });
    expect(screen.getByText(/original-account · 已授权套餐用量/)).toBeInTheDocument();
    expect(screen.queryByText(/late-replacement/)).not.toBeInTheDocument();
    expect(saveApiConfig).not.toHaveBeenCalled();
  });

  it('updates the account draft and catalog after an explicit change without saving or selecting a model', async () => {
    const user = userEvent.setup();
    useSettingsStore.setState((state) => ({ activeApiConfig: { ...state.activeApiConfig, provider: 'openai', model: 'saved-model', baseUrl: 'https://api.openai.com/v1', protocol: 'openai_responses', authMode: 'chatgpt_plan', credentialRef: 'old-ref', planEnabled: true, planConnected: true } }));
    vi.mocked(chatgptPlanStatus).mockResolvedValue({ connected: true, planEnabled: true, needsSignIn: false, accountLabel: 'old-account', credentialRef: 'old-ref' });
    vi.mocked(chatgptPlanChangeAccount).mockResolvedValue({ connected: true, planEnabled: true, needsSignIn: false, accountLabel: 'new-account', credentialRef: 'new-ref' });
    vi.mocked(chatgptPlanModels).mockResolvedValueOnce([{ id: 'old-model', name: 'Old model' }]).mockResolvedValueOnce([{ id: 'new-model', name: 'New model' }]);
    render(<ApiSettings />);
    await openConnection(userEvent.setup());
    await openConnection(user, 'openai');
    await user.selectOptions(screen.getByLabelText('认证方式'), 'chatgpt_plan');
    await waitFor(() => expect(screen.getByRole('button', { name: '更换账号' })).toBeEnabled());
    await waitFor(() => expect(chatgptPlanModels).toHaveBeenCalledOnce());
    const chosenModel = useSettingsStore.getState().apiConfig.model;
    await user.click(screen.getByRole('button', { name: '更换账号' }));
    await waitFor(() => expect(useSettingsStore.getState().apiConfig.credentialRef).toBe('new-ref'));
    await waitFor(() => expect(chatgptPlanModels).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('dialog', { name: 'ChatGPT 套餐授权说明' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '知道了' }));
    expect(screen.getByText(/new-account · 已授权套餐用量/)).toBeInTheDocument();
    expect(useSettingsStore.getState().apiConfig.model).toBe(chosenModel);
    expect(useSettingsStore.getState().activeApiConfig).toMatchObject({ authMode: 'chatgpt_plan', credentialRef: 'old-ref', model: 'saved-model', planEnabled: false, planConnected: false });
    expect(chatgptPlanSignIn).not.toHaveBeenCalled();
    expect(saveApiConfig).not.toHaveBeenCalled();
  });
});
