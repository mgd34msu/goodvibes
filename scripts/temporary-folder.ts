import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const folders = new Set<string>();
let isWatching = false;

export function removeTemporaryFolder(folder: string): void {
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    folders.delete(folder);
  } catch {
    // Windows may hold database files a little longer than the process that had them open. The end of the script tries again.
  }
}

function watchEnd(): void {
  isWatching = true;
  process.on('exit', () => {
    for (const folder of folders) removeTemporaryFolder(folder);
  });
  for (const [signal, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]] as const) {
    process.on(signal, () => process.exit(code));
  }
}

/** A folder for the script that asks. It goes with the script at the latest, also when that fails or is stopped. */
export function temporaryFolder(prefix: string): string {
  if (!isWatching) watchEnd();
  const folder = mkdtempSync(join(tmpdir(), prefix));
  folders.add(folder);
  return folder;
}
