import { SQLiteError } from 'bun:sqlite';

/** Why something of a browser couldn't be read, for within a sentence. */
export function reasonOf(err: unknown): string {
  const { code = '', message } = err instanceof Error ? err as NodeJS.ErrnoException : new Error(String(err)) as NodeJS.ErrnoException;
  if (code === 'EACCES' || code === 'EPERM') {
    return process.platform === 'darwin'
      ? 'macOS only lets programs read it that have "Full Disk Access" in System Settings, Privacy & Security'
      : 'GoodVibes has no right to read it';
  }
  if (code === 'ENOENT') return 'it is gone';
  if (err instanceof SyntaxError || /^SQLITE_(?:NOTADB|CORRUPT)/.test(code)) return 'it is damaged';
  // A table or a column isn't there.
  if (err instanceof SQLiteError && err.errno === 1) return 'it holds no history that GoodVibes can read';
  return message;
}
