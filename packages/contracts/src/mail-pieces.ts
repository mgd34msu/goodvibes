/** A file of a mail; `textAt` tells before which character of the text it stands. One without it stands behind the text. */
interface FileInMail {
  readonly filename: string;
  readonly textAt?: number | undefined;
}

export interface MailPiece<F> {
  readonly text: string;
  /** What stands behind this text. */
  readonly files: readonly F[];
}

/** The text of a mail, cut where its files stand. The last piece has those that stand behind the whole text. */
export function mailPieces<F extends FileInMail>(text: string, files: readonly F[]): ReadonlyArray<MailPiece<F>> {
  const placeOf = ({ textAt }: F): number => (textAt !== undefined && textAt < text.length ? textAt : text.length);
  const places = [...new Set([...files.map(placeOf), text.length])].sort((a, b) => a - b);
  return places.map((at, i) => ({
    text: text.slice(places[i - 1] ?? 0, at).replace(/^\n+/, '').trimEnd(),
    files: files.filter((file) => placeOf(file) === at),
  }));
}

/** What is still open about a mail. */
export interface MailState {
  /** Whether its mail server has not sent all of its text or said what is attached. */
  readonly isIncomplete?: boolean | undefined;
  /** Of a draft: it was sent, and it is not known whether it went out. */
  readonly mayBeOut?: boolean | undefined;
  /** Of a sent mail: why its mail account could not get a copy of it yet. */
  readonly noCopyBecause?: string | undefined;
}

/** What stands with a mail that was sent from here, in the list and when it is open. */
export function sendingRemark({ mayBeOut, noCopyBecause }: MailState): string | undefined {
  if (mayBeOut) return 'This mail may have gone out already: the sending did not end properly. See whether it arrived before you send it again.';
  if (noCopyBecause === undefined) return undefined;
  return `Sent, but the mail account has no copy of it among its sent mails yet: ${noCopyBecause.replace(/\.$/, '')}. GoodVibes tries again.`;
}

/** What stands with an open mail as long as something about it is open. */
export function mailRemarks(mail: MailState): readonly string[] {
  const ofSending = sendingRemark(mail);
  return [
    ...(ofSending === undefined ? [] : [ofSending]),
    ...(mail.isIncomplete ? ['The mail server has not sent all of this mail yet. Text or attachments can be missing.'] : []),
  ];
}

/** The text of a mail with the names of the files that stand between its lines. */
export function mailTextWithFiles(text: string, files: readonly FileInMail[]): string {
  const pieces = mailPieces(text, files);
  return pieces
    .flatMap((piece, i) => [piece.text, ...(i < pieces.length - 1 ? piece.files.map((file) => `[${file.filename}]`) : [])])
    .filter(Boolean)
    .join('\n\n');
}
