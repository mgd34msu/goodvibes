/**
 * settings-screen/types.ts, shared contracts and static tables for the terminal
 * settings screen and its flat sibling modules (writers, pickers, layout, screen).
 */
import type { ConfigManager, ConfigSetting, SubscriptionManager } from '@goodvibes/engine/platform/platform/config';
import type { McpRegistry } from '@goodvibes/engine/platform/platform/mcp';
import { DAEMON_RESTART_SETTINGS } from '@goodvibes/engine/platform/platform/runtime/program-host-settings';
import type { ServiceInspectionQuery } from '@goodvibes/engine/platform/platform/runtime/ui';
import type { CommandActionContext } from '../command-actions/types.js';
import type { DaemonCapabilityBinding } from '../command-actions/capability-actions.js';
import type { PlaceHost } from '../places/place-host.js';
import type { McpEntry } from '../settings-model-types.js';
import type { SettingsTopicList } from '../settings-navigation.js';
import type { ScreenEntry, ScreenProgram } from './rows.js';

/** What a program gives the settings screen: what it keeps itself, and how it draws the pickers it owns. */
export interface SettingsScreenProgram {
  /** This program's name. */
  readonly program: ScreenProgram;
  /** This program's settings: where the daemon keeps its own, and what the pickers it owns read. */
  readonly configManager: Pick<ConfigManager, 'get' | 'getDaemonTierPath' | 'getWorkingDirectory'> & { getCustomProvidersDir?(): string };
  /** This program's feature gate: which features it registers and whether each is on now. */
  readonly featureFlags?: { getAll(): ReadonlyMap<string, { readonly state: string; readonly pendingRestart: boolean }> } | null | undefined;
  /** This program's tool server connections. */
  readonly mcpRegistry?: Pick<McpRegistry, 'listServerSecurity'> | null | undefined;
  /** Provider sign-ins, as this program reads them. */
  readonly subscriptions?: { readonly manager: SubscriptionManager; readonly services: Pick<ServiceInspectionQuery, 'getAll'> } | null | undefined;
  /** The models this program can use, for the rows that name a model or a provider. */
  readonly models?: (() => readonly { readonly id: string; readonly provider: string; readonly displayName?: string | undefined }[]) | undefined;
  /** The pickers this program draws (the theme with its live preview, the voices it can speak with). */
  readonly pickers: {
    readonly theme: (context: CommandActionContext) => boolean;
    readonly ttsProvider: (context: CommandActionContext) => boolean;
    readonly ttsVoice: (context: CommandActionContext) => Promise<unknown> | unknown;
  };
  /** The permission mode of the hosted session this program runs, when it runs one (the Agent); undefined otherwise. */
  readonly sessionMode?: (() => string | undefined) | undefined;
  /** What this program does itself after one of its settings changed (a theme applied, the service installed); a sentence it says. */
  readonly afterChange?: ((change: { readonly key: string; readonly previousValue: unknown; readonly value: unknown }) => { readonly message?: string | undefined } | void) | undefined;
}

export interface SettingsScreenOptions<Screen = unknown> {
  readonly host: PlaceHost;
  readonly context: CommandActionContext;
  readonly binding: DaemonCapabilityBinding<never>;
  readonly program: SettingsScreenProgram;
  /** Take the screen off the modal stack. */
  readonly close: (screen: Screen) => void;
  /** Told once when the screen has left the modal stack. */
  readonly closed?: (() => void) | undefined;
}

/** The lists a topic opens in place of a setting. */
export type ScreenList = 'mcp' | 'subscriptions' | 'connections' | 'flags' | 'secure-address-now';

export const TOPIC_LISTS: readonly SettingsTopicList<ScreenList>[] = [
  { category: 'mcp', label: 'Tool servers (MCP)', description: 'what each connected tool server may do', topic: 'tools', sectionId: 'tools' },
  { category: 'subscriptions', label: 'Provider sign-ins', description: 'subscriptions you signed in to, and signing out', topic: 'models', sectionId: 'models' },
  { category: 'connections', label: 'Mail and calendar', description: 'whether your mail and calendar answer right now', topic: 'channels', sectionId: 'mail' },
  { category: 'flags', label: 'Features', description: 'every feature, on or off, and when a change takes effect', topic: 'daemon', sectionId: 'daemon' },
  { category: 'secure-address-now', label: 'Secure address now', description: 'what the https address serves now, why not when it does not, and each of the four ways explained', topic: 'network', sectionId: 'secure-address' },
];

/** The host fields shown only while their mode is `custom`. */
export const NETWORK_HOST_MODES: Readonly<Record<string, string>> = {
  'controlPlane.host': 'controlPlane.hostMode',
  'httpListener.host': 'httpListener.hostMode',
  'web.host': 'web.hostMode',
};

export const MCP_TRUST_MODES: readonly McpEntry['trustMode'][] = ['constrained', 'ask-on-risk', 'allow-all', 'blocked'];

/** The tool rules a tool server's row opens, each its capability (Tools and extensions). */
export const MCP_TOOL_RULES: readonly { readonly id: string; readonly capability: string; readonly label: string; readonly detail: string }[] = [
  { id: 'rule:block', capability: 'mcp.block', label: 'Block a tool', detail: 'Refuse every call to one of its tools.' },
  { id: 'rule:unblock', capability: 'mcp.unblock', label: 'Unblock a tool', detail: 'Let a blocked tool be called again.' },
  { id: 'rule:exempt', capability: 'mcp.exempt', label: 'Let a tool go beyond its limits', detail: 'Let one tool pass the server\'s folder and site limits.' },
  { id: 'rule:unexempt', capability: 'mcp.unexempt', label: 'Make a tool follow its limits again', detail: 'End a tool\'s exemption.' },
];

/** A change's target: the setting, who keeps it, and what it holds now. */
export interface WriteTarget {
  readonly key: string;
  readonly label: string;
  readonly setting: ConfigSetting;
  readonly owner: 'daemon' | 'program';
  readonly current: unknown;
  readonly entry?: ScreenEntry | undefined;
}

export const RESET = Symbol('reset');

/** The daemon's settings that apply only at its start: changing one restarts the daemon by itself. */
export const RESTART_KEYS: ReadonlySet<string> = new Set(DAEMON_RESTART_SETTINGS.map((setting) => setting.key));
