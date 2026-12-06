/**
 * command-palette.ts, the one help list both terminal apps open: `?`, `/help`,
 * `/commands` and Ctrl+P all open it.
 *
 * Every registered slash command, built live from the registry so it can never
 * drift from the real command set, and then the keyboard shortcuts as the last
 * group, read from the app's live key table. With no query the palette shows
 * four curated groups (Suggested, Session, Views, Settings), every other
 * command, and the shortcuts; typing filters across names, aliases, titles,
 * descriptions, categories and search words (an app adds its own, such as the
 * TUI's former view names "fleet", "tokens" and "git", which find the modal
 * that holds them now). A curated name the app does not register is skipped.
 * Each row is a plain title with the slash command (or the key) right-aligned
 * and dim, so the palette also teaches it.
 *
 * Suggested learns from what you use, kept across restarts in the app's
 * `palette-usage.json` beside its input history; until it has something to
 * learn from it offers a sensible starting set. Every other command is listed
 * under the task it serves (COMMAND_TASK_GROUPS), and Ctrl+] jumps group to group.
 *
 * Enter runs the selected command; a described command opens its guided
 * path (what do you want to do, then its blanks). Another command that needs
 * arguments (and tab, for any command) fills the composer instead so the
 * arguments can be typed.
 */

import { readCommandDiscovery, type CommandDiscoveryReading } from '@goodvibes/engine/platform/platform/routing';
import type { InputToken } from '@goodvibes/engine/platform/platform/core';
import type { SurfaceModal, SurfaceModalHost } from './surface-modal-host.js';
import type { SurfaceLayer } from './renderer/surface-kit.js';
import { renderCommandPalette } from './renderer/command-palette.js';
import { isTextBackspace } from './delete-key-policy.js';
import { readFileSync } from 'node:fs';
import { logger, summarizeError, writeFileAtomic } from '@goodvibes/engine/platform/platform/utils';
import type { PaletteEntry, PaletteGroup, PaletteRunMode, PaletteSection, PaletteView } from './command-palette-types.js';
export type { PaletteEntry, PaletteGroup, PaletteRunMode, PaletteSection, PaletteView, ShortcutGroup } from './command-palette-types.js';

/** What the palette reads from a registered command (both apps' registries hold this much). */
export interface PaletteCommand {
  readonly name: string;
  readonly description: string;
  readonly aliases?: readonly string[] | undefined;
  readonly argsHint?: string | undefined;
  readonly usage?: string | undefined;
  /** Present on a command built with `defineCommand`: Enter opens its guided path. */
  readonly described?: PaletteDescribed | undefined;
}

/** What the palette reads from a command's description (command-actions/types.ts `CommandDescription`). */
export interface PaletteDescribed {
  readonly title: string;
  readonly summary: string;
  readonly actions: readonly { readonly label: string }[];
}

/** One keyboard shortcut as the app's key table states it. */
export interface PaletteShortcut {
  /** The key or chord as the person presses it ("Ctrl+P", "Shift+Tab"). */
  readonly key: string;
  /** What it does, in a sentence. */
  readonly description: string;
  /** More about it, shown in the detail pane (the file a key is changed in). */
  readonly detail?: string | undefined;
}

interface CuratedEntry {
  readonly title: string;
  readonly group: Exclude<PaletteGroup, 'Pinned' | 'Recent' | 'Suggested' | 'Commands'>;
  readonly keywords?: readonly string[];
  readonly right?: string;
}

/**
 * The curated groups, by command name. A name that is not registered in this
 * build is skipped, so the table never shows a command that does not exist.
 */
// Only commands that remain (the others' actions are in the places). Every row comes from the registry, so a command
// that is not registered is never listed, whatever this table names.
const CURATED: ReadonlyArray<readonly [string, CuratedEntry]> = [
  ['resume', { title: 'Resume a session', group: 'Session', keywords: ['open', 'load'] }],
  ['clear', { title: 'Clear the conversation', group: 'Session', keywords: ['new', 'reset'] }],
  ['compact', { title: 'Compact context', group: 'Session', keywords: ['summarize', 'tokens'] }],
  ['agents', { title: 'Agents', group: 'Views', keywords: ['hosted', 'acp', 'claude code', 'codex', 'opencode', 'steer', 'stop'] }],
  ['changes', { title: 'See changes', group: 'Views', keywords: ['files', 'stage', 'commit', 'hunk'] }],
  ['settings', { title: 'Settings', group: 'Settings', keywords: ['preferences', 'options', 'theme'] }],
  ['model', { title: 'Switch model', group: 'Settings', keywords: ['provider', 'llm'] }],
];

/** Rows that run a command with words already given, placed in a curated group. */
const CURATED_LINES: ReadonlyArray<{ readonly id: string; readonly command: string; readonly args: readonly string[]; readonly title: string; readonly summary: string; readonly group: Exclude<PaletteGroup, 'Pinned' | 'Recent' | 'Suggested' | 'Commands' | 'Keyboard shortcuts'>; readonly keywords: readonly string[] }> = [
  {
    id: 'settings:permissions.mode', command: 'settings', args: ['open', 'permissions.mode'],
    title: 'Change when GoodVibes asks', summary: 'Opens settings at your setting for when GoodVibes asks: Ask me, Jev decides, Just vibes or YOLO.',
    group: 'Settings', keywords: ['permissions', 'mode', 'approval', 'ask', 'jev', 'yolo', 'how often'],
  },
];

/**
 * The task groups both apps sort their commands into (the palette, the
 * command reference): what a person came to do. Commands outside the curated
 * groups are listed under these in this order; a command no app placed falls
 * under `More commands`.
 */
export const COMMAND_TASK_GROUPS = {
  sessions: 'Sessions and history',
  code: 'Change code',
  check: 'Run and check',
  agents: 'Agents and work',
  models: 'Models and providers',
  knowledge: 'Memory and knowledge',
  channels: 'Channels and devices',
  tools: 'Tools and extensions',
  settings: 'Settings and safety',
  help: 'Help and setup',
} as const;
const TASK_ORDER: readonly string[] = Object.values(COMMAND_TASK_GROUPS);
const MORE_COMMANDS = 'More commands';

/** A command's own group (`defineCommand`'s `group`, as the Agent reports it) read as the task it serves. */
const GROUP_TASKS: Readonly<Record<string, string>> = {
  Agent: COMMAND_TASK_GROUPS.agents, Agents: COMMAND_TASK_GROUPS.agents, Work: COMMAND_TASK_GROUPS.agents, Automation: COMMAND_TASK_GROUPS.agents,
  Conversation: COMMAND_TASK_GROUPS.sessions, Shell: COMMAND_TASK_GROUPS.sessions, Sessions: COMMAND_TASK_GROUPS.sessions,
  Changes: COMMAND_TASK_GROUPS.code, Editor: COMMAND_TASK_GROUPS.code,
  Health: COMMAND_TASK_GROUPS.check,
  Models: COMMAND_TASK_GROUPS.models, Providers: COMMAND_TASK_GROUPS.models,
  Knowledge: COMMAND_TASK_GROUPS.knowledge, Memory: COMMAND_TASK_GROUPS.knowledge,
  Channels: COMMAND_TASK_GROUPS.channels, Notifications: COMMAND_TASK_GROUPS.channels, Inbox: COMMAND_TASK_GROUPS.channels, Devices: COMMAND_TASK_GROUPS.channels, Personal: COMMAND_TASK_GROUPS.channels,
  Extensions: COMMAND_TASK_GROUPS.tools, Tools: COMMAND_TASK_GROUPS.tools, Services: COMMAND_TASK_GROUPS.tools,
  Settings: COMMAND_TASK_GROUPS.settings, Permissions: COMMAND_TASK_GROUPS.settings, Security: COMMAND_TASK_GROUPS.settings, Payments: COMMAND_TASK_GROUPS.settings, You: COMMAND_TASK_GROUPS.settings, Experience: COMMAND_TASK_GROUPS.settings, Display: COMMAND_TASK_GROUPS.settings,
  Setup: COMMAND_TASK_GROUPS.help, Product: COMMAND_TASK_GROUPS.help, Platform: COMMAND_TASK_GROUPS.help, Help: COMMAND_TASK_GROUPS.help,
};

/** Commands registered with others of a different task (the shell's core set), placed by name. */
const NAME_TASKS: Readonly<Record<string, string>> = {
  help: COMMAND_TASK_GROUPS.help, commands: COMMAND_TASK_GROUPS.help, keybindings: COMMAND_TASK_GROUPS.settings, theme: COMMAND_TASK_GROUPS.settings,
};

/** The task group a command is listed under: by name when placed so, else its category when that is a task group, else its own group's task. */
export function commandTaskGroup(category: string, name?: string): string {
  if (name !== undefined && Object.hasOwn(NAME_TASKS, name)) return NAME_TASKS[name]!;
  return TASK_ORDER.includes(category) ? category : (Object.hasOwn(GROUP_TASKS, category) ? GROUP_TASKS[category]! : MORE_COMMANDS);
}

/** The Suggested group before there is any usage to learn from. */
const DEFAULT_SUGGESTED = ['changes', 'model', 'compact'];
const SUGGESTED_COUNT = 3;
const RECENT_COUNT = 6;
const RECENCY_HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000;

interface PaletteUsageRecord {
  readonly count: number;
  readonly lastUsedAt: number;
}

/** How often and how recently each command was run from the palette, plus pinned command IDs. */
const usage = new Map<string, PaletteUsageRecord>();
const pinned = new Set<string>();
/** The file the counts and pins are kept in (beside input history), and whether it has been read. */
let usageFile: string | undefined;
let usageLoaded = false;

function recencyFrequencyScore(record: PaletteUsageRecord, now: number): number {
  const ageMs = Math.max(0, now - record.lastUsedAt);
  const decay = 1 / (1 + ageMs / RECENCY_HALF_LIFE_MS);
  return record.count * decay;
}

function persistPaletteUsage(): void {
  if (usageFile === undefined) return;
  try {
    const now = Date.now();
    // Keep the top 50 by recency-weighted frequency plus all pinned entries so the file stays small.
    const keptUsage = Object.fromEntries(
      [...usage.entries()]
        .sort((a, b) => recencyFrequencyScore(b[1], now) - recencyFrequencyScore(a[1], now) || b[1].lastUsedAt - a[1].lastUsedAt)
        .slice(0, 50),
    );
    const payload = { version: 2, usage: keptUsage, pinned: [...pinned] };
    writeFileAtomic(usageFile, `${JSON.stringify(payload)}\n`, { mkdirp: true });
  } catch (error) {
    logger.warn('Command palette usage was not saved', { error: summarizeError(error) });
  }
}

/** Read the kept counts and pins once per process; supports both v1 `{ id: count }` and v2 `{ version: 2, usage, pinned }`. */
function loadPaletteUsage(path: string | undefined): void {
  if (path === undefined || (usageLoaded && usageFile === path)) return;
  usageFile = path;
  usageLoaded = true;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null) return;
    const obj = parsed as Record<string, unknown>;
    if (obj['version'] === 2 && typeof obj['usage'] === 'object' && obj['usage'] !== null) {
      for (const [id, raw] of Object.entries(obj['usage'] as Record<string, unknown>)) {
        if (typeof raw !== 'object' || raw === null) continue;
        const rec = raw as Record<string, unknown>;
        const count = typeof rec['count'] === 'number' && Number.isFinite(rec['count']) && rec['count'] > 0 ? Math.floor(rec['count']) : 0;
        const lastUsedAt = typeof rec['lastUsedAt'] === 'number' && Number.isFinite(rec['lastUsedAt']) ? rec['lastUsedAt'] : 0;
        if (count > 0) {
          const prev = usage.get(id);
          usage.set(id, { count: Math.max(prev?.count ?? 0, count), lastUsedAt: Math.max(prev?.lastUsedAt ?? 0, lastUsedAt) });
        }
      }
      if (Array.isArray(obj['pinned'])) {
        for (const id of obj['pinned']) {
          if (typeof id === 'string' && id.trim().length > 0) pinned.add(id);
        }
      }
      return;
    }
    // Backwards compatibility with v1 flat `{ "<id>": count }` files.
    for (const [id, count] of Object.entries(obj)) {
      if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
        const prev = usage.get(id);
        usage.set(id, { count: Math.max(prev?.count ?? 0, Math.floor(count)), lastUsedAt: prev?.lastUsedAt ?? 0 });
      }
    }
  } catch { /* no file yet, or not JSON: Suggested starts from its default set */ }
}

/** Count one run from the palette; with a usage file, the counts and pins are persisted atomically. */
export function recordPaletteUse(id: string, now = Date.now()): void {
  const prev = usage.get(id);
  usage.set(id, { count: (prev?.count ?? 0) + 1, lastUsedAt: now });
  persistPaletteUsage();
}

/** Toggle pin status for a command id, returning true when now pinned. */
export function togglePalettePin(id: string): boolean {
  if (pinned.has(id)) pinned.delete(id);
  else pinned.add(id);
  persistPaletteUsage();
  return pinned.has(id);
}

/** Whether a command id is currently pinned in the palette. */
export function isPalettePinned(id: string): boolean {
  return pinned.has(id);
}

/** Test hook. */
export function resetPaletteUsageForTests(): void {
  usage.clear();
  pinned.clear();
  usageFile = undefined;
  usageLoaded = false;
}

function hasRequiredArgs(command: PaletteCommand): boolean {
  // A described command asks for what it needs: Enter opens its guided path.
  if (command.described) return false;
  const hint = command.argsHint ?? command.usage ?? '';
  return /<[^>]+>/.test(hint.replace(/\[[^\]]*\]/g, ''));
}

/** The first clause of a text, for a title. */
function firstClause(text: string): string {
  const first = text.split(/(?<=[.;])\s/)[0]!.replace(/[.;]$/, '');
  return first.length > 0 ? first : text;
}

/** Title for a command outside the curated table: its description's title, else its description's first clause. */
function titleOf(command: PaletteCommand): string {
  if (command.described?.title) return command.described.title;
  const text = command.description.trim();
  return text ? firstClause(text) : `/${command.name}`;
}

/** The one sentence the detail pane and the narrow screen show: the description's summary, else its first sentence. */
function summaryOf(command: PaletteCommand): string {
  if (command.described?.summary) return command.described.summary;
  const text = command.description.trim();
  return text.split(/(?<=[.;])\s/)[0] ?? text;
}

/**
 * Build the palette's entries from the registered commands and the app's
 * keyboard shortcuts. `extraKeywords` adds an app's own search words to a
 * command (the TUI's former view names).
 */
export function buildPaletteEntries(
  commands: readonly PaletteCommand[],
  categories: ReadonlyMap<string, string>,
  extraKeywords: ReadonlyMap<string, readonly string[]> = new Map(),
  shortcuts: readonly PaletteShortcut[] = [],
): PaletteEntry[] {
  const curated = new Map(CURATED);
  const entries: PaletteEntry[] = [];
  for (const command of commands) {
    const c = curated.get(command.name);
    const extra = extraKeywords.get(command.name) ?? [];
    entries.push({
      id: command.name,
      kind: 'command',
      title: c?.title ?? titleOf(command),
      summary: summaryOf(command),
      description: command.description,
      category: categories.get(command.name) ?? 'Other',
      group: c?.group ?? 'Commands',
      aliases: command.aliases ?? [],
      keywords: [...extra, ...(c?.keywords ?? [])],
      actions: command.described?.actions.map((action) => action.label) ?? [],
      ...(command.argsHint ?? command.usage ? { argsHint: command.argsHint ?? command.usage } : {}),
      needsArgs: hasRequiredArgs(command),
      right: c?.right ?? `/${command.name}`,
    });
  }
  // Curated entries in table order, the rest alphabetically by name.
  const order = new Map(CURATED.map(([name], index) => [name, index]));
  entries.sort((a, b) => {
    const oa = order.get(a.id);
    const ob = order.get(b.id);
    if (oa !== undefined && ob !== undefined) return oa - ob;
    if (oa !== undefined) return -1;
    if (ob !== undefined) return 1;
    return a.id.localeCompare(b.id);
  });
  // Rows that are a command with its words, for a command this build registers.
  const registered = new Set(commands.map((command) => command.name));
  const after = new Map<string, number>();
  for (const line of CURATED_LINES) {
    if (!registered.has(line.command)) continue;
    const entry: PaletteEntry = {
      id: line.id, kind: 'command', title: line.title, summary: line.summary, description: line.summary,
      category: categories.get(line.command) ?? 'Other', group: line.group, aliases: [], keywords: line.keywords,
      // The whole line it runs, so the row teaches what to type; the row's title wraps to make room.
      actions: [], needsArgs: false, right: `/${line.command} ${line.args.join(' ')}`, line: { command: line.command, args: line.args },
    };
    // After the last curated row of its group, so it reads with its neighbours.
    const index = entries.reduce((last, candidate, at) => candidate.group === line.group ? at : last, -1);
    entries.splice(index + 1 + (after.get(line.group) ?? 0), 0, entry);
    after.set(line.group, (after.get(line.group) ?? 0) + 1);
  }
  // The keyboard shortcuts, last, in the app's own order.
  shortcuts.forEach((shortcut, index) => {
    entries.push({
      id: `key:${index}`,
      kind: 'shortcut',
      title: shortcut.description,
      summary: shortcut.detail ?? shortcut.description,
      description: shortcut.description,
      category: 'Keyboard shortcuts',
      group: 'Keyboard shortcuts',
      aliases: [],
      keywords: [shortcut.key],
      actions: [],
      needsArgs: false,
      right: shortcut.key,
    });
  });
  return entries;
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

function wordScore(entry: PaletteEntry, word: string): number {
  if (entry.kind === 'shortcut') {
    const title = entry.title.toLowerCase();
    const key = entry.right.toLowerCase();
    if (key === word) return 90;
    if (title.split(/[\s/-]+/).some((w) => w.startsWith(word))) return 30;
    if (key.includes(word) || title.includes(word)) return 15;
    return 0;
  }
  const name = entry.id.toLowerCase();
  const title = entry.title.toLowerCase();
  if (name === word) return 100;
  if (name.startsWith(word)) return 80;
  if (entry.aliases.some((a) => a.toLowerCase() === word)) return 75;
  if (entry.aliases.some((a) => a.toLowerCase().startsWith(word))) return 70;
  if (title.split(/[\s/-]+/).some((w) => w.startsWith(word))) return 60;
  if (entry.keywords.some((k) => k.toLowerCase().startsWith(word))) return 55;
  if (name.includes(word) || title.includes(word)) return 40;
  if (entry.keywords.some((k) => k.toLowerCase().includes(word))) return 35;
  if (entry.description.toLowerCase().includes(word)) return 20;
  if (entry.category.toLowerCase().includes(word)) return 10;
  return 0;
}

/** Match score for a query (every word must match somewhere), or 0 for no match. */
export function paletteScore(entry: PaletteEntry, query: string): number {
  const words = query.trim().toLowerCase().replace(/^\//, '').split(/\s+/).filter(Boolean);
  if (words.length === 0) return 1;
  let total = 0;
  for (const word of words) {
    const s = wordScore(entry, word);
    if (s === 0) return 0;
    total += s;
  }
  return total;
}


// ---------------------------------------------------------------------------
// The modal
// ---------------------------------------------------------------------------

export interface CommandPaletteOptions {
  readonly entries: readonly PaletteEntry[];
  readonly onChanged?: () => void;
  /** Run or fill the composer with a command; the palette has already closed. */
  readonly onRun: (entry: PaletteEntry, mode: PaletteRunMode) => void;
  /** Optional live note for a row (e.g. the current model), shown muted after its title. */
  readonly describe?: (id: string) => string | undefined;
}

export class CommandPalette implements SurfaceModal, PaletteView {
  readonly name = 'command-palette';
  private queryValue = '';
  private closed = false;
  private searchTimer: ReturnType<typeof setTimeout> | undefined;
  private searchController: AbortController | undefined;
  private semantic: CommandDiscoveryReading | undefined;
  searching = false;

  get query(): string { return this.queryValue; }
  set query(value: string) { this.setQuery(value); }
  selectedIndex = 0;
  private sectionsCache: { query: string; sections: PaletteSection[] } | null = null;

  constructor(private readonly options: CommandPaletteOptions) {}

  get entries(): readonly PaletteEntry[] {
    return this.options.entries;
  }

  describe(id: string): string | undefined {
    return this.options.describe?.(id);
  }

  isPinned(id: string): boolean {
    return isPalettePinned(id);
  }

  /** The groups shown for the current query. */
  sections(): PaletteSection[] {
    if (this.sectionsCache?.query === this.query) return this.sectionsCache.sections;
    const sections: PaletteSection[] = [];
    const now = Date.now();
    if (this.query.trim().length === 0) {
      const byId = new Map(this.entries.map((e) => [e.id, e]));
      const topEntries = new Set<PaletteEntry>();
      const pinnedEntries: PaletteEntry[] = [];
      for (const id of pinned) {
        const entry = byId.get(id);
        if (entry && entry.kind === 'command' && !topEntries.has(entry)) {
          pinnedEntries.push(entry);
          topEntries.add(entry);
        }
      }
      if (pinnedEntries.length > 0) sections.push({ group: 'Pinned', entries: pinnedEntries });

      const learned = [...usage.entries()]
        .sort((a, b) => recencyFrequencyScore(b[1], now) - recencyFrequencyScore(a[1], now) || b[1].lastUsedAt - a[1].lastUsedAt)
        .map(([id]) => id);
      if (learned.length > 0) {
        const recent: PaletteEntry[] = [];
        for (const id of learned) {
          const entry = byId.get(id);
          if (entry && entry.kind === 'command' && !topEntries.has(entry)) {
            recent.push(entry);
            topEntries.add(entry);
          }
          if (recent.length >= RECENT_COUNT) break;
        }
        if (recent.length > 0) sections.push({ group: 'Recent', entries: recent });
      } else {
        const suggested: PaletteEntry[] = [];
        for (const id of DEFAULT_SUGGESTED) {
          const entry = byId.get(id);
          if (entry && !topEntries.has(entry)) {
            suggested.push(entry);
            topEntries.add(entry);
          }
          if (suggested.length >= SUGGESTED_COUNT) break;
        }
        if (suggested.length > 0) sections.push({ group: 'Suggested', entries: suggested });
      }
      for (const group of ['Session', 'Views', 'Settings'] as const) {
        const entries = this.entries.filter((e) => e.group === group && !topEntries.has(e));
        if (entries.length > 0) sections.push({ group, entries });
      }
      // Every other command under the task it serves, in one order, not one long alphabetical list.
      const rest = this.entries.filter((e) => e.group === 'Commands' && !topEntries.has(e));
      for (const task of [...TASK_ORDER, MORE_COMMANDS]) {
        const entries = rest.filter((e) => commandTaskGroup(e.category, e.id) === task);
        if (entries.length > 0) sections.push({ group: 'Commands', title: task, entries });
      }
      const keys = this.entries.filter((e) => e.group === 'Keyboard shortcuts');
      if (keys.length > 0) sections.push({ group: 'Keyboard shortcuts', entries: keys });
    } else {
      const ranked = this.entries
        .map((entry, index) => {
          const base = paletteScore(entry, this.query);
          if (base <= 0) return { entry, index, score: 0 };
          const pinBoost = entry.kind === 'command' && pinned.has(entry.id) ? 25 : 0;
          const rec = entry.kind === 'command' ? usage.get(entry.id) : undefined;
          const useBoost = rec ? Math.min(15, Math.round(recencyFrequencyScore(rec, now) * 2)) : 0;
          return { entry, index, score: base + pinBoost + useBoost };
        })
        .filter((r) => r.score > 0)
        .sort((a, b) => b.score - a.score || a.index - b.index)
        .map((r) => r.entry);
      const commands = ranked.filter((entry) => entry.kind === 'command');
      const keys = ranked.filter((entry) => entry.kind === 'shortcut');
      const entries = commands.length ? commands : this.semantic?.ids.flatMap(id => this.entries.filter(entry => entry.kind === 'command' && entry.id === id)) ?? [];
      if (entries.length > 0) sections.push({ group: 'Commands', entries });
      if (keys.length > 0) sections.push({ group: 'Keyboard shortcuts', entries: keys });
    }
    this.sectionsCache = { query: this.query, sections };
    return sections;
  }

  /** Entries in display order (what up and down walk). */
  flat(): PaletteEntry[] {
    return this.sections().flatMap((s) => s.entries);
  }

  getSelected(): PaletteEntry | null {
    const flat = this.flat();
    return flat[Math.max(0, Math.min(this.selectedIndex, flat.length - 1))] ?? null;
  }

  setQuery(query: string): void {
    if (query === this.queryValue || this.closed) return;
    this.cancelSearch();
    this.queryValue = query;
    this.selectedIndex = 0;
    this.sectionsCache = null;
    this.semantic = undefined;
    if (!query.trim() || this.entries.some(entry => entry.kind === 'command' && paletteScore(entry, query) > 0)) return;
    this.searching = true;
    const controller = new AbortController();
    this.searchController = controller;
    this.searchTimer = setTimeout(() => {
      this.searchTimer = undefined;
      void this.findSemanticCommands(query, controller);
    }, 250);
  }

  /**
   * The entries are fixed when the palette opens, and a suggestion only names a
   * command: running it resolves the name against the live registry, which
   * reports a command that has gone since by name. So the one check is that
   * this search is still the palette's current one.
   */
  private async findSemanticCommands(query: string, controller: AbortController): Promise<void> {
    const current = () => {
      controller.signal.throwIfAborted();
      if (this.closed || this.query !== query || this.searchController !== controller) throw new Error('Command search changed.');
    };
    try {
      const commands = this.entries.filter((entry) => entry.kind === 'command').map(({ id, title, description, aliases, keywords }) => ({ id, title, description, aliases, keywords }));
      const reading = await readCommandDiscovery({ query, commands }, { signal: controller.signal, assertCurrent: current });
      current();
      this.semantic = reading;
      this.sectionsCache = null;
    } catch { /* Literal results remain available when semantic search is unavailable. */ }
    finally {
      if (this.searchController === controller) {
        this.searching = false;
        this.options.onChanged?.();
      }
    }
  }

  private cancelSearch(): void {
    if (this.searchTimer !== undefined) clearTimeout(this.searchTimer);
    this.searchTimer = undefined;
    this.searchController?.abort();
    this.searchController = undefined;
    this.searching = false;
  }

  onClose(): void {
    this.closed = true;
    this.cancelSearch();
    this.semantic = undefined;
    this.sectionsCache = null;
  }

  move(delta: number): void {
    const count = this.flat().length;
    if (count === 0) return;
    this.selectedIndex = (this.selectedIndex + delta + count) % count;
  }

  /** Select the first row of the next (+1) or previous (-1) group, wrapping around. */
  jumpGroup(delta: 1 | -1): void {
    const starts: number[] = [];
    let at = 0;
    for (const section of this.sections()) {
      if (section.entries.length > 0) starts.push(at);
      at += section.entries.length;
    }
    if (starts.length === 0) return;
    const current = starts.reduce((found, start, index) => (start <= this.selectedIndex ? index : found), 0);
    this.selectedIndex = starts[(current + delta + starts.length) % starts.length]!;
  }

  handleToken(token: InputToken, host: SurfaceModalHost): void {
    if (token.type === 'text') {
      const text = [...token.value].filter((ch) => ch >= ' ' && ch !== '\x7f').join('');
      if (text) this.setQuery(this.query + text);
      return;
    }
    if (token.type !== 'key') return;
    const key = token.logicalName ?? '';
    if (token.ctrl && (key === 'p' || key === 'k')) {
      host.close(this, 'escape');
      return;
    }
    // Ctrl+] jumps to the next group's first row (wrapping); Ctrl+[ to the previous one where the
    // terminal can send it apart from Esc (the kitty keyboard protocol).
    if (token.ctrl && (key === ']' || key === '[')) {
      this.jumpGroup(key === ']' ? 1 : -1);
      return;
    }
    if (token.ctrl && key === 'f') {
      const entry = this.getSelected();
      if (entry && entry.kind === 'command') {
        togglePalettePin(entry.id);
        this.sectionsCache = null;
        this.options.onChanged?.();
      }
      return;
    }
    if (key === 'up') this.move(-1);
    else if (key === 'down') this.move(1);
    else if (key === 'pageup') this.move(-10);
    else if (key === 'pagedown') this.move(10);
    else if (isTextBackspace(key)) this.setQuery(this.query.slice(0, -1));
    else if (key === 'enter' || key === 'tab') {
      const entry = this.getSelected();
      // A shortcut row is read, not run: its key is pressed where it applies.
      if (!entry || entry.kind === 'shortcut') return;
      host.close(this, 'done');
      recordPaletteUse(entry.id);
      this.options.onRun(entry, key === 'tab' || entry.needsArgs ? 'fill' : 'run');
    }
  }

  render(screenWidth: number, screenHeight: number): SurfaceLayer {
    return renderCommandPalette(this, screenWidth, screenHeight);
  }
}

/** What opening the palette needs from an app's shell; both apps pass the same pieces. */
export interface CommandPaletteHost {
  readonly modals: SurfaceModalHost;
  /** The registered commands, read when the palette opens (never a hand-kept list). */
  readonly commands: () => readonly PaletteCommand[] | undefined;
  readonly categories: () => ReadonlyMap<string, string>;
  readonly extraKeywords?: ReadonlyMap<string, readonly string[]> | undefined;
  /** The app's keyboard shortcuts from its live key table: the list's last group. */
  readonly shortcuts?: (() => readonly PaletteShortcut[]) | undefined;
  readonly describe?: ((id: string) => string | undefined) | undefined;
  /** Runs the command as if typed bare: a described command opens its guided path. */
  readonly run: (name: string, args: readonly string[]) => Promise<void>;
  /** Puts `/name ` in the composer, command mode armed, so arguments can be typed. */
  readonly fill: (name: string) => void;
  readonly render: () => void;
  /** Where Suggested's counts are kept across restarts (beside input history); absent: this process only. */
  readonly usageFile?: string | undefined;
}

/** Open the palette over the shell, unless it is already the top modal. */
export function openCommandPaletteOn(host: CommandPaletteHost): void {
  const commands = host.commands();
  if (!commands) return;
  loadPaletteUsage(host.usageFile);
  if (host.modals.top() instanceof CommandPalette) return;
  const palette = new CommandPalette({
    entries: buildPaletteEntries(commands, host.categories(), host.extraKeywords, host.shortcuts?.() ?? []),
    onChanged: host.render,
    ...(host.describe ? { describe: host.describe } : {}),
    onRun: (entry, mode) => {
      if (mode === 'run') { void host.run(entry.line?.command ?? entry.id, entry.line?.args ?? []).finally(() => host.render()); return; }
      host.fill(entry.line ? `${entry.line.command} ${entry.line.args.join(' ')}` : entry.id);
      host.render();
    },
  });
  host.modals.push(palette);
  host.render();
}
