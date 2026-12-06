import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

/**
 * The TUI's own `.goodvibes/` directory (logs, overflow buffers, exec output,
 * cache, session state, etc.) is transient scratch space, not project source,
 * and must stay out of the project's git history: any `git add -A`
 * (write-quit's auto-commit, a WRFC chain's own commit, etc.) would otherwise
 * sweep it in.
 *
 * The rule goes in the clone's own exclude file (`<git dir>/info/exclude`),
 * never in the project's `.gitignore`: that file is tracked, so editing it
 * would change the person's project without asking and show up as one of
 * their changes. Idempotent and append-only; nothing is written when the
 * project's ignore rules already cover the directory, or outside a git repo.
 */
const GOODVIBES_IGNORE_PATTERN = /(^|\n)[ \t]*\/?\.goodvibes\/?\*?[ \t]*(\n|$)/;
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

/** Read a regular non-symlink file safely (returns null if missing, symlink, or non-regular). */
function readRegularFileNoFollow(filePath: string): string | null {
  let fd: number | undefined;
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    fd = openSync(filePath, constants.O_RDONLY | NO_FOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return null;
    return readFileSync(fd, 'utf-8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** True only when `dirPath` exists as a real non-symlink directory. */
function isRealDirectory(dirPath: string): boolean {
  try {
    const st = lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

/** True only when `filePath` exists as a real non-symlink regular file. */
function isRealFile(filePath: string): boolean {
  try {
    const st = lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

/** True only when `dirPath` is a real git common directory (real dir with non-symlink `HEAD` file and `objects` dir). */
function isRealGitCommonDir(dirPath: string): boolean {
  return isRealDirectory(dirPath) && isRealFile(join(dirPath, 'HEAD')) && isRealDirectory(join(dirPath, 'objects'));
}

/**
 * The common git directory of the repository rooted at `projectRoot`, or null
 * when it is not a verified git checkout. Rejects symlinks at `.git`, `gitDir`,
 * `commondir`, `HEAD`, and `objects`, and verifies the resolved target is a
 * real git directory before any pre-trust write is permitted.
 */
function commonGitDir(projectRoot: string): string | null {
  const dotGit = join(projectRoot, '.git');
  let dotGitStat;
  try {
    dotGitStat = lstatSync(dotGit);
  } catch {
    return null;
  }
  if (dotGitStat.isSymbolicLink()) return null;
  if (dotGitStat.isDirectory()) {
    return isRealGitCommonDir(dotGit) ? dotGit : null;
  }
  if (!dotGitStat.isFile()) return null;
  const dotGitContent = readRegularFileNoFollow(dotGit);
  if (dotGitContent === null) return null;
  const pointer = /^gitdir:\s*(.+)\s*$/m.exec(dotGitContent);
  if (!pointer) return null;
  const target = pointer[1]!.trim();
  if (!target) return null;
  const gitDir = isAbsolute(target) ? target : resolve(projectRoot, target);
  if (!isRealDirectory(gitDir) || !isRealFile(join(gitDir, 'HEAD'))) return null;

  const commonFile = join(gitDir, 'commondir');
  let resolvedCommon = gitDir;
  try {
    const commonStat = lstatSync(commonFile);
    if (commonStat.isSymbolicLink() || !commonStat.isFile()) return null;
    const commonRaw = readRegularFileNoFollow(commonFile);
    if (commonRaw === null) return null;
    const common = commonRaw.trim();
    if (!common) return null;
    resolvedCommon = isAbsolute(common) ? common : resolve(gitDir, common);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null;
  }
  return isRealGitCommonDir(resolvedCommon) ? resolvedCommon : null;
}

/**
 * Ensures git ignores `.goodvibes/` in this clone, adding the rule to
 * `<git dir>/info/exclude` exactly once when neither that file nor the
 * project's `.gitignore` already has it.
 *
 * @returns true only when this call wrote the rule; false when it was already
 * there, the directory is not a git repo, or the write failed. The caller uses
 * this to print a one-time notice.
 */
export function ensureGoodvibesGitignore(projectRoot: string): boolean {
  try {
    const gitDir = commonGitDir(projectRoot);
    if (gitDir === null) return false; // only matters for verified git projects
    const gitignorePath = join(projectRoot, '.gitignore');
    const gitignoreText = readRegularFileNoFollow(gitignorePath);
    if (gitignoreText !== null && GOODVIBES_IGNORE_PATTERN.test(gitignoreText)) return false;

    const infoDir = join(gitDir, 'info');
    try {
      const infoStat = lstatSync(infoDir);
      if (infoStat.isSymbolicLink() || !infoStat.isDirectory()) return false;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      mkdirSync(infoDir);
      if (!isRealDirectory(infoDir)) return false;
    }

    const excludePath = join(infoDir, 'exclude');
    try {
      const excludeStat = lstatSync(excludePath);
      if (excludeStat.isSymbolicLink() || !excludeStat.isFile()) return false;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }

    const fd = openSync(excludePath, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | NO_FOLLOW | constants.O_NONBLOCK, 0o644);
    try {
      if (!fstatSync(fd).isFile()) return false;
      const existing = readFileSync(fd, 'utf-8');
      if (GOODVIBES_IGNORE_PATTERN.test(existing)) return false; // already excluded
      const rule = '# goodvibes-tui transient state\n.goodvibes/\n';
      const payload = existing.length === 0 ? rule : (existing.endsWith('\n') ? '\n' : '\n\n') + rule;
      writeSync(fd, payload, null, 'utf-8');
      return true;
    } finally {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  } catch {
    // Best-effort only, never block startup on an exclude write failure.
    return false;
  }
}
