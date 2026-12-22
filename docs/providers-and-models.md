# Providers, Models & Subscriptions

GoodVibes v4.2.3 supports **54 built-in native providers**, custom user-defined providers (`~/.goodvibes/v4/providers.json`), live model catalog discovery, local loopback runtimes, **same-tier multi-provider synthetic failover pools**, native subscription OAuth, and **6 additional drivers** behind one unified `AgentDriver` interface (7 drivers total).

---

## Live Model Catalog & Provider-First `/model` Picker

`ModelCatalogService` (`packages/driver-native/src/model-catalog-service.ts`) keeps the catalog current automatically:

1. **`models.dev` live sync**: Fetches `https://models.dev/api.json` with a 24-hour TTL, `ETag` / `304 Not Modified` revalidation, and an atomic disk cache at `~/.goodvibes/v4/cache/model-catalog.json`.
2. **Parallel live `/models` discovery**: Queries configured providers (OpenAI-compatible `/models`, Anthropic `/v1/models`, Gemini `/v1beta/models`, OpenAI Codex `/codex/models`, AWS Bedrock, Google Vertex AI) and caches per-provider results under `~/.goodvibes/v4/cache/provider-models/`.
3. **Local loopback runtime probing**: Discovers running local models on **Ollama** (`127.0.0.1:11434`), **LM Studio** (`127.0.0.1:1234`), **llama.cpp** (`127.0.0.1:8080`), **vLLM** (`127.0.0.1:8000`), and **SGLang** (`127.0.0.1:30000`) (`free` / local tier — never misclassified as paid subscriptions).
4. **On-demand refresh**: Press `Ctrl+R` inside `/model` or `/providers`, or click **Refresh** in WebUI / Desktop.

### Custom Providers (`~/.goodvibes/v4/providers.json`)

Add private gateways, self-hosted inference servers, or OpenAI/Anthropic/Gemini-compatible endpoints in `~/.goodvibes/v4/providers.json` (JSON array or `{ "providers": [...] }`):

```json
{
  "providers": [
    {
      "id": "my-gateway",
      "displayName": "Internal Model Gateway",
      "protocol": "openai",
      "baseUrl": "https://models.example.internal/v1",
      "apiKeyEnv": "MY_GATEWAY_API_KEY",
      "defaultModels": ["my-gateway/coder-large"]
    }
  ]
}
```

- Supported `protocol` values: `"openai"` (default), `"anthropic"`, or `"gemini"`.
- Set `"localOnly": true` for loopback-only servers.
- Custom provider IDs must not collide with built-in provider IDs, the reserved `multi` prefix, or contain `/`, `:`, or whitespace. All base URLs pass canonical service-URL SSRF validation.

### Provider-First Navigation & Separated Search

Opening `/model` shows the **Provider List** first (`Multi-Provider Synthetic`, configured providers, and catalog providers):

- Press `Enter` on a provider to browse its models (`Esc` or `←` steps back to the provider list).
- Start typing at any time to search globally with **strict visual separation**:
  1. **`✦ providers`** — matched strictly on provider ID and display name (so searching `open` lists `openai`, `openai-codex`, `opencode-go`, `opencode-zen`, `openrouter` without noise from nested model paths).
  2. **`✦ multi-provider synthetic`** — matching `multi/<slug>` failover pools.
  3. **`✦ models`** — matched strictly on the bare model name (never provider or upstream vendor prefixes).

---

## Same-Tier Multi-Provider Synthetic Failover (`multi/<slug>`)

When the same canonical model is available from **two or more providers in the same billing tier** (`free`, `paid`, or `subscription`), GoodVibes automatically synthesizes a failover pool named `multi/<slug>` (for example, `multi/gpt-oss-120b` across configured free backends):

- **Strict billing-tier isolation**: A `free` synthetic pool **never** fails over onto a `paid` backend, and `subscription` pools stay within `subscription` backends.
- **Executable in `NativeAgentDriver`**: Selecting a `multi/<slug>` model automatically expands into ordered configured backends and fails over cleanly on rate limits (`429`) or provider outages (`5xx`).
- Pools show live readiness counts (`ready/total providers`) inside `/model`.

---

## Subscription OAuth Sign-In

Run `/login` or `/providers` (or open **Settings → Providers** in WebUI/Desktop) to connect subscription accounts directly:

| Subscription Provider | Auth Flow | Storage |
| --- | --- | --- |
| **OpenAI ChatGPT / Codex (`openai-codex`)** | OAuth 2.0 PKCE S256 with automatic dual-stack (`127.0.0.1:1455` + `[::1]:1455`) browser callback at `http://localhost:1455/auth/callback` plus inline callback URL/code paste fallback | Encrypted `OPENAI_CODEX_ACCESS_TOKEN` & `OPENAI_CODEX_REFRESH_TOKEN` with silent refresh |
| **GitHub Copilot (`github-copilot`)** | OAuth Device Code flow with live background polling and multi-domain session exchange (`github.com` and GitHub Enterprise) | Encrypted `GITHUB_COPILOT_TOKEN` |
| **Claude Pro / Max (`claude-code`)** | Delegated Claude Code CLI harness OAuth flow | Managed via `driver-claude-code` |

Use `Ctrl+Y` during an active OAuth flow in the TUI to copy the sign-in URL or device code, and `Ctrl+X` to sign out and delete stored tokens.

---

## Default Model & Driver Persistence

Selecting a model or driver in **any** surface — TUI `/model`, `/driver`, `Model Workspace`, `Drivers & Harnesses`, `Settings`, `Onboarding`, inline CLI pickers, WebUI `ModelPicker`, or `goodvibes providers use <model>` — updates the active session **and** persists `model.default` / `drivers.default` in SQLite:

- New sessions (`/new`, fresh `goodvibes` launch, WebUI New Chat, `goodvibes run`) inherit `model.default` and `drivers.default` automatically.
- Explicit `--model <id>` or `--driver <id>` CLI flags override a single invocation without overwriting your saved defaults.
- Reset to automatic selection anytime with `/model default`.

---

## Streaming Resilience Across All 4 Native Wire Protocols

All four native streaming adapters (`openai`, `openai-responses`, `anthropic`, `google`) use `classifyResponseStream` to inspect `Content-Type` case-insensitively and peek leading bytes without full-body buffering. Backends or proxies that return SSE frames (`event:` / `data:`) with missing or mismatched `Content-Type` headers (including `chatgpt.com/backend-api/codex/responses`) stream live without JSON parse failures.

---

## Unified `AgentDriver` Harnesses & Concurrent Routing

GoodVibes supports **7 drivers** behind one `AgentDriver` contract:

| Driver ID | Role |
| --- | --- |
| `native` | GoodVibes Native engine (default for all unmapped providers; supports all 54 built-in + custom providers) |
| `claude-code` | Sandboxed Claude Code CLI harness |
| `codex` | Sandboxed OpenAI Codex CLI harness |
| `opencode` | Sandboxed OpenCode CLI harness |
| `muse` | Sandboxed Muse CLI harness |
| `acp` | Bidirectional ACP (Agent Client Protocol) JSON-RPC 2.0 driver |
| `antigravity` | Built behind `AgentDriver` and unit-tested against local stubs only; **live and E2E execution paused** pending Google Terms of Service and Acceptable Use Policy clarification |

Per-provider routing (`drivers.providers` / `drivers.setProvider`) lets you route e.g. `anthropic` to `claude-code` and `openai` to `codex` concurrently while strictly blocking cross-vendor account-ban routing (such as sending Anthropic models through a Codex harness).
