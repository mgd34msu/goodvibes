/**
 * Chats that move to GoodVibes on another computer, and chats as files, whatever their size: saves one, and takes in one
 * that GoodVibes here or on another computer gave out. With what both apps say about it.
 */
import { fileSizeText } from '@goodvibes/contracts';
import { sendInPieces, type Arrived, type Caller, type FileAtHand, type LargeFileHooks } from './chunked-file-transfer.ts';
import type { ProgramRpcCall } from './program-models.ts';
import { isUnknownMethod, newIdempotencyKey } from './rpc-error.ts';

export const HANDOVER_WORDS = {
  move: 'Move this chat to another computer',
  aboutMoving: 'GoodVibes has to run there. The chat goes on there, and here it can only be read.',
  to: 'Where to',
  notLinked: 'A computer that isn\'t linked',
  address: 'Its address',
  example: 'https://laptop.example:4878',
  token: 'Token of that computer',
  aboutToken: 'Only when none is stored here yet.',
  withChanges: 'With its branch and the changed files',
  moveIt: 'Move it',
  keep: 'Keep it here',
  stays: 'The chat stays here.',
  isThere: 'It is there already.',
  save: 'Save this chat as a file',
  aboutSaving: 'All of it, with its agents and attached files, to keep it or to take it in again, here or on another computer. Your home folder, user name and profile are left out of what was written. Passwords in the chat stay readable in the file.',
  withHistory: 'With the files and the Git history of its folders',
  saveIt: 'Save it',
  isPutTogether: 'The chat is put together.',
  leftOut: 'Not in the file:',
  notSaved: 'The chat was not saved.',
  takeIn: 'Take in a chat from a file',
  aboutTakingIn: 'For a chat that was saved here or on another computer, or exported as JSON.',
  isHere: 'The chat is here now, in the list of your chats.',
} as const;

/** How far a move is, as the service says it. */
export interface MoveNow {
  readonly to: string;
  /** The work in the chat has to be finished first. */
  readonly isWaiting?: boolean;
  readonly sentBytes?: number;
  readonly totalBytes?: number;
  /** All of it has gone, and the other computer is taking it in. */
  readonly isTakenIn?: boolean;
  readonly isLost?: boolean;
}

/** Where the service keeps the moves that wait or are on their way, by chat. */
export const MOVES_SETTING = 'handoff.waiting';
export type MovesNow = Readonly<Record<string, MoveNow>>;

export const shareOf = (doneBytes: number, totalBytes: number): string =>
  `${Math.floor((Math.min(doneBytes, totalBytes) / Math.max(1, totalBytes)) * 100)}% of ${fileSizeText(totalBytes)}`;

export function howFarMoved({ to, isWaiting, isTakenIn, isLost, sentBytes, totalBytes }: MoveNow): string {
  if (isWaiting) return `It moves to ${to} as soon as nothing runs in it.`;
  if (isTakenIn) return `All of it has gone to ${to}, which is taking it in now.`;
  const sent = sentBytes !== undefined && totalBytes !== undefined ? `: ${shareOf(sentBytes, totalBytes)}` : '';
  return `It is on its way to ${to}${sent}.${isLost ? ' There is no connection right now. It goes on by itself when there is one again.' : ''}`;
}

export interface WantedMove {
  readonly sessionId: string;
  /** The linked computer, or the address of one that isn't. */
  readonly to: { readonly linkId: string } | { readonly address: string };
  /** Can stay empty for a linked computer whose token is stored. */
  readonly token: string;
  /** Its branch and the changed files go along. */
  readonly withChanges: boolean;
}

/** Moves a chat, and gives what to say when it is there, or when it waits until nothing runs in it. */
export async function moveChat(call: ProgramRpcCall, { sessionId, to, token, withChanges }: WantedMove): Promise<{ readonly said: string; readonly isWaiting: boolean }> {
  const { waiting: isWaiting = false, warnings = [] } = await call('session.handoff', {
    sessionId,
    ...('linkId' in to ? { peerId: to.linkId } : { targetUrl: to.address.trim() }),
    ...(token.trim() ? { targetBearerToken: token.trim() } : {}),
    includeDiff: withChanges,
    includeGit: withChanges,
    version: 2,
  }, { isShown: true }) as { readonly waiting?: boolean; readonly warnings?: readonly string[] };
  return { isWaiting, said: isWaiting ? 'The chat moves as soon as nothing runs in it.' : ['The chat moved.', ...warnings].join(' ') };
}

/** Leaves a chat here that waits to be moved or is on its way. False when it is there already. */
export async function keepChatHere(call: ProgramRpcCall, sessionId: string): Promise<boolean> {
  const { ok } = await call('session.handoff', { sessionId, stay: true }) as { readonly ok: boolean };
  return ok;
}

export interface SavedChat {
  /** What to call the file. */
  readonly name: string;
  readonly sizeBytes: number;
  /** What is not in it. */
  readonly warnings: readonly string[];
}

/** Gives a chat with its agents and files to `take`, in Base64, one piece after the other. */
export async function saveChat(
  client: Caller,
  /** `includeGit`: with the files and the history of its folders. */
  chat: { readonly sessionId: string; readonly includeGit: boolean },
  take: (dataBase64: string) => void | Promise<void>,
  /** `onPacked`: the service has all of it in one file, which comes now. */
  { onPacked, onBytes, signal }: LargeFileHooks & { readonly onPacked?: ((saved: SavedChat) => void | Promise<void>) | undefined } = {},
): Promise<SavedChat> {
  const { file, ...saved } = await client.call<SavedChat & { readonly file: string }>('session.handoff.save', chat, { signal, isShown: true }).catch((err: unknown) => {
    throw isUnknownMethod(err) ? new Error('GoodVibes on that computer is too old to save a chat this way. Update it there first.') : err;
  });
  try {
    await onPacked?.(saved);
    for (let offset: number | undefined = 0; offset !== undefined;) {
      const piece: { readonly dataBase64: string; readonly nextOffset?: number } = await client.call(
        'session.handoff.piece', { file, offset }, { isRepeatable: true, signal, isShown: true },
      );
      await take(piece.dataBase64);
      offset = piece.nextOffset;
      onBytes?.(offset ?? saved.sizeBytes);
    }
  } finally {
    // The service needs it no more, whether all of it is here or not. Otherwise it goes at the next start.
    void client.call('session.handoff.piece', { file }, { isRepeatable: true, isShown: true }).catch(() => {});
  }
  return saved;
}

/** `id` is the same for the same file. Sent once more after a stop, it goes on where it was. */
export async function takeInChat(
  client: Caller,
  /** Asks for the passkey when the host wants that. */
  call: ProgramRpcCall,
  file: FileAtHand & { readonly id: string },
  hooks: LargeFileHooks = {},
): Promise<void> {
  const { id, name, sizeBytes } = file;
  const { sha256 } = await sendInPieces<Arrived & { readonly sha256?: string }>(
    file,
    hooks,
    async (piece, options) => {
      const { files } = await client.call<{ readonly files: readonly [Arrived & { readonly sha256?: string }] }>(
        'session.handoff.files', { pieces: [{ file: id, name, sizeBytes, ...piece }] }, options,
      );
      return files[0];
    },
    (answer) => answer.sha256 !== undefined,
  ).catch((err: unknown) => {
    throw isUnknownMethod(err) ? new Error('GoodVibes on that computer is too old to take in a chat this way. Update it there first.') : err;
  });
  await call('session.handoff.commit', { sha256 }, { idempotencyKey: newIdempotencyKey(), signal: hooks.signal, isShown: true });
}

export interface ChatFileNow<Client extends Caller = Caller> {
  readonly client: Client;
  /** The chat that is saved. Without it, one is taken in. */
  readonly sessionId?: string | undefined;
  /** Not known yet as long as the service puts the file together, and nor is the size. */
  readonly name?: string | undefined;
  readonly totalBytes?: number | undefined;
  readonly doneBytes: number;
  /** Not there any more once the chat is saved. */
  readonly stop?: (() => void) | undefined;
  /** What isn't in the saved file. */
  readonly leftOut: readonly string[];
}

export const howFarOfFile = ({ name = '', doneBytes, totalBytes }: ChatFileNow, does: 'Saving' | 'Taking in'): string =>
  (totalBytes === undefined ? HANDOVER_WORDS.isPutTogether : `${does} ${name}: ${shareOf(doneBytes, totalBytes)}`);

export type ShowChatFile = (change: Partial<Pick<ChatFileNow, 'name' | 'totalBytes' | 'doneBytes' | 'leftOut'>>) => void;

/** Chats that are saved as a file, and taken in from one. That goes on when their screen is closed, which shows it again. */
export class ChatFiles<Client extends Caller = Caller> {
  private files: readonly ChatFileNow<Client>[] = [];

  /** `onChange` shows what has changed. */
  constructor(private readonly onChange: () => void) {}

  /** The chat that is saved, or without a session the one that is taken in. The same object until something changes. */
  of(client: Client | null, sessionId?: string): ChatFileNow<Client> | undefined {
    return this.files.find((file) => file.client === client && file.sessionId === sessionId);
  }

  private set(files: readonly ChatFileNow<Client>[]): void {
    this.files = files;
    this.onChange();
  }

  /** Once at a time for a chat, and for taking one in. */
  async follow(
    first: Pick<ChatFileNow<Client>, 'client' | 'sessionId' | 'name' | 'totalBytes'>,
    { work, onStopped, onFailed }: {
      readonly work: (show: ShowChatFile, signal: AbortSignal) => Promise<void>;
      readonly onStopped: () => void;
      readonly onFailed: (err: unknown) => void;
    },
  ): Promise<void> {
    const before = this.of(first.client, first.sessionId);
    if (before?.stop) return;
    const stopper = new AbortController();
    let now: ChatFileNow<Client> = { ...first, doneBytes: 0, leftOut: [], stop: () => stopper.abort() };
    const change = (next: Partial<ChatFileNow<Client>>): void => {
      const changed = { ...now, ...next };
      const files = this.files.map((file) => (file === now ? changed : file));
      now = changed;
      this.set(files);
    };
    this.set([...this.files.filter((file) => file !== before), now]);
    try {
      await work(change, stopper.signal);
    } catch (err) {
      if (stopper.signal.aborted) onStopped();
      else onFailed(err);
    } finally {
      change({ stop: undefined });
      if (now.leftOut.length === 0) this.set(this.files.filter((file) => file !== now));
    }
  }
}
