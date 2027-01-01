/** Mails that are neither sent nor discarded. They are written down while they are typed, so that they are there again when the app has ended. */
import { createHash } from 'node:crypto';
import { readdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { UnsentMail } from '@goodvibes/client-runtime';
import { isProcessRunning, processName } from '@goodvibes/sandbox';
import { privateFile, remove, type FilesBeside } from '../async-file-writer.ts';
import { readRegularPrivateFile } from '../private-state-file.ts';

const WRITE_EVERY_MS = 250;
const LABEL = 'unsent mail';
const ENDING = '.json';

interface KeptMail {
  readonly key: string;
  readonly mail: UnsentMail;
}

interface StoredMail extends KeptMail {
  readonly path: string;
}

/** `id` is that of the draft or the answered mail. */
export const mailKey = (service: string, id: string): string => `${service} ${id}`;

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
  /** By `mailKey`. */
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

  /** What was written before the service said who it is is known by it from now on. */
  goOnAs(service: string, computer: string): void {
    for (const [key, mail] of this.mails) {
      if (!key.startsWith(`${computer} `)) continue;
      const now = mailKey(service, key.slice(computer.length + 1));
      if (this.mails.has(now)) continue;
      this.keep(now, mail);
      this.forget(key);
    }
  }

  /** This computer has nothing to do with the service any more. What another app that runs has written there goes as well. */
  forgetService(service: string): void {
    const isOfIt = (key: string): boolean => key.startsWith(mailKey(service, ''));
    for (const key of [...this.mails.keys(), ...this.changed.keys()]) if (isOfIt(key)) this.forget(key);
    this.flush();
    for (const { key, path } of this.stored()) if (isOfIt(key)) this.files.order(() => remove(path));
  }

  /** The newest first. */
  private leftBehind(): readonly StoredMail[] {
    return this.stored((process) => !isProcessRunning(process))
      .map((one) => ({ ...one, at: changedAt(one.path) }))
      .sort((a, b) => b.at - a.at);
  }

  private stored(isWanted: (process: string) => boolean = () => true): readonly StoredMail[] {
    let names: readonly string[] = [];
    try {
      names = readdirSync(this.folder);
    } catch {
      // Nothing was ever written there.
    }
    return names.flatMap((name) => {
      if (!name.endsWith(ENDING) || !isWanted(name.slice(name.lastIndexOf('@') + 1, -ENDING.length))) return [];
      const path = join(this.folder, name);
      const kept = readKept(path);
      return kept ? [{ ...kept, path }] : [];
    });
  }

  private pathOf(key: string): string {
    this.app ??= processName(process.pid) ?? `${process.pid}`;
    return join(this.folder, `${createHash('sha256').update(key).digest('hex')}@${this.app}${ENDING}`);
  }
}
