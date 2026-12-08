/**
 * The twelve settings topics, one list for the terminal programs and the web UI.
 *
 * Each topic carries a two-word human title and a short muted scope line
 * naming the concrete areas inside it, and holds sections that own config
 * namespaces (the first segment of a key). Every namespace in CONFIG_SCHEMA
 * belongs to an explicit domain section; the fallback section exists only so
 * an unknown future daemon namespace is never unreachable. Pure data with no
 * runtime imports: the web UI imports it directly in the browser.
 */
import type { ConfigKey } from './schema-types.js';

export type SettingTopicId =
  | 'look-and-feel'
  | 'models'
  | 'safety'
  | 'tools'
  | 'sessions'
  | 'memory'
  | 'voice'
  | 'channels'
  | 'schedules'
  | 'network'
  | 'payments'
  | 'daemon';

export interface SettingSection {
  /** Stable id; also the web UI's `?settings=<id>` link target. */
  readonly id: string;
  /** The section's name, shown beside a setting's key as `<label> · <key>`. */
  readonly label: string;
  /** One line under the section heading. */
  readonly description: string;
  /** Config namespaces shown in this section, in order. */
  readonly namespaces: readonly string[];
  /**
   * Settings of other namespaces this section shows as well, after its own
   * (they stay in their own section too): the switch and token a screen needs
   * beside its own settings.
   */
  readonly alsoShows?: readonly string[];
}

export interface SettingTopic {
  readonly id: SettingTopicId;
  readonly label: string;
  /** Short muted scope line listing the concrete areas inside this category. */
  readonly scope: string;
  /** One line under the topic title. */
  readonly description: string;
  /** The topic's sections in the order they show; the first shares the topic's id. */
  readonly sections: readonly SettingSection[];
}

/** The section that holds any unknown namespace reported by a newer daemon. */
export const UNCLAIMED_SETTINGS_SECTION = 'all';

export const SETTING_TOPICS: readonly SettingTopic[] = [
  {
    id: 'look-and-feel',
    label: 'Look & Feel',
    scope: 'theme, layout, prompt, behavior',
    description: 'Appearance, terminal layout, status line, and conversation behavior.',
    sections: [
      {
        id: 'look-and-feel',
        label: 'Look & Feel',
        description: 'Appearance, terminal layout, status line, and conversation behavior.',
        namespaces: ['display', 'ui', 'behavior', 'statusline'],
      },
    ],
  },
  {
    id: 'models',
    label: 'Models & Routing',
    scope: 'providers, harness, effort, Jev, cache',
    description: 'Default models, session harness, providers, thinking effort, prompt caching, batching, and Jev decision models.',
    sections: [
      {
        id: 'models',
        label: 'Models & Routing',
        description: 'Default model, session harness, providers, pricing, prompt caching, web search, and batching.',
        namespaces: ['provider', 'pricing', 'cache', 'webSearch', 'batch'],
        alsoShows: ['agents.harness'],
      },
      {
        id: 'decision-models',
        label: 'Decision models',
        description: 'Jev, the decision model behind "Jev decides": which model, backups, deadlines, and fallback policy.',
        namespaces: ['judgment'],
      },
    ],
  },
  {
    id: 'safety',
    label: 'Safety & Sandbox',
    scope: 'approvals, bwrap, egress, secrets',
    description: 'Approval mode, standing rules, sandbox isolation, egress controls, policies, and secret storage.',
    sections: [
      {
        id: 'safety',
        label: 'Safety & Sandbox',
        description: 'Approval mode, standing rules, sandbox isolation, egress controls, and policies.',
        namespaces: ['permissions', 'sandbox', 'policy', 'security', 'danger'],
      },
      {
        id: 'credentials',
        label: 'Secrets & credentials',
        description: 'The daemon credential store, provider accounts, and transcript redaction.',
        namespaces: ['atRest'],
      },
    ],
  },
  {
    id: 'tools',
    label: 'Tools & Agents',
    scope: 'MCP, codemode, subagents, harness, worktrees',
    description: 'Tool execution, MCP servers, subagents, orchestration, planning, contracts, worktrees, and fetch.',
    sections: [
      {
        id: 'tools',
        label: 'Tools & Agents',
        description: 'Tools, MCP servers, subagents, orchestration, planning, contracts, worktrees, and fetch.',
        namespaces: ['tools', 'mcp', 'agents', 'orchestration', 'planner', 'contract', 'wrfc', 'worktree', 'helper', 'fetch', 'browser'],
      },
    ],
  },
  {
    id: 'sessions',
    label: 'Sessions & History',
    scope: 'rewind, checkpoints, compaction',
    description: 'Session lifecycle, hosted daemon sessions, rewind checkpoints, and local storage.',
    sections: [
      {
        id: 'sessions',
        label: 'Sessions & History',
        description: 'Session lifecycle, hosted daemon sessions, rewind checkpoints, and local storage.',
        namespaces: ['session', 'hostedSessions', 'checkpoints', 'storage'],
      },
    ],
  },
  {
    id: 'memory',
    label: 'Memory & Profile',
    scope: 'recall, knowledge, owner profile',
    description: 'What GoodVibes remembers, memory consolidation, your owner profile, and browser sign-in.',
    sections: [
      {
        id: 'memory',
        label: 'Memory & Profile',
        description: 'What GoodVibes remembers, how it tidies memory, and memory diagnostics.',
        namespaces: ['memory', 'learning'],
      },
      {
        id: 'account',
        label: 'Owner profile & sign-in',
        description: 'How this browser signs in to your daemon, step-up verification, and what it knows about you.',
        namespaces: ['profile'],
      },
    ],
  },
  {
    id: 'voice',
    label: 'Voice & Audio',
    scope: 'dictation, TTS, wake word',
    description: 'Dictation, spoken replies, and wake-word detection.',
    sections: [
      {
        id: 'voice',
        label: 'Voice & Audio',
        description: 'Dictation, spoken replies, and wake-word detection.',
        namespaces: ['voice', 'tts'],
      },
    ],
  },
  {
    id: 'channels',
    label: 'Channels & Mail',
    scope: 'Telegram, Discord, Slack, calendar',
    description: 'Chat apps, mail and calendar accounts, integrations, and channel message screening.',
    sections: [
      {
        id: 'channels',
        label: 'Channels & Mail',
        description: 'Telegram, Discord, Slack, chat integrations, and channel message screening.',
        namespaces: ['surfaces', 'conversationGate', 'integrations'],
      },
      {
        id: 'mail',
        label: 'Mail & calendar',
        description: 'Mail and calendar accounts and Google OAuth.',
        namespaces: ['email', 'calendar', 'google'],
      },
      {
        id: 'people',
        label: 'People & channels',
        description: 'Who a channel message belongs to, and each channel\'s defaults.',
        namespaces: [],
      },
    ],
  },
  {
    id: 'schedules',
    label: 'Schedules & Alerts',
    scope: 'notifications, check-ins, watchers',
    description: 'Push notifications, occasion reminders, scheduled check-ins, automation, and watchers.',
    sections: [
      {
        id: 'schedules',
        label: 'Schedules & Alerts',
        description: 'Push notifications, alerts, and occasion reminders.',
        namespaces: ['notifications', 'push', 'occasions'],
      },
      {
        id: 'checkins',
        label: 'Check-ins',
        description: 'GoodVibes checks in on a schedule and tells you what is worth knowing.',
        namespaces: ['checkin'],
      },
      {
        id: 'automation',
        label: 'Automation & watchers',
        description: 'Scheduled routines, condition triggers, and process watchers.',
        namespaces: ['automation', 'watchers'],
      },
    ],
  },
  {
    id: 'network',
    label: 'Network & Devices',
    scope: 'LAN, HTTPS, Tailscale, cluster',
    description: 'LAN listeners, HTTPS certificates, Tailscale, Cloudflare, relay, paired devices, and cluster peers.',
    sections: [
      {
        id: 'network',
        label: 'Network',
        description: 'How devices reach your daemon: LAN listeners, Tailscale, Cloudflare, and relay.',
        namespaces: ['network', 'httpListener', 'controlPlane', 'web', 'relay', 'cloudflare'],
      },
      {
        id: 'secure-address',
        label: 'Secure address',
        description: 'An https address for phones, so the microphone, push, installing the app, the camera and passkeys work: a domain you own (Let\'s Encrypt), a certificate you made, Tailscale, or GoodVibes\' own certificate. Plain http keeps working either way.',
        namespaces: ['secureAddress'],
        alsoShows: ['controlPlane.lanHttps.enabled', 'controlPlane.lanHttps.port', 'cloudflare.apiTokenRef'],
      },
      {
        id: 'devices',
        label: 'Devices & cluster',
        description: 'Paired devices, tokens, fleet, cluster peers, and this computer\'s power.',
        namespaces: ['device', 'fleet', 'cluster', 'power'],
      },
    ],
  },
  {
    id: 'payments',
    label: 'Payments & Spend',
    scope: 'cards, limits, budgets',
    description: 'Payment cards, spending limits, confirmation windows, budgets, and provider usage.',
    sections: [
      {
        id: 'payments',
        label: 'Payments & Spend',
        description: 'Payment cards, spending limits, approval windows, and budgets.',
        namespaces: ['payments'],
      },
      {
        id: 'usage',
        label: 'Provider usage',
        description: 'What each provider has used.',
        namespaces: [],
      },
    ],
  },
  {
    id: 'daemon',
    label: 'Daemon & Telemetry',
    scope: 'OTLP, updates, diagnostics',
    description: 'Daemon lifecycle, background service, runtime limits, OTLP telemetry, diagnostics, and updates.',
    sections: [
      {
        id: 'daemon',
        label: 'Daemon & Telemetry',
        description: 'Daemon settings, background service, runtime limits, OTLP telemetry, diagnostics, and updates.',
        namespaces: ['daemon', 'service', 'runtime', 'telemetry', 'diagnostics', 'update'],
      },
      {
        id: 'about',
        label: 'About & status',
        description: 'Your daemon, this browser\'s connection to it, and local sign-in.',
        namespaces: [],
      },
      {
        id: UNCLAIMED_SETTINGS_SECTION,
        label: 'Other settings',
        description: 'Settings reported by the daemon outside the known categories.',
        namespaces: [],
      },
    ],
  },
];

interface SectionPlace {
  readonly topic: SettingTopicId;
  readonly section: SettingSection;
}

const PLACE_BY_NAMESPACE = new Map<string, SectionPlace>();
let unclaimedPlace: SectionPlace | undefined;
for (const topic of SETTING_TOPICS) {
  for (const section of topic.sections) {
    if (section.id === UNCLAIMED_SETTINGS_SECTION) unclaimedPlace = { topic: topic.id, section };
    for (const namespace of section.namespaces) PLACE_BY_NAMESPACE.set(namespace, { topic: topic.id, section });
  }
}
const UNCLAIMED_PLACE: SectionPlace = unclaimedPlace ?? { topic: 'daemon', section: SETTING_TOPICS[SETTING_TOPICS.length - 1]!.sections[0]! };

/** The section that shows a namespace; namespaces no section lists fall back to the unclaimed section. */
export function sectionOfNamespace(namespace: string): SectionPlace {
  return PLACE_BY_NAMESPACE.get(namespace) ?? UNCLAIMED_PLACE;
}

/**
 * Where a setting is filed: its topic and the label of its section, the label a
 * settings row shows beside the key (`Look & Feel · display.showThinking`).
 */
export function topicOf(key: ConfigKey | string): { readonly topic: SettingTopicId; readonly section: string; readonly sectionId: string } {
  const namespace = key.split('.', 1)[0] ?? key;
  const place = sectionOfNamespace(namespace);
  return { topic: place.topic, section: place.section.label, sectionId: place.section.id };
}
