import type { ReasoningEffort } from '@goodvibes/contracts';

export type ProviderProtocol = 'openai' | 'anthropic' | 'gemini';

export interface BuiltinProviderSpec {
  readonly id: string;
  readonly displayName: string;
  readonly protocol: ProviderProtocol;
  readonly defaultBaseUrl: string;
  readonly baseUrlEnv?: string | undefined;
  readonly apiKeyEnv?: string | undefined;
  readonly altApiKeyEnv?: string | undefined;
  readonly defaultModels: readonly string[];
  readonly localOnly?: boolean | undefined;
}

export interface ModelPricing {
  readonly inputPerMillionUsd: number;
  readonly outputPerMillionUsd: number;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
}

export const REASONING_BUDGET_TOKENS: Readonly<Record<ReasoningEffort, number>> = {
  none: 0,
  low: 2_048,
  medium: 8_192,
  high: 16_384,
  max: 32_768,
};

/**
 * Full 50-provider built-in catalog matching GoodVibes v3 (`main:providers/provider-names.ts`),
 * covering cloud frontier, OpenAI/Anthropic-compatible inference routers, and local runtimes.
 */
export const BUILTIN_PROVIDERS: readonly BuiltinProviderSpec[] = [
  { id: 'openai', displayName: 'OpenAI', protocol: 'openai', defaultBaseUrl: 'https://api.openai.com/v1', baseUrlEnv: 'OPENAI_BASE_URL', apiKeyEnv: 'OPENAI_API_KEY', defaultModels: ['openai/gpt-5.4', 'openai/gpt-4.1', 'openai/o4-mini'] },
  { id: 'openai-codex', displayName: 'OpenAI ChatGPT / Codex Subscription', protocol: 'openai', defaultBaseUrl: 'https://chatgpt.com/backend-api/codex', baseUrlEnv: 'OPENAI_CODEX_BASE_URL', apiKeyEnv: 'OPENAI_CODEX_ACCESS_TOKEN', defaultModels: ['openai-codex/gpt-5.4', 'openai-codex/gpt-5.3-codex'] },
  { id: 'anthropic', displayName: 'Anthropic', protocol: 'anthropic', defaultBaseUrl: 'https://api.anthropic.com', baseUrlEnv: 'ANTHROPIC_BASE_URL', apiKeyEnv: 'ANTHROPIC_API_KEY', defaultModels: ['anthropic/claude-opus-4-6', 'anthropic/claude-sonnet-4-6', 'anthropic/claude-haiku-4-5'] },
  { id: 'google', displayName: 'Google Gemini', protocol: 'gemini', defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta', baseUrlEnv: 'GEMINI_BASE_URL', apiKeyEnv: 'GEMINI_API_KEY', altApiKeyEnv: 'GOOGLE_API_KEY', defaultModels: ['google/gemini-2.5-pro', 'google/gemini-2.5-flash'] },
  { id: 'openrouter', displayName: 'OpenRouter', protocol: 'openai', defaultBaseUrl: 'https://openrouter.ai/api/v1', baseUrlEnv: 'OPENROUTER_BASE_URL', apiKeyEnv: 'OPENROUTER_API_KEY', defaultModels: ['openrouter/auto', 'openrouter/anthropic/claude-sonnet-4'] },
  { id: 'ollama', displayName: 'Ollama (Local)', protocol: 'openai', defaultBaseUrl: 'http://127.0.0.1:11434/v1', baseUrlEnv: 'OLLAMA_BASE_URL', apiKeyEnv: 'OLLAMA_API_KEY', defaultModels: ['ollama/qwen3-coder', 'ollama/llama3.3'], localOnly: true },
  { id: 'ollama-cloud', displayName: 'Ollama Cloud', protocol: 'openai', defaultBaseUrl: 'https://ollama.com/v1', baseUrlEnv: 'OLLAMA_CLOUD_BASE_URL', apiKeyEnv: 'OLLAMA_CLOUD_API_KEY', defaultModels: ['ollama-cloud/qwen3-coder'] },
  { id: 'lm-studio', displayName: 'LM Studio (Local)', protocol: 'openai', defaultBaseUrl: 'http://127.0.0.1:1234/v1', baseUrlEnv: 'LM_STUDIO_BASE_URL', apiKeyEnv: 'LM_STUDIO_API_KEY', defaultModels: ['lm-studio/local-model'], localOnly: true },
  { id: 'llama-cpp', displayName: 'llama.cpp Server (Local)', protocol: 'openai', defaultBaseUrl: 'http://127.0.0.1:8080/v1', baseUrlEnv: 'LLAMA_CPP_BASE_URL', apiKeyEnv: 'LLAMA_CPP_API_KEY', defaultModels: ['llama-cpp/local-model'], localOnly: true },
  { id: 'github-copilot', displayName: 'GitHub Copilot', protocol: 'openai', defaultBaseUrl: 'https://api.githubcopilot.com', baseUrlEnv: 'GITHUB_COPILOT_BASE_URL', apiKeyEnv: 'GITHUB_COPILOT_TOKEN', altApiKeyEnv: 'COPILOT_GITHUB_TOKEN', defaultModels: ['github-copilot/gpt-4.1', 'github-copilot/claude-sonnet-4'] },
  { id: 'amazon-bedrock', displayName: 'Amazon Bedrock (OpenAI Compat)', protocol: 'openai', defaultBaseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1', baseUrlEnv: 'BEDROCK_BASE_URL', apiKeyEnv: 'AWS_BEARER_TOKEN_BEDROCK', defaultModels: ['amazon-bedrock/anthropic.claude-sonnet-4'] },
  { id: 'amazon-bedrock-mantle', displayName: 'Amazon Bedrock Mantle', protocol: 'openai', defaultBaseUrl: 'https://bedrock-mantle.us-east-1.api.aws/v1', baseUrlEnv: 'BEDROCK_MANTLE_BASE_URL', apiKeyEnv: 'BEDROCK_MANTLE_API_KEY', defaultModels: ['amazon-bedrock-mantle/claude-sonnet-4'] },
  { id: 'anthropic-vertex', displayName: 'Anthropic on Google Vertex', protocol: 'anthropic', defaultBaseUrl: 'https://us-east5-aiplatform.googleapis.com', baseUrlEnv: 'ANTHROPIC_VERTEX_BASE_URL', apiKeyEnv: 'GOOGLE_VERTEX_ACCESS_TOKEN', defaultModels: ['anthropic-vertex/claude-sonnet-4'] },
  { id: 'deepseek', displayName: 'DeepSeek', protocol: 'openai', defaultBaseUrl: 'https://api.deepseek.com/v1', baseUrlEnv: 'DEEPSEEK_BASE_URL', apiKeyEnv: 'DEEPSEEK_API_KEY', defaultModels: ['deepseek/deepseek-reasoner', 'deepseek/deepseek-chat'] },
  { id: 'groq', displayName: 'Groq', protocol: 'openai', defaultBaseUrl: 'https://api.groq.com/openai/v1', baseUrlEnv: 'GROQ_BASE_URL', apiKeyEnv: 'GROQ_API_KEY', defaultModels: ['groq/llama-3.3-70b-versatile'] },
  { id: 'cerebras', displayName: 'Cerebras', protocol: 'openai', defaultBaseUrl: 'https://api.cerebras.ai/v1', baseUrlEnv: 'CEREBRAS_BASE_URL', apiKeyEnv: 'CEREBRAS_API_KEY', defaultModels: ['cerebras/qwen-3-coder-480b'] },
  { id: 'mistral', displayName: 'Mistral AI', protocol: 'openai', defaultBaseUrl: 'https://api.mistral.ai/v1', baseUrlEnv: 'MISTRAL_BASE_URL', apiKeyEnv: 'MISTRAL_API_KEY', defaultModels: ['mistral/devstral-latest', 'mistral/mistral-large-latest'] },
  { id: 'xai', displayName: 'xAI (Grok)', protocol: 'openai', defaultBaseUrl: 'https://api.x.ai/v1', baseUrlEnv: 'XAI_BASE_URL', apiKeyEnv: 'XAI_API_KEY', defaultModels: ['xai/grok-4', 'xai/grok-3-mini'] },
  { id: 'together', displayName: 'Together AI', protocol: 'openai', defaultBaseUrl: 'https://api.together.xyz/v1', baseUrlEnv: 'TOGETHER_BASE_URL', apiKeyEnv: 'TOGETHER_API_KEY', defaultModels: ['together/Qwen/Qwen3-Coder-480B'] },
  { id: 'fireworks', displayName: 'Fireworks AI', protocol: 'openai', defaultBaseUrl: 'https://api.fireworks.ai/inference/v1', baseUrlEnv: 'FIREWORKS_BASE_URL', apiKeyEnv: 'FIREWORKS_API_KEY', defaultModels: ['fireworks/accounts/fireworks/models/deepseek-v3'] },
  { id: 'perplexity', displayName: 'Perplexity', protocol: 'openai', defaultBaseUrl: 'https://api.perplexity.ai', baseUrlEnv: 'PERPLEXITY_BASE_URL', apiKeyEnv: 'PERPLEXITY_API_KEY', defaultModels: ['perplexity/sonar-pro'] },
  { id: 'deepinfra', displayName: 'DeepInfra', protocol: 'openai', defaultBaseUrl: 'https://api.deepinfra.com/v1/openai', baseUrlEnv: 'DEEPINFRA_BASE_URL', apiKeyEnv: 'DEEPINFRA_API_KEY', defaultModels: ['deepinfra/meta-llama/Llama-3.3-70B-Instruct'] },
  { id: 'cohere', displayName: 'Cohere', protocol: 'openai', defaultBaseUrl: 'https://api.cohere.ai/compatibility/v1', baseUrlEnv: 'COHERE_BASE_URL', apiKeyEnv: 'COHERE_API_KEY', defaultModels: ['cohere/command-a-03-2025'] },
  { id: 'sambanova', displayName: 'SambaNova', protocol: 'openai', defaultBaseUrl: 'https://api.sambanova.ai/v1', baseUrlEnv: 'SAMBANOVA_BASE_URL', apiKeyEnv: 'SAMBANOVA_API_KEY', defaultModels: ['sambanova/DeepSeek-R1'] },
  { id: 'moonshot', displayName: 'Moonshot AI (Kimi)', protocol: 'openai', defaultBaseUrl: 'https://api.moonshot.ai/v1', baseUrlEnv: 'MOONSHOT_BASE_URL', apiKeyEnv: 'MOONSHOT_API_KEY', defaultModels: ['moonshot/kimi-k2'] },
  { id: 'kimi-code', displayName: 'Kimi Code', protocol: 'openai', defaultBaseUrl: 'https://api.kimi.com/coding/v1', baseUrlEnv: 'KIMI_CODE_BASE_URL', apiKeyEnv: 'KIMI_CODE_API_KEY', defaultModels: ['kimi-code/kimi-for-coding'] },
  { id: 'qwen', displayName: 'Qwen (DashScope)', protocol: 'openai', defaultBaseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', baseUrlEnv: 'QWEN_BASE_URL', apiKeyEnv: 'DASHSCOPE_API_KEY', defaultModels: ['qwen/qwen3-coder-plus'] },
  { id: 'qwen-token-plan', displayName: 'Qwen Token Plan', protocol: 'openai', defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', baseUrlEnv: 'QWEN_TOKEN_PLAN_BASE_URL', apiKeyEnv: 'QWEN_TOKEN_PLAN_API_KEY', defaultModels: ['qwen-token-plan/qwen3-coder-plus'] },
  { id: 'minimax', displayName: 'MiniMax', protocol: 'openai', defaultBaseUrl: 'https://api.minimax.io/v1', baseUrlEnv: 'MINIMAX_BASE_URL', apiKeyEnv: 'MINIMAX_API_KEY', defaultModels: ['minimax/MiniMax-M1'] },
  { id: 'zai', displayName: 'Z.ai (GLM)', protocol: 'openai', defaultBaseUrl: 'https://api.z.ai/api/paas/v4', baseUrlEnv: 'ZAI_BASE_URL', apiKeyEnv: 'ZAI_API_KEY', defaultModels: ['zai/glm-4.5'] },
  { id: 'zai-coding', displayName: 'Z.ai Coding', protocol: 'openai', defaultBaseUrl: 'https://api.z.ai/api/coding/paas/v4', baseUrlEnv: 'ZAI_CODING_BASE_URL', apiKeyEnv: 'ZAI_CODING_API_KEY', defaultModels: ['zai-coding/glm-4.5'] },
  { id: 'venice', displayName: 'Venice AI', protocol: 'openai', defaultBaseUrl: 'https://api.venice.ai/api/v1', baseUrlEnv: 'VENICE_BASE_URL', apiKeyEnv: 'VENICE_API_KEY', defaultModels: ['venice/llama-3.3-70b'] },
  { id: 'huggingface', displayName: 'Hugging Face Router', protocol: 'openai', defaultBaseUrl: 'https://router.huggingface.co/v1', baseUrlEnv: 'HF_BASE_URL', apiKeyEnv: 'HF_TOKEN', defaultModels: ['huggingface/Qwen/Qwen2.5-Coder-32B-Instruct'] },
  { id: 'nvidia', displayName: 'NVIDIA NIM', protocol: 'openai', defaultBaseUrl: 'https://integrate.api.nvidia.com/v1', baseUrlEnv: 'NVIDIA_BASE_URL', apiKeyEnv: 'NVIDIA_API_KEY', defaultModels: ['nvidia/deepseek-ai/deepseek-r1'] },
  { id: 'microsoft-foundry', displayName: 'Microsoft AI Foundry', protocol: 'openai', defaultBaseUrl: 'https://models.inference.ai.azure.com', baseUrlEnv: 'AZURE_FOUNDRY_BASE_URL', apiKeyEnv: 'AZURE_FOUNDRY_API_KEY', defaultModels: ['microsoft-foundry/gpt-4.1'] },
  { id: 'litellm', displayName: 'LiteLLM Proxy', protocol: 'openai', defaultBaseUrl: 'http://127.0.0.1:4000/v1', baseUrlEnv: 'LITELLM_BASE_URL', apiKeyEnv: 'LITELLM_API_KEY', defaultModels: ['litellm/default'] },
  { id: 'cloudflare-ai-gateway', displayName: 'Cloudflare AI Gateway', protocol: 'openai', defaultBaseUrl: 'https://gateway.ai.cloudflare.com/v1', baseUrlEnv: 'CLOUDFLARE_AI_GATEWAY_URL', apiKeyEnv: 'CLOUDFLARE_AI_GATEWAY_TOKEN', defaultModels: ['cloudflare-ai-gateway/gpt-4.1'] },
  { id: 'vercel-ai-gateway', displayName: 'Vercel AI Gateway', protocol: 'openai', defaultBaseUrl: 'https://ai-gateway.vercel.sh/v1', baseUrlEnv: 'VERCEL_AI_GATEWAY_URL', apiKeyEnv: 'AI_GATEWAY_API_KEY', defaultModels: ['vercel-ai-gateway/anthropic/claude-sonnet-4'] },
  { id: 'copilot-proxy', displayName: 'Copilot Proxy', protocol: 'openai', defaultBaseUrl: 'http://127.0.0.1:4141/v1', baseUrlEnv: 'COPILOT_PROXY_BASE_URL', apiKeyEnv: 'COPILOT_PROXY_API_KEY', defaultModels: ['copilot-proxy/gpt-4.1'] },
  { id: 'opencode-zen', displayName: 'OpenCode Zen', protocol: 'openai', defaultBaseUrl: 'https://opencode.ai/zen/v1', baseUrlEnv: 'OPENCODE_ZEN_BASE_URL', apiKeyEnv: 'OPENCODE_API_KEY', defaultModels: ['opencode-zen/big-pickle'] },
  { id: 'opencode-go', displayName: 'OpenCode Go', protocol: 'openai', defaultBaseUrl: 'https://opencode.ai/go/v1', baseUrlEnv: 'OPENCODE_GO_BASE_URL', apiKeyEnv: 'OPENCODE_API_KEY', defaultModels: ['opencode-go/default'] },
  { id: 'sglang', displayName: 'SGLang (Local)', protocol: 'openai', defaultBaseUrl: 'http://127.0.0.1:30000/v1', baseUrlEnv: 'SGLANG_BASE_URL', apiKeyEnv: 'SGLANG_API_KEY', defaultModels: ['sglang/default'], localOnly: true },
  { id: 'stepfun', displayName: 'StepFun', protocol: 'openai', defaultBaseUrl: 'https://api.stepfun.com/v1', baseUrlEnv: 'STEPFUN_BASE_URL', apiKeyEnv: 'STEPFUN_API_KEY', defaultModels: ['stepfun/step-2-16k'] },
  { id: 'volcengine', displayName: 'Volcengine Ark', protocol: 'openai', defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3', baseUrlEnv: 'VOLCENGINE_BASE_URL', apiKeyEnv: 'VOLCENGINE_API_KEY', defaultModels: ['volcengine/doubao-pro'] },
  { id: 'qianfan', displayName: 'Baidu Qianfan', protocol: 'openai', defaultBaseUrl: 'https://qianfan.baidubce.com/v2', baseUrlEnv: 'QIANFAN_BASE_URL', apiKeyEnv: 'QIANFAN_API_KEY', defaultModels: ['qianfan/ernie-4.5'] },
  { id: 'inceptionlabs', displayName: 'Inception Labs (Mercury)', protocol: 'openai', defaultBaseUrl: 'https://api.inceptionlabs.ai/v1', baseUrlEnv: 'INCEPTION_BASE_URL', apiKeyEnv: 'INCEPTION_API_KEY', defaultModels: ['inceptionlabs/mercury-coder'] },
  { id: 'aihubmix', displayName: 'AIHubMix', protocol: 'openai', defaultBaseUrl: 'https://aihubmix.com/v1', baseUrlEnv: 'AIHUBMIX_BASE_URL', apiKeyEnv: 'AIHUBMIX_API_KEY', defaultModels: ['aihubmix/gpt-4.1'] },
  { id: 'llm7', displayName: 'LLM7', protocol: 'openai', defaultBaseUrl: 'https://api.llm7.io/v1', baseUrlEnv: 'LLM7_BASE_URL', apiKeyEnv: 'LLM7_API_KEY', defaultModels: ['llm7/default'] },
  { id: 'synthetic', displayName: 'Synthetic', protocol: 'openai', defaultBaseUrl: 'https://api.synthetic.new/openai/v1', baseUrlEnv: 'SYNTHETIC_BASE_URL', apiKeyEnv: 'SYNTHETIC_API_KEY', defaultModels: ['synthetic/hf:deepseek-ai/DeepSeek-V3'] },
  { id: 'xiaomi', displayName: 'Xiaomi MiMo', protocol: 'openai', defaultBaseUrl: 'https://api.xiaomimimo.com/v1', baseUrlEnv: 'XIAOMI_BASE_URL', apiKeyEnv: 'XIAOMI_API_KEY', defaultModels: ['xiaomi/mimo-v2'] },
  { id: 'xiaomi-token-plan', displayName: 'Xiaomi Token Plan', protocol: 'openai', defaultBaseUrl: 'https://api.xiaomimimo.com/v1', baseUrlEnv: 'XIAOMI_TOKEN_PLAN_BASE_URL', apiKeyEnv: 'XIAOMI_TOKEN_PLAN_API_KEY', altApiKeyEnv: 'XIAOMI_API_KEY', defaultModels: ['xiaomi-token-plan/mimo-v2'] },
  { id: 'zenmux', displayName: 'ZenMux', protocol: 'openai', defaultBaseUrl: 'https://zenmux.ai/api/v1', baseUrlEnv: 'ZENMUX_BASE_URL', apiKeyEnv: 'ZENMUX_API_KEY', defaultModels: ['zenmux/auto'] },
  { id: 'zenmux-anthropic', displayName: 'ZenMux Anthropic', protocol: 'anthropic', defaultBaseUrl: 'https://zenmux.ai/api/anthropic', baseUrlEnv: 'ZENMUX_ANTHROPIC_BASE_URL', apiKeyEnv: 'ZENMUX_API_KEY', defaultModels: ['zenmux-anthropic/claude-sonnet-4'] },
];

const _providerEntries: Array<[string, BuiltinProviderSpec]> = BUILTIN_PROVIDERS.map((p) => [p.id, p]);
const _googleSpec = BUILTIN_PROVIDERS.find((p) => p.id === 'google');
if (_googleSpec) _providerEntries.push(['gemini', _googleSpec]);

export const BUILTIN_PROVIDER_MAP: ReadonlyMap<string, BuiltinProviderSpec> = new Map(_providerEntries);

const PRICING_TABLE: ReadonlyArray<{ readonly match: RegExp; readonly pricing: ModelPricing }> = [
  { match: /claude-opus-4/i, pricing: { inputPerMillionUsd: 15, outputPerMillionUsd: 75, contextWindow: 200_000, maxOutputTokens: 16_384 } },
  { match: /claude-sonnet-4/i, pricing: { inputPerMillionUsd: 3, outputPerMillionUsd: 15, contextWindow: 200_000, maxOutputTokens: 16_384 } },
  { match: /claude-haiku-4|claude-3-5-haiku/i, pricing: { inputPerMillionUsd: 0.8, outputPerMillionUsd: 4, contextWindow: 200_000, maxOutputTokens: 8_192 } },
  { match: /gpt-5/i, pricing: { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10, contextWindow: 256_000, maxOutputTokens: 16_384 } },
  { match: /gpt-4\.1|gpt-4o/i, pricing: { inputPerMillionUsd: 2, outputPerMillionUsd: 8, contextWindow: 128_000, maxOutputTokens: 16_384 } },
  { match: /o3|o4-mini/i, pricing: { inputPerMillionUsd: 1.1, outputPerMillionUsd: 4.4, contextWindow: 200_000, maxOutputTokens: 16_384 } },
  { match: /gemini-2\.5-pro/i, pricing: { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10, contextWindow: 1_000_000, maxOutputTokens: 16_384 } },
  { match: /gemini-2\.5-flash/i, pricing: { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6, contextWindow: 1_000_000, maxOutputTokens: 8_192 } },
  { match: /deepseek/i, pricing: { inputPerMillionUsd: 0.27, outputPerMillionUsd: 1.1, contextWindow: 128_000, maxOutputTokens: 8_192 } },
];

export function getModelPricing(model: string): ModelPricing {
  for (const entry of PRICING_TABLE) {
    if (entry.match.test(model)) return entry.pricing;
  }
  return { inputPerMillionUsd: 1, outputPerMillionUsd: 4, contextWindow: 128_000, maxOutputTokens: 8_192 };
}

export function estimateCostUsd(model: string, inputTokens: number, outputTokens: number, cacheReadTokens = 0): number {
  const p = getModelPricing(model);
  const billableInput = Math.max(0, inputTokens - cacheReadTokens);
  const raw =
    (billableInput / 1_000_000) * p.inputPerMillionUsd
    + (cacheReadTokens / 1_000_000) * (p.inputPerMillionUsd * 0.1)
    + (outputTokens / 1_000_000) * p.outputPerMillionUsd;
  return Math.round(raw * 1_000_000) / 1_000_000;
}
