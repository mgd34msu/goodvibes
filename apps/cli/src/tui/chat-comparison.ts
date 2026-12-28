/** Two chats as the terminal app compares them: both whole, line by line, and what is written in either of them meanwhile comes in too. */
import { compareChats, whyNotLoaded, type ClientRuntimeState } from '@goodvibes/client-runtime';
import type { MessageRecord } from '@goodvibes/contracts';
import type { TuiSessionState } from './tui-state.ts';

const SIGNS = { same: ' ', add: '+', del: '-' } as const;
/** While a reply is being written the chats are compared so often that it takes at most this part of the time. */
const PART_OF_THE_TIME = 10;
const LEAST_PAUSE_MS = 150;

/** What differs between the chats that `messages` are of. */
interface Compared {
  readonly messages: readonly (readonly MessageRecord[])[];
  readonly lines: readonly string[];
  /** The first line that is not in both. */
  readonly firstChange: number;
  readonly additions: number;
  readonly deletions: number;
}

const isHere = ({ loadedSessions, behindSessions }: ClientRuntimeState, id: string): boolean => loadedSessions?.[id] === true && behindSessions?.[id] !== true;

export class ChatComparison {
  /** Missing until both are loaded. */
  compared: Compared | undefined;
  /** Why one of them could not be loaded. */
  problem: string | undefined;
  private unfollow: (() => void) | undefined;
  private readonly loading = new Set<string>();
  /** As they were when they were last here whole. After the connection was gone they stay until they are loaded again. */
  private readonly whole = new Map<string, readonly MessageRecord[]>();
  private isConnected = true;
  private notBefore = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly client: TuiSessionState['client'],
    readonly ids: readonly [string, string],
    /** Whether somebody still looks at it. */
    private readonly isWatched: () => boolean,
    private readonly onChange: () => void,
  ) {}

  begin(): void {
    this.unfollow = this.client.subscribeState(() => this.follow());
    this.follow();
  }

  private stop(): void {
    this.unfollow?.();
    clearTimeout(this.timer);
  }

  readonly loadAgain = (): void => {
    this.problem = undefined;
    this.follow();
    this.onChange();
  };

  private follow(): void {
    if (!this.isWatched()) {
      this.stop();
      return;
    }
    const state = this.client.getState();
    const isConnected = state.connection === 'connected';
    if (isConnected && !this.isConnected) this.problem = undefined;
    this.isConnected = isConnected;
    for (const id of this.ids) {
      if (isHere(state, id) && !state.olderMessagesBySession?.[id]) this.whole.set(id, state.messagesBySession[id] ?? []);
      else if (isConnected && this.problem === undefined) this.load(id);
    }
    this.compare();
  }

  private load(id: string): void {
    if (this.loading.has(id)) return;
    this.loading.add(id);
    // When nothing came the chat was changed meanwhile, so its end is another one now.
    const loaded: Promise<unknown> = isHere(this.client.getState(), id)
      ? this.client.loadOlderMessages(id).then((came) => (came ? undefined : this.client.loadBeside(id)))
      : this.client.loadBeside(id);
    void loaded.then(() => undefined, whyNotLoaded).then((problem) => {
      this.loading.delete(id);
      if (problem !== undefined) {
        this.problem = problem;
        this.onChange();
      }
      this.follow();
    });
  }

  private compare(): void {
    const messages = this.ids.flatMap((id) => {
      const all = this.whole.get(id);
      return all ? [all] : [];
    });
    const [left, right] = messages;
    if (!left || !right || this.timer !== undefined || this.compared?.messages.every((was, i) => was === messages[i])) return;
    const wait = this.notBefore - Date.now();
    if (wait > 0) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.follow();
      }, wait);
      return;
    }
    const from = performance.now();
    const { rows, additions, deletions } = compareChats(left, right);
    this.compared = {
      messages,
      lines: rows.map(({ kind, text }) => `${SIGNS[kind]} ${text}`),
      firstChange: Math.max(0, rows.findIndex(({ kind }) => kind !== 'same')),
      additions,
      deletions,
    };
    this.onChange();
    this.notBefore = Date.now() + Math.max(LEAST_PAUSE_MS, (performance.now() - from) * PART_OF_THE_TIME);
  }
}
