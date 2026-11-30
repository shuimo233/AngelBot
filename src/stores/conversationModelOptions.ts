import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { modelConnectionIdentity, resolveThinkingEffort } from '$lib/modelCapabilities';
import type { ApiConfig } from '$types';
import type { ThinkingCapability, ThinkingEffort } from './thinkingEffort';

export interface ConversationModelChoice {
  id: string;
  name: string;
  reasoning?: ThinkingCapability;
  fastModeSupported?: boolean;
}

interface ModelOverrides {
  model?: ConversationModelChoice;
  thinkingEffort?: ThinkingEffort;
  fastMode?: boolean;
}

interface ConversationOverrides extends ModelOverrides {
  connection: string;
}

interface ConversationModelOptionsState {
  defaultFastMode?: boolean;
  conversations: Record<string, ConversationOverrides | undefined>;
  setDefaultFastMode: (enabled: boolean | undefined) => void;
  setConversationOptions: (sessionId: string, connection: string, options: ModelOverrides) => void;
}

export const useConversationModelOptionsStore = create<ConversationModelOptionsState>()(
  persist((set) => ({
    defaultFastMode: undefined,
    conversations: {},
    setDefaultFastMode: (defaultFastMode) => set({ defaultFastMode }),
    setConversationOptions: (sessionId, connection, options) => set((state) => {
      const previous = state.conversations[sessionId];
      const updated = { ...(previous?.connection === connection ? previous : undefined), ...options, connection };
      const conversations = { ...state.conversations };
      if (updated.model || updated.thinkingEffort || updated.fastMode !== undefined) conversations[sessionId] = updated;
      else delete conversations[sessionId];
      return { conversations };
    }),
  }), { name: 'angelbot-conversation-model-options' }),
);

export function resolveConversationModelOptions(
  config: ApiConfig,
  entry: ConversationOverrides | undefined,
  defaults: { effort?: ThinkingEffort; legacyEffort: boolean; fastMode?: boolean },
) {
  const overrides = entry?.connection === modelConnectionIdentity(config) ? entry : undefined;
  const model = overrides?.model?.id !== config.model ? overrides?.model : undefined;
  const effectiveConfig = model ? {
    ...config, model: model.id, reasoning: model.reasoning, fastModeSupported: model.fastModeSupported,
  } : config;
  const selectedEffort = overrides?.thinkingEffort;
  const effortOverride = selectedEffort && effectiveConfig.reasoning?.options.includes(selectedEffort) ? selectedEffort : undefined;
  const thinkingEffort = resolveThinkingEffort(effectiveConfig, effortOverride ?? defaults.effort, !effortOverride && defaults.legacyEffort);
  const fastOverride = effectiveConfig.fastModeSupported === true ? overrides?.fastMode : undefined;
  const fastMode = effectiveConfig.fastModeSupported === true ? fastOverride ?? defaults.fastMode : undefined;
  return { effectiveConfig, model, effortOverride, thinkingEffort, fastOverride, fastMode };
}
