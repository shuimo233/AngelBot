import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiProviderConfig, ChatgptPlanStatus } from '$lib/commands/settings';
import { fromRustConfig, useSettingsStore } from '$stores/settings';
import { SettingsModal } from './index';

const nativeInvoke = vi.hoisted(() => vi.fn());
vi.mock('$lib/invoke', () => ({ invoke: nativeInvoke }));

const savedPlan: ApiProviderConfig = {
  provider: 'openai', model: 'saved-plan-model', base_url: 'https://api.openai.com/v1',
  api_key: '', has_api_key: false, protocol: 'openai_responses', auth_mode: 'chatgpt_plan',
  credential_ref: 'offline-account-ref', plan_connected: true, plan_enabled: true,
  max_tokens: 4096, temperature: 0.7,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('SettingsModal model save confirmation through native commands', () => {
  let readback: () => Promise<ApiProviderConfig>;
  let save: () => Promise<void>;
  let lastSaved: ApiProviderConfig;
  let loads: number;
  let planStatus: () => Promise<ChatgptPlanStatus>;

  beforeEach(() => {
    localStorage.clear();
    useSettingsStore.getState().loadProfile();
    loads = 0;
    lastSaved = savedPlan;
    save = async () => {};
    readback = async () => lastSaved;
    planStatus = async () => ({
      connected: true, planEnabled: true, needsSignIn: false, accountLabel: 'offline-account',
      credentialRef: savedPlan.credential_ref ?? null,
    });
    const config = fromRustConfig(savedPlan);
    useSettingsStore.setState({ apiConfig: config, activeApiConfig: config, apiConfigLoaded: true, apiConfigLoadError: null });
    nativeInvoke.mockReset().mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      switch (command) {
        case 'load_api_config': return ++loads === 1 ? savedPlan : await readback();
        case 'save_api_config':
          lastSaved = (args as { config: ApiProviderConfig }).config;
          return await save();
        case 'chatgpt_plan_status': return await planStatus();
        case 'chatgpt_plan_models': return [{ id: savedPlan.model, name: 'Saved plan model' }];
        default: throw new Error(`Unexpected native command: ${command}`);
      }
    });
  });

  it('keeps edited suggestions across category changes and guards a jump to the library without accepting them', async () => {
    const user = userEvent.setup();
    const close = vi.fn();
    nativeInvoke.mockImplementation(async (command: string) => {
      if (command === 'load_api_config') return savedPlan;
      if (command === 'get_evolution_proposals') {
        return [{ id: 'fact', proposalType: 'memory', content: '喜欢绘画', importance: 5 }];
      }
      if (command === 'get_memories') return [];
      throw new Error(command);
    });
    render(<SettingsModal isOpen initialPage="memory" onClose={close} />);
    await user.type(await screen.findByLabelText('建议记住的内容'), '和摄影');
    await user.click(screen.getByLabelText('永久保留'));
    await user.click(screen.getByRole('button', { name: '对话' }));
    await user.click(screen.getByRole('button', { name: '人物卡与试答' }));
    expect(close).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '继续编辑' }));
    expect(await screen.findByLabelText('建议记住的内容')).toHaveValue('喜欢绘画和摄影');
    expect(screen.getByLabelText('永久保留')).toBeChecked();
    await user.click(screen.getByRole('button', { name: '关于我' }));
    expect(screen.getByRole('alert')).toHaveTextContent('尚未加入长期记忆');
    await user.click(screen.getByRole('button', { name: '放弃未保存修改并关闭' }));
    expect(close).toHaveBeenCalledTimes(1);
    expect(nativeInvoke.mock.calls.map(([cmd]) => cmd)).not.toContain('accept_evolution_proposal');
  });

  async function openAndEdit(onClose = () => {}) {
    const user = userEvent.setup();
    const frame = render(<SettingsModal isOpen initialPage="api" onClose={onClose} />);
    await user.click(await screen.findByRole('button', { name: '配置当前连接' }));
    await screen.findByText('offline-account · 已授权套餐用量');
    await waitFor(() => expect(loads).toBe(1));
    await user.clear(screen.getByLabelText('默认模型'));
    await user.type(screen.getByLabelText('默认模型'), 'new-plan-model');
    return { user, frame };
  }

  it.each([false, true])('opens the current connection directly and offers sign-in only when required (%s)', async needsSignIn => {
    const status = await planStatus();
    planStatus = async () => ({ ...status, needsSignIn, planEnabled: !needsSignIn });
    const user = userEvent.setup();
    render(<SettingsModal isOpen initialPage="api" initialModelConnection="current" onClose={() => {}} />);
    const editor = within(await screen.findByRole('dialog', { name: /OpenAI.*连接/ }));
    expect(editor.getByLabelText('默认模型')).toHaveValue(savedPlan.model);
    expect(await editor.findByText(needsSignIn ? 'offline-account · 需要重新授权套餐用量' : 'offline-account · 已授权套餐用量')).toBeVisible();
    if (needsSignIn) expect(editor.getByRole('button', { name: 'Continue with ChatGPT' })).toBeEnabled();
    else expect(editor.queryByRole('button', { name: 'Continue with ChatGPT' })).not.toBeInTheDocument();
    await user.click(editor.getByRole('button', { name: '返回' }));
    expect(screen.queryByRole('dialog', { name: /OpenAI.*连接/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '配置当前连接' })).toHaveFocus();
    expect(nativeInvoke.mock.calls.map(([command]) => command)).toEqual(needsSignIn
      ? ['load_api_config', 'chatgpt_plan_status']
      : ['load_api_config', 'chatgpt_plan_status', 'chatgpt_plan_models']);
  });

  it.each([true, false])('rechecks the grant after model discovery fails without retrying it (expired %s)', async expired => {
    const granted = await planStatus();
    let reads = 0;
    nativeInvoke.mockImplementation(async (command: string) => {
      if (command === 'load_api_config') return savedPlan;
      if (command === 'chatgpt_plan_models') throw new Error('model lookup failed');
      if (command === 'chatgpt_plan_status') {
        reads += 1;
        if (expired && reads > 1) return { ...granted, connected: false, planEnabled: false, needsSignIn: true };
        return granted;
      }
      throw new Error(command);
    });
    render(<SettingsModal isOpen initialPage="api" initialModelConnection="current" onClose={() => {}} />);
    const editor = within(await screen.findByRole('dialog', { name: /OpenAI.*连接/ }));
    await waitFor(() => expect(reads).toBe(2));
    expect(editor.getByLabelText('默认模型')).toHaveValue(savedPlan.model);
    if (expired) {
      expect(await editor.findByText('ChatGPT 套餐授权已失效，请重新登录。')).toBeVisible();
      expect(editor.getByRole('button', { name: 'Continue with ChatGPT' })).toBeEnabled();
      expect(editor.getByRole('button', { name: '测试连接' })).toBeDisabled();
    } else {
      expect(await editor.findByText(/无法读取账号模型列表/)).toBeVisible();
      expect(editor.queryByRole('button', { name: 'Continue with ChatGPT' })).not.toBeInTheDocument();
    }
    expect(nativeInvoke.mock.calls.map(([cmd]) => cmd)).toEqual([
      'load_api_config', 'chatgpt_plan_status', 'chatgpt_plan_models', 'chatgpt_plan_status',
    ]);
  });

  it('retains an existing connection draft until the user explicitly chooses the saved connection', async () => {
    useSettingsStore.getState().updateApiConfig({ model: 'existing-connection-draft' });
    const user = userEvent.setup();
    render(<SettingsModal isOpen initialPage="api" initialModelConnection="current" onClose={() => {}} />);
    const guard = within(await screen.findByRole('dialog', { name: '放弃未保存的配置？' }));
    await user.click(guard.getByRole('button', { name: '继续编辑' }));
    expect(useSettingsStore.getState().apiConfig.model).toBe('existing-connection-draft');
    expect(useSettingsStore.getState().activeApiConfig.model).toBe(savedPlan.model);
    expect(nativeInvoke).not.toHaveBeenCalled();
  });

  it('opens the effective provider returned by the host rather than the previous local selection', async () => {
    nativeInvoke.mockResolvedValueOnce({
      provider: 'deepseek', model: 'deepseek-v4-fast', base_url: 'https://api.deepseek.com',
      api_key: '', has_api_key: true, auth_mode: 'api_key', max_tokens: 4096, temperature: 0.7,
    } satisfies ApiProviderConfig);
    render(<SettingsModal isOpen initialPage="api" initialModelConnection="current" onClose={() => {}} />);
    const editor = within(await screen.findByRole('dialog', { name: /DeepSeek.*连接/ }));
    expect(editor.getByLabelText('默认模型')).toHaveValue('deepseek-v4-fast');
    expect(nativeInvoke.mock.calls.map(([command]) => command)).toEqual(['load_api_config']);
  });

  it.each(['failed', 'mismatched'] as const)('never reports saved when effective configuration readback is %s', async (outcome) => {
    readback = outcome === 'failed'
      ? async () => { throw new Error('offline readback unavailable'); }
      : async () => savedPlan;
    const { user } = await openAndEdit();
    await user.click(screen.getByRole('button', { name: '保存并使用' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '重试保存' })).toBeEnabled());
    expect(screen.queryByRole('button', { name: '已保存' })).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('无法确认模型配置已生效');
    expect(screen.getByLabelText('默认模型')).toHaveValue('new-plan-model');
  });

  it('retains the specific save failure and draft without automatically retrying', async () => {
    save = async () => { throw new Error('configuration is busy; retry after the active task finishes'); };
    const { user } = await openAndEdit();
    await user.click(screen.getByRole('button', { name: '保存并使用' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '重试保存' })).toBeEnabled());
    expect(screen.getByRole('alert')).toHaveTextContent('模型配置保存未能确认成功：configuration is busy; retry after the active task finishes');
    expect(screen.getByLabelText('默认模型')).toHaveValue('new-plan-model');
    expect(screen.queryByRole('button', { name: '已保存' })).not.toBeInTheDocument();
    expect(nativeInvoke.mock.calls.filter(([command]) => command === 'save_api_config')).toHaveLength(1);
    expect(loads).toBe(1);
  });

  it('keeps a newer selection unsaved when it was entered during save', async () => {
    const pendingSave = deferred<void>();
    save = () => pendingSave.promise;
    const close = vi.fn();
    const { user } = await openAndEdit(close);
    await user.click(screen.getByRole('button', { name: '保存并使用' }));
    expect(screen.getByRole('button', { name: '保存中…' })).toBeDisabled();
    await user.clear(screen.getByLabelText('默认模型'));
    await user.type(screen.getByLabelText('默认模型'), 'newer-plan-model');
    expect(screen.getByRole('button', { name: '返回' })).toBeDisabled();
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: /OpenAI.*连接/ })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: '放弃未保存的配置？' })).not.toBeInTheDocument();
    await act(async () => { pendingSave.resolve(undefined); });
    await waitFor(() => expect(loads).toBe(2));
    expect(screen.getByLabelText('默认模型')).toHaveValue('newer-plan-model');
    expect(screen.getByRole('button', { name: '保存并使用' })).toBeEnabled();
    expect(useSettingsStore.getState().activeApiConfig.model).toBe('new-plan-model');
    expect(close).not.toHaveBeenCalled();
  });

  it('does not label a late model-save failure as a failure of the newly selected settings page', async () => {
    let rejectSave!: (reason: Error) => void;
    save = () => new Promise<void>((_resolve, reject) => { rejectSave = reject; });
    const onClose = vi.fn();
    const { user, frame } = await openAndEdit(onClose);
    await user.click(screen.getByRole('button', { name: '保存并使用' }));
    frame.rerender(<SettingsModal isOpen initialPage="personality" onClose={onClose} />);
    await screen.findByRole('heading', { name: '性格' });
    await act(async () => { rejectSave(new Error('offline model save failed')); });

    expect(screen.getByRole('button', { name: /^保存$/ })).toBeDisabled();
    expect(screen.queryByText(/性格修改保存未能确认成功/)).not.toBeInTheDocument();
    expect(screen.queryByText(/offline model save failed/)).not.toBeInTheDocument();
    expect(useSettingsStore.getState().apiConfig.model).toBe('new-plan-model');
    expect(useSettingsStore.getState().activeApiConfig.model).toBe(savedPlan.model);
    expect(nativeInvoke.mock.calls.filter(([command]) => command === 'save_api_config')).toHaveLength(1);
  });

  it('guards Escape and overlay closure, preserves edits on cancel, and discards only after explicit choice', async () => {
    const close = vi.fn();
    const { user } = await openAndEdit(close);
    const originalProfile = useSettingsStore.getState().profile;
    act(() => useSettingsStore.getState().updateProfile({ bio: '未保存的性格修改' }));
    await user.keyboard('{Escape}');
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: '放弃未保存的配置？' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '继续编辑' }));
    expect(screen.getByLabelText('默认模型')).toHaveValue('new-plan-model');
    expect(useSettingsStore.getState().profile.bio).toBe('未保存的性格修改');
    await user.click(document.querySelector('.settings-overlay')!);
    expect(close).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '放弃未保存修改并关闭' }));
    expect(close).toHaveBeenCalledTimes(1);
    expect(useSettingsStore.getState().apiConfig.model).toBe(savedPlan.model);
    expect(useSettingsStore.getState().profile).toEqual(originalProfile);
    expect(nativeInvoke.mock.calls.map(([command]) => command)).not.toContain('save_api_config');
  });

  it('does not mistake background plan readiness changes for unsaved model edits', async () => {
    const close = vi.fn();
    const user = userEvent.setup();
    render(<SettingsModal isOpen initialPage="api" onClose={close} />);
    await screen.findByText(savedPlan.model);
    act(() => useSettingsStore.getState().invalidatePlanBinding(null));
    await user.keyboard('{Escape}');
    expect(close).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/还有未保存的模型或性格修改/)).not.toBeInTheDocument();
  });

  it('keeps unsaved edits when an external settings shortcut changes the page', async () => {
    const close = vi.fn();
    const frame = render(<SettingsModal isOpen initialPage="api" onClose={close} />);
    await screen.findByText(savedPlan.model);
    act(() => {
      useSettingsStore.getState().updateApiConfig({ model: 'unsaved-model' });
      useSettingsStore.getState().updateProfile({ bio: '未保存的性格内容' });
    });
    frame.rerender(<SettingsModal isOpen initialPage="personality" onClose={close} />);
    expect(useSettingsStore.getState().apiConfig.model).toBe('unsaved-model');
    expect(useSettingsStore.getState().profile.bio).toBe('未保存的性格内容');
    expect(loads).toBe(1);
    await userEvent.keyboard('{Escape}');
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByText(/还有未保存的模型或性格修改/)).toBeInTheDocument();
  });

  it('keeps a worldbook excerpt drafted outside settings until it is explicitly saved', async () => {
    const user = userEvent.setup();
    const close = vi.fn();
    const frame = render(<SettingsModal isOpen={false} initialPage="personality" onClose={close} />);
    act(() => useSettingsStore.getState().updateProfile({ personaNotes: '已选摘录', bio: '其他性格草稿' }));
    frame.rerender(<SettingsModal isOpen initialPage="personality" onClose={close} />);
    expect(useSettingsStore.getState().profile.personaNotes).toBe('已选摘录');
    expect(useSettingsStore.getState().activeProfile.personaNotes).not.toBe('已选摘录');
    await user.keyboard('{Escape}');
    expect(close).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '继续编辑' }));
    await user.click(screen.getByRole('button', { name: /^保存$/ }));
    expect(useSettingsStore.getState().activeProfile).toMatchObject({ personaNotes: '已选摘录', bio: '其他性格草稿' });
    expect(screen.getByRole('button', { name: '已保存' })).toBeDisabled();
    expect(JSON.parse(localStorage.getItem('angelbot_profile') ?? '{}')).toMatchObject({ personaNotes: '已选摘录' });
  });

  it('clears saved confirmation after a subsequent model edit', async () => {
    const { user } = await openAndEdit();
    await user.click(screen.getByRole('button', { name: '保存并使用' }));
    await screen.findByRole('button', { name: '已保存' });
    await user.type(screen.getByLabelText('默认模型'), '-next');
    expect(screen.queryByRole('button', { name: '已保存' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存并使用' })).toBeEnabled();
  });
});
