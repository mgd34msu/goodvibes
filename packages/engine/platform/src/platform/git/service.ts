import { assertSynchronousJudgmentGuard } from '@goodvibes/judgment/decisions';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { SimpleGit } from 'simple-git';
import { createSimpleGit } from './optional-simple-git.js';
import { parseUnifiedDiff, type StructuredDiff } from './structured-diff.js';
import type { HookDispatcher } from '../hooks/dispatcher.js';
import type { HookEvent } from '../hooks/types.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import { isInsideProductWorktreeDirectory, markProductWorktree } from './product-worktree-marker.js';
import { captureExistingDirectory } from '../utils/atomic-json-store.js';
import { fileObservationIdentity, readFileObservation } from '../utils/file-observation.js';

/** Private native creation facts. Only a successful original Git command can
 * issue this observation; a branch name or caller DTO cannot manufacture it. */
export interface GitWorktreeCreationFacts {
  readonly schema: 1;
  readonly path: string;
  readonly branch: string;
  readonly worktree: { readonly path: string; readonly physical: string };
  readonly administration: { readonly path: string; readonly physical: string };
  readonly gitFile: { readonly path: string; readonly physical: string; readonly contents: string };
  readonly head: { readonly path: string; readonly physical: string };
}
export interface GitWorktreeCreationObservation {
  readonly facts: GitWorktreeCreationFacts;
  assertCurrent(): void;
}
const worktreeCreations = new WeakMap<GitService, GitWorktreeCreationObservation>();
const creationDirectoryStamp = (path: string): string => {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Created worktree directory is unavailable');
  return [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid, stat.birthtimeNs].join(':');
};
function captureWorktreeCreation(path: string, branch: string, workingDirectory: string): GitWorktreeCreationObservation {
  const root = captureExistingDirectory(resolve(workingDirectory, path)), gitFilePath = join(root.canonical, '.git');
  root.assertCurrent();
  const gitFile = readFileObservation(gitFilePath);
  let contents: string;
  try { contents = new TextDecoder('utf-8', { fatal: true }).decode(gitFile.bytes); }
  catch { throw new Error('Created worktree Git binding is invalid'); }
  if (!contents.startsWith('gitdir: ') || !contents.endsWith('\n')) throw new Error('Created worktree Git binding is invalid');
  const adminPath = resolve(dirname(gitFilePath), contents.slice('gitdir: '.length, -1));
  const admin = captureExistingDirectory(adminPath), headPath = join(admin.canonical, 'HEAD');
  const head = readFileObservation(headPath);
  if (head.bytes.toString('utf8') !== `ref: refs/heads/${branch}\n`) throw new Error('Created worktree branch changed');
  const facts: GitWorktreeCreationFacts = Object.freeze({ schema: 1, path, branch,
    worktree: Object.freeze({ path: root.canonical, physical: creationDirectoryStamp(root.canonical) }),
    administration: Object.freeze({ path: admin.canonical, physical: creationDirectoryStamp(admin.canonical) }),
    gitFile: Object.freeze({ path: gitFilePath, physical: gitFile.physical, contents }),
    head: Object.freeze({ path: headPath, physical: head.physical }) });
  const observation = Object.freeze({ facts, assertCurrent() {
    root.assertCurrent(); admin.assertCurrent();
    if (creationDirectoryStamp(facts.worktree.path) !== facts.worktree.physical
      || creationDirectoryStamp(facts.administration.path) !== facts.administration.physical
      || fileObservationIdentity(facts.gitFile.path) !== facts.gitFile.physical
      || fileObservationIdentity(facts.head.path) !== facts.head.physical) throw new Error('Original created worktree changed');
  } });
  observation.assertCurrent(); return observation;
}
/** Read-only lookup over the exact service that completed native creation. */
export function readGitWorktreeCreation(service: GitService, path: string, branch: string): GitWorktreeCreationObservation | undefined {
  const observation = worktreeCreations.get(service);
  if (!observation || observation.facts.path !== path || observation.facts.branch !== branch) return undefined;
  observation.assertCurrent(); return observation;
}

/**
 * Extract bare repo-relative conflict paths from a failed merge's message.
 *
 * The documented contract is PATHS, a conflict-resolution session seeds from
 * this list, so a `path:reason` entry is a product defect. Two real raw shapes
 * exist depending on the git/simple-git output pairing:
 *
 *  1. git's own informational lines, forwarded in the error message:
 *     `CONFLICT (content): Merge conflict in <path>`
 *  2. simple-git's parsed merge-summary rendering (a merge rejection built
 *     with no explicit message stringifies its summary):
 *     `CONFLICTS: <path>:<reason>[, <path>:<reason>…]`, each entry is the
 *     parsed conflict's `file:reason` pair (e.g. `shared.txt:content`), so
 *     the `:<reason>` suffix must be stripped to recover the bare path.
 *
 * This is the FALLBACK route only, the merge handler prefers the structured
 * conflict entries the git library attaches to its rejection. Exported so
 * regression tests can pin both raw shapes as fixtures with no dependence on
 * the host's git version.
 */
export function conflictPathsFromMergeOutput(message: string): string[] {
  const paths: string[] = [];
  for (const line of message.split('\n')) {
    const summaryForm = /^\s*CONFLICTS:\s*(.+)$/.exec(line);
    if (summaryForm) {
      for (const entry of summaryForm[1]!.split(', ')) {
        // Strip the `:<reason>` suffix (content, add/add, modify/delete,
        // rename/rename, …): reasons are lowercase words, optionally
        // slash- or space-joined. Everything before it is the path.
        const path = entry.replace(/:[a-z][a-z /-]*$/, '').trim();
        if (path) paths.push(path);
      }
      continue;
    }
    if (!line.includes('CONFLICT')) continue;
    // `CONFLICT (content): Merge conflict in <path>` -> `<path>`, the prose
    // ("Merge conflict in ...") used to leak through and downstream consumers
    // saw it as the "file".
    const path = line.replace(/^.*CONFLICT.*?:\s*/, '').replace(/^Merge conflict in\s+/, '').trim();
    if (path) paths.push(path);
  }
  return paths;
}

// Separate GitService instances still mutate the same Git administrative tree.
// Git creates commondir with an open/write window that another `worktree add`
// can observe as an empty file. Serialize managed metadata mutations within this
// process, keyed by the canonical common directory (also shared by linked trees).
// External Git processes are not participants in this in-process queue.
const worktreeMutationTails = new Map<string, Promise<void>>();

function assertGitRestriction(guard?: () => void): void {
  assertSynchronousJudgmentGuard(guard, () => new Error('Native Git restriction must complete synchronously'));
}

/** Each repository's canonical common directory, resolved once per working directory: it does not change while the repository exists. */
const commonDirectories = new Map<string, string>();

async function commonDirectory(git: SimpleGit, cwd: string): Promise<string> {
  const known = commonDirectories.get(cwd);
  if (known !== undefined) return known;
  const resolved = realpathSync(resolve(cwd, (await git.raw(['rev-parse', '--git-common-dir'])).trim()));
  commonDirectories.set(cwd, resolved);
  return resolved;
}

/**
 * Runs one worktree mutation in this repository's queue. The caller's
 * restriction is checked once, inside the queued step, after the last await
 * and immediately before the git process that mutates.
 */
async function mutateWorktree(git: SimpleGit, cwd: string, args: string[], beforeMutation?: () => void): Promise<void> {
  const commonDir = await commonDirectory(git, cwd);
  const previous = worktreeMutationTails.get(commonDir) ?? Promise.resolve();
  const operation = previous.then(async () => { assertGitRestriction(beforeMutation); await git.raw(args); });
  // A failed Git operation must not poison the next item's preparation.
  const tail = operation.then(() => undefined, () => undefined);
  worktreeMutationTails.set(commonDir, tail);
  try {
    await operation;
  } finally {
    if (worktreeMutationTails.get(commonDir) === tail) worktreeMutationTails.delete(commonDir);
  }
}


/** How a GitService runs git. */
export interface GitServiceOptions {
  /**
   * Run every command with `--no-optional-locks`: for reads made in the
   * background (a status poll), which must not hold the index lock another
   * git command needs.
   */
  readonly noOptionalLocks?: boolean | undefined;
  /** End a git command that produces no output for this long (simple-git's block timeout); it rejects. */
  readonly timeoutMs?: number | undefined;
}

/**
 * GitService, Wraps simple-git with hook emission on all mutating operations.
 *
 * Read-only operations (status, branch, log, diff, blame) do NOT emit hooks.
 * Mutating operations (commit, push, pull, merge, checkout, stash, worktreeAdd,
 * worktreeRemove) emit Pre:git:<op>, Post:git:<op>, and Fail:git:<op> events.
 */
export class GitService {
  /**
   * The `simple-git` instance, built on first use rather than in the
   * constructor. `simple-git` is an optionalDependency, and a static import
   * plus a constructor-time `simpleGit(...)` put the specifier on the module
   * graph of everything that reaches git integration, the daemon included,
   * so an absent optional package removed the process instead of the feature
   * (see utils/optional-dependency.ts). The promise is memoised, so the
   * instance is still built exactly once per service, and every method here
   * was already async, so no public signature changed.
   */
  private gitClient: Promise<SimpleGit> | undefined;
  private hooks: HookDispatcher | null;
  private cwd: string;
  private readonly options: GitServiceOptions;

  constructor(cwd: string, hooks?: HookDispatcher, options: GitServiceOptions = {}) {
    this.cwd = cwd;
    this.hooks = hooks ?? null;
    this.options = options;
  }

  /**
   * This service's git client. When `simple-git` is absent the await throws
   * an error naming it, which reaches the caller through the same path any
   * other git failure takes.
   */
  private git(): Promise<SimpleGit> {
    // `--no-optional-locks` goes before the subcommand, as git requires: a
    // background read then never takes .git/index.lock from the owner's own
    // git commands in another terminal.
    this.gitClient ??= createSimpleGit({ baseDir: this.cwd,
      ...(this.options.noOptionalLocks === true ? { binary: ['git', '--no-optional-locks'] as [string, string] } : {}),
      ...(this.options.timeoutMs !== undefined ? { timeout: { block: this.options.timeoutMs } } : {}) });
    return this.gitClient;
  }

  // ---------------------------------------------------------------------------
  // Hook emission helpers
  // ---------------------------------------------------------------------------

  private makeEvent(
    phase: 'Pre' | 'Post' | 'Fail',
    specific: string,
    payload: Record<string, unknown>,
  ): HookEvent {
    return {
      path: `${phase}:git:${specific}` as HookEvent['path'],
      phase,
      category: 'git',
      specific,
      sessionId: '',
      timestamp: Date.now(),
      payload,
    };
  }

  private async firePre(
    specific: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!this.hooks) return;
    let result: Awaited<ReturnType<HookDispatcher['fire']>>;
    try {
      result = await this.hooks.fire(this.makeEvent('Pre', specific, payload));
    } catch (err) {
      logger.warn(`Pre:git:${specific} hook error; failing open per contract`, { error: summarizeError(err) });
      return;
    }
    if (result.decision === 'deny') {
      throw new Error(`Git ${specific} blocked by hook: ${result.reason ?? 'no reason given'}`);
    }
  }

  private firePost(
    specific: string,
    payload: Record<string, unknown>,
  ): void {
    if (!this.hooks) return;
    void this.hooks.fire(this.makeEvent('Post', specific, payload)).catch((err: unknown) => {
      logger.warn(`Post:git:${specific} hook error`, { error: summarizeError(err) });
    });
  }

  private fireFail(
    specific: string,
    payload: Record<string, unknown>,
  ): void {
    if (!this.hooks) return;
    void this.hooks.fire(this.makeEvent('Fail', specific, payload)).catch((err: unknown) => {
      logger.warn(`Fail:git:${specific} hook error`, { error: summarizeError(err) });
    });
  }

  // ---------------------------------------------------------------------------
  // Status & info (read-only, no hooks)
  // ---------------------------------------------------------------------------

  async status(): Promise<Awaited<ReturnType<SimpleGit['status']>>> {
    return (await this.git()).status();
  }

  async branch(): Promise<{ current: string; all: string[]; detached: boolean }> {
    const result = await (await this.git()).branch();
    return {
      current: result.current,
      all: result.all,
      detached: result.detached,
    };
  }

  async log(
    maxCount = 20,
  ): Promise<Array<{ hash: string; date: string; message: string; author: string }>> {
    const result = await (await this.git()).log({ maxCount });
    return result.all.map((entry: Awaited<ReturnType<SimpleGit['log']>>['all'][number]) => ({
      hash: entry.hash,
      date: entry.date,
      message: entry.message,
      author: entry.author_name,
    }));
  }

  async diff(ref?: string): Promise<string> {
    if (ref) {
      return (await this.git()).diff([ref]);
    }
    return (await this.git()).diff();
  }

  /**
   * The FULL working-tree diff (optionally vs a ref), parsed into structured
   * per-file/per-hunk form with no size cap, the diff-view serving path that
   * replaces consumer-side raw-text truncation. Read-only, no hooks emitted.
   */
  async diffStructured(ref?: string): Promise<StructuredDiff> {
    return parseUnifiedDiff(await this.diff(ref));
  }

  /** diffBetween, structured and uncapped (see diffStructured). Read-only. */
  async diffBetweenStructured(before: string, after: string, files?: string[]): Promise<StructuredDiff> {
    return parseUnifiedDiff(await this.diffBetween(before, after, files));
  }

  /**
   * Get the diff for a single file, optionally from the staging area.
   * Read-only, no hooks emitted.
   */
  async diffFile(filePath: string, staged: boolean): Promise<string> {
    const args = staged
      ? ['diff', '--cached', '--', filePath]
      : ['diff', '--', filePath];
    return (await this.git()).raw(args);
  }

  /**
   * Get the full diff between two refs, optionally scoped to specific files.
   * Read-only, no hooks emitted.
   */
  async diffBetween(before: string, after: string, files?: string[]): Promise<string> {
    const args = [before, after];
    if (files && files.length > 0) {
      args.push('--', ...files);
    }
    return (await this.git()).diff(args);
  }

  /**
   * Get the --stat summary between two refs.
   * Read-only, no hooks emitted.
   */
  async diffStat(before: string, after: string): Promise<string> {
    return (await this.git()).raw(['diff', '--stat', before, after]);
  }

  async blame(
    filePath: string,
  ): Promise<Array<{ hash: string; author: string; line: number; content: string }>> {
    const raw = await (await this.git()).raw(['blame', '--porcelain', filePath]);
    const lines = raw.split('\n');
    const result: Array<{ hash: string; author: string; line: number; content: string }> = [];

    let currentHash = '';
    let currentLine = 0;
    // Porcelain states a commit's headers (author included) only the first time it appears.
    const authors = new Map<string, string>();

    for (const line of lines) {
      // Hash line: full commit id (40 hex, or 64 in a SHA-256 repository) + original_line + final_line + num_lines
      if (/^[0-9a-f]{40,64}\s/.test(line)) {
        const parts = line.split(' ');
        currentHash = parts[0]!;
        currentLine = parseInt(parts[2]! ?? parts[1]!, 10);
      } else if (line.startsWith('author ')) {
        authors.set(currentHash, line.slice(7));
      } else if (line.startsWith('\t')) {
        result.push({
          hash: currentHash,
          author: authors.get(currentHash) ?? '',
          line: currentLine,
          content: line.slice(1),
        });
      }
    }

    return result;
  }

  // ---------------------------------------------------------------------------
  // Staging
  // ---------------------------------------------------------------------------

  async add(files: string | string[]): Promise<void> {
    await (await this.git()).add(files);
  }

  async addAll(): Promise<void> {
    await (await this.git()).raw(['add', '--all']);
  }

  async reset(files?: string | string[]): Promise<void> {
    if (files) {
      await (await this.git()).reset(['HEAD', '--', ...(Array.isArray(files) ? files : [files])]);
    } else {
      await (await this.git()).reset(['HEAD']);
    }
  }

  // ---------------------------------------------------------------------------
  // Commits
  // ---------------------------------------------------------------------------

  async commit(
    message: string,
    options?: {
      amend?: boolean;
      noVerify?: boolean;
      /** Commit only these working-tree paths, preserving unrelated staging. */
      paths?: readonly string[];
      fallbackIdentity?: { name: string; email: string } | undefined;
    },
    beforeCommit?: () => void,
  ): Promise<{ hash: string; summary: string }> {
    await this.firePre('commit', { message, options });
    try {
      const flags: string[] = [];
      if (options?.amend) flags.push('--amend');
      if (options?.noVerify) flags.push('--no-verify');
      if (options?.paths?.length) flags.push('--only', '--', ...options.paths);

      let commitGit = await this.git();
      if (options?.fallbackIdentity) {
        const identity = await Promise.allSettled([
          commitGit.raw(['var', 'GIT_AUTHOR_IDENT']),
          commitGit.raw(['var', 'GIT_COMMITTER_IDENT']),
        ]);
        if (identity.some(result => result.status === 'rejected')) {
          commitGit = await createSimpleGit({
            baseDir: this.getCwd(),
            config: [
              `user.name=${options.fallbackIdentity.name}`,
              `user.email=${options.fallbackIdentity.email}`,
            ],
          });
          await Promise.all([
            commitGit.raw(['var', 'GIT_AUTHOR_IDENT']),
            commitGit.raw(['var', 'GIT_COMMITTER_IDENT']),
          ]);
        }
      }
      // The host guard runs after asynchronous hooks and identity preparation.
      beforeCommit?.();
      const result = await commitGit.commit(message, undefined, flags);
      const output = { hash: result.commit, summary: JSON.stringify(result.summary) };
      this.firePost('commit', { message, ...output });
      return output;
    } catch (err) {
      this.fireFail('commit', { message, error: summarizeError(err) });
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Branches
  // ---------------------------------------------------------------------------

  async checkout(
    branch: string,
    options?: { create?: boolean },
  ): Promise<void> {
    await this.firePre('checkout', { branch, options });
    try {
      if (options?.create) {
        await (await this.git()).checkoutLocalBranch(branch);
      } else {
        await (await this.git()).checkout(branch);
      }
      this.firePost('checkout', { branch });
    } catch (err) {
      this.fireFail('checkout', { branch, error: summarizeError(err) });
      throw err;
    }
  }

  async merge(
    branch: string,
    beforeMutation?: () => void,
  ): Promise<{ success: boolean; conflicts?: string[] }> {
    await this.firePre('merge', { branch });
    try {
      // The caller's restriction is checked once, after the last await and immediately before the merge.
      const git = await this.git(); assertGitRestriction(beforeMutation);
      await git.merge([branch]);
      this.firePost('merge', { branch, success: true });
      return { success: true };
    } catch (err) {
      // simple-git throws on merge conflicts, only handle actual conflicts.
      // Prefer the machine-readable conflict entries simple-git parsed from
      // the merge output (GitResponseError.git.conflicts: {file, reason})
      // over scraping the message: the message's shape varies with the
      // git/simple-git pairing (see conflictPathsFromMergeOutput) and is
      // length-truncated by summarizeError, so it is only the fallback.
      const structured = (err as { git?: { conflicts?: ReadonlyArray<{ file?: string | null }> } }).git?.conflicts;
      const structuredFiles = (structured ?? [])
        .map((entry) => (typeof entry.file === 'string' ? entry.file.trim() : ''))
        .filter(Boolean);
      const message = summarizeError(err);
      if (structuredFiles.length === 0 && !message.includes('CONFLICT')) {
        this.fireFail('merge', { branch, error: message });
        throw err;
      }
      const conflicts = structuredFiles.length > 0 ? structuredFiles : conflictPathsFromMergeOutput(message);
      this.fireFail('merge', { branch, error: message, conflicts });
      return { success: false, conflicts };
    }
  }

  // ---------------------------------------------------------------------------
  // Remote
  // ---------------------------------------------------------------------------

  async push(
    remote = 'origin',
    branch?: string,
    options?: { force?: boolean },
  ): Promise<void> {
    await this.firePre('push', { remote, branch, options });
    try {
      const flags: string[] = [];
      if (options?.force) flags.push('--force');
      await (await this.git()).push(remote, branch, flags);
      this.firePost('push', { remote, branch });
    } catch (err) {
      this.fireFail('push', { remote, branch, error: summarizeError(err) });
      throw err;
    }
  }

  async pull(
    remote = 'origin',
    branch?: string,
  ): Promise<void> {
    await this.firePre('pull', { remote, branch });
    try {
      await (await this.git()).pull(remote, branch);
      this.firePost('pull', { remote, branch });
    } catch (err) {
      this.fireFail('pull', { remote, branch, error: summarizeError(err) });
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Stash
  // ---------------------------------------------------------------------------

  async stash(
    action: 'push' | 'pop' | 'list' | 'drop' = 'push',
    message?: string,
  ): Promise<string> {
    const isReadOnly = action === 'list';
    if (!isReadOnly) await this.firePre('stash', { action, message });
    try {
      let result: string;
      switch (action) {
        case 'push': {
          const args = message ? ['push', '-m', message] : ['push'];
          result = await (await this.git()).stash(args);
          break;
        }
        case 'pop':
          result = await (await this.git()).stash(['pop']);
          break;
        case 'list':
          result = await (await this.git()).stash(['list']);
          break;
        case 'drop':
          result = await (await this.git()).stash(['drop']);
          break;
        default:
          result = '';
      }
      if (!isReadOnly) this.firePost('stash', { action, result });
      return result;
    } catch (err) {
      if (!isReadOnly) this.fireFail('stash', { action, error: summarizeError(err) });
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Worktree (for agent isolation)
  // ---------------------------------------------------------------------------

  async worktreeAdd(path: string, branch: string, startPoint?: string, checkout = true, beforeMutation?: () => void): Promise<void> {
    worktreeCreations.delete(this);
    await this.firePre('worktreeAdd', { path, branch });
    try {
      // This short-lived client permits only our fixed hook-disabling override, never a caller-provided hook path.
      const rawCheckoutOptions = { baseDir: this.cwd, unsafe: { allowUnsafeHooksPath: true } };
      const git = checkout ? await this.git() : await createSimpleGit(rawCheckoutOptions);
      await mutateWorktree(git, this.cwd, [...(checkout ? [] : ['-c', 'core.hooksPath=/dev/null']), 'worktree', 'add', ...(checkout ? [] : ['--no-checkout']), path, '-b', branch, ...(startPoint === undefined ? [] : [startPoint])], beforeMutation);
      // A worktree this call created and cannot hand out is taken back while it
      // is still empty of work; the error says whether that succeeded.
      const takeBack = async (cause: string): Promise<never> => {
        worktreeCreations.delete(this);
        const removed = await git.raw(['worktree', 'remove', '--force', path]).then(() => true, (error: unknown) => {
          logger.warn('git: a worktree this call created and could not hand out was not removed', { path, error: summarizeError(error) });
          return false;
        });
        const branchDeleted = await git.raw(['branch', '-D', branch]).then(() => true, (error: unknown) => {
          logger.warn('git: the branch of a worktree this call created and could not hand out was not deleted', { branch, error: summarizeError(error) });
          return false;
        });
        throw new Error(removed && branchDeleted
          ? `${cause}; the worktree ${path} and branch ${branch} this call created were taken back`
          : `${cause}; ${[removed ? '' : `the worktree ${path}`, branchDeleted ? '' : `the branch ${branch}`].filter(Boolean).join(' and ')} this call created could not be taken back (git worktree remove --force ${path}, git branch -D ${branch})`);
      };
      // Capture before a borrowed post hook can change the new directories.
      let creation: ReturnType<typeof captureWorktreeCreation>;
      try { creation = captureWorktreeCreation(path, branch, this.cwd); }
      catch (error) { return await takeBack(summarizeError(error)); }
      worktreeCreations.set(this, creation);
      if (isInsideProductWorktreeDirectory(this.cwd, path) && !markProductWorktree(resolve(this.cwd, path))) {
        // Unmarked worktrees in the product's location are swept as left by an
        // earlier version, so a worktree that cannot carry the record is not handed out.
        await takeBack(`could not record that the product created worktree ${path} (its git administrative directory is not writable)`);
      }
      this.firePost('worktreeAdd', { path, branch });
    } catch (err) {
      this.fireFail('worktreeAdd', { path, branch, error: summarizeError(err) });
      throw err;
    }
  }

  async worktreeRemove(path: string, beforeMutation?: () => void): Promise<void> {
    await this.firePre('worktreeRemove', { path });
    try {
      await mutateWorktree(await this.git(), this.cwd, ['worktree', 'remove', path], beforeMutation);
      this.firePost('worktreeRemove', { path });
    } catch (err) {
      this.fireFail('worktreeRemove', { path, error: summarizeError(err) });
      throw err;
    }
  }

  async worktreeList(): Promise<Array<{ path: string; branch: string; head: string }>> {
    const raw = await (await this.git()).raw(['worktree', 'list', '--porcelain']);
    const entries = raw.trim().split('\n\n').filter(Boolean);
    return entries.map((block: string) => {
      const lines = block.split('\n');
      const worktreePath = lines.find((l: string) => l.startsWith('worktree '))?.slice(9) ?? '';
      const head = lines.find((l: string) => l.startsWith('HEAD '))?.slice(5) ?? '';
      const branchLine = lines.find((l: string) => l.startsWith('branch '));
      const branch = branchLine ? branchLine.slice(7).replace(/^refs\/heads\//, '') : '(detached)';
      return { path: worktreePath, branch, head };
    });
  }

  /**
   * Initialize a new git repository at the given path using Bun.spawnSync.
   * Returns true on success, false on failure.
   */
  static initRepo(cwd: string): { success: boolean; error?: string } {
    const result = Bun.spawnSync(['git', 'init', cwd]);
    if (result.exitCode === 0) {
      return { success: true };
    }
    const stderr = result.stderr ? new TextDecoder().decode(result.stderr) : 'unknown error';
    return { success: false, error: stderr.trim() };
  }

  /**
   * Return true if the given directory is inside a git repository.
   * Uses `git rev-parse --git-dir` which exits 0 only inside a repo.
   */
  static isGitRepo(cwd: string): boolean {
    const result = Bun.spawnSync(['git', '-C', cwd, 'rev-parse', '--git-dir']);
    return result.exitCode === 0;
  }

  static getRepoRoot(cwd: string): string | null {
    const result = Bun.spawnSync(['git', '-C', cwd, 'rev-parse', '--show-toplevel']);
    if (result.exitCode !== 0 || !result.stdout) return null;
    const root = new TextDecoder().decode(result.stdout).trim();
    return root.length > 0 ? root : null;
  }

  /** Return the working directory this instance is bound to. */
  getCwd(): string {
    return this.cwd;
  }

  /** Release resources tied to this git client instance. */
  dispose(): void {
    logger.debug('GitService disposed', { cwd: this.cwd });
  }
}
