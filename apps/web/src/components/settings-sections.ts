import type { SavedRule } from '@goodvibes/client-runtime';
import type { KeyPlace } from '@goodvibes/contracts';
import type { KeyHold } from '@goodvibes/contracts/key-availability';
import type { ProviderAccess, ProviderSetting } from '@goodvibes/contracts/provider-settings';

export type SettingsSection =
  | 'appearance'
  | 'providers'
  | 'harnesses'
  | 'assistant'
  | 'permissions'
  | 'voice'
  | 'remote'
  | 'modules'
  | 'plugins'
  | 'diagnostics'
  | 'migration';

export const SETTINGS_SECTION_META: Readonly<Record<SettingsSection, { readonly title: string; readonly subtitle: string }>> = {
  harnesses: {
    title: 'Programs',
    subtitle: 'Who does the work: GoodVibes itself, or Claude Code, Codex and others.',
  },
  providers: {
    title: 'Providers',
    subtitle: 'Your subscriptions, keys and connections to models.',
  },
  assistant: {
    title: 'Assistant',
    subtitle: 'Its name, its look and its manner, and what it keeps an eye on.',
  },
  permissions: {
    title: 'Permissions',
    subtitle: 'What the agent may do by itself, and what it never does.',
  },
  voice: {
    title: 'Voice',
    subtitle: 'What listens, writes down, answers and speaks when you talk with GoodVibes, and the wake word.',
  },
  remote: {
    title: 'Remote access',
    subtitle: 'Use GoodVibes from your phone or another computer.',
  },
  modules: {
    title: 'Modules',
    subtitle: 'Switch parts of GoodVibes on and off.',
  },
  plugins: {
    title: 'Plugins',
    subtitle: 'Add plugins, and choose which of them you trust.',
  },
  appearance: {
    title: 'Appearance',
    subtitle: 'Theme, spacing and motion.',
  },
  diagnostics: {
    title: 'Diagnostics',
    subtitle: 'How GoodVibes is running, updates, power and single sign-on.',
  },
  migration: {
    title: 'Import and desktop app',
    subtitle: 'Bring over your data from GoodVibes 3, and set up the desktop app.',
  },
};

/** What a section has on a connection that may not do everything, where that is less. */
export const sectionMetaFor = ({ hasVoice, hasImport }: { readonly hasVoice: boolean; readonly hasImport: boolean }): typeof SETTINGS_SECTION_META => ({
  ...SETTINGS_SECTION_META,
  ...(hasVoice ? {} : { voice: { title: 'Voice', subtitle: 'The wake word this browser listens for.' } }),
  ...(hasImport ? {} : { migration: { title: 'Desktop app', subtitle: 'How the app behaves on this computer.' } }),
});

/** `keywords` are in small letters, as what is typed is compared. */
export const SETTINGS_SEARCH_INDEX: ReadonlyArray<{
  readonly section: SettingsSection;
  readonly title: string;
  readonly keywords: string;
  /** Only a connection with full rights has it. */
  readonly needsFullRights?: true;
}> = [
  { section: 'harnesses', title: 'Which program does the work', keywords: 'harness driver program routing claude codex opencode muse acp antigravity subscription quota usage tool rounds steps unlimited install update' },
  { section: 'harnesses', title: 'Program and model for new chats and agents', keywords: 'default model main start begin with new chat agent automatic', needsFullRights: true },
  { section: 'harnesses', title: 'Models for agents', keywords: 'agent agents subagent delegate other model own models different which note good for', needsFullRights: true },
  { section: 'harnesses', title: 'Backup models and models by difficulty', keywords: 'backup fallback other model fails no answer route routing tier easy ordinary hard fast standard deep decision model', needsFullRights: true },
  { section: 'harnesses', title: 'Chats kept at the provider', keywords: 'pause pauses prompt cache keep ready warm hour claude anthropic price cost' },
  { section: 'harnesses', title: 'ACP agents and context windows', keywords: 'acp agent add remove context window size tokens of a model' },
  { section: 'providers', title: 'Keys and subscriptions', keywords: 'provider api key openai anthropic gemini ollama groq deepseek reasoning effort sign in' },
  { section: 'providers', title: 'Connections', keywords: 'connection proxy model server local address base url custom provider openai compatible' },
  { section: 'assistant', title: 'Customize the assistant', keywords: 'assistant customize name look figure picture avatar manner personality character instructions voice briefing morning mail calendar dates checks channels urgent pause main machine' },
  { section: 'permissions', title: 'Autonomy, rules and the decision model', keywords: 'permission mode autonomy jev system one decision model fallback endpoint keyless local never-run never run rules allow deny untrusted exposure sandbox' },
  { section: 'voice', title: 'Voice, speech services and wake word', keywords: 'voice speech audio tts stt microphone whisper elevenlabs synthesize transcribe dictation read aloud wake word language calls listening answering speaking model speed own server early answer' },
  { section: 'remote', title: 'Connect a phone or another computer', keywords: 'remote pair pairing qr code mobile phone device token handoff' },
  { section: 'modules', title: 'Modules', keywords: 'module enable disable switch email calendar browser schedules triggers watchers contracts' },
  { section: 'plugins', title: 'Plugins', keywords: 'plugin bundle skill hook trust tier verify reload unload catalog marketplace quickjs sandbox' },
  { section: 'appearance', title: 'Theme, spacing and motion', keywords: 'theme dark light neon auto tokyo night catppuccin nord gruvbox solarized colors density spacing compact comfortable reduced motion appearance' },
  { section: 'diagnostics', title: 'Diagnostics and updates', keywords: 'diagnostics health status unexpected errors metrics latency p95 boot timing websocket sse transport provider holds update version power sleep single sign-on oidc sso' },
  { section: 'migration', title: 'Import from GoodVibes 3, desktop app', keywords: 'import v3 migration desktop tauri state dir diagnostics' },
];

/** Only where there is something to choose. */
export const COPIED_HOME_SEARCH: (typeof SETTINGS_SEARCH_INDEX)[number] = {
  section: 'diagnostics', title: 'Copied installation', keywords: 'copy copied clone installation both computers assistant schedules watches chat listeners stop start here',
};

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
  /** What it needs beside its key. */
  readonly settings?: readonly ProviderSetting[] | undefined;
  readonly access?: ProviderAccess | undefined;
  /** Where its key is. */
  readonly keyPlace?: KeyPlace | undefined;
  /** A proxy or model server the user added. */
  readonly isConnection?: boolean | undefined;
}

export interface PolicyRuleEntry extends SavedRule {
  readonly id: string;
  readonly toolName: string;
  readonly action: string;
}

export interface NeverRunEntry {
  readonly id: string;
  readonly pattern: string;
  /** What the person wrote beside it. */
  readonly note?: string | undefined;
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
