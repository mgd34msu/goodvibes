import type { KeyHold } from '@goodvibes/contracts/key-hold';

export type SettingsSection =
  | 'appearance'
  | 'providers'
  | 'harnesses'
  | 'permissions'
  | 'voice'
  | 'remote'
  | 'modules'
  | 'plugins'
  | 'diagnostics'
  | 'migration';

export const SETTINGS_SECTION_META: Readonly<Record<SettingsSection, { readonly title: string; readonly subtitle: string }>> = {
  harnesses: {
    title: 'Harnesses & Routing',
    subtitle: 'Choose your default driver and concurrent per-provider CLI harnesses.',
  },
  providers: {
    title: 'Providers & API Keys',
    subtitle: 'Manage subscriptions, OAuth logins, encrypted API keys, and reasoning effort.',
  },
  permissions: {
    title: 'Permissions & Jev',
    subtitle: 'Autonomy level, permission mode, System One decisions endpoint, and hard-deny rails.',
  },
  voice: {
    title: 'Voice',
    subtitle: 'What writes down your speech and reads answers aloud, the language you speak, and the wake word.',
  },
  remote: {
    title: 'Remote & QR Pairing',
    subtitle: 'Pair mobile devices or remote browsers over your reachable daemon origin.',
  },
  modules: {
    title: 'Modules',
    subtitle: 'Enable or disable opt-in GoodVibes platform extensions.',
  },
  plugins: {
    title: 'Plugins & Bundles',
    subtitle: 'Manage sandboxed plugins, capability bundles, content-bound trust tiers, and signed catalogs.',
  },
  appearance: {
    title: 'Appearance & Theme',
    subtitle: 'Switch between Light, Dark, Auto, and GoodVibes Neon themes or adjust density.',
  },
  diagnostics: {
    title: 'Daemon Diagnostics & Health',
    subtitle: 'Live daemon status, transport fanout metrics, RPC latencies, and provider health holds.',
  },
  migration: {
    title: 'v3 Import & System',
    subtitle: 'Read-only migration from GoodVibes v3 and desktop runtime diagnostics.',
  },
};

export const SETTINGS_SEARCH_INDEX: ReadonlyArray<{
  readonly section: SettingsSection;
  readonly title: string;
  readonly keywords: string;
}> = [
  { section: 'harnesses', title: 'Default Harness & Per-Provider CLI Routing', keywords: 'harness driver claude codex opencode muse acp antigravity subscription routing quota usage tool rounds maxToolRounds unlimited' },
  { section: 'providers', title: 'Native Providers & Reasoning Effort', keywords: 'provider api key openai anthropic gemini ollama groq deepseek reasoning effort' },
  { section: 'providers', title: 'Connections', keywords: 'connection proxy model server local address base url custom provider openai compatible' },
  { section: 'permissions', title: 'Permission mode, decision model and its fallbacks', keywords: 'permission mode jev system one decision model fallback endpoint keyless local never-run rules' },
  { section: 'voice', title: 'Voice, Speech Services & Wake Word', keywords: 'voice speech audio tts stt microphone whisper elevenlabs synthesize transcribe dictation read aloud wake word language' },
  { section: 'remote', title: 'Remote Pairing & QR Code', keywords: 'remote pair qr code mobile phone device token handoff' },
  { section: 'modules', title: 'Opt-In Platform Modules', keywords: 'module enable disable email calendar browser schedules triggers watchers contracts' },
  { section: 'plugins', title: 'Sandboxed Plugins, Bundles, Trust & Signed Catalog', keywords: 'plugin bundle trust tier verify reload unload catalog marketplace quickjs sandbox' },
  { section: 'appearance', title: 'Theme, Density & Motion', keywords: 'theme dark light neon auto density compact comfortable reduced motion appearance' },
  { section: 'diagnostics', title: 'Daemon Diagnostics, Transport Metrics & Provider Health', keywords: 'diagnostics health status metrics latency p95 boot timing websocket sse transport provider holds' },
  { section: 'migration', title: 'GoodVibes v3 Import & Desktop Diagnostics', keywords: 'import v3 migration desktop tauri state dir diagnostics' },
];

export interface ModuleEntry {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly kind: string;
  readonly enabled: boolean;
  readonly builtIn: boolean;
  /** Why it did not start. It isn't enabled then. */
  readonly bootError?: string | undefined;
}

export interface ProviderEntry {
  readonly id: string;
  readonly displayName?: string | undefined;
  readonly name?: string | undefined;
  readonly defaultModels?: readonly string[] | undefined;
  readonly apiKeyEnv?: string | undefined;
  readonly configured: boolean;
  readonly hold?: KeyHold | undefined;
  /** A proxy or model server the user added. */
  readonly isConnection?: boolean | undefined;
}

export interface PolicyRuleEntry {
  readonly id: string;
  readonly scope: string;
  readonly toolName: string;
  readonly action: string;
  readonly commandPrefix?: string | undefined;
  readonly pathPrefix?: string | undefined;
  readonly covers?: string | undefined;
}

export interface NeverRunEntry {
  readonly id: string;
  readonly pattern: string;
  readonly label?: string | undefined;
  readonly builtIn?: boolean | undefined;
}

export interface DriverUsageEntry {
  readonly driverId: string;
  readonly available: boolean;
  readonly plan?: string | undefined;
  /** Without windows, why there are none. */
  readonly summary?: string | undefined;
  readonly windows: ReadonlyArray<{ readonly label: string; readonly usedPct?: number | undefined; readonly resetsAt?: string | undefined }>;
}
