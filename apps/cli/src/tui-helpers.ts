import { withoutFileTexts, type FileInMessage } from '@goodvibes/contracts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

export type NamedInMessage = Omit<FileInMessage, 'block'>;

/** Which files a message came with, and which it only names. Nothing without files. */
export function filesNotice(files: readonly NamedInMessage[]): string {
  if (files.length === 0) return '';
  const named = (list: readonly NamedInMessage[]): string => list.map(({ name, isCut, missing }) =>
    `@${sanitizeDisplayText(name)}${missing === undefined ? isCut ? ' (only its beginning)' : '' : ` (${sanitizeDisplayText(missing)})`}`).join(', ');
  const [along, leftOut] = [files.filter(({ missing }) => missing === undefined), files.filter(({ missing }) => missing !== undefined)];
  return `[${[along.length > 0 && `attached ${named(along)}`, leftOut.length > 0 && `not attached ${named(leftOut)}`].filter(Boolean).join('; ')}]`;
}

/** What was typed in a message as it was sent, apart from the output of `!` commands before it and the files it names. */
export function readSentPrompt(content: string): { readonly text: string; readonly outputs: string; readonly files: readonly FileInMessage[] } {
  const [before = ''] = /^(?:<shell_context command="[^"]*" exitCode="[^"]*">\n[\s\S]*?\n<\/shell_context>\n\n)+/.exec(content) ?? [];
  return { ...withoutFileTexts(content.slice(before.length)), outputs: before.trimEnd() };
}
