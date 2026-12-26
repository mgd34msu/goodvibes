/** Chats that are saved as a file, and taken in from one. That goes on when their screen is closed, which shows it again. */
import { useSyncExternalStore } from 'react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import { ChatFiles, HANDOVER_WORDS as WORDS, saveChat, takeInChat, type ChatFileNow } from '@goodvibes/client-runtime/chat-handover';
import { firstChars } from '@goodvibes/contracts';
import { fileAtHand } from './file-at-hand.ts';
import { errMsg } from './rpc-helpers.ts';
import { safeBase64UrlToUint8Array } from './safe-browser.ts';
import { saveFile } from './save-file.ts';
import { isStepUpCancelledError } from './step-up-rpc.ts';
import type { Notify } from './use-client-calls.ts';

const listeners = new Set<() => void>();
const files = new ChatFiles<GoodVibesClient>(() => {
  for (const listener of listeners) listener();
});

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The chat that is saved, or without a session the one that is taken in. */
export function useChatFile(client: GoodVibesClient | null, sessionId?: string): ChatFileNow<GoodVibesClient> | undefined {
  const read = (): ChatFileNow<GoodVibesClient> | undefined => files.of(client, sessionId);
  return useSyncExternalStore(subscribe, read, read);
}

const failed = (onNotify: Notify) => (err: unknown): void => {
  const reason = isStepUpCancelledError(err) ? (err as Error).cause : err;
  if (reason) onNotify(errMsg(reason), 'error');
};

export const saveChatFile = (client: GoodVibesClient, sessionId: string, includeGit: boolean, onNotify: Notify): Promise<void> => files.follow({ client, sessionId }, {
  onStopped: () => onNotify(WORDS.notSaved, 'info'),
  onFailed: failed(onNotify),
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
  return files.follow({ client, name: file.name, totalBytes: file.sizeBytes }, {
    onStopped: () => onNotify(`"${file.name}" was not taken in.`, 'info'),
    onFailed: failed(onNotify),
    work: async (show, signal) => {
      const id = firstChars(`${picked.lastModified}:${file.sizeBytes}:${file.name}`, 256);
      await takeInChat(client, call, { ...file, id }, { onBytes: (doneBytes) => show({ doneBytes }), signal });
      onNotify(WORDS.isHere, 'success');
    },
  });
}
