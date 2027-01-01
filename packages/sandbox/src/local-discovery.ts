/** A server for models that runs on this computer and answers as OpenAI does. */
export interface LocalRuntimeDescriptor {
  readonly id: string;
  readonly displayName: string;
  readonly defaultBaseUrl: string;
  readonly baseUrlEnv?: string | undefined;
  readonly apiKeyEnv?: string | undefined;
}

/** Those that are asked for their models without being set up. Further ones are in `GOODVIBES_LOCAL_ENDPOINTS` and in the setting `providers.localEndpoints`. */
export const DEFAULT_LOCAL_OPENAI_RUNTIMES: readonly LocalRuntimeDescriptor[] = Object.freeze([
  {
    id: 'ollama',
    displayName: 'Ollama (Local)',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    baseUrlEnv: 'OLLAMA_BASE_URL',
    apiKeyEnv: 'OLLAMA_API_KEY',
  },
  {
    id: 'lm-studio',
    displayName: 'LM Studio (Local)',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    baseUrlEnv: 'LM_STUDIO_BASE_URL',
    apiKeyEnv: 'LM_STUDIO_API_KEY',
  },
  {
    id: 'llama-cpp',
    displayName: 'llama.cpp Server (Local)',
    defaultBaseUrl: 'http://127.0.0.1:8080/v1',
    baseUrlEnv: 'LLAMA_CPP_BASE_URL',
    apiKeyEnv: 'LLAMA_CPP_API_KEY',
  },
  {
    id: 'vllm',
    displayName: 'vLLM (Local)',
    defaultBaseUrl: 'http://127.0.0.1:8000/v1',
    baseUrlEnv: 'VLLM_BASE_URL',
    apiKeyEnv: 'VLLM_API_KEY',
  },
  {
    id: 'sglang',
    displayName: 'SGLang (Local)',
    defaultBaseUrl: 'http://127.0.0.1:30000/v1',
    baseUrlEnv: 'SGLANG_BASE_URL',
    apiKeyEnv: 'SGLANG_API_KEY',
  },
]);
