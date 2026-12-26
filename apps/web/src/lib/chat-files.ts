/** Chats that are saved as a file, and taken in from one. That goes on when their screen is closed, which shows it again. */
import { useSyncExternalStore } from 'react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import { saveChat, takeInChat } from '@goodvibes/client-runtime/chat-handover';
import { firstChars } from '@goodvibes/contracts';
import { fileAtHand } from './file-at-hand.ts';
import { errMsg } from './rpc-helpers.ts';
import { safeBase64UrlToUint8Array } from './safe-browser.ts';
import { saveFile } from './save-file.ts';
import { isStepUpCancelledError } from './step-up-rpc.ts';
import type { Notify } from './use-client-calls.ts';

export interface ChatFileNow {
  readonly client: GoodVibesClient;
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

let files: readonly ChatFileNow[] = [];
const listeners = new Set<() => void>();

function set(next: readonly ChatFileNow[]): void {
  files = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The chat that is saved, or without a session the one that is taken in. */
export function useChatFile(client: GoodVibesClient | null, sessionId?: string): ChatFileNow | undefined {
  const read = (): ChatFileNow | undefined => files.find((file) => file.client === client && file.sessionId === sessionId);
  return useSyncExternalStore(subscribe, read, read);
}

type Show = (change: Partial<Pick<ChatFileNow, 'name' | 'totalBytes' | 'doneBytes' | 'leftOut'>>) => void;

async function follow(
  first: Pick<ChatFileNow, 'client' | 'sessionId' | 'name' | 'totalBytes'>,
  onNotify: Notify,
  { work, stopped }: { readonly work: (show: Show, signal: AbortSignal) => Promise<void>; readonly stopped: string },
): Promise<void> {
  const isSame = ({ client, sessionId }: ChatFileNow): boolean => client === first.client && sessionId === first.sessionId;
  if (files.some((file) => isSame(file) && file.stop)) return;
  const stopper = new AbortController();
  let now: ChatFileNow = { ...first, doneBytes: 0, leftOut: [], stop: () => stopper.abort() };
  const change = (next: Partial<ChatFileNow>): void => {
    const before = now;
    now = { ...before, ...next };
    set(files.map((file) => (file === before ? now : file)));
  };
  set([...files.filter((file) => !isSame(file)), now]);
  try {
    await work(change, stopper.signal);
  } catch (err) {
    const reason = isStepUpCancelledError(err) ? (err as Error).cause : err;
    if (stopper.signal.aborted) onNotify(stopped, 'info');
    else if (reason) onNotify(errMsg(reason), 'error');
  } finally {
    change({ stop: undefined });
    if (now.leftOut.length === 0) set(files.filter((file) => file !== now));
  }
}

export const saveChatFile = (client: GoodVibesClient, sessionId: string, includeGit: boolean, onNotify: Notify): Promise<void> => follow({ client, sessionId }, onNotify, {
  stopped: 'The chat was not saved.',
  work: async (show, signal) => {
    const pieces: Blob[] = [];
    // The browser keeps them on the drive when they are many.
    const { name, warnings } = await saveChat(client, { sessionId, includeGit }, (base64) => {
      pieces.push(new Blob([safeBase64UrlToUint8Array(base64) ?? new Uint8Array(0)]));
    }, {
      signal,
      onPacked: ({ name: savedAs, sizeBytes }) => show({ name: savedAs, totalBytes: sizeBytes }),
      onBytes: (doneBytes) => show({ doneBytes }),
    });
    let isSaved = true;
    const tell: Notify = (said, tone) => {
      isSaved &&= tone !== 'error';
      onNotify(said, tone);
    };
    await saveFile(name, new Blob(pieces), tell, 'The chat is saved.');
    if (!isSaved || warnings.length === 0) return;
    show({ leftOut: warnings });
    onNotify('Not all of the chat is in the file. The rest is named where you saved it.', 'info');
  },
});

export function takeInChatFile(client: GoodVibesClient, call: ProgramRpcCall, picked: File, onNotify: Notify): Promise<void> {
  const file = fileAtHand(picked);
  return follow({ client, name: file.name, totalBytes: file.sizeBytes }, onNotify, {
    stopped: `"${file.name}" was not taken in.`,
    work: async (show, signal) => {
      const id = firstChars(`${picked.lastModified}:${file.sizeBytes}:${file.name}`, 256);
      await takeInChat(client, call, { ...file, id }, { onBytes: (doneBytes) => show({ doneBytes }), signal });
      onNotify('The chat is here now, in the list of your chats.', 'success');
    },
  });
}
