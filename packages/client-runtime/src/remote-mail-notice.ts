import { whyNotDone } from './connection-errors.ts';

/** What a list of mails lacks, as `email.list` tells it: mails that are still only on their mail server. */
export interface MailOnServer {
  /** Mails from before this time, in milliseconds, can be missing in the list. */
  readonly before: number;
  /** The mailbox that could not be asked, and why. Without them `email.older` fetches the next mails. */
  readonly mailbox?: string | undefined;
  readonly error?: string | undefined;
}

/** A line that stands in a list of mails where it lacks some. */
export interface OlderMailLine {
  /** It stands before the mail with this place in the list, or at the end. */
  readonly index: number;
  readonly text: string;
  /** They did not come, and are asked for again only when somebody wants that. */
  readonly isProblem: boolean;
}

/** A search asks the mail server once nobody has typed for this long. */
export const MAIL_SEARCH_PAUSE_MS = 1_000;

/** The lines for the mails that are shown, of `total` stored ones. What stands further down comes with those. */
export function olderMailLines(list: {
  readonly mails: readonly { readonly receivedAt: number }[];
  readonly total: number;
  readonly missing: readonly MailOnServer[];
  readonly isSearch: boolean;
  /** Why the last call of `email.older` for this list failed. */
  readonly failed?: string | undefined;
}): readonly OlderMailLine[] {
  const { mails, total, missing, isSearch, failed } = list;
  return missing.flatMap(({ before, mailbox, error = failed }) => {
    const older = mails.findIndex(({ receivedAt }) => receivedAt < before);
    if (older < 0 && mails.length < total) return [];
    const whose = mailbox ?? 'the mail server';
    const text = error === undefined
      ? isSearch ? 'Searching the mail server…' : 'Loading older mail…'
      : isSearch
        ? whyNotDone(`${whose.charAt(0).toUpperCase()}${whose.slice(1)} could not be searched${mailbox === undefined ? '' : ' on its mail server'}`, error)
        : whyNotDone(`Older mail${mailbox === undefined ? '' : ` of ${mailbox}`} could not be loaded`, error);
    return [{ index: older < 0 ? mails.length : older, text, isProblem: error !== undefined }];
  });
}
