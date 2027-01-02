/** What the terminal app offers: nothing of what is switched off, and on a connection that may not do everything nothing GoodVibes refuses there. */
import { limitedLine, whyNotDone, type ClientRuntimeState, type GoodVibesClient } from '@goodvibes/client-runtime';
import { mayCall, type LimitedRights, type PageNeeds } from '@goodvibes/contracts';
import type { WorkspaceModalKind } from './commands.ts';

type Rights = LimitedRights | undefined;

/** What the connection may do, and what is switched off. */
export type Reach = Pick<ClientRuntimeState, 'rights' | 'modulesOff'> & { readonly assistantProject?: unknown };

/** Keeps what was chosen for this chat or window for the next ones too. That is a setting, which such a connection leaves alone. */
export async function keepChoice(client: Pick<GoodVibesClient, 'call' | 'getState'>, key: string, value: unknown): Promise<void> {
  if (client.getState().rights === undefined) await client.call('settings.set', { key, value });
}

const ONLY_HERE = {
  'drivers.default': 'Only in this chat: it could not be saved for new ones',
  'display.theme': 'Only until you close this window: it could not be saved',
};

/** The same for what counts here already. Answers what is to be said when it could not be kept. */
export const keepOrSay = async (client: Pick<GoodVibesClient, 'call' | 'getState'>, key: keyof typeof ONLY_HERE, value: string): Promise<string | undefined> =>
  await keepChoice(client, key, value).then(() => undefined, (err: unknown) => whyNotDone(ONLY_HERE[key], err));

/** What a command, screen or row needs. One with 'all' is about the chats themselves or about this window. */
type Needs = PageNeeds | 'all';

/** One that isn't in a table is only for a connection that may do everything. */
const isOffered = (rights: Rights, needs: Needs | undefined): boolean =>
  rights === undefined || needs === 'all' || (needs !== undefined && mayCall(rights, needs));

const COMMANDS: ReadonlyMap<string, Needs> = new Map<string, Needs>([
  ...[
    'help', 'menu', 'new', 'sessions', 'switch', 'rename', 'delete', 'fork', 'compact', 'rewind', 'undo', 'redo', 'retry', 'steer',
    'queue', 'copy', 'export', 'search', 'clear', 'tree', 'agent', 'fleet', 'delegate', 'driver', 'drivers', 'model', 'effort', 'diff',
    'changes', 'checkpoint', 'worktrees', 'settings', 'theme', 'context', 'bookmarks', 'hosts', 'status', 'quit',
  ].map((name) => [name, 'all'] as const),
  ['approve', 'approval.resolve'],
  ['deny', 'approval.resolve'],
  ['usage', 'usage.history'],
  ['work', 'contracts.list'],
  ['providers', 'providers.list'],
  ['modules', 'modules.list'],
  ['mcp', 'mcp.servers.list'],
  ['secret', 'secrets.list'],
  ['memory', 'memory.list'],
  ['knowledge', 'knowledge.list'],
  ['workflows', 'workflows.list'],
  ['schedules', 'schedules.list'],
  ['templates', 'templates.list'],
  ['tailscale', 'tailscale.status'],
  ['panels', 'plugins.listPanels'],
  ['bug', 'support.bundle'],
]);

/** The module a command is about, where it is about one alone. */
const COMMAND_MODULES: ReadonlyMap<string, string> = new Map([
  ['work', 'mod-contracts'], ['memory', 'mod-memory'], ['knowledge', 'mod-knowledge'], ['skills', 'mod-skills'], ['hooks', 'mod-hooks'],
  ['workflows', 'mod-workflows'], ['schedules', 'mod-schedules'], ['channels', 'mod-channels'], ['templates', 'mod-templates'],
  ['browser', 'mod-browser'], ['tailscale', 'mod-tailscale'], ['ssh', 'mod-ssh'], ['cluster', 'mod-cluster'], ['bug', 'mod-observe'],
]);

export const isOn = ({ modulesOff }: Reach, moduleId: string | undefined): boolean => moduleId === undefined || modulesOff?.includes(moduleId) !== true;

export const hasCommand = (reach: Reach, name: string): boolean => isOn(reach, COMMAND_MODULES.get(name)) && isOffered(reach.rights, COMMANDS.get(name));

export const SWITCHED_OFF = 'That is switched off. You switch it on under Modules (/modules).';

/** Why a command does nothing here. Nothing for one that does. */
export const whyNoCommand = (reach: Reach, name: string): string | undefined =>
  (isOn(reach, COMMAND_MODULES.get(name)) ? hasCommand(reach, name) ? undefined : limitedLine(reach.rights!) : SWITCHED_OFF);

const SCREENS: { readonly [Kind in WorkspaceModalKind]?: Needs } = {
  context: 'all',
  compaction: 'all',
  changes: 'all',
  bookmarks: 'all',
  model: 'all',
  drivers: 'all',
  effort: 'all',
  settings: 'all',
  theme: 'all',
  sessions: 'all',
  rooms: 'all',
  hosts: 'all',
  help: 'all',
  checkpoints: 'all',
  worktrees: 'all',
  queue: 'all',
  fleet: 'all',
  usage: 'usage.history',
  work: 'contracts.list',
  board: 'kanban.cards.list',
  triggers: 'triggers.list',
  workflows: 'workflows.list',
  schedules: 'schedules.list',
  memory: 'memory.list',
  knowledge: 'knowledge.list',
  templates: 'templates.list',
  providers: 'providers.list',
  mcp: 'mcp.servers.list',
  modules: 'modules.list',
  panels: 'plugins.listPanels',
  tailscale: 'tailscale.status',
  measurements: 'observe.otlp.status',
  diagnostics: 'daemon.status',
  speech: 'voice.providers',
};

/** The module a screen is about. It is there while that is switched on. */
const SCREEN_MODULES: { readonly [Kind in WorkspaceModalKind]?: string } = {
  assistant: 'mod-assistant',
  'assistant-list': 'mod-assistant',
  'assistant-settings': 'mod-assistant',
  work: 'mod-contracts',
  board: 'mod-contracts',
  triggers: 'mod-triggers',
  workflows: 'mod-workflows',
  schedules: 'mod-schedules',
  hooks: 'mod-hooks',
  'watched-checks': 'mod-ci-watch',
  jira: 'tracker-jira',
  linear: 'tracker-linear',
  memory: 'mod-memory',
  knowledge: 'mod-knowledge',
  skills: 'mod-skills',
  proposals: 'mod-skills',
  templates: 'mod-templates',
  'saved-links': 'mod-bookmarks',
  mail: 'mod-email',
  calendar: 'mod-calendar',
  dates: 'mod-occasions',
  'check-ins': 'mod-checkins',
  'about-you': 'mod-owner-profile',
  home: 'mod-homeassistant',
  purchases: 'mod-payments',
  channels: 'mod-channels',
  browser: 'mod-browser',
  ssh: 'mod-ssh',
  cluster: 'mod-cluster',
  linked: 'mod-peer-links',
  remote: 'mod-remote-access',
  tailscale: 'mod-tailscale',
  cloudflare: 'mod-cloudflare',
  measurements: 'mod-observe',
  speech: 'mod-voice',
  'speech-language': 'mod-voice',
};

/** The module that has to be switched on for a screen. Until the assistant is set up for the first time there is nothing of it to be switched on. */
export function offModuleOf(reach: Reach, kind: WorkspaceModalKind): string | undefined {
  const moduleId = SCREEN_MODULES[kind];
  return isOn(reach, moduleId) || (moduleId === SCREEN_MODULES.assistant && !reach.assistantProject) ? undefined : moduleId;
}

export const hasScreen = (reach: Reach, kind: WorkspaceModalKind): boolean => offModuleOf(reach, kind) === undefined && isOffered(reach.rights, SCREENS[kind]);

/** The same as `whyNoCommand` for a screen. */
export const whyNoScreen = (reach: Reach, kind: WorkspaceModalKind): string | undefined =>
  (offModuleOf(reach, kind) ? SWITCHED_OFF : hasScreen(reach, kind) ? undefined : limitedLine(reach.rights!));

/** Screens about the computer here. With --ssh the app works on another one only. */
export const NOT_OVER_SSH: ReadonlySet<WorkspaceModalKind> = new Set([
  'changes', 'mcp', 'modules', 'plugins', 'checkpoints', 'worktrees', 'memory', 'knowledge', 'skills', 'hooks', 'workflows', 'schedules',
  'channels', 'templates', 'browser', 'ssh', 'cluster', 'forges', 'jira', 'linear', 'board', 'proposals', 'triggers', 'remote', 'linked',
  'chat-handover', 'rooms', 'projects', 'tailscale', 'cloudflare', 'measurements', 'diagnostics', 'outbox', 'copied-home', 'speech', 'keys', 'work', 'mail', 'calendar', 'dates',
  'check-ins', 'saved-links', 'about-you', 'profile', 'home', 'purchases', 'import', 'assistant', 'assistant-list', 'assistant-settings',
  'watched-checks',
]);

/** Whether a screen opens on this connection. */
export const opensHere = (reach: Reach, isOverSsh: boolean, kind: WorkspaceModalKind): boolean => hasScreen(reach, kind) && !(isOverSsh && NOT_OVER_SSH.has(kind));

/** Rows of the menu that don't lead to a screen by its name. */
const MENU_ROWS: ReadonlySet<string> = new Set(['diff', 'driver', 'blocks', 'shortcuts']);

/** @param isOwnAgent GoodVibes' own agent answers in this chat. How much that thinks is a setting for all chats. */
export function hasMenuRow(reach: Reach, id: string, isOwnAgent: boolean): boolean {
  const name = id.slice(id.indexOf(':') + 1);
  if (name === 'effort' && isOwnAgent && reach.rights) return false;
  return id.startsWith('cmd:') ? hasCommand(reach, name) : MENU_ROWS.has(name) || hasScreen(reach, name as WorkspaceModalKind);
}

/** A row that opens a screen is there where the screen is. The others set something for all of GoodVibes, except these two. */
export const hasSetting = (reach: Reach, id: string): boolean => (id.startsWith('open:')
  ? hasScreen(reach, id.slice('open:'.length) as WorkspaceModalKind)
  : reach.rights === undefined || id === 'cycle:driver' || id === 'cycle:theme');
