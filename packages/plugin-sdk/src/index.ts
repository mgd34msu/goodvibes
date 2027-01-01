/**
 * `@goodvibes/plugin-sdk` — Zero-dependency typed SDK for authoring GoodVibes v4 plugins.
 *
 * Plugins run inside an isolated QuickJS-WASM sandbox (with capability-enforced host bridges)
 * and expose `activate(api)` / optional `deactivate()` lifecycle functions.
 */

// ---------------------------------------------------------------------------
// Capabilities, Trust Tiers, Risk Classes, and Manifests
// ---------------------------------------------------------------------------

/**
 * Baseline low-risk capabilities (`register.panel`, `filesystem.read`).
 *
 * Note on trust tiers: `untrusted` plugins and bundles are strictly quarantined by
 * `PluginRuntimeHost` and `BundleActivationLoader` and are NEVER activated until an
 * operator explicitly grants `limited` or verified `trusted` trust. These baseline
 * capabilities represent the lowest-risk subset granted once activated (or when
 * exercising the low-level QuickJS sandbox harness directly).
 */
export const SAFE_PLUGIN_CAPABILITIES = ['register.panel', 'filesystem.read'] as const;

/** Capabilities available at the `limited` (and `trusted`) trust tiers. */
export const LIMITED_PLUGIN_CAPABILITIES = [
  'register.command',
  'register.tool',
  'register.provider',
  'register.hook',
  'register.gateway',
  'register.channel',
] as const;

/** High-risk capabilities restricted strictly to verified `trusted` plugins. */
export const HIGH_RISK_PLUGIN_CAPABILITIES = [
  'filesystem.write',
  'network.outbound',
  'shell.exec',
  'events:read',
] as const;

export const ALL_PLUGIN_CAPABILITIES = [
  ...SAFE_PLUGIN_CAPABILITIES,
  ...LIMITED_PLUGIN_CAPABILITIES,
  ...HIGH_RISK_PLUGIN_CAPABILITIES,
] as const;

export type PluginCapability = (typeof ALL_PLUGIN_CAPABILITIES)[number];
/**
 * Trust tier assigned to a plugin or bundle in `plugin-trust.json`.
 * - `'untrusted'`: Strictly quarantined by `PluginRuntimeHost` and `BundleActivationLoader`;
 *   never executed until explicitly granted `'limited'` or verified `'trusted'`.
 * - `'limited'`: Runs inside an isolated QuickJS-WASM sandbox with safe + limited capabilities.
 * - `'trusted'`: Ed25519-verified (or operator-approved) tier permitting high-risk capabilities.
 */
export type PluginTrustTier = 'untrusted' | 'limited' | 'trusted';
export type PluginRiskClass = 'read' | 'write' | 'exec' | 'network' | 'admin';
export type BundleKind = 'plugin' | 'skill' | 'hook-pack' | 'policy-pack';

export interface PluginManifest {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly author?: string | undefined;
  readonly main?: string | undefined;
  readonly capabilities?: readonly PluginCapability[] | undefined;
  readonly minRuntimeVersion?: string | undefined;
  readonly codeDigests?: Readonly<Record<string, string>> | undefined;
  readonly signature?: string | undefined;
}

export interface BundleCapabilities {
  readonly runtime: readonly PluginCapability[];
  readonly tools: readonly string[];
  readonly hooks: readonly string[];
  readonly configDomains: readonly string[];
  readonly channels: readonly string[];
}

export interface BundleManifestV1 {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly kind: BundleKind;
  readonly author: string;
  readonly minRuntimeVersion?: string | undefined;
  readonly entry?: string | undefined;
  readonly main?: string | undefined;
  readonly capabilities: BundleCapabilities;
}

// ---------------------------------------------------------------------------
// Guarded Host I/O Bridges (fs, fetch, exec)
// ---------------------------------------------------------------------------

/**
 * Plugin-scoped persistent key-value storage backed by the daemon's SQLite database.
 * Each plugin is strictly isolated to its own namespace. It can keep as much as the disk has room for. A single value can be as
 * long as the plugin's memory allows, and one that doesn't fit is refused with an error. A key has up to 256 characters.
 */
export interface PluginStorageAPI {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  list(prefix?: string): Promise<string[]>;
}

/**
 * Workspace-confined, capability-enforced filesystem bridge.
 * - `readText`, `listDir`, and `exists` require the `filesystem.read` capability.
 * - `writeText` requires `trusted` tier and the `filesystem.write` capability.
 * All paths are confined to the workspace root, symlinks are checked, and `~/.goodvibes`
 * product homes and sensitive dotfiles are denied. A text can be as long as the plugin's memory
 * allows: 64 MB for the script and everything it works with. One that doesn't fit is refused
 * with an error, never shortened.
 */
export interface PluginFsAPI {
  readText(relPath: string): Promise<string>;
  writeText(relPath: string, content: string): Promise<void>;
  listDir(relPath?: string): Promise<string[]>;
  exists(relPath: string): Promise<boolean>;
}

export interface PluginFetchInit {
  readonly method?: string | undefined;
  /**
   * Headers such as `Authorization` go out as they are, but not to another server that the answer leads to. A plugin can't
   * set `Cookie`, `Cookie2`, `Set-Cookie`, nor those of the connection: `Host`, `Connection`, `Keep-Alive`,
   * `Proxy-Connection`, `Proxy-Authenticate`, `Proxy-Authorization`, `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade` and
   * `Content-Length`. The request goes out without these, and the plugin's log names each of them once.
   */
  readonly headers?: Readonly<Record<string, string>> | ReadonlyArray<readonly [name: string, value: string]> | undefined;
  readonly body?: string | undefined;
  /** When the request is ended, its answer included. Without it, that happens when nothing at all has come or gone for a minute. */
  readonly timeoutMs?: number | undefined;
}

export interface PluginFetchResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Readonly<Record<string, string>>;
  readonly text: string;
}

export interface PluginExecOptions {
  readonly cwd?: string | undefined;
  /** When the program is ended (`timedOut` says so). Without it, the program runs to its end. */
  readonly timeoutMs?: number | undefined;
}

export interface PluginExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export type JsonSchemaObject = Record<string, unknown>;

export interface PluginToolOptions {
  readonly description?: string | undefined;
  readonly riskClass?: PluginRiskClass | undefined;
}

export type PluginToolHandler = (args: Readonly<Record<string, unknown>>) => unknown | Promise<unknown>;

// ---------------------------------------------------------------------------
// Slash Commands
// ---------------------------------------------------------------------------

export interface PluginCommandContext {
  readonly sessionId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  print(line: string): void;
}

export type PluginCommandHandler = (
  args: string,
  ctx: PluginCommandContext,
) => unknown | Promise<unknown>;

// ---------------------------------------------------------------------------
// Lifecycle Hooks
// ---------------------------------------------------------------------------

export const PLUGIN_HOOK_STAGES = [
  'pre-tool',
  'post-tool',
  'pre-turn',
  'post-turn',
  'pre-session',
  'post-session',
  'pre-compact',
  'post-compact',
  'on-error',
] as const;

export type PluginHookStage = (typeof PLUGIN_HOOK_STAGES)[number];
/**
 * What a hook does besides its own work: `deny` refuses what it was called for, in a `pre-` stage. `warn` puts its
 * `message` into the chat and the log, and `log` writes it into the log only.
 */
export type PluginHookAction = 'allow' | 'deny' | 'warn' | 'log';

export interface PluginHookMatchPredicate {
  readonly [field: string]: unknown;
}

export interface PluginHookResult {
  readonly allow?: boolean | undefined;
  /** With `warn`, the `reason` stands in the chat and the log, and things go on. */
  readonly decision?: 'allow' | 'deny' | 'warn' | undefined;
  readonly blocked?: boolean | undefined;
  readonly reason?: string | undefined;
  readonly additionalContext?: string | undefined;
  readonly updatedInput?: Readonly<Record<string, unknown>> | undefined;
}

export interface PluginCallbackHookDefinition {
  readonly type: 'callback';
  readonly match?: PluginHookMatchPredicate | undefined;
  readonly callback: (payload: Readonly<Record<string, unknown>>) => PluginHookResult | unknown | Promise<PluginHookResult | unknown>;
}

/**
 * Command hooks require `trusted` tier and run through contained execution + never-run checks, without network access. The
 * payload is on the command's standard input as JSON. In a `pre-` stage, a command refuses by ending with 2 or by answering
 * `{"decision":"deny","reason":"…"}`. With `{"decision":"warn","reason":"…"}` it warns in the chat.
 */
export interface PluginCommandHookDefinition {
  readonly type: 'command';
  readonly command: string;
  readonly match?: PluginHookMatchPredicate | undefined;
  /** When the command is ended. Without it, the command runs to its end. */
  readonly timeoutMs?: number | undefined;
  /**
   * With `deny`, the hook also refuses when its command fails in another way, runs out of `timeoutMs` or can't start, as
   * where there is no sandbox. With anything else, what it was called for goes on then.
   */
  readonly action?: PluginHookAction | undefined;
  readonly message?: string | undefined;
}

/**
 * Prompt hooks require `trusted` tier. Their text goes to the agent: before a chat and after a reply that failed with the
 * next message, before a reply with that message, before and after a tool, also one that failed, with its result. At the
 * other stages the agent reads nothing. With `action: 'deny'` they refuse what they are called for, in a `pre-` stage.
 */
export interface PluginPromptHookDefinition {
  readonly type: 'prompt';
  readonly prompt: string;
  readonly match?: PluginHookMatchPredicate | undefined;
  readonly action?: PluginHookAction | undefined;
  readonly message?: string | undefined;
}

export type PluginHookDefinition =
  | PluginCallbackHookDefinition
  | PluginCommandHookDefinition
  | PluginPromptHookDefinition;

// ---------------------------------------------------------------------------
// Providers & Virtual Models
// ---------------------------------------------------------------------------

export interface PluginProviderModelSpec {
  readonly id: string;
  readonly displayName?: string | undefined;
  readonly contextWindow?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly [key: string]: unknown;
}

/** `openai` is also used for `openai-compatible`, and `google` for `gemini`. `custom` is for a server of your own that answers as OpenAI's does. */
export type PluginProviderKind =
  | 'openai' | 'openai-compatible' | 'openai-responses' | 'anthropic' | 'google' | 'gemini' | 'openrouter' | 'ollama' | 'custom';

export interface PluginProviderConfig {
  readonly baseURL: string;
  /** In which form the server takes requests, `openai` when it is left out. One of any other kind is used like `openai`, and the plugin's log says so. */
  readonly kind?: PluginProviderKind | undefined;
  readonly models: readonly (string | PluginProviderModelSpec)[];
  readonly apiKey?: string | undefined;
  readonly apiKeyEnv?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly [key: string]: unknown;
}

export interface PluginVirtualModelRouteContext {
  readonly sessionId?: string | undefined;
  readonly prompt?: string | undefined;
  readonly messages?: readonly unknown[] | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  readonly [key: string]: unknown;
}

export interface PluginVirtualModelRouteResult {
  readonly model?: string | undefined;
  readonly provider?: string | undefined;
  readonly [key: string]: unknown;
}

export interface PluginVirtualModelSpec {
  readonly id: string;
  readonly displayName?: string | undefined;
  readonly description?: string | undefined;
  readonly providerName?: string | undefined;
  route(ctx: PluginVirtualModelRouteContext): PluginVirtualModelRouteResult | string | Promise<PluginVirtualModelRouteResult | string>;
}

// ---------------------------------------------------------------------------
// Gateway RPC Methods
// ---------------------------------------------------------------------------

export type PluginGatewayAccess = 'public' | 'authenticated' | 'operator' | 'internal';
export type PluginGatewayTransport = 'internal' | 'http' | 'ws' | 'ipc';

export interface PluginGatewayMethodDescriptor {
  readonly id?: string | undefined;
  readonly method?: string | undefined;
  readonly description?: string | undefined;
  /** Who may call it. Without it `authenticated`: everybody who is signed in. */
  readonly access?: PluginGatewayAccess | undefined;
  /** Which connections may call it. Without it all that `access` lets in. Calls come in over `http` and `ws`. */
  readonly transport?: readonly PluginGatewayTransport[] | undefined;
  readonly [key: string]: unknown;
}

export type PluginGatewayMethodHandler = (args: unknown) => unknown | Promise<unknown>;

// ---------------------------------------------------------------------------
// Channel Plugins
// ---------------------------------------------------------------------------

export interface PluginChannelPluginSpec {
  readonly id: string;
  readonly surface: string;
  /** Must start with `/api/plugins/channels/`. */
  readonly webhookPath: string;
  /**
   * Called for a `POST`, `PUT` or `GET` at `webhookPath`; what it returns goes back in `result` of a JSON answer. From an object
   * with a text in `plainText` only that text goes back, as `text/plain`: some services check an address by having their own word
   * sent back.
   * - `headers`: with small letters, and without those that may hold a key of GoodVibes: `authorization`, `proxy-authorization`,
   *   `x-forwarded-authorization`, `x-api-key`, `x-auth-token`, `cookie`, `set-cookie`, `sec-websocket-protocol`, and all that
   *   begin with `x-goodvibes-` or `cf-access-`. Have the sender put its key in another header.
   * - `query`: what stands behind the `?` in the address. A name that is there more than once has all its values, with `, ` between them.
   */
  handleWebhook(body: string, headers: Readonly<Record<string, string>>, query: Readonly<Record<string, string>>): unknown | Promise<unknown>;
  send?(message: unknown): unknown | Promise<unknown>;
}

// ---------------------------------------------------------------------------
// Interactive Structured Panels & Declarative UI Widgets
// ---------------------------------------------------------------------------

export const PLUGIN_PANEL_SLOTS = ['inspector', 'page', 'work', 'places'] as const;
export type PluginPanelSlot = (typeof PLUGIN_PANEL_SLOTS)[number];

export interface PluginPanelSection {
  readonly heading?: string | undefined;
  readonly body: string;
}

export type PluginPanelActionStyle = 'default' | 'primary' | 'danger';

export interface PluginPanelAction {
  readonly id: string;
  readonly label: string;
  readonly style?: PluginPanelActionStyle | undefined;
}

export type PluginPanelMetricTone = 'default' | 'good' | 'warn' | 'bad';

export interface PluginPanelMetric {
  readonly label: string;
  readonly value: string;
  readonly tone?: PluginPanelMetricTone | undefined;
}

export interface PluginPanelTable {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

export interface PluginPanelProgress {
  readonly label: string;
  readonly value: number;
  readonly max: number;
}

export type PluginPanelFormFieldKind = 'text' | 'select' | 'toggle';

export interface PluginPanelFormField {
  readonly name: string;
  readonly label: string;
  readonly kind: PluginPanelFormFieldKind;
  readonly placeholder?: string | undefined;
  readonly options?: readonly string[] | undefined;
  readonly defaultValue?: string | boolean | undefined;
}

export interface PluginPanelForm {
  readonly actionId: string;
  readonly submitLabel?: string | undefined;
  readonly fields: readonly PluginPanelFormField[];
}

export interface PluginPanelTab {
  readonly id: string;
  readonly label: string;
  readonly active?: boolean | undefined;
}

export interface PluginStructuredPanelContent {
  readonly title?: string | undefined;
  readonly text?: string | undefined;
  readonly sections?: readonly PluginPanelSection[] | undefined;
  readonly actions?: readonly PluginPanelAction[] | undefined;
  readonly metrics?: readonly PluginPanelMetric[] | undefined;
  readonly table?: PluginPanelTable | undefined;
  readonly markdown?: string | undefined;
  readonly progress?: readonly PluginPanelProgress[] | undefined;
  readonly form?: PluginPanelForm | undefined;
  readonly tabs?: readonly PluginPanelTab[] | undefined;
  /**
   * A page of the panel's own, of 2 MB at most. It is shown in the web app and the desktop app, in a frame that can't
   * reach the app around it. The style sheets the plugin imports are put into it, with the pictures and fonts they use,
   * which don't count towards its size.
   */
  readonly uiHtml?: string | undefined;
}

export type PluginPanelRenderValue = string | PluginStructuredPanelContent;

export interface PluginPanelSpec {
  readonly id: string;
  readonly title: string;
  /** Target UI surface slot (defaults to `'inspector'`). */
  readonly slot?: PluginPanelSlot | undefined;
  /** Alias for `slot` when targeting a top-level page/surface slot. */
  readonly pageSlot?: PluginPanelSlot | undefined;
  readonly description?: string | undefined;
  render(width: number, height: number): PluginPanelRenderValue | Promise<PluginPanelRenderValue>;
  onAction?(actionId: string, payload?: unknown): unknown | Promise<unknown>;
}

// ---------------------------------------------------------------------------
// UI Notifications & Interactive Prompts
// ---------------------------------------------------------------------------

export type PluginUiLogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface PluginQuestionOptions {
  /** How long to wait for the answer. Without it the question stays until it is answered or taken back. */
  readonly timeoutMs?: number;
  /** The name by which `withdraw` takes the question back. */
  readonly key?: string;
}

/**
 * Every connected app shows this, also one that is opened later. It goes when the plugin is stopped or loaded again. A
 * plugin shows up to 64 lines and 64 widgets and asks up to 4 questions at a time; further questions wait for their turn.
 */
export interface PluginUiAPI {
  /** Shows a message for a moment. */
  notify(message: string, level?: PluginUiLogLevel | string): void;
  /** Sets the line of this name. An empty text takes it away. */
  setStatus(key: string, text: string): void;
  /** Sets the widget of this name. An empty content takes it away. */
  setWidget(id: string, content: string): void;
  /** Gives `undefined` when the question is over without an answer. */
  select(prompt: string, choices: readonly string[], options?: PluginQuestionOptions): Promise<string | undefined>;
  /** Gives `false` when the question is over without an answer. */
  confirm(prompt: string, options?: PluginQuestionOptions): Promise<boolean>;
  /** Gives `undefined` when the question is over without an answer. */
  input(prompt: string, options?: PluginQuestionOptions): Promise<string | undefined>;
  /** Takes back the questions that were asked with this `key`. */
  withdraw(key: string): void;
}

// ---------------------------------------------------------------------------
// Events & Top-Level Plugin API
// ---------------------------------------------------------------------------

export type PluginEventHandler = (payload: unknown) => void | Promise<void>;
export type UnregisterFn = () => void;

/**
 * Full runtime API injected into a plugin's `activate(api)` entrypoint.
 *
 * The plugin's own code may compute for 10 seconds at a stretch and 20 seconds in a minute, else it is stopped. Waiting for
 * a file, a request, a program, an answer of the user or those who listen to an event doesn't count.
 *
 * Files, requests and programs end with the plugin. What a tool, a hook, a command, a panel or a model router has begun also
 * ends when the user stops the call that waits for it. What still runs when the call has its answer goes on.
 */
export interface PluginAPI {
  log(level: PluginUiLogLevel | string, message: string): void;
  getConfig(key: string): unknown;

  /** Plugin-scoped persistent SQLite key-value storage. */
  readonly storage: PluginStorageAPI;

  /** Workspace-confined, capability-enforced filesystem API. */
  readonly fs: PluginFsAPI;

  /**
   * SSRF-guarded, DNS-pinned outbound HTTP fetch.
   * Requires `trusted` tier and the `network.outbound` capability.
   */
  fetch(url: string, init?: PluginFetchInit): Promise<PluginFetchResponse>;

  /**
   * OS-contained subprocess execution with never-run policy enforcement.
   * Requires `trusted` tier and the `shell.exec` capability.
   */
  exec(command: string, args?: readonly string[], opts?: PluginExecOptions): Promise<PluginExecResult>;

  /** Register an LLM-callable tool (`register.tool`). */
  registerTool(
    name: string,
    schema: JsonSchemaObject,
    handler: PluginToolHandler,
    opts?: PluginToolOptions,
  ): UnregisterFn;

  /** Register a user slash command (`register.command`). */
  registerCommand(name: string, description: string, handler: PluginCommandHandler): UnregisterFn;

  /** Register a lifecycle hook (`register.hook`). Non-callback hooks require `trusted` tier. */
  registerHook(pattern: string, definition: PluginHookDefinition): UnregisterFn;

  /** Register an OpenAI/Anthropic-compatible model provider (`register.provider`). */
  registerProvider(name: string, config: PluginProviderConfig): UnregisterFn;

  /** Register a virtual model router (`register.provider`). */
  registerVirtualModel(spec: PluginVirtualModelSpec): UnregisterFn;

  /** Register a gateway RPC method (`register.gateway`). */
  registerGatewayMethod(
    descriptor: PluginGatewayMethodDescriptor,
    handler: PluginGatewayMethodHandler,
  ): UnregisterFn;

  /** Register an inbound/outbound channel bridge (`register.channel`). */
  registerChannelPlugin(plugin: PluginChannelPluginSpec): UnregisterFn;

  /** Register a plain-text or interactive structured UI panel (`register.panel`). */
  registerPanel(spec: PluginPanelSpec): UnregisterFn;

  /** Host UI notifications, status/widget updates, and interactive prompts. */
  readonly ui: PluginUiAPI;

  /**
   * Subscribe to events that plugins send, such as `plugin:tick` (or any event with `trusted` tier / `events:read`). A name that ends
   * in `:*`, such as `plugin:*`, stands for all that begin with it, and `*` for every event.
   */
  onEvent(eventName: string, handler: PluginEventHandler): UnregisterFn;

  /** Emit an event on the plugin runtime event bus. All who listen hear it at the same time; it is over when all are done with it. */
  emitEvent(eventName: string, payload?: unknown): Promise<void>;
}

// ---------------------------------------------------------------------------
// Plugin Authoring Entrypoint Helper
// ---------------------------------------------------------------------------

export interface PluginDefinition {
  readonly name?: string | undefined;
  readonly version?: string | undefined;
  readonly description?: string | undefined;
  activate(api: PluginAPI): void | Promise<void>;
  /**
   * Called when the plugin ends, for it to save what it wants to keep. `api.storage` and `api.fs` work until it is done, and
   * only the time it computes is limited. Programs, requests, questions and events are refused by then.
   */
  deactivate?(): void | Promise<void>;
}

/**
 * Type-safe helper for defining a GoodVibes v4 plugin with full autocomplete
 * across every `PluginAPI` surface.
 */
export function definePlugin<T extends PluginDefinition>(plugin: T): T {
  if (!plugin || typeof plugin.activate !== 'function') {
    throw new Error('definePlugin requires an object with an activate(api) function.');
  }
  return plugin;
}
