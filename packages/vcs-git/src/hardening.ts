import { accessSync, closeSync, constants as fsConstants, existsSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import { freeMemory, isGitDir, isOwnWorktreeSetting, withoutHook, withoutPersonalHooks } from '@goodvibes/sandbox';
import { fileStamp, isSettled, readSubmodules, type HashSize, type Submodules } from './index-file.ts';

/** A path fits into this, and nothing else stands in these files. */
const MAX_GITFILE_BYTES = 8 * 1024;
const MAX_HEAD_PROBE_BYTES = 255;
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

const UTF8_STRICT_DECODER = new TextDecoder('utf-8', { fatal: true });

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
  '-c', 'core.attributesFile=',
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
  '-c', 'http.proxy=',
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
}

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
  out['GIT_CONFIG_NOSYSTEM'] = '1';
  out['GIT_ASKPASS'] = 'true';
  out['GIT_ALLOW_PROTOCOL'] = options?.allowHttpsProtocol === true ? 'https' : '';
  out['GIT_NO_LAZY_FETCH'] = '1';
  // Some of what Git says is read here, and all of it stands between texts in English.
  out['LANGUAGE'] = 'C';
  return out;
}

interface ParsedConfigEntry {
  readonly section: string;
  readonly subsection: string | undefined;
  readonly key: string;
  readonly value: string;
}

/** Settings of any size are read, as long as there is the memory for it. */
function readConfigFile(filePath: string, label: string): string | null {
  return readBoundedRegularTextFile(filePath, undefined, label, true);
}

function readBoundedRegularTextFile(
  filePath: string,
  mostBytes: number | undefined,
  label: string,
  allowMissing: boolean,
): string | null {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (allowMissing && code === 'ENOENT') {
      return null;
    }
    throw new GitHardeningError(`Failed to inspect ${label} at "${filePath}": ${err instanceof Error ? err.message : String(err)}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new GitHardeningError(`Refusing non-regular ${label} at "${filePath}"`);
  }
  // To ask for the free memory takes longer than to read a small file.
  const maxBytes = mostBytes ?? (st.size < SMALL_CONFIG_BYTES ? SMALL_CONFIG_BYTES : Math.floor(freeMemory() / CONFIG_MEMORY));
  if (st.size > maxBytes) {
    throw new GitHardeningError(`${label} at "${filePath}" exceeds maximum safe size (${st.size} > ${maxBytes} bytes)`);
  }
  let buf: Buffer;
  try {
    buf = readFileSync(filePath);
  } catch (err) {
    throw new GitHardeningError(`Failed to read ${label} at "${filePath}": ${err instanceof Error ? err.message : String(err)}`);
  }
  if (buf.byteLength > maxBytes) {
    throw new GitHardeningError(`${label} at "${filePath}" exceeds maximum safe size (${buf.byteLength} > ${maxBytes} bytes)`);
  }
  if (buf.includes(0)) {
    throw new GitHardeningError(`Malformed ${label} at "${filePath}": contains NUL byte`);
  }
  try {
    return UTF8_STRICT_DECODER.decode(buf);
  } catch {
    throw new GitHardeningError(`Malformed ${label} at "${filePath}": invalid UTF-8`);
  }
}

function assertExistingRealDir(dirPath: string, label: string): void {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(dirPath);
  } catch (err) {
    throw new GitHardeningError(`Failed to inspect ${label} at "${dirPath}": ${err instanceof Error ? err.message : String(err)}`);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new GitHardeningError(`Refusing non-directory ${label} at "${dirPath}"`);
  }
}

function inspectGitDirEntry(entryPath: string): 'missing' | 'symlink' | 'dir' | 'file' | 'other' {
  try {
    const st = lstatSync(entryPath);
    if (st.isSymbolicLink()) return 'symlink';
    if (st.isDirectory()) return 'dir';
    if (st.isFile()) return 'file';
    return 'other';
  } catch {
    return 'missing';
  }
}

function isSearchableEntry(entryPath: string): boolean {
  try {
    accessSync(entryPath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function inspectHeadFileStrict(dirPath: string): 'missing' | 'invalid' | 'valid' {
  const headPath = join(dirPath, 'HEAD');
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(headPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return 'missing';
    }
    throw new GitHardeningError(
      `Failed to inspect HEAD at "${headPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (st.isSymbolicLink()) {
    throw new GitHardeningError(`Refusing git directory with symlinked HEAD at "${dirPath}"`);
  }
  if (st.isDirectory()) {
    return 'invalid';
  }
  if (!st.isFile()) {
    throw new GitHardeningError(`Refusing non-regular HEAD file at "${headPath}"`);
  }
  if (st.size === 0) {
    return 'invalid';
  }
  if (st.size > MAX_GITFILE_BYTES) {
    throw new GitHardeningError(
      `HEAD file at "${headPath}" exceeds maximum safe size (${st.size} > ${MAX_GITFILE_BYTES} bytes)`,
    );
  }
  const probeBuf = Buffer.alloc(Math.min(st.size, MAX_HEAD_PROBE_BYTES));
  let fd: number | undefined;
  let bytesRead = 0;
  try {
    fd = openSync(headPath, 'r');
    bytesRead = readSync(fd, probeBuf, 0, probeBuf.length, 0);
  } catch (err) {
    throw new GitHardeningError(
      `Failed to read HEAD at "${headPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
  const prefix = probeBuf.subarray(0, bytesRead).toString('utf8');
  const headText = prefix.split('\0', 1)[0] ?? '';
  // Match C Git's `refs.c: validate_headref()` strictly: byte 0 must begin with
  // `ref:` followed by ASCII sane_ctype whitespace (` `, `\t`, `\r`, `\n`) and `refs/`,
  // or a 40/64-hex OID at byte 0 (without trimming leading whitespace).
  return /^ref:[ \t\r\n]*refs\//.test(headText) || /^[0-9a-f]{40}/i.test(headText)
    ? 'valid'
    : 'invalid';
}

function resolvePathPosixStrict(
  baseDir: string,
  rawPath: string,
  label: string,
  options: {
    readonly allowMissingLeaf: boolean;
    readonly rejectSymlinkLeaf: boolean;
    readonly allowHomePrefix?: boolean | undefined;
  },
): string | null {
  if (!rawPath || /[\x00-\x1f\x7f]/.test(rawPath)) {
    throw new GitHardeningError(`Refusing malformed ${label}: "${rawPath}"`);
  }
  if (options.allowHomePrefix && /%\(/.test(rawPath)) {
    throw new GitHardeningError(`Refusing interpolated ${label}: "${rawPath}"`);
  }
  if (process.platform !== 'win32' && rawPath.includes('\\')) {
    throw new GitHardeningError(`Refusing backslash in POSIX ${label}: "${rawPath}"`);
  }

  let cur: string;
  let remainingRaw: string;
  let isRelativePath = false;

  if (options.allowHomePrefix && rawPath.startsWith('~')) {
    if (rawPath.startsWith('~/')) {
      const home = homedir();
      if (!home || !isAbsolute(home)) {
        throw new GitHardeningError(`Refusing ${label} "${rawPath}": unable to resolve home directory`);
      }
      try {
        cur = realpathSync(home);
      } catch (err) {
        throw new GitHardeningError(
          `Refusing ${label} "${rawPath}": unable to canonicalize home directory: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      remainingRaw = rawPath.slice(2);
    } else {
      throw new GitHardeningError(`Refusing unverifiable tilde-expanded ${label} "${rawPath}"`);
    }
  } else if (isAbsolute(rawPath)) {
    const parsedRoot = parse(rawPath).root;
    cur = parsedRoot || '/';
    remainingRaw = rawPath.slice(cur.length);
  } else {
    isRelativePath = true;
    try {
      cur = realpathSync(baseDir);
    } catch (err) {
      throw new GitHardeningError(
        `Failed to canonicalize base directory "${baseDir}" for ${label}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    remainingRaw = rawPath;
  }

  const pathSepRe = process.platform === 'win32' ? /[\\/]+/ : /\/+/;
  const queue: string[] = remainingRaw.split(pathSepRe).filter((seg) => seg.length > 0 && seg !== '.');
  const hadDotDotInRaw = queue.includes('..');
  let symlinkHops = 0;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === '..') {
      cur = dirname(cur);
      continue;
    }

    const candidate = join(cur, seg);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (options.allowMissingLeaf && (code === 'ENOENT' || code === 'ENOTDIR')) {
        return null;
      }
      throw new GitHardeningError(
        `Failed to inspect ${label} segment "${candidate}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (st.isSymbolicLink()) {
      const isLeaf = queue.length === 0;
      if (isLeaf && options.rejectSymlinkLeaf) {
        throw new GitHardeningError(`Refusing symlinked ${label} at "${candidate}"`);
      }
      // Fail closed on any relative-path symlink traversal or any symlink combined with `..`
      // so lexical path.resolve() and kernel open(2) resolution can NEVER diverge.
      if (isRelativePath || hadDotDotInRaw || queue.includes('..')) {
        throw new GitHardeningError(
          `Refusing symlinked path traversal in ${label} "${rawPath}" at "${candidate}"`,
        );
      }
      symlinkHops += 1;
      if (symlinkHops > MAX_SYMLINK_HOPS) {
        throw new GitHardeningError(`Symlink loop detected while resolving ${label} "${rawPath}"`);
      }
      let linkTarget: string;
      try {
        linkTarget = readlinkSync(candidate);
      } catch (err) {
        throw new GitHardeningError(
          `Failed to read symlink in ${label} at "${candidate}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!linkTarget || /[\x00-\x1f\x7f]/.test(linkTarget)) {
        throw new GitHardeningError(`Malformed symlink target in ${label} at "${candidate}"`);
      }
      if (process.platform !== 'win32' && linkTarget.includes('\\')) {
        throw new GitHardeningError(`Refusing backslash in POSIX symlink target for ${label} at "${candidate}"`);
      }
      const targetSegs = (isAbsolute(linkTarget) ? linkTarget.slice((parse(linkTarget).root || '/').length) : linkTarget)
        .split(pathSepRe)
        .filter((s) => s.length > 0 && s !== '.');
      if (targetSegs.includes('..')) {
        throw new GitHardeningError(
          `Refusing symlink target containing parent traversal in ${label} "${rawPath}" at "${candidate}"`,
        );
      }
      if (isAbsolute(linkTarget)) {
        cur = parse(linkTarget).root || '/';
      }
      queue.unshift(...targetSegs);
      continue;
    }

    cur = candidate;
  }

  return cur;
}

/**
 * Parse a single-line Git path pointer file (`.git` `gitdir: <path>`, `commondir`, or
 * linked-worktree admin `gitdir` back-pointer) matching C Git's trailing-newline-only stripping
 * (`setup.c:read_gitfile_gently` / `strbuf_trim_trailing_newline`), and fail closed on any
 * leading/trailing whitespace or control characters so config discovery can NEVER diverge from
 * C Git's path resolution.
 */
export function parseStrictGitPointerPath(
  content: string,
  prefix: string | undefined,
  label: string,
  filePath: string,
): string {
  const line = content.replace(/\r?\n$/, '');
  let rawTarget: string;
  if (prefix !== undefined) {
    if (!line.startsWith(prefix)) {
      throw new GitHardeningError(`Malformed ${label} at "${filePath}": missing "${prefix}" directive`);
    }
    rawTarget = line.slice(prefix.length);
  } else {
    rawTarget = line;
  }
  if (!rawTarget) {
    throw new GitHardeningError(`Malformed ${label} at "${filePath}": empty path`);
  }
  if (/^\s|\s$/.test(rawTarget) || /[\x00-\x1f\x7f]/.test(rawTarget)) {
    throw new GitHardeningError(
      `Refusing ${label} at "${filePath}" with leading/trailing whitespace or control characters`,
    );
  }
  if (process.platform !== 'win32' && rawTarget.includes('\\')) {
    throw new GitHardeningError(
      `Refusing backslash in POSIX ${label} at "${filePath}"`,
    );
  }
  return rawTarget;
}

function resolveGitCommonDir(gitDir: string): string | null {
  const commonDirPath = join(gitDir, 'commondir');
  const commonDirContent = readBoundedRegularTextFile(
    commonDirPath,
    MAX_GITFILE_BYTES,
    'commondir file',
    true,
  );
  if (commonDirContent === null) return null;
  const commonRel = parseStrictGitPointerPath(commonDirContent, undefined, 'commondir file', commonDirPath);
  const commonDir = resolvePathPosixStrict(gitDir, commonRel, 'commondir target', {
    allowMissingLeaf: true,
    rejectSymlinkLeaf: true,
  });
  if (commonDir === null) {
    throw new GitHardeningError(`Git can't use "${gitDir}": the Git folder of its repository, "${resolve(gitDir, commonRel)}", is not there.`);
  }
  assertExistingRealDir(commonDir, 'commondir target');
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
  let rootSt: ReturnType<typeof lstatSync>;
  try {
    rootSt = lstatSync(modulesRoot);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return;
    }
    throw new GitHardeningError(
      `Failed to inspect submodule modules directory at "${modulesRoot}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw new GitHardeningError(`Refusing non-directory submodule modules entry at "${modulesRoot}"`);
  }

  const realModulesRoot = canonicalizeDirForCycleCheck(modulesRoot);
  if (scan.completedModulesRoots.has(realModulesRoot)) {
    return;
  }

  const walk = (dir: string): void => {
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
      let kind: Pick<Dirent, 'isSymbolicLink' | 'isFile' | 'isDirectory'> = entry;
      if (!entry.isSymbolicLink() && !entry.isFile() && !entry.isDirectory()) {
        // Not every file system says in the list of a folder what each entry is.
        try {
          kind = lstatSync(full);
        } catch (err) {
          throw new GitHardeningError(
            `Failed to inspect submodule modules entry "${full}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      if (kind.isSymbolicLink()) {
        throw new GitHardeningError(`Refusing symlink inside submodule modules directory at "${full}"`);
      }
      if (name === 'commondir' && kind.isFile()) {
        collectGitDirConfigFiles(dir, out, out, scan);
      } else if ((name === 'config' || name === 'config.worktree') && kind.isFile()) {
        out.add(full);
      } else if (kind.isDirectory() && !SKIP_MODULE_INTERNAL_DIRS.has(name)) {
        walk(full);
      }
    }
  };

  walk(modulesRoot);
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

function inspectGitDirectoryStructure(dirPath: string): { readonly isValid: boolean; readonly hasRepoMarkers: boolean } {
  const headPath = join(dirPath, 'HEAD');
  const headKind = inspectGitDirEntry(headPath);
  if (headKind === 'missing' || headKind === 'dir') {
    return { isValid: false, hasRepoMarkers: false };
  }
  const commonDir = resolveGitCommonDir(dirPath) ?? dirPath;
  const objectsPath = join(commonDir, 'objects');
  const refsPath = join(commonDir, 'refs');
  const reftablePath = join(commonDir, 'reftable');
  const objectsKind = inspectGitDirEntry(objectsPath);
  const refsKind = inspectGitDirEntry(refsPath);
  const reftableKind = inspectGitDirEntry(reftablePath);
  const objectsPresent = objectsKind === 'dir' || objectsKind === 'symlink';
  const anyRefStorePresent =
    refsKind === 'dir'
    || refsKind === 'symlink'
    || reftableKind === 'dir'
    || reftableKind === 'symlink';
  if (objectsPresent && anyRefStorePresent) {
    if (
      headKind === 'symlink'
      || objectsKind === 'symlink'
      || refsKind === 'symlink'
      || reftableKind === 'symlink'
    ) {
      throw new GitHardeningError(
        `Refusing git directory with symlinked HEAD/objects/refs/reftable at "${dirPath}"`,
      );
    }
  }
  if (headKind === 'symlink' && (objectsPresent || anyRefStorePresent)) {
    throw new GitHardeningError(
      `Refusing git directory with symlinked HEAD at "${dirPath}"`,
    );
  }
  // Match C Git's `setup.c:is_git_directory()` strictly:
  // 1. Both `<commonDir>/objects` AND `<commonDir>/refs` must exist and pass `access(..., X_OK)`
  //    (real Git reftable repos always maintain a searchable stub `refs/` directory; never treat
  //    `reftable/` alone without `refs/` as a valid Git directory).
  // 2. Both `dirPath` and `commonDir` must be searchable (`X_OK`).
  // If `objects` or `refs` is non-searchable or an executable non-directory file, keep
  // `isValid: false` so `discoverRepoLayout` continues walking upward to enclosing parent repos
  // while still inspecting local `config` when `hasRepoMarkers` is true.
  const objectsSearchable = isSearchableEntry(objectsPath);
  const refsSearchable = isSearchableEntry(refsPath);
  if (objectsKind === 'dir' && refsKind === 'dir') {
    if (!objectsSearchable || !refsSearchable || !isSearchableEntry(dirPath) || !isSearchableEntry(commonDir)) {
      return { isValid: false, hasRepoMarkers: true };
    }
    return { isValid: inspectHeadFileStrict(dirPath) === 'valid', hasRepoMarkers: true };
  }
  const objectsLooksGit = objectsKind === 'dir' || (objectsKind === 'file' && objectsSearchable);
  const refsLooksGit = refsKind === 'dir' || (refsKind === 'file' && refsSearchable);
  if (objectsLooksGit && refsLooksGit) {
    return { isValid: false, hasRepoMarkers: true };
  }
  return { isValid: false, hasRepoMarkers: false };
}

function isValidGitDirectory(dirPath: string): boolean {
  return inspectGitDirectoryStructure(dirPath).isValid;
}

export interface DiscoveredRepoLayout {
  readonly configFiles: readonly string[];
  /** Looks through the Git folders of the submodules. */
  readonly findSubmoduleConfigFiles: () => ReadonlySet<string>;
  readonly gitDir?: string | undefined;
  readonly commonDir?: string | undefined;
  readonly worktreeRoot?: string | undefined;
}

/**
 * The Git folder that the `.git` file in `top` leads to. Git ends at such a file as well when it leads to nothing, as after the
 * repository of a worktree was moved, but says only "(null)".
 */
function followGitFile(top: string, size: number): { readonly gitDir: string; readonly commonDir: string | undefined } {
  const unusable = (why: string): GitHardeningError => new GitHardeningError(`Git can't be used in "${top}": ${why}`);
  const dotGit = join(top, '.git');
  let raw = '';
  try {
    if (size <= MAX_GITFILE_BYTES) raw = readFileSync(dotGit, 'latin1');
  } catch {
    throw unusable('its .git file can\'t be read.');
  }
  if (!/^gitdir: [^\r\n\0]/.test(raw)) throw unusable('its .git file doesn\'t say where its Git folder is.');
  const content = readBoundedRegularTextFile(dotGit, MAX_GITFILE_BYTES, '.git file', false) ?? '';
  const target = parseStrictGitPointerPath(content, 'gitdir: ', '.git file', dotGit);
  const gitDir = resolvePathPosixStrict(top, target, 'gitdir target', { allowMissingLeaf: true, rejectSymlinkLeaf: true });
  if (gitDir === null) throw unusable(`its .git file leads to "${resolve(top, target)}", which is not there.`);
  const common = isSearchableEntry(gitDir) && inspectGitDirEntry(gitDir) === 'dir' ? resolveGitCommonDir(gitDir) : null;
  if (!isGitDir(gitDir)) throw unusable(`its .git file leads to "${gitDir}", which is not a Git folder that can be used.`);
  return { gitDir, commonDir: common ?? undefined };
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
  let cur = startDir;
  let bareGitDir: string | undefined;

  while (true) {
    const dotGit = join(cur, '.git');
    let st: ReturnType<typeof lstatSync> | null = null;
    try {
      st = lstatSync(dotGit);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw new GitHardeningError(`Failed to inspect .git at "${dotGit}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (st !== null) {
      if (st.isSymbolicLink()) {
        // Git passes over a link to nothing.
        if (existsSync(dotGit)) throw new GitHardeningError(`Git can't be used in "${cur}": its .git is a link to another place, and GoodVibes doesn't follow one.`);
      } else if (st.isDirectory()) {
        // Always inspect commondir + config files on `.git/` directories, and only terminate
        // the upward walk when `.git/` is a genuine Git directory (preventing empty/decoy `.git/`
        // subdirectories from masking an enclosing parent repository's `.git/config`).
        // Git passes over one that it can't open as well, such as one that another user has in `/tmp`.
        const isOpen = isSearchableEntry(dotGit);
        if (isOpen) collect(dotGit);
        if (isOpen && isValidGitDirectory(dotGit)) {
          const commonDir = resolveGitCommonDir(dotGit) ?? undefined;
          return {
            configFiles: [...collected],
            findSubmoduleConfigFiles,
            gitDir: dotGit,
            ...(commonDir !== undefined ? { commonDir } : {}),
            worktreeRoot: cur,
          };
        }
      } else if (st.isFile()) {
        const { gitDir, commonDir } = followGitFile(cur, st.size);
        collect(gitDir);
        return {
          configFiles: [...collected],
          findSubmoduleConfigFiles,
          gitDir,
          ...(commonDir !== undefined ? { commonDir } : {}),
          worktreeRoot: cur,
        };
      } else {
        throw new GitHardeningError(`Refusing unsupported .git file type at "${dotGit}"`);
      }
    }

    const bareCheck = inspectGitDirectoryStructure(cur);
    if (bareCheck.hasRepoMarkers) {
      collect(cur);
      // Do NOT stop early on bare-looking directories without `.git`: keep walking upward so
      // any enclosing ancestor `.git/config` is also inspected and neutralized even if C Git
      // rejects this bare candidate and climbs to an enclosing parent repository.
      if (bareCheck.isValid && bareGitDir === undefined) {
        bareGitDir = cur;
      }
    }

    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  const bareCommonDir = bareGitDir !== undefined ? (resolveGitCommonDir(bareGitDir) ?? undefined) : undefined;
  return {
    configFiles: [...collected],
    findSubmoduleConfigFiles,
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
  switch (inspectGitDirEntry(indexPath)) {
    case 'missing':
      return new Map();
    case 'file':
      break;
    default:
      throw new GitHardeningError(`Refusing non-regular git index at "${indexPath}"`);
  }
  try {
    return readSubmodules(indexPath, hashSize);
  } catch (err) {
    throw new GitHardeningError(`Failed to read git index at "${indexPath}": ${err instanceof Error ? err.message : String(err)}`);
  }
}

function assertSafeSubmoduleRelPath(rawPath: string, sourceLabel: string): string {
  if (
    !rawPath
    || /[\x00-\x1f\x7f]/.test(rawPath)
    || isAbsolute(rawPath)
    || (process.platform !== 'win32' && rawPath.includes('\\'))
  ) {
    throw new GitHardeningError(`Refusing unsafe submodule path "${rawPath}" from ${sourceLabel}`);
  }
  const segs = rawPath.split('/');
  for (const seg of segs) {
    if (seg === '..' || seg === '.git') {
      throw new GitHardeningError(`Refusing unsafe submodule path "${rawPath}" from ${sourceLabel}`);
    }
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
          outSubmoduleNames.add(assertNeutralizableSubsection(entry.subsection, 'submodule', gitmodulesPath));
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
    let subSt: ReturnType<typeof lstatSync> | null = null;
    try {
      subSt = lstatSync(subDotGit);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw new GitHardeningError(
          `Failed to inspect submodule .git at "${subDotGit}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (subSt === null) continue;
    if (subSt.isSymbolicLink()) {
      throw new GitHardeningError(`Refusing symlinked submodule .git entry at "${subDotGit}"`);
    }
    if (subSt.isDirectory()) {
      collectGitDirConfigFiles(subDotGit, outConfigs, others);
      collectWorktreeSubmodules(
        subDir,
        subDotGit,
        outConfigs,
        others,
        outSubmoduleNames,
        hashSize,
        visitedWorktrees,
      );
    } else if (subSt.isFile()) {
      const content = readBoundedRegularTextFile(subDotGit, MAX_GITFILE_BYTES, 'submodule .git file', false);
      if (content === null) {
        throw new GitHardeningError(`Unreadable submodule .git file at "${subDotGit}"`);
      }
      const rawTarget = parseStrictGitPointerPath(content, 'gitdir: ', 'submodule .git file', subDotGit);
      const subGitDir = resolvePathPosixStrict(subDir, rawTarget, 'submodule gitdir target', {
        allowMissingLeaf: true,
        rejectSymlinkLeaf: true,
      });
      // Nothing is there that Git could run. If it needs the submodule, it says itself what is wrong.
      if (subGitDir === null) continue;
      assertExistingRealDir(subGitDir, 'submodule gitdir target');
      collectGitDirConfigFiles(subGitDir, outConfigs, others);
      collectWorktreeSubmodules(
        subDir,
        subGitDir,
        outConfigs,
        others,
        outSubmoduleNames,
        hashSize,
        visitedWorktrees,
      );
    } else {
      throw new GitHardeningError(`Refusing unsupported submodule .git file type at "${subDotGit}"`);
    }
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

function assertNeutralizableSubsection(subsection: string, section: string, filePath: string): string {
  if (!subsection || /[=\0\r\n]/.test(subsection)) {
    throw new GitHardeningError(
      `Refusing un-neutralizable ${section} subsection name in "${filePath}"`,
    );
  }
  return subsection;
}

const FORBIDDEN_HTTP_TLS_OVERRIDE_KEYS: ReadonlySet<string> = new Set([
  'sslcainfo',
  'sslcapath',
  'sslcert',
  'sslkey',
  'sslcerttype',
  'sslkeytype',
  'sslcertpasswordprotected',
  'pinnedpubkey',
  'sslbackend',
  'schannelcheckrevoke',
  'schannelusesslcainfo',
  'curloptresolve',
  'sslversion',
  'sslcipherlist',
  'proxysslcainfo',
  'proxysslcert',
  'proxysslkey',
  'proxysslcertpasswordprotected',
  'proxysslverify',
  'delegation',
  'emptyauth',
  'proactiveauth',
]);

function resolveIncludePath(currentConfigPath: string, rawPath: string): string | null {
  if (/%\(/.test(rawPath)) {
    throw new GitHardeningError(`Refusing interpolated git config include path: "${rawPath}"`);
  }
  return resolvePathPosixStrict(dirname(currentConfigPath), rawPath, 'git config include path', {
    allowMissingLeaf: true,
    rejectSymlinkLeaf: true,
    allowHomePrefix: true,
  });
}

interface ConfigNeutralizationFindings {
  readonly filters: Set<string>;
  readonly diffTextconvs: Set<string>;
  readonly diffCommands: Set<string>;
  readonly difftoolCommands: Set<string>;
  readonly mergeDrivers: Set<string>;
  readonly mergetoolCommands: Set<string>;
  readonly branchMergeOptions: Set<string>;
  readonly submodules: Set<string>;
  readonly gpgFormats: Set<string>;
  readonly gpgDefaultKeyCommands: Set<string>;
  readonly hooks: Set<string>;
  readonly credentialHelpers: Set<string>;
  readonly remoteProxies: Set<string>;
  readonly remoteReceivePacks: Set<string>;
  readonly remoteUploadPacks: Set<string>;
  readonly remoteVcs: Set<string>;
  readonly remoteMirrors: Set<string>;
  readonly remotePromisors: Set<string>;
  readonly remotePartialCloneFilters: Set<string>;
  readonly protocolAllows: Set<string>;
  readonly httpProxies: Set<string>;
  readonly httpSslVerifies: Set<string>;
  readonly httpCookieFiles: Set<string>;
  readonly httpExtraHeaders: Set<string>;
  readonly httpFollowRedirects: Set<string>;
  readonly pagerCommands: Set<string>;
  /** Folders that `core.worktree` names, where Git has set it itself. */
  readonly ownFolders: Set<string>;
  /** The lists of ignored files that `core.excludesFile` names. */
  readonly ignoreLists: Set<string>;
  lfsPrograms: boolean;
  diffExternal: boolean;
  gpgProgram: boolean;
  objectFormatSha256: boolean;
}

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
    && !rel.startsWith('..')
    && !isAbsolute(rel)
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
    || trimmed.includes('\0')
    || isAbsolute(trimmed)
    || trimmed.startsWith('~')
    || (process.platform !== 'win32' && trimmed.includes('\\'))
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
    named = resolvePathPosixStrict(realConfigDir, trimmed, 'core.worktree', { allowMissingLeaf: true, rejectSymlinkLeaf: true })
      ?? resolve(realConfigDir, trimmed);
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

/** What the check needs of a settings file. Which remote branch belongs to a branch isn't, and that can be nearly all of it. */
function readConfig(file: string): readonly ParsedConfigEntry[] | null {
  const content = readConfigFile(file, 'git config');
  return content === null
    ? null
    : parseGitConfigStrict(content, file).filter(({ section, key }) => section !== 'branch' || key === 'mergeoptions');
}

const knownConfigs = new Map<string, { readonly stamp: string; readonly entries: readonly ParsedConfigEntry[] }>();

/**
 * The settings of the repository itself, which are read for each run of Git. They are read again only when the file has
 * changed. Commands in the sandbox can't write there, unlike to those of a repository inside the project.
 */
function readOwnConfig(file: string): readonly ParsedConfigEntry[] | null {
  const now = Date.now();
  const st = lstatSync(file, { bigint: true, throwIfNoEntry: false });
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

function inspectConfigFileRecursive(
  filePath: string,
  depth: number,
  visited: Set<string>,
  findings: ConfigNeutralizationFindings,
  options?: InspectConfigOptions,
): void {
  const normalized = resolve(filePath);
  if (visited.has(normalized)) return;
  if (depth > MAX_INCLUDE_DEPTH) {
    throw new GitHardeningError(`Git config include depth exceeded limit (${MAX_INCLUDE_DEPTH}) at "${normalized}"`);
  }

  const entries = depth === 0 && options?.opened !== undefined ? readOwnConfig(normalized) : readConfig(normalized);
  if (entries === null) {
    return;
  }
  visited.add(normalized);

  for (const entry of entries) {
    if (entry.section === 'core' && entry.subsection === undefined && (entry.key === 'protecthfs' || entry.key === 'protectntfs')) {
      const trimmedVal = entry.value.trim();
      if (trimmedVal.length > 0 && /^(?:false|no|off|0)$/i.test(trimmedVal)) {
        throw new GitHardeningError(
          `Refusing repo-local "core.${entry.key}" disable override in "${normalized}"`,
        );
      }
    } else if (entry.section === 'core' && entry.subsection === undefined && entry.key === 'worktree') {
      if (options?.isSubmoduleConfig === true && depth === 0) {
        assertSafeSubmoduleCoreWorktree(normalized, entry.value, options.allowedWorktreeRoots ?? [], options.isNotInPlace ?? false);
      } else if (options?.opened !== undefined && depth === 0) {
        const separateSettings = entries.some((other) =>
          other.section === 'extensions' && other.subsection === undefined && other.key === 'worktreeconfig' && !/^(?:false|no|off|0*)$/i.test(other.value.trim()));
        findings.ownFolders.add(assertOwnCoreWorktree(normalized, entry.value, separateSettings, options.opened));
      } else {
        throw new GitHardeningError(
          `Refusing repo-local "core.worktree" override in "${normalized}"`,
        );
      }
    } else if (entry.section === 'core' && entry.subsection === undefined && entry.key === 'excludesfile') {
      const path = entry.value.replace(/^~(?=\/)/, process.env['HOME']?.trim() || homedir());
      if (isAbsolute(path)) findings.ignoreLists.add(path);
    } else if (entry.section === 'filter' && entry.subsection !== undefined) {
      if (entry.key === 'smudge' || entry.key === 'clean' || entry.key === 'process' || entry.key === 'required') {
        findings.filters.add(assertNeutralizableSubsection(entry.subsection, 'filter', normalized));
      }
    } else if (entry.section === 'lfs' && /^(?:extension|customtransfer)\./i.test(entry.subsection ?? '')) {
      findings.lfsPrograms = true;
    } else if (entry.section === 'hook') {
      if (entry.subsection !== undefined) {
        // Without an event a command never runs, and what is switched off per call stays off whatever the files say.
        if (entry.key === 'event') findings.hooks.add(entry.subsection);
      }
    } else if (entry.section === 'credential') {
      if (entry.subsection !== undefined && entry.key === 'helper') {
        findings.credentialHelpers.add(assertNeutralizableSubsection(entry.subsection, 'credential', normalized));
      }
    } else if (entry.section === 'diff') {
      if (entry.subsection !== undefined) {
        if (entry.key === 'textconv') {
          findings.diffTextconvs.add(assertNeutralizableSubsection(entry.subsection, 'diff', normalized));
        } else if (entry.key === 'command') {
          findings.diffCommands.add(assertNeutralizableSubsection(entry.subsection, 'diff', normalized));
        }
      } else if (entry.key === 'external') {
        findings.diffExternal = true;
      }
    } else if (entry.section === 'merge' && entry.subsection !== undefined) {
      if (entry.key === 'driver') {
        findings.mergeDrivers.add(assertNeutralizableSubsection(entry.subsection, 'merge', normalized));
      }
    } else if (entry.section === 'mergetool' && entry.subsection !== undefined) {
      if (entry.key === 'cmd') {
        findings.mergetoolCommands.add(assertNeutralizableSubsection(entry.subsection, 'mergetool', normalized));
      }
    } else if (entry.section === 'difftool' && entry.subsection !== undefined) {
      if (entry.key === 'cmd') {
        findings.difftoolCommands.add(assertNeutralizableSubsection(entry.subsection, 'difftool', normalized));
      }
    } else if (entry.section === 'branch' && entry.subsection !== undefined) {
      if (entry.key === 'mergeoptions') {
        findings.branchMergeOptions.add(assertNeutralizableSubsection(entry.subsection, 'branch', normalized));
      }
    } else if (entry.section === 'submodule' && entry.subsection !== undefined) {
      if (entry.key === 'gitdir' && entry.value.trim().length > 0) {
        throw new GitHardeningError(
          `Refusing repo-local submodule gitdir override "submodule.${entry.subsection}.gitdir" in "${normalized}"`,
        );
      }
      if (OWN_SUBMODULE_SETTINGS.has(entry.key)) {
        findings.submodules.add(assertNeutralizableSubsection(entry.subsection, 'submodule', normalized));
      }
    } else if (isObjectFormat(entry)) {
      if (entry.value.trim().toLowerCase() === 'sha256') {
        findings.objectFormatSha256 = true;
      }
    } else if (entry.section === 'extensions' && entry.subsection === undefined && entry.key === 'submodulepathconfig') {
      const trimmedVal = entry.value.trim();
      if (trimmedVal.length > 0 && !/^(?:false|no|off|0)$/i.test(trimmedVal)) {
        throw new GitHardeningError(
          `Refusing repo-local submodule path config extension "extensions.submodulePathConfig" in "${normalized}"`,
        );
      }
    } else if (entry.section === 'gpg') {
      if (entry.key === 'program') {
        if (entry.subsection !== undefined) {
          findings.gpgFormats.add(assertNeutralizableSubsection(entry.subsection, 'gpg', normalized));
        } else {
          findings.gpgProgram = true;
        }
      } else if (entry.key === 'defaultkeycommand' && entry.subsection !== undefined) {
        findings.gpgDefaultKeyCommands.add(assertNeutralizableSubsection(entry.subsection, 'gpg', normalized));
      }
    } else if (entry.section === 'remote' && entry.subsection !== undefined) {
      if (entry.key === 'proxy') {
        findings.remoteProxies.add(assertNeutralizableSubsection(entry.subsection, 'remote', normalized));
      } else if (entry.key === 'receivepack') {
        findings.remoteReceivePacks.add(assertNeutralizableSubsection(entry.subsection, 'remote', normalized));
      } else if (entry.key === 'uploadpack') {
        findings.remoteUploadPacks.add(assertNeutralizableSubsection(entry.subsection, 'remote', normalized));
      } else if (entry.key === 'vcs') {
        findings.remoteVcs.add(assertNeutralizableSubsection(entry.subsection, 'remote', normalized));
      } else if (entry.key === 'mirror') {
        const sub = assertNeutralizableSubsection(entry.subsection, 'remote', normalized);
        findings.remoteMirrors.add(sub);
        const trimmedVal = entry.value.trim();
        if (trimmedVal.length > 0 && !/^(?:false|no|off|0)$/i.test(trimmedVal)) {
          throw new GitHardeningError(
            `Refusing repo-local "remote.${sub}.mirror" override in "${normalized}"`,
          );
        }
      } else if (entry.key === 'push' && entry.value.trim().length > 0) {
        const sub = assertNeutralizableSubsection(entry.subsection, 'remote', normalized);
        throw new GitHardeningError(
          `Refusing repo-local "remote.${sub}.push" refspec override in "${normalized}"`,
        );
      } else if (entry.key === 'promisor') {
        const sub = assertNeutralizableSubsection(entry.subsection, 'remote', normalized);
        findings.remotePromisors.add(sub);
        const trimmedVal = entry.value.trim();
        if (trimmedVal.length > 0 && !/^(?:false|no|off|0)$/i.test(trimmedVal)) {
          throw new GitHardeningError(
            `Refusing repo-local promisor remote "remote.${sub}.promisor" in "${normalized}"`,
          );
        }
      } else if (entry.key === 'partialclonefilter') {
        const sub = assertNeutralizableSubsection(entry.subsection, 'remote', normalized);
        findings.remotePartialCloneFilters.add(sub);
        if (entry.value.trim().length > 0) {
          throw new GitHardeningError(
            `Refusing repo-local partial-clone filter "remote.${sub}.partialclonefilter" in "${normalized}"`,
          );
        }
      }
    } else if (entry.section === 'protocol' && entry.key === 'allow') {
      const trimmedVal = entry.value.trim();
      if (entry.subsection !== undefined) {
        const sub = assertNeutralizableSubsection(entry.subsection, 'protocol', normalized);
        findings.protocolAllows.add(sub);
        if (sub.toLowerCase() !== sub) {
          findings.protocolAllows.add(sub.toLowerCase());
        }
        if (trimmedVal.length > 0 && trimmedVal.toLowerCase() !== 'never') {
          throw new GitHardeningError(
            `Refusing repo-local protocol override "protocol.${sub}.allow" in "${normalized}"`,
          );
        }
      } else if (trimmedVal.length > 0 && trimmedVal.toLowerCase() !== 'never') {
        throw new GitHardeningError(
          `Refusing repo-local protocol override "protocol.allow" in "${normalized}"`,
        );
      }
    } else if (entry.section === 'extensions' && entry.subsection === undefined && entry.key === 'partialclone') {
      if (entry.value.trim().length > 0) {
        throw new GitHardeningError(
          `Refusing repo-local partial-clone extension "extensions.partialClone" in "${normalized}"`,
        );
      }
    } else if (entry.section === 'http') {
      if (
        entry.key === 'curloptresolve'
        || (FORBIDDEN_HTTP_TLS_OVERRIDE_KEYS.has(entry.key) && entry.value.trim().length > 0)
      ) {
        throw new GitHardeningError(
          `Refusing repo-local HTTP TLS/network override "http${entry.subsection !== undefined ? `.${entry.subsection}` : ''}.${entry.key}" in "${normalized}"`,
        );
      }
      if (entry.subsection !== undefined) {
        if (entry.key === 'proxy') {
          findings.httpProxies.add(assertNeutralizableSubsection(entry.subsection, 'http', normalized));
        } else if (entry.key === 'sslverify') {
          findings.httpSslVerifies.add(assertNeutralizableSubsection(entry.subsection, 'http', normalized));
        } else if (entry.key === 'cookiefile') {
          findings.httpCookieFiles.add(assertNeutralizableSubsection(entry.subsection, 'http', normalized));
        } else if (entry.key === 'extraheader') {
          findings.httpExtraHeaders.add(assertNeutralizableSubsection(entry.subsection, 'http', normalized));
        } else if (entry.key === 'followredirects') {
          findings.httpFollowRedirects.add(assertNeutralizableSubsection(entry.subsection, 'http', normalized));
        }
      }
    } else if (entry.section === 'pager') {
      if (entry.subsection !== undefined || !/^[a-z0-9-]+$/i.test(entry.key)) {
        throw new GitHardeningError(
          `Refusing non-neutralizable repo-local pager override in "${normalized}"`,
        );
      }
      findings.pagerCommands.add(entry.key.toLowerCase());
    } else if ((entry.section === 'include' || entry.section === 'includeif') && entry.key === 'path' && entry.value) {
      const target = resolveIncludePath(normalized, entry.value);
      if (target !== null) {
        inspectConfigFileRecursive(target, depth + 1, visited, findings);
      }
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
}

export interface BuildHardenedGitArgsOptions {
  /** For a run that reaches a remote over HTTPS. */
  readonly allowHttpsProtocol?: boolean | undefined;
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
 * pointers) is unreadable, symlinked, non-regular, larger than the memory there is, or malformed.
 */
export function buildHardenedGitArgs(
  repoRoot: string | undefined,
  args: readonly string[],
  { allowHttpsProtocol = false, onRepository, submodules }: BuildHardenedGitArgsOptions = {},
): string[] {
  const hardenedFlags: string[] = [
    ...STATIC_HARDENED_GIT_FLAGS,
    ...withoutPersonalHooks(),
    ...(allowHttpsProtocol ? ['-c', 'protocol.https.allow=always'] : []),
  ];

  if (repoRoot !== undefined) {
    const layout = discoverRepoLayout(repoRoot);
    const findings: ConfigNeutralizationFindings = {
      filters: new Set<string>(),
      diffTextconvs: new Set<string>(),
      diffCommands: new Set<string>(),
      difftoolCommands: new Set<string>(),
      mergeDrivers: new Set<string>(),
      mergetoolCommands: new Set<string>(),
      branchMergeOptions: new Set<string>(),
      submodules: new Set<string>(),
      gpgFormats: new Set<string>(),
      gpgDefaultKeyCommands: new Set<string>(),
      hooks: new Set<string>(),
      credentialHelpers: new Set<string>(),
      remoteProxies: new Set<string>(),
      remoteReceivePacks: new Set<string>(),
      remoteUploadPacks: new Set<string>(),
      remoteVcs: new Set<string>(),
      remoteMirrors: new Set<string>(),
      remotePromisors: new Set<string>(),
      remotePartialCloneFilters: new Set<string>(),
      protocolAllows: new Set<string>(),
      httpProxies: new Set<string>(),
      httpSslVerifies: new Set<string>(),
      httpCookieFiles: new Set<string>(),
      httpExtraHeaders: new Set<string>(),
      httpFollowRedirects: new Set<string>(),
      pagerCommands: new Set<string>(),
      ownFolders: new Set<string>(),
      ignoreLists: new Set<string>(),
      lfsPrograms: false,
      diffExternal: false,
      gpgProgram: false,
      objectFormatSha256: false,
    };
    const visited = new Set<string>();
    const { worktreeRoot, gitDir, commonDir } = layout;
    const opened = worktreeRoot !== undefined && gitDir !== undefined ? { worktreeRoot, gitDir, commonDir } : undefined;
    const openedDirs = [gitDir, commonDir].flatMap((dir) => (dir === undefined ? [] : [resolve(dir)]));
    for (const cfg of layout.configFiles) {
      inspectConfigFileRecursive(cfg, 0, visited, findings, openedDirs.includes(dirname(resolve(cfg))) ? { opened } : undefined);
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
        for (const cfg of subConfigs) {
          inspectConfigFileRecursive(cfg, 0, visited, findings, subConfigOpts);
        }
      }
      for (const cfg of others) {
        inspectConfigFileRecursive(cfg, 0, visited, findings, { ...subConfigOpts, isNotInPlace: true });
      }
    }

    for (const name of [...findings.submodules].sort()) {
      hardenedFlags.push(
        '-c', `submodule.${name}.ignore=all`,
        '-c', `submodule.${name}.update=none`,
        '-c', `submodule.${name}.fetchRecurseSubmodules=no`,
      );
    }
    for (const name of [...findings.branchMergeOptions].sort()) {
      hardenedFlags.push('-c', `branch.${name}.mergeOptions=`);
    }
    for (const name of [...findings.filters].sort()) {
      hardenedFlags.push(
        '-c', `filter.${name}.smudge=`,
        '-c', `filter.${name}.clean=`,
        '-c', `filter.${name}.process=`,
        '-c', `filter.${name}.required=false`,
      );
    }
    for (const name of [...findings.hooks].sort()) hardenedFlags.push(...withoutHook(name));
    for (const name of [...findings.credentialHelpers].sort()) {
      hardenedFlags.push('-c', `credential.${name}.helper=`);
    }
    for (const name of [...findings.diffTextconvs].sort()) {
      hardenedFlags.push('-c', `diff.${name}.textconv=`);
    }
    for (const name of [...findings.diffCommands].sort()) {
      hardenedFlags.push('-c', `diff.${name}.command=`);
    }
    for (const name of [...findings.difftoolCommands].sort()) {
      hardenedFlags.push('-c', `difftool.${name}.cmd=`);
    }
    if (findings.diffExternal) {
      hardenedFlags.push('-c', 'diff.external=false');
    }
    for (const name of [...findings.mergeDrivers].sort()) {
      hardenedFlags.push('-c', `merge.${name}.driver=`);
    }
    for (const name of [...findings.mergetoolCommands].sort()) {
      hardenedFlags.push('-c', `mergetool.${name}.cmd=`);
    }
    if (findings.gpgProgram) {
      hardenedFlags.push('-c', 'gpg.program=false');
    }
    for (const name of [...findings.gpgFormats].sort()) {
      hardenedFlags.push('-c', `gpg.${name}.program=false`);
    }
    for (const name of [...findings.gpgDefaultKeyCommands].sort()) {
      hardenedFlags.push('-c', `gpg.${name}.defaultKeyCommand=`);
    }
    for (const name of [...findings.remoteProxies].sort()) {
      hardenedFlags.push('-c', `remote.${name}.proxy=`);
    }
    for (const name of [...findings.remoteReceivePacks].sort()) {
      hardenedFlags.push('-c', `remote.${name}.receivepack=`);
    }
    for (const name of [...findings.remoteUploadPacks].sort()) {
      hardenedFlags.push('-c', `remote.${name}.uploadpack=`);
    }
    for (const name of [...findings.remoteVcs].sort()) {
      hardenedFlags.push('-c', `remote.${name}.vcs=`);
    }
    for (const name of [...findings.remoteMirrors].sort()) {
      hardenedFlags.push('-c', `remote.${name}.mirror=false`);
    }
    for (const name of [...findings.remotePromisors].sort()) {
      hardenedFlags.push('-c', `remote.${name}.promisor=false`);
    }
    for (const name of [...findings.remotePartialCloneFilters].sort()) {
      hardenedFlags.push('-c', `remote.${name}.partialclonefilter=`);
    }
    for (const name of [...findings.protocolAllows].sort()) {
      hardenedFlags.push('-c', `protocol.${name}.allow=never`);
    }
    for (const name of [...findings.httpProxies].sort()) {
      hardenedFlags.push('-c', `http.${name}.proxy=`);
    }
    for (const name of [...findings.httpSslVerifies].sort()) {
      hardenedFlags.push('-c', `http.${name}.sslVerify=true`);
    }
    for (const name of [...findings.httpCookieFiles].sort()) {
      hardenedFlags.push('-c', `http.${name}.cookieFile=`);
    }
    for (const name of [...findings.httpExtraHeaders].sort()) {
      hardenedFlags.push('-c', `http.${name}.extraHeader=`);
    }
    for (const name of [...findings.httpFollowRedirects].sort()) {
      hardenedFlags.push('-c', `http.${name}.followRedirects=false`);
    }
    for (const cmd of [...findings.pagerCommands].sort()) {
      hardenedFlags.push('-c', `pager.${cmd}=false`);
    }
    onRepository?.({
      layout, repoFilters: [...findings.filters], repoLfsPrograms: findings.lfsPrograms, files: [...visited, ...findings.ignoreLists],
    });
  }

  return [...hardenedFlags, ...args];
}
