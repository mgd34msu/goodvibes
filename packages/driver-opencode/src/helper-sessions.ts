/**
 * The sessions OpenCode's helpers work in. Their requests arrive under their own ids, and a
 * session belongs to ours when its chain of parents leads back to it.
 */
import { unrefTimer } from '@goodvibes/contracts';
import { readBoundedJsonStrict } from '@goodvibes/sandbox';
import { encodeSafePathSegment } from './session-controls.ts';

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const MAX_PARENT_STEPS = 5;
const LOOKUP_TIMEOUT_MS = 5_000;
const RETRY_DELAY_MS = 250;
const MAX_SESSION_BYTES = 1024 * 1024;

export interface OpenCodeSessionInfo {
  readonly parentID?: string | undefined;
  readonly title?: string | undefined;
}

/** Reads one session; undefined when the server does not have it (yet). */
export function openCodeSessionReader(server: {
  readonly baseClean: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly fetchImpl: FetchLike;
  /** `/session` for OpenCode 1, `/api/session` for OpenCode 2. */
  readonly route: string;
}): (id: string) => Promise<OpenCodeSessionInfo | undefined> {
  return async (id) => {
    try {
      const resp = await server.fetchImpl(`${server.baseClean}${server.route}/${encodeSafePathSegment(id, 'sessionId')}`, {
        method: 'GET',
        redirect: 'error',
        headers: server.headers,
        signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      });
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        return undefined;
      }
      const body = record(await readBoundedJsonStrict(resp, MAX_SESSION_BYTES, 'OpenCode session'));
      const session = record(body?.['data']) ?? body;
      if (!session) return undefined;
      return {
        ...(typeof session['parentID'] === 'string' ? { parentID: session['parentID'] } : {}),
        ...(typeof session['title'] === 'string' && session['title'].trim() ? { title: session['title'].trim() } : {}),
      };
    } catch {
      return undefined;
    }
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export class OpenCodeHelperSessions {
  /** Known helpers and their titles. */
  private readonly known = new Map<string, string | undefined>();
  private readonly looking = new Map<string, Promise<boolean>>();

  constructor(
    private readonly own: () => string,
    private readonly read: (id: string) => Promise<OpenCodeSessionInfo | undefined>,
  ) {}

  has(id: string): boolean {
    return this.known.has(id);
  }

  titleOf(id: string): string | undefined {
    return this.known.get(id);
  }

  /** Who a helper's card says is asking; nothing for our own session. */
  askedBy(id: string | undefined): { readonly askedBy?: string } {
    if (id === undefined || !this.known.has(id)) return {};
    const title = this.known.get(id);
    return { askedBy: title ? `OpenCode · ${title}` : 'OpenCode · helper' };
  }

  isHelper(id: string): Promise<boolean> {
    if (this.known.has(id)) return Promise.resolve(true);
    let found = this.looking.get(id);
    if (!found) {
      found = this.follow(id).finally(() => this.looking.delete(id));
      this.looking.set(id, found);
    }
    return found;
  }

  clear(): void {
    this.known.clear();
  }

  private async follow(id: string): Promise<boolean> {
    const chain: Array<readonly [string, string | undefined]> = [];
    let cursor = id;
    for (let step = 0; step < MAX_PARENT_STEPS; step += 1) {
      let info = await this.read(cursor);
      if (!info) {
        // The helper's session can be newer than its first event.
        await new Promise<void>((resolve) => {
          unrefTimer(setTimeout(resolve, RETRY_DELAY_MS));
        });
        info = await this.read(cursor);
      }
      const parent = info?.parentID;
      if (!parent) return false;
      chain.push([cursor, info?.title]);
      if (parent === this.own() || this.known.has(parent)) {
        for (const [helper, title] of chain) this.known.set(helper, title);
        return true;
      }
      cursor = parent;
    }
    return false;
  }
}
