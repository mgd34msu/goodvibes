/** Wire adapters describe a protocol, independently of where a model runs. */
export const JUDGMENT_ADAPTER_KINDS = Object.freeze(['system-one', 'cloudflare-workers-ai', 'laya', 'openai-logprobs'] as const);

export type JudgmentAdapterKind = typeof JUDGMENT_ADAPTER_KINDS[number];

export function isJudgmentAdapterKind(value: unknown): value is JudgmentAdapterKind {
  return (JUDGMENT_ADAPTER_KINDS as readonly unknown[]).includes(value);
}

/** The name a server has for its model, as the server wrote it: also the path of a file, or one with spaces. It is one line of text. */
export function isJudgmentModelName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value === value.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
}

export interface DecisionModelProfile {
  readonly id: string;
  readonly name: string;
  readonly model: string;
  readonly adapter: JudgmentAdapterKind;
  readonly responseModels?: readonly string[];
  readonly documentation: string;
}

/** Starting configurations, not a closed model allowlist or an accuracy claim. */
export const DECISION_MODEL_PROFILES: readonly DecisionModelProfile[] = Object.freeze([
  { id: 'jev', name: 'Jev', model: 'jev-latest', adapter: 'system-one', documentation: 'https://docs.typesafe.ai/api' },
  { id: 'clef', name: 'Clef', model: 'clef', adapter: 'cloudflare-workers-ai', documentation: 'https://developers.cloudflare.com/workers-ai/models/clef/' },
  { id: 'clef-flash', name: 'Clef-flash', model: 'clef-flash', adapter: 'cloudflare-workers-ai', documentation: 'https://developers.cloudflare.com/workers-ai/models/clef-flash/' },
  { id: 'diffusiongemma-jev', name: 'DiffusionGemma Jev', model: 'dgemma', adapter: 'system-one', documentation: 'https://github.com/mmastrac/djev' },
  { id: 'kev-9b', name: 'Kev-9B', model: 'kev-latest', adapter: 'system-one', documentation: 'https://github.com/jaredpalmer/kev' },
  { id: 'laya', name: 'Laya', model: 'english', adapter: 'laya', responseModels: Object.freeze(['laya-rl-agent']), documentation: 'https://github.com/NandhaKishorM/laya' },
  { id: 'local-openai-logprobs', name: 'Local OpenAI Logprobs (llama.cpp / vLLM / Ollama / LM Studio)', model: 'qwen2.5-7b-instruct', adapter: 'openai-logprobs', documentation: 'https://github.com/ggml-org/llama.cpp/tree/master/tools/server' },
].map(profile => Object.freeze(profile as DecisionModelProfile)));
