import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

export const attachedFilesNotice = (files: readonly string[]): string =>
  `[attached ${files.map((f) => `@${sanitizeDisplayText(f)}`).join(', ')}]`;

/** What was typed in a message as it was sent, apart from the output of `!` commands before it and the attached files after it. */
export function readSentPrompt(content: string): { readonly text: string; readonly outputs: string; readonly attachedFiles: readonly string[] } {
  const [before = ''] = /^(?:<shell_context command="[^"]*" exitCode="[^"]*">\n[\s\S]*?\n<\/shell_context>\n\n)+/.exec(content) ?? [];
  const typed = content.slice(before.length);
  const outputs = before.trimEnd();
  const filesAt = typed.endsWith('\n</file>') ? typed.search(/\n\n<file path="[^"\n]*">\n/) : -1;
  if (filesAt < 0) return { text: typed, outputs, attachedFiles: [] };
  const attachedFiles = [...typed.slice(filesAt).matchAll(/(?:^|<\/file>)\n\n<file path="([^"\n]*)">\n/g)].map((m) =>
    m[1]!.replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
  return { text: typed.slice(0, filesAt), outputs, attachedFiles };
}
