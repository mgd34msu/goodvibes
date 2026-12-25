import { accessSync, closeSync, constants as fsConstants, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import { isOwnWorktreeSetting, withoutPersonalHooks } from '@goodvibes/sandbox';

const MAX_GIT_CONFIG_BYTES = 512 * 1024;
const MAX_GITFILE_BYTES = 8 * 1024;
const MAX_HEAD_PROBE_BYTES = 255;
const MAX_GIT_INDEX_BYTES = 64 * 1024 * 1024;
const MAX_INCLUDE_DEPTH = 8;
const MAX_INCLUDE_FILES = 128;
const MAX_SYMLINK_HOPS = 40;
const MAX_SUBMODULE_SCAN_DEPTH = 16;
const MAX_SUBMODULE_SCAN_DIRS = 512;
const MAX_SUBMODULE_NEST_DEPTH = 4;
const SKIP_MODULE_INTERNAL_DIRS: ReadonlySet<string> = new Set([
  'objects',
  'refs',
  'reftable',
  'logs',
  'hooks',
  'info',
  'branches',
]);

const KNOWN_GIT_HOOK_EVENTS: ReadonlySet<string> = new Set([
  'applypatch-msg',
  'pre-applypatch',
  'post-applypatch',
  'pre-commit',
  'pre-merge-commit',
  'prepare-commit-msg',
  'commit-msg',
  'post-commit',
  'pre-rebase',
  'post-checkout',
  'post-merge',
  'pre-push',
  'pre-receive',
  'update',
  'proc-receive',
  'post-receive',
  'post-update',
  'reference-transaction',
  'push-to-checkout',
  'pre-auto-gc',
  'post-rewrite',
  'sendemail-validate',
  'fsmonitor-watchman',
  'p4-changelist',
  'p4-prepare-changelist',
  'p4-post-changelist',
  'p4-pre-submit',
  'post-index-change',
]);

const UTF8_STRICT_DECODER = new TextDecoder('utf-8', { fatal: true });

export class ForgeGitHardeningError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ForgeGitHardeningError';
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
  readonly allowHttpsProtocol?: boolean | undefined;
}

export function buildHardenedGitEnv(
  baseEnv?: Readonly<Record<string, string | undefined>>,
  options?: BuildHardenedGitEnvOptions,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (baseEnv) {
    for (const [k, v] of Object.entries(baseEnv)) {
      if (v === undefined) continue;
      if (isDangerousGitEnvKey(k)) continue;
      out[k] = v;
    }
  }
  out['GIT_TERMINAL_PROMPT'] = '0';
  out['GIT_CONFIG_NOSYSTEM'] = '1';
  out['GIT_ASKPASS'] = 'true';
  out['GIT_ALLOW_PROTOCOL'] = options?.allowHttpsProtocol === true ? 'https' : '';
  out['GIT_NO_LAZY_FETCH'] = '1';
  return out;
}

interface ParsedConfigEntry {
  readonly section: string;
  readonly subsection: string | undefined;
  readonly key: string;
  readonly value: string;
}

function readBoundedRegularTextFile(
  filePath: string,
  maxBytes: number,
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
    throw new ForgeGitHardeningError(`Failed to inspect ${label} at "${filePath}": ${err instanceof Error ? err.message : String(err)}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ForgeGitHardeningError(`Refusing non-regular ${label} at "${filePath}"`);
  }
  if (st.size > maxBytes) {
    throw new ForgeGitHardeningError(`${label} at "${filePath}" exceeds maximum safe size (${st.size} > ${maxBytes} bytes)`);
  }
  let buf: Buffer;
  try {
    buf = readFileSync(filePath);
  } catch (err) {
    throw new ForgeGitHardeningError(`Failed to read ${label} at "${filePath}": ${err instanceof Error ? err.message : String(err)}`);
  }
  if (buf.byteLength > maxBytes) {
    throw new ForgeGitHardeningError(`${label} at "${filePath}" exceeds maximum safe size (${buf.byteLength} > ${maxBytes} bytes)`);
  }
  if (buf.includes(0)) {
    throw new ForgeGitHardeningError(`Malformed ${label} at "${filePath}": contains NUL byte`);
  }
  try {
    return UTF8_STRICT_DECODER.decode(buf);
  } catch {
    throw new ForgeGitHardeningError(`Malformed ${label} at "${filePath}": invalid UTF-8`);
  }
}

function assertExistingRealDir(dirPath: string, label: string): void {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(dirPath);
  } catch (err) {
    throw new ForgeGitHardeningError(`Failed to inspect ${label} at "${dirPath}": ${err instanceof Error ? err.message : String(err)}`);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ForgeGitHardeningError(`Refusing non-directory ${label} at "${dirPath}"`);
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
    throw new ForgeGitHardeningError(
      `Failed to inspect HEAD at "${headPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (st.isSymbolicLink()) {
    throw new ForgeGitHardeningError(`Refusing git directory with symlinked HEAD at "${dirPath}"`);
  }
  if (st.isDirectory()) {
    return 'invalid';
  }
  if (!st.isFile()) {
    throw new ForgeGitHardeningError(`Refusing non-regular HEAD file at "${headPath}"`);
  }
  if (st.size === 0) {
    return 'invalid';
  }
  if (st.size > MAX_GITFILE_BYTES) {
    throw new ForgeGitHardeningError(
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
    throw new ForgeGitHardeningError(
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
    throw new ForgeGitHardeningError(`Refusing malformed ${label}: "${rawPath}"`);
  }
  if (options.allowHomePrefix && /%\(/.test(rawPath)) {
    throw new ForgeGitHardeningError(`Refusing interpolated ${label}: "${rawPath}"`);
  }
  if (process.platform !== 'win32' && rawPath.includes('\\')) {
    throw new ForgeGitHardeningError(`Refusing backslash in POSIX ${label}: "${rawPath}"`);
  }

  let cur: string;
  let remainingRaw: string;
  let isRelativePath = false;

  if (options.allowHomePrefix && rawPath.startsWith('~')) {
    if (rawPath.startsWith('~/')) {
      const home = homedir();
      if (!home || !isAbsolute(home)) {
        throw new ForgeGitHardeningError(`Refusing ${label} "${rawPath}": unable to resolve home directory`);
      }
      try {
        cur = realpathSync(home);
      } catch (err) {
        throw new ForgeGitHardeningError(
          `Refusing ${label} "${rawPath}": unable to canonicalize home directory: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      remainingRaw = rawPath.slice(2);
    } else {
      throw new ForgeGitHardeningError(`Refusing unverifiable tilde-expanded ${label} "${rawPath}"`);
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
      throw new ForgeGitHardeningError(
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
      throw new ForgeGitHardeningError(
        `Failed to inspect ${label} segment "${candidate}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (st.isSymbolicLink()) {
      const isLeaf = queue.length === 0;
      if (isLeaf && options.rejectSymlinkLeaf) {
        throw new ForgeGitHardeningError(`Refusing symlinked ${label} at "${candidate}"`);
      }
      if (isRelativePath || hadDotDotInRaw || queue.includes('..')) {
        throw new ForgeGitHardeningError(
          `Refusing symlinked path traversal in ${label} "${rawPath}" at "${candidate}"`,
        );
      }
      symlinkHops += 1;
      if (symlinkHops > MAX_SYMLINK_HOPS) {
        throw new ForgeGitHardeningError(`Symlink loop detected while resolving ${label} "${rawPath}"`);
      }
      let linkTarget: string;
      try {
        linkTarget = readlinkSync(candidate);
      } catch (err) {
        throw new ForgeGitHardeningError(
          `Failed to read symlink in ${label} at "${candidate}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!linkTarget || /[\x00-\x1f\x7f]/.test(linkTarget)) {
        throw new ForgeGitHardeningError(`Malformed symlink target in ${label} at "${candidate}"`);
      }
      if (process.platform !== 'win32' && linkTarget.includes('\\')) {
        throw new ForgeGitHardeningError(`Refusing backslash in POSIX symlink target for ${label} at "${candidate}"`);
      }
      const targetSegs = (isAbsolute(linkTarget) ? linkTarget.slice((parse(linkTarget).root || '/').length) : linkTarget)
        .split(pathSepRe)
        .filter((s) => s.length > 0 && s !== '.');
      if (targetSegs.includes('..')) {
        throw new ForgeGitHardeningError(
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

function parseStrictGitPointerPath(
  content: string,
  prefix: string | undefined,
  label: string,
  filePath: string,
): string {
  const line = content.replace(/\r?\n$/, '');
  let rawTarget: string;
  if (prefix !== undefined) {
    if (!line.startsWith(prefix)) {
      throw new ForgeGitHardeningError(`Malformed ${label} at "${filePath}": missing "${prefix}" directive`);
    }
    rawTarget = line.slice(prefix.length);
  } else {
    rawTarget = line;
  }
  if (!rawTarget) {
    throw new ForgeGitHardeningError(`Malformed ${label} at "${filePath}": empty path`);
  }
  if (/^\s|\s$/.test(rawTarget) || /[\x00-\x1f\x7f]/.test(rawTarget)) {
    throw new ForgeGitHardeningError(
      `Refusing ${label} at "${filePath}" with leading/trailing whitespace or control characters`,
    );
  }
  if (process.platform !== 'win32' && rawTarget.includes('\\')) {
    throw new ForgeGitHardeningError(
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
    allowMissingLeaf: false,
    rejectSymlinkLeaf: true,
  });
  if (commonDir === null) {
    throw new ForgeGitHardeningError(`Missing commondir target "${commonRel}" in "${gitDir}"`);
  }
  assertExistingRealDir(commonDir, 'commondir target');
  return commonDir;
}

interface ModuleScanBudget {
  visitedDirs: number;
  commondirDepth: number;
  readonly activeGitDirs: Set<string>;
  readonly completedModulesRoots: Set<string>;
}

function createModuleScanBudget(): ModuleScanBudget {
  return {
    visitedDirs: 0,
    commondirDepth: 0,
    activeGitDirs: new Set<string>(),
    completedModulesRoots: new Set<string>(),
  };
}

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
  budget: ModuleScanBudget,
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
    throw new ForgeGitHardeningError(
      `Failed to inspect submodule modules directory at "${modulesRoot}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw new ForgeGitHardeningError(`Refusing non-directory submodule modules entry at "${modulesRoot}"`);
  }

  const realModulesRoot = canonicalizeDirForCycleCheck(modulesRoot);
  if (budget.completedModulesRoots.has(realModulesRoot)) {
    return;
  }

  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_SUBMODULE_SCAN_DEPTH) {
      throw new ForgeGitHardeningError(
        `Submodule modules directory nesting exceeded limit (${MAX_SUBMODULE_SCAN_DEPTH}) at "${dir}"`,
      );
    }
    budget.visitedDirs += 1;
    if (budget.visitedDirs > MAX_SUBMODULE_SCAN_DIRS) {
      throw new ForgeGitHardeningError(
        `Submodule modules directory scan exceeded limit (${MAX_SUBMODULE_SCAN_DIRS}) at "${modulesRoot}"`,
      );
    }
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (err) {
      throw new ForgeGitHardeningError(
        `Failed to read submodule modules directory "${dir}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    for (const name of names) {
      const full = join(dir, name);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(full);
      } catch (err) {
        throw new ForgeGitHardeningError(
          `Failed to inspect submodule modules entry "${full}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (st.isSymbolicLink()) {
        throw new ForgeGitHardeningError(`Refusing symlink inside submodule modules directory at "${full}"`);
      }
      if (name === 'commondir' && st.isFile()) {
        collectGitDirConfigFiles(dir, out, out, budget);
      } else if ((name === 'config' || name === 'config.worktree') && st.isFile()) {
        out.add(full);
      } else if (st.isDirectory() && !SKIP_MODULE_INTERNAL_DIRS.has(name)) {
        walk(full, depth + 1);
      }
    }
  };

  walk(modulesRoot, 0);
  budget.completedModulesRoots.add(realModulesRoot);
}

function collectGitDirConfigFiles(
  gitDir: string,
  out: Set<string>,
  outModuleConfigs?: Set<string>,
  scanBudget?: ModuleScanBudget,
): void {
  const budget = scanBudget ?? createModuleScanBudget();
  const realGitDir = canonicalizeDirForCycleCheck(gitDir);
  if (budget.activeGitDirs.has(realGitDir)) {
    throw new ForgeGitHardeningError(`Cyclic git commondir reference detected at "${realGitDir}"`);
  }
  if (budget.commondirDepth > MAX_SUBMODULE_SCAN_DEPTH) {
    throw new ForgeGitHardeningError(
      `Git commondir nesting exceeded limit (${MAX_SUBMODULE_SCAN_DEPTH}) at "${realGitDir}"`,
    );
  }
  const moduleOut = outModuleConfigs ?? out;
  out.add(join(gitDir, 'config'));
  out.add(join(gitDir, 'config.worktree'));

  budget.activeGitDirs.add(realGitDir);
  budget.commondirDepth += 1;
  try {
    const commonDir = resolveGitCommonDir(gitDir);
    if (commonDir !== null) {
      collectGitDirConfigFiles(commonDir, out, moduleOut, budget);
    }
    collectModulesDirConfigFiles(gitDir, moduleOut, budget);
  } finally {
    budget.commondirDepth -= 1;
    budget.activeGitDirs.delete(realGitDir);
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
      throw new ForgeGitHardeningError(
        `Refusing git directory with symlinked HEAD/objects/refs/reftable at "${dirPath}"`,
      );
    }
  }
  if (headKind === 'symlink' && (objectsPresent || anyRefStorePresent)) {
    throw new ForgeGitHardeningError(
      `Refusing git directory with symlinked HEAD at "${dirPath}"`,
    );
  }
  // Match C Git's `setup.c:is_git_directory()` strictly:
  // 1. Both `<commonDir>/objects` AND `<commonDir>/refs` must exist and pass `access(..., X_OK)`
  //    (real Git reftable repos always maintain a searchable stub `refs/` directory; never treat
  //    `reftable/` alone without `refs/` as a valid Git directory).
  // 2. Both `dirPath` and `commonDir` must be searchable (`X_OK`).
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
  readonly submoduleConfigFiles: readonly string[];
  readonly gitDir?: string | undefined;
  readonly commonDir?: string | undefined;
  readonly worktreeRoot?: string | undefined;
}

export function discoverRepoLayout(repoRoot: string): DiscoveredRepoLayout {
  let startDir = resolve(repoRoot);
  try {
    startDir = realpathSync(startDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw new ForgeGitHardeningError(`Failed to canonicalize repo root "${repoRoot}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const collected = new Set<string>();
  const submoduleCollected = new Set<string>();
  const scanBudget = createModuleScanBudget();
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
        throw new ForgeGitHardeningError(`Failed to inspect .git at "${dotGit}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (st !== null) {
      if (st.isSymbolicLink()) {
        throw new ForgeGitHardeningError(`Refusing symlinked .git entry at "${dotGit}"`);
      }
      if (st.isDirectory()) {
        collectGitDirConfigFiles(dotGit, collected, submoduleCollected, scanBudget);
        if (isValidGitDirectory(dotGit)) {
          const commonDir = resolveGitCommonDir(dotGit) ?? undefined;
          return {
            configFiles: [...collected],
            submoduleConfigFiles: [...submoduleCollected],
            gitDir: dotGit,
            ...(commonDir !== undefined ? { commonDir } : {}),
            worktreeRoot: cur,
          };
        }
      } else if (st.isFile()) {
        const content = readBoundedRegularTextFile(dotGit, MAX_GITFILE_BYTES, '.git file', false);
        if (content === null) {
          throw new ForgeGitHardeningError(`Unreadable .git file at "${dotGit}"`);
        }
        const rawTarget = parseStrictGitPointerPath(content, 'gitdir: ', '.git file', dotGit);
        const gitDir = resolvePathPosixStrict(cur, rawTarget, 'gitdir target', {
          allowMissingLeaf: false,
          rejectSymlinkLeaf: true,
        });
        if (gitDir === null) {
          throw new ForgeGitHardeningError(`Missing gitdir target "${rawTarget}" in "${dotGit}"`);
        }
        assertExistingRealDir(gitDir, 'gitdir target');
        const commonDir = resolveGitCommonDir(gitDir) ?? undefined;
        collectGitDirConfigFiles(gitDir, collected, submoduleCollected, scanBudget);
        return {
          configFiles: [...collected],
          submoduleConfigFiles: [...submoduleCollected],
          gitDir,
          ...(commonDir !== undefined ? { commonDir } : {}),
          worktreeRoot: cur,
        };
      } else {
        throw new ForgeGitHardeningError(`Refusing unsupported .git file type at "${dotGit}"`);
      }
    }

    const bareCheck = inspectGitDirectoryStructure(cur);
    if (bareCheck.hasRepoMarkers) {
      collectGitDirConfigFiles(cur, collected, submoduleCollected, scanBudget);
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
    submoduleConfigFiles: [...submoduleCollected],
    ...(bareGitDir !== undefined ? { gitDir: bareGitDir } : {}),
    ...(bareCommonDir !== undefined ? { commonDir: bareCommonDir } : {}),
  };
}

function extractGitlinkPathsFromIndex(indexPath: string, hashSize: 20 | 32): readonly string[] {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(indexPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return [];
    }
    throw new ForgeGitHardeningError(
      `Failed to inspect git index at "${indexPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ForgeGitHardeningError(`Refusing non-regular git index at "${indexPath}"`);
  }
  if (st.size < 12) {
    return [];
  }
  if (st.size > MAX_GIT_INDEX_BYTES) {
    throw new ForgeGitHardeningError(
      `Git index at "${indexPath}" exceeds maximum safe size (${st.size} > ${MAX_GIT_INDEX_BYTES} bytes)`,
    );
  }
  let buf: Buffer;
  try {
    buf = readFileSync(indexPath);
  } catch (err) {
    throw new ForgeGitHardeningError(
      `Failed to read git index at "${indexPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (buf.length < 12 || buf[0] !== 0x44 || buf[1] !== 0x49 || buf[2] !== 0x52 || buf[3] !== 0x43) {
    return [];
  }
  const version = buf.readUInt32BE(4);
  if (version !== 2 && version !== 3 && version !== 4) {
    return [];
  }
  const count = buf.readUInt32BE(8);
  let offset = 12;
  let prevPath = '';
  const gitlinks: string[] = [];
  for (let i = 0; i < count; i += 1) {
    if (offset + 42 + hashSize > buf.length) break;
    const mode = buf.readUInt32BE(offset + 24);
    const flags = buf.readUInt16BE(offset + 40 + hashSize);
    let pos = offset + 42 + hashSize;
    if (version >= 3 && (flags & 0x4000) !== 0) {
      pos += 2;
      if (pos > buf.length) break;
    }
    let entryPath: string;
    if (version === 4) {
      if (pos >= buf.length) break;
      let c = buf[pos++]!;
      let strip = c & 0x7f;
      while ((c & 0x80) !== 0) {
        if (pos >= buf.length) break;
        c = buf[pos++]!;
        strip = ((strip + 1) << 7) | (c & 0x7f);
      }
      const nul = buf.indexOf(0, pos);
      if (nul < 0) break;
      const suffix = buf.subarray(pos, nul).toString('utf8');
      entryPath = prevPath.slice(0, Math.max(0, prevPath.length - strip)) + suffix;
      prevPath = entryPath;
      offset = nul + 1;
    } else {
      const nul = buf.indexOf(0, pos);
      if (nul < 0) break;
      entryPath = buf.subarray(pos, nul).toString('utf8');
      const rawLen = nul - offset;
      offset += (rawLen + 8) & ~7;
    }
    if (mode === 0o160000 && entryPath) {
      gitlinks.push(entryPath);
    }
  }
  return gitlinks;
}

function assertSafeSubmoduleRelPath(rawPath: string, sourceLabel: string): string {
  if (
    !rawPath
    || /[\x00-\x1f\x7f]/.test(rawPath)
    || isAbsolute(rawPath)
    || (process.platform !== 'win32' && rawPath.includes('\\'))
  ) {
    throw new ForgeGitHardeningError(`Refusing unsafe submodule path "${rawPath}" from ${sourceLabel}`);
  }
  const segs = rawPath.split('/');
  for (const seg of segs) {
    if (seg === '..' || seg === '.git') {
      throw new ForgeGitHardeningError(`Refusing unsafe submodule path "${rawPath}" from ${sourceLabel}`);
    }
  }
  return rawPath;
}

function collectWorktreeSubmodules(
  worktreeRoot: string,
  gitDir: string,
  outConfigs: Set<string>,
  outSubmoduleNames: Set<string>,
  hashSize: 20 | 32,
  nestDepth: number,
  visitedWorktrees: Set<string>,
): void {
  if (nestDepth > MAX_SUBMODULE_NEST_DEPTH) {
    throw new ForgeGitHardeningError(
      `Submodule nesting exceeded limit (${MAX_SUBMODULE_NEST_DEPTH}) at "${worktreeRoot}"`,
    );
  }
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
  const gitmodulesContent = readBoundedRegularTextFile(
    gitmodulesPath,
    MAX_GIT_CONFIG_BYTES,
    '.gitmodules',
    true,
  );
  if (gitmodulesContent !== null) {
    const entries = parseGitConfigStrict(gitmodulesContent, gitmodulesPath);
    for (const entry of entries) {
      if (entry.section === 'submodule' && entry.subsection !== undefined) {
        outSubmoduleNames.add(assertNeutralizableSubsection(entry.subsection, 'submodule', gitmodulesPath));
        if (entry.key === 'path' && entry.value.trim().length > 0) {
          candidatePaths.add(assertSafeSubmoduleRelPath(entry.value.trim(), gitmodulesPath));
        }
      }
    }
  }

  for (const gitlinkPath of extractGitlinkPathsFromIndex(join(gitDir, 'index'), hashSize)) {
    candidatePaths.add(assertSafeSubmoduleRelPath(gitlinkPath, join(gitDir, 'index')));
  }

  for (const relSubPath of candidatePaths) {
    const subDir = resolvePathPosixStrict(realWorktree, relSubPath, 'submodule worktree path', {
      allowMissingLeaf: true,
      rejectSymlinkLeaf: true,
    });
    if (subDir === null) continue;

    const subDotGit = join(subDir, '.git');
    let subSt: ReturnType<typeof lstatSync> | null = null;
    try {
      subSt = lstatSync(subDotGit);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw new ForgeGitHardeningError(
          `Failed to inspect submodule .git at "${subDotGit}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (subSt === null) continue;
    if (subSt.isSymbolicLink()) {
      throw new ForgeGitHardeningError(`Refusing symlinked submodule .git entry at "${subDotGit}"`);
    }
    if (subSt.isDirectory()) {
      collectGitDirConfigFiles(subDotGit, outConfigs);
      collectWorktreeSubmodules(
        subDir,
        subDotGit,
        outConfigs,
        outSubmoduleNames,
        hashSize,
        nestDepth + 1,
        visitedWorktrees,
      );
    } else if (subSt.isFile()) {
      const content = readBoundedRegularTextFile(subDotGit, MAX_GITFILE_BYTES, 'submodule .git file', false);
      if (content === null) {
        throw new ForgeGitHardeningError(`Unreadable submodule .git file at "${subDotGit}"`);
      }
      const rawTarget = parseStrictGitPointerPath(content, 'gitdir: ', 'submodule .git file', subDotGit);
      const subGitDir = resolvePathPosixStrict(subDir, rawTarget, 'submodule gitdir target', {
        allowMissingLeaf: false,
        rejectSymlinkLeaf: true,
      });
      if (subGitDir === null) {
        throw new ForgeGitHardeningError(`Missing submodule gitdir target "${rawTarget}" in "${subDotGit}"`);
      }
      assertExistingRealDir(subGitDir, 'submodule gitdir target');
      collectGitDirConfigFiles(subGitDir, outConfigs);
      collectWorktreeSubmodules(
        subDir,
        subGitDir,
        outConfigs,
        outSubmoduleNames,
        hashSize,
        nestDepth + 1,
        visitedWorktrees,
      );
    } else {
      throw new ForgeGitHardeningError(`Refusing unsupported submodule .git file type at "${subDotGit}"`);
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
        throw new ForgeGitHardeningError(`Malformed section header in "${filePath}": empty section name`);
      }
      if (pos >= len) {
        throw new ForgeGitHardeningError(`Malformed section header in "${filePath}": unexpected EOF`);
      }

      const delim = text[pos]!;
      if (delim === ']') {
        pos += 1;
        currentSection = section;
        currentSubsection = undefined;
      } else if (delim === '.') {
        pos += 1;
        const subStart = pos;
        while (pos < len && text[pos] !== ']' && text[pos] !== '\n' && text[pos] !== '[' && text[pos] !== '"') {
          pos += 1;
        }
        if (pos >= len || text[pos] !== ']') {
          throw new ForgeGitHardeningError(`Malformed legacy section header in "${filePath}"`);
        }
        const sub = text.slice(subStart, pos).toLowerCase();
        if (!sub) {
          throw new ForgeGitHardeningError(`Malformed legacy section header in "${filePath}": empty subsection`);
        }
        pos += 1;
        currentSection = section;
        currentSubsection = sub;
      } else if (delim === ' ' || delim === '\t' || delim === '\r') {
        skipHorizWs();
        if (pos >= len || text[pos] !== '"') {
          throw new ForgeGitHardeningError(`Malformed section header in "${filePath}": expected quoted subsection`);
        }
        pos += 1;
        let sub = '';
        let closed = false;
        while (pos < len) {
          const c = text[pos]!;
          if (c === '\n') {
            throw new ForgeGitHardeningError(`Malformed section header in "${filePath}": unclosed subsection quote`);
          }
          if (c === '"') {
            pos += 1;
            closed = true;
            break;
          }
          if (c === '\\') {
            pos += 1;
            if (pos >= len || text[pos] === '\n') {
              throw new ForgeGitHardeningError(`Malformed section header in "${filePath}": invalid escape in subsection`);
            }
            sub += text[pos]!;
            pos += 1;
          } else {
            sub += c;
            pos += 1;
          }
        }
        if (!closed || pos >= len || text[pos] !== ']') {
          throw new ForgeGitHardeningError(`Malformed section header in "${filePath}": missing closing ]`);
        }
        pos += 1;
        currentSection = section;
        currentSubsection = sub;
      } else {
        throw new ForgeGitHardeningError(`Malformed section header in "${filePath}": unexpected "${delim}"`);
      }
      continue;
    }

    if (currentSection === undefined) {
      throw new ForgeGitHardeningError(`Malformed git config in "${filePath}": entry before any section header`);
    }
    if (!isKeyStartChar(ch)) {
      throw new ForgeGitHardeningError(`Malformed git config in "${filePath}": invalid key start "${ch}"`);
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
      // implicit boolean true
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
            throw new ForgeGitHardeningError(`Malformed git config in "${filePath}": trailing backslash`);
          }
          const esc = text[pos]!;
          pos += 1;
          if (esc === '\n') {
            // line continuation
          } else {
            buf += trailingUnquotedWs;
            trailingUnquotedWs = '';
            if (esc === 'n') buf += '\n';
            else if (esc === 't') buf += '\t';
            else if (esc === 'b') buf += '\b';
            else if (esc === '"' || esc === '\\') buf += esc;
            else {
              throw new ForgeGitHardeningError(`Malformed git config in "${filePath}": invalid escape \\${esc}`);
            }
          }
        } else if (inQuotes && c === '\n') {
          throw new ForgeGitHardeningError(`Malformed git config in "${filePath}": unclosed quote in value`);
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
        throw new ForgeGitHardeningError(`Malformed git config in "${filePath}": unclosed quote at EOF`);
      }
      value = buf;
    } else {
      throw new ForgeGitHardeningError(`Malformed git config in "${filePath}": unexpected "${text[pos]!}" after key "${key}"`);
    }

    entries.push({ section: currentSection, subsection: currentSubsection, key, value });
  }

  return entries;
}

function assertNeutralizableSubsection(subsection: string, section: string, filePath: string): string {
  if (!subsection || /[=\0\r\n]/.test(subsection)) {
    throw new ForgeGitHardeningError(`Refusing un-neutralizable ${section} subsection name in "${filePath}"`);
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
    throw new ForgeGitHardeningError(`Refusing interpolated git config include path: "${rawPath}"`);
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
  readonly hookEnabled: Set<string>;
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
    throw new ForgeGitHardeningError(
      `Refusing repo-local "core.worktree" override in "${configPath}"`,
    );
  }
  let realConfigDir: string;
  try {
    realConfigDir = realpathSync(dirname(configPath));
  } catch {
    throw new ForgeGitHardeningError(
      `Refusing repo-local "core.worktree" override in "${configPath}"`,
    );
  }
  const resolved = resolvePathPosixStrict(realConfigDir, trimmed, 'submodule core.worktree', {
    allowMissingLeaf: true,
    rejectSymlinkLeaf: true,
  });
  const candidate = resolved ?? resolve(realConfigDir, trimmed);
  if (!allowedWorktreeRoots.some((rootDir) => isStrictlyInsideWorktree(rootDir, candidate))) {
    throw new ForgeGitHardeningError(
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
    throw new ForgeGitHardeningError(`Refusing repo-local "core.worktree" override in "${configPath}"`);
  }
  if (!isOwnWorktreeSetting({ file: configPath, named, separateSettings, opened })) {
    throw new ForgeGitHardeningError(`Refusing out-of-worktree "core.worktree" override in "${configPath}"`);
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
  readonly allowedWorktreeRoots?: readonly string[] | undefined;
  /** The settings are the ones of the repository that Git is opened in, here. */
  readonly opened?: OpenedRepository | undefined;
}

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
    throw new ForgeGitHardeningError(`Git config include depth exceeded limit (${MAX_INCLUDE_DEPTH}) at "${normalized}"`);
  }
  if (visited.size >= MAX_INCLUDE_FILES) {
    throw new ForgeGitHardeningError(`Git config include file count exceeded limit (${MAX_INCLUDE_FILES})`);
  }

  const content = readBoundedRegularTextFile(normalized, MAX_GIT_CONFIG_BYTES, 'git config', true);
  if (content === null) {
    return;
  }
  visited.add(normalized);

  const entries = parseGitConfigStrict(content, normalized);
  for (const entry of entries) {
    if (entry.section === 'core' && entry.subsection === undefined && (entry.key === 'protecthfs' || entry.key === 'protectntfs')) {
      const trimmedVal = entry.value.trim();
      if (trimmedVal.length > 0 && /^(?:false|no|off|0)$/i.test(trimmedVal)) {
        throw new ForgeGitHardeningError(
          `Refusing repo-local "core.${entry.key}" disable override in "${normalized}"`,
        );
      }
    } else if (entry.section === 'core' && entry.subsection === undefined && entry.key === 'worktree') {
      if (options?.isSubmoduleConfig === true && depth === 0) {
        assertSafeSubmoduleCoreWorktree(normalized, entry.value, options.allowedWorktreeRoots ?? []);
      } else if (options?.opened !== undefined && depth === 0) {
        const separateSettings = entries.some((other) =>
          other.section === 'extensions' && other.subsection === undefined && other.key === 'worktreeconfig' && !/^(?:false|no|off|0*)$/i.test(other.value.trim()));
        findings.ownFolders.add(assertOwnCoreWorktree(normalized, entry.value, separateSettings, options.opened));
      } else {
        throw new ForgeGitHardeningError(
          `Refusing repo-local "core.worktree" override in "${normalized}"`,
        );
      }
    } else if (entry.section === 'filter' && entry.subsection !== undefined) {
      if (entry.key === 'smudge' || entry.key === 'clean' || entry.key === 'process' || entry.key === 'required') {
        findings.filters.add(assertNeutralizableSubsection(entry.subsection, 'filter', normalized));
      }
    } else if (entry.section === 'lfs' && /^(?:extension|customtransfer)\./i.test(entry.subsection ?? '')) {
      findings.lfsPrograms = true;
    } else if (entry.section === 'hook' && entry.subsection !== undefined) {
      if (entry.key === 'command' || entry.key === 'event') {
        const sub = assertNeutralizableSubsection(entry.subsection, 'hook', normalized);
        if (KNOWN_GIT_HOOK_EVENTS.has(sub.toLowerCase())) {
          throw new ForgeGitHardeningError(
            `Refusing repo-local "hook.${sub}.${entry.key}" colliding with known Git hook event name in "${normalized}"`,
          );
        }
        findings.hooks.add(sub);
      } else if (entry.key === 'enabled') {
        findings.hookEnabled.add(assertNeutralizableSubsection(entry.subsection, 'hook', normalized));
      }
    } else if (entry.section === 'credential' && entry.subsection !== undefined) {
      if (entry.key === 'helper') {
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
      const sub = assertNeutralizableSubsection(entry.subsection, 'submodule', normalized);
      if (entry.key === 'gitdir' && entry.value.trim().length > 0) {
        throw new ForgeGitHardeningError(
          `Refusing repo-local submodule gitdir override "submodule.${sub}.gitdir" in "${normalized}"`,
        );
      }
      findings.submodules.add(sub);
    } else if (entry.section === 'extensions' && entry.subsection === undefined && entry.key === 'objectformat') {
      if (entry.value.trim().toLowerCase() === 'sha256') {
        findings.objectFormatSha256 = true;
      }
    } else if (entry.section === 'extensions' && entry.subsection === undefined && entry.key === 'submodulepathconfig') {
      const trimmedVal = entry.value.trim();
      if (trimmedVal.length > 0 && !/^(?:false|no|off|0)$/i.test(trimmedVal)) {
        throw new ForgeGitHardeningError(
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
          throw new ForgeGitHardeningError(
            `Refusing repo-local "remote.${sub}.mirror" override in "${normalized}"`,
          );
        }
      } else if (entry.key === 'push' && entry.value.trim().length > 0) {
        const sub = assertNeutralizableSubsection(entry.subsection, 'remote', normalized);
        throw new ForgeGitHardeningError(
          `Refusing repo-local "remote.${sub}.push" refspec override in "${normalized}"`,
        );
      } else if (entry.key === 'promisor') {
        const sub = assertNeutralizableSubsection(entry.subsection, 'remote', normalized);
        findings.remotePromisors.add(sub);
        const trimmedVal = entry.value.trim();
        if (trimmedVal.length > 0 && !/^(?:false|no|off|0)$/i.test(trimmedVal)) {
          throw new ForgeGitHardeningError(
            `Refusing repo-local promisor remote "remote.${sub}.promisor" in "${normalized}"`,
          );
        }
      } else if (entry.key === 'partialclonefilter') {
        const sub = assertNeutralizableSubsection(entry.subsection, 'remote', normalized);
        findings.remotePartialCloneFilters.add(sub);
        if (entry.value.trim().length > 0) {
          throw new ForgeGitHardeningError(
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
          throw new ForgeGitHardeningError(
            `Refusing repo-local protocol override "protocol.${sub}.allow" in "${normalized}"`,
          );
        }
      } else if (trimmedVal.length > 0 && trimmedVal.toLowerCase() !== 'never') {
        throw new ForgeGitHardeningError(
          `Refusing repo-local protocol override "protocol.allow" in "${normalized}"`,
        );
      }
    } else if (entry.section === 'extensions' && entry.subsection === undefined && entry.key === 'partialclone') {
      if (entry.value.trim().length > 0) {
        throw new ForgeGitHardeningError(
          `Refusing repo-local partial-clone extension "extensions.partialClone" in "${normalized}"`,
        );
      }
    } else if (entry.section === 'http') {
      if (
        entry.key === 'curloptresolve'
        || (FORBIDDEN_HTTP_TLS_OVERRIDE_KEYS.has(entry.key) && entry.value.trim().length > 0)
      ) {
        throw new ForgeGitHardeningError(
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
        throw new ForgeGitHardeningError(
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

const SAFE_PINNED_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

function assertValidPinnedCurloptResolveEntry(entry: string): string {
  if (!entry || /[\s=\x00-\x1f\x7f*]/.test(entry) || entry.startsWith('-') || entry.startsWith('+')) {
    throw new ForgeGitHardeningError(`Refusing malformed pinned http.curloptResolve entry: "${entry}"`);
  }
  const firstColon = entry.indexOf(':');
  const secondColon = firstColon > 0 ? entry.indexOf(':', firstColon + 1) : -1;
  if (firstColon <= 0 || secondColon <= firstColon + 1 || secondColon >= entry.length - 1) {
    throw new ForgeGitHardeningError(`Refusing malformed pinned http.curloptResolve entry: "${entry}"`);
  }
  const host = entry.slice(0, firstColon);
  const portStr = entry.slice(firstColon + 1, secondColon);
  const addrsRaw = entry.slice(secondColon + 1);
  if (!SAFE_PINNED_HOSTNAME_RE.test(host) || host.length > 253) {
    throw new ForgeGitHardeningError(`Refusing invalid hostname in pinned http.curloptResolve entry: "${host}"`);
  }
  if (!/^[1-9]\d{0,4}$/.test(portStr)) {
    throw new ForgeGitHardeningError(`Refusing invalid port in pinned http.curloptResolve entry: "${portStr}"`);
  }
  const portNum = Number.parseInt(portStr, 10);
  if (portNum < 1 || portNum > 65535) {
    throw new ForgeGitHardeningError(`Refusing out-of-range port in pinned http.curloptResolve entry: "${portStr}"`);
  }
  const addrTokens = addrsRaw.split(',');
  if (addrTokens.length === 0) {
    throw new ForgeGitHardeningError(`Refusing empty address list in pinned http.curloptResolve entry: "${entry}"`);
  }
  for (const tok of addrTokens) {
    if (!tok) {
      throw new ForgeGitHardeningError(`Refusing empty IP address in pinned http.curloptResolve entry: "${entry}"`);
    }
    if (tok.startsWith('[') && tok.endsWith(']')) {
      if (isIP(tok.slice(1, -1)) !== 6) {
        throw new ForgeGitHardeningError(`Refusing invalid IPv6 address in pinned http.curloptResolve entry: "${tok}"`);
      }
    } else if (isIP(tok) !== 4) {
      throw new ForgeGitHardeningError(`Refusing invalid IPv4 address in pinned http.curloptResolve entry: "${tok}"`);
    }
  }
  return entry;
}

export interface BuildHardenedGitArgsOptions {
  readonly allowHttpsProtocol?: boolean | undefined;
  /**
   * Verified `<host>:<port>:<ip>[,<ip>...]` entries computed from `resolveSafePublicDestination` /
   * `resolveSafeServiceDestination` to pin libcurl DNS resolution (`CURLOPT_RESOLVE`) and close
   * DNS-rebinding TOCTOU between JS validation and `git-remote-https`.
   */
  readonly pinnedCurloptResolves?: readonly string[] | undefined;
  /** What the configuration files of the repository say about filters, see `planGitFilters`. */
  readonly onRepository?: ((found: {
    readonly layout: DiscoveredRepoLayout;
    readonly repoFilters: readonly string[];
    readonly repoLfsPrograms: boolean;
  }) => void) | undefined;
}

export function buildHardenedGitArgs(
  repoRoot: string | undefined,
  args: readonly string[],
  options?: BuildHardenedGitArgsOptions,
): string[] {
  const allowHttpsProtocol = options?.allowHttpsProtocol === true;
  const hardenedFlags: string[] = [
    ...STATIC_HARDENED_GIT_FLAGS,
    ...withoutPersonalHooks(),
    '-c', allowHttpsProtocol ? 'protocol.https.allow=always' : 'protocol.https.allow=never',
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
      hookEnabled: new Set<string>(),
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
    for (const cfg of layout.submoduleConfigFiles) {
      inspectConfigFileRecursive(cfg, 0, visited, findings, subConfigOpts);
    }

    if (layout.worktreeRoot !== undefined && layout.gitDir !== undefined) {
      const subConfigs = new Set<string>();
      const hashSize: 20 | 32 = findings.objectFormatSha256 ? 32 : 20;
      collectWorktreeSubmodules(
        layout.worktreeRoot,
        layout.gitDir,
        subConfigs,
        findings.submodules,
        hashSize,
        0,
        new Set<string>(),
      );
      for (const cfg of subConfigs) {
        inspectConfigFileRecursive(cfg, 0, visited, findings, subConfigOpts);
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
    for (const name of [...findings.hooks].sort()) {
      hardenedFlags.push(
        '-c', `hook.${name}.event=`,
        '-c', `hook.${name}.command=`,
        '-c', `hook.${name}.enabled=false`,
      );
    }
    for (const name of [...findings.hookEnabled].sort()) {
      if (!findings.hooks.has(name)) {
        hardenedFlags.push('-c', `hook.${name}.enabled=false`);
      }
    }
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
    options?.onRepository?.({ layout, repoFilters: [...findings.filters], repoLfsPrograms: findings.lfsPrograms });
  }

  // Append caller-verified DNS pins AFTER `-c http.curloptResolve=` has cleared any inherited
  // global/system entries and after repo-local `http.curloptResolve` has been rejected fail-closed.
  if (options?.pinnedCurloptResolves) {
    for (const entry of options.pinnedCurloptResolves) {
      hardenedFlags.push('-c', `http.curloptResolve=${assertValidPinnedCurloptResolveEntry(entry)}`);
    }
  }

  return [...hardenedFlags, ...args];
}
