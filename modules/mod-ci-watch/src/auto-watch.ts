import { isAbsolute, join, resolve } from 'node:path';
import { isBranchName } from '@goodvibes/contracts';
import { assertSafeWorkspaceDir, runContained } from '@goodvibes/sandbox';

export interface DetectedCiPush {
  readonly kind: 'push' | 'pr';
  readonly remote?: string | undefined;
  readonly remoteUrl?: string | undefined;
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
const GH_PR_CREATE_FLAG_WITH_VALUE = new Set([
  '--title', '-t',
  '--body', '-b',
  '--base', '-B',
  '--body-file', '-F',
  '--assignee', '-a',
  '--label', '-l',
  '--milestone', '-m',
  '--project', '-p',
  '--reviewer', '-r',
  '--template', '-T',
  '--recover',
]);
const GIT_GLOBAL_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix']);
const GIT_GLOBAL_ELSEWHERE = /^--(?:git-dir|work-tree)(?:=|$)/;
const SAFE_REMOTE_NAME = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;
const GITHUB_SLUG_SEGMENT = /^[A-Za-z0-9_.-]+$/;
const MAX_CI_WATCH_SLUG_LEN = 256;
const isWatchedRef = (ref: string): boolean => ref.length <= MAX_CI_WATCH_SLUG_LEN && isBranchName(ref);

function isSafeRemoteName(value: string): boolean {
  return value !== '.' && value !== '..' && SAFE_REMOTE_NAME.test(value);
}

function literalDirectory(word: string | undefined): string | null {
  return word && !word.startsWith('-') && !word.includes(FILLED_IN) ? word : null;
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
      i += 1;
      continue;
    }
    if (token.startsWith('-C') && token.length > 2) {
      const target = literalDirectory(token.slice(2));
      if (target === null) return null;
      current = enterDirectory(current, target);
      continue;
    }
    if (GIT_GLOBAL_WITH_VALUE.has(token)) i += 1;
  }
  return { index: -1, dir: current };
}

function parseGhRepoFlagToRemoteUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const direct = parseGitHubRemoteSlug(trimmed);
  if (direct) {
    return `https://github.com/${direct.owner}/${direct.repo}`;
  }
  const withoutHost = /^github\.com\//i.test(trimmed)
    ? trimmed.slice('github.com/'.length)
    : trimmed;
  if (
    withoutHost.includes('://')
    || withoutHost.includes('?')
    || withoutHost.includes('#')
    || withoutHost.includes('\\')
  ) {
    return null;
  }
  const slug = parseOwnerRepoSegments(`/${withoutHost}`);
  if (!slug) return null;
  return `https://github.com/${slug.owner}/${slug.repo}`;
}

function isRemoteDeleteRefspec(refspec: string): boolean {
  const cleaned = refspec.replace(/^\+/, '');
  return cleaned.startsWith(':');
}

function isNonBranchRefspec(refspec: string): boolean {
  const cleaned = refspec.replace(/^\+/, '');
  const parts = cleaned.split(':');
  const dest = ((parts.length > 1 ? parts[parts.length - 1] : parts[0]) ?? '').trim();
  return dest.startsWith('refs/') && !dest.startsWith('refs/heads/');
}

function isHeadRefspec(refspec: string): boolean {
  const cleaned = refspec.replace(/^\+/, '');
  if (cleaned.startsWith(':')) return false;
  const parts = cleaned.split(':');
  const dest = (parts.length > 1 ? parts[parts.length - 1] : parts[0]) ?? '';
  return dest.trim() === 'HEAD';
}

function normalizeBranchRef(refspec: string): string | null {
  const cleaned = refspec.replace(/^\+/, '');
  if (cleaned.startsWith(':')) return null; // Remote delete refspec (`:branch`)
  const parts = cleaned.split(':');
  const dest = ((parts.length > 1 ? parts[parts.length - 1] : parts[0]) ?? '').trim();
  if (dest.startsWith('refs/') && !dest.startsWith('refs/heads/')) return null;
  const stripped = dest.replace(/^refs\/heads\//, '').trim();
  return isWatchedRef(stripped) ? stripped : null;
}

function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      current += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      // At the end of a line it only says that the command goes on in the next one.
      if (command[i + 1] !== '\n') current += ch + command[i + 1]!;
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '#' && /^[\s;&|]?$/.test(command[i - 1] ?? '')) {
      // A comment, up to the end of the line
      while (i + 1 < command.length && command[i + 1] !== '\n') i += 1;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '\n' || (ch === '&' && command[i + 1] !== '>' && !/[<>]$/.test(current))) {
      segments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments;
}

/** Stands for what the shell puts in while the command runs, such as a variable. It can't be in any name. */
const FILLED_IN = '\0';

/** The words that a program gets, without where its output goes. */
export function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  /** The next word is the file that `>` or `<` names. */
  let isFile = false;
  const endWord = (): void => {
    if (hasToken && !isFile) tokens.push(current);
    if (hasToken) isFile = false;
    current = '';
    hasToken = false;
  };

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < segment.length) {
        const next = segment[i + 1]!;
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
          i += 1;
          continue;
        }
      }
      if (ch === '"') {
        quote = null;
      } else {
        current += /[$`]/.test(ch) ? FILLED_IN : ch;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < segment.length) {
      current += segment[i + 1]!;
      hasToken = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      endWord();
      continue;
    }
    if (/[<>]/.test(ch)) {
      // A number right before it is no word either, as in `2>&1`.
      if (/^(?:\d+|&)$/.test(current)) hasToken = false;
      endWord();
      while (/[<>&]/.test(segment[i + 1] ?? '')) i += 1;
      isFile = true;
      continue;
    }
    current += /[$`*?[{)]/.test(ch) || (ch === '~' && !hasToken) ? FILLED_IN : ch;
    hasToken = true;
  }
  if (quote !== null) return [];
  endWord();
  return tokens;
}

export function detectCiPushInCommand(command: string): DetectedCiPush | null {
  let dir: string | undefined;
  let dirUnknown = false;

  for (const segment of splitShellSegments(command)) {
    const tokens = tokenizeShellSegment(segment);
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
      let remoteUrl: string | undefined;
      let invalidFlag = false;
      for (let i = 3; i < tokens.length; i++) {
        const tok = tokens[i]!;
        if (tok === '--') break;
        if (tok === '--repo' || tok === '-R') {
          const parsedUrl = parseGhRepoFlagToRemoteUrl(tokens[i + 1]);
          if (parsedUrl === null) {
            invalidFlag = true;
            break;
          }
          remoteUrl = parsedUrl;
          i += 1;
          continue;
        }
        if (tok.startsWith('--repo=')) {
          const parsedUrl = parseGhRepoFlagToRemoteUrl(tok.slice('--repo='.length));
          if (parsedUrl === null) {
            invalidFlag = true;
            break;
          }
          remoteUrl = parsedUrl;
          continue;
        }
        if (tok.startsWith('-R') && tok.length > 2) {
          const rawVal = tok.startsWith('-R=') ? tok.slice(3) : tok.slice(2);
          const parsedUrl = parseGhRepoFlagToRemoteUrl(rawVal);
          if (parsedUrl === null) {
            invalidFlag = true;
            break;
          }
          remoteUrl = parsedUrl;
          continue;
        }
        if (GH_PR_CREATE_FLAG_WITH_VALUE.has(tok)) {
          i += 1;
          continue;
        }
        if (tok === '--head' || tok === '-H') {
          const rawHead = tokens[i + 1];
          if (!rawHead) {
            invalidFlag = true;
            break;
          }
          const normalized = normalizeBranchRef(rawHead);
          if (normalized === null && !isHeadRefspec(rawHead)) {
            invalidFlag = true;
          } else {
            branch = normalized ?? undefined;
          }
          i += 1;
        } else if (tok.startsWith('--head=')) {
          const rawHead = tok.slice('--head='.length);
          const normalized = normalizeBranchRef(rawHead);
          if (normalized === null && !isHeadRefspec(rawHead)) {
            invalidFlag = true;
          } else {
            branch = normalized ?? undefined;
          }
        } else if (tok.startsWith('-H') && tok.length > 2) {
          const rawHead = tok.startsWith('-H=') ? tok.slice(3) : tok.slice(2);
          const normalized = normalizeBranchRef(rawHead);
          if (normalized === null && !isHeadRefspec(rawHead)) {
            invalidFlag = true;
          } else {
            branch = normalized ?? undefined;
          }
        }
      }
      if (invalidFlag) continue;
      return {
        kind: 'pr',
        ...(remoteUrl ? { remoteUrl } : {}),
        ...(branch ? { branch } : {}),
        ...(dir ? { dir } : {}),
      };
    }

    if (tokens[0] === 'git') {
      if (dirUnknown) continue;
      const sub = gitSubcommand(tokens, dir);
      if (!sub || sub.index < 0 || tokens[sub.index] !== 'push') continue;

      const positionals: string[] = [];
      let repoFlagRemote: string | undefined;
      let repoFlagRemoteUrl: string | undefined;
      let hasRepoFlag = false;
      let skipPush = false;
      for (let i = sub.index + 1; i < tokens.length; i++) {
        const tok = tokens[i]!;
        if (tok === '--') {
          positionals.push(...tokens.slice(i + 1));
          break;
        }
        if (PUSH_FLAG_NO_BRANCH.has(tok) || tok.startsWith('--delete=') || /^-[a-zA-Z]*[dn][a-zA-Z]*$/.test(tok)) {
          skipPush = true;
          break;
        }
        if (tok === '--repo') {
          hasRepoFlag = true;
          const val = tokens[i + 1];
          const parsedSlug = val ? parseGitHubRemoteSlug(val) : null;
          if (val && isSafeRemoteName(val)) {
            repoFlagRemote = val;
            repoFlagRemoteUrl = undefined;
          } else if (parsedSlug) {
            repoFlagRemote = undefined;
            repoFlagRemoteUrl = `https://github.com/${parsedSlug.owner}/${parsedSlug.repo}`;
          } else {
            skipPush = true;
            break;
          }
          i += 1;
          continue;
        }
        if (tok.startsWith('--repo=')) {
          hasRepoFlag = true;
          const val = tok.slice('--repo='.length);
          const parsedSlug = val ? parseGitHubRemoteSlug(val) : null;
          if (val && isSafeRemoteName(val)) {
            repoFlagRemote = val;
            repoFlagRemoteUrl = undefined;
          } else if (parsedSlug) {
            repoFlagRemote = undefined;
            repoFlagRemoteUrl = `https://github.com/${parsedSlug.owner}/${parsedSlug.repo}`;
          } else {
            skipPush = true;
            break;
          }
          continue;
        }
        if (PUSH_FLAG_WITH_VALUE.has(tok)) {
          i += 1;
          continue;
        }
        if (tok.startsWith('-')) continue;
        positionals.push(tok);
      }
      if (skipPush) continue;

      // positionals[0] is remote (e.g., `origin` or `upstream`) or direct GitHub URL, positionals[1..] are refspecs,
      // unless `--repo=<remote>` / `--repo <remote>` supplied the remote, in which case all positionals are refspecs.
      let remote: string | undefined = repoFlagRemote;
      let remoteUrl: string | undefined = repoFlagRemoteUrl;
      let refspecs: readonly string[] = [];
      if (hasRepoFlag && positionals.length >= 1) {
        refspecs = positionals;
      } else if (!hasRepoFlag) {
        if (positionals.length >= 1) {
          const candidateRemote = positionals[0]!;
          const parsedSlug = parseGitHubRemoteSlug(candidateRemote);
          if (isSafeRemoteName(candidateRemote)) {
            remote = candidateRemote;
          } else if (parsedSlug) {
            remoteUrl = `https://github.com/${parsedSlug.owner}/${parsedSlug.repo}`;
          } else {
            continue;
          }
        }
        if (positionals.length >= 2) {
          refspecs = positionals.slice(1);
        }
      }
      let branch: string | undefined;
      if (refspecs.length > 0) {
        let sawBranchRefspec = false;
        for (let idx = 0; idx < refspecs.length; idx++) {
          const refspec = refspecs[idx]!;
          if (refspec === 'tag' && idx + 1 < refspecs.length) {
            idx += 1; // `git push origin tag v1.0.0` is a tag-only push
            continue;
          }
          if (isRemoteDeleteRefspec(refspec) || isNonBranchRefspec(refspec)) {
            continue;
          }
          const normalized = normalizeBranchRef(refspec);
          if (normalized !== null) {
            sawBranchRefspec = true;
            if (!branch) {
              branch = normalized;
            }
          } else if (isHeadRefspec(refspec)) {
            sawBranchRefspec = true;
          }
        }
        if (!sawBranchRefspec) continue;
      }
      return {
        kind: 'push',
        ...(remote ? { remote } : {}),
        ...(remoteUrl ? { remoteUrl } : {}),
        ...(branch ? { branch } : {}),
        ...(sub.dir ? { dir: sub.dir } : {}),
      };
    }
  }
  return null;
}

function parseOwnerRepoSegments(rawPath: string): { readonly owner: string; readonly repo: string } | null {
  if (!rawPath.startsWith('/')) return null;
  const withoutTrailing = rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;
  const parts = withoutTrailing.slice(1).split('/');
  if (parts.length !== 2) return null;
  const owner = parts[0]!;
  const rawRepo = parts[1]!;
  const repo = rawRepo.endsWith('.git') ? rawRepo.slice(0, -4) : rawRepo;
  if (!owner || !repo || owner.length > MAX_CI_WATCH_SLUG_LEN || repo.length > MAX_CI_WATCH_SLUG_LEN) return null;
  if (!GITHUB_SLUG_SEGMENT.test(owner) || !GITHUB_SLUG_SEGMENT.test(repo)) return null;
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
  return { owner, repo };
}

export function parseGitHubRemoteSlug(remoteUrl: string): { readonly owner: string; readonly repo: string } | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed || trimmed.includes('\\')) return null;

  if (trimmed.startsWith('git@github.com:')) {
    const rest = trimmed.slice('git@github.com:'.length);
    if (rest.includes('?') || rest.includes('#') || rest.startsWith('/') || rest.endsWith('/')) return null;
    return parseOwnerRepoSegments(`/${rest}`);
  }

  if (/^(?:https?|ssh):\/\//i.test(trimmed)) {
    if (trimmed.includes('?') || trimmed.includes('#')) return null;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:' && proto !== 'ssh:') return null;
    if (parsed.hostname.toLowerCase() !== 'github.com') return null;
    if (parsed.search || parsed.hash) return null;
    if (proto === 'ssh:') {
      if (parsed.username !== 'git' || parsed.password !== '') return null;
      if (parsed.port !== '' && parsed.port !== '22') return null;
    } else {
      if (parsed.port !== '') return null;
    }
    const schemeEnd = trimmed.indexOf('://');
    const pathStart = trimmed.indexOf('/', schemeEnd + 3);
    if (pathStart < 0) return null;
    const rawPathname = trimmed.slice(pathStart);
    if (rawPathname !== parsed.pathname) return null;
    return parseOwnerRepoSegments(parsed.pathname);
  }

  return null;
}

function gitReadOptions(repoDir: string): Parameters<typeof runContained>[1] {
  return {
    cwd: repoDir,
    workspaceRoot: repoDir,
    timeoutMs: 5_000,
    maxOutputBytes: 16_384,
    env: {
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  };
}

/** Whether a remote address leads to this repository, on whichever forge. */
export function remoteLeadsTo(remoteUrl: string, owner: string, repo: string): boolean {
  const address = remoteUrl.trim().replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase();
  const wanted = `${owner}/${repo}`.toLowerCase();
  return address.endsWith(`/${wanted}`) || address.endsWith(`:${wanted}`);
}

/** The remote addresses of the repository in a folder; none when there is no repository. */
export async function readRemoteUrls(folder: string): Promise<readonly string[]> {
  let repoDir: string;
  try {
    repoDir = assertSafeWorkspaceDir(resolve(folder));
  } catch {
    return [];
  }
  const res = await runContained(['git', 'remote', '-v'], gitReadOptions(repoDir));
  if (res.exitCode !== 0) return [];
  return res.stdout.split('\n').map((line) => line.split('\t')[1]?.split(' ')[0] ?? '').filter(Boolean);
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

  const gitRunOpts = gitReadOptions(repoDir);

  let slug: { readonly owner: string; readonly repo: string } | null;
  if (detected.remoteUrl !== undefined) {
    slug = parseGitHubRemoteSlug(detected.remoteUrl);
  } else {
    const remoteName = detected.remote ?? 'origin';
    if (!isSafeRemoteName(remoteName)) return null;
    const remoteRes = await runContained(['git', 'remote', 'get-url', '--', remoteName], gitRunOpts);
    if (remoteRes.exitCode !== 0 || remoteRes.truncated) return null;
    slug = parseGitHubRemoteSlug(remoteRes.stdout.trim());
  }
  if (!slug) return null;

  let ref = detected.branch;
  if (ref === undefined) {
    const branchRes = await runContained(['git', 'symbolic-ref', '--quiet', 'HEAD'], gitRunOpts);
    if (branchRes.exitCode !== 0 || branchRes.truncated) return null;
    ref = branchRes.stdout.trim().replace(/^refs\/heads\//, '');
  }
  if (!isWatchedRef(ref)) return null;

  return {
    owner: slug.owner,
    repo: slug.repo,
    ref,
    kind: detected.kind,
    repoDir,
  };
}
