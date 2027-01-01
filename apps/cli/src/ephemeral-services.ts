/**
 * Services that end with their window, as with `--standalone` and `--ssh`. Each is noted while it runs. One that is killed
 * leaves its folder behind and what was not sent in its chats, and the next start clears that.
 */
import { chmodSync, mkdtempSync, readdirSync, unlinkSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { isProcessRunning, processName, removeTreeSync } from '@goodvibes/sandbox';
import { readPrivateJson, writePrivateJsonAtomic } from './private-state-file.ts';

interface PassingNote {
  readonly process: string;
  /** The data folder can be on a disk that several computers use. */
  readonly computer: string;
  readonly folder: string;
  readonly service?: string | undefined;
}

function asNote(value: unknown): PassingNote | undefined {
  const { process, computer, folder, service } = (value ?? {}) as Readonly<Record<string, unknown>>;
  if (typeof process !== 'string' || typeof computer !== 'string' || typeof folder !== 'string') return undefined;
  return { process, computer, folder, ...(typeof service === 'string' ? { service } : {}) };
}

const OWN_FOLDER = /^gv-(?:standalone|standalone-daemon|ssh-client)-\w+$/;

const notesIn = (dataDir: string): string => join(dataDir, 'runtime', 'windows');
const notePath = (dataDir: string, folder: string): string => join(notesIn(dataDir), `${basename(folder)}.json`);

/** Which data folder holds the note about a folder. */
const notedIn = new Map<string, string>();

/** The id of the service is added as soon as it is known. */
export function notePassingService(dataDir: string, folder: string, service?: string): void {
  // Without a name nobody could tell later whether this process still runs.
  const own = processName(process.pid);
  if (own === null) return;
  const note: PassingNote = { process: own, computer: hostname(), folder, service };
  try {
    writePrivateJsonAtomic(notePath(dataDir, folder), JSON.stringify(note), 'the note about a service of one window');
    notedIn.set(folder, dataDir);
  } catch {
    // It runs without that all the same.
  }
}

export function newPassingFolder(dataDir: string, kind: 'standalone' | 'standalone-daemon' | 'ssh-client'): string {
  const folder = mkdtempSync(join(tmpdir(), `gv-${kind}-`));
  chmodSync(folder, 0o700);
  notePassingService(dataDir, folder);
  return folder;
}

export function removePassingFolder(folder: string): void {
  removeTreeSync(folder);
  const dataDir = notedIn.get(folder);
  if (dataDir === undefined) return;
  notedIn.delete(folder);
  try { unlinkSync(notePath(dataDir, folder)); } catch { /* the next start does it */ }
}

/** Clears what services left behind whose window was killed. */
export async function clearKilledServices(dataDir: string): Promise<void> {
  let names: readonly string[];
  try {
    names = readdirSync(notesIn(dataDir)).filter((name) => name.endsWith('.json'));
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(notesIn(dataDir), name);
    const note = readPrivateJson(path, asNote).value;
    if (note && (note.computer !== hostname() || isProcessRunning(note.process))) continue;
    try {
      if (note?.service !== undefined) {
        const { forgetServiceHere } = await import('./tui/chat-drafts.ts');
        await forgetServiceHere(dataDir, note.service);
      }
      if (note && OWN_FOLDER.test(basename(note.folder))) removeTreeSync(note.folder);
      unlinkSync(path);
    } catch {
      // The next start tries it again.
    }
  }
}
