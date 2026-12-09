# Providers

Provider integrations are runtime capabilities. The platform keeps provider support
available while avoiding provider-heavy imports from client-safe entrypoints:
provider-specific SDKs and native/runtime-only dependencies live behind
runtime-heavy entrypoints or dynamic imports.

This page is the entry point for the provider surfaces. It distinguishes
provider registry metadata, model-catalog discovery, credentials and secret
references, daemon/runtime provider execution, and client calls that only
inspect or select provider state.

## Surfaces

- **Registry and catalog metadata.** Built-in providers, their brand labels, and
  the environment variables that configure them are declared in the platform provider
  registry and catalog. `inferFallbackContextWindow` and
  `FALLBACK_CONTEXT_WINDOW` (a family-aware, pre-catalog context-window
  fallback) are exported from `@goodvibes/engine/platform/platform/providers`.
- **Model and selection API.** `GET /api/models`, `GET` or `PATCH`
  `/api/models/current`, and the `providers`-domain SSE events. See
  [Provider and model API reference](./provider-model-api.md).
- **Batch execution.** Opt-in, asynchronous provider Batch API queuing through
  the daemon. See [Daemon batch processing](./daemon-batch-processing.md).
- **Daemon embedding.** Hosting provider-backed daemon routes in another server
  process. See [Daemon embedding](./daemon-embedding.md).

Client integrations should only inspect or select provider state through the
model/selection API. Provider execution, live turns and batch jobs, is a
daemon/runtime concern.

## Default provider catalog

The values below are stable: provider ids, brand labels, and the environment
variables that configure each provider. Model ids are intentionally omitted
because they version frequently. Call `GET /api/models` for the live set of
models and `registryKey` values.

Labels come from a curated brand-label map keyed by provider id, with two
fallbacks: a label declared by the provider's own compat-catalog entry, and
finally the provider id itself with its first letter capitalized. Env vars
come from the built-in provider env-key map. A provider is reported as
`configured` when any of its environment variables is set, or when
credentials are supplied through the `SecretsManager` or an OAuth/subscription
route. A Bedrock provider counts as
configured only with a bearer token, a complete access-key pair or a profile:
`AWS_ACCESS_KEY_ID` alone does not configure it.

| Provider id | Label | Primary env var(s) |
|-------------|-------|--------------------|
| `openai` | OpenAI | `OPENAI_API_KEY` (or `OPENAI_KEY`); a ChatGPT subscription sign-in is the other way in, used first when it is set up |
| `anthropic` | Anthropic | `ANTHROPIC_API_KEY` (or `CLAUDE_API_KEY`) |
| `gemini` | Gemini | `GEMINI_API_KEY` (or `GOOGLE_API_KEY`, `GOOGLE_GEMINI_API_KEY`) |
| `inceptionlabs` | Inception Labs | `INCEPTION_API_KEY` |
| `openrouter` | (title-cased id; not in the curated label map) | `OPENROUTER_API_KEY` |
| `aihubmix` | (title-cased id; not in the curated label map) | `AIHUBMIX_API_KEY` |
| `groq` | Groq | `GROQ_API_KEY` |
| `cerebras` | Cerebras | `CEREBRAS_API_KEY` |
| `mistral` | Mistral | `MISTRAL_API_KEY` |
| `ollama-cloud` | Ollama Cloud | `OLLAMA_CLOUD_API_KEY` (or `OLLAMA_API_KEY`) |
| `huggingface` | Hugging Face | `HF_API_KEY` (or `HUGGINGFACE_API_KEY`, `HF_TOKEN`, `HUGGING_FACE_HUB_TOKEN`) |
| `nvidia` | NVIDIA | `NVIDIA_API_KEY` (or `NIM_API_KEY`) |
| `llm7` | LLM7 | `LLM7_API_KEY` |
| `perplexity` | Perplexity | `PERPLEXITY_API_KEY` |
| `deepgram` | Deepgram | `DEEPGRAM_API_KEY` |
| `elevenlabs` | ElevenLabs | `ELEVENLABS_API_KEY` (or `XI_API_KEY`) |
| `amazon-bedrock` | Amazon Bedrock | `AWS_BEARER_TOKEN_BEDROCK` (or `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY`, or `AWS_PROFILE`). Only the bearer token can be kept as a secret; the key pair and profile are read from the environment. |
| `amazon-bedrock-mantle` | Amazon Bedrock (Mantle) | `AWS_BEARER_TOKEN_BEDROCK` (or `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY`, or `AWS_PROFILE`). Only the bearer token can be kept as a secret; the key pair and profile are read from the environment. |
| `anthropic-vertex` | Anthropic (Vertex) | `GOOGLE_APPLICATION_CREDENTIALS`, `ANTHROPIC_VERTEX_PROJECT_ID` (or `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_PROJECT_ID`) |
| `github-copilot` | GitHub Copilot | `COPILOT_GITHUB_TOKEN` (a repository token in `GH_TOKEN` or `GITHUB_TOKEN` is never used) |
| `byteplus` | BytePlus | `BYTEPLUS_API_KEY` |
| `fal` | fal.ai | `FAL_KEY` (or `FAL_API_KEY`) |
| `comfy` | ComfyUI | `COMFY_API_KEY` |
| `runway` | Runway | `RUNWAYML_API_SECRET` (or `RUNWAY_API_KEY`) |
| `alibaba` | Alibaba Cloud | `MODELSTUDIO_API_KEY` (or `DASHSCOPE_API_KEY`, `QWEN_API_KEY`) |
| `vydra` | Vydra | `VYDRA_API_KEY` |

GitHub Copilot exchanges a session from the configured GitHub credential when
its provider starts or observes a different credential. Concurrent chat and
model discovery share that exchange, and later calls reuse the live session
until its renewal margin. Switching accounts retires the previous session and
its discovered model metadata; pending requests keep their original account
and cannot switch credentials halfway through a call. A newly selected account
refreshes its own live model list before reusing the model-list cache.
A GitHub sign-in token the exchange refuses (such as the GitHub CLI's `gho_`
token) is used directly: GoodVibes reads the account's Copilot API host from
GitHub and sends the token only to that `githubcopilot.com` host.

Sessions are held in the provider's memory. Restarting exchanges a fresh session
with GitHub. On first use, earlier token-cache files are replaced with a marker
containing no bearer or source-credential digest; malformed files retain the
existing quarantine diagnostic. The GitHub credential remains configured through
the normal environment/secret setup described above.


`openrouter` and `aihubmix` are registered the same way as every other row
above (a built-in entry with a fixed base URL; its model list is its own
listing, else its last listing on disk, else the pinned model catalog's rows
for it, and its default model resolves programmatically from `models.dev`
benchmarks), but neither has an entry in the curated brand-label map, so
`GET /api/models` reports them with the id's default capitalization rather than
a designed brand label. This is current behavior, not a documentation
simplification.

## Programmatic provider default models

Built-in providers do **not** hardcode default model IDs. Instead, every
provider's default model is computed programmatically by
`resolveProviderDefaultModel` and updates automatically whenever the
`models.dev` catalog or a provider's live model listing refreshes:

1. **Benchmark ranking from `models.dev`.** When the `models.dev` snapshot is
   parsed, each model's `[[benchmarks]]` entries are normalized across shared
   benchmarks into a `[0, 1]` `benchmarkScore` (Bayesian-damped so a single
   niche leaderboard cannot outrank a model proven across many benchmarks). The
   provider's highest benchmark-ranked text/chat model becomes its default.
2. **Live discovery constraint.** Once a provider has returned its own live
   model list (or when a custom/local server declares its models), ranking is
   restricted to models that endpoint actually offers.
3. **Unbenchmarked fallback.** If none of a provider's models carry
   `models.dev` benchmark entries, selection prefers tool-calling text models
   ordered by newest `releaseDate`, then the provider's live list order.
4. **Honest absence.** Before either `models.dev` or live discovery lists any
   models for a provider (for example an unstarted local gateway), `defaultModel`
   is omitted from runtime metadata and a chat call without an explicit `model`
   fails with a clear configuration error rather than guessing a stale model ID.

Many additional OpenAI-compatible providers ship through the built-in compat
catalog (for example `stepfun`, `together`, `deepseek`, `fireworks`,
`moonshot`, `qwen`, `xai`, and `venice`, plus `minimax`, `qianfan`, `sglang`,
`volcengine`, `xiaomi`, `zai`, `microsoft-foundry`, `cloudflare-ai-gateway`,
`vercel-ai-gateway`, `litellm`, and `copilot-proxy`); their ids, labels, and
env vars are likewise reported by `GET /api/models`. The `synthetic` provider
is local and needs no API key. A few native voice and media providers (such
as the `microsoft` voice provider) are also enumerated by the same endpoint.
Treat `GET /api/models` as the authoritative, live source.

## Model pricing

Every (provider, model) pair resolves through ONE pricing resolver
(`ProviderRegistry.resolveModelPricing`), with this precedence:

1. **Your manual price.** The `pricing.modelPrices` config key, keyed
   `provider:model`, rates in USD per 1M tokens
   (`{ input, output, cacheRead?, cacheWrite? }`). Always wins when present
   (negotiated or self-hosted rates outrank every catalog) and applies live.
   No restart.
2. **Registration-supplied price.** A custom provider/model file may carry an
   optional `pricing` block per model. Omitting it means the price is UNKNOWN
   (not free).
3. **The provider's own machine-readable pricing.** OpenRouter, aihubmix, and
   the Vercel AI gateway serve rates in their /models payloads, fetched on the
   same 24h TTL discipline as model lists, cache read/write rates included,
   and stamped with the fetch date. A failed refresh degrades to the cached
   rates with their date, never to zero.
4. **The models.dev catalog entry** for that exact provider+model, dated.
5. **Honest UNKNOWN.** A distinct state. Unpriced usage is reported as
   unpriced ("N tokens unpriced"), never as $0. Subscription surfaces resolve
   as `subscription` with no fake per-token price.

The resolved price carries its source (`'user' | 'provider' | 'catalog'` with
an as-of date, or `unknown`/`subscription`), so surfaces can render "your
price" vs "catalog price, as of <date>". Cost actuals (`costUsdCents` +
`costSource` on `LLM_RESPONSE_RECEIVED`), the cost-attribution verbs, and
orchestration dollar budgets all compute from this same resolver.

## Subagent model pool cost caps and prompt-cache warming

- **Model pool cost caps (`agents.modelPool`):** `agents.modelPool` accepts
  optional `maxCostUsdPerMTok` (input) and `maxOutputCostUsdPerMTok` (output)
  ceilings on the pool and on individual entries. Both fail closed on unknown or
  non-finite pricing until rates are provided (for example via
  `pricing.modelPrices`).
- **EV-gated prompt-cache warming (`provider.promptCacheWarming.*`):** disabled
  by default (`provider.promptCacheWarming.enabled: false`). When enabled, sends
  minimal 1-token keepalive pings using the byte-identical static system prompt
  only when expected cache savings exceed keepalive cost, bounded by
  `provider.promptCacheWarming.intervalMinutes` (default `4`, 1–15 min),
  `provider.promptCacheWarming.maxIdleWindowMinutes` (default `15`, hard max
  `30` min), `behavior.budgetAlertUsd`, consecutive miss-streak auto-disable,
  and Anthropic `budget_tokens` replayability checks.

## Native CLI harness hosting (`provider.harnesses`)

GoodVibes Native (`'native'`) is always the default for interactive sessions,
fleet subagents, and contract workers. To run multiple vendor subscriptions
concurrently in the same workspace or fleet — for example OpenAI models in
GoodVibes Native, Claude models in Claude Code CLI, and Gemini models in
Antigravity — map each provider in `provider.harnesses` (such as
`{ openai: 'native', anthropic: 'claude-code', google: 'antigravity' }`).
Supported locally installed CLI harnesses use the user's own sign-in directly
without API-key SDK wrappers: `claude-code` (direct `claude` CLI NDJSON stdio
with `--permission-prompt-tool stdio`, never `--bare`, with `ANTHROPIC_API_KEY`
stripped so subscription auth is used), `codex` (`codex app-server`),
`antigravity` (`agy acp`), `opencode` (managed loopback `opencode serve` with
`opencode acp` fallback), and generic `acp` CLIs. Cross-provider routing is
refused (`claude-code` only accepts Anthropic models, `codex` only accepts
OpenAI models, `antigravity` only accepts Google/Gemini models) so vendor
subscriptions are never cross-routed. Harness adapters never harvest vendor
credentials or MITM traffic, expose `harnesses.list` and `harnesses.select` on
the daemon, and bridge approvals into GoodVibes's `PermissionManager` /
`ApprovalBroker`.

## Which model answered (response identity)

A chat response may carry `responseIdentity`, which says what was asked for and
what the provider reported about who answered. Gemini fills it for every
successful request; other providers may leave it out. It is for diagnosis: it
does not decide routing or policy and does not prove which host served a call.

- `requested` holds the provider, adapter kind and model of the actual request,
  as asked for (not a claim about which model served it). A synthetic model
  passes its backend's identity through unchanged.
- `modelVersion` and `responseId` are each `missing`, `observed` with a
  `value`, or `rejected` with the reason `invalid` and/or `conflicting`, and are
  labelled `source: 'provider-reported'`. A missing model version is never
  filled in from the request, and a response id alone says nothing about the
  model.
- An accepted value is 1 to 512 printable ASCII characters with no spaces,
  kept exactly as sent. Every streamed chunk is read; the same value repeated is
  fine, two different values mark the field `conflicting`, and a later value
  never repairs a rejected field.
- `hasUnparsedDataChunks` is true when a streamed chunk could not be parsed: the
  observed fields still stand, but whether they held across the gap is unknown.
- Each retry starts a fresh identity; it changes nothing about the content,
  usage, retries or model choice.

## Related

- [Provider & Model API Reference](./provider-model-api.md)
- [Daemon Batch Processing](./daemon-batch-processing.md)
- [Daemon Embedding](./daemon-embedding.md)
