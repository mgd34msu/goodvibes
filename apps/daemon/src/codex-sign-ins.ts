/** Notices a sign-in to a Codex account that was not made here, such as with `codex login` in a terminal. */
import { statSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';
import { FIRST_ACCOUNT, unrefTimer, type ProgramAccountSettings } from '@goodvibes/contracts';
import type { ProgramAccount } from '@goodvibes/driver-core';

const SIGN_IN_FILE = 'auth.json';
/** Codex writes the file in several steps. */
const QUIET_MS = 250;
const LOOK_AGAIN_MS = 1_000;

export interface CodexSignInFolder {
  readonly id: string;
  readonly folder: string;
}

export interface CodexSignInsDeps {
  /** Who is signed in to the account; nothing when Codex did not say. */
  readonly who: (id: string) => Promise<string | undefined>;
  readonly changed: (id: string) => void;
}

export function codexFolders(accounts: readonly ProgramAccountSettings[]): readonly CodexSignInFolder[] {
  return accounts.flatMap(({ driverId, id, folder, isOn }) => (driverId === 'codex' && isOn && folder ? [{ id, folder }] : []));
}

export function codexAccount(id: string): ProgramAccount {
  return { profileId: id === FIRST_ACCOUNT ? undefined : id };
}

/** Which folder it is: one that was deleted and made again is another one. */
function folderIdentity(folder: string): string | undefined {
  try {
    const { dev, ino, birthtimeMs } = statSync(folder);
    return `${dev} ${ino} ${birthtimeMs}`;
  } catch {
    return undefined;
  }
}

/** Tells of every change of the sign-in in the folder, which need not exist yet. Returns how to end it. */
function watchFolder(folder: string, told: () => void): () => void {
  let watchers: readonly FSWatcher[] = [];
  let again: ReturnType<typeof setTimeout> | undefined;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let isFirst = true;
  const tellSoon = (): void => {
    clearTimeout(quiet);
    quiet = setTimeout(told, QUIET_MS);
    unrefTimer(quiet);
  };
  const end = (): void => {
    clearTimeout(again);
    for (const watcher of watchers) watcher.close();
    watchers = [];
  };
  const lookLater = (): void => {
    end();
    again = setTimeout(begin, LOOK_AGAIN_MS);
    unrefTimer(again);
  };
  const begin = (): void => {
    const identity = folderIdentity(folder);
    if (identity === undefined) {
      isFirst = false;
      lookLater();
      return;
    }
    try {
      watchers = [
        watch(folder, { persistent: false }, (_event, name) => { if (name === null || name === SIGN_IN_FILE) tellSoon(); }),
        watch(dirname(folder), { persistent: false }, (_event, name) => {
          if ((name === null || name === basename(folder)) && folderIdentity(folder) !== identity) lookLater();
        }),
      ];
      for (const watcher of watchers) watcher.on('error', lookLater);
    } catch {
      lookLater();
      return;
    }
    // What was in a folder that came later is as good as a change.
    if (!isFirst) tellSoon();
    isFirst = false;
  };
  begin();
  return () => {
    end();
    clearTimeout(quiet);
  };
}

export class CodexSignIns {
  private readonly watched = new Map<string, { readonly folder: string; readonly end: () => void }>();
  private readonly known = new Map<string, string>();

  constructor(private readonly deps: CodexSignInsDeps) {}

  /** The accounts that are on. With only one there is nothing to mix up, and nothing is watched. */
  follow(accounts: readonly CodexSignInFolder[]): void {
    const wanted = new Map(accounts.length > 1 ? accounts.map(({ id, folder }) => [id, folder]) : []);
    for (const [id, { folder, end }] of [...this.watched]) {
      if (wanted.get(id) === folder) continue;
      end();
      this.watched.delete(id);
    }
    for (const [id, folder] of wanted) {
      if (this.watched.has(id)) continue;
      this.watched.set(id, { folder, end: watchFolder(folder, () => { void this.look(id); }) });
    }
  }

  private async look(id: string): Promise<void> {
    const who = await this.deps.who(id).catch(() => undefined);
    // Codex renews its sign-in by itself, and then it is still the same account.
    if (who === undefined || !this.watched.has(id) || this.known.get(id) === who) return;
    this.known.set(id, who);
    this.deps.changed(id);
  }

  dispose(): void {
    this.follow([]);
  }
}
