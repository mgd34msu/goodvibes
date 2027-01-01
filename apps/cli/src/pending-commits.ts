/** The commits that were begun in this app. When it is closed or killed meanwhile, the next one says how they ended. */
import { readdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  commitAndWatch, commitDoneLine, followCommit, parseBegunCommit, splitCommitError, type BegunCommit, type GoodVibesClient,
} from '@goodvibes/client-runtime';
import type { CommitResult, CommitRun } from '@goodvibes/contracts';
import { isProcessRunning, processName } from '@goodvibes/sandbox';
import { readRegularPrivateFile, writePrivateJsonAtomic } from './private-state-file.ts';
import { isOnThisComputer } from './session-folder.ts';
import { stripAllAnsi } from './tui/ansi-sanitize.ts';

interface KeptCommit extends BegunCommit {
  readonly computer: string;
  readonly cwd: string;
  /** The process of the app that waits for its end. */
  readonly app: string;
}

/** The commits whose screen in this app waits for them. */
const awaited = new Set<string>();

const folderIn = (dataDir: string): string => join(dataDir, 'begun-commits');
const thisApp = (): string => processName(process.pid) ?? '';

function computerOf(client: GoodVibesClient): string {
  const route = client.getActiveRoute?.();
  return isOnThisComputer(client) || !route ? 'here' : `${route.url} ${route.relay?.rendezvousId ?? ''}`.trim();
}

function write(file: string, commit: KeptCommit): void {
  try {
    writePrivateJsonAtomic(file, JSON.stringify(commit), 'begun commit');
  } catch {
    // The commit is made all the same.
  }
}

function read(file: string): KeptCommit | null {
  const raw = readRegularPrivateFile(file);
  const commit = parseBegunCommit(raw);
  if (!raw || !commit) return null;
  const { computer = '', cwd = '', app = '' } = JSON.parse(raw) as Partial<KeptCommit>;
  return { ...commit, computer, cwd, app };
}

/** `commitAndWatch` for a commit of which the end is told also when this app is gone by then. */
export async function commitAndKeep(
  dataDir: string | undefined,
  client: GoodVibesClient,
  cwd: string,
  message: string,
  onRun: (run: CommitRun | null) => void,
): Promise<CommitResult> {
  let begun: { readonly id: string; readonly file: string } | undefined;
  try {
    return await commitAndWatch(client, cwd, message, onRun, (commit) => {
      if (commit && dataDir) {
        begun = { id: commit.id, file: join(folderIn(dataDir), `${commit.id}.json`) };
        awaited.add(begun.id);
        write(begun.file, { ...commit, computer: computerOf(client), cwd, app: thisApp() });
      } else if (!commit && begun) {
        rmSync(begun.file, { force: true });
      }
    });
  } finally {
    if (begun) awaited.delete(begun.id);
  }
}

/** Says how the commits ended that were begun on this computer by an app that is gone. What this returns ends it. */
export function followBegunCommits(dataDir: string, client: GoodVibesClient, say: (note: string, isError: boolean) => void): () => void {
  const ending = new AbortController();
  let names: readonly string[] = [];
  try {
    names = readdirSync(folderIn(dataDir)).filter((name) => name.endsWith('.json'));
  } catch {
    // There are none.
  }
  const computer = computerOf(client);
  for (const name of names) {
    const file = join(folderIn(dataDir), name);
    const commit = read(file);
    if (!commit || commit.computer !== computer || awaited.has(commit.id)) continue;
    if (commit.app !== thisApp() && isProcessRunning(commit.app)) continue;
    // So that another app doesn't say it too.
    write(file, { ...commit, app: thisApp() });
    void followCommit(client, commit.cwd, commit.id, () => {}, ending.signal).then((outcome) => {
      if (!outcome) return;
      rmSync(file, { force: true });
      const folder = basename(commit.cwd) || commit.cwd;
      if ('result' in outcome) return say(stripAllAnsi(`${folder}: ${commitDoneLine(outcome.result)}`), false);
      const { head, output } = splitCommitError(outcome.error);
      return say(stripAllAnsi([`${folder}: ${head}`, `Commit message: ${commit.message}`, output].filter(Boolean).join('\n\n')), true);
    });
  }
  return () => ending.abort();
}
