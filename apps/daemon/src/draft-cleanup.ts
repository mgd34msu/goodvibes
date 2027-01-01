/* What is written in the terminal app and not sent yet lies in the data folder, for when the app is opened again. */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isOfService, type KeptOfChat } from '@goodvibes/client-runtime/deleted-chats';
import { isProcessRunning, writeFileAside } from '@goodvibes/sandbox';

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
function readText(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** Undefined for what is no JSON. */
function parsed(text: string | undefined): unknown {
  try {
    return text === undefined ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}

const readJson = (file: string): unknown => parsed(readText(file));

/** Whether the terminal app knows other computers, whose chats it can have written in as well. */
function knowsOthers(dataDir: string): boolean {
  const file = join(dataDir, 'hosts.json');
  if (!existsSync(file)) return false;
  const saved = readJson(file) as { readonly hosts?: unknown } | null | undefined;
  const hosts = Array.isArray(saved) ? saved : saved?.hosts;
  return !Array.isArray(hosts) || hosts.length > 0;
}

/** How the other chats were left, or undefined when nothing is left of these. */
function withoutChats(left: LeftChats | null | undefined, sessionIds: ReadonlySet<string>): LeftChats | undefined {
  const all = [Object.entries(left?.folds ?? {}), Object.entries(left?.views ?? {})] as const;
  const folds = all[0].filter(([key]) => !sessionIds.has(key.split('::', 1)[0] ?? ''));
  const views = all[1].filter(([id]) => !sessionIds.has(id));
  if (folds.length === all[0].length && views.length === all[1].length) return undefined;
  return { ...left, folds: Object.fromEntries(folds), views: Object.fromEntries(views) };
}

async function forgetDrafts(dataDir: string, sessionIds: readonly string[], serviceId: string | undefined): Promise<void> {
  const hasOthers = knowsOthers(dataDir);
  const isOurs = (kept: unknown): boolean => {
    const { service } = (kept ?? {}) as Record<string, unknown>;
    return isOfService(serviceId, { service: typeof service === 'string' ? service : undefined }, hasOthers);
  };
  for (const folder of sessionIds.flatMap((sessionId) => draftsLeftBehind(dataDir, sessionId))) {
    if (isOurs(readJson(join(folder, 'text.json')))) await rm(folder, { recursive: true, force: true });
  }
  const file = join(dataDir, 'worktree-folds.json');
  const views = (readJson(file) as LeftChats | null | undefined)?.views;
  const ours = new Set(sessionIds.filter((sessionId) => !views?.[sessionId] || isOurs(views[sessionId])));
  for (const sessionId of ours) await rm(join(dataDir, 'unsent-images', `${encodeURIComponent(sessionId)}.json`), { force: true });
  for (let isWritten = false; !isWritten;) {
    const before = readText(file);
    const others = withoutChats(parsed(before) as LeftChats | null | undefined, ours);
    if (!others) return;
    await writeFileAside(file, `${JSON.stringify(others, null, 2)}\n`, {
      place: (put) => {
        // A terminal app may have written there meanwhile. What it wrote stays.
        if (readText(file) !== before) return;
        put();
        isWritten = true;
      },
    });
  }
}

/**
 * Chats are deleted in this service, and what was written in them goes as well, also when no terminal app is open to do it.
 * What was written in the same chat of another service, which a backup has brought there, stays. Nobody waits for the drive.
 */
export class DraftsOfDeletedChats {
  private readonly waiting = new Set<string>();
  private work: Promise<void> | undefined;

  constructor(private readonly dataDir: string, private readonly serviceId: string | undefined) {}

  forget(sessionId: string): void {
    this.waiting.add(sessionId);
    this.work ??= this.forgetWaiting();
  }

  /** Ends when all of it is gone. */
  async allForgotten(): Promise<void> {
    await this.work;
  }

  private async forgetWaiting(): Promise<void> {
    while (this.waiting.size > 0) {
      const sessionIds = [...this.waiting];
      this.waiting.clear();
      await forgetDrafts(this.dataDir, sessionIds, this.serviceId).catch(() => {
        // The terminal app asks at its next start which of its chats are deleted.
      });
    }
    this.work = undefined;
  }
}
