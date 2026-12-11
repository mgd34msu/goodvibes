/**
 * Credential-scope registry lifted from v3 (`config/credential-scope-registry.ts`).
 *
 * Rule: any credential the daemon executes with is `daemon-needed` regardless of
 * which surface captured it, preventing siloed credentials across CLI/Web/Desktop.
 */

export type CredentialScopeClass = 'daemon-needed' | 'surface-local';

export interface CredentialScopeDeclaration {
  readonly key: string;
  readonly match: 'exact' | 'prefix';
  readonly scope: CredentialScopeClass;
  readonly why: string;
}

export const CREDENTIAL_SCOPE_DECLARATIONS: readonly CredentialScopeDeclaration[] = [
  // Model providers (50-provider native catalog + decision models)
  { key: 'OPENAI_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes OpenAI.' },
  { key: 'ANTHROPIC_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes Anthropic.' },
  { key: 'GEMINI_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes Google Gemini.' },
  { key: 'GOOGLE_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes Google Generative AI.' },
  { key: 'OPENROUTER_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes OpenRouter.' },
  { key: 'DEEPSEEK_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes DeepSeek.' },
  { key: 'GROQ_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes Groq.' },
  { key: 'MISTRAL_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes Mistral.' },
  { key: 'XAI_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes xAI.' },
  { key: 'TOGETHER_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes Together AI.' },
  { key: 'FIREWORKS_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes Fireworks AI.' },
  { key: 'PERPLEXITY_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes Perplexity.' },
  { key: 'COHERE_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes Cohere.' },
  { key: 'CEREBRAS_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes Cerebras.' },
  { key: 'SAMBANOVA_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes SambaNova.' },
  { key: 'HUGGINGFACE_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes Hugging Face.' },
  { key: 'HF_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes Hugging Face.' },
  { key: 'REPLICATE_API_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes Replicate.' },
  { key: 'AZURE_OPENAI_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes Azure OpenAI.' },
  { key: 'VERTEX_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes Google Vertex AI.' },
  { key: 'AWS_ACCESS_KEY_ID', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes AWS Bedrock.' },
  { key: 'AWS_SECRET_ACCESS_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes AWS Bedrock.' },
  { key: 'AWS_SESSION_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon signs temporary STS AWS Bedrock requests.' },
  { key: 'OLLAMA_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes remote Ollama endpoints.' },
  { key: 'VENICE_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Venice AI.' },
  { key: 'MOONSHOT_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Moonshot Kimi.' },
  { key: 'ZHIPU_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Zhipu GLM.' },
  { key: 'MINIMAX_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes MiniMax.' },
  { key: 'QWEN_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Qwen.' },
  { key: 'QWEN_TOKEN_PLAN_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Qwen token-plan endpoints.' },
  { key: 'DASHSCOPE_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Alibaba DashScope.' },
  { key: 'GITHUB_COPILOT_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon exchanges GitHub Copilot session tokens.' },
  { key: 'COPILOT_GITHUB_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon exchanges GitHub Copilot session tokens (v3 alias).' },
  { key: 'OPENAI_CODEX_ACCESS_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes OpenAI Codex Responses API.' },
  { key: 'OPENAI_CODEX_REFRESH_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon refreshes expiring OpenAI Codex OAuth subscription tokens.' },
  { key: 'OLLAMA_CLOUD_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Ollama Cloud.' },
  { key: 'LM_STUDIO_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes LM Studio.' },
  { key: 'LLAMA_CPP_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes llama.cpp server.' },
  { key: 'AWS_BEARER_TOKEN_BEDROCK', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes AWS Bedrock bearer token auth.' },
  { key: 'BEDROCK_MANTLE_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes AWS Bedrock Mantle.' },
  { key: 'GOOGLE_VERTEX_ACCESS_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Google Vertex AI.' },
  { key: 'DEEPINFRA_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes DeepInfra.' },
  { key: 'KIMI_CODE_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Kimi Code.' },
  { key: 'ZAI_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Z.AI.' },
  { key: 'ZAI_CODING_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Z.AI Coding.' },
  { key: 'NVIDIA_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes NVIDIA NIM.' },
  { key: 'AZURE_FOUNDRY_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Azure AI Foundry.' },
  { key: 'LITELLM_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes LiteLLM proxy.' },
  { key: 'CLOUDFLARE_AI_GATEWAY_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Cloudflare AI Gateway.' },
  { key: 'AI_GATEWAY_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Vercel/AI Gateway.' },
  { key: 'COPILOT_PROXY_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Copilot Proxy.' },
  { key: 'OPENCODE_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes OpenCode API.' },
  { key: 'SGLANG_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes SGLang.' },
  { key: 'STEPFUN_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes StepFun.' },
  { key: 'VOLCENGINE_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Volcengine Ark.' },
  { key: 'QIANFAN_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Baidu Qianfan.' },
  { key: 'INCEPTION_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Inception Labs.' },
  { key: 'AIHUBMIX_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes AIHubMix.' },
  { key: 'LLM7_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes LLM7.' },
  { key: 'SYNTHETIC_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Synthetic.' },
  { key: 'XIAOMI_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Xiaomi MiMo.' },
  { key: 'XIAOMI_TOKEN_PLAN_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Xiaomi Token Plan.' },
  { key: 'ZENMUX_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes ZenMux.' },
  { key: 'TYPESAFE_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon Jev / System One decision evaluator.' },
  { key: 'GOODVIBES_DECISION_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon System One decision evaluator.' },

  // Search, voice & browser tools
  { key: 'BRAVE_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon web_search tool queries Brave Search.' },
  { key: 'TAVILY_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon web_search tool queries Tavily.' },
  { key: 'EXA_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon web_search tool queries Exa.' },
  { key: 'FIRECRAWL_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon web_search tool queries Firecrawl.' },
  { key: 'ELEVENLABS_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-voice invokes ElevenLabs TTS.' },
  { key: 'DEEPGRAM_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-voice invokes Deepgram STT.' },

  // Forges & issue trackers
  { key: 'GITHUB_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon forge-github creates/reads PRs and checks.' },
  { key: 'GH_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon forge-github creates/reads PRs and checks.' },
  { key: 'GITLAB_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon forge-gitlab creates/reads MRs.' },
  { key: 'FORGEJO_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon forge-forgejo creates/reads PRs.' },
  { key: 'LINEAR_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon tracker-linear manages Linear issues.' },
  { key: 'JIRA_API_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon tracker-jira manages Jira issues.' },

  // Channels & personal ops
  { key: 'SLACK_BOT_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon channel adapter holds the Slack socket.' },
  { key: 'SLACK_APP_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon channel adapter connects Slack Socket Mode.' },
  { key: 'TELEGRAM_BOT_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon channel adapter holds Telegram polling.' },
  { key: 'DISCORD_BOT_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon channel adapter connects Discord gateway.' },
  { key: 'WHATSAPP_ACCESS_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon channel adapter sends WhatsApp messages.' },
  { key: 'SMTP_PASSWORD', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-email sends outbound email.' },
  { key: 'IMAP_PASSWORD', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-email reads inbound email.' },
  { key: 'GMAIL_ACCESS_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-email accesses Gmail API.' },
  { key: 'CALDAV_PASSWORD', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-calendar syncs CalDAV calendars.' },
  { key: 'GOOGLE_CALENDAR_ACCESS_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-calendar syncs Google Calendar.' },
  { key: 'VAPID_PRIVATE_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-remote-access signs Web Push VAPID JWTs.' },
  { key: 'HOME_ASSISTANT_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-homeassistant queries and controls Home Assistant.' },
  { key: 'HA_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-homeassistant queries and controls Home Assistant.' },

  // Remote, infrastructure & external vaults
  { key: 'CLOUDFLARE_API_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon manages Cloudflare tunnels.' },
  { key: 'TAILSCALE_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon manages Tailscale tailnet status.' },
  { key: 'OP_SERVICE_ACCOUNT_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon secrets-1password resolves 1Password references.' },

  // Namespaced prefixes
  { key: 'provider.', match: 'prefix', scope: 'daemon-needed', why: 'Provider OAuth/API tokens are used by daemon turns.' },
  { key: 'surfaces.', match: 'prefix', scope: 'daemon-needed', why: 'Channel surface tokens are owned by the daemon.' },
  { key: 'channel.', match: 'prefix', scope: 'daemon-needed', why: 'Channel tokens are owned by the daemon.' },
  { key: 'mcp.', match: 'prefix', scope: 'daemon-needed', why: 'MCP server credentials are resolved by the daemon.' },
  { key: 'forge.', match: 'prefix', scope: 'daemon-needed', why: 'Forge credentials are resolved by the daemon.' },
  { key: 'tracker.', match: 'prefix', scope: 'daemon-needed', why: 'Issue tracker credentials are resolved by the daemon.' },
  { key: 'ssh.', match: 'prefix', scope: 'daemon-needed', why: 'SSH key passphrases/tokens are resolved by the daemon.' },
  { key: 'tunnel.', match: 'prefix', scope: 'daemon-needed', why: 'Remote tunnel credentials are resolved by the daemon.' },
  { key: 'payment.', match: 'prefix', scope: 'daemon-needed', why: 'Payment vault references are handled by the daemon.' },

  // Surface-local client tokens
  { key: 'client.sessionToken', match: 'exact', scope: 'surface-local', why: 'Per-client bearer token authenticating to the daemon.' },
  { key: 'client.deviceToken', match: 'exact', scope: 'surface-local', why: 'Per-device paired remote-access bearer token.' },
  { key: 'client.localPreferenceKey', match: 'exact', scope: 'surface-local', why: 'Client-only UI/TUI local state key.' },
];

export function classifyCredentialScope(key: string): CredentialScopeDeclaration | undefined {
  for (const decl of CREDENTIAL_SCOPE_DECLARATIONS) {
    if (decl.match === 'exact' && decl.key === key) return decl;
    if (decl.match === 'prefix' && key.startsWith(decl.key)) return decl;
  }
  return undefined;
}

export function resolveEffectiveCredentialScope(
  key: string,
  requested: CredentialScopeClass,
): { readonly scope: CredentialScopeClass; readonly relocated: boolean } {
  const decl = classifyCredentialScope(key);
  if (decl?.scope === 'daemon-needed' && requested !== 'daemon-needed') {
    return { scope: 'daemon-needed', relocated: true };
  }
  return { scope: decl?.scope ?? requested, relocated: false };
}
