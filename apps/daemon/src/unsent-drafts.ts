/* What is written in the terminal app and not sent yet lies in the data folder, for when the app is opened again. */
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isProcessRunning, writeFileAtomic } from '@goodvibes/sandbox';

/** With a folder in it for each chat and each app that writes in it, called `<chat>@<process>`. */
const BEING_WRITTEN = 'being-written';

/** The folders of the apps that have ended. A running one takes care of its own. */
export function draftsLeftBehind(dataDir: string, sessionId?: string): readonly string[] {
  const folder = join(dataDir, BEING_WRITTEN);
  try {
    return readdirSync(folder).flatMap((name) => {
      const at = name.lastIndexOf('@');
      const isMeant = sessionId === undefined || name.slice(0, at) === encodeURIComponent(sessionId);
      return at > 0 && isMeant && !isProcessRunning(name.slice(at + 1)) ? [join(folder, name)] : [];
    });
  } catch {
    // Nobody has written there yet.
    return [];
  }
}

/** The chat is deleted, and what was written in it goes as well, also when no terminal app is open to do it. */
export function forgetDrafts(dataDir: string, sessionId: string): void {
  for (const path of [...draftsLeftBehind(dataDir, sessionId), join(dataDir, 'unsent-images', `${encodeURIComponent(sessionId)}.json`)]) {
    rmSync(path, { recursive: true, force: true });
  }
  const file = join(dataDir, 'worktree-folds.json');
  try {
    const kept = JSON.parse(readFileSync(file, 'utf8')) as { readonly views?: Readonly<Record<string, unknown>> } | null;
    if (!kept?.views || !(sessionId in kept.views)) return;
    const { [sessionId]: _gone, ...views } = kept.views;
    writeFileAtomic(file, `${JSON.stringify({ ...kept, views }, null, 2)}\n`, { mode: 0o600 });
  } catch {
    // The terminal app has kept nothing there, or nothing it could read either.
  }
}
