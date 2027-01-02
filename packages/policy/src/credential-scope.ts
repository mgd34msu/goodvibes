/**
 * Credential-scope registry.
 *
 * Rule: any credential the daemon executes with is `daemon-needed` regardless of
 * which surface captured it, preventing siloed credentials across CLI/Web/Desktop.
 *
 * Zero-ghost invariant (enforced bidirectionally by `bun run credential-scope:check`):
 * Every declared key/prefix MUST correspond to real implemented runtime code in
 * `packages/`, `modules/`, or `apps/`. Add new declarations alongside the real
 * code that reads or stores them.
 */
import { createHash } from 'node:crypto';

export type CredentialScopeClass = 'daemon-needed' | 'surface-local';

export interface CredentialScopeDeclaration {
  readonly key: string;
  readonly match: 'exact' | 'prefix';
  readonly scope: CredentialScopeClass;
  readonly why: string;
  /**
   * When true, `secret://` / `goodvibes://secrets/` indirection (e.g. MCP headers,
   * hook/channel configs, browser autofill, or indirect aliases) MUST NOT resolve
   * this high-privilege daemon-internal secret.
   */
  readonly blockInternalSecretRef?: boolean | undefined;
  /** No secret, but a word such as `global` or an email address: it is stored beside a key and stays readable in every text. */
  readonly isOpen?: true | undefined;
}

export const CREDENTIAL_SCOPE_DECLARATIONS: readonly CredentialScopeDeclaration[] = [
  // Model providers (native catalog, harness env allowlists, and System One / Jev decision models)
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
  { key: 'HF_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes Hugging Face.' },
  { key: 'AZURE_OPENAI_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Driver env allowlist forwards Azure OpenAI key.' },
  { key: 'AWS_ACCESS_KEY_ID', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes AWS Bedrock.' },
  { key: 'AWS_SECRET_ACCESS_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes AWS Bedrock.' },
  { key: 'AWS_SESSION_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon signs temporary STS AWS Bedrock requests.' },
  { key: 'OLLAMA_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Ollama endpoints.' },
  { key: 'VENICE_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Venice AI.' },
  { key: 'MOONSHOT_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Moonshot Kimi.' },
  { key: 'MINIMAX_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes MiniMax.' },
  { key: 'QWEN_TOKEN_PLAN_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Qwen token-plan endpoints.' },
  { key: 'DASHSCOPE_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Alibaba DashScope.' },
  { key: 'GITHUB_COPILOT_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon exchanges GitHub Copilot session tokens.' },
  { key: 'COPILOT_GITHUB_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon exchanges GitHub Copilot session tokens (v3 alias).' },
  { key: 'OPENAI_CODEX_ACCESS_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes OpenAI Codex Responses API.' },
  { key: 'OPENAI_CODEX_REFRESH_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon refreshes expiring OpenAI Codex OAuth subscription tokens.' },
  { key: 'OLLAMA_CLOUD_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Ollama Cloud.' },
  { key: 'LM_STUDIO_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes LM Studio.' },
  { key: 'LLAMA_CPP_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes llama.cpp server.' },
  { key: 'VLLM_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes local vLLM server.' },
  { key: 'AWS_BEARER_TOKEN_BEDROCK', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes AWS Bedrock bearer token auth.' },
  { key: 'BEDROCK_MANTLE_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes AWS Bedrock Mantle.' },
  { key: 'BEDROCK_REGION', match: 'exact', scope: 'daemon-needed', isOpen: true, why: 'Region the daemon uses Amazon Bedrock in.' },
  { key: 'GOOGLE_VERTEX_ACCESS_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon invokes Google Vertex AI.' },
  { key: 'GOOGLE_VERTEX_PROJECT_ID', match: 'exact', scope: 'daemon-needed', isOpen: true, why: 'Google Cloud project the daemon uses Google Vertex AI in.' },
  { key: 'GOOGLE_VERTEX_REGION', match: 'exact', scope: 'daemon-needed', isOpen: true, why: 'Region the daemon uses Google Vertex AI in.' },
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

  // Search tools
  { key: 'BRAVE_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon web_search tool queries Brave Search.' },
  { key: 'BRAVE_SEARCH_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon web_search tool queries Brave Search (alternate env alias).' },
  { key: 'TAVILY_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon web_search tool queries Tavily.' },
  { key: 'EXA_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon web_search tool queries Exa.' },
  { key: 'FIRECRAWL_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon web_search tool queries Firecrawl.' },
  { key: 'SEARXNG_URL', match: 'exact', scope: 'daemon-needed', why: 'Daemon web_search tool queries configured SearXNG endpoint (may carry query token).' },

  // Embeddings
  { key: 'EMBEDDINGS_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon embedding provider authenticates remote embedding requests.' },
  { key: 'embeddings.apiKey', match: 'exact', scope: 'daemon-needed', why: 'Daemon embedding provider authenticates remote embedding requests (dotted alias).' },

  // Forges & issue trackers
  { key: 'GITHUB_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon forge-github creates/reads PRs and checks.' },
  { key: 'GH_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon forge-github creates/reads PRs and checks.' },
  { key: 'GITHUB_API_BASE', match: 'exact', scope: 'daemon-needed', why: 'Daemon forge-github sends the GitHub token only to this server.' },
  { key: 'GITHUB_WEBHOOK_SECRET', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon HTTP router verifies GitHub webhook HMAC signatures.' },
  { key: 'github.webhookSecret', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon HTTP router verifies GitHub webhook HMAC signatures (dotted alias).' },
  { key: 'GITLAB_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon forge-gitlab creates/reads MRs.' },
  { key: 'GITLAB_WEBHOOK_SECRET', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon verifies GitLab webhook X-Gitlab-Token headers.' },
  { key: 'gitlab.webhookSecret', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon verifies GitLab webhook X-Gitlab-Token headers (dotted alias).' },
  { key: 'FORGEJO_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon forge-forgejo creates/reads PRs.' },
  { key: 'FORGEJO_WEBHOOK_SECRET', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon verifies Forgejo webhook HMAC signatures.' },
  { key: 'forgejo.webhookSecret', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon verifies Forgejo webhook HMAC signatures (dotted alias).' },
  { key: 'LINEAR_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon tracker-linear manages Linear issues.' },
  { key: 'JIRA_API_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon tracker-jira manages Jira issues.' },
  { key: 'JIRA_EMAIL', match: 'exact', scope: 'daemon-needed', isOpen: true, why: 'Email address of the Jira account whose token tracker-jira uses.' },

  // Channels & personal ops
  { key: 'SLACK_BOT_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon channel adapter holds the Slack socket.' },
  { key: 'SLACK_APP_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-channels opens Slack Socket Mode connections.' },
  { key: 'SLACK_SIGNING_SECRET', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon mod-channels verifies Slack webhook HMAC signatures.' },
  { key: 'slack.signingSecret', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon mod-channels verifies Slack webhook HMAC signatures (dotted alias).' },
  { key: 'TELEGRAM_BOT_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon channel adapter holds Telegram polling.' },
  { key: 'DISCORD_BOT_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon channel adapter connects Discord gateway.' },
  { key: 'WHATSAPP_ACCESS_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-channels sends WhatsApp Cloud API messages.' },
  { key: 'WHATSAPP_APP_SECRET', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon mod-channels verifies WhatsApp X-Hub-Signature-256 webhooks.' },
  { key: 'whatsapp.appSecret', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon mod-channels verifies WhatsApp X-Hub-Signature-256 webhooks (dotted alias).' },
  { key: 'WHATSAPP_VERIFY_TOKEN', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon mod-channels verifies WhatsApp webhook hub challenge.' },
  { key: 'whatsapp.verifyToken', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon mod-channels verifies WhatsApp webhook hub challenge (dotted alias).' },
  { key: 'NTFY_ACCESS_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-channels authenticates ntfy publish/subscribe streams.' },
  { key: 'SMTP_PASSWORD', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-email sends outbound email.' },
  { key: 'IMAP_PASSWORD', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-email reads inbound email.' },
  { key: 'SMTP_USER', match: 'exact', scope: 'daemon-needed', isOpen: true, why: 'User name mod-email signs in with to send email.' },
  { key: 'SMTP_FROM', match: 'exact', scope: 'daemon-needed', isOpen: true, why: 'Email address mod-email sends from.' },
  { key: 'IMAP_USER', match: 'exact', scope: 'daemon-needed', isOpen: true, why: 'User name mod-email signs in to the mailbox with.' },
  { key: 'GMAIL_ACCESS_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-email accesses Gmail API.' },
  { key: 'CALDAV_PASSWORD', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-calendar syncs CalDAV calendars.' },
  { key: 'CALDAV_USERNAME', match: 'exact', scope: 'daemon-needed', isOpen: true, why: 'User name mod-calendar signs in to the CalDAV server with.' },
  { key: 'GOOGLE_CALENDAR_ACCESS_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-calendar syncs Google Calendar.' },
  { key: 'homeassistant.address', match: 'exact', scope: 'daemon-needed', why: 'Address that mod-homeassistant sends its token to, saved in one write with it.' },
  { key: 'HOME_ASSISTANT_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-homeassistant queries and controls Home Assistant.' },
  { key: 'HOMEASSISTANT_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Home Assistant long-lived access token alias.' },
  { key: 'HA_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-homeassistant queries and controls Home Assistant.' },
  { key: 'HOME_ASSISTANT_ACCESS_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Home Assistant long-lived access token alias.' },
  { key: 'HOMEASSISTANT_ACCESS_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Home Assistant long-lived access token alias.' },
  { key: 'HA_ACCESS_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Home Assistant long-lived access token alias.' },
  { key: 'ELEVENLABS_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-voice synthesizes speech via ElevenLabs.' },
  { key: 'DEEPGRAM_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-voice transcribes audio via Deepgram.' },
  { key: 'GOOGLE_CLOUD_SPEECH_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-voice synthesizes and transcribes speech via Google Cloud Speech.' },
  { key: 'AZURE_SPEECH_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-voice synthesizes and transcribes speech via Azure Speech.' },
  { key: 'AZURE_SPEECH_REGION', match: 'exact', scope: 'daemon-needed', isOpen: true, why: 'Region of the Azure Speech resource whose key mod-voice uses.' },
  { key: 'GOODVIBES_WHISPER_URL', match: 'exact', scope: 'daemon-needed', why: 'Address of the Whisper server mod-voice sends speech to.' },
  { key: 'GOODVIBES_PIPER_URL', match: 'exact', scope: 'daemon-needed', why: 'Address of the Piper server mod-voice has read texts aloud.' },

  // Remote, infrastructure & external vaults
  { key: 'CLOUDFLARE_API_TOKEN', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon manages Cloudflare tunnels.' },
  { key: 'GOODVIBES_CLOUDFLARE_OPERATIONAL_TOKEN', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon narrow-scoped Cloudflare operational token stored in vault by mod-cloudflare.' },
  { key: 'GOODVIBES_CLOUDFLARE_EARLIER_KEY_', match: 'prefix', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Former operational tokens that Cloudflare could not delete yet, kept in vault by mod-cloudflare to tell whether they are still there.' },
  { key: 'GOODVIBES_CLOUDFLARE_TUNNEL_TOKEN', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon Cloudflare Tunnel connector token stored in vault by mod-cloudflare.' },
  { key: 'GOODVIBES_CLOUDFLARE_ACCESS_SERVICE_TOKEN', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon Cloudflare Access service token credentials stored in vault by mod-cloudflare.' },
  { key: 'GOODVIBES_CLOUDFLARE_WORKER_TOKEN', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon Cloudflare Worker client token stored in vault by mod-cloudflare.' },
  { key: 'GOODVIBES_CLOUDFLARE_OPERATOR_TOKEN', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon Cloudflare Worker operator token stored in vault by mod-cloudflare.' },
  { key: 'GOODVIBES_CLUSTER_GROUP_MATERIAL', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon encrypted cluster group symmetric keys and node private keys stored in vault by mod-cluster.' },
  { key: 'GOODVIBES_CLUSTER_FAREWELLS', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Private key of a machine that has left its group, kept until the others have heard of it, stored in vault by mod-cluster.' },
  { key: 'GOODVIBES_CLUSTER_JOIN_REQUEST', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Private keys of a machine that has asked to join a group and is not in it yet, stored in vault by mod-cluster.' },
  { key: 'GOODVIBES_RELAY_IDENTITY', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon persistent P-256 static E2EE relay identity private JWK in mod-remote-access.' },
  { key: 'push.vapid.keypair', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon persistent VAPID P-256 signing keypair for RFC 8292 Web Push notifications in mod-remote-access.' },
  { key: 'push.vapid.group', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'VAPID signing keypairs of the other machines of the group, with which the browsers paired there were asked for Web Push, in mod-remote-access.' },
  { key: 'oidc.clientSecret', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon OIDC/SSO client secret used for server-side token exchange in multi-user authentication.' },
  { key: 'OP_SERVICE_ACCOUNT_TOKEN', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon secrets-1password resolves 1Password references.' },

  // Expanded forges & messaging channel adapters
  { key: 'BITBUCKET_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon forge-bitbucket authenticates Bitbucket API requests.' },
  { key: 'BITBUCKET_API_BASE', match: 'exact', scope: 'daemon-needed', why: 'Daemon forge-bitbucket configured custom Bitbucket API base URL.' },
  { key: 'AZURE_DEVOPS_PAT', match: 'exact', scope: 'daemon-needed', why: 'Daemon forge-azure-devops authenticates Azure DevOps API requests.' },
  { key: 'AZURE_DEVOPS_API_BASE', match: 'exact', scope: 'daemon-needed', why: 'Daemon forge-azure-devops configured custom Azure DevOps API base URL.' },
  { key: 'MATRIX_ACCESS_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-channels authenticates Matrix homeserver requests.' },
  { key: 'TEAMS_BOT_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-channels authenticates Microsoft Teams Bot Framework requests.' },
  { key: 'MATTERMOST_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-channels authenticates Mattermost API requests.' },
  { key: 'IRC_PASSWORD', match: 'exact', scope: 'daemon-needed', why: 'Daemon mod-channels authenticates IRC server/SASL connections.' },

  // Active namespaced prefixes
  { key: 'provider.connection.', match: 'prefix', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Keys of the proxies and model servers the user added, sent to their address alone by daemon driver-native.' },
  { key: 'decision.key:', match: 'prefix', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Keys of the decision model and its fallbacks, each sent by the daemon to the server it was given for alone.' },
  { key: 'speech.server.', match: 'prefix', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Keys of the speech servers the user runs, each sent by daemon mod-voice to the address it was given for alone.' },
  { key: 'cluster.worker.', match: 'prefix', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon cluster worker node authentication tokens and credentials managed by mod-cluster.' },
  { key: 'push.apns.', match: 'prefix', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon APNs signing keys and certificates for native iOS/macOS push notifications.' },
  { key: 'push.fcm.', match: 'prefix', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Daemon FCM service-account credentials for native Android push notifications.' },
  { key: 'mcp.', match: 'prefix', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'MCP server headers/env credentials are stored and resolved by the daemon.' },
  { key: 'acp.agent.', match: 'prefix', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Values for the variables of one ACP agent, given to that agent alone when the daemon starts it.' },
  { key: 'drivers.account.', match: 'prefix', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Keys, passwords and variables of one account of an outside program, given to that program alone when the daemon starts it.' },
  { key: 'GOODVIBES_MCP_OAUTH_', match: 'prefix', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'MCP OAuth 2.1 access and rotating refresh tokens are stored and refreshed by the daemon.' },
  { key: 'payments.card.', match: 'prefix', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Encrypted payment card material used exclusively by isolated checkout autofill in mod-payments.' },
  { key: 'email.account.', match: 'prefix', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Encrypted per-account IMAP/SMTP/OAuth email credentials managed by mod-email.' },
  { key: 'calendar.account.', match: 'prefix', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Encrypted per-account Google/Graph/CalDAV calendar credentials managed by mod-calendar.' },
  { key: 'calendar.subscription.', match: 'prefix', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Encrypted external ICS subscription feed URLs managed by mod-calendar.' },
  { key: 'channels.target.', match: 'prefix', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Encrypted Slack/Discord/ntfy/webhook channel target URLs managed by mod-channels.' },
  { key: 'host.', match: 'prefix', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Keys of the other computers in the list of hosts, each sent to the address it was given for alone; never one to fill into a web page.' },
  { key: 'hooks.url.', match: 'prefix', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Encrypted HTTP lifecycle hook URLs (may carry query tokens) managed by mod-hooks.' },
  { key: 'OTEL_EXPORTER_OTLP_AUTH_HEADER', match: 'exact', scope: 'daemon-needed', why: 'Live OTLP telemetry exporter in mod-observe sends this Authorization header to the configured OTLP collector.' },
];

/**
 * Daemon-internal vault key prefixes written via helper functions or consulted as
 * read-only fallback aliases (e.g. outbound peer daemon bearer tokens), and keys that
 * an earlier version has stored and nothing reads any more.
 * Always classified `daemon-needed` (case-insensitively) so they can never be
 * downgraded to `surface-local`.
 */
export const INTERNAL_RESERVED_CREDENTIAL_PREFIXES: readonly CredentialScopeDeclaration[] = [
  { key: 'peer.', match: 'prefix', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Outbound peer daemon bearer tokens stored and resolved server-side by the daemon.' },
  { key: 'peers.', match: 'prefix', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Outbound peer daemon bearer tokens (alternate peers.* prefix) resolved server-side by the daemon.' },
  { key: 'peer_link.', match: 'prefix', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Outbound peer daemon bearer tokens (alternate peer_link.* prefix) resolved server-side by the daemon.' },
  { key: 'provider.pool.', match: 'prefix', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Keys that 4.4 kept for a provider beside its own; those of a provider that is not there now are still stored.' },
  { key: 'BITBUCKET_WEBHOOK_SECRET', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Could be saved up to 4.7.1, for messages from Bitbucket, and is still stored then.' },
  { key: 'AZURE_DEVOPS_WEBHOOK_SECRET', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Could be saved up to 4.7.1, for messages from Azure DevOps, and is still stored then.' },
  { key: 'TEAMS_WEBHOOK_SECRET', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Could be saved up to 4.7.1, for messages from Microsoft Teams, and is still stored then.' },
  { key: 'MATTERMOST_WEBHOOK_SECRET', match: 'exact', scope: 'daemon-needed', blockInternalSecretRef: true, why: 'Could be saved up to 4.7.1, for messages from Mattermost, and is still stored then.' },
];

const INTERNAL_SECRET_REF_BLOCKED_PREFIXES: readonly string[] = [
  'payments.',
  'peer.',
  'peers.',
  'peer_link.',
  'push.',
  'cluster.',
  'remote.relay.',
  'oidc.',
  'provider.pool.',
  'provider.connection.',
  'speech.server.',
  'decision.key:',
  'email.account.',
  'calendar.account.',
  'calendar.subscription.',
  'channels.',
  'mcp.',
  'hooks.url.',
  'host.',
  'cloudflare.',
  'goodvibes_cloudflare_',
  'goodvibes_relay_',
  'goodvibes_cluster_',
  'goodvibes_mcp_oauth_',
  'op_session_',
];

const INTERNAL_SECRET_REF_BLOCKED_EXACT: ReadonlySet<string> = new Set([
  'goodvibes_daemon_token',
  'goodvibes_control_token',
  'goodvibes_relay_identity',
  'goodvibes_cluster_group_material',
  'op_connect_token',
]);

/**
 * Single-source check for whether a vault key is blocked from `secret://` /
 * `goodvibes://secrets/` indirection. Combines explicit `blockInternalSecretRef`
 * declarations in `CREDENTIAL_SCOPE_DECLARATIONS` / `INTERNAL_RESERVED_CREDENTIAL_PREFIXES`
 * with structural guards for daemon control, webhook/signing secrets, OIDC, push,
 * cluster, payment, and provider-pool keys so newly added secrets cannot drift open.
 */
export function isBlockedInternalSecretRefKey(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed) return true;
  const decl = classifyCredentialScope(trimmed);
  if (decl?.blockInternalSecretRef === true) return true;
  const lower = trimmed.toLowerCase();
  if (INTERNAL_SECRET_REF_BLOCKED_EXACT.has(lower)) return true;
  if (INTERNAL_SECRET_REF_BLOCKED_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    return true;
  }
  if (
    lower.endsWith('_webhook_secret')
    || lower.endsWith('.webhooksecret')
    || lower.endsWith('_signing_secret')
    || lower.endsWith('.signingsecret')
  ) {
    return true;
  }
  return false;
}

/** What the name of a key ends with where each server can have one of its own: `<name>:<serverKeyPart(address)>`. */
export function serverKeyPart(address: string): string {
  const { protocol, hostname, port } = new URL(address);
  const part = `${hostname.replace(/[[\]]/g, '')}:${port || (protocol === 'https:' ? '443' : '80')}`;
  // The name of a stored key has at most 128 characters, and not every one a server may have.
  return /^[A-Za-z0-9._:-]{1,43}$/.test(part) ? part : createHash('sha256').update(part).digest('hex').slice(0, 43);
}

export function classifyCredentialScope(key: string): CredentialScopeDeclaration | undefined {
  const lower = key.toLowerCase();
  for (const decl of CREDENTIAL_SCOPE_DECLARATIONS) {
    const declLower = decl.key.toLowerCase();
    if (decl.match === 'exact' && lower === declLower) return decl;
    if (decl.match === 'prefix' && lower.startsWith(declLower)) return decl;
  }
  for (const decl of INTERNAL_RESERVED_CREDENTIAL_PREFIXES) {
    const declLower = decl.key.toLowerCase();
    if (decl.match === 'prefix' && lower.startsWith(declLower)) return decl;
    if (decl.match === 'exact' && lower === declLower) return decl;
  }
  return undefined;
}

/** Whether GoodVibes itself uses the key stored under this name. What is open beside a key is none. */
export function isKeyOfDaemon(name: string): boolean {
  const decl = classifyCredentialScope(name);
  return decl?.scope === 'daemon-needed' && !decl.isOpen;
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
