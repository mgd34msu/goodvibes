/* What is written in the terminal app and not sent yet lies in the data folder, for when the app is opened again. */
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isOfService, type KeptOfChat } from '@goodvibes/client-runtime/deleted-chats';
import { isProcessRunning, writeFileAtomic } from '@goodvibes/sandbox';

/** With a folder in it for each chat and each app that writes in it, called `<chat>@<process>`. */
const BEING_WRITTEN = 'being-written';

/** How the terminal app left each chat: with its folded steps, by `<chat>::<step>`, and the texts of its input. */
interface LeftChats {
  readonly folds?: Readonly<Record<string, boolean>> | undefined;
  readonly views?: Readonly<Record<string, Pick<KeptOfChat, 'service'>>> | undefined;
}

/** The folders of the apps that have ended. A running one takes care of its own. */
export function draftsLeftBehind(dataDir: string, sessionId?: string): readonly string[] {
  const folder = join(dataDir, BEING_WRITTEN);
  try {
    return readdirSync(folder).flatMap((name) => {
      const at = name.lastIndexOf('@');
      const isMeant = sessionId === undefined || name.slice(0, at) === encodeURIComponent(sessionId);
      return at > 0 && isMeant && !isProcessRunning(name.slice(at + 1)) ? [join(folder, name)] : [];
    });
  } catch {
    // Nobody has written there yet.
    return [];
  }
}

/** Undefined where nothing can be read. */
function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Whether the terminal app knows other computers, whose chats it can have written in as well. */
function knowsOthers(dataDir: string): boolean {
  const file = join(dataDir, 'hosts.json');
  if (!existsSync(file)) return false;
  const saved = readJson(file) as { readonly hosts?: unknown } | null | undefined;
  const hosts = Array.isArray(saved) ? saved : saved?.hosts;
  return !Array.isArray(hosts) || hosts.length > 0;
}

/**
 * The chat is deleted in this service, and what was written in it goes as well, also when no terminal app is open to do it.
 * What was written in the same chat of another service, which a backup has brought there, stays.
 */
export function forgetDrafts(dataDir: string, sessionId: string, serviceId: string | undefined): void {
  const hasOthers = knowsOthers(dataDir);
  const isOurs = (kept: unknown): boolean => {
    const { service } = (kept ?? {}) as Record<string, unknown>;
    return isOfService(serviceId, { service: typeof service === 'string' ? service : undefined }, hasOthers);
  };
  for (const folder of draftsLeftBehind(dataDir, sessionId)) {
    if (isOurs(readJson(join(folder, 'text.json')))) rmSync(folder, { recursive: true, force: true });
  }
  const file = join(dataDir, 'worktree-folds.json');
  const left = readJson(file) as LeftChats | null | undefined;
  const view = left?.views?.[sessionId];
  if (view && !isOurs(view)) return;
  rmSync(join(dataDir, 'unsent-images', `${encodeURIComponent(sessionId)}.json`), { force: true });
  const isKept = (key: string): boolean => key.split('::', 1)[0] !== sessionId;
  const folds = Object.entries(left?.folds ?? {}).filter(([key]) => isKept(key));
  const views = Object.entries(left?.views ?? {}).filter(([id]) => isKept(id));
  if (!left || (!view && folds.length === Object.keys(left.folds ?? {}).length)) return;
  const others = { ...left, folds: Object.fromEntries(folds), views: Object.fromEntries(views) };
  writeFileAtomic(file, `${JSON.stringify(others, null, 2)}\n`, { mode: 0o600 });
}
