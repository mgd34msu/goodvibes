/** The files that are added to the mails that are written in this browser. */
import { useSyncExternalStore } from 'react';
import type { FileAtHand } from '@goodvibes/client-runtime/large-files';
import { FilesOfMails, type MailFilesNow, type MailInWork } from '@goodvibes/client-runtime/mail-files';
import { blobAsBase64 } from './safe-browser.ts';
import { keepUnsentMail, unsentMail } from './unsent-mail.ts';

const listeners = new Set<() => void>();

export const filesOfMails = new FilesOfMails((change) => {
  change();
  for (const listener of listeners) listener();
});

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** `id` is what the mail is kept as in `unsent-mail.ts`. */
export const mailInWork = (hostId: string, id: string): MailInWork => ({
  key: `${hostId}:${id}`,
  read: () => unsentMail(hostId, id),
  keep: (mail) => keepUnsentMail(hostId, id, mail),
});

/** Gives another object after each change of the files of the mail, those included that it is kept with. */
export function useMailFiles({ key }: MailInWork): MailFilesNow {
  const read = (): MailFilesNow => filesOfMails.of(key);
  return useSyncExternalStore(subscribe, read, read);
}

export const fileAtHand = (file: File): FileAtHand => ({
  name: file.name,
  sizeBytes: file.size,
  read: (from, to) => blobAsBase64(file.slice(from, to), file.name),
});
