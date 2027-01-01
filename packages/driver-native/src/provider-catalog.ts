import { firstChars, type KeyHold, type KeyPlace, type ProviderAccess, type ProviderSetting } from '@goodvibes/contracts';
import type { AskedLevel } from './thinking-capabilities.ts';

export type ProviderProtocol = 'openai' | 'anthropic' | 'gemini';

/** What is entered beside the key of a provider. */
interface NeededToo extends Pick<ProviderSetting, 'key' | 'label' | 'help'> {
  /** Variables of other programs that name it too, the first that is set counts. */
  readonly variables: readonly string[];
  /** What is used when nothing names one. */
  readonly usual?: string | undefined;
  /** Why this can't be one, in a sentence. */
  readonly problemOf: (value: string) => string | undefined;
}

export interface BuiltinProviderSpec {
  readonly id: string;
  readonly displayName: string;
  readonly protocol: ProviderProtocol;
  readonly defaultBaseUrl: string;
  readonly baseUrlEnv?: string | undefined;
  /** Another name for the same address, which counts when the first has none. */
  readonly altBaseUrlEnv?: string | undefined;
  readonly apiKeyEnv?: string | undefined;
  readonly altApiKeyEnv?: string | undefined;
  /** The names typed in for a connection. What the built-in providers offer comes from their own lists and from models.dev. */
  readonly defaultModels: readonly string[];
  readonly localOnly?: boolean | undefined;
  /** A connection of `providers.json`: it can do without a key, and its replies may leave out what proxies leave out. */
  readonly isConnection?: boolean | undefined;
  /** The server of a connection has not answered yet: its address and format are a guess, and the names typed in are all there is of its list. */
  readonly isUnanswered?: boolean | undefined;
  /** The name the key of a connection is stored under. */
  readonly keySecret?: string | undefined;
  readonly needsToo?: readonly NeededToo[] | undefined;
}

/** A provider as it stands on this machine: whether it has a key or a sign-in, whose it is, and which models it offers first. */
export type ProviderWithStatus = Omit<BuiltinProviderSpec, 'needsToo'> & {
  /** It has all it needs to be used. */
  readonly configured: boolean;
  /** What it needs beside its key, and what counts of that now. */
  readonly settings?: readonly ProviderSetting[] | undefined;
  /** Only with `settings`: what it signs in with. */
  readonly access?: ProviderAccess | undefined;
  /** Where the key is that it is used with. Missing without one, and for a connection. */
  readonly keyPlace?: KeyPlace | undefined;
  /** Tells keys, sign-ins and addresses apart, so the list of one is never shown for another. */
  readonly account?: string | undefined;
  /** Its key or something else it needs is in another password manager. */
  readonly isKeptOutside?: boolean | undefined;
  /** That one has not given it yet, in which case it counts as configured, or not at all. */
  readonly hold?: KeyHold | undefined;
};

/** Subscriptions. Their models are the ones the service lists for the signed-in account and nothing else. */
export const SUBSCRIPTION_PROVIDERS: ReadonlySet<string> = new Set([
  'openai-codex',
  'github-copilot',
  'qwen-token-plan',
  'xiaomi-token-plan',
  'zai-coding',
  'kimi-code',
  'opencode-go',
]);

/** What is signed in to rather than given a key. */
export const SIGN_IN_PROVIDERS: ReadonlySet<string> = new Set(['openai-codex', 'github-copilot']);

export const REASONING_BUDGET_TOKENS: Readonly<Record<AskedLevel, number>> = {
  none: 0,
  minimal: 1_024,
  low: 2_048,
  medium: 8_192,
  high: 16_384,
  xhigh: 24_576,
  max: 32_768,
};

export const VERTEX_PROJECT = 'GOOGLE_VERTEX_PROJECT_ID';
export const VERTEX_REGION = 'GOOGLE_VERTEX_REGION';
export const BEDROCK_REGION = 'BEDROCK_REGION';

export const problemOfRegion = (region: string): string | undefined =>
  (/^[a-z0-9-]+$/i.test(region)
    ? undefined
    : `"${firstChars(region, 100)}" is not a region. One has only letters, digits and hyphens, for example us-east5.`);

/** Finds the name of a project where its ID belongs. */
export const problemOfProject = (id: string): string | undefined =>
  (/^[a-z0-9][a-z0-9.:-]*$/i.test(id)
    ? undefined
    : `"${firstChars(id, 100)}" is not the ID of a Google Cloud project. Google shows the ID beside the name of the project, for example my-project-123456.`);

const AT_BEDROCK: readonly NeededToo[] = [{
  key: BEDROCK_REGION,
  label: 'Region',
  help: 'As Amazon writes it, such as eu-central-1.',
  variables: ['AWS_REGION', 'AWS_DEFAULT_REGION'],
  usual: 'us-east-1',
  problemOf: problemOfRegion,
}];

const AT_VERTEX: readonly NeededToo[] = [
  {
    key: VERTEX_PROJECT,
    label: 'Project ID',
    help: 'The ID of your Google Cloud project, not its name.',
    variables: ['ANTHROPIC_VERTEX_PROJECT_ID', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_PROJECT_ID'],
    problemOf: problemOfProject,
  },
  {
    key: VERTEX_REGION,
    label: 'Region',
    help: 'As Google writes it, such as us-east5 or global.',
    variables: ['GOOGLE_CLOUD_LOCATION', 'CLOUD_ML_REGION'],
    usual: 'global',
    problemOf: problemOfRegion,
  },
];

const PROVIDERS: readonly Omit<BuiltinProviderSpec, 'defaultModels'>[] = [
  { id: 'openai', displayName: 'OpenAI', protocol: 'openai', defaultBaseUrl: 'https://api.openai.com/v1', baseUrlEnv: 'OPENAI_BASE_URL', apiKeyEnv: 'OPENAI_API_KEY' },
  { id: 'openai-codex', displayName: 'OpenAI ChatGPT / Codex Subscription', protocol: 'openai', defaultBaseUrl: 'https://chatgpt.com/backend-api/codex', baseUrlEnv: 'OPENAI_CODEX_BASE_URL', apiKeyEnv: 'OPENAI_CODEX_ACCESS_TOKEN' },
  { id: 'anthropic', displayName: 'Anthropic', protocol: 'anthropic', defaultBaseUrl: 'https://api.anthropic.com', baseUrlEnv: 'ANTHROPIC_BASE_URL', apiKeyEnv: 'ANTHROPIC_API_KEY' },
  { id: 'google', displayName: 'Google Gemini', protocol: 'gemini', defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta', baseUrlEnv: 'GEMINI_BASE_URL', apiKeyEnv: 'GEMINI_API_KEY', altApiKeyEnv: 'GOOGLE_API_KEY' },
  { id: 'openrouter', displayName: 'OpenRouter', protocol: 'openai', defaultBaseUrl: 'https://openrouter.ai/api/v1', baseUrlEnv: 'OPENROUTER_BASE_URL', apiKeyEnv: 'OPENROUTER_API_KEY' },
  { id: 'ollama', displayName: 'Ollama (Local)', protocol: 'openai', defaultBaseUrl: 'http://127.0.0.1:11434/v1', baseUrlEnv: 'OLLAMA_BASE_URL', apiKeyEnv: 'OLLAMA_API_KEY', localOnly: true },
  { id: 'ollama-cloud', displayName: 'Ollama Cloud', protocol: 'openai', defaultBaseUrl: 'https://ollama.com/v1', baseUrlEnv: 'OLLAMA_CLOUD_BASE_URL', apiKeyEnv: 'OLLAMA_CLOUD_API_KEY' },
  { id: 'lm-studio', displayName: 'LM Studio (Local)', protocol: 'openai', defaultBaseUrl: 'http://127.0.0.1:1234/v1', baseUrlEnv: 'LM_STUDIO_BASE_URL', apiKeyEnv: 'LM_STUDIO_API_KEY', localOnly: true },
  { id: 'llama-cpp', displayName: 'llama.cpp Server (Local)', protocol: 'openai', defaultBaseUrl: 'http://127.0.0.1:8080/v1', baseUrlEnv: 'LLAMA_CPP_BASE_URL', apiKeyEnv: 'LLAMA_CPP_API_KEY', localOnly: true },
  { id: 'vllm', displayName: 'vLLM (Local)', protocol: 'openai', defaultBaseUrl: 'http://127.0.0.1:8000/v1', baseUrlEnv: 'VLLM_BASE_URL', apiKeyEnv: 'VLLM_API_KEY', localOnly: true },
  { id: 'github-copilot', displayName: 'GitHub Copilot', protocol: 'openai', defaultBaseUrl: 'https://api.githubcopilot.com', baseUrlEnv: 'GITHUB_COPILOT_BASE_URL', apiKeyEnv: 'GITHUB_COPILOT_TOKEN', altApiKeyEnv: 'COPILOT_GITHUB_TOKEN' },
  { id: 'amazon-bedrock', displayName: 'Amazon Bedrock (Anthropic Messages)', protocol: 'anthropic', defaultBaseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com', baseUrlEnv: 'BEDROCK_BASE_URL', altBaseUrlEnv: 'AWS_BEDROCK_BASE_URL', apiKeyEnv: 'AWS_BEARER_TOKEN_BEDROCK', needsToo: AT_BEDROCK },
  { id: 'amazon-bedrock-mantle', displayName: 'Amazon Bedrock Mantle', protocol: 'openai', defaultBaseUrl: 'https://bedrock-mantle.us-east-1.api.aws/v1', baseUrlEnv: 'BEDROCK_MANTLE_BASE_URL', altBaseUrlEnv: 'AWS_BEDROCK_MANTLE_BASE_URL', apiKeyEnv: 'BEDROCK_MANTLE_API_KEY', altApiKeyEnv: 'AWS_BEARER_TOKEN_BEDROCK', needsToo: AT_BEDROCK },
  { id: 'anthropic-vertex', displayName: 'Anthropic on Google Vertex', protocol: 'anthropic', defaultBaseUrl: 'https://aiplatform.googleapis.com/v1', baseUrlEnv: 'ANTHROPIC_VERTEX_BASE_URL', apiKeyEnv: 'GOOGLE_VERTEX_ACCESS_TOKEN', needsToo: AT_VERTEX },
  { id: 'deepseek', displayName: 'DeepSeek', protocol: 'openai', defaultBaseUrl: 'https://api.deepseek.com/v1', baseUrlEnv: 'DEEPSEEK_BASE_URL', apiKeyEnv: 'DEEPSEEK_API_KEY' },
  { id: 'groq', displayName: 'Groq', protocol: 'openai', defaultBaseUrl: 'https://api.groq.com/openai/v1', baseUrlEnv: 'GROQ_BASE_URL', apiKeyEnv: 'GROQ_API_KEY' },
  { id: 'cerebras', displayName: 'Cerebras', protocol: 'openai', defaultBaseUrl: 'https://api.cerebras.ai/v1', baseUrlEnv: 'CEREBRAS_BASE_URL', apiKeyEnv: 'CEREBRAS_API_KEY' },
  { id: 'mistral', displayName: 'Mistral AI', protocol: 'openai', defaultBaseUrl: 'https://api.mistral.ai/v1', baseUrlEnv: 'MISTRAL_BASE_URL', apiKeyEnv: 'MISTRAL_API_KEY' },
  { id: 'xai', displayName: 'xAI (Grok)', protocol: 'openai', defaultBaseUrl: 'https://api.x.ai/v1', baseUrlEnv: 'XAI_BASE_URL', apiKeyEnv: 'XAI_API_KEY' },
  { id: 'together', displayName: 'Together AI', protocol: 'openai', defaultBaseUrl: 'https://api.together.xyz/v1', baseUrlEnv: 'TOGETHER_BASE_URL', apiKeyEnv: 'TOGETHER_API_KEY' },
  { id: 'fireworks', displayName: 'Fireworks AI', protocol: 'openai', defaultBaseUrl: 'https://api.fireworks.ai/inference/v1', baseUrlEnv: 'FIREWORKS_BASE_URL', apiKeyEnv: 'FIREWORKS_API_KEY' },
  { id: 'perplexity', displayName: 'Perplexity', protocol: 'openai', defaultBaseUrl: 'https://api.perplexity.ai', baseUrlEnv: 'PERPLEXITY_BASE_URL', apiKeyEnv: 'PERPLEXITY_API_KEY' },
  { id: 'deepinfra', displayName: 'DeepInfra', protocol: 'openai', defaultBaseUrl: 'https://api.deepinfra.com/v1/openai', baseUrlEnv: 'DEEPINFRA_BASE_URL', apiKeyEnv: 'DEEPINFRA_API_KEY' },
  { id: 'cohere', displayName: 'Cohere', protocol: 'openai', defaultBaseUrl: 'https://api.cohere.ai/compatibility/v1', baseUrlEnv: 'COHERE_BASE_URL', apiKeyEnv: 'COHERE_API_KEY' },
  { id: 'sambanova', displayName: 'SambaNova', protocol: 'openai', defaultBaseUrl: 'https://api.sambanova.ai/v1', baseUrlEnv: 'SAMBANOVA_BASE_URL', apiKeyEnv: 'SAMBANOVA_API_KEY' },
  { id: 'moonshot', displayName: 'Moonshot AI (Kimi)', protocol: 'openai', defaultBaseUrl: 'https://api.moonshot.ai/v1', baseUrlEnv: 'MOONSHOT_BASE_URL', apiKeyEnv: 'MOONSHOT_API_KEY' },
  { id: 'kimi-code', displayName: 'Kimi Code', protocol: 'openai', defaultBaseUrl: 'https://api.kimi.com/coding/v1', baseUrlEnv: 'KIMI_CODE_BASE_URL', apiKeyEnv: 'KIMI_CODE_API_KEY' },
  { id: 'qwen', displayName: 'Qwen (DashScope)', protocol: 'openai', defaultBaseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', baseUrlEnv: 'QWEN_BASE_URL', apiKeyEnv: 'DASHSCOPE_API_KEY' },
  { id: 'qwen-token-plan', displayName: 'Qwen Token Plan', protocol: 'openai', defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', baseUrlEnv: 'QWEN_TOKEN_PLAN_BASE_URL', apiKeyEnv: 'QWEN_TOKEN_PLAN_API_KEY' },
  { id: 'minimax', displayName: 'MiniMax', protocol: 'openai', defaultBaseUrl: 'https://api.minimax.io/v1', baseUrlEnv: 'MINIMAX_BASE_URL', apiKeyEnv: 'MINIMAX_API_KEY' },
  { id: 'zai', displayName: 'Z.ai (GLM)', protocol: 'openai', defaultBaseUrl: 'https://api.z.ai/api/paas/v4', baseUrlEnv: 'ZAI_BASE_URL', apiKeyEnv: 'ZAI_API_KEY' },
  { id: 'zai-coding', displayName: 'Z.ai Coding', protocol: 'openai', defaultBaseUrl: 'https://api.z.ai/api/coding/paas/v4', baseUrlEnv: 'ZAI_CODING_BASE_URL', apiKeyEnv: 'ZAI_CODING_API_KEY' },
  { id: 'venice', displayName: 'Venice AI', protocol: 'openai', defaultBaseUrl: 'https://api.venice.ai/api/v1', baseUrlEnv: 'VENICE_BASE_URL', apiKeyEnv: 'VENICE_API_KEY' },
  { id: 'huggingface', displayName: 'Hugging Face Router', protocol: 'openai', defaultBaseUrl: 'https://router.huggingface.co/v1', baseUrlEnv: 'HF_BASE_URL', apiKeyEnv: 'HF_TOKEN' },
  { id: 'nvidia', displayName: 'NVIDIA NIM', protocol: 'openai', defaultBaseUrl: 'https://integrate.api.nvidia.com/v1', baseUrlEnv: 'NVIDIA_BASE_URL', apiKeyEnv: 'NVIDIA_API_KEY' },
  { id: 'microsoft-foundry', displayName: 'Microsoft AI Foundry', protocol: 'openai', defaultBaseUrl: 'https://models.inference.ai.azure.com', baseUrlEnv: 'AZURE_FOUNDRY_BASE_URL', apiKeyEnv: 'AZURE_FOUNDRY_API_KEY' },
  { id: 'litellm', displayName: 'LiteLLM Proxy', protocol: 'openai', defaultBaseUrl: 'http://127.0.0.1:4000/v1', baseUrlEnv: 'LITELLM_BASE_URL', apiKeyEnv: 'LITELLM_API_KEY' },
  { id: 'cloudflare-ai-gateway', displayName: 'Cloudflare AI Gateway', protocol: 'openai', defaultBaseUrl: 'https://gateway.ai.cloudflare.com/v1', baseUrlEnv: 'CLOUDFLARE_AI_GATEWAY_URL', apiKeyEnv: 'CLOUDFLARE_AI_GATEWAY_TOKEN' },
  { id: 'vercel-ai-gateway', displayName: 'Vercel AI Gateway', protocol: 'openai', defaultBaseUrl: 'https://ai-gateway.vercel.sh/v1', baseUrlEnv: 'VERCEL_AI_GATEWAY_URL', apiKeyEnv: 'AI_GATEWAY_API_KEY' },
  { id: 'copilot-proxy', displayName: 'Copilot Proxy', protocol: 'openai', defaultBaseUrl: 'http://127.0.0.1:4141/v1', baseUrlEnv: 'COPILOT_PROXY_BASE_URL', apiKeyEnv: 'COPILOT_PROXY_API_KEY' },
  { id: 'opencode-zen', displayName: 'OpenCode Zen', protocol: 'openai', defaultBaseUrl: 'https://opencode.ai/zen/v1', baseUrlEnv: 'OPENCODE_ZEN_BASE_URL', apiKeyEnv: 'OPENCODE_API_KEY' },
  { id: 'opencode-go', displayName: 'OpenCode Go', protocol: 'openai', defaultBaseUrl: 'https://opencode.ai/inference/go/openai/v1', baseUrlEnv: 'OPENCODE_GO_BASE_URL', apiKeyEnv: 'OPENCODE_API_KEY' },
  { id: 'sglang', displayName: 'SGLang (Local)', protocol: 'openai', defaultBaseUrl: 'http://127.0.0.1:30000/v1', baseUrlEnv: 'SGLANG_BASE_URL', apiKeyEnv: 'SGLANG_API_KEY', localOnly: true },
  { id: 'stepfun', displayName: 'StepFun', protocol: 'openai', defaultBaseUrl: 'https://api.stepfun.com/v1', baseUrlEnv: 'STEPFUN_BASE_URL', apiKeyEnv: 'STEPFUN_API_KEY' },
  { id: 'volcengine', displayName: 'Volcengine Ark', protocol: 'openai', defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3', baseUrlEnv: 'VOLCENGINE_BASE_URL', apiKeyEnv: 'VOLCENGINE_API_KEY' },
  { id: 'qianfan', displayName: 'Baidu Qianfan', protocol: 'openai', defaultBaseUrl: 'https://qianfan.baidubce.com/v2', baseUrlEnv: 'QIANFAN_BASE_URL', apiKeyEnv: 'QIANFAN_API_KEY' },
  { id: 'inceptionlabs', displayName: 'Inception Labs (Mercury)', protocol: 'openai', defaultBaseUrl: 'https://api.inceptionlabs.ai/v1', baseUrlEnv: 'INCEPTION_BASE_URL', apiKeyEnv: 'INCEPTION_API_KEY' },
  { id: 'aihubmix', displayName: 'AIHubMix', protocol: 'openai', defaultBaseUrl: 'https://aihubmix.com/v1', baseUrlEnv: 'AIHUBMIX_BASE_URL', apiKeyEnv: 'AIHUBMIX_API_KEY' },
  { id: 'llm7', displayName: 'LLM7', protocol: 'openai', defaultBaseUrl: 'https://api.llm7.io/v1', baseUrlEnv: 'LLM7_BASE_URL', apiKeyEnv: 'LLM7_API_KEY' },
  { id: 'synthetic', displayName: 'Synthetic', protocol: 'openai', defaultBaseUrl: 'https://api.synthetic.new/openai/v1', baseUrlEnv: 'SYNTHETIC_BASE_URL', apiKeyEnv: 'SYNTHETIC_API_KEY' },
  { id: 'xiaomi', displayName: 'Xiaomi MiMo', protocol: 'openai', defaultBaseUrl: 'https://api.xiaomimimo.com/v1', baseUrlEnv: 'XIAOMI_BASE_URL', apiKeyEnv: 'XIAOMI_API_KEY' },
  { id: 'xiaomi-token-plan', displayName: 'Xiaomi Token Plan', protocol: 'openai', defaultBaseUrl: 'https://api.xiaomimimo.com/v1', baseUrlEnv: 'XIAOMI_TOKEN_PLAN_BASE_URL', apiKeyEnv: 'XIAOMI_TOKEN_PLAN_API_KEY', altApiKeyEnv: 'XIAOMI_API_KEY' },
  { id: 'zenmux', displayName: 'ZenMux', protocol: 'openai', defaultBaseUrl: 'https://zenmux.ai/api/v1', baseUrlEnv: 'ZENMUX_BASE_URL', apiKeyEnv: 'ZENMUX_API_KEY' },
  { id: 'zenmux-anthropic', displayName: 'ZenMux Anthropic', protocol: 'anthropic', defaultBaseUrl: 'https://zenmux.ai/api/anthropic', baseUrlEnv: 'ZENMUX_ANTHROPIC_BASE_URL', apiKeyEnv: 'ZENMUX_API_KEY' },
];

/** Cloud services, routers and servers on this computer that GoodVibes knows how to reach. */
export const BUILTIN_PROVIDERS: readonly BuiltinProviderSpec[] = PROVIDERS.map((p) => ({ ...p, defaultModels: [] }));

const _providerEntries: Array<[string, BuiltinProviderSpec]> = BUILTIN_PROVIDERS.map((p) => [p.id, p]);
const _googleSpec = BUILTIN_PROVIDERS.find((p) => p.id === 'google');
if (_googleSpec) _providerEntries.push(['gemini', _googleSpec]);

export const BUILTIN_PROVIDER_MAP: ReadonlyMap<string, BuiltinProviderSpec> = new Map(_providerEntries);
