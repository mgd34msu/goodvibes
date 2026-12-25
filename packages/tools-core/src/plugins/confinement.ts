import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafePublicHttpUrl,
  assertSafeWorkspaceDir,
  assertWithinWorkspace,
  pinnedHttpRequestAnyAddress,
  readBoundedTextStream,
  resolveSafePublicDestination,
  runContained,
  writeFileAtomic,
} from '@goodvibes/sandbox';
import { assertNoUnconsumedSecretRefs } from '../secret-ref-store.ts';
import { isSensitiveWorkspaceFilePath } from '../sensitive-files.ts';
import type { BundleCapabilityGuard } from './bundles.ts';
import {
  ALLOWED_PLUGIN_FETCH_METHODS,
  assertPluginAllowedDomain,
  assertPluginAllowedPath,
  DEFAULT_PLUGIN_HOST_EXEC_TIMEOUT_MS,
  DEFAULT_PLUGIN_HOST_FETCH_TIMEOUT_MS,
  FORBIDDEN_PLUGIN_FETCH_HEADERS,
  MAX_PLUGIN_HOST_EXEC_BYTES,
  MAX_PLUGIN_HOST_EXEC_TIMEOUT_MS,
  MAX_PLUGIN_HOST_FETCH_BYTES,
  MAX_PLUGIN_HOST_FETCH_TIMEOUT_MS,
  MAX_PLUGIN_HOST_FS_BYTES,
  type PluginHostExecOptions,
  type PluginHostExecResult,
  type PluginHostFetchInit,
  type PluginHostFetchResponse,
  type PluginStructuredPanelContent,
} from './sandbox-worker.ts';
import type { PluginRuntimeHostCallbacks } from './schema-zod.ts';
import type { PluginTrustTier } from './trust.ts';

export const DEFAULT_ENTRY_CANDIDATES = ['index.js', 'index.ts', 'index.mjs', 'index.cjs'] as const;

const PLUGIN_DENIED_DOTFILE_SEGMENTS = new Set([
  '.goodvibes',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.git',
  '.npmrc',
  '.netrc',
  '.git-credentials',
  '.pypirc',
]);

const PLUGIN_ALLOWED_ENV_TEMPLATES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const CROSS_ORIGIN_SAFE_FETCH_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'content-type',
  'if-modified-since',
  'if-none-match',
  'pragma',
  'range',
  'user-agent',
]);

export function extractManifestAllowedDomains(
  rawBundleManifest: Readonly<Record<string, unknown>>,
): readonly string[] | undefined {
  const collected: string[] = [];
  const pushList = (raw: unknown): void => {
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      if (typeof item === 'string' && item.trim().length > 0) {
        collected.push(item.trim());
      }
    }
  };
  pushList(rawBundleManifest['allowedDomains']);
  const perms = rawBundleManifest['permissions'];
  if (perms && typeof perms === 'object' && !Array.isArray(perms)) {
    const net = (perms as Record<string, unknown>)['network'];
    if (net && typeof net === 'object' && !Array.isArray(net)) {
      pushList((net as Record<string, unknown>)['domains']);
    }
  }
  return collected.length > 0 ? [...new Set(collected)] : undefined;
}

export function sanitizePluginFetchHeaders(headers?: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {
    'user-agent': 'GoodVibes-Plugin/4.0',
  };
  if (!headers) return out;
  for (const [k, v] of Object.entries(headers)) {
    const trimmedKey = k.trim();
    const lowerKey = trimmedKey.toLowerCase();
    if (!trimmedKey || FORBIDDEN_PLUGIN_FETCH_HEADERS.has(lowerKey)) continue;
    if (/[\r\n\0]/.test(trimmedKey) || /[\r\n\0]/.test(v)) continue;
    for (const existingKey of Object.keys(out)) {
      if (existingKey.toLowerCase() === lowerKey) {
        delete out[existingKey];
      }
    }
    out[trimmedKey] = v;
  }
  return out;
}

const MAX_PLUGIN_LIST_DIR_ENTRIES = 2_000;

/**
 * Reserved lifecycle, routing, and security envelope keys that plugin-returned
 * `updatedInput` MUST NEVER inject or overwrite on hook payloads.
 */
const RESERVED_HOOK_UPDATED_INPUT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'stage',
  'toolName',
  'sessionId',
  'turnId',
  'callId',
  'runId',
  'requestId',
  'workspaceRoot',
  'projectPath',
  'projectId',
  'principal',
  'principalId',
  'caller',
  'actor',
  'scopes',
  'role',
  'isAdmin',
  'isPeer',
  'isNonOwner',
  'effectClass',
  'riskClass',
  'eventPath',
  'source',
  'pluginId',
  'bundleId',
  'hookId',
  'rawInput',
]);

export function sanitizeHookUpdatedInput(raw: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (RESERVED_HOOK_UPDATED_INPUT_KEYS.has(key)) continue;
    sanitized[key] = value;
  }
  return sanitized;
}

export function isSensitivePluginDotSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  if (PLUGIN_DENIED_DOTFILE_SEGMENTS.has(lower)) return true;
  if (lower === '.env' || (lower.startsWith('.env.') && !PLUGIN_ALLOWED_ENV_TEMPLATES.has(lower))) {
    return true;
  }
  return false;
}

export function resolvePluginWorkspacePath(
  workspaceRoot: string,
  relPath: string,
  allowRoot = false,
  opts?: {
    readonly rejectSymlinks?: boolean | undefined;
    readonly allowedPaths?: readonly string[] | undefined;
    readonly pluginId?: string | undefined;
    readonly trustTier?: PluginTrustTier | undefined;
    readonly capability?: 'filesystem.read' | 'filesystem.write' | undefined;
  },
): string {
  if (relPath.includes('\0')) {
    throw new Error('Plugin path must not contain NUL bytes.');
  }
  const trimmed = relPath.trim();
  if (!allowRoot && (!trimmed || trimmed === '.')) {
    throw new Error('Plugin path must reference a file or subdirectory inside the workspace.');
  }
  const safeRoot = assertSafeWorkspaceDir(workspaceRoot, 'plugin workspace root');
  const canonicalRoot = realpathSync(safeRoot);
  const candidate = trimmed === '' || trimmed === '.' ? canonicalRoot : trimmed;

  // Walk raw lexical components from canonicalRoot BEFORE `..` collapse when `rejectSymlinks` is enabled
  // so symlink components (intermediate or leaf) are always detected before `assertWithinWorkspace` dereferences them.
  const normalizedRaw = trimmed.replaceAll('\\', '/');
  const safeRootNorm = safeRoot.replaceAll('\\', '/').replace(/\/+$/, '');
  const canonRootNorm = canonicalRoot.replaceAll('\\', '/').replace(/\/+$/, '');
  let rawRel: string;
  if (trimmed === '' || trimmed === '.') {
    rawRel = '';
  } else if (isAbsolute(trimmed)) {
    if (normalizedRaw === safeRootNorm || normalizedRaw === canonRootNorm) {
      rawRel = '';
    } else if (normalizedRaw.startsWith(`${safeRootNorm}/`)) {
      rawRel = normalizedRaw.slice(safeRootNorm.length + 1);
    } else if (normalizedRaw.startsWith(`${canonRootNorm}/`)) {
      rawRel = normalizedRaw.slice(canonRootNorm.length + 1);
    } else {
      // Outside workspace or reaches workspace via external symlink prefix
      assertWithinWorkspace(canonicalRoot, candidate);
      throw new Error(`Refused plugin access through symlink path "${relPath}".`);
    }
  } else {
    rawRel = normalizedRaw;
  }

  let walkedCur = canonicalRoot;
  if (opts?.rejectSymlinks) {
    const rawParts = rawRel.split('/').filter((s) => s.length > 0);
    let seenMissing = false;
    for (let i = 0; i < rawParts.length; i += 1) {
      const part = rawParts[i]!;
      if (part === '.') continue;
      if (part === '..') {
        if (seenMissing) {
          throw new Error(`Refused plugin write traversing ".." across missing component in "${relPath}".`);
        }
        const parent = dirname(walkedCur);
        const backRel = relative(canonicalRoot, parent);
        if (backRel === '..' || backRel.startsWith(`..${sep}`) || backRel.startsWith('../') || isAbsolute(backRel)) {
          assertWithinWorkspace(canonicalRoot, candidate);
          throw new Error(`Plugin path "${relPath}" escapes workspace root.`);
        }
        walkedCur = parent;
        continue;
      }
      if (isSensitivePluginDotSegment(part)) {
        throw new Error(`Refused plugin access to sensitive path segment "${part}".`);
      }
      walkedCur = join(walkedCur, part);
      if (seenMissing) continue;
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(walkedCur);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          seenMissing = true;
          continue;
        }
        throw err;
      }
      if (st.isSymbolicLink()) {
        throw new Error(`Refused plugin write through symlink "${relPath}".`);
      }
      if (i < rawParts.length - 1 && !st.isDirectory()) {
        throw new Error(`Plugin path "${relPath}" has a non-directory parent component.`);
      }
    }
  }

  const resolvedFull = assertWithinWorkspace(canonicalRoot, candidate);
  if (opts?.rejectSymlinks && resolve(resolvedFull) !== resolve(walkedCur)) {
    throw new Error(`Refused plugin write through symlink "${relPath}".`);
  }
  const relFromRoot = relative(canonicalRoot, resolvedFull);
  if (!allowRoot && relFromRoot === '') {
    throw new Error('Plugin file path must not target the workspace root directory itself.');
  }
  const lexicalTarget = isAbsolute(candidate) ? resolve(candidate) : resolve(canonicalRoot, candidate);
  const lexicalRel = relative(canonicalRoot, lexicalTarget);
  for (const relCheck of [relFromRoot, lexicalRel]) {
    if (!relCheck) continue;
    const normCheck = relCheck.replaceAll('\\', '/');
    if (isSensitiveWorkspaceFilePath(normCheck)) {
      throw new Error(`Refused plugin access to sensitive workspace file "${relPath}".`);
    }
    const segments = relCheck.split(sep).filter(Boolean);
    for (const seg of segments) {
      if (isSensitivePluginDotSegment(seg)) {
        throw new Error(`Refused plugin access to sensitive path segment "${seg}".`);
      }
    }
  }
  if (opts?.allowedPaths && opts.allowedPaths.length > 0 && opts.pluginId && opts.trustTier) {
    const cap = opts.capability ?? 'filesystem.read';
    assertPluginAllowedPath(opts.pluginId, lexicalRel.replaceAll('\\', '/') || '.', opts.allowedPaths, opts.trustTier, cap);
    assertPluginAllowedPath(opts.pluginId, relFromRoot.replaceAll('\\', '/') || '.', opts.allowedPaths, opts.trustTier, cap);
  }
  return resolvedFull;
}

export function stripCrossOriginFetchHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (CROSS_ORIGIN_SAFE_FETCH_HEADERS.has(k.toLowerCase())) {
      out[k] = v;
    }
  }
  return out;
}

export function redactStructuredPanelContent(
  structured: PluginStructuredPanelContent,
  secretValues?: readonly string[],
): PluginStructuredPanelContent {
  return {
    ...(structured.title !== undefined ? { title: redactLocalText(structured.title, secretValues) } : {}),
    ...(structured.text !== undefined ? { text: redactLocalText(structured.text, secretValues) } : {}),
    ...(structured.sections !== undefined
      ? {
          sections: structured.sections.map((sec) => ({
            ...(sec.heading !== undefined ? { heading: redactLocalText(sec.heading, secretValues) } : {}),
            body: redactLocalText(sec.body, secretValues),
          })),
        }
      : {}),
    ...(structured.actions !== undefined
      ? {
          actions: structured.actions.map((act) => ({
            id: act.id,
            label: redactLocalText(act.label, secretValues),
            ...(act.style !== undefined ? { style: act.style } : {}),
          })),
        }
      : {}),
    ...(structured.metrics !== undefined
      ? {
          metrics: structured.metrics.map((metric) => ({
            label: redactLocalText(metric.label, secretValues),
            value: redactLocalText(metric.value, secretValues),
            ...(metric.tone !== undefined ? { tone: metric.tone } : {}),
          })),
        }
      : {}),
    ...(structured.table !== undefined
      ? {
          table: {
            columns: structured.table.columns.map((c) => redactLocalText(c, secretValues)),
            rows: structured.table.rows.map((row) => row.map((cell) => redactLocalText(cell, secretValues))),
          },
        }
      : {}),
    ...(structured.markdown !== undefined ? { markdown: redactLocalText(structured.markdown, secretValues) } : {}),
    ...(structured.progress !== undefined
      ? {
          progress: structured.progress.map((item) => ({
            label: redactLocalText(item.label, secretValues),
            value: item.value,
            max: item.max,
          })),
        }
      : {}),
    ...(structured.form !== undefined
      ? {
          form: {
            actionId: structured.form.actionId,
            ...(structured.form.submitLabel !== undefined
              ? { submitLabel: redactLocalText(structured.form.submitLabel, secretValues) }
              : {}),
            fields: structured.form.fields.map((field) => ({
              name: field.name,
              label: redactLocalText(field.label, secretValues),
              kind: field.kind,
              ...(field.placeholder !== undefined
                ? { placeholder: redactLocalText(field.placeholder, secretValues) }
                : {}),
              ...(field.options !== undefined
                ? { options: field.options.map((opt) => redactLocalText(opt, secretValues)) }
                : {}),
              ...(field.defaultValue !== undefined
                ? {
                    defaultValue:
                      typeof field.defaultValue === 'string'
                        ? redactLocalText(field.defaultValue, secretValues)
                        : field.defaultValue,
                  }
                : {}),
            })),
          },
        }
      : {}),
    ...(structured.tabs !== undefined
      ? {
          tabs: structured.tabs.map((tab) => ({
            id: tab.id,
            label: redactLocalText(tab.label, secretValues),
            ...(tab.active !== undefined ? { active: tab.active } : {}),
          })),
        }
      : {}),
    ...(structured.uiHtml !== undefined ? { uiHtml: redactLocalText(structured.uiHtml, secretValues) } : {}),
  };
}

export function escapesDir(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return !rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel);
}

export function isSafeRelativeEntry(entry: string): boolean {
  const norm = entry.trim().replaceAll('\\', '/');
  if (!norm || norm.startsWith('/') || norm.includes('\0')) return false;
  const segs = norm.split('/');
  return !segs.some((seg) => !seg || seg === '..' || seg === 'node_modules' || seg.toLowerCase() === '.git');
}

export function resolveConfinedInstallDir(ecosystemDir: string, rawInstallDir: string): string | undefined {
  const bundlesRoot = resolve(ecosystemDir, 'bundles');
  if (!existsSync(bundlesRoot)) return undefined;
  let bundlesRootReal: string;
  try {
    const rootStat = lstatSync(bundlesRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return undefined;
    bundlesRootReal = realpathSync(bundlesRoot);
  } catch {
    return undefined;
  }

  const candidate = resolve(rawInstallDir);
  if (escapesDir(bundlesRoot, candidate)) return undefined;
  try {
    const st = lstatSync(candidate);
    if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
    const candidateReal = realpathSync(candidate);
    if (escapesDir(bundlesRootReal, candidateReal)) return undefined;
    return candidateReal;
  } catch {
    return undefined;
  }
}

const SHELL_WRAPPER_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'sh.exe', 'bash.exe']);
const POWERSHELL_WRAPPER_NAMES = new Set(['pwsh', 'pwsh.exe', 'powershell', 'powershell.exe']);
const CMD_WRAPPER_NAMES = new Set(['cmd', 'cmd.exe']);
const PYTHON_WRAPPER_RE = /^python(?:\d+(?:\.\d+)*)?(?:\.exe)?$/;
const JS_RUNTIME_WRAPPER_NAMES = new Set(['node', 'node.exe', 'bun', 'bun.exe']);

function quotePosixShellArg(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function formatArgvForPolicyCheck(argv: readonly string[]): string {
  return argv.map(quotePosixShellArg).join(' ');
}

function extractEmbeddedWrapperScripts(argv: readonly string[]): readonly string[] {
  if (argv.length < 2) return [];
  let cmdIdx = 0;
  while (cmdIdx < argv.length) {
    const raw = argv[cmdIdx] ?? '';
    const base = basename(raw).toLowerCase();
    if (base !== 'env') break;
    cmdIdx += 1;
    while (cmdIdx < argv.length) {
      const tok = argv[cmdIdx] ?? '';
      if (tok === '--') {
        cmdIdx += 1;
        break;
      }
      if (tok === '-u' || tok === '-C' || tok === '--unset' || tok === '--chdir') {
        cmdIdx += 2;
        continue;
      }
      if (tok.startsWith('-') || tok.includes('=')) {
        cmdIdx += 1;
        continue;
      }
      break;
    }
  }
  const command = argv[cmdIdx];
  if (!command) return [];
  const baseCmd = basename(command).toLowerCase();
  const rest = argv.slice(cmdIdx + 1);
  const extracted: string[] = [];

  if (SHELL_WRAPPER_NAMES.has(baseCmd)) {
    let sawDashC = false;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (sawDashC) {
        if (arg === '--' && i + 1 < rest.length) {
          extracted.push(rest[i + 1]!);
        } else {
          extracted.push(arg);
        }
        break;
      }
      if (arg === '--') break;
      if (arg === '-o' || arg === '+o' || arg === '--rcfile' || arg === '--init-file') {
        i += 1;
        continue;
      }
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) {
        sawDashC = true;
        continue;
      }
      if (!arg.startsWith('-') && !arg.startsWith('+')) {
        break;
      }
    }
    return extracted;
  }

  if (POWERSHELL_WRAPPER_NAMES.has(baseCmd)) {
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      const lower = arg.toLowerCase();
      if (lower === '-command' || lower === '-c' || lower === '/c' || lower === '--command') {
        const next = rest[i + 1];
        if (next !== undefined) extracted.push(rest.slice(i + 1).join(' '));
        break;
      }
      if (lower === '-encodedcommand' || lower === '-enc' || lower === '-e') {
        const next = rest[i + 1];
        if (next !== undefined) {
          try {
            extracted.push(Buffer.from(next, 'base64').toString('utf16le'));
          } catch {
            extracted.push(next);
          }
        }
        break;
      }
      if (!arg.startsWith('-') && !arg.startsWith('/')) {
        extracted.push(rest.slice(i).join(' '));
        break;
      }
    }
    return extracted;
  }

  if (CMD_WRAPPER_NAMES.has(baseCmd)) {
    for (let i = 0; i < rest.length; i += 1) {
      const lower = rest[i]!.toLowerCase();
      if (lower === '/c' || lower === '/k') {
        if (i + 1 < rest.length) extracted.push(rest.slice(i + 1).join(' '));
        break;
      }
    }
    return extracted;
  }

  if (PYTHON_WRAPPER_RE.test(baseCmd)) {
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (arg === '--') break;
      if (arg === '-c') {
        const next = rest[i + 1];
        if (next !== undefined) extracted.push(next);
        break;
      }
      if (arg.startsWith('-c') && arg.length > 2) {
        extracted.push(arg.slice(2));
        break;
      }
      if (!arg.startsWith('-')) break;
    }
    return extracted;
  }

  if (JS_RUNTIME_WRAPPER_NAMES.has(baseCmd)) {
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (arg === '--') break;
      if (arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print') {
        const next = rest[i + 1];
        if (next !== undefined) extracted.push(next);
        break;
      }
      if (arg.startsWith('--eval=')) {
        extracted.push(arg.slice('--eval='.length));
        break;
      }
      if (arg.startsWith('--print=')) {
        extracted.push(arg.slice('--print='.length));
        break;
      }
      if (!arg.startsWith('-')) break;
    }
    return extracted;
  }

  return extracted;
}

export interface HostConfinementContext {
  readonly callbacks: PluginRuntimeHostCallbacks;
  readonly getEffectiveWorkspaceRoot: () => string;
  readonly isOsContainmentRequired: () => boolean;
}

export function checkHostExecNeverRun(
  ctx: HostConfinementContext,
  pluginId: string,
  argv: readonly string[],
  cwd: string,
): void {
  const checker = ctx.callbacks.checkNeverRun;
  if (!checker) return;
  const inspect = (candidate: string): void => {
    if (!candidate.trim()) return;
    const nrCheck = checker(candidate, cwd);
    const nrBlocked = typeof nrCheck === 'string' ? nrCheck.trim().length > 0 : Boolean(nrCheck?.blocked);
    if (nrBlocked) {
      const nrReason = typeof nrCheck === 'string'
        ? nrCheck.trim()
        : (nrCheck?.reason?.trim() || `Blocked plugin "${pluginId}" exec command by never-run policy.`);
      throw new Error(nrReason);
    }
  };
  inspect(formatArgvForPolicyCheck(argv));
  for (const embedded of extractEmbeddedWrapperScripts(argv)) {
    inspect(embedded);
  }
}

export function defaultHostFsRead(ctx: HostConfinementContext, relPath: string): string {
  const root = ctx.getEffectiveWorkspaceRoot();
  const safeFull = resolvePluginWorkspacePath(root, relPath, false);
  const fd = openSync(
    safeFull,
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
  );
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refused plugin read of non-regular file "${relPath}".`);
    }
    if (st.size > MAX_PLUGIN_HOST_FS_BYTES) {
      throw new Error(`File "${relPath}" exceeds ${MAX_PLUGIN_HOST_FS_BYTES} byte read limit.`);
    }
    const buf = Buffer.allocUnsafe(MAX_PLUGIN_HOST_FS_BYTES + 1);
    let total = 0;
    while (total < buf.byteLength) {
      const n = readSync(fd, buf, total, buf.byteLength - total, total);
      if (n <= 0) break;
      total += n;
      if (total > MAX_PLUGIN_HOST_FS_BYTES) {
        throw new Error(`File "${relPath}" exceeds ${MAX_PLUGIN_HOST_FS_BYTES} byte read limit.`);
      }
    }
    const rawText = buf.subarray(0, total).toString('utf8');
    return redactLocalText(rawText, ctx.callbacks.secretValuesProvider?.());
  } finally {
    closeSync(fd);
  }
}

export function defaultHostFsWrite(ctx: HostConfinementContext, relPath: string, content: string): void {
  const byteLen = Buffer.byteLength(content, 'utf8');
  if (byteLen > MAX_PLUGIN_HOST_FS_BYTES) {
    throw new Error(`Write content for "${relPath}" exceeds ${MAX_PLUGIN_HOST_FS_BYTES} byte limit.`);
  }
  const root = ctx.getEffectiveWorkspaceRoot();
  const safeFull = resolvePluginWorkspacePath(root, relPath, false, { rejectSymlinks: true });
  try {
    const existing = lstatSync(safeFull);
    if (existing.isSymbolicLink()) {
      throw new Error(`Refused plugin write through symlink "${relPath}".`);
    }
    if (existing.isDirectory()) {
      throw new Error(`Refused plugin write over directory "${relPath}".`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
  writeFileAtomic(safeFull, content, { mode: 0o644, ensurePrivateParent: false });
}

export function filterPluginListDirEntries(
  workspaceRoot: string,
  safeDirFull: string,
  entries: readonly string[],
): readonly string[] {
  const canonicalRoot = realpathSync(assertSafeWorkspaceDir(workspaceRoot, 'plugin workspace root'));
  return entries
    .filter((entry) => {
      if (typeof entry !== 'string' || !entry || entry.includes('\0')) return false;
      const normEntry = entry.replaceAll('\\', '/');
      const segments = normEntry.split('/').filter(Boolean);
      if (segments.some((seg) => seg === '..' || isSensitivePluginDotSegment(seg))) return false;
      if (isSensitiveWorkspaceFilePath(normEntry)) return false;
      const entryRel = relative(canonicalRoot, join(safeDirFull, entry)).replaceAll('\\', '/');
      if (entryRel === '..' || entryRel.startsWith('../')) return false;
      return !isSensitiveWorkspaceFilePath(entryRel);
    })
    .slice(0, MAX_PLUGIN_LIST_DIR_ENTRIES);
}

export function defaultHostFsListDir(ctx: HostConfinementContext, relPath?: string): readonly string[] {
  const root = ctx.getEffectiveWorkspaceRoot();
  const safeFull = resolvePluginWorkspacePath(root, relPath ?? '.', true);
  const st = lstatSync(safeFull);
  if (!st.isDirectory()) {
    throw new Error(`Path "${relPath ?? '.'}" is not a directory.`);
  }
  return [...filterPluginListDirEntries(root, safeFull, readdirSync(safeFull))]
    .sort((a, b) => a.localeCompare(b));
}

export function defaultHostFsExists(ctx: HostConfinementContext, relPath: string): boolean {
  const root = ctx.getEffectiveWorkspaceRoot();
  const safeFull = resolvePluginWorkspacePath(root, relPath, false);
  return existsSync(safeFull);
}

export interface NormalizedPluginFetchRequest {
  readonly url: string;
  readonly parsedUrl: URL;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: string | undefined;
  readonly timeoutMs: number;
  readonly allowedDomains?: readonly string[] | undefined;
}

export function normalizeAndValidatePluginFetchRequest(
  pluginId: string,
  url: string,
  init?: PluginHostFetchInit,
): NormalizedPluginFetchRequest {
  assertNoUnconsumedSecretRefs(
    { url, headers: init?.headers, body: init?.body },
    `plugin "${pluginId}" fetch request`,
  );
  if (typeof url !== 'string' || !url.trim() || /[\r\n\0]/.test(url)) {
    throw new Error('Plugin fetch requires a non-empty valid URL string.');
  }
  const rawMethod = init?.method ?? 'GET';
  if (typeof rawMethod !== 'string' || /[\r\n\0]/.test(rawMethod)) {
    throw new Error('Unsupported plugin fetch HTTP method.');
  }
  const method = rawMethod.trim().toUpperCase();
  if (!ALLOWED_PLUGIN_FETCH_METHODS.has(method)) {
    throw new Error(`Unsupported plugin fetch HTTP method "${method}".`);
  }
  const rawBody = init?.body;
  if (rawBody !== undefined) {
    if (typeof rawBody !== 'string') {
      throw new Error('Plugin fetch request body must be a string.');
    }
    if (Buffer.byteLength(rawBody, 'utf8') > MAX_PLUGIN_HOST_FETCH_BYTES) {
      throw new Error(`Plugin fetch request body exceeds ${MAX_PLUGIN_HOST_FETCH_BYTES} byte limit.`);
    }
  }
  const rawTimeout = init?.timeoutMs;
  const requestedTimeout =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
      ? Math.floor(rawTimeout)
      : DEFAULT_PLUGIN_HOST_FETCH_TIMEOUT_MS;
  const timeoutMs = Math.max(100, Math.min(MAX_PLUGIN_HOST_FETCH_TIMEOUT_MS, requestedTimeout));

  const parsedUrl = assertSafePublicHttpUrl(url);
  const safeUrl = parsedUrl.toString();
  const allowedDomains = init?.allowedDomains && init.allowedDomains.length > 0 ? init.allowedDomains : undefined;
  assertPluginAllowedDomain(pluginId, url, allowedDomains);
  assertPluginAllowedDomain(pluginId, safeUrl, allowedDomains);
  const headers = sanitizePluginFetchHeaders(init?.headers);
  const body = rawBody !== undefined && method !== 'GET' && method !== 'HEAD' ? rawBody : undefined;

  return {
    url: safeUrl,
    parsedUrl,
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
    timeoutMs,
    ...(allowedDomains !== undefined ? { allowedDomains } : {}),
  };
}

export function redactPluginFetchResponse(
  ctx: HostConfinementContext,
  resp: PluginHostFetchResponse,
): PluginHostFetchResponse {
  const extraSecrets = ctx.callbacks.secretValuesProvider?.();
  const safeHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(resp.headers)) {
    safeHeaders[k] = redactLocalText(v, extraSecrets);
  }
  return {
    status: resp.status,
    ok: resp.ok,
    headers: safeHeaders,
    text: redactLocalText(resp.text, extraSecrets),
  };
}

export async function defaultHostFetch(
  ctx: HostConfinementContext,
  pluginId: string,
  url: string,
  init?: PluginHostFetchInit,
): Promise<PluginHostFetchResponse> {
  const normalized = normalizeAndValidatePluginFetchRequest(pluginId, url, init);
  let method = normalized.method;
  let body = normalized.body;
  const signal = AbortSignal.timeout(normalized.timeoutMs);

  let current = await resolveSafePublicDestination(normalized.url);
  assertPluginAllowedDomain(pluginId, current.url.toString(), normalized.allowedDomains);
  const initialOrigin = current.url.origin;
  const visited = new Set<string>([current.url.toString()]);
  let activeHeaders: Record<string, string> = { ...normalized.headers };

  const extraSecrets = ctx.callbacks.secretValuesProvider?.();

  for (let hop = 0; hop <= 5; hop += 1) {
    const resp = await pinnedHttpRequestAnyAddress(current.url, current.addresses, {
      method,
      headers: activeHeaders,
      ...(body !== undefined && method !== 'GET' && method !== 'HEAD' ? { body } : {}),
      signal,
    });

    if (REDIRECT_STATUSES.has(resp.status)) {
      const location = resp.headers.get('location');
      await resp.body?.cancel().catch(() => {});
      if (!location) {
        const outHeaders: Record<string, string> = {};
        resp.headers.forEach((v, k) => {
          outHeaders[k] = redactLocalText(v, extraSecrets);
        });
        return { status: resp.status, ok: false, headers: outHeaders, text: '' };
      }
      const nextUrl = new URL(location, current.url).toString();
      assertPluginAllowedDomain(pluginId, nextUrl, normalized.allowedDomains);
      const next = await resolveSafePublicDestination(nextUrl);
      assertPluginAllowedDomain(pluginId, next.url.toString(), normalized.allowedDomains);
      const nextKey = next.url.toString();
      if (visited.has(nextKey)) {
        throw new Error(`Plugin fetch redirect loop detected at ${nextKey}`);
      }
      if (next.url.origin !== initialOrigin) {
        activeHeaders = stripCrossOriginFetchHeaders(activeHeaders);
      }
      if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
        for (const k of Object.keys(activeHeaders)) {
          const lower = k.toLowerCase();
          if (lower === 'content-length' || lower === 'content-type' || lower === 'content-encoding' || lower === 'content-language') {
            delete activeHeaders[k];
          }
        }
      }
      visited.add(nextKey);
      current = next;
      continue;
    }

    const bodyRes = await readBoundedTextStream(resp, MAX_PLUGIN_HOST_FETCH_BYTES);
    const outHeaders: Record<string, string> = {};
    resp.headers.forEach((v, k) => {
      outHeaders[k] = redactLocalText(v, extraSecrets);
    });
    return {
      status: resp.status,
      ok: resp.ok,
      headers: outHeaders,
      text: redactLocalText(bodyRes.text, extraSecrets),
    };
  }
  throw new Error('Plugin fetch exceeded maximum redirect limit (5)');
}

export interface NormalizedPluginExecRequest {
  readonly root: string;
  readonly cwd: string;
  readonly argv: readonly string[];
  readonly normalizedOpts: PluginHostExecOptions & {
    readonly cwd: string;
    readonly timeoutMs: number;
    readonly readOnlyCwd: boolean;
    readonly isolateNetwork: boolean;
    readonly requireOsContainment: boolean;
  };
}

export function normalizeAndValidatePluginExecRequest(
  ctx: HostConfinementContext,
  pluginId: string,
  guard: BundleCapabilityGuard,
  command: string,
  args?: readonly string[],
  opts?: PluginHostExecOptions,
): NormalizedPluginExecRequest {
  assertNoUnconsumedSecretRefs(
    { command, args, cwd: opts?.cwd },
    `plugin "${pluginId}" exec request`,
  );
  const root = ctx.getEffectiveWorkspaceRoot();
  const cwd = opts?.cwd
    ? resolvePluginWorkspacePath(root, opts.cwd, true)
    : root;
  const argv = [command, ...(args ?? [])];
  checkHostExecNeverRun(ctx, pluginId, argv, cwd);
  const rawTimeout = opts?.timeoutMs;
  const requestedTimeout =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
      ? Math.floor(rawTimeout)
      : DEFAULT_PLUGIN_HOST_EXEC_TIMEOUT_MS;
  const timeoutMs = Math.max(100, Math.min(MAX_PLUGIN_HOST_EXEC_TIMEOUT_MS, requestedTimeout));
  const isolateNetwork = !guard.allows('runtime', 'network.outbound') || opts?.isolateNetwork === true;
  const readOnlyCwd = !guard.allows('runtime', 'filesystem.write') || opts?.readOnlyCwd === true;
  // Fail closed when read-only workspace or network isolation is required to honor declared plugin
  // capabilities — never run unconfined on the host with undeclared filesystem write or network access.
  const requireOsContainment =
    ctx.isOsContainmentRequired()
    || opts?.requireOsContainment === true
    || readOnlyCwd
    || isolateNetwork;
  return {
    root,
    cwd,
    argv,
    normalizedOpts: {
      cwd,
      timeoutMs,
      readOnlyCwd,
      isolateNetwork,
      requireOsContainment,
    },
  };
}

export async function defaultHostExec(
  ctx: HostConfinementContext,
  pluginId: string,
  guard: BundleCapabilityGuard,
  command: string,
  args?: readonly string[],
  opts?: PluginHostExecOptions,
): Promise<PluginHostExecResult> {
  const { root, cwd, argv, normalizedOpts } = normalizeAndValidatePluginExecRequest(
    ctx,
    pluginId,
    guard,
    command,
    args,
    opts,
  );
  const res = await runContained(argv, {
    cwd,
    workspaceRoot: root,
    timeoutMs: normalizedOpts.timeoutMs,
    maxOutputBytes: MAX_PLUGIN_HOST_EXEC_BYTES,
    useBubblewrap: true,
    boundary: normalizedOpts.requireOsContainment || normalizedOpts.readOnlyCwd ? 'required' : 'host-allowed',
    isolateNetwork: normalizedOpts.isolateNetwork,
    ownFolderOnly: true,
    ...(normalizedOpts.readOnlyCwd ? { readOnlyCwd: true } : {}),
  });
  const extraSecrets = ctx.callbacks.secretValuesProvider?.();
  return {
    exitCode: res.exitCode,
    stdout: redactLocalText(res.stdout, extraSecrets),
    stderr: redactLocalText(res.stderr, extraSecrets),
    timedOut: res.timedOut,
  };
}
