import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { PermissionMode } from '@goodvibes/contracts';
import { LineQueue } from '../line-queue.ts';
import { SendingStoppedError } from '../send-message.ts';

export interface EnteredLine {
  /** The chat that was open when it was entered, or the one that a line before it has opened since. */
  sessionId: string;
  /** What that chat had of its own as permission mode then. */
  modeOverride: PermissionMode | undefined;
}

export type LineKind =
  | 'at-once'
  /** It comes after the commands before it, because it needs their output or what they leave behind. */
  | 'after-commands'
  /** What is entered after it doesn't wait for its end. */
  | 'command';

/** Runs what is entered in the full screen one after the other, each line for the chat it was written in. */
export class EnteredLines {
  private readonly queue: LineQueue;
  /** The lines that have not ended, in their order. */
  private readonly open = new Map<EnteredLine, { hasBegun: boolean }>();
  /** The commands of each chat, with what waits for them. */
  private readonly rows = new Map<string, { last: Promise<void>; open: number }>();
  private isClosed = false;

  constructor(client: Pick<GoodVibesClient, 'getState' | 'subscribeState'>) {
    this.queue = new LineQueue(client);
  }

  /**
   * Ends with the line, and throws what it throws. `kindOf` is asked once its turn has come, and `run` calls `hasBegun` when
   * a command really runs.
   */
  add(line: EnteredLine, run: (hasBegun: () => void) => Promise<unknown>, kindOf: () => LineKind = () => 'at-once'): Promise<void> {
    const state = { hasBegun: false };
    this.open.set(line, state);
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    void this.queue.add(async () => {
      const kind = kindOf();
      const hasCommands = this.rows.has(line.sessionId);
      const isInRow = kind === 'command' || (kind === 'after-commands' && hasCommands);
      const begun = Promise.withResolvers<void>();
      const start = async (): Promise<void> => {
        if (isInRow && this.isClosed) throw new SendingStoppedError('GoodVibes was closed before its turn came');
        state.hasBegun = true;
        await run(begun.resolve);
      };
      const ended = (isInRow ? this.inRow(line.sessionId, start) : start()).then(resolve, reject);
      if (!isInRow) await ended;
      else if (!hasCommands) await Promise.race([begun.promise, ended]);
    });
    return promise.finally(() => {
      this.open.delete(line);
    });
  }

  /** `line` has opened another chat. What was entered after it in the same place is meant for that one. */
  moveTo(line: EnteredLine, sessionId: string): void {
    const from = line.sessionId;
    let isLater = false;
    for (const [other, { hasBegun }] of this.open) {
      if (other === line) isLater = true;
      else if (isLater && !hasBegun && other.sessionId === from) Object.assign(other, { sessionId, modeOverride: undefined });
    }
    Object.assign(line, { sessionId, modeOverride: undefined });
  }

  /** Something waits for the command that runs in a chat. */
  hasWaiting(sessionId: string): boolean {
    return (this.rows.get(sessionId)?.open ?? 0) > 1;
  }

  /** What still waits for a command won't run any more. */
  close(): void {
    this.isClosed = true;
  }

  /** Ends with the last line, or with the last command as soon as a line takes long. */
  async settled(): Promise<void> {
    await this.queue.settled();
    while (this.rows.size > 0) await Promise.all([...this.rows.values()].map(({ last }) => last));
  }

  private inRow(sessionId: string, run: () => Promise<void>): Promise<void> {
    const row = this.rows.get(sessionId) ?? { last: Promise.resolve(), open: 0 };
    this.rows.set(sessionId, row);
    row.open += 1;
    const ended = row.last.then(run);
    row.last = ended.catch(() => {}).then(() => {
      row.open -= 1;
      if (row.open === 0) this.rows.delete(sessionId);
    });
    return ended;
  }
}
