/**
 * What a paste puts into a field for a secret. One of several lines, such as a private key, is taken as it is; a single
 * line is taken without the line break that came along with it.
 */
export function pastedSecret(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n');
  return /\n[^\n]/.test(lines) ? lines : lines.replace(/\n+$/, '');
}

/** What is stored of a secret that somebody typed: a single line without the spaces around it, several lines as they are. */
export function typedSecret(text: string): string {
  const line = text.trim();
  return line.includes('\n') ? text : line;
}
