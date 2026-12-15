import { describe, expect, it } from 'vitest';
import { getModelConfigReadiness } from '../model-config';
import { supportsTemperature } from '../modelCapabilities';
import { getModelDisplayName, getModelsForProvider, getProviderMeta, providerProtocolLabel } from './index';

describe('provider registry', () => {
  const presets = [
    ['qwen', 'dashscope.aliyuncs.com/compatible-mode/v1', 'DASHSCOPE_API_KEY'],
    ['moonshot', 'api.moonshot.cn/v1', 'MOONSHOT_API_KEY'],
    ['zhipu', 'open.bigmodel.cn/api/paas/v4', 'ZHIPUAI_API_KEY'],
    ['minimax', 'api.minimax.cn/v1', 'MINIMAX_API_KEY'],
    ['doubao', 'ark.cn-beijing.volces.com/api/v3', 'ARK_API_KEY'],
    ['siliconflow', 'api.siliconflow.cn/v1', 'SILICONFLOW_API_KEY'],
    ['xai', 'api.x.ai/v1', 'XAI_API_KEY'],
    ['mistral', 'api.mistral.ai/openai/v1', 'MISTRAL_API_KEY'],
    ['openrouter', 'openrouter.ai/api/v1', 'OPENROUTER_API_KEY'],
    ['together', 'api.together.ai/v1', 'TOGETHER_API_KEY'],
  ] as const;
  const connection = { baseUrl: '', apiKey: '', maxTokens: 4096, temperature: 0.7 };

  it.each(presets)('binds %s to its own API endpoint and key and allows account-specific model IDs', (id, endpoint, envKey) => {
    const meta = getProviderMeta(id);
    expect(meta).toMatchObject({
      id, envKey, defaultBaseUrl: 'https://' + endpoint, requiresKey: true,
      protocol: 'openai-chat-completions', endpointMode: 'editable',
    });
    expect(getModelsForProvider(id)[0].value.trim()).toBeTruthy();
    const config = { ...connection, provider: id, model: 'account-only-model' };
    expect(getModelConfigReadiness(config, true)).toMatchObject({ kind: 'needs-credentials' });
    expect(getModelConfigReadiness({ ...config, hasApiKey: true }, true)).toEqual({ kind: 'ready' });
    expect(getModelConfigReadiness({ ...config, authMode: 'chatgpt_plan' }, true)).toMatchObject({ kind: 'invalid' });
  });

  it('only hides fixed temperature controls on the corresponding official transport', () => {
    for (const provider of ['moonshot', 'minimax'] as const) {
      for (const { value: model } of getModelsForProvider(provider)) {
        const config = { ...connection, provider, model };
        expect(supportsTemperature(config)).toBe(false);
        expect(supportsTemperature({ ...config, baseUrl: getProviderMeta(provider).defaultBaseUrl + '/' })).toBe(false);
        expect(supportsTemperature({ ...config, model: 'other-model' })).toBe(true);
        expect(supportsTemperature({ ...config, baseUrl: 'https://relay.example/v1' })).toBe(true);
      }
    }
  });

  it('keeps retired IDs readable in old connections without offering them to new ones', () => {
    expect(getModelsForProvider('anthropic')[0].value).toBe('claude-sonnet-4-6');
    expect(getModelDisplayName('anthropic', 'claude-sonnet-4-6')).toBe('Claude Sonnet 4.6');
    expect(getModelDisplayName('custom', 'claude-sonnet-4-20250514')).toBe('claude-sonnet-4-20250514');
    for (const [provider, id, label] of [
      ['anthropic', 'claude-sonnet-4-20250514', 'Claude Sonnet 4'],
      ['google', 'gemini-2.5-pro', 'Gemini 2.5 Pro'],
      ['deepseek', 'deepseek-v4-flash', 'DeepSeek V4 Flash'],
      ['groq', 'groq/compound', 'Groq Compound'],
    ] as const) {
      expect(getModelDisplayName(provider, id)).toBe(label);
      expect(getModelsForProvider(provider).map(option => option.value)).not.toContain(id);
    }
  });

  it('describes the actual protocol and endpoint contract used at runtime', () => {
    expect(providerProtocolLabel('anthropic')).toBe('Anthropic Messages');
    expect(providerProtocolLabel('google')).toBe('OpenAI 兼容');
    expect(providerProtocolLabel('openai', 'openai_responses')).toBe('OpenAI Responses');
    expect(providerProtocolLabel('custom', 'anthropic_messages')).toBe('Anthropic Messages');
    expect(getProviderMeta('google').defaultBaseUrl)
      .toBe('https://generativelanguage.googleapis.com/v1beta/openai');
    expect(getProviderMeta('ollama')).toMatchObject({
      isLocal: true,
      endpointMode: 'required',
      protocol: 'openai-chat-completions',
    });
  });
});
