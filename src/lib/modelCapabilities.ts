import type { ApiConfig } from '$types';
import { getProviderMeta } from './providers';
import type { ThinkingEffort } from '$stores/thinkingEffort';

export const THINKING_LABELS: Record<ThinkingEffort, string> = {
  none: '关闭',
  minimal: '最少',
  low: '低',
  medium: '平衡',
  high: '深入',
  xhigh: '超高',
  max: '最高',
  ultra: '极高',
};

export function modelConnectionIdentity(config: ApiConfig): string {
  return JSON.stringify([config.provider, config.protocol, config.authMode, config.baseUrl, config.credentialRef]);
}

export const MODEL_SPEED_CHOICES = [{ value: 'standard', label: '标准' }, { value: 'fast', label: '快速' }] as const;

export function modelSpeedChoice(fastMode: boolean | undefined) {
  return fastMode === undefined ? 'inherit' : fastMode ? 'fast' : 'standard';
}

const LEGACY_DEEPSEEK_EFFORT: Partial<Record<ThinkingEffort, ThinkingEffort>> = {
  low: 'none', medium: 'high', high: 'max',
};

/** Whether the active transport will accept the app's temperature parameter. */
export function supportsTemperature(config: ApiConfig | null): boolean {
  if (!config) return false;
  const model = config.model.trim().toLowerCase();
  // Match the host's official Chat Completions bindings. Custom gateways
  // and future model IDs can expose different sampling controls.
  if ((config.provider === 'moonshot' || config.provider === 'minimax')
    && (!config.protocol || config.protocol === 'openai_chat_completions')) {
    const endpoint = config.baseUrl.trim().replace(/\/+$/, '');
    if (!endpoint || endpoint === getProviderMeta(config.provider).defaultBaseUrl) {
      const fixed = config.provider === 'moonshot'
        ? ['kimi-k3', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed']
        : ['minimax-m4', 'minimax-m3.1-flash', 'minimax-m3'];
      if (fixed.includes(model)) return false;
    }
  }
  if (config.provider === 'deepseek' && (model.startsWith('deepseek-v4-') || model === 'deepseek-flash' || model === 'deepseek-reasoner')) return false;
  if (config.provider === 'anthropic' && model.startsWith('claude-')) {
    return /(opus-4-[678]|sonnet-4-6|sonnet-5|fable-5|mythos-5)/.test(model);
  }
  return true;
}

/** The host publishes the same capability that it applies to requests. */
export function getThinkingChoices(config: ApiConfig) {
  return (config.reasoning?.options ?? []).map((value) => ({ value, label: THINKING_LABELS[value] }));
}

export function resolveThinkingEffort(
  config: ApiConfig,
  effort?: ThinkingEffort,
  legacyEffort = false,
): ThinkingEffort | undefined {
  const reasoning = config.reasoning;
  if (!reasoning) return undefined;
  // Older settings used DeepSeek's low/medium/high labels for off/high/max.
  // Preserve that choice until the user selects an explicit provider effort.
  const requested = effort && legacyEffort && config.provider === 'deepseek'
    ? LEGACY_DEEPSEEK_EFFORT[effort] ?? effort
    : effort;
  return requested && reasoning.options.includes(requested) ? requested : reasoning.default_effort ?? undefined;
}
