import { renameSync, writeFileSync } from 'node:fs';

/** Replaces the file as a whole, readable by the user alone. GoodVibes goes on when that fails. */
export function saveJsonFile(file: string, value: unknown, what: string): void {
  const next = `${file}.next`;
  try {
    writeFileSync(next, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    renameSync(next, file);
  } catch (err) {
    console.warn(`[goodvibes] Could not save ${what}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
