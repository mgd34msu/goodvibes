import { accessSync, constants as fsConstants, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, type Dirent, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  escapesRelative, everyGitSetting, freeMemory, isGitDir, isGitFolderOf, isOwnWorktreeSetting, isWithoutSystemGitSettings, lineFor, tooManyLinks, withoutHook,
  withoutPersonalHooks,
} from '@goodvibes/sandbox';
import { isClosed } from './closed-places.ts';
import { fileStamp, isSettled, readSubmodules, type HashSize, type Submodules } from './index-file.ts';

/** A path fits into this, and nothing else stands in these files. */
const MAX_GITFILE_BYTES = 8 * 1024;
/** To read the settings takes so many times their size. */
const CONFIG_MEMORY = 16;
const SMALL_CONFIG_BYTES = 1024 * 1024;
/** Git itself follows no more than these. */
const MAX_INCLUDE_DEPTH = 10;
const MAX_SYMLINK_HOPS = 40;
const SKIP_MODULE_INTERNAL_DIRS: ReadonlySet<string> = new Set([
  'objects',
  'refs',
  'reftable',
  'logs',
  'hooks',
  'info',
  'branches',
]);

/** Without a mark at the start, as Git reads its settings. */
const READABLE = new TextDecoder('utf-8');

export class GitHardeningError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitHardeningError';
  }
}

const STATIC_HARDENED_GIT_FLAGS: readonly string[] = [
  '--no-pager',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.sshCommand=false',
  '-c', 'core.protectHFS=true',
  '-c', 'core.protectNTFS=true',
  '-c', 'protocol.allow=never',
  '-c', 'protocol.http.allow=never',
  '-c', 'protocol.https.allow=never',
  '-c', 'protocol.git.allow=never',
  '-c', 'protocol.ssh.allow=never',
  '-c', 'protocol.ftp.allow=never',
  '-c', 'protocol.ftps.allow=never',
  '-c', 'protocol.ext.allow=never',
  '-c', 'protocol.file.allow=never',
  '-c', 'protocol.fd.allow=never',
  '-c', 'submodule.recurse=false',
  '-c', 'submodule.alternateLocation=',
  '-c', 'submodule.alternateErrorStrategy=ignore',
  '-c', 'fetch.recurseSubmodules=no',
  '-c', 'diff.ignoreSubmodules=all',
  '-c', 'diff.submodule=short',
  '-c', 'diff.external=false',
  '-c', 'status.submoduleSummary=false',
  '-c', 'push.recurseSubmodules=no',
  '-c', 'push.default=nothing',
  '-c', 'push.followTags=false',
  '-c', 'push.gpgSign=false',
  '-c', 'push.autoSetupRemote=false',
  '-c', 'push.pushOption=',
  '-c', 'credential.helper=',
  '-c', 'core.askPass=true',
  '-c', 'core.pager=cat',
  '-c', 'core.editor=false',
  '-c', 'core.gitProxy=',
  '-c', 'core.alternateRefsCommand=',
  '-c', 'commit.gpgSign=false',
  '-c', 'commit.template=',
  '-c', 'commit.verbose=false',
  '-c', 'tag.gpgSign=false',
  '-c', 'tag.forceSignAnnotated=false',
  '-c', 'gpg.program=false',
  '-c', 'gpg.ssh.defaultKeyCommand=',
  '-c', 'merge.autoStash=false',
  '-c', 'merge.tool=false',
  '-c', 'merge.defaultToUpstream=false',
  '-c', 'merge.verifySignatures=false',
  '-c', 'merge.branchdesc=false',
  '-c', 'sequence.editor=false',
  '-c', 'uploadpack.packObjectsHook=',
  '-c', 'gc.auto=0',
  '-c', 'gc.recentObjectsHook=',
  '-c', 'maintenance.auto=false',
  '-c', 'http.sslVerify=true',
  '-c', 'http.cookieFile=',
  '-c', 'http.extraHeader=',
  '-c', 'http.followRedirects=false',
  '-c', 'http.curloptResolve=',
  '-c', 'http.delegation=none',
  '-c', 'http.emptyAuth=false',
  '-c', 'http.proactiveAuth=none',
];

const DANGEROUS_GIT_ENV_KEYS: ReadonlySet<string> = new Set([
  'GIT_DIR',
  'GIT_COMMON_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
  'GIT_PAGER',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
  'GIT_PROXY_COMMAND',
  'GIT_EXTERNAL_DIFF',
  'GIT_TEMPLATE_DIR',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'SSH_ASKPASS_REQUIRE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_REPLACE_REF_BASE',
  'GIT_GRAFT_FILE',
  'GIT_SHALLOW_FILE',
  'GIT_UPLOAD_PACK',
  'GIT_RECEIVE_PACK',
  'GIT_ALLOW_PROTOCOL',
  'GIT_PROTOCOL_FROM_USER',
  'GIT_NO_LAZY_FETCH',
  'GIT_SSL_NO_VERIFY',
  'GIT_SSL_CAINFO',
  'GIT_SSL_CAPATH',
  'GIT_SSL_CERT',
  'GIT_SSL_KEY',
  'GIT_SSL_CERT_PASSWORD_PROTECTED',
  'GIT_SSL_BACKEND',
  'GIT_SSL_CIPHER_LIST',
  'GIT_SSL_VERSION',
  'GIT_PROXY_SSL_CAINFO',
  'GIT_PROXY_SSL_CERT',
  'GIT_PROXY_SSL_KEY',
  'GIT_HTTP_PROXY_AUTHMETHOD',
  'GIT_HTTP_USER_AGENT',
  'GIT_HTTP_EXTRAHEADER',
]);

function isDangerousGitEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    DANGEROUS_GIT_ENV_KEYS.has(upper)
    || upper.startsWith('GIT_CONFIG_KEY_')
    || upper.startsWith('GIT_CONFIG_VALUE_')
    || upper.startsWith('GIT_SSL_')
    || upper.startsWith('GIT_PROXY_SSL_')
    || upper.startsWith('GIT_TRACE')
    || upper.startsWith('GIT_REDIRECT_')
  );
}

export interface BuildHardenedGitEnvOptions {
  /**
   * Permit an explicitly caller-provided `GIT_INDEX_FILE` (used exclusively for isolated
   * temporary-index checkpoint creation). Defaults to `false` so ambient `GIT_INDEX_FILE`
   * is always stripped.
   */
  readonly allowGitIndexFile?: boolean | undefined;
  /** For a run that reaches a remote over HTTPS. */
  readonly allowHttpsProtocol?: boolean | undefined;
  /** For one that also reaches a remote over HTTP. */
  readonly allowHttpProtocol?: boolean | undefined;
  /** For one that reaches a remote over SSH. */
  readonly allowSshProtocol?: boolean | undefined;
}

const webProtocols = ({ allowHttpsProtocol, allowHttpProtocol }: Pick<BuildHardenedGitEnvOptions, 'allowHttpsProtocol' | 'allowHttpProtocol'>): readonly string[] =>
  (allowHttpsProtocol ? ['https', ...(allowHttpProtocol ? ['http'] : [])] : []);

/**
 * Build a hardened git environment that disables interactive prompts, system config,
 * credential askpass execution, and environment-based git config/command overrides.
 */
export function buildHardenedGitEnv(
  baseEnv?: Readonly<Record<string, string | undefined>>,
  options?: BuildHardenedGitEnvOptions,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (baseEnv) {
    for (const [k, v] of Object.entries(baseEnv)) {
      if (v === undefined) continue;
      if (k.toUpperCase() === 'GIT_INDEX_FILE' && options?.allowGitIndexFile === true) {
        out[k] = v;
        continue;
      }
      if (isDangerousGitEnvKey(k)) continue;
      out[k] = v;
    }
  }
  out['GIT_TERMINAL_PROMPT'] = '0';
  const protocols = [...webProtocols(options ?? {}), ...(options?.allowSshProtocol ? ['ssh'] : [])];
  // The settings of the computer can say how servers are reached from here.
  if (protocols.length === 0 || isWithoutSystemGitSettings(process.env)) out['GIT_CONFIG_NOSYSTEM'] = '1';
  out['GIT_ASKPASS'] = 'true';
  out['GIT_ALLOW_PROTOCOL'] = protocols.join(':');
  out['GIT_NO_LAZY_FETCH'] = '1';
  // Some of what Git says is read here, and all of it stands between texts in English.
  out['LANGUAGE'] = 'C';
  return out;
}

/** What a setting of the repository is overruled with, and the variable that has it, see `valuesFor`. */
const OVERRULED_BY = {
  '': 'GV_GIT_NOTHING', all: 'GV_GIT_ALL', false: 'GV_GIT_FALSE', never: 'GV_GIT_NEVER', no: 'GV_GIT_NO', none: 'GV_GIT_NONE', true: 'GV_GIT_TRUE',
} as const;

/** A flag for a setting that wins over what the repository says. */
const overrule = (name: string, value: keyof typeof OVERRULED_BY): readonly string[] =>
  // With `-c`, the name would end at its first "=".
  (name.includes('=') ? [`--config-env=${name}=${OVERRULED_BY[value]}`] : ['-c', `${name}=${value}`]);

/** The variables that these flags take their values from. */
export const valuesFor = (flags: readonly string[]): Readonly<Record<string, string>> =>
  (flags.some((flag) => flag.includes('=GV_GIT_')) ? Object.fromEntries(Object.entries(OVERRULED_BY).map(([value, name]) => [name, value])) : {});

export interface ParsedConfigEntry {
  readonly section: string;
  readonly subsection: string | undefined;
  readonly key: string;
  readonly value: string;
}

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const isNotThere = (err: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '');

/** What a path leads to, through links as well. Undefined when nothing is there. */
function lookThrough(path: string): Stats | undefined {
  try {
    return statSync(path);
  } catch (err) {
    if (isNotThere(err)) return undefined;
    throw new GitHardeningError(`Git can't be used here: "${path}" can't be opened: ${reasonOf(err)}`);
  }
}

/** Settings of any size are read, as long as there is the memory for it. */
const readConfigFile = (filePath: string, label: string): string | null => readText(filePath, undefined, label);

/** Reads a file of Git's, through a link as Git does. Null when there is none. What isn't in UTF-8 comes as `\ufffd`. */
function readText(filePath: string, mostBytes: number | undefined, label: string): string | null {
  const st = lookThrough(filePath);
  if (st === undefined) return null;
  if (!st.isFile()) throw new GitHardeningError(`Git can't be used here: "${filePath}" should be a file.`);
  const real = realpathSync(filePath);
  if (real !== filePath && isClosed(real)) throw new GitHardeningError(`Git can't be used here: "${filePath}" is a link to "${real}", which is closed to commands in the sandbox. A command may have made that link. If it is right, put the file itself there.`);
  // To ask for the free memory takes longer than to read a small file.
  const maxBytes = mostBytes ?? (st.size < SMALL_CONFIG_BYTES ? SMALL_CONFIG_BYTES : Math.floor(freeMemory() / CONFIG_MEMORY));
  if (st.size > maxBytes) {
    throw new GitHardeningError(`${label} at "${filePath}" exceeds maximum safe size (${st.size} > ${maxBytes} bytes)`);
  }
  let buf: Buffer;
  try {
    buf = readFileSync(filePath);
  } catch (err) {
    throw new GitHardeningError(`The ${label} "${filePath}" can't be read: ${reasonOf(err)}`);
  }
  if (buf.byteLength > maxBytes) {
    throw new GitHardeningError(`${label} at "${filePath}" exceeds maximum safe size (${buf.byteLength} > ${maxBytes} bytes)`);
  }
  if (buf.includes(0)) {
    throw new GitHardeningError(`Malformed ${label} at "${filePath}": contains NUL byte`);
  }
  return READABLE.decode(buf);
}

/** Whether something is there that lets itself be gone into, or run. */
function isSearchableEntry(entryPath: string): boolean {
  try {
    accessSync(entryPath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

interface Place {
  /** The folder that the last name of the path is in, by its real path. */
  readonly folder: string;
  /** What the path leads to in the end. */
  readonly path: string;
}

/** Whether a name has lost some of its bytes, so that nothing can be found by it any more. */
export const isDamaged = (name: string): boolean => name.includes('\ufffd');

/**
 * Where a path leads that stands in one of Git's files, `base` being the folder it counts from. Null when nothing is there. As for
 * Git itself, `..` behind a link is the folder above the one that the link leads to: `realpathSync` takes it by the text
 * of the path. `links` gets the links on the way.
 */
export function follow(base: string, path: string, links?: Set<string>): Place | null {
  let hops = 0;
  const go = (from: string, names: readonly string[]): string => {
    const left = [...names];
    let at = from;
    for (let name = left.shift(); name !== undefined; name = left.shift()) {
      if (name === '' || name === '.') continue;
      if (name === '..') {
        at = dirname(at);
        continue;
      }
      const next = join(at, name);
      if (!lstatSync(next).isSymbolicLink()) {
        at = next;
        continue;
      }
      if ((hops += 1) > MAX_SYMLINK_HOPS) throw tooManyLinks(path);
      links?.add(next);
      const target = readlinkSync(next);
      if (isDamaged(target)) throw new Error('it leads through a link to a name that is not in UTF-8');
      if (isAbsolute(target)) at = '/';
      left.unshift(...target.split('/'));
    }
    return at;
  };
  try {
    if (isDamaged(path)) throw new Error('it is not in UTF-8');
    const names = path.split('/').filter((name) => name !== '' && name !== '.');
    const last = names.at(-1);
    const from = isAbsolute(path) ? '/' : realpathSync(base);
    if (last === undefined || last === '..') {
      const there = go(from, names);
      return { folder: dirname(there), path: there };
    }
    const folder = go(from, names.slice(0, -1));
    return { folder, path: go(folder, [last]) };
  } catch (err) {
    if (isNotThere(err)) return null;
    throw new GitHardeningError(`Git can't be used here: the path "${path}", which one of its files in "${base}" names, can't be followed: ${reasonOf(err)}`);
  }
}

/** The path that stands in a file of Git that leads elsewhere: `.git` with its `prefix`, `commondir`, or the `gitdir` of a worktree. */
export function parseStrictGitPointerPath(content: string, prefix: string | undefined, label: string, filePath: string): string {
  // Git takes everything else as it is, also a space at the end.
  const line = content.replace(/[\r\n]+$/, '');
  if (!line.startsWith(prefix ?? '') || line.length === (prefix ?? '').length) {
    throw new GitHardeningError(`The ${label} "${filePath}" doesn't name a folder.`);
  }
  return line.slice((prefix ?? '').length);
}

function resolveGitCommonDir(gitDir: string, links?: Set<string>): string | null {
  const commonDirPath = join(gitDir, 'commondir');
  const content = readText(commonDirPath, MAX_GITFILE_BYTES, 'commondir file');
  if (content === null) return null;
  const named = parseStrictGitPointerPath(content, undefined, 'commondir file', commonDirPath);
  const commonDir = follow(gitDir, named, links)?.path;
  if (commonDir === undefined || !lookThrough(commonDir)?.isDirectory()) {
    throw new GitHardeningError(`Git can't use "${gitDir}": the Git folder of its repository, "${resolve(gitDir, named)}", is not there.`);
  }
  return commonDir;
}

/** Which Git folders a look at the submodules is in, and which it has been through, so that none is entered twice. */
interface ModuleScan {
  readonly activeGitDirs: Set<string>;
  readonly completedModulesRoots: Set<string>;
}

const beginModuleScan = (): ModuleScan => ({ activeGitDirs: new Set(), completedModulesRoots: new Set() });

function canonicalizeDirForCycleCheck(dirPath: string): string {
  try {
    return realpathSync(dirPath);
  } catch {
    return resolve(dirPath);
  }
}

function collectModulesDirConfigFiles(
  gitDir: string,
  out: Set<string>,
  scan: ModuleScan,
): void {
  const modulesRoot = join(gitDir, 'modules');
  if (!lookThrough(modulesRoot)?.isDirectory()) return;
  const realModulesRoot = canonicalizeDirForCycleCheck(modulesRoot);
  if (scan.completedModulesRoots.has(realModulesRoot)) {
    return;
  }

  /** What a link has led to: one can lead to a folder that it is in. */
  const throughLinks = new Set<string>();
  /** A link can lead to the whole disk, too, so behind one only Git folders are gone into. */
  const walk = (dir: string, isBehindLink: boolean): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      throw new GitHardeningError(
        `Failed to read submodule modules directory "${dir}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    for (const entry of entries) {
      const { name } = entry;
      const full = join(dir, name);
      // Not every file system says in the list of a folder what each entry is.
      const kind = entry.isFile() || entry.isDirectory() ? entry : lookThrough(full);
      if (kind === undefined) continue;
      if (name === 'commondir' && kind.isFile()) {
        collectGitDirConfigFiles(dir, out, out, scan);
      } else if ((name === 'config' || name === 'config.worktree') && kind.isFile()) {
        out.add(full);
      } else if (kind.isDirectory() && !SKIP_MODULE_INTERNAL_DIRS.has(name)) {
        const isLink = !entry.isDirectory() && lstatSync(full).isSymbolicLink();
        if ((isLink || isBehindLink) && !isGitDir(full)) continue;
        const real = isLink ? canonicalizeDirForCycleCheck(full) : full;
        if (isLink && throughLinks.has(real)) continue;
        if (isLink) throughLinks.add(real);
        walk(real, false);
      }
    }
  };

  walk(realModulesRoot, lstatSync(modulesRoot).isSymbolicLink());
  scan.completedModulesRoots.add(realModulesRoot);
}

/** Without `outModuleConfigs`, the submodules are not looked at. There can be very many. */
function collectGitDirConfigFiles(
  gitDir: string,
  out: Set<string>,
  outModuleConfigs: Set<string> | null = out,
  scan: ModuleScan = beginModuleScan(),
): void {
  const realGitDir = canonicalizeDirForCycleCheck(gitDir);
  if (scan.activeGitDirs.has(realGitDir)) {
    throw new GitHardeningError(`Cyclic git commondir reference detected at "${realGitDir}"`);
  }
  out.add(join(gitDir, 'config'));
  out.add(join(gitDir, 'config.worktree'));

  scan.activeGitDirs.add(realGitDir);
  try {
    const commonDir = resolveGitCommonDir(gitDir);
    if (commonDir !== null) {
      collectGitDirConfigFiles(commonDir, out, outModuleConfigs, scan);
    }
    if (outModuleConfigs !== null) collectModulesDirConfigFiles(gitDir, outModuleConfigs, scan);
  } finally {
    scan.activeGitDirs.delete(realGitDir);
  }
}

/** Whether a folder without a `.git` looks like a Git folder itself: its settings are read then, whether Git takes it for one or not. */
function looksLikeGitDir(dirPath: string): boolean {
  let head: Stats;
  try {
    head = lstatSync(join(dirPath, 'HEAD'));
  } catch {
    return false;
  }
  if (head.isDirectory()) return false;
  if (!head.isFile() && !head.isSymbolicLink()) throw new GitHardeningError(`Git can't be used here: "${join(dirPath, 'HEAD')}" should be a file.`);
  const commonDir = resolveGitCommonDir(dirPath) ?? dirPath;
  return ['objects', 'refs'].every((name) => {
    const path = join(commonDir, name);
    return lookThrough(path)?.isDirectory() || isSearchableEntry(path);
  });
}

export interface DiscoveredRepoLayout {
  readonly configFiles: readonly string[];
  /** Looks through the Git folders of the submodules. */
  readonly findSubmoduleConfigFiles: () => ReadonlySet<string>;
  readonly gitDir?: string | undefined;
  readonly commonDir?: string | undefined;
  readonly worktreeRoot?: string | undefined;
  /** The links on the way from the folder of the files to these two. */
  readonly links: readonly string[];
}

/**
 * Nothing is read from a Git folder that commands can't read only because the `.git` in `top` leads there: a command can have
 * changed that. A worktree is named in its Git folder, too.
 */
function assertMayLeadTo(top: string, gitDir: string, commonDir = gitDir): void {
  if ((isClosed(gitDir) || isClosed(commonDir)) && !isGitFolderOf(top, commonDir)) {
    throw new GitHardeningError(`Git can't be used in "${top}": its .git leads to "${gitDir}", which is closed to commands in the sandbox. A command may have changed that. If it is right, move that folder to another place.`);
  }
}

/**
 * The Git folder that the `.git` file in `top` leads to. Git ends at such a file as well when it leads to nothing, as after the
 * repository of a worktree was moved, but says only "(null)".
 */
function followGitFile(top: string, size: number, links: Set<string>): { readonly gitDir: string; readonly commonDir: string | undefined } {
  const unusable = (why: string): GitHardeningError => new GitHardeningError(`Git can't be used in "${top}": ${why}`);
  const dotGit = join(top, '.git');
  let raw = '';
  try {
    if (size <= MAX_GITFILE_BYTES) raw = readFileSync(dotGit, 'latin1');
  } catch {
    throw unusable('its .git file can\'t be read.');
  }
  if (!/^gitdir: [^\r\n\0]/.test(raw)) throw unusable('its .git file doesn\'t say where its Git folder is.');
  const content = readText(dotGit, MAX_GITFILE_BYTES, '.git file') ?? '';
  const target = parseStrictGitPointerPath(content, 'gitdir: ', '.git file', dotGit);
  const gitDir = follow(top, target, links)?.path;
  if (gitDir === undefined) throw unusable(`its .git file leads to "${resolve(top, target)}", which is not there.`);
  const commonDir = (isSearchableEntry(gitDir) && lookThrough(gitDir)?.isDirectory() ? resolveGitCommonDir(gitDir, links) : null) ?? undefined;
  if (!isGitDir(gitDir)) throw unusable(`its .git file leads to "${gitDir}", which is not a Git folder that can be used.`);
  assertMayLeadTo(top, gitDir, commonDir);
  return { gitDir, commonDir };
}

export function discoverRepoLayout(repoRoot: string): DiscoveredRepoLayout {
  let startDir = resolve(repoRoot);
  try {
    startDir = realpathSync(startDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw new GitHardeningError(`Failed to canonicalize repo root "${repoRoot}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const collected = new Set<string>();
  const gitDirs: string[] = [];
  const collect = (dir: string): void => {
    collectGitDirConfigFiles(dir, collected, null);
    gitDirs.push(dir);
  };
  const findSubmoduleConfigFiles = (): ReadonlySet<string> => {
    const found = new Set<string>();
    const scan = beginModuleScan();
    for (const dir of gitDirs) collectGitDirConfigFiles(dir, new Set(), found, scan);
    return found;
  };
  const links = new Set<string>();
  let cur = startDir;
  let bareGitDir: string | undefined;

  while (true) {
    let dotGit = join(cur, '.git');
    // Git passes over a link to nothing.
    const st = lookThrough(dotGit);
    if (st !== undefined) {
      if (st.isDirectory()) {
        // It can be a link to another place.
        dotGit = follow(cur, '.git', links)?.path ?? dotGit;
        // Always inspect commondir + config files on `.git/` directories, and only terminate
        // the upward walk when `.git/` is a genuine Git directory (preventing empty/decoy `.git/`
        // subdirectories from masking an enclosing parent repository's `.git/config`).
        // Git passes over one that it can't open as well, such as one that another user has in `/tmp`.
        const isOpen = isSearchableEntry(dotGit);
        if (isOpen) assertMayLeadTo(cur, dotGit);
        if (isOpen) collect(dotGit);
        if (isOpen && isGitDir(dotGit)) {
          const commonDir = resolveGitCommonDir(dotGit, links) ?? undefined;
          assertMayLeadTo(cur, dotGit, commonDir);
          return {
            configFiles: [...collected],
            findSubmoduleConfigFiles,
            gitDir: dotGit,
            ...(commonDir !== undefined ? { commonDir } : {}),
            worktreeRoot: cur,
            links: [...links],
          };
        }
      } else if (st.isFile()) {
        const { gitDir, commonDir } = followGitFile(cur, st.size, links);
        collect(gitDir);
        return {
          configFiles: [...collected],
          findSubmoduleConfigFiles,
          gitDir,
          ...(commonDir !== undefined ? { commonDir } : {}),
          worktreeRoot: cur,
          links: [...links],
        };
      } else {
        throw new GitHardeningError(`Git can't be used in "${cur}": its .git is neither a folder nor a file.`);
      }
    }

    if (looksLikeGitDir(cur)) {
      collect(cur);
      // Do NOT stop early on bare-looking directories without `.git`: keep walking upward so
      // any enclosing ancestor `.git/config` is also inspected and neutralized even if C Git
      // rejects this bare candidate and climbs to an enclosing parent repository.
      if (bareGitDir === undefined && isGitDir(cur)) bareGitDir = cur;
    }

    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  const bareCommonDir = bareGitDir !== undefined ? (resolveGitCommonDir(bareGitDir, links) ?? undefined) : undefined;
  return {
    configFiles: [...collected],
    findSubmoduleConfigFiles,
    links: [...links],
    ...(bareGitDir !== undefined ? { gitDir: bareGitDir } : {}),
    ...(bareCommonDir !== undefined ? { commonDir: bareCommonDir } : {}),
  };
}

/** The Git folder that all worktrees of the repository around a folder share: its objects, refs and settings are in there. */
export function sharedGitFolder(folder: string): string | undefined {
  const { gitDir, commonDir = gitDir } = discoverRepoLayout(folder);
  return commonDir;
}

function submodulesIn(indexPath: string, hashSize: HashSize): Submodules {
  const index = lookThrough(indexPath);
  if (index === undefined) return new Map();
  if (!index.isFile()) throw new GitHardeningError(`Git can't be used here: "${indexPath}" should be a file.`);
  try {
    return readSubmodules(indexPath, hashSize);
  } catch (err) {
    throw new GitHardeningError(`Failed to read git index at "${indexPath}": ${err instanceof Error ? err.message : String(err)}`);
  }
}

function assertSafeSubmoduleRelPath(rawPath: string, sourceLabel: string): string {
  if (!rawPath || isAbsolute(rawPath) || rawPath.split('/').some((part) => part === '..' || part === '.git')) {
    throw new GitHardeningError(`Git can't be used here: ${sourceLabel} has a submodule at "${rawPath}", which is not a folder in the project.`);
  }
  return rawPath;
}

/**
 * What a submodule can say for itself against the flags for all of them. Only those that do get flags of their own: a
 * command line has no room for thousands.
 */
const OWN_SUBMODULE_SETTINGS: ReadonlySet<string> = new Set(['ignore', 'update', 'fetchrecursesubmodules']);

/** Git goes into no submodule that has a link in its place, or on the way to it. */
function isFolderItself(root: string, relPath: string): boolean {
  let at = root;
  try {
    return relPath.split('/').every((part) => {
      at = join(at, part);
      return lstatSync(at).isDirectory();
    });
  } catch {
    // It isn't there, or Git can't go there either.
    return false;
  }
}

/**
 * Finds the settings of the submodules that Git can go into, or of `only` some of them, and of those in them. Their Git
 * folders can hold those of `others`.
 */
function collectWorktreeSubmodules(
  worktreeRoot: string,
  gitDir: string,
  outConfigs: Set<string>,
  others: Set<string>,
  outSubmoduleNames: Set<string>,
  hashSize: HashSize,
  visitedWorktrees: Set<string>,
  only?: readonly string[],
): void {
  let realWorktree = resolve(worktreeRoot);
  try {
    realWorktree = realpathSync(realWorktree);
  } catch {
    return;
  }
  if (visitedWorktrees.has(realWorktree)) return;
  visitedWorktrees.add(realWorktree);

  const candidatePaths = new Set<string>();
  const gitmodulesPath = join(realWorktree, '.gitmodules');
  const gitmodulesContent = readConfigFile(gitmodulesPath, '.gitmodules');
  if (gitmodulesContent !== null) {
    const entries = parseGitConfigStrict(gitmodulesContent, gitmodulesPath);
    for (const entry of entries) {
      if (entry.section === 'submodule' && entry.subsection !== undefined) {
        if (OWN_SUBMODULE_SETTINGS.has(entry.key)) {
          outSubmoduleNames.add(readableName(entry.subsection, 'submodule', gitmodulesPath));
        }
        if (entry.key === 'path' && entry.value.trim().length > 0) {
          candidatePaths.add(assertSafeSubmoduleRelPath(entry.value.trim(), gitmodulesPath));
        }
      }
    }
  }

  if (only) candidatePaths.clear();
  for (const gitlinkPath of only ?? submodulesIn(join(gitDir, 'index'), hashSize).keys()) {
    candidatePaths.add(assertSafeSubmoduleRelPath(gitlinkPath, join(gitDir, 'index')));
  }

  for (const relSubPath of candidatePaths) {
    if (!isFolderItself(realWorktree, relSubPath)) continue;
    const subDir = join(realWorktree, relSubPath);

    const subDotGit = join(subDir, '.git');
    const dotGit = lookThrough(subDotGit);
    if (dotGit === undefined) continue;
    let subGitDir = canonicalizeDirForCycleCheck(subDotGit);
    if (dotGit.isFile()) {
      const content = readText(subDotGit, MAX_GITFILE_BYTES, 'submodule .git file') ?? '';
      const place = follow(subDir, parseStrictGitPointerPath(content, 'gitdir: ', 'submodule .git file', subDotGit));
      // Nothing is there that Git could run. If it needs the submodule, it says itself what is wrong.
      if (place === null) continue;
      subGitDir = place.path;
    }
    if (!lookThrough(subGitDir)?.isDirectory()) {
      throw new GitHardeningError(`Git can't be used here: the .git of the submodule "${subDir}" leads to "${subGitDir}", which is not a folder.`);
    }
    collectGitDirConfigFiles(subGitDir, outConfigs, others);
    collectWorktreeSubmodules(subDir, subGitDir, outConfigs, others, outSubmoduleNames, hashSize, visitedWorktrees);
  }
}

function isSectionNameChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x41 && code <= 0x5a)
    || (code >= 0x61 && code <= 0x7a)
    || (code >= 0x30 && code <= 0x39)
    || code === 0x2d
  );
}

function isKeyStartChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function parseGitConfigStrict(rawText: string, filePath: string): readonly ParsedConfigEntry[] {
  const text = rawText.replace(/\r\n/g, '\n');
  const len = text.length;
  let pos = 0;
  let currentSection: string | undefined;
  let currentSubsection: string | undefined;
  const entries: ParsedConfigEntry[] = [];

  const skipHorizWs = (): void => {
    while (pos < len && (text[pos] === ' ' || text[pos] === '\t' || text[pos] === '\r')) {
      pos += 1;
    }
  };

  const skipCommentToEol = (): void => {
    while (pos < len && text[pos] !== '\n') {
      pos += 1;
    }
  };

  while (pos < len) {
    skipHorizWs();
    if (pos >= len) break;
    const ch = text[pos]!;
    if (ch === '\n') {
      pos += 1;
      continue;
    }
    if (ch === '#' || ch === ';') {
      skipCommentToEol();
      continue;
    }

    if (ch === '[') {
      pos += 1;
      const secStart = pos;
      while (pos < len && isSectionNameChar(text[pos]!)) {
        pos += 1;
      }
      const section = text.slice(secStart, pos).toLowerCase();
      if (!section) {
        throw new GitHardeningError(`Malformed section header in "${filePath}": empty section name`);
      }

      if (pos >= len) {
        throw new GitHardeningError(`Malformed section header in "${filePath}": unexpected EOF`);
      }

      const delim = text[pos]!;
      if (delim === ']') {
        pos += 1;
        currentSection = section;
        currentSubsection = undefined;
      } else if (delim === '.') {
        // Deprecated git syntax: [section.subsection]
        pos += 1;
        const subStart = pos;
        while (pos < len && text[pos] !== ']' && text[pos] !== '\n' && text[pos] !== '[' && text[pos] !== '"') {
          pos += 1;
        }
        if (pos >= len || text[pos] !== ']') {
          throw new GitHardeningError(`Malformed legacy section header in "${filePath}"`);
        }
        const sub = text.slice(subStart, pos).toLowerCase();
        if (!sub) {
          throw new GitHardeningError(`Malformed legacy section header in "${filePath}": empty subsection`);
        }
        pos += 1;
        currentSection = section;
        currentSubsection = sub;
      } else if (delim === ' ' || delim === '\t' || delim === '\r') {
        skipHorizWs();
        if (pos >= len || text[pos] !== '"') {
          throw new GitHardeningError(`Malformed section header in "${filePath}": expected quoted subsection`);
        }
        pos += 1;
        let sub = '';
        let closed = false;
        while (pos < len) {
          const c = text[pos]!;
          if (c === '\n') {
            throw new GitHardeningError(`Malformed section header in "${filePath}": unclosed subsection quote`);
          }
          if (c === '"') {
            pos += 1;
            closed = true;
            break;
          }
          if (c === '\\') {
            pos += 1;
            if (pos >= len || text[pos] === '\n') {
              throw new GitHardeningError(`Malformed section header in "${filePath}": invalid escape in subsection`);
            }
            sub += text[pos]!;
            pos += 1;
          } else {
            sub += c;
            pos += 1;
          }
        }
        if (!closed || pos >= len || text[pos] !== ']') {
          throw new GitHardeningError(`Malformed section header in "${filePath}": missing closing ]`);
        }
        pos += 1;
        currentSection = section;
        currentSubsection = sub;
      } else {
        throw new GitHardeningError(`Malformed section header in "${filePath}": unexpected "${delim}"`);
      }
      continue;
    }

    if (currentSection === undefined) {
      throw new GitHardeningError(`Malformed git config in "${filePath}": entry before any section header`);
    }

    if (!isKeyStartChar(ch)) {
      throw new GitHardeningError(`Malformed git config in "${filePath}": invalid key start "${ch}"`);
    }
    const keyStart = pos;
    pos += 1;
    while (pos < len && isSectionNameChar(text[pos]!)) {
      pos += 1;
    }
    const key = text.slice(keyStart, pos).toLowerCase();

    skipHorizWs();
    let value = 'true';
    if (pos >= len) {
      // implicit boolean true at EOF
    } else if (text[pos] === '\n') {
      pos += 1;
    } else if (text[pos] === '#' || text[pos] === ';') {
      skipCommentToEol();
    } else if (text[pos] === '=') {
      pos += 1;
      skipHorizWs();
      let inQuotes = false;
      let buf = '';
      let trailingUnquotedWs = '';
      while (pos < len) {
        const c = text[pos]!;
        if (!inQuotes && c === '\n') {
          pos += 1;
          break;
        }
        if (!inQuotes && (c === '#' || c === ';')) {
          skipCommentToEol();
          break;
        }
        if (c === '"') {
          if (!inQuotes) {
            buf += trailingUnquotedWs;
            trailingUnquotedWs = '';
            inQuotes = true;
          } else {
            inQuotes = false;
          }
          pos += 1;
        } else if (c === '\\') {
          pos += 1;
          if (pos >= len) {
            throw new GitHardeningError(`Malformed git config in "${filePath}": trailing backslash`);
          }
          const esc = text[pos]!;
          pos += 1;
          if (esc === '\n') {
            // Line continuation
          } else {
            buf += trailingUnquotedWs;
            trailingUnquotedWs = '';
            if (esc === 'n') buf += '\n';
            else if (esc === 't') buf += '\t';
            else if (esc === 'b') buf += '\b';
            else if (esc === '"' || esc === '\\') buf += esc;
            else {
              throw new GitHardeningError(`Malformed git config in "${filePath}": invalid escape \\${esc}`);
            }
          }
        } else if (inQuotes && c === '\n') {
          throw new GitHardeningError(`Malformed git config in "${filePath}": unclosed quote in value`);
        } else if (!inQuotes && (c === ' ' || c === '\t' || c === '\r')) {
          if (buf.length > 0 || trailingUnquotedWs.length > 0) {
            trailingUnquotedWs += c;
          }
          pos += 1;
        } else {
          buf += trailingUnquotedWs;
          trailingUnquotedWs = '';
          buf += c;
          pos += 1;
        }
      }
      if (inQuotes) {
        throw new GitHardeningError(`Malformed git config in "${filePath}": unclosed quote at EOF`);
      }
      value = buf;
    } else {
      throw new GitHardeningError(`Malformed git config in "${filePath}": unexpected "${text[pos]!}" after key "${key}"`);
    }

    entries.push({ section: currentSection, subsection: currentSubsection, key, value });
  }

  return entries;
}

/** A name that Git can be told on its command line, where all is UTF-8 and one that is not would be another one. */
function readableName(name: string, section: string, filePath: string): string {
  if (isDamaged(name)) {
    throw new GitHardeningError(`Git can't be used here: "${filePath}" has a section [${section} "…"] with a name that is not in UTF-8. Give it another name there.`);
  }
  return name;
}

/** What a repository can say about the way to a server, in `http.<key>` and `http.<address>.<key>`, and what it is overruled with. */
const HTTP_SETTINGS: ReadonlyMap<string, readonly [name: string, value: keyof typeof OVERRULED_BY]> = new Map(([
  ['proxy', ''], ['sslVerify', 'true'], ['cookieFile', ''], ['extraHeader', ''], ['followRedirects', 'false'], ['delegation', 'none'], ['emptyAuth', 'false'],
  ['proactiveAuth', 'none'], ['sslVersion', ''], ['sslCipherList', ''], ['sslCertPasswordProtected', 'false'], ['proxySSLCertPasswordProtected', 'false'],
] as const).map((setting) => [setting[0].toLowerCase(), setting]));

/**
 * These say which server is the right one, and Git knows no value that takes them back. They only matter to a run that reaches
 * a server.
 */
const TRUST_IN_SERVERS: ReadonlySet<string> = new Set([
  'sslcainfo', 'sslcapath', 'sslcert', 'sslkey', 'sslcerttype', 'sslkeytype', 'sslbackend', 'pinnedpubkey', 'schannelcheckrevoke', 'schannelusesslcainfo',
  'curloptresolve', 'proxysslcainfo', 'proxysslcert', 'proxysslkey', 'proxysslverify',
]);

/** Settings of a section with a name that would start a program, and what they are overruled with. Git reads the keys in any case. */
const PROGRAMS: Readonly<Record<string, Readonly<Record<string, readonly [name: string, value: keyof typeof OVERRULED_BY]>>>> = {
  branch: { mergeoptions: ['mergeOptions', ''] },
  credential: { helper: ['helper', ''] },
  diff: { textconv: ['textconv', ''], command: ['command', ''] },
  difftool: { cmd: ['cmd', ''] },
  gpg: { program: ['program', 'false'], defaultkeycommand: ['defaultKeyCommand', ''] },
  merge: { driver: ['driver', ''] },
  mergetool: { cmd: ['cmd', ''] },
  // Pushes name what they push.
  remote: { mirror: ['mirror', 'false'], proxy: ['proxy', ''], receivepack: ['receivepack', ''], uploadpack: ['uploadpack', ''], vcs: ['vcs', ''] },
};

/** Where a server is, and who the person is there. */
const IS_ABOUT_SERVERS = /^(?:remote\.url|url\.insteadof|credential\.(?:username|usehttppath))$/;

/** Where a settings file is that another one names. Null when it isn't there: Git goes on without it. */
export function findIncluded(folder: string, named: string, by: string, links: Set<string>): Place | null {
  if (/^~[^/]|^%\(/.test(named)) {
    throw new GitHardeningError(`Git can't be used here: "${by}" includes "${named}", and GoodVibes can't tell where that is. Write the whole path there.`);
  }
  return named.startsWith('~/') ? follow(homedir(), named.slice(2), links) : follow(folder, named, links);
}

interface ConfigNeutralizationFindings {
  /** The settings that are overruled, each with its value. */
  readonly overruled: Map<string, keyof typeof OVERRULED_BY>;
  readonly filters: Set<string>;
  readonly submodules: Set<string>;
  readonly hooks: Set<string>;
  /** Folders that `core.worktree` names, where Git has set it itself. */
  readonly ownFolders: Set<string>;
  /** The lists of ignored files that `core.excludesFile` names. */
  readonly ignoreLists: Set<string>;
  /** Links that lead to a settings file. */
  readonly links: Set<string>;
  readonly servers: ParsedConfigEntry[];
  readonly ways: WayToServer[];
  /** The protocols by which this run reaches servers. */
  readonly reachesBy: readonly string[];
  lfsPrograms: boolean;
  objectFormatSha256: boolean;
  isPartial: boolean;
}

const SAYS = { proxy: 'through which proxy to go', trust: 'which server is to be trusted', unchecked: 'that certificates are not checked', signIn: 'how to sign in' };

function aboutServers({ section, subsection, key, value }: ParsedConfigEntry): keyof typeof SAYS | undefined {
  if (value.trim() === '' && key !== 'curloptresolve') return undefined;
  switch (section) {
    case 'core': return key === 'sshcommand' && subsection === undefined ? 'signIn' : undefined;
    case 'credential': return key === 'helper' ? 'signIn' : undefined;
    case 'remote': return key === 'proxy' && subsection !== undefined ? 'proxy' : undefined;
    case 'http':
      if (key === 'proxy') return 'proxy';
      if (TRUST_IN_SERVERS.has(key)) return 'trust';
      if (key === 'sslverify') return isOff(value) ? 'unchecked' : undefined;
      return key === 'extraheader' || key === 'cookiefile' ? 'signIn' : undefined;
    default: return undefined;
  }
}

/** Whether it says anything about how a server is reached, which one is the right one, or how to sign in. */
export const isWayToServer = (entry: ParsedConfigEntry): boolean =>
  aboutServers(entry) !== undefined || (entry.section === 'http' && (HTTP_SETTINGS.has(entry.key) || TRUST_IN_SERVERS.has(entry.key)));

/** A setting of the repository about how a server is reached, or which one is the right one. */
export interface WayToServer {
  readonly about: keyof typeof SAYS;
  readonly name: string;
  readonly value: string;
  readonly file: string;
}

/**
 * Those that the person or the computer doesn't have as well. A command can make a repository with any settings, and nothing here
 * tells who has written them.
 */
export function waysOfItsOwn(folder: string, ways: readonly WayToServer[]): readonly WayToServer[] {
  if (ways.length === 0) return ways;
  const own = new Map(everyGitSetting(folder).map(({ key, value }) => [key, value]));
  return ways.filter(({ name, value }) => {
    const theirs = own.get(Buffer.from(name).toString('latin1'));
    return theirs === undefined || Buffer.from(theirs ?? '', 'latin1').toString() !== value;
  });
}

/** What the settings of the person and of the computer say about the way to servers, each byte as one character, and the files that they name. */
export function waysOfPerson(folder: string): { readonly text: string; readonly files: readonly string[] } {
  const ways = everyGitSetting(folder).filter(({ key }) => /^(?:http\.|remote\.[^]*\.proxy$|url\.[^]*\.(?:push)?insteadof$)/.test(key));
  const files = ways.flatMap(({ key, value }) =>
    (value && /\.(?:proxy)?ssl(?:cainfo|capath|cert|key)$/.test(key) ? [Buffer.from(value, 'latin1').toString().replace(/^~(?=\/)/, process.env['HOME']?.trim() || homedir())] : []));
  return { text: ways.map(({ key, value }) => lineFor(key, value)).join(''), files: files.filter((file) => isAbsolute(file)) };
}

/** How the settings of the person can sign in without a program, and what takes that back. */
const SIGN_INS: ReadonlyArray<readonly [name: string, value: keyof typeof OVERRULED_BY]> = [
  ['cookieFile', ''], ['extraHeader', ''], ['emptyAuth', 'false'], ['delegation', 'none'], ['proactiveAuth', 'none'],
];

/** The safety flags for a run that signs in as the person. What the repository says about that stays overruled. */
export function withOwnSignIns(flags: readonly string[]): readonly string[] {
  const left = [...flags];
  for (const [name, value] of SIGN_INS) {
    const at = left.indexOf(`http.${name}=${value}`);
    if (at > 0) left.splice(at - 1, 2);
  }
  return left;
}

/** The same for one that is to sign in nowhere: Git goes by what they say about one address, whatever is said about all. */
export const withoutOwnSignIns = (flags: readonly string[], folder: string): readonly string[] => [
  ...flags,
  ...everyGitSetting(folder).flatMap(({ key }) => {
    const [, address, last] = /^http\.([^]+)\.([^.]+)$/.exec(Buffer.from(key, 'latin1').toString()) ?? [];
    const found = SIGN_INS.find(([name]) => name.toLowerCase() === last);
    return found ? overrule(`http.${address}.${found[0]}`, found[1]) : [];
  }),
];

/** What is wrong with such a setting, and what helps. */
export const explainWay =(way: WayToServer): string =>
  `"${way.name}" in "${way.file}" says ${SAYS[way.about]}. A command of an agent can have written that, so GoodVibes only takes it from your own settings. `
  + `If it is right, put it there too, with the same value: git config --global ${/^[\w./:-]+$/.test(way.name) ? way.name : `'${way.name.replace(/'/g, `'\\''`)}'`} <value>`;

function isStrictlyInsideWorktree(rootDir: string, candidate: string): boolean {
  let realRoot: string;
  try {
    realRoot = realpathSync(rootDir);
  } catch {
    return false;
  }
  const rel = relative(realRoot, candidate);
  return (
    Boolean(rel)
    && rel !== '.'
    && !escapesRelative(rel)
    && !rel.split(/[\\/]+/).includes('.git')
  );
}

function assertSafeSubmoduleCoreWorktree(
  configPath: string,
  rawValue: string,
  allowedWorktreeRoots: readonly string[],
  isNotInPlace: boolean,
): void {
  const trimmed = rawValue.trim();
  if (
    allowedWorktreeRoots.length === 0
    || !trimmed
    || isAbsolute(trimmed)
    || trimmed.startsWith('~')
  ) {
    throw new GitHardeningError(
      `Refusing repo-local "core.worktree" override in "${configPath}"`,
    );
  }
  let realConfigDir: string;
  try {
    realConfigDir = realpathSync(dirname(configPath));
  } catch {
    throw new GitHardeningError(
      `Refusing repo-local "core.worktree" override in "${configPath}"`,
    );
  }
  let candidate = resolve(realConfigDir, trimmed);
  if (!isNotInPlace) {
    // Git writes every `..` at the start. After a link, one would lead elsewhere than it reads.
    if (/[\x00-\x1f\x7f]/.test(trimmed) || trimmed.replace(/^(?:\.\.?\/+)+/, '').split('/').includes('..')) {
      throw new GitHardeningError(`Refusing malformed submodule core.worktree: "${trimmed}" in "${configPath}"`);
    }
    try {
      candidate = realpathSync(candidate);
    } catch {
      // Nothing is there.
    }
  }
  if (!allowedWorktreeRoots.some((rootDir) => isStrictlyInsideWorktree(rootDir, candidate))) {
    throw new GitHardeningError(
      `Refusing out-of-worktree submodule "core.worktree" override in "${configPath}"`,
    );
  }
}

function assertOwnCoreWorktree(
  configPath: string,
  rawValue: string,
  separateSettings: boolean,
  opened: OpenedRepository,
): string {
  const trimmed = rawValue.trim();
  let named: string;
  try {
    const realConfigDir = realpathSync(dirname(configPath));
    if (trimmed.startsWith('~')) throw new Error('not a path Git writes');
    named = follow(realConfigDir, trimmed)?.path ?? resolve(realConfigDir, trimmed);
  } catch {
    throw new GitHardeningError(`Refusing repo-local "core.worktree" override in "${configPath}"`);
  }
  if (!isOwnWorktreeSetting({ file: configPath, named, separateSettings, opened })) {
    throw new GitHardeningError(`Refusing out-of-worktree "core.worktree" override in "${configPath}"`);
  }
  return named;
}

interface OpenedRepository {
  readonly worktreeRoot: string;
  readonly gitDir: string;
  readonly commonDir?: string | undefined;
}

interface InspectConfigOptions {
  readonly isSubmoduleConfig?: boolean | undefined;
  /** The submodule is not checked out where it belongs. There can be a link by now that leads elsewhere. */
  readonly isNotInPlace?: boolean | undefined;
  readonly allowedWorktreeRoots?: readonly string[] | undefined;
  /** The settings are the ones of the repository that Git is opened in, here. */
  readonly opened?: OpenedRepository | undefined;
}

/** All that stands in a settings file. Null when there is none. */
export function readWholeConfig(file: string): readonly ParsedConfigEntry[] | null {
  const content = readConfigFile(file, 'git config');
  if (content === null) return null;
  try {
    return parseGitConfigStrict(content, file);
  } catch (err) {
    // What is wrong with a file is said with words out of it, and a command can have named any file.
    throw isClosed(file) ? new GitHardeningError(`Git can't be used here: its settings include "${file}", which is no settings file of Git.`) : err;
  }
}

/** What the check needs of a settings file. Which remote branch belongs to a branch isn't, and that can be nearly all of it. */
const readConfig = (file: string): readonly ParsedConfigEntry[] | null =>
  readWholeConfig(file)?.filter(({ section, key }) => section !== 'branch' || key === 'mergeoptions') ?? null;

const knownConfigs = new Map<string, { readonly stamp: string; readonly entries: readonly ParsedConfigEntry[] }>();

/**
 * The settings of the repository itself, which are read for each run of Git. They are read again only when the file has
 * changed. Commands in the sandbox can't write there, unlike to those of a repository inside the project.
 */
function readOwnConfig(file: string): readonly ParsedConfigEntry[] | null {
  const now = Date.now();
  const st = statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!st) return null;
  const stamp = fileStamp(st);
  const known = knownConfigs.get(file);
  if (known?.stamp === stamp) return known.entries;
  const entries = readConfig(file);
  if (entries !== null && isSettled(st, now)) knownConfigs.set(file, { stamp, entries });
  else knownConfigs.delete(file);
  return entries;
}

const isObjectFormat = ({ section, subsection, key }: ParsedConfigEntry): boolean =>
  section === 'extensions' && subsection === undefined && key === 'objectformat';

/** How long the names are that the repository at `gitDir` gives to what it stores. */
export function readHashSize(gitDir: string, commonDir = gitDir): HashSize {
  return readOwnConfig(join(commonDir, 'config'))?.findLast(isObjectFormat)?.value.trim().toLowerCase() === 'sha256' ? 32 : 20;
}

/** These change nothing about how objects and branches are kept. */
const USUAL_EXTENSIONS = new Set(['noop', 'noop-v1', 'objectformat', 'partialclone', 'preciousobjects', 'relativeworktrees', 'worktreeconfig']);

/** Whether a repository keeps what it stores in files as they have always been, with the rights that new files get here. */
export const keepsFilesAsUsual = (commonDir: string): boolean =>
  readOwnConfig(join(commonDir, 'config'))?.every(({ section, subsection, key }) =>
    subsection !== undefined || (section === 'extensions' ? USUAL_EXTENSIONS.has(key) : section !== 'core' || key !== 'sharedrepository')) === true;

/** The submodules in the user's index, from the top of the repository. */
export const listSubmodules = (gitDir: string, hashSize: HashSize): Submodules => submodulesIn(join(gitDir, 'index'), hashSize);

export const isOff = (value: string): boolean => /^(?:false|no|off|0*)$/i.test(value.trim());

/** `folder` in `place` is where the file has its name: what it includes is looked for from there, also when it is a link. */
function inspectConfigFile(
  { folder, path: file }: Place,
  depth: number,
  visited: Map<string, string>,
  findings: ConfigNeutralizationFindings,
  options?: InspectConfigOptions,
): void {
  const id = `${folder}\0${file}`;
  if (visited.has(id)) return;
  if (depth > MAX_INCLUDE_DEPTH) {
    throw new GitHardeningError(`Git can't be used here: its settings include one file from another more than ${MAX_INCLUDE_DEPTH} times over, the last one being "${file}".`);
  }

  const entries = depth === 0 && options?.opened !== undefined ? readOwnConfig(file) : readConfig(file);
  if (entries === null) {
    return;
  }
  visited.set(id, file);

  for (const entry of entries) {
    const about = aboutServers(entry);
    if (about) {
      const of = entry.subsection === undefined ? entry.section : `${entry.section}.${readableName(entry.subsection, entry.section, file)}`;
      findings.ways.push({ about, name: `${of}.${entry.key}`, value: entry.value, file });
    }
    const program = entry.subsection === undefined ? undefined : PROGRAMS[entry.section]?.[entry.key];
    if (program !== undefined) {
      findings.overruled.set(`${entry.section}.${readableName(entry.subsection ?? '', entry.section, file)}.${program[0]}`, program[1]);
    } else if (entry.section === 'core' && entry.subsection === undefined && entry.key === 'worktree') {
      if (options?.isSubmoduleConfig === true && depth === 0) {
        assertSafeSubmoduleCoreWorktree(file, entry.value, options.allowedWorktreeRoots ?? [], options.isNotInPlace ?? false);
      } else if (options?.opened !== undefined && depth === 0) {
        const separateSettings = entries.some((other) =>
          other.section === 'extensions' && other.subsection === undefined && other.key === 'worktreeconfig' && !isOff(other.value));
        findings.ownFolders.add(assertOwnCoreWorktree(file, entry.value, separateSettings, options.opened));
      } else {
        throw new GitHardeningError(
          `Refusing repo-local "core.worktree" override in "${file}"`,
        );
      }
    } else if (entry.section === 'core' && entry.subsection === undefined && entry.key === 'excludesfile') {
      const path = entry.value.replace(/^~(?=\/)/, process.env['HOME']?.trim() || homedir());
      if (isAbsolute(path)) findings.ignoreLists.add(path);
    } else if (entry.section === 'filter' && entry.subsection !== undefined) {
      if (entry.key === 'smudge' || entry.key === 'clean' || entry.key === 'process' || entry.key === 'required') {
        if (entry.subsection.includes('=')) {
          throw new GitHardeningError(`Git can't be used here: "${file}" has the filter "${entry.subsection}". GoodVibes can't run one with "=" in its name. Give it another name there and in .gitattributes.`);
        }
        findings.filters.add(readableName(entry.subsection, 'filter', file));
      }
    } else if (entry.section === 'lfs' && /^(?:extension|customtransfer)\./i.test(entry.subsection ?? '')) {
      findings.lfsPrograms = true;
    } else if (entry.section === 'hook') {
      if (entry.subsection !== undefined) {
        // Without an event a command never runs, and what is switched off per call stays off whatever the files say.
        if (entry.key === 'event') findings.hooks.add(readableName(entry.subsection, 'hook', file));
      }
    } else if (entry.section === 'submodule' && entry.subsection !== undefined) {
      if (OWN_SUBMODULE_SETTINGS.has(entry.key)) {
        findings.submodules.add(readableName(entry.subsection, 'submodule', file));
      }
    } else if (isObjectFormat(entry)) {
      if (entry.value.trim().toLowerCase() === 'sha256') {
        findings.objectFormatSha256 = true;
      }
    } else if (IS_ABOUT_SERVERS.test(`${entry.section}.${entry.key}`)) {
      findings.servers.push(entry);
    } else if (entry.section === 'remote' && entry.key === 'promisor') {
      findings.isPartial ||= !isOff(entry.value);
    } else if (entry.section === 'extensions' && entry.subsection === undefined && entry.key === 'partialclone') {
      findings.isPartial = true;
    } else if (entry.section === 'protocol' && entry.key === 'allow' && entry.subsection !== undefined) {
      const name = readableName(entry.subsection, 'protocol', file);
      for (const one of new Set([name, name.toLowerCase()])) if (!findings.reachesBy.includes(one)) findings.overruled.set(`protocol.${one}.allow`, 'never');
    } else if (entry.section === 'http') {
      const of = entry.subsection === undefined ? 'http' : `http.${readableName(entry.subsection, 'http', file)}`;
      const overruled = HTTP_SETTINGS.get(entry.key);
      if (overruled) findings.overruled.set(`${of}.${overruled[0]}`, overruled[1]);
    } else if (entry.section === 'pager' && entry.subsection === undefined) {
      findings.overruled.set(`pager.${entry.key}`, 'false');
    } else if ((entry.section === 'include' || entry.section === 'includeif') && entry.key === 'path' && entry.value) {
      const included = findIncluded(folder, entry.value, file, findings.links);
      if (included !== null) inspectConfigFile(included, depth + 1, visited, findings);
    }
  }
}

/** What the configuration files of a repository say about filters, see `planGitFilters`. */
export interface RepositoryFilters {
  readonly layout: DiscoveredRepoLayout;
  readonly repoFilters: readonly string[];
  readonly repoLfsPrograms: boolean;
  /** Its settings files, and those that they name for Git to read as well. */
  readonly files: readonly string[];
  /** The links that lead to those. */
  readonly links: readonly string[];
  readonly ways: readonly WayToServer[];
  /** Set when it has only a part of what its commits name (`git clone --filter`). Git gets the rest from the server when it needs it. */
  readonly partial?: PartialRepository | undefined;
}

export interface PartialRepository {
  /** What it says about the addresses of servers. */
  readonly servers: readonly ParsedConfigEntry[];
  readonly hasSha256: boolean;
}

export interface BuildHardenedGitArgsOptions {
  /** For a run that reaches a remote over HTTPS. */
  readonly allowHttpsProtocol?: boolean | undefined;
  /** For one that also reaches a remote over HTTP. */
  readonly allowHttpProtocol?: boolean | undefined;
  readonly onRepository?: ((found: RepositoryFilters) => void) | undefined;
  /** The submodules that this run can go into. The settings of others don't matter, and aren't read. Without it, that's all. */
  readonly submodules?: readonly string[] | undefined;
}

/** Commands that go into no submodule. What the repository says otherwise, the flags for all of them overrule. */
const LEAVE_SUBMODULES: ReadonlySet<string> = new Set([
  'branch', 'bundle', 'cat-file', 'check-attr', 'check-ignore', 'checkout-index', 'commit-tree', 'config', 'count-objects', 'diff-tree', 'for-each-ref',
  'hash-object', 'log', 'ls-files', 'ls-tree', 'merge-base', 'mktree', 'push', 'read-tree', 'remote', 'reset', 'rev-list', 'rev-parse', 'show', 'symbolic-ref',
  'update-index', 'update-ref', 'write-tree',
]);
/** What to do with worktrees without looking for changes in them. */
const LEAVE_WORKTREES: ReadonlySet<string | undefined> = new Set(['add', 'list']);
/** These look for changed files in there, unless they are told not to, or don't look at files at all. */
const CAN_LEAVE_SUBMODULES: ReadonlySet<string> = new Set(['diff', 'diff-files', 'diff-index', 'status']);
const TELLS_TO_LEAVE_THEM = /^--(?:cached|ignore-submodules=(?:all|dirty))$/;

/** What Git is asked to do, without the options for Git as a whole. */
export function commandIn(args: readonly string[]): readonly [command: string, ...rest: string[]] {
  let at = 0;
  while (args[at]?.startsWith('-')) at += args[at] === '-c' || args[at] === '-C' ? 2 : 1;
  const [command = '', ...rest] = args.slice(at);
  return [command, ...rest];
}

/**
 * Whether Git keeps out of the submodules when it is started like this. In a repository with a thousand of them, it
 * takes longer to read all their settings than Git needs for its work.
 */
export function leavesSubmodules(args: readonly string[]): boolean {
  const [command, ...rest] = commandIn(args);
  if (LEAVE_SUBMODULES.has(command) || (command === 'worktree' && LEAVE_WORKTREES.has(rest[0]))) return true;
  const end = rest.indexOf('--');
  return CAN_LEAVE_SUBMODULES.has(command) && rest.slice(0, end < 0 ? undefined : end).some((arg) => TELLS_TO_LEAVE_THEM.test(arg));
}

/**
 * Build hardened git argv that neutralizes hooks (both `core.hooksPath` and Git 2.55+
 * `hook.<name>.{event,command,enabled}`, the repository's and the person's own), fsmonitor, SSH/ext
 * helpers, credential helpers (including URL-scoped `credential.<url>.helper`),
 * `core.alternateRefsCommand`, GPG signing & key commands
 * (`commit.gpgSign`, `tag.gpgSign`, `gpg.program`, `gpg.<fmt>.program`, `gpg.<fmt>.defaultKeyCommand`),
 * and any `filter.<name>.{smudge,clean,process}`, `diff.<name>.{textconv,command}`, `diff.external`,
 * or `merge.<name>.driver` entries discovered in `.git/config` (GHSA-7x36-8jrh-v4pw).
 *
 * Fails closed (`GitHardeningError`) if repo-local `.git/config` (or its includes / gitdir
 * pointers) is unreadable, non-regular, larger than the memory there is, or malformed.
 */
export function buildHardenedGitArgs(
  repoRoot: string | undefined,
  args: readonly string[],
  { allowHttpsProtocol = false, allowHttpProtocol = false, onRepository, submodules }: BuildHardenedGitArgsOptions = {},
): string[] {
  const reachesBy = webProtocols({ allowHttpsProtocol, allowHttpProtocol });
  const hardenedFlags: string[] = [
    ...STATIC_HARDENED_GIT_FLAGS,
    ...withoutPersonalHooks(),
    // The proxy that the person has set counts then.
    ...(allowHttpsProtocol ? reachesBy.flatMap((protocol) => ['-c', `protocol.${protocol}.allow=always`]) : ['-c', 'http.proxy=']),
  ];

  if (repoRoot !== undefined) {
    const layout = discoverRepoLayout(repoRoot);
    const findings: ConfigNeutralizationFindings = {
      overruled: new Map(),
      filters: new Set(),
      submodules: new Set(),
      hooks: new Set(),
      ownFolders: new Set(),
      ignoreLists: new Set(),
      links: new Set(),
      servers: [],
      ways: [],
      reachesBy,
      lfsPrograms: false,
      objectFormatSha256: false,
      isPartial: false,
    };
    const visited = new Map<string, string>();
    const inspect = (file: string, options?: InspectConfigOptions): void => inspectConfigFile({ folder: dirname(file), path: file }, 0, visited, findings, options);
    const { worktreeRoot, gitDir, commonDir } = layout;
    const opened = worktreeRoot !== undefined && gitDir !== undefined ? { worktreeRoot, gitDir, commonDir } : undefined;
    for (const file of layout.configFiles) inspect(file, [gitDir, commonDir].includes(dirname(file)) ? { opened } : undefined);
    // What a submodule says about its servers doesn't count here.
    const [servers, ways] = [[...findings.servers], [...findings.ways]];
    const partial = findings.isPartial ? { servers, hasSha256: findings.objectFormatSha256 } : undefined;
    if (allowHttpsProtocol) {
      const mattering = ways.filter(({ about }) => about === 'proxy' || about === 'trust');
      const [own] = waysOfItsOwn(repoRoot, mattering);
      if (own) throw new GitHardeningError(`GoodVibes can't connect with the settings of this repository: ${explainWay(own)}`);
      for (const way of mattering) findings.overruled.delete(way.name);
    }
    const allowedWorktreeRoots: string[] = [];
    if (layout.worktreeRoot !== undefined) {
      allowedWorktreeRoots.push(layout.worktreeRoot);
    }
    if (layout.commonDir !== undefined && basename(layout.commonDir) === '.git') {
      allowedWorktreeRoots.push(dirname(layout.commonDir));
    }
    allowedWorktreeRoots.push(...findings.ownFolders);
    const subConfigOpts: InspectConfigOptions = {
      isSubmoduleConfig: true,
      allowedWorktreeRoots,
    };
    if (submodules?.length !== 0) {
      const others = new Set(submodules === undefined ? layout.findSubmoduleConfigFiles() : []);
      if (layout.worktreeRoot !== undefined && layout.gitDir !== undefined) {
        const subConfigs = new Set<string>();
        const hashSize: HashSize = findings.objectFormatSha256 ? 32 : 20;
        collectWorktreeSubmodules(
          layout.worktreeRoot,
          layout.gitDir,
          subConfigs,
          others,
          findings.submodules,
          hashSize,
          new Set<string>(),
          submodules,
        );
        for (const cfg of subConfigs) inspect(cfg, subConfigOpts);
      }
      for (const cfg of others) inspect(cfg, { ...subConfigOpts, isNotInPlace: true });
    }

    for (const name of findings.submodules) {
      hardenedFlags.push(
        ...overrule(`submodule.${name}.ignore`, 'all'), ...overrule(`submodule.${name}.update`, 'none'), ...overrule(`submodule.${name}.fetchRecurseSubmodules`, 'no'),
      );
    }
    for (const name of findings.filters) {
      hardenedFlags.push(
        ...overrule(`filter.${name}.smudge`, ''), ...overrule(`filter.${name}.clean`, ''), ...overrule(`filter.${name}.process`, ''), ...overrule(`filter.${name}.required`, 'false'),
      );
    }
    for (const name of findings.hooks) hardenedFlags.push(...withoutHook(name));
    for (const [name, value] of findings.overruled) hardenedFlags.push(...overrule(name, value));
    onRepository?.({
      layout, repoFilters: [...findings.filters], repoLfsPrograms: findings.lfsPrograms, files: [...visited.values(), ...findings.ignoreLists],
      links: [...findings.links], ways, partial,
    });
  }

  return [...hardenedFlags, ...args];
}
