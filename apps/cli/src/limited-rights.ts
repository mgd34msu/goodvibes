/** What the terminal app offers on a connection that may not do everything. GoodVibes refuses the rest there, so none of it is offered. */
import { whyNotDone, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { LimitedRights } from '@goodvibes/contracts';
import type { WorkspaceModalKind } from './commands.ts';

type Rights = LimitedRights | undefined;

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

/** For the chats themselves, and for this window. */
const COMMANDS: ReadonlySet<string> = new Set([
  'help', 'menu', 'new', 'sessions', 'switch', 'rename', 'delete', 'fork', 'compact', 'rewind', 'undo', 'redo', 'retry', 'steer',
  'queue', 'copy', 'export', 'search', 'clear', 'tree', 'agent', 'fleet', 'delegate', 'driver', 'drivers', 'model', 'effort', 'diff',
  'changes', 'checkpoint', 'worktrees', 'settings', 'theme', 'context', 'bookmarks', 'hosts', 'status', 'quit',
]);
/** An agent of the projects waits for an answer, which such a connection may give. */
const PROJECT_COMMANDS: ReadonlySet<string> = new Set(['approve', 'deny']);

export const hasCommand = (rights: Rights, name: string): boolean =>
  rights === undefined || COMMANDS.has(name) || (rights === 'projects' && PROJECT_COMMANDS.has(name));

const SCREENS: ReadonlySet<string> = new Set<WorkspaceModalKind>([
  'context', 'compaction', 'changes', 'bookmarks', 'model', 'drivers', 'effort', 'settings', 'theme', 'sessions', 'hosts', 'help',
  'checkpoints', 'worktrees', 'queue', 'fleet',
]);

export const hasScreen = (rights: Rights, kind: WorkspaceModalKind): boolean => rights === undefined || SCREENS.has(kind);

/** Rows of the menu that don't lead to a screen by its name. */
const MENU_ROWS: ReadonlySet<string> = new Set(['diff', 'driver', 'blocks', 'shortcuts']);

/** @param isOwnAgent GoodVibes' own agent answers in this chat. How much that thinks is a setting for all chats. */
export function hasMenuRow(rights: Rights, id: string, isOwnAgent: boolean): boolean {
  if (rights === undefined) return true;
  const name = id.slice(id.indexOf(':') + 1);
  if (name === 'effort' && isOwnAgent) return false;
  return id.startsWith('cmd:') ? hasCommand(rights, name) : MENU_ROWS.has(name) || SCREENS.has(name);
}

/** Rows of the settings that are about the chat or about this window. The others are the settings of GoodVibes itself. */
const SETTINGS: ReadonlySet<string> = new Set([
  'open:model', 'cycle:driver', 'cycle:theme', 'open:context', 'open:compaction', 'open:changes', 'open:sessions', 'open:bookmarks',
]);

export const hasSetting = (rights: Rights, id: string): boolean => rights === undefined || SETTINGS.has(id);
