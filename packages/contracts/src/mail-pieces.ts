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

/** Stands with an open mail as long as its mail server has not sent all of its text or said what is attached. */
export const MAIL_IS_INCOMPLETE = 'The mail server has not sent all of this mail yet. Text or attachments can be missing.';

/** The text of a mail with the names of the files that stand between its lines. */
export function mailTextWithFiles(text: string, files: readonly FileInMail[]): string {
  const pieces = mailPieces(text, files);
  return pieces
    .flatMap((piece, i) => [piece.text, ...(i < pieces.length - 1 ? piece.files.map((file) => `[${file.filename}]`) : [])])
    .filter(Boolean)
    .join('\n\n');
}
