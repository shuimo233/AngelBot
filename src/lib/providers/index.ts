/**
 * Provider Registry - AI 模型提供商注册表
 *
 * 设计原则：
 * 1. 环境变量优先：ENV > UI 配置
 * 2. 单一活跃 Provider：同一时间只接入一家厂商
 * 3. 自动检测：支持 Ollama 等本地无 Key 的 Provider
 */

import type { ApiConfig, ApiProvider } from '$types';

// ============================================
// Provider 元数据定义
// ============================================

export interface ProviderMeta {
  /** 唯一标识符 */
  id: ApiProvider;
  /** 显示名称 */
  name: string;
  /** 环境变量名 */
  envKey: string;
  /** 默认 Base URL */
  defaultBaseUrl: string;
  /** 是否需要 API Key */
  requiresKey: boolean;
  /** 是否为本地服务 */
  isLocal: boolean;
  /** 运行时实际使用的协议 */
  protocol: 'anthropic-messages' | 'openai-chat-completions';
  /** 端点是否必须由用户提供 */
  endpointMode: 'editable' | 'required';
  /** 模型列表 */
  models: { value: string; label: string }[];
  /** 旧预设的费用分级。新服务的价格随模型、地区及账号而异。 */
  costTier?: '$' | '$$' | '$$$';
  /** 官方文档链接 */
  docsUrl: string;
}

// Each preset has its own credential scope. Model IDs are suggestions, never
// an allowlist or a claim about the account's tool or reasoning capabilities.
function compatibleProvider(
  preset: Pick<ProviderMeta, 'id' | 'name' | 'envKey' | 'defaultBaseUrl' | 'models' | 'docsUrl'>,
): ProviderMeta {
  return {
    ...preset,
    requiresKey: true,
    isLocal: false,
    protocol: 'openai-chat-completions',
    endpointMode: 'editable',
  };
}

export const PROVIDER_REGISTRY: Record<ApiProvider, ProviderMeta> = {
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic (Claude)',
    envKey: 'ANTHROPIC_API_KEY',
    defaultBaseUrl: 'https://api.anthropic.com',
    requiresKey: true,
    isLocal: false,
    protocol: 'anthropic-messages',
    endpointMode: 'editable',
    models: [
      { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
      { value: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
      { value: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5' },
    ],
    costTier: '$$$',
    docsUrl: 'https://docs.anthropic.com/',
  },
  openai: {
    id: 'openai',
    name: 'OpenAI (GPT)',
    envKey: 'OPENAI_API_KEY',
    defaultBaseUrl: 'https://api.openai.com/v1',
    requiresKey: true,
    isLocal: false,
    protocol: 'openai-chat-completions',
    endpointMode: 'editable',
    models: [
      { value: 'gpt-5', label: 'GPT-5' },
      { value: 'gpt-5-mini', label: 'GPT-5 mini' },
      { value: 'gpt-5-nano', label: 'GPT-5 nano' },
      { value: 'gpt-4.1', label: 'GPT-4.1' },
      { value: 'gpt-4.1-mini', label: 'GPT-4.1 mini' },
      { value: 'o3', label: 'o3' },
      { value: 'o4-mini', label: 'o4-mini' },
    ],
    costTier: '$$$',
    docsUrl: 'https://platform.openai.com/docs',
  },
  google: {
    id: 'google',
    name: 'Google (Gemini)',
    envKey: 'GEMINI_API_KEY',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    requiresKey: true,
    isLocal: false,
    protocol: 'openai-chat-completions',
    endpointMode: 'editable',
    models: [
      { value: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
      { value: 'gemini-3.6-flash', label: 'Gemini 3.6 Flash' },
      { value: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite' },
    ],
    costTier: '$$',
    docsUrl: 'https://ai.google.dev/',
  },
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    envKey: 'DEEPSEEK_API_KEY',
    defaultBaseUrl: 'https://api.deepseek.com',
    requiresKey: true,
    isLocal: false,
    protocol: 'openai-chat-completions',
    endpointMode: 'editable',
    models: [
      { value: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
      { value: 'deepseek-flash', label: 'DeepSeek Flash' },
    ],
    costTier: '$',
    docsUrl: 'https://platform.deepseek.com/',
  },
  qwen: compatibleProvider({
    id: 'qwen',
    name: '阿里云百炼 (Qwen)',
    envKey: 'DASHSCOPE_API_KEY',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: [
      { value: 'qwen-plus', label: 'Qwen Plus' },
      { value: 'qwen3.7-plus', label: 'Qwen 3.7 Plus' },
      { value: 'qwen3.8-flash', label: 'Qwen 3.8 Flash' },
    ],
    docsUrl: 'https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions/',
  }),
  moonshot: compatibleProvider({
    id: 'moonshot',
    name: '月之暗面 (Kimi)',
    envKey: 'MOONSHOT_API_KEY',
    defaultBaseUrl: 'https://api.moonshot.cn/v1',
    models: [
      { value: 'kimi-k3.1-pro', label: 'Kimi K3.1 Pro' },
      { value: 'kimi-k3.1-pro-highspeed', label: 'Kimi K3.1 Pro 高速版' },
    ],
    docsUrl: 'https://platform.kimi.com/docs/get-api-key',
  }),
  zhipu: compatibleProvider({
    id: 'zhipu',
    name: '智谱 (GLM)',
    envKey: 'ZHIPUAI_API_KEY',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    models: [
      { value: 'glm-5.4', label: 'GLM-5.4' },
      { value: 'glm-5.3-flash', label: 'GLM-5.3 Flash' },
    ],
    docsUrl: 'https://docs.bigmodel.cn/cn/guide/start/quick-start',
  }),
  minimax: compatibleProvider({
    id: 'minimax',
    name: 'MiniMax',
    envKey: 'MINIMAX_API_KEY',
    defaultBaseUrl: 'https://api.minimax.cn/v1',
    models: [
      { value: 'MiniMax-M4', label: 'MiniMax M4' },
      { value: 'MiniMax-M3.1-Flash', label: 'MiniMax M3.1 Flash' },
      { value: 'MiniMax-M3', label: 'MiniMax M3' },
    ],
    docsUrl: 'https://platform.minimaxi.com/docs/api-reference/text-openai-api',
  }),
  doubao: compatibleProvider({
    id: 'doubao',
    name: '火山方舟 (豆包)',
    envKey: 'ARK_API_KEY',
    defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    models: [
      { value: 'doubao-seed-2-1-pro-260915', label: '豆包 Seed 2.1 Pro' },
      { value: 'doubao-seed-2-0-lite-260428', label: '豆包 Seed 2.0 Lite' },
    ],
    docsUrl: 'https://console.volcengine.com/ark/region%3Acn-beijing/docs/compatible-with-openai-sdk',
  }),
  siliconflow: compatibleProvider({
    id: 'siliconflow',
    name: '硅基流动 (SiliconFlow)',
    envKey: 'SILICONFLOW_API_KEY',
    defaultBaseUrl: 'https://api.siliconflow.cn/v1',
    models: [
      { value: 'deepseek-ai/DeepSeek-V4-Flash', label: 'DeepSeek V4 Flash' },
      { value: 'Pro/zai-org/GLM-5.2', label: 'GLM-5.2 Pro' },
    ],
    docsUrl: 'https://docs.siliconflow.cn/docs/api/chat-completions-post',
  }),
  xai: compatibleProvider({
    id: 'xai',
    name: 'xAI (Grok)',
    envKey: 'XAI_API_KEY',
    defaultBaseUrl: 'https://api.x.ai/v1',
    models: [{ value: 'grok-4.7', label: 'Grok 4.7' }],
    docsUrl: 'https://docs.x.ai/developers/rest-api-reference/inference/chat-completions',
  }),
  mistral: compatibleProvider({
    id: 'mistral',
    name: 'Mistral AI',
    envKey: 'MISTRAL_API_KEY',
    defaultBaseUrl: 'https://api.mistral.ai/openai/v1',
    models: [
      { value: 'mistral-small-latest', label: 'Mistral Small' },
      { value: 'mistral-large-latest', label: 'Mistral Large' },
    ],
    docsUrl: 'https://docs.mistral.ai/inference/conversations/chat-completion',
  }),
  openrouter: compatibleProvider({
    id: 'openrouter',
    name: 'OpenRouter',
    envKey: 'OPENROUTER_API_KEY',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    models: [
      { value: 'openai/gpt-4.1-mini', label: 'GPT-4.1 mini' },
      { value: 'openai/gpt-5.2', label: 'GPT-5.2' },
    ],
    docsUrl: 'https://openrouter.ai/docs/api/reference/overview',
  }),
  together: compatibleProvider({
    id: 'together',
    name: 'Together AI',
    envKey: 'TOGETHER_API_KEY',
    defaultBaseUrl: 'https://api.together.ai/v1',
    models: [
      { value: 'Qwen/Qwen3.5-9B', label: 'Qwen 3.5 9B' },
      { value: 'Qwen/Qwen3.8-Flash', label: 'Qwen 3.8 Flash' },
    ],
    docsUrl: 'https://docs.together.ai/docs/openai-api-compatibility',
  }),
  groq: {
    id: 'groq',
    name: 'Groq',
    envKey: 'GROQ_API_KEY',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    requiresKey: true,
    isLocal: false,
    protocol: 'openai-chat-completions',
    endpointMode: 'editable',
    models: [
      { value: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B' },
      { value: 'openai/gpt-oss-20b', label: 'GPT-OSS 20B' },
    ],
    costTier: '$',
    docsUrl: 'https://console.groq.com/docs',
  },
  azure: {
    id: 'azure',
    name: 'Azure OpenAI',
    envKey: 'AZURE_OPENAI_KEY',
    defaultBaseUrl: '',
    requiresKey: true,
    isLocal: false,
    protocol: 'openai-chat-completions',
    endpointMode: 'required',
    // Azure OpenAI routes requests by deployment name, which is account-specific.
    models: [],
    costTier: '$$$',
    docsUrl: 'https://learn.microsoft.com/azure/ai-services/openai/',
  },
  ollama: {
    id: 'ollama',
    name: 'Ollama (本地)',
    envKey: '',
    defaultBaseUrl: 'http://localhost:11434/v1',
    requiresKey: false,
    isLocal: true,
    protocol: 'openai-chat-completions',
    endpointMode: 'required',
    models: [
      { value: 'llama3', label: 'Llama 3' },
      { value: 'llama3.1', label: 'Llama 3.1' },
      { value: 'codellama', label: 'Code Llama' },
      { value: 'mistral', label: 'Mistral' },
      { value: 'qwen2', label: 'Qwen 2' },
      { value: 'phi3', label: 'Phi-3' },
    ],
    costTier: '$',
    docsUrl: 'https://ollama.com/',
  },
  custom: {
    id: 'custom',
    name: '自定义 API',
    envKey: '',
    defaultBaseUrl: '',
    requiresKey: true,
    isLocal: false,
    protocol: 'openai-chat-completions',
    endpointMode: 'required',
    models: [],
    costTier: '$$',
    docsUrl: '',
  },
};

// ============================================
// 导出列表
// ============================================

export const ALL_PROVIDERS: ProviderMeta[] = Object.values(PROVIDER_REGISTRY);

export const PROVIDER_OPTIONS = ALL_PROVIDERS.map((p) => ({
  value: p.id,
  label: p.name,
}));

export function getProviderMeta(provider: ApiProvider): ProviderMeta {
  return PROVIDER_REGISTRY[provider];
}

export function getModelsForProvider(provider: ApiProvider): { value: string; label: string }[] {
  return PROVIDER_REGISTRY[provider]?.models || [];
}

// Keep existing connection labels readable without recommending retired IDs.
// This lookup has no effect on the model ID sent to a provider.
const legacyLabels: Partial<Record<ApiProvider, ReadonlyMap<string, string>>> = {
  anthropic: new Map([
    ['claude-opus-4-1-20250805', 'Claude Opus 4.1'],
    ['claude-sonnet-4-20250514', 'Claude Sonnet 4'],
    ['claude-haiku-3-5-20241022', 'Claude Haiku 3.5'],
    ['claude-3-5-haiku-20241022', 'Claude Haiku 3.5'],
  ]),
  google: new Map([
    ['gemini-3.5-flash', 'Gemini 3.5 Flash'],
    ['gemini-2.5-pro', 'Gemini 2.5 Pro'],
    ['gemini-2.5-flash', 'Gemini 2.5 Flash'],
  ]),
  deepseek: new Map([
    ['deepseek-v4-flash', 'DeepSeek V4 Flash'],
    ['deepseek-chat', 'DeepSeek Chat'],
    ['deepseek-reasoner', 'DeepSeek Reasoner'],
  ]),
  groq: new Map([
    ['llama-3.3-70b-versatile', 'Llama 3.3 70B'],
    ['llama-3.1-8b-instant', 'Llama 3.1 8B Instant'],
    ['groq/compound', 'Groq Compound'],
  ]),
};

export function getModelDisplayName(provider: ApiProvider, modelId: string): string {
  return getModelsForProvider(provider).find(model => model.value === modelId)?.label
    ?? legacyLabels[provider]?.get(modelId)
    ?? modelId;
}

export function providerProtocolLabel(provider: ApiProvider, protocol?: ApiConfig['protocol']): string {
  if (protocol === 'openai_responses') return 'OpenAI Responses';
  if (protocol === 'anthropic_messages') return 'Anthropic Messages';
  if (protocol === 'openai_chat_completions') return 'OpenAI Chat Completions';
  return getProviderMeta(provider).protocol === 'anthropic-messages'
    ? 'Anthropic Messages'
    : 'OpenAI 兼容';
}
