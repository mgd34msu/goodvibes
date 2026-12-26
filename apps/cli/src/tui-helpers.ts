import type { FileInMessage, OutputInMessage, SentParts } from '@goodvibes/contracts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

export type NamedInMessage = Pick<FileInMessage, 'name' | 'isCut' | 'missing'>;

/** Which files a message came with, and which it only names. Nothing without files. */
export function filesNotice(files: readonly NamedInMessage[]): string {
  if (files.length === 0) return '';
  const named = (list: readonly NamedInMessage[]): string => list.map(({ name, isCut, missing }) =>
    `@${sanitizeDisplayText(name)}${missing === undefined ? isCut ? ' (only its beginning)' : '' : ` (${sanitizeDisplayText(missing)})`}`).join(', ');
  const [along, leftOut] = [files.filter(({ missing }) => missing === undefined), files.filter(({ missing }) => missing !== undefined)];
  return `[${[along.length > 0 && `attached ${named(along)}`, leftOut.length > 0 && `not attached ${named(leftOut)}`].filter(Boolean).join('; ')}]`;
}

const outputsNotice = (outputs: readonly OutputInMessage[]): string =>
  (outputs.length === 0 ? '' : `[with the output of ${outputs.map(({ command }) => `!${sanitizeDisplayText(command)}`).join(', ')}]`);

/** What came with a message beside the words that were typed. */
export const withItNotice = ({ outputs, files }: Pick<SentParts, 'outputs' | 'files'>): string =>
  [outputsNotice(outputs), filesNotice(files)].filter(Boolean).join('\n');
