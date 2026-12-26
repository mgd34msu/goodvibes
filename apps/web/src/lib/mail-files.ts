/** The files that are added to the mails that are written in this browser. */
import { useSyncExternalStore } from 'react';
import { FilesOfMails, type MailFilesNow, type MailInWork } from '@goodvibes/client-runtime/mail-files';
import { forgetUnsentMail, keepUnsentMail, unsentMail } from './unsent-mail.ts';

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
  id,
  read: () => unsentMail(hostId, id),
  keep: (mail) => keepUnsentMail(hostId, id, mail),
  forget: () => forgetUnsentMail(hostId, id),
});

/** Gives another object after each change of the files of the mail, those included that it is kept with. */
export function useMailFiles({ key }: MailInWork): MailFilesNow {
  const read = (): MailFilesNow => filesOfMails.of(key);
  return useSyncExternalStore(subscribe, read, read);
}
