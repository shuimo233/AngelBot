import { create } from 'zustand';
import type { Persona, ApiConfig } from '$types';
import { loadApiConfig as loadApiConfigCmd, saveApiConfig as saveApiConfigCmd, type ApiProviderConfig } from '$lib/commands/settings';
import { getProviderMeta } from '$lib/providers';
import { withoutTavernScenario } from '$lib/tavern-card';

interface SettingsState {
  /** Editable settings form. The active copy changes only after a successful save. */
  profile: Persona;
  activeProfile: Persona;
  /** Settings form draft; never use this to label or bind running conversations. */
  apiConfig: ApiConfig;
  activeApiConfig: ApiConfig;
  apiConfigLoaded: boolean;
  apiConfigLoadError: string | null;
  loadProfile: () => void;
  updateProfile: (profile: Partial<Persona>) => void;
  persistProfile: () => void;
  loadApiConfig: () => Promise<void>;
  /** Recheck the saved connection without editing its identity or the settings draft. */
  refreshApiConfigReadiness: () => Promise<void>;
  updateApiConfig: (config: Partial<ApiConfig>) => void;
  discardApiConfigDraft: () => void;
  invalidatePlanBinding: (credentialRef: string | null) => void;
  refreshPlanBinding: (status: Pick<ApiConfig, 'credentialRef' | 'planConnected' | 'planEnabled' | 'planAccountLabel' | 'planStatusError'>) => void;
  persistApiConfig: () => Promise<void>;
}

const STORAGE_KEY_PROFILE = 'angelbot_profile';

const defaultProfile: Persona = {
  name: '',
  avatar: '',
  bio: '',
  languageStyle: 'casual',
  tone: 'friendly',
  responseFormats: ['text'],
  keywords: [],
  greeting: '',
  personality: 'balanced',
  speechBubble: 'default',
  traits: {
    tone: 0,
    verbosity: 0,
    formality: 0,
    humor: 0,
    dependence: 0,
    intimacy: 0,
    patience: 5,
  },
};

const defaultApiConfig: ApiConfig = {
  provider: 'anthropic',
  model: 'claude-sonnet-4-20250514',
  baseUrl: 'https://api.anthropic.com',
  apiKey: '',
  hasApiKey: false,
  credentialSource: 'none',
  maxTokens: 4096,
  temperature: 0.7,
};

function loadStoredProfile(): Persona {
  let profile = defaultProfile;
  try {
    const stored = localStorage.getItem(STORAGE_KEY_PROFILE);
    if (stored) {
      const saved = JSON.parse(stored);
      profile = { ...defaultProfile, ...saved };
      if (profile.characterCard) {
        const card = withoutTavernScenario(profile.characterCard);
        if (card !== profile.characterCard) {
          profile.characterCard = card;
          localStorage.setItem(STORAGE_KEY_PROFILE, JSON.stringify({ ...saved, characterCard: card }));
        }
      }
    }
  } catch {
    // A blocked migration write still leaves the loaded profile usable.
  }
  return profile;
}

// Map Rust snake_case config → TS camelCase
export function fromRustConfig(rust: ApiProviderConfig): ApiConfig {
  return {
    provider: rust.provider as ApiConfig['provider'],
    model: rust.model,
    baseUrl: rust.base_url,
    apiKey: rust.api_key,
    hasApiKey: Boolean(rust.has_api_key),
    credentialSource: rust.credential_source ?? 'none',
    protocol: rust.protocol,
    authMode: rust.auth_mode,
    credentialRef: rust.credential_ref,
    planConnected: rust.plan_connected,
    planEnabled: rust.plan_enabled,
    planAccountLabel: rust.plan_account_label,
    planStatusError: rust.plan_status_error,
    reasoning: rust.reasoning,
    fastModeSupported: rust.fast_mode_supported,
    maxTokens: rust.max_tokens,
    temperature: rust.temperature,
  };
}

// Map TS camelCase config → Rust snake_case
export function toRustConfig(ts: ApiConfig): ApiProviderConfig {
  return {
    provider: ts.provider,
    model: ts.model,
    base_url: ts.baseUrl,
    api_key: ts.authMode === 'chatgpt_plan' || ts.authMode === 'none' ? '' : ts.apiKey,
    has_api_key: ts.authMode === 'chatgpt_plan' || ts.authMode === 'none' ? false : Boolean(ts.hasApiKey),
    credential_source: ts.authMode === 'chatgpt_plan' || ts.authMode === 'none' ? 'none' : ts.credentialSource ?? 'none',
    protocol: ts.protocol,
    auth_mode: ts.authMode,
    credential_ref: ts.credentialRef,
    plan_connected: ts.planConnected,
    plan_enabled: ts.planEnabled,
    plan_account_label: ts.planAccountLabel,
    max_tokens: ts.maxTokens,
    temperature: ts.temperature,
  };
}

/** Compare public connection identity, never key values or backend-managed key metadata. */
function matchesSavedConnection(saved: ApiConfig, effective: ApiConfig, requireReadyPlan = true): boolean {
  const protocol = (config: ApiConfig) => config.protocol
    ?? (getProviderMeta(config.provider)?.protocol === 'anthropic-messages'
      ? 'anthropic_messages' : 'openai_chat_completions');
  const authMode = saved.authMode ?? 'api_key';
  return saved.provider.trim() === effective.provider.trim()
    && saved.model.trim() === effective.model.trim()
    && saved.baseUrl.trim() === effective.baseUrl.trim()
    && protocol(saved) === protocol(effective)
    && authMode === (effective.authMode ?? 'api_key')
    && saved.maxTokens === effective.maxTokens
    && saved.temperature === effective.temperature
    && (authMode !== 'chatgpt_plan'
      || (saved.credentialRef === effective.credentialRef
        && (!requireReadyPlan || Boolean(effective.planConnected && effective.planEnabled))));
}

/** Draft edits only; background readiness changes are not unsaved credentials. */
export function hasUnsavedApiConfig(draft: ApiConfig, active: ApiConfig): boolean {
  const usesKey = (draft.authMode ?? 'api_key') === 'api_key';
  return !matchesSavedConnection(draft, active, false)
    || (usesKey && (Boolean(draft.apiKey.trim()) || Boolean(draft.hasApiKey) !== Boolean(active.hasApiKey)));
}

let apiConfigRequest = 0;
const initialProfile = loadStoredProfile();

export const useSettingsStore = create<SettingsState>((set, get) => ({
  profile: initialProfile,
  activeProfile: initialProfile,
  apiConfig: defaultApiConfig,
  activeApiConfig: defaultApiConfig,
  apiConfigLoaded: false,
  apiConfigLoadError: null,

  loadProfile: () => {
    const profile = loadStoredProfile();
    set({ profile, activeProfile: profile });
  },

  updateProfile: (partial) => {
    const patch = partial.characterCard ? { ...partial, characterCard: withoutTavernScenario(partial.characterCard) } : partial;
    set((state) => ({ profile: { ...state.profile, ...patch } }));
  },

  persistProfile: () => {
    const { profile } = get();
    localStorage.setItem(STORAGE_KEY_PROFILE, JSON.stringify(profile));
    set({ activeProfile: profile });
  },

  loadApiConfig: async () => {
    const request = ++apiConfigRequest;
    const draft = get().apiConfig;
    try {
      const rustConfig = await loadApiConfigCmd();
      if (request !== apiConfigRequest) return;
      const apiConfig = fromRustConfig(rustConfig);
      set({
        ...(get().apiConfig === draft ? { apiConfig } : {}),
        activeApiConfig: apiConfig,
        apiConfigLoaded: true,
        apiConfigLoadError: null,
      });
    } catch (error) {
      if (request !== apiConfigRequest) return;
      set({
        apiConfigLoaded: true,
        apiConfigLoadError: error instanceof Error ? error.message : '无法读取模型配置',
      });
    }
  },

  refreshApiConfigReadiness: async () => {
    if (!get().apiConfigLoaded) return; // Initial settings hydration owns the first read.
    const request = apiConfigRequest;
    const active = get().activeApiConfig;
    // A background read must not supersede a load/save or a newer account state.
    const current = () => request === apiConfigRequest && active === get().activeApiConfig;
    try {
      const effective = fromRustConfig(await loadApiConfigCmd());
      if (!current()) return;
      if (!matchesSavedConnection(active, effective, false)) {
        set({ apiConfigLoadError: get().apiConfigLoadError ?? '生效的模型连接已变化，请在模型设置中重新核对。' });
        return;
      }
      // Only explicit settings operations clear an existing load/save error.
      set({ activeApiConfig: effective, apiConfigLoaded: true });
    } catch (error) {
      if (current()) set({
        apiConfigLoaded: true,
        apiConfigLoadError: get().apiConfigLoadError
          ?? (error instanceof Error ? error.message : '无法重新检查模型配置'),
      });
    }
  },

  updateApiConfig: (partial) => {
    set((state) => ({ apiConfig: { ...state.apiConfig, ...partial } }));
  },
  discardApiConfigDraft: () => set((state) => ({ apiConfig: state.activeApiConfig })),

  invalidatePlanBinding: (credentialRef) => {
    const active = get().activeApiConfig;
    if (active.authMode === 'chatgpt_plan' && (!credentialRef || active.credentialRef !== credentialRef)) {
      set({ activeApiConfig: { ...active, planConnected: false, planEnabled: false } });
    }
  },

  refreshPlanBinding: (status) => {
    const active = get().activeApiConfig;
    if (active.authMode !== 'chatgpt_plan') return;
    const matches = Boolean(active.credentialRef && active.credentialRef === status.credentialRef);
    set({ activeApiConfig: {
      ...active,
      planConnected: matches && Boolean(status.planConnected),
      planEnabled: matches && Boolean(status.planEnabled),
      planAccountLabel: matches ? status.planAccountLabel : null,
      planStatusError: status.planStatusError,
    } });
  },

  persistApiConfig: async () => {
    const { apiConfig } = get();
    const request = ++apiConfigRequest;
    set({ apiConfigLoadError: null });
    await saveApiConfigCmd(toRustConfig(apiConfig));
    if (request !== apiConfigRequest) throw new Error('保存确认已被较新的配置读取取代，请重试。');
    // Persistence succeeded; this provisional identity is not confirmed effective
    // until readback succeeds (environment overrides may select another profile).
    const usesApiKey = apiConfig.authMode !== 'chatgpt_plan' && apiConfig.authMode !== 'none';
    set({ activeApiConfig: { ...apiConfig, reasoning: undefined, fastModeSupported: undefined, apiKey: '', hasApiKey: usesApiKey && Boolean(apiConfig.hasApiKey || apiConfig.apiKey.trim()) } });
    let effective: ApiConfig;
    try {
      effective = fromRustConfig(await loadApiConfigCmd());
    } catch {
      if (request !== apiConfigRequest) throw new Error('保存确认已被较新的配置读取取代，请重试。');
      const message = '配置已写入，但无法读取生效配置；请重新检查后重试。';
      set({ apiConfigLoaded: true, apiConfigLoadError: message });
      throw new Error(message);
    }
    if (request !== apiConfigRequest) throw new Error('保存确认已被较新的配置读取取代，请重试。');
    if (!matchesSavedConnection(apiConfig, effective)) {
      const message = '配置已写入，但生效配置与本次保存不一致；请检查环境变量覆盖及账号授权后重试。';
      set({ activeApiConfig: effective, apiConfigLoaded: true, apiConfigLoadError: message });
      throw new Error(message);
    }
    set({
      ...(get().apiConfig === apiConfig ? { apiConfig: effective } : {}),
      activeApiConfig: effective,
      apiConfigLoaded: true,
      apiConfigLoadError: null,
    });
  },
}));
