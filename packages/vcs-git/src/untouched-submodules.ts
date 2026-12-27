/**
 * Submodules in which nothing was made or changed, told without a run of Git in each of them: a project can have a
 * thousand. Only the plain case is told here. Whatever looks different in any way is left to Git.
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { Pace } from '@goodvibes/sandbox';
import { folderOf, listAllGit, placeOf } from './file-names.ts';
import { discoverRepoLayout, readHashSize } from './hardening.ts';
import { indexEntries, SUBMODULE_MODE, type HashSize, type IndexEntry } from './index-file.ts';
import type { GitExecOptions } from './index.ts';
import { entriesOf } from './nested-repositories.ts';
import { readCommitOf, readShortFile } from './submodule-commits.ts';

const LINK_MODE = 0o120000;
const SECOND = 1_000_000_000n;
/** One variable of a program can't be longer than twice this. */
const FOLDERS_AT_A_TIME_CHARS = 64 * 1024;

/**
 * The commits a submodule was put at before anything was made in it. They came with it, also when none of its remote
 * branches has them: a release that only a tag names, or the one commit of a shallow submodule. `onlyThose` says that
 * nothing was made in it at all.
 */
export function commitsItCameWith(gitDir: string): { readonly shas: readonly string[]; readonly onlyThose: boolean } {
  let log: string;
  try {
    log = readFileSync(join(gitDir, 'logs', 'HEAD'), 'utf8');
  } catch {
    return { shas: [], onlyThose: false };
  }
  const shas = new Set<string>();
  for (const line of log.split('\n').filter(Boolean)) {
    const [, sha, doing] = /^[0-9a-f]+ ([0-9a-f]{40,64}) [^\t]*\t(.*)$/.exec(line) ?? [];
    if (!sha || !doing || !(doing.startsWith('clone: ') || (doing.startsWith('checkout: ') && doing.endsWith(` to ${sha}`)))) {
      return { shas: [...shas], onlyThose: false };
    }
    shas.add(sha);
  }
  return { shas: [...shas], onlyThose: shas.size > 0 };
}

/** Adds what the files below a folder of branches say. Throws at a link: it can lead to all the files of the computer, or to itself. */
function addRefsBelow(commonDir: string, within: string, refs: Map<string, string>): void {
  for (const entry of readdirSync(join(commonDir, within), { withFileTypes: true })) {
    const ref = `${within}/${entry.name}`;
    if (entry.isDirectory()) addRefsBelow(commonDir, ref, refs);
    else refs.set(ref, (readShortFile(join(commonDir, ref)) ?? '').trimEnd());
  }
}

/**
 * Whether there is a stash, or a commit that didn't come with the submodule and that none of its remote branches is at.
 * Throws when that can't be told from the files alone.
 */
function mayHoldWork(gitDir: string, commonDir: string, commit: string): boolean {
  const refs = new Map<string, string>();
  for (const line of (readShortFile(join(commonDir, 'packed-refs')) ?? '').split('\n')) {
    const space = line.indexOf(' ');
    if (space > 0) refs.set(line.slice(space + 1), line.slice(0, space));
  }
  for (const folder of ['refs/heads', 'refs/remotes']) {
    const st = lstatSync(join(commonDir, folder), { throwIfNoEntry: false });
    if (st === undefined) continue;
    if (!st.isDirectory()) return true;
    addRefsBelow(commonDir, folder, refs);
  }
  if (refs.has('refs/stash') || existsSync(join(commonDir, 'refs', 'stash'))) return true;
  const known = new Set(commitsItCameWith(gitDir).shas);
  for (const [ref, sha] of refs) if (ref.startsWith('refs/remotes/')) known.add(sha);
  return !known.has(commit) || [...refs].some(([ref, sha]) => ref.startsWith('refs/heads/') && !known.has(sha));
}

/** Whether a file is what it was when Git put it into the index. */
function isAsInIndex({ mode, state }: IndexEntry, st: BigIntStats): boolean {
  if (mode === LINK_MODE ? !st.isSymbolicLink() : !st.isFile() || mode !== ((st.mode & 0o100n) === 0n ? 0o100644 : 0o100755)) return false;
  const [ctime, mtime] = [st.ctimeNs, st.mtimeNs];
  const known = [ctime / SECOND, ctime % SECOND, mtime / SECOND, mtime % SECOND, undefined, st.ino, undefined, st.uid, st.gid, st.size];
  return known.every((value, i) => value === undefined || BigInt.asUintN(32, value) === BigInt(state.readUInt32BE(i * 4)));
}

function hasContent(path: string | Buffer, mode: number, sha: string, hashSize: HashSize): boolean {
  const bytes = mode === LINK_MODE ? Buffer.from(readlinkSync(path, { encoding: 'buffer' })) : Buffer.from(readShortFile(path) ?? '', 'latin1');
  return createHash(hashSize === 32 ? 'sha256' : 'sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') === sha;
}

interface LookedAt {
  readonly gitDir: string;
  /** Where its commits and files are stored. */
  readonly objects: string;
  readonly commit: string;
  /** What is staged. Nothing is when the commit has it too. */
  readonly tree: string;
  /** The submodules in it, as `listMarkedFiles` says them. */
  readonly submodules: readonly string[];
}

/** Undefined when the submodule at `folder` has anything that is not in its index, or can hold work. */
async function lookAt(folder: string, pace: Pace): Promise<LookedAt | undefined> {
  const { gitDir, commonDir = gitDir, worktreeRoot } = discoverRepoLayout(folder);
  if (gitDir === undefined || commonDir === undefined || worktreeRoot !== folder) return undefined;
  const hashSize = readHashSize(gitDir, commonDir);
  const commit = readCommitOf(folder, hashSize);
  const objects = join(commonDir, 'objects');
  if (!commit || /[:"\n]/.test(objects) || mayHoldWork(gitDir, commonDir, commit)) return undefined;

  const index = join(gitDir, 'index');
  const written = lstatSync(index, { bigint: true });
  if (!written.isFile()) return undefined;
  const names = new Set<string>();
  const folders = new Set<string>(['']);
  const submodules: string[] = [];
  const entries = indexEntries(index, hashSize);
  let step = entries.next();
  for (; !step.done; step = entries.next()) {
    if (pace.isDue()) await pace.rest();
    const entry = step.value;
    if (entry.isInConflict() || entry.isMarked() || entry.isLeftOut()) return undefined;
    const name = entry.name();
    names.add(name);
    for (let above = folderOf(name); !folders.has(above); above = folderOf(above)) folders.add(above);
    const path = placeOf(folder, name);
    if (entry.mode === SUBMODULE_MODE) {
      const now = readCommitOf(path, hashSize);
      if (now === undefined || (now !== null && now !== entry.sha())) return undefined;
      submodules.push(`H 160000 ${entry.sha()} 0\t${name}`);
      continue;
    }
    const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!st || !isAsInIndex(entry, st)) return undefined;
    // One that changed in the second in which the index was written can look the same.
    if (st.mtimeNs / SECOND >= written.mtimeNs / SECOND && !hasContent(path, entry.mode, entry.sha(), hashSize)) return undefined;
  }
  if (step.value?.tree === undefined || step.value.others !== undefined) return undefined;

  let seen = 0;
  for (const todo = ['']; todo.length > 0;) {
    if (pace.isDue()) await pace.rest();
    const within = todo.pop()!;
    for (const { name, isDirectory } of entriesOf(placeOf(folder, within))) {
      const path = within === '' ? name : `${within}/${name}`;
      if (names.has(path)) seen += 1;
      else if (isDirectory && folders.has(path)) todo.push(path);
      else if (path !== '.git') return undefined;
    }
  }
  return seen === names.size ? { gitDir, objects, commit, tree: step.value.tree, submodules } : undefined;
}

/** The tree of each commit. One run of Git reads them from all the repositories. */
async function readTrees(top: string, repositories: readonly LookedAt[], options: GitExecOptions): Promise<ReadonlyMap<string, string>> {
  const trees = new Map<string, string>();
  for (let at = 0; at < repositories.length;) {
    const some: LookedAt[] = [];
    for (let chars = 0; at < repositories.length && chars < FOLDERS_AT_A_TIME_CHARS; at += 1) {
      some.push(repositories[at]!);
      chars += repositories[at]!.objects.length + 1;
    }
    const input = Buffer.from(some.map(({ commit }) => `${commit}^{tree}\n`).join(''));
    const answers = await listAllGit(top, ['cat-file', '--batch-check=%(objectname)'], { ...options, input, objects: some.map(({ objects }) => objects) }, '\n');
    some.forEach(({ commit }, i) => trees.set(commit, answers[i] ?? ''));
  }
  return trees;
}

/** The submodules among `paths` in the repository at `top` in which there is nothing but what came with them. */
export async function findUntouched(top: string, paths: readonly string[], options: GitExecOptions): Promise<ReadonlyMap<string, Pick<LookedAt, 'gitDir' | 'submodules'>>> {
  const found = new Map<string, LookedAt>();
  const pace = new Pace();
  try {
    for (const path of paths) {
      if (pace.isDue()) await pace.rest();
      const looked = await lookAt(join(top, path), pace).catch(() => undefined);
      if (looked !== undefined) found.set(path, looked);
    }
    const trees = await readTrees(top, [...found.values()], options);
    for (const [path, { commit, tree }] of found) if (trees.get(commit) !== tree) found.delete(path);
    return found;
  } catch {
    return new Map();
  }
}
