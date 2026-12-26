/** Mails that are neither sent nor discarded. They are written down while they are typed, so that they are there again when the app has ended. */
import { createHash } from 'node:crypto';
import { readdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { UnsentMail } from '@goodvibes/client-runtime';
import { isProcessRunning, processName } from '@goodvibes/sandbox';
import { privateFile, remove, type FilesBeside } from '../files-beside.ts';
import { readRegularPrivateFile } from '../private-state-file.ts';

const WRITE_EVERY_MS = 250;
const LABEL = 'unsent mail';
const ENDING = '.json';

interface KeptMail {
  readonly key: string;
  readonly mail: UnsentMail;
}

function readKept(path: string): KeptMail | undefined {
  try {
    const { key, mail } = JSON.parse(readRegularPrivateFile(path) ?? '{}') as Partial<KeptMail>;
    const isMail = [key, mail?.to, mail?.subject, mail?.body].every((part) => typeof part === 'string');
    return isMail && key !== undefined && mail ? { key, mail } : undefined;
  } catch {
    return undefined;
  }
}

function changedAt(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/** Each app has a file of its own for each mail, named after its process. */
export class UnsentMails {
  /** By the machine they are written on and what they belong to. */
  private readonly mails = new Map<string, UnsentMail>();
  private readonly changed = new Map<string, UnsentMail | undefined>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private app: string | undefined;

  constructor(private readonly folder: string, private readonly files: FilesBeside) {}

  get(key: string): UnsentMail | undefined {
    return this.mails.get(key);
  }

  keys(): readonly string[] {
    return [...this.mails.keys()];
  }

  keep(key: string, mail: UnsentMail): void {
    this.mails.set(key, mail);
    this.writeDown(key, mail);
  }

  forget(key: string): void {
    this.mails.delete(key);
    this.writeDown(key, undefined);
  }

  /** `mail` as it would be with what is just being typed, which is part of it only with Enter. Without it the mail as it is. */
  writeDown(key: string, mail = this.mails.get(key)): void {
    this.changed.set(key, mail);
    this.timer ??= setTimeout(() => this.flush(), WRITE_EVERY_MS);
    this.timer.unref?.();
  }

  /** Has what changed written down now, without waiting for the moment. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const [key, mail] of this.changed) {
      const path = this.pathOf(key);
      this.files.order(() => (mail ? privateFile(path, JSON.stringify({ key, mail }), LABEL) : remove(path)), `mail ${key}`);
    }
    this.changed.clear();
  }

  /** Takes over what apps have left that ended. A mail that this one is writing itself comes first, and theirs once that is gone. */
  takeOver(): void {
    const left = this.leftBehind();
    if (left.length === 0) return;
    // What was ordered for a mail before was not meant for the one that takes its place.
    this.flush();
    this.files.finish();
    for (const { path, key, mail } of left) {
      if (this.mails.has(key)) continue;
      try {
        renameSync(path, this.pathOf(key));
      } catch {
        // Another app was faster.
        continue;
      }
      this.mails.set(key, mail);
    }
  }

  /** The newest first. */
  private leftBehind(): ReadonlyArray<KeptMail & { readonly path: string }> {
    let names: readonly string[] = [];
    try {
      names = readdirSync(this.folder);
    } catch {
      // Nothing was ever written there.
    }
    return names.flatMap((name) => {
      if (!name.endsWith(ENDING) || isProcessRunning(name.slice(name.lastIndexOf('@') + 1, -ENDING.length))) return [];
      const path = join(this.folder, name);
      const kept = readKept(path);
      return kept ? [{ ...kept, path, at: changedAt(path) }] : [];
    }).sort((a, b) => b.at - a.at);
  }

  private pathOf(key: string): string {
    this.app ??= processName(process.pid) ?? `${process.pid}`;
    return join(this.folder, `${createHash('sha256').update(key).digest('hex')}@${this.app}${ENDING}`);
  }
}
