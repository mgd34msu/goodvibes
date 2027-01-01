/**
 * What stands in a program's conversation and did not come from GoodVibes: the user can go on with the same conversation in
 * the program itself. A driver reads that, and GoodVibes shows it in the conversation it belongs to.
 */
import type { DriverCallResult, DriverResumeState, DriverTurnPoint } from './index.ts';
import type { StoredMessage } from './stored-conversations.ts';

/** How far GoodVibes knows a conversation of a program. */
export interface KnownPosition {
  /** What the program calls the last thing it held; missing while that was never asked. */
  readonly lastId?: string | undefined;
  /** When that was; without an id, when the last message GoodVibes has was over. */
  readonly at: number;
  /**
   * Answers that can still change although GoodVibes has gone on behind them: `marks` is the last piece of each, as it was.
   * Once one has changed, all is read again from the place `from` on.
   */
  readonly open?: { readonly marks: readonly string[]; readonly from: KnownPosition } | undefined;
}

export interface AddedMessages {
  /** What the user wrote there, with its `nativeId`, and the replies to it, the oldest first. */
  readonly messages: readonly StoredMessage[];
  /** The `nativeId` of those messages of the user whose answer has no end yet: they come again. */
  readonly unfinished: readonly string[];
  /** Where to go on the next time. */
  readonly position: KnownPosition;
  /** The program at work has not read them and could do so only by starting again, so the next message brings them. */
  readonly isUnread?: boolean | undefined;
  /** What became of the `openCalls` the conversation was left with. */
  readonly results?: readonly DriverCallResult[] | undefined;
}

/** A turn that came to the conversation in the program itself. */
export interface AddedTurn extends DriverTurnPoint {
  /** The messages of the user that follow it in the transcript, when it was not complete before they came. */
  readonly before?: readonly string[] | undefined;
}

/** Puts turns that are new among those a program can go back to, each where the transcript has it. */
export function withAdded<Point extends DriverTurnPoint>(
  points: readonly Point[],
  added: readonly AddedTurn[],
  /** `next` is the one it stands before. */
  asPoint: (turn: DriverTurnPoint, next: Point | undefined) => Point,
): Point[] {
  const all = [...points];
  for (const { before, ...turn } of added) {
    if (all.some(({ messageId }) => messageId === turn.messageId)) continue;
    const at = before ? all.findIndex(({ messageId }) => before.includes(messageId)) : -1;
    all.splice(at < 0 ? all.length : at, 0, asPoint(turn, all[at]));
  }
  return all;
}

/** Whether nothing has changed between the two, apart from the time. */
export const isSamePlace = (one: KnownPosition, other: KnownPosition | undefined): boolean =>
  one.lastId === other?.lastId && one.open?.marks.join() === other?.open?.marks.join();

export interface AddedMessagesQuestion {
  /** GoodVibes' session, by which some programs keep its messages apart. */
  readonly sessionId: string;
  readonly cwd: string;
  /** The conversation as GoodVibes left it. */
  readonly left: Pick<DriverResumeState, 'sessionId' | 'turns' | 'headId' | 'openCalls'>;
  readonly known: KnownPosition;
}

/**
 * How far GoodVibes has a conversation of a program that lets no other write in it while it is open here: what was added to it
 * is read once each time it is opened, and as often as somebody asks while the program has let go of it.
 */
export class KnownTurns {
  /** The turns that began here, for GoodVibes or for the program itself. */
  private readonly ours = new Set<string>();
  private newestId: string | undefined;
  /** Something can have come to it that was not read yet. */
  private isToRead = false;
  private isShared = false;
  private known: KnownPosition | undefined;

  reopened(known: KnownPosition | undefined): void {
    this.known = known;
    this.isToRead = known !== undefined;
  }

  get position(): KnownPosition | undefined {
    return this.known;
  }

  began(turnId: string): void {
    this.newestId = turnId;
    this.ours.add(turnId);
  }

  /** GoodVibes has all there is, up to the newest turn. */
  isAtEnd(): void {
    // What has to be read still would be passed over.
    if (!this.isToRead) this.known = { lastId: this.newestId ?? this.known?.lastId, at: Date.now() };
  }

  /** Going back took what followed `lastId` out of the conversation, and with it all that was added there. */
  wentBackTo(lastId: string | undefined): void {
    this.isToRead = false;
    this.newestId = lastId;
    this.isAtEnd();
  }

  /** The program runs on, and others can write in the conversation until `takenUp`. */
  letGo(): void {
    this.isShared = true;
  }

  takenUp(): void {
    this.isShared = false;
  }

  /** `ask` reads what came after what is known. */
  async read(
    ask: (known: KnownPosition, isOurs: (turnId: string) => boolean) => Promise<AddedMessages>,
  ): Promise<AddedMessages | undefined> {
    const { known } = this;
    if (known && this.isShared) this.isToRead = true;
    if (!known || !this.isToRead) return undefined;
    const added = await ask(known, (turnId) => this.ours.has(turnId));
    if (added.messages.length === 0) this.has(added.position);
    return added;
  }

  has(position: KnownPosition): void {
    this.isToRead = false;
    this.known = position;
  }
}

/** What a program calls the messages of these turns that did not come from the user in the program itself. */
export function idsOfTurns(turns: readonly DriverTurnPoint[] | undefined): ReadonlySet<string> {
  return new Set((turns ?? []).flatMap(({ nativeId, writtenIds = [] }) => [nativeId, ...writtenIds]));
}
