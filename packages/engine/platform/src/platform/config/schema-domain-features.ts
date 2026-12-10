/**
 * schema-domain-features.ts, config domains for runtime features whose
 * meaningful tuning knobs were previously constructor- or tool-call-only:
 * fetch sanitization, the token audit, integration delivery, policy bundles,
 * and agent context/injection tuning. Defaults equal the values those features
 * hardcoded before promotion, so a fresh config reproduces prior behaviour;
 * constructor/per-call params still override.
 *
 * These five sections are top-level config domains: GoodVibesConfig
 * (schema-types.ts) imports their interfaces, and their keys and value types
 * are read off those interfaces.
 */
import type { ConfigSettingRow } from './schema-types.js';
import { intRange, numRange } from './schema-shared.js';
import {
  DEFAULT_AGENT_MODEL_POOL_SETTINGS,
  validAgentModelPoolSettings,
  type AgentModelPoolSettings,
} from './agent-model-pool-settings.js';

/** Fetch tool: response-sanitization mode, trust-tier host defaults, localhost approval. */
export interface FetchConfig {
  /** Default sanitize mode applied when a fetch call omits sanitize_mode. */
  sanitizeMode: 'none' | 'safe-text' | 'strict';
  /** Comma-separated trusted hosts (sanitize relaxed); the only source of trust, a call cannot add to it. */
  trustedHosts: string;
  /** Comma-separated default blocked hosts (always refused); per-call blocked_hosts still adds. */
  blockedHosts: string;
  /**
   * Allow fetches to localhost/loopback dev servers. Saved in the user's own
   * settings by the localhost fetch approval (a project file cannot set it);
   * private-IP and cloud-metadata blocking is unaffected.
   */
  allowLocalhost: boolean;
  /**
   * Comma-separated private-network hosts (LAN devices, containers, VPN peers)
   * the fetch tool may reach when a call writes them. Owner-only; never a
   * redirect target; metadata and link-local addresses stay refused.
   */
  allowedPrivateHosts: string;
}

/** Web search tool: provider selection, failover chain, and exact/semantic + peer cache. */
export interface WebSearchConfig {
  /** A registered provider id, or `auto`: the first configured provider, else the keyless built-in. */
  defaultProvider: string;
  /** Comma-separated fallback provider ids tried in order when the chosen provider fails or rate-limits. Empty uses auto order. */
  fallbackProviders: string;
  cache: {
    /** Cache normalized web search responses and public evidence fetches on the daemon. */
    enabled: boolean;
    /** Base TTL in seconds for general web search results (day/week ranges are automatically capped shorter). */
    ttlSeconds: number;
    /** TTL in seconds for cached public evidence page fetches attached to search results. */
    evidenceTtlSeconds: number;
    /** Match semantically similar queries via embeddings when a neural embedding provider is configured. */
    semanticEnabled: boolean;
    /** Minimum cosine similarity (0.5–0.999) required for a semantic cache hit. */
    semanticThreshold: number;
    /** Query healthy LAN cluster peer daemons on a local cache miss before calling external search providers. */
    shareWithPeers: boolean;
  };
}

/** API token audit: enablement, rotation cadence / warning window / managed enforcement. */
export interface SecurityConfig {
  tokenAudit: {
    enabled: boolean;
    rotationCadenceDays: number;
    rotationWarningDays: number;
    managed: boolean;
  };
}

/** Channel integrations: route binding, delivery tracking, retry / dead-letter / SLO defaults. */
export interface IntegrationsConfig {
  /** Durable binding/resolution of external conversation routes and reply targets. */
  routeBinding: boolean;
  /** First-class delivery tracking: retries, dead letters, per-surface outcomes. */
  deliveryTracking: boolean;
  delivery: {
    maxRetries: number;
    initialDelayMs: number;
    maxDelayMs: number;
    maxDlqSize: number;
    sloEnforced: boolean;
  };
}

/** Policy bundles: registry enablement, signature requirement, bundle source + path. */
export interface PolicyConfig {
  /** Versioned policy bundle registry with promote/rollback and the /security policy actions. */
  registryEnabled: boolean;
  /** Reject policy bundles with invalid or missing HMAC signatures in managed mode (restart to apply). */
  requireSignedBundles: boolean;
  bundleSource: 'none' | 'file';
  bundlePath: string;
}

export type AgentWorkerHarnessSetting =
  | 'inherit'
  | 'native'
  | 'claude-code'
  | 'codex'
  | 'antigravity'
  | 'muse'
  | 'opencode'
  | 'acp';

/** Passive-injection and context-window tuning for the agent orchestrator. */
export interface AgentsConfig {
  passiveInjection: {
    /** Per-turn re-retrieval of project-memory knowledge against the evolving conversation. */
    knowledge: boolean;
    /** Additionally inject similarity-ranked source-code chunks (opt-in; higher-variance signal). */
    code: boolean;
    budgetTokens: number;
    relevanceFloor: number;
    codeLimit: number;
  };
  /** Estimate token usage before each provider call and compact past the threshold. */
  contextWindowGuard: boolean;
  contextCompactThreshold: number;
  /** Default per-agent turn budget (hard cap on turns before a run is a max-turns failure). */
  maxTurns: number;
  /** Upper bound a per-spawn maxTurns override cannot exceed, the policy cap always wins. */
  maxTurnsCap: number;
  /** Which harness runs fleet subagents and contract units ('inherit' follows provider.harness). */
  harness: AgentWorkerHarnessSetting;
  /** Owner-configured cross-provider subagent model pool with allowed effort levels. */
  modelPool?: AgentModelPoolSettings;
}


export const featureConfigDefaults: {
  fetch: FetchConfig;
  webSearch: WebSearchConfig;
  security: SecurityConfig;
  integrations: IntegrationsConfig;
  policy: PolicyConfig;
  agents: AgentsConfig;
} = {
  fetch: {
    sanitizeMode: 'safe-text',
    trustedHosts: '',
    blockedHosts: '',
    allowLocalhost: false,
    allowedPrivateHosts: '',
  },
  webSearch: {
    defaultProvider: 'auto',
    fallbackProviders: '',
    cache: {
      enabled: true,
      ttlSeconds: 3600,
      evidenceTtlSeconds: 21600,
      semanticEnabled: true,
      semanticThreshold: 0.92,
      shareWithPeers: true,
    },
  },
  security: {
    tokenAudit: {
      enabled: true,
      rotationCadenceDays: 90,
      rotationWarningDays: 14,
      managed: false,
    },
  },
  integrations: {
    routeBinding: true,
    deliveryTracking: true,
    delivery: {
      maxRetries: 3,
      initialDelayMs: 1_000,
      maxDelayMs: 30_000,
      maxDlqSize: 500,
      sloEnforced: true,
    },
  },
  policy: {
    registryEnabled: false,
    requireSignedBundles: false,
    bundleSource: 'none',
    bundlePath: '',
  },
  agents: {
    passiveInjection: {
      knowledge: true,
      code: false,
      budgetTokens: 800,
      relevanceFloor: 95,
      codeLimit: 3,
    },
    contextWindowGuard: true,
    contextCompactThreshold: 0.85,
    maxTurns: 0,
    maxTurnsCap: 0,
    harness: 'inherit',
    modelPool: DEFAULT_AGENT_MODEL_POOL_SETTINGS,
  },
};

export const featureConfigSettings: ConfigSettingRow[] = [
  {
    key: 'fetch.sanitizeMode',
    label: 'Clean up fetched pages',
    appliesWhen: 'now',
    type: 'enum',
    description:
      'Default response sanitization mode applied by the fetch tool when the per-call sanitize_mode is omitted: none (no content sanitization), safe-text (strip active/script content, default), or strict (aggressive text-only reduction). A per-call sanitize_mode always overrides this default. Private-IP and cloud-metadata host blocking applies regardless of mode.',
    enumValues: ['none', 'safe-text', 'strict'],
  },
  {
    key: 'fetch.allowLocalhost',
    label: 'Let fetch reach servers on this computer',
    type: 'boolean',
    description:
      'Allow the fetch tool to reach localhost/loopback dev servers (e.g. http://localhost:3000) in every project. Set by approving the localhost fetch ask and saved in your own settings, so it never re-asks; a project settings file cannot turn it on. Private-IP blocking is governed by fetch.allowedPrivateHosts; cloud-metadata blocking is absolute.',
  },
  {
    key: 'fetch.allowedPrivateHosts',
    label: 'Machines on your network fetch may reach',
    type: 'string',
    description:
      'Comma-separated private-network hosts the fetch tool and the browser may reach: a LAN device (192.168.1.20), a container (172.17.0.2), a VPN peer (100.101.102.103), or a name that resolves to one (nas.lan). Patterns match as in fetch.trustedHosts. For the fetch tool it applies only to the host a call writes, never to a redirect target; the browser holds every request a page makes (navigation, redirect, frame, subresource, WebSocket) to it, and asks the owner before opening any other private or loopback address for a page. Cloud-metadata, link-local, loopback (see fetch.allowLocalhost) and other reserved addresses stay refused. A call in YOLO mode, or one the owner admitted, may also reach a private address written as an IP without this list. Your own settings only: a project settings file cannot set it.',
  },
  {
    key: 'fetch.trustedHosts',
    label: 'Websites fetch trusts',
    type: 'string',
    description:
      'Comma-separated trusted hosts for fetch sanitization/trust-tier classification (e.g. docs.example.com, *.internal.example.com). Trusted hosts relax sanitization. This list is the only source of trust: a fetch call cannot add to it. Empty means no host is trusted. In a pattern * matches one name label and ** matches across dots; an entry that is only * or ** matches every host. Hosts are compared lower-case, without a trailing dot, in their ASCII (punycode) form.',
  },
  {
    key: 'fetch.blockedHosts',
    label: 'Websites fetch refuses',
    type: 'string',
    description:
      'Comma-separated default blocked hosts for fetch trust-tier classification. Blocked hosts are always refused regardless of sanitize mode or permission mode. Per-call blocked_hosts are added on top of this default. Patterns match as in fetch.trustedHosts (* one label, ** across dots, * or ** alone every host), and a.example.com. is the same host as a.example.com. The built-in SSRF-risk block (private, link-local, metadata and other non-public addresses, and encoded IP forms) applies independently of this list, in every mode.',
  },
  {
    key: 'webSearch.defaultProvider', valueKind: 'request-target',
    label: 'Web search provider',
    appliesWhen: 'now',
    type: 'string',
    description:
      'The provider that answers a web search that names none: a registered provider id (duckduckgo, searxng, brave, exa, firecrawl, tavily, perplexity, or one a plugin adds). auto (the default) uses the first configured of searxng, brave, exa, firecrawl, tavily and perplexity, else duckduckgo, which needs no key. A provider named here that is not registered or has no credential falls back to the auto rule; a search that passes providerId uses that one.',
  },
  {
    key: 'webSearch.fallbackProviders',
    label: 'Web search fallback providers',
    appliesWhen: 'now',
    type: 'string',
    description:
      'Comma-separated ordered list of registered web search provider ids tried automatically if the primary provider fails, times out, or rate-limits (for example: brave, tavily, duckduckgo). Leave empty to automatically fall back through remaining configured providers and end with duckduckgo.',
  },
  {
    key: 'webSearch.cache.enabled',
    label: 'Cache web search results',
    appliesWhen: 'now',
    type: 'boolean',
    description:
      'Reuse recent normalized web search results and public evidence page fetches from the daemon cache before calling external search providers. Pass fresh: true on a web_search call to bypass the cache.',
  },
  {
    key: 'webSearch.cache.ttlSeconds',
    label: 'Web search cache lifetime (seconds)',
    appliesWhen: 'now',
    type: 'number',
    description:
      'How long general web search results stay reusable in the cache (default 3600 = 1 hour). Searches with timeRange "week" are capped at 30 minutes and "day" at 10 minutes (exact match only). 0 disables search caching.',
    ...intRange(0, 86400),
  },
  {
    key: 'webSearch.cache.evidenceTtlSeconds',
    label: 'Web search evidence cache lifetime (seconds)',
    appliesWhen: 'now',
    type: 'number',
    description:
      'How long fetched public page excerpts attached to web search results stay cached (default 21600 = 6 hours). Authenticated, private-host, and non-cacheable responses are never cached.',
    ...intRange(0, 86400),
  },
  {
    key: 'webSearch.cache.semanticEnabled',
    label: 'Match similar cached web searches by meaning',
    appliesWhen: 'now',
    type: 'boolean',
    description:
      'When an exact cached search misses and a neural embedding provider is configured (Ollama, OpenAI, Gemini, Mistral, or LM Studio), check for a semantically equivalent recent query via vector similarity. Ignored for day/week timeRange queries and never runs on the hashed fallback embedder.',
  },
  {
    key: 'webSearch.cache.semanticThreshold',
    label: 'Semantic search cache similarity threshold',
    appliesWhen: 'now',
    type: 'number',
    description:
      'Minimum cosine similarity (0.5 to 0.999, default 0.92) required to reuse a semantically similar cached web search result.',
    ...numRange(0.5, 0.999),
  },
  {
    key: 'webSearch.cache.shareWithPeers',
    label: 'Share cached web searches with cluster peers',
    appliesWhen: 'now',
    type: 'boolean',
    description:
      'When this daemon belongs to a LAN cluster group and misses its local search cache, ask live peer daemons over the signed cluster channel (250 ms budget) before calling an external search provider. Only public, unauthenticated search results are shared.',
  },
  {
    key: 'security.tokenAudit.enabled', valueKind: 'protection-switch',
    label: 'Check access tokens for broad access and age',
    appliesWhen: 'now',
    type: 'boolean',
    description:
      'Audit API tokens for minimum-scope violations and overdue rotation, surfacing age, scope, and rotation warnings in diagnostics with typed security events. Default on in advisory mode: tokens are reported, never blocked, unless security.tokenAudit.managed is also true.',
  },
  {
    key: 'security.tokenAudit.rotationCadenceDays',
    label: 'Replace access tokens every (days)',
    type: 'number',
    description:
      'Default rotation cadence (days) for the token audit: a token older than this is reported overdue. Per-policy rotationCadenceMs overrides this default. Only enforced (blocking) when security.tokenAudit.managed is also true.',
    ...intRange(1, 3650),
  },
  {
    key: 'security.tokenAudit.rotationWarningDays',
    label: 'Warn this many days before a token is due',
    type: 'number',
    description:
      'Default lead time (days) before the rotation-cadence due date at which a token is reported as a rotation warning. Per-policy rotationWarningThresholdMs overrides this default.',
    ...intRange(0, 3650),
  },
  {
    key: 'security.tokenAudit.managed', valueKind: 'protection-switch',
    label: 'Block tokens that fail the check',
    type: 'boolean',
    description:
      'When true (and security.tokenAudit.enabled is on), tokens with excess scopes or overdue rotation are BLOCKED from use rather than only reported. Default false = advisory reporting only.',
  },
  {
    key: 'integrations.routeBinding',
    label: 'Remember where to reply in each chat app',
    appliesWhen: 'now',
    type: 'boolean',
    description:
      'Durably bind and resolve external conversation routes, thread contexts, and reply targets across channel surfaces. Default on; it is inert until a channel surface is configured.',
  },
  {
    key: 'integrations.deliveryTracking',
    label: 'Track deliveries to chat apps',
    appliesWhen: 'now',
    type: 'boolean',
    description:
      'Track integration deliveries first-class: retries, dead letters, and per-surface delivery outcomes. Default on; it is inert until a channel surface is configured.',
  },
  {
    key: 'integrations.delivery.maxRetries',
    label: 'Retries for a failed delivery',
    type: 'number',
    description:
      'Maximum retry attempts for a retryable integration delivery (Slack/Discord/webhook) before it moves to the dead-letter queue. A per-queue maxRetries option overrides this default.',
    ...intRange(0, 100),
  },
  {
    key: 'integrations.delivery.initialDelayMs',
    label: 'First wait before retrying a delivery (ms)',
    type: 'number',
    description:
      'Initial exponential-backoff delay (ms) between integration delivery retries. Delay grows as initialDelayMs * 2^(attempt-1) with jitter, capped at integrations.delivery.maxDelayMs.',
    ...intRange(0, 60 * 60 * 1000),
  },
  {
    key: 'integrations.delivery.maxDelayMs',
    label: 'Longest wait between delivery retries (ms)',
    type: 'number',
    description: 'Upper cap (ms) on the exponential-backoff delay between integration delivery retries.',
    ...intRange(0, 24 * 60 * 60 * 1000),
  },
  {
    key: 'integrations.delivery.maxDlqSize',
    label: 'Failed deliveries kept',
    type: 'number',
    description:
      'Maximum entries retained in the integration delivery dead-letter queue; oldest entries are evicted first past this size.',
    ...intRange(1, 100_000),
  },
  {
    key: 'integrations.delivery.sloEnforced',
    label: 'Hold chat-app deliveries to their delivery targets',
    appliesWhen: 'restart',
    type: 'boolean',
    description:
      'Enforce delivery service-level objectives for channel integrations: failures are classified retryable/terminal, retried with exponential backoff, and dead-letter events are logged at error level and surfaced in integration diagnostics; failed webhook notifications are listed under Failed notifications in Mail, calendar and channels, where each, or all, is sent again. When false, dead letters are warn-level only. An explicit per-queue sloEnforced option still overrides this default.',
  },
  {
    key: 'policy.registryEnabled',
    label: 'Load versioned policy bundles',
    appliesWhen: 'restart',
    type: 'boolean',
    description:
      'Enable the versioned policy bundle registry with promote/rollback semantics, loaded, reviewed, enforced and restored in Permissions and safety, Policy. Before enforcement, review the rule diff and recorded calls the bundle would decide differently, then confirm promotion explicitly. Read at startup; changes require a restart.',
  },
  {
    key: 'policy.requireSignedBundles',
    label: 'Accept only signed policy bundles',
    appliesWhen: 'restart',
    type: 'boolean',
    description:
      'Require a valid HMAC-SHA256 signature on every policy bundle: a bundle that is unsigned, altered or signed with another key is refused, and so is every bundle when no signing key is set. The key is read from the GOODVIBES_POLICY_SIGNING_KEY environment variable (hex, at least 16 bytes). Restart to apply. Default off until divergence evidence clears the governance gate.',
  },
  {
    key: 'policy.bundleSource',
    label: 'Policy bundle source',
    type: 'enum',
    description:
      'Where the policy bundle registry loads its initial bundle from at startup: none (no bundle loaded; bundles supplied programmatically or via commands), or file (load policy.bundlePath). Only consulted when policy.registryEnabled is true.',
    enumValues: ['none', 'file'],
  },
  {
    key: 'policy.bundlePath',
    label: 'Policy bundle file',
    type: 'string',
    description:
      'Filesystem path to the policy bundle JSON loaded at startup when policy.bundleSource is "file" and policy.registryEnabled is true. Empty disables file loading. The loaded bundle enters the registry as a candidate (reviewed against recorded calls and confirmed explicitly before promotion); once promoted, the same unchanged bundle is enforced again at every start.',
  },
  {
    key: 'agents.passiveInjection.knowledge',
    label: 'Bring in relevant project knowledge each turn',
    appliesWhen: 'now',
    type: 'boolean',
    description:
      'Re-retrieve project-memory knowledge each turn against the evolving conversation (steers, new sub-topics), under the hard token budget with a visible per-turn injection record on the agent record and session transcript. Default on: the block is hard-budgeted and every turn is honestly recorded. Turn off to revert to spawn-time-only injection.',
  },
  {
    key: 'agents.passiveInjection.code',
    label: 'Bring in relevant code each turn',
    appliesWhen: 'now',
    type: 'boolean',
    description:
      'Additionally inject similarity-ranked chunks from the repo source-code index each turn as untrusted reference pointers, sharing the knowledge-injection budget and relevance floor, each with an honest match label on the turn record. Default off: code chunks carry no review provenance, so this is deliberately opt-in. Also respects storage.codeIndexEnabled.',
  },
  {
    key: 'agents.passiveInjection.budgetTokens',
    label: 'Most tokens brought in each turn',
    type: 'number',
    description:
      'Default hard token budget for per-turn passive knowledge/code injection. The effective budget is min(this value, 3% of the model context window). Set 0 to disable injection. A per-run passiveKnowledgeInjectionBudgetTokens override still wins.',
    ...intRange(0, 1_000_000),
  },
  {
    key: 'agents.passiveInjection.relevanceFloor',
    label: 'Context relevance floor',
    type: 'number',
    description:
      'Minimum relevance score (higher = stricter) a knowledge/code candidate must clear to be eligible for per-turn passive injection. Filters filler before the token budget is applied. A per-run passiveKnowledgeInjectionRelevanceFloor override still wins.',
    ...intRange(0, 1000),
  },
  {
    key: 'agents.passiveInjection.codeLimit',
    label: 'Most code pieces brought in each turn',
    type: 'number',
    description:
      'Maximum number of source-code chunks injected per turn by passive code injection (chunks share the passive-injection token budget and relevance floor).',
    ...intRange(0, 100),
  },
  {
    key: 'agents.contextWindowGuard',
    label: "Shorten a helper agent's conversation before it overflows",
    appliesWhen: 'now',
    type: 'boolean',
    description:
      'Before each sub-agent provider call, estimate total token count (system prompt + messages + tool definitions) and compact the conversation past agents.contextCompactThreshold, with layered system-prompt assembly for small windows and a single compaction retry on context-size errors. Turn off to revert to unchecked provider calls.',
  },
  {
    key: 'agents.contextCompactThreshold',
    label: "Shorten a helper agent's conversation when this full (0 to 1)",
    type: 'number',
    description:
      'Fraction of the model context window at which the agent context-window guard triggers sub-agent conversation compaction (estimated system + messages + tool tokens above this fraction compacts). Distinct from behavior.autoCompactThreshold, which governs main-session conversation compaction.',
    ...numRange(0.1, 0.99),
  },
  {
    key: 'agents.maxTurns',
    label: 'Turns an agent may take (0 for no limit)',
    type: 'number',
    description:
      'Per-agent turn budget. Zero (default) continues until completion, cancellation, or a call that keeps returning the same result (8 identical calls with identical results end the run as repeated_call). A positive value stops the run with a max-turns outcome. A positive agents.maxTurnsCap remains an owner-controlled ceiling.',
    ...intRange(0, Number.MAX_SAFE_INTEGER),
  },
  {
    key: 'agents.maxTurnsCap',
    label: 'Most turns any agent may be given (0 for no limit)',
    type: 'number',
    description:
      'Owner-controlled ceiling on per-spawn turn budgets. Zero (default) disables this ceiling; a positive value cannot be raised by a spawn override.',
    ...intRange(0, Number.MAX_SAFE_INTEGER),
  },
  {
    key: 'agents.harness',
    valueKind: 'request-target',
    label: 'Agent & fleet worker harness',
    appliesWhen: 'now',
    type: 'enum',
    description:
      "Which harness executes spawned fleet subagents and contract units. 'inherit' follows provider.harness (defaulting to GoodVibes Native), 'native' always uses GoodVibes's built-in engine, and 'claude-code', 'codex', 'muse', 'opencode', or 'acp' fans out fleet and contract workers onto your locally installed CLI harness using your own sign-in. Antigravity (agy) is temporarily disabled.",
    enumValues: ['inherit', 'native', 'claude-code', 'codex', 'muse', 'opencode', 'acp'],
    enumLabels: {
      inherit: 'Follow session harness (provider.harness)',
      native: 'GoodVibes Native',
      'claude-code': 'Claude Code',
      codex: 'Codex CLI',
      muse: 'Muse Code (muse)',
      opencode: 'OpenCode',
      acp: 'ACP bridge',
    },
  },
  {
    key: 'agents.modelPool',
    valueKind: 'request-target',
    label: 'Subagent model pool',
    appliesWhen: 'now',
    type: 'object',
    description:
      'Owner-approved cross-provider pool of models and allowed reasoning effort levels that subagents and contract planners may pick from based on task complexity, ZeroEval benchmarks, and cost. Daemon-owned: project settings files cannot set or widen it.',
    validate: validAgentModelPoolSettings,
    validationHint: '{ enabled: boolean, maxCostUsdPerMTok?, maxOutputCostUsdPerMTok?, entries: [{ provider, model, allowedEfforts?, defaultEffort?, role?, maxCostUsdPerMTok?, maxOutputCostUsdPerMTok? }] }',
  },
];
