/**
 * The settings dialog's pages and sections (design doc "Navigation map",
 * "Settings dialog sections"). Pure data and search logic, no React.
 *
 * The twelve pages, their sections, their two-word names, their muted scope
 * lines, their one-line descriptions and the config namespaces each section
 * shows are the engine's one list of setting topics
 * (platform/config/setting-topics.ts SETTING_TOPICS), which the terminal
 * programs file every setting under too, so a setting is under the same topic
 * everywhere.
 *
 * A page's namesake section (the one sharing its id, always first) renders
 * under the page title with no heading of its own; every further section
 * carries its own heading. A `?settings=<section>` link opens the section's
 * page and scrolls to it.
 */
import { SETTING_TOPICS, UNCLAIMED_SETTINGS_SECTION, type SettingTopicId } from '@goodvibes/engine/platform/platform/config/setting-topics';
import type { SettingsGroupModel } from '../../../lib/settings-model';
import { filterSettingsModel, matchesEveryWord, searchWords } from '../../../lib/settings-model';

export type SettingsSectionId =
  | 'look-and-feel'
  | 'models'
  | 'decision-models'
  | 'safety'
  | 'credentials'
  | 'tools'
  | 'sessions'
  | 'memory'
  | 'account'
  | 'voice'
  | 'channels'
  | 'mail'
  | 'people'
  | 'schedules'
  | 'checkins'
  | 'automation'
  | 'network'
  | 'secure-address'
  | 'devices'
  | 'payments'
  | 'usage'
  | 'daemon'
  | 'about'
  | 'all';

/** The twelve pages the nav lists: the setting topics. Each page's id is also its first section's id. */
export type SettingsPageId = SettingTopicId;

export interface SettingsPageDef {
  id: SettingsPageId;
  label: string;
  /** Short muted scope line listing the concrete areas inside this category. */
  scope: string;
  /** One line under the page title. */
  description: string;
}

export const SETTINGS_PAGES: readonly SettingsPageDef[] = SETTING_TOPICS.map((topic) => ({
  id: topic.id,
  label: topic.label,
  scope: topic.scope,
  description: topic.description,
}));

export interface SettingsSectionDef {
  id: SettingsSectionId;
  /** The section's heading inside its page, and its name in search. */
  label: string;
  /** The page that holds the section. */
  page: SettingsPageId;
  /** One line under the section heading. */
  description: string;
  /** Config namespaces rendered in this section, in order. */
  namespaces: readonly string[];
  /** Extra search words. */
  keywords: readonly string[];
  /** Names of the hand-built settings the section shows, searchable. */
  items: readonly string[];
}

/** What the browser adds to each section: its search words and the hand-built settings it shows. */
const SECTION_SEARCH: Readonly<Record<SettingsSectionId, { keywords: readonly string[]; items: readonly string[] }>> = {
  'look-and-feel': {
    keywords: ['general', 'appearance', 'theme', 'dark', 'light', 'neon', 'density', 'compact', 'layout', 'prompt', 'statusline', 'behavior'],
    items: ['Theme', 'GoodVibes Neon', 'Density', 'Language', 'Reduce motion', 'Line numbers in code blocks'],
  },
  models: {
    keywords: ['model', 'provider', 'harness', 'claude-code', 'codex', 'antigravity', 'muse', 'opencode', 'acp', 'llm', 'ai', 'route', 'routing', 'effort', 'thinking', 'context', 'price', 'openai', 'anthropic', 'meta', 'failover', 'fallback', 'backup', 'cache', 'batch', 'web search'],
    items: ['Current model', 'Session harness', 'Providers', 'Models', 'Sign-in routes', 'Browse models'],
  },
  'decision-models': {
    keywords: ['judgment', 'decision', 'jev', 'policy', 'hybrid', 'deadline', 'fallback', 'backup', 'volume', 'advanced', 'decision model'],
    items: ['Decision models', 'Decision call-volume alerts'],
  },
  safety: {
    keywords: ['permissions', 'approval', 'approve', 'allow', 'deny', 'ask', 'when goodvibes asks', 'mode', 'jev', 'yolo', 'sandbox', 'bwrap', 'egress', 'policy', 'security', 'safety', 'danger'],
    items: ['Approval mode', 'Ask me', 'Jev decides', 'Just vibes', 'YOLO', 'Approval rules', 'Sandbox'],
  },
  credentials: {
    keywords: ['secret', 'secrets', 'key', 'api key', 'subscription', 'accounts', 'store', 'redaction', 'at rest'],
    items: ['Credential status', 'Accounts and subscriptions'],
  },
  tools: {
    keywords: ['tool', 'tools', 'mcp', 'server', 'codemode', 'agent', 'agents', 'subagent', 'subagents', 'harness', 'claude-code', 'codex', 'antigravity', 'muse', 'opencode', 'acp', 'fleet', 'orchestration', 'planner', 'contract', 'wrfc', 'worktree', 'worktrees', 'helper', 'fetch', 'browser'],
    items: ['Tool servers (MCP)', 'Subagents', 'Agent & fleet worker harness', 'Worktrees'],
  },
  sessions: {
    keywords: ['session', 'sessions', 'history', 'rewind', 'checkpoint', 'checkpoints', 'compaction', 'detach', 'hosted', 'storage'],
    items: ['Hosted sessions', 'Checkpoints', 'Storage'],
  },
  memory: {
    keywords: ['provenance', 'consolidation', 'remember', 'recall', 'knowledge', 'learning', 'diagnostics'],
    items: ['Memory provenance chips', 'Memory diagnostics'],
  },
  account: {
    keywords: ['sign in', 'login', 'password', 'token', 'auth', 'passkey', 'step-up', 'profile', 'owner profile', 'admin'],
    items: ['Sign in', 'Sign-in code', 'Current sign-in', 'Step-up verification', 'Owner profile'],
  },
  voice: {
    keywords: ['speech', 'audio', 'microphone', 'mic', 'dictation', 'wake', 'wake word', 'stt', 'tts'],
    items: ['Voice input', 'Wake word', 'Browser dictation'],
  },
  channels: {
    keywords: ['channel', 'channels', 'telegram', 'discord', 'slack', 'whatsapp', 'matrix', 'signal', 'ntfy', 'webhook', 'surfaces', 'integrations', 'conversation gate'],
    items: ['Telegram delegated intake', 'Telegram cursor recovery'],
  },
  mail: {
    keywords: ['mail', 'email', 'imap', 'smtp', 'calendar', 'google', 'outlook', 'inbox'],
    items: ['Mail and calendar accounts'],
  },
  people: {
    keywords: ['principals', 'identity', 'channel', 'binding', 'profiles'],
    items: ['Principals', 'Channel profiles'],
  },
  schedules: {
    keywords: ['notifications', 'push', 'install', 'alert', 'alerts', 'reminder', 'reminders', 'occasions', 'dates'],
    items: ['Push notifications', 'Install'],
  },
  checkins: {
    keywords: ['check-in', 'checkin', 'check-ins', 'proactive', 'schedule', 'quiet hours', 'cadence'],
    items: ['Check-in settings', 'Run check-in now', 'Recent receipts'],
  },
  automation: {
    keywords: ['automation', 'routines', 'triggers', 'watchers', 'supervision', 'ci', 'schedule'],
    items: ['Automation routines', 'Watchers and triggers'],
  },
  network: {
    keywords: ['lan', 'tailscale', 'cloudflare', 'tunnel', 'worker', 'https', 'serve', 'relay', 'port', 'listener', 'control plane'],
    items: ['Tailscale', 'Cloudflare'],
  },
  'secure-address': {
    keywords: ['https', 'certificate', 'tls', 'ssl', 'lets encrypt', 'letsencrypt', 'acme', 'domain', 'dns', 'cloudflare', 'tailscale', 'phone', 'microphone', 'push', 'install', 'passkey', 'secure'],
    items: ['Secure address', 'In force now', 'A certificate for a domain you own (Let\'s Encrypt)', 'A certificate you made', 'Tailscale', 'GoodVibes\' own certificate'],
  },
  devices: {
    keywords: ['pair', 'pairing', 'phone', 'device', 'devices', 'qr', 'revoke', 'keep awake', 'sleep', 'power', 'fleet', 'cluster'],
    items: ['Paired devices', 'Power', 'This browser as a phone node'],
  },
  payments: {
    keywords: ['payment', 'payments', 'card', 'cards', 'spend', 'limit', 'limits', 'budget', 'budgets', 'cvv', 'veto'],
    items: ['Payment cards', 'Approval windows', 'Repeat purchases'],
  },
  usage: {
    keywords: ['usage', 'cost', 'spend', 'tokens', 'provider usage'],
    items: ['Provider usage'],
  },
  daemon: {
    keywords: ['daemon', 'service', 'runtime', 'telemetry', 'otlp', 'otel', 'diagnostics', 'update', 'updates', 'timezone', 'features'],
    items: ['Daemon updates', 'Telemetry', 'Diagnostics'],
  },
  about: {
    keywords: ['version', 'status', 'daemon', 'origin', 'realtime', 'diagnostics', 'local sign-in'],
    items: ['Daemon status', 'Connection', 'Local sign-in'],
  },
  all: {
    keywords: ['other settings', 'all settings', 'config', 'key', 'schema'],
    items: [],
  },
};

function isSectionId(id: string): id is SettingsSectionId {
  return Object.hasOwn(SECTION_SEARCH, id);
}

export const SETTINGS_SECTIONS: readonly SettingsSectionDef[] = SETTING_TOPICS.flatMap((topic) => topic.sections.flatMap((section): SettingsSectionDef[] => {
  if (!isSectionId(section.id)) return [];
  return [{
    id: section.id,
    label: section.label,
    page: topic.id,
    description: section.description,
    namespaces: section.namespaces,
    keywords: SECTION_SEARCH[section.id].keywords,
    items: SECTION_SEARCH[section.id].items,
  }];
}));

const SECTION_BY_ID = new Map(SETTINGS_SECTIONS.map((s) => [s.id, s]));
const PAGE_BY_ID = new Map(SETTINGS_PAGES.map((p) => [p.id, p]));

/** The order sections render in on their page: the topic's own order. */
const PAGE_SECTION_ORDER: ReadonlyMap<SettingsPageId, readonly SettingsSectionId[]> = new Map(
  SETTING_TOPICS.map((topic) => [topic.id, topic.sections.map((section) => section.id).filter(isSectionId)]),
);
const pageSectionOrder = (id: SettingsPageId): readonly SettingsSectionId[] => PAGE_SECTION_ORDER.get(id) ?? [];

export function settingsPage(id: SettingsPageId): SettingsPageDef {
  return PAGE_BY_ID.get(id) ?? SETTINGS_PAGES[0];
}

/** The page a section lives on. */
export function pageOfSection(id: SettingsSectionId): SettingsPageId {
  return settingsSection(id).page;
}

/** A page's sections, in the order they render. */
export function sectionsOfPage(id: SettingsPageId): SettingsSectionDef[] {
  return pageSectionOrder(id).map((sectionId) => settingsSection(sectionId));
}

/** Old or alternate section names that deep links may carry. */
const SECTION_ALIASES: ReadonlyMap<string, SettingsSectionId> = new Map<string, SettingsSectionId>([
  ['general', 'look-and-feel'],
  ['permissions', 'safety'],
  ['notifications', 'schedules'],
  ['admin', 'account'],
  ['providers', 'models'],
  ['principals', 'people'],
  ['pairing', 'devices'],
  ['advanced', 'daemon'],
  ['checkin', 'checkins'],
  ['https', 'secure-address'],
]);

export const DEFAULT_SETTINGS_SECTION: SettingsSectionId = 'look-and-feel';

/** The section a `?settings=` value names; unknown values open Look & Feel. */
export function resolveSettingsSection(raw: string | null | undefined): SettingsSectionId {
  const key = (raw ?? '').trim();
  if (SECTION_BY_ID.has(key as SettingsSectionId)) return key as SettingsSectionId;
  return SECTION_ALIASES.get(key) ?? DEFAULT_SETTINGS_SECTION;
}

export function settingsSection(id: SettingsSectionId): SettingsSectionDef {
  return SECTION_BY_ID.get(id) ?? SETTINGS_SECTIONS[0];
}

const NAMESPACE_OWNER = new Map<string, SettingsSectionId>();
for (const section of SETTINGS_SECTIONS) {
  for (const ns of section.namespaces) NAMESPACE_OWNER.set(ns, section.id);
}

/** The section that renders a config namespace ("Other settings" for anything unknown). */
export function sectionForNamespace(namespace: string): SettingsSectionId {
  return NAMESPACE_OWNER.get(namespace) ?? 'all';
}

/** The config groups a section renders, in its declared order ("Other settings": everything unclaimed). */
export function groupsForSection(id: SettingsSectionId, groups: readonly SettingsGroupModel[]): SettingsGroupModel[] {
  if (id === UNCLAIMED_SETTINGS_SECTION) return groups.filter((g) => !NAMESPACE_OWNER.has(g.id));
  const order = settingsSection(id).namespaces;
  return order
    .map((ns) => groups.find((g) => g.id === ns))
    .filter((g): g is SettingsGroupModel => Boolean(g));
}

export interface SectionMatch {
  id: SettingsSectionId;
  /** The label, a keyword or a hand-built setting matched: show the whole section. */
  whole: boolean;
  /** How many schema settings in the section match the query. */
  settingCount: number;
}

function countSettings(groups: readonly SettingsGroupModel[]): number {
  return groups.reduce(
    (n, g) => n + g.plainRows.length + g.rawRows.length
      + g.featureUnits.reduce((m, u) => m + Math.max(1, u.fields.length), 0),
    0,
  );
}

/**
 * Sections that match a search query, in nav order. With an empty query every
 * section matches whole. `groups` is the full config model (possibly empty
 * while config is loading or refused, then only labels and words match).
 */
export function matchSettingsSections(query: string, groups: readonly SettingsGroupModel[]): SectionMatch[] {
  const words = searchWords(query);
  if (words.length === 0) return SETTINGS_SECTIONS.map((s) => ({ id: s.id, whole: true, settingCount: 0 }));
  const out: SectionMatch[] = [];
  for (const section of SETTINGS_SECTIONS) {
    const page = settingsPage(section.page);
    const scopeTerms = section.id === page.id ? [page.label, page.scope] : [];
    // Every word of the query, in any order, among the section's name, scope, search words and settings.
    const whole = matchesEveryWord([section.label, ...scopeTerms, ...section.keywords, ...section.items], words);
    const filtered = filterSettingsModel(groupsForSection(section.id, groups), query);
    const settingCount = countSettings(filtered);
    if (whole || settingCount > 0) out.push({ id: section.id, whole, settingCount });
  }
  return out;
}

export interface PageMatch {
  id: SettingsPageId;
  /** The page's sections that match, in render order. */
  sections: SectionMatch[];
  /** Matching schema settings across the page. */
  settingCount: number;
}

/** Pages with at least one matching section, in nav order, from section matches. */
export function matchSettingsPages(matches: readonly SectionMatch[]): PageMatch[] {
  const byId = new Map(matches.map((m) => [m.id, m]));
  const out: PageMatch[] = [];
  for (const page of SETTINGS_PAGES) {
    const sections = pageSectionOrder(page.id)
      .map((id) => byId.get(id))
      .filter((m): m is SectionMatch => Boolean(m));
    if (sections.length === 0) continue;
    out.push({ id: page.id, sections, settingCount: sections.reduce((n, m) => n + m.settingCount, 0) });
  }
  return out;
}
