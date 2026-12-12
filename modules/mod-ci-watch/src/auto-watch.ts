import { isAbsolute, join, resolve } from 'node:path';
import { assertSafeWorkspaceDir, runContained } from '@goodvibes/sandbox';

export interface DetectedCiPush {
  readonly kind: 'push' | 'pr';
  readonly remote?: string | undefined;
  readonly branch?: string | undefined;
  readonly dir?: string | undefined;
}

export interface ResolvedGitPushTarget {
  readonly owner: string;
  readonly repo: string;
  readonly ref: string;
  readonly kind: 'push' | 'pr';
  readonly repoDir: string;
}

const PUSH_FLAG_NO_BRANCH = new Set(['--delete', '-d', '--tags', '--dry-run', '-n']);
const PUSH_FLAG_WITH_VALUE = new Set(['-o', '--push-option', '--receive-pack', '--repo', '--exec']);
const GIT_GLOBAL_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix']);
const GIT_GLOBAL_ELSEWHERE = /^--(?:git-dir|work-tree)(?:=|$)/;

function literalDirectory(word: string | undefined): string | null {
  if (!word) return null;
  const unquoted = /^'[^']*'$|^"[^"$`\\]*"$/.test(word) ? word.slice(1, -1) : word;
  return unquoted && !unquoted.startsWith('-') && /^[A-Za-z0-9._/+@:,=-]+$/.test(unquoted) ? unquoted : null;
}

function enterDirectory(dir: string | undefined, next: string): string {
  return dir === undefined || isAbsolute(next) ? next : join(dir, next);
}

function gitSubcommand(
  tokens: readonly string[],
  dir: string | undefined,
): { readonly index: number; readonly dir: string | undefined } | null {
  let current = dir;
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (!token.startsWith('-')) return { index: i, dir: current };
    if (GIT_GLOBAL_ELSEWHERE.test(token)) return null;
    if (token === '-C') {
      const target = literalDirectory(tokens[i + 1]);
      if (target === null) return null;
      current = enterDirectory(current, target);
    }
    if (GIT_GLOBAL_WITH_VALUE.has(token)) i += 1;
  }
  return { index: -1, dir: current };
}

function normalizeBranchRef(refspec: string): string | null {
  const cleaned = refspec.replace(/^\+/, '');
  if (cleaned.startsWith(':')) return null; // Remote delete refspec (`:branch`)
  const parts = cleaned.split(':');
  const dest = (parts.length > 1 ? parts[parts.length - 1] : parts[0]) ?? '';
  const stripped = dest.replace(/^refs\/heads\//, '').trim();
  if (!stripped || stripped === 'HEAD' || stripped.startsWith('refs/tags/')) return null;
  if (!/^[A-Za-z0-9._/@+-]+$/.test(stripped)) return null;
  return stripped;
}

export function detectCiPushInCommand(command: string): DetectedCiPush | null {
  let dir: string | undefined;
  let dirUnknown = false;

  for (const segment of command.split(/&&|\|\||[;|\n]/)) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;

    if (tokens[0] === 'cd' || tokens[0] === 'pushd') {
      const target = tokens.length === 2 ? literalDirectory(tokens[1]) : null;
      if (target === null) dirUnknown = true;
      else if (isAbsolute(target)) { dir = target; dirUnknown = false; }
      else dir = enterDirectory(dir, target);
      continue;
    }
    if (/^\(+(?:cd|pushd)$/.test(tokens[0]!)) {
      dirUnknown = true;
      continue;
    }

    if (tokens[0] === 'gh' && tokens[1] === 'pr' && tokens[2] === 'create') {
      if (dirUnknown) continue;
      let branch: string | undefined;
      for (let i = 3; i < tokens.length; i++) {
        const tok = tokens[i]!;
        if ((tok === '--head' || tok === '-H') && tokens[i + 1]) {
          branch = normalizeBranchRef(tokens[i + 1]!) ?? undefined;
          i += 1;
        } else if (tok.startsWith('--head=')) {
          branch = normalizeBranchRef(tok.slice('--head='.length)) ?? undefined;
        }
      }
      return {
        kind: 'pr',
        ...(branch ? { branch } : {}),
        ...(dir ? { dir } : {}),
      };
    }

    if (tokens[0] === 'git') {
      if (dirUnknown) continue;
      const sub = gitSubcommand(tokens, dir);
      if (!sub || sub.index < 0 || tokens[sub.index] !== 'push') continue;

      const positionals: string[] = [];
      let skipPush = false;
      for (let i = sub.index + 1; i < tokens.length; i++) {
        const tok = tokens[i]!;
        if (tok === '--') {
          positionals.push(...tokens.slice(i + 1));
          break;
        }
        if (PUSH_FLAG_NO_BRANCH.has(tok) || tok.startsWith('--delete=')) {
          skipPush = true;
          break;
        }
        if (PUSH_FLAG_WITH_VALUE.has(tok)) {
          i += 1;
          continue;
        }
        if (tok.startsWith('-')) continue;
        positionals.push(tok);
      }
      if (skipPush) continue;

      // positionals[0] is remote (e.g., `origin` or `upstream`), positionals[1..] are refspecs
      let remote: string | undefined;
      let branch: string | undefined;
      if (positionals.length >= 1) {
        const candidateRemote = positionals[0]!;
        if (/^[A-Za-z0-9._-]+$/.test(candidateRemote)) {
          remote = candidateRemote;
        }
      }
      if (positionals.length >= 2) {
        const refspec = positionals[1]!;
        if (refspec.startsWith(':')) continue; // remote delete
        branch = normalizeBranchRef(refspec) ?? undefined;
      }
      return {
        kind: 'push',
        ...(remote ? { remote } : {}),
        ...(branch ? { branch } : {}),
        ...(sub.dir ? { dir: sub.dir } : {}),
      };
    }
  }
  return null;
}

export function parseGitHubRemoteSlug(remoteUrl: string): { readonly owner: string; readonly repo: string } | null {
  const trimmed = remoteUrl.trim();
  const patterns = [
    /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/,
    /^ssh:\/\/git@github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/,
    /^https?:\/\/(?:[^@/\s]+@)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/,
  ];
  for (const re of patterns) {
    const m = re.exec(trimmed);
    if (m && m[1] && m[2]) {
      return { owner: m[1], repo: m[2] };
    }
  }
  return null;
}

export async function resolveGitPushTarget(
  cwd: string,
  detected: DetectedCiPush,
): Promise<ResolvedGitPushTarget | null> {
  let repoDir: string;
  try {
    repoDir = assertSafeWorkspaceDir(detected.dir ? resolve(cwd, detected.dir) : resolve(cwd));
  } catch {
    return null;
  }

  const remoteName = detected.remote ?? 'origin';
  const remoteRes = await runContained(['git', 'remote', 'get-url', remoteName], { cwd: repoDir, timeoutMs: 5_000 });
  if (remoteRes.exitCode !== 0) return null;
  const slug = parseGitHubRemoteSlug(remoteRes.stdout.trim());
  if (!slug) return null;

  let ref = detected.branch;
  if (!ref) {
    const branchRes = await runContained(['git', 'rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoDir, timeoutMs: 5_000 });
    if (branchRes.exitCode !== 0) return null;
    const resolvedBranch = branchRes.stdout.trim();
    if (!resolvedBranch || resolvedBranch === 'HEAD') return null;
    ref = resolvedBranch;
  }

  return {
    owner: slug.owner,
    repo: slug.repo,
    ref,
    kind: detected.kind,
    repoDir,
  };
}
