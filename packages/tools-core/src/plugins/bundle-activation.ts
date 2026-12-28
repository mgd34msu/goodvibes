import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { shortTitle } from '@goodvibes/contracts';
import { textsInHead } from '@goodvibes/contracts/file-head';
import { PLUGIN_HOOK_STAGES, type PluginHookStage } from '@goodvibes/plugin-sdk';
import { doInSteps, safeRegexOrWhy, type SafeRegex } from '@goodvibes/sandbox';
import {
  createBundleCapabilityGuard,
  listInstalledBundles,
  planBundleActivation,
  validateBundleManifest,
  type BundleCapabilities,
  type BundleCapabilityGuard,
  type BundleKind,
  type BundleManifestV1,
  type InstalledBundleReceipt,
} from './bundles.ts';
import {
  ALL_REFUSED_BY_POLICY,
  filesNotRead,
  FOLDER_ELSEWHERE,
  isNamed,
  isSomethingElse,
  notTrusted,
  oldOneRuns,
  REFUSED_BY_POLICY,
  UNLOADED,
} from './not-running.ts';
import { nearForms, pathFits, slashesOfCall, someFits, type FitSteps } from './rule-paths.ts';
import { isBundleAllowedByPolicy, normalizeAllowedPluginsSet } from './status-mappers.ts';
import {
  capturePluginDirectorySnapshot,
  checkMinRuntimeVersion,
  DEFAULT_PLUGIN_RUNTIME_VERSION,
  hasSnapshotFile,
  MAX_MANIFEST_BYTES,
  PluginTierRefusalError,
  PluginTrustStore,
  readRegularFileNoFollow,
  readSnapshotFile,
  resolveEffectiveRuntimeTrustTier,
  type CapturedPluginDirectorySnapshot,
  type PluginTrustTier,
} from './trust.ts';
import { timeLimit } from './validators.ts';

export { PLUGIN_HOOK_STAGES, type PluginHookStage };

const PLUGIN_HOOK_STAGE_SET = new Set<string>(PLUGIN_HOOK_STAGES);
const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PROTECTED_HOOK_ENVELOPE_MATCH_KEYS = new Set([
  'stage',
  'stages',
  'target',
  'tool',
  'tools',
  'toolName',
  'sessionId',
  'turnId',
  'callId',
  'runId',
  'requestId',
  'cwd',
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
]);
const MAX_BUNDLE_DOC_BYTES = 512 * 1024;
const ALLOWED_HOOK_PACK_TYPES = new Set(['rule', 'block', 'warn', 'log', 'command', 'prompt']);
const ALLOWED_HOOK_PACK_ACTIONS = new Set(['allow', 'deny', 'warn', 'log']);

export type NonPluginBundleKind = Exclude<BundleKind, 'plugin'>;

export function isPluginHookStage(value: string): value is PluginHookStage {
  return PLUGIN_HOOK_STAGE_SET.has(value);
}

function matchWildcardSegment(pattern: string, value: string): boolean {
  if (pattern === '*') return true;
  if (!pattern.includes('*')) return pattern === value;
  const parts = pattern.split('*');
  let pos = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i]!;
    if (i === 0) {
      if (!value.startsWith(seg)) return false;
      pos = seg.length;
    } else if (i === parts.length - 1) {
      if (!value.endsWith(seg) || value.length - seg.length < pos) return false;
      pos = value.length;
    } else {
      const idx = value.indexOf(seg, pos);
      if (idx === -1) return false;
      pos = idx + seg.length;
    }
  }
  return true;
}

/**
 * Safe ReDoS-free wildcard pattern matcher for plugin hooks across all 9 lifecycle stages.
 */
export function matchesPluginHookPattern(pattern: string, stage: string, target: string): boolean {
  const norm = pattern.trim();
  if (!norm || norm === '*') return true;
  if (norm === stage) return true;
  if (target && (norm === target || norm === `${stage}:${target}`)) return true;
  if (norm.includes('*')) {
    if (matchWildcardSegment(norm, stage)) return true;
    if (target && matchWildcardSegment(norm, target)) return true;
    if (target && matchWildcardSegment(norm, `${stage}:${target}`)) return true;
    if (matchWildcardSegment(norm, `${stage}:`)) return true;
  }
  return false;
}

function trustTierRank(tier: PluginTrustTier): number {
  switch (tier) {
    case 'trusted':
      return 2;
    case 'limited':
      return 1;
    case 'untrusted':
      return 0;
  }
}

/**
 * Returns true whenever a reload lowers a bundle/plugin's effective trust tier
 * or removes any previously granted capability. In that case, a failed reload
 * must NEVER preserve the higher-privileged prior instance.
 */
export function isBundlePrivilegeDowngraded(
  priorTier: PluginTrustTier,
  priorCapabilities: BundleCapabilities,
  nextTier: PluginTrustTier,
  nextCapabilities: BundleCapabilities,
): boolean {
  if (trustTierRank(nextTier) < trustTierRank(priorTier)) {
    return true;
  }
  const hasRemoved = (prev: readonly string[], next: readonly string[]): boolean => {
    if (prev.length === 0) return false;
    const nextSet = new Set(next);
    return prev.some((cap) => !nextSet.has(cap));
  };
  return (
    hasRemoved(priorCapabilities.runtime, nextCapabilities.runtime)
    || hasRemoved(priorCapabilities.tools, nextCapabilities.tools)
    || hasRemoved(priorCapabilities.hooks, nextCapabilities.hooks)
    || hasRemoved(priorCapabilities.configDomains, nextCapabilities.configDomains)
    || hasRemoved(priorCapabilities.channels, nextCapabilities.channels)
  );
}

interface PatternOfHook {
  readonly source: string;
  readonly flags: string;
}

/** Of one that can't be used, why. */
function compiledOrWhy({ source, flags }: PatternOfHook): SafeRegex | string {
  return safeRegexOrWhy(source, { ignoreCase: flags.includes('i'), multiline: flags.includes('m'), dotAll: flags.includes('s') });
}

function compiledOrNull(pattern: PatternOfHook): SafeRegex | null {
  const compiled = compiledOrWhy(pattern);
  return typeof compiled === 'string' ? null : compiled;
}

/** `{ "regex": …, "flags": … }` in a condition. */
function regexObject({ regex, flags }: Readonly<Record<string, unknown>>): PatternOfHook | null {
  return typeof regex === 'string' ? { source: regex, flags: typeof flags === 'string' ? flags : '' } : null;
}

const REGEX_META_RE = /[\\^$*+?()[\]{}|.]/;

function hasUnescapedSlashOutsideCharClass(source: string): boolean {
  let escaped = false;
  let inCharClass = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '/') {
      return true;
    }
  }
  return false;
}

/** A text that is written as `/pattern/flags`. */
function regexLiteral(pattern: string, explicitRegexContext = false): PatternOfHook | null {
  if (pattern.length < 3 || !pattern.startsWith('/')) return null;
  const lastSlash = pattern.lastIndexOf('/');
  if (lastSlash <= 1) return null;
  const source = pattern.slice(1, lastSlash);
  if (hasUnescapedSlashOutsideCharClass(source)) return null;
  const flags = pattern.slice(lastSlash + 1);
  const allowedFlagRe = explicitRegexContext ? /^[imsgu]*$/ : /^[ims]*$/;
  if (!allowedFlagRe.test(flags)) return null;
  if (new Set(flags).size !== flags.length) return null;
  if (!explicitRegexContext) {
    // Reject ambiguous path-like strings such as "/tmp/", "/var/m", or "/etc/s"
    if (flags.includes('m') && !source.includes('^') && !source.includes('$')) return null;
    if (flags.includes('s') && !source.includes('.')) return null;
    if (flags.length === 0 && !REGEX_META_RE.test(source)) return null;
  }
  return { source, flags };
}

function parseRegexLiteral(pattern: string, explicitRegexContext?: boolean): SafeRegex | null {
  const literal = regexLiteral(pattern, explicitRegexContext);
  return literal && compiledOrNull(literal);
}

/** Comparing so many characters takes less than a millisecond. */
const COMPARISONS_PER_STEP = 65_536;

/** With `isPath`, a backslash in the value is part of a name, except in a path of Windows. A rule can be written with either. */
function* matchGlobPattern(pattern: string, value: string, isPath = false): FitSteps {
  const inSlashes = pattern.replaceAll('\\', '/');
  if (!isPath) return yield* globFits(inSlashes, value.replaceAll('\\', '/'));
  const path = slashesOfCall(value);
  return (yield* globFits(inSlashes, path)) || (inSlashes !== pattern && (yield* globFits(pattern, path)));
}

function* globFits(normPat: string, normVal: string): FitSteps {
  if (normPat === '*' || normPat === '**') return true;
  if (!normPat.includes('*') && !normPat.includes('?')) {
    return normPat === normVal;
  }
  const p = normPat.replace(/\*+/g, '*');
  if (p === '*') return true;
  // Two pointers and no backtracking further than the last '*'.
  let pi = 0;
  let vi = 0;
  let starPi = -1;
  let starVi = 0;
  const pLen = p.length;
  const vLen = normVal.length;
  let compared = 0;
  while (vi < vLen) {
    compared += 1;
    if (compared % COMPARISONS_PER_STEP === 0) yield;
    if (pi < pLen && (p[pi] === '?' || p[pi] === normVal[vi])) {
      pi += 1;
      vi += 1;
    } else if (pi < pLen && p[pi] === '*') {
      starPi = pi;
      starVi = vi;
      pi += 1;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      starVi += 1;
      vi = starVi;
    } else {
      return false;
    }
  }
  while (pi < pLen && p[pi] === '*') {
    pi += 1;
  }
  return pi === pLen;
}

interface MatchSingleValueOptions {
  readonly allowRegexLiteral?: boolean | undefined;
  readonly explicitRegexContext?: boolean | undefined;
  /** The value is the path of a call. */
  readonly isPath?: boolean | undefined;
}

function* matchSingleValue(actual: unknown, expected: unknown, opts?: MatchSingleValueOptions): FitSteps {
  if (Array.isArray(expected)) {
    return yield* someFits(expected, (item) => matchSingleValue(actual, item, opts));
  }
  if (typeof expected === 'string') {
    const actualStr = typeof actual === 'string'
      ? actual
      : (typeof actual === 'number' || typeof actual === 'boolean')
        ? String(actual)
        : undefined;
    if (actualStr === undefined) return false;
    if (opts?.allowRegexLiteral !== false) {
      const regexLit = parseRegexLiteral(expected, opts?.explicitRegexContext);
      if (regexLit) return yield* regexLit.testSteps(actualStr);
    }
    if (expected.includes('*') || expected.includes('?')) {
      return yield* matchGlobPattern(expected, actualStr, opts?.isPath);
    }
    return actualStr === expected;
  }
  if (typeof expected === 'number' || typeof expected === 'boolean' || expected === null) {
    return actual === expected;
  }
  if (expected && typeof expected === 'object') {
    const expObj = expected as Record<string, unknown>;
    const asRegex = regexObject(expObj);
    if (asRegex) {
      const re = compiledOrNull(asRegex);
      return re !== null && typeof actual === 'string' && (yield* re.testSteps(actual));
    }
    if (typeof expObj['glob'] === 'string') {
      return typeof actual === 'string' && (yield* matchGlobPattern(expObj['glob'], actual, opts?.isPath));
    }
    if (typeof expObj['includes'] === 'string') {
      return typeof actual === 'string' && actual.includes(expObj['includes']);
    }
    if (Object.hasOwn(expObj, 'equals')) {
      return actual === expObj['equals'];
    }
    if (Object.hasOwn(expObj, 'not')) {
      return !(yield* matchSingleValue(actual, expObj['not'], opts));
    }
    if (actual && typeof actual === 'object' && !Array.isArray(actual)) {
      const actualObj = actual as Record<string, unknown>;
      for (const [k, v] of Object.entries(expObj)) {
        if (FORBIDDEN_JSON_KEYS.has(k)) continue;
        if (!(yield* matchSingleValue(actualObj[k], v))) return false;
      }
      return true;
    }
  }
  return false;
}

function readDotPath(obj: Readonly<Record<string, unknown>>, dotPath: string): unknown {
  const parts = dotPath.split('.');
  let cur: unknown = obj;
  for (const part of parts) {
    if (!part || FORBIDDEN_JSON_KEYS.has(part)) return undefined;
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

const PATH_FIELDS = ['path', 'filePath', 'file_path', 'targetPath', 'target_path'] as const;
const PATH_FIELD_SET: ReadonlySet<string> = new Set(PATH_FIELDS);
/** With these a condition is about every path an event names. */
const PATH_KEYS: ReadonlySet<string> = new Set(['path', 'paths', 'filePath', 'targetPath']);

/** "Anything but": it is about the files of a call, not about the folder the call happens in. */
const isAllBut = (expected: unknown): boolean =>
  typeof expected === 'object' && expected !== null && Object.hasOwn(expected, 'not');

/** The paths an event names, and with `withFolder` the folder it happens in. */
function collectPayloadPaths(payload: Readonly<Record<string, unknown>>, withFolder: boolean): string[] {
  const out: string[] = [];
  const pushStr = (v: unknown): void => {
    if (typeof v === 'string' && v.trim().length > 0) out.push(v.trim());
  };
  const pushFromObj = (obj: Readonly<Record<string, unknown>>): void => {
    for (const k of PATH_FIELDS) pushStr(obj[k]);
    for (const k of ['paths', 'files', 'targetPaths'] as const) {
      const arr = obj[k];
      if (Array.isArray(arr)) {
        for (const item of arr) pushStr(item);
      }
    }
  };
  pushFromObj(payload);
  for (const nestedKey of ['input', 'rawInput', 'args'] as const) {
    const nested = payload[nestedKey];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      pushFromObj(nested as Record<string, unknown>);
      pushStr((nested as Record<string, unknown>)['cwd']);
    }
  }
  if (withFolder) pushStr(payload['cwd']);
  return out;
}

function collectPayloadCommands(payload: Readonly<Record<string, unknown>>): string[] {
  const out: string[] = [];
  const pushStr = (v: unknown): void => {
    if (typeof v === 'string' && v.trim().length > 0) out.push(v.trim());
  };
  pushStr(payload['command']);
  pushStr(payload['cmd']);
  for (const nestedKey of ['input', 'rawInput', 'args'] as const) {
    const nested = payload[nestedKey];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const rec = nested as Record<string, unknown>;
      pushStr(rec['command']);
      pushStr(rec['cmd']);
    }
  }
  return out;
}

/**
 * Evaluate a declarative `hook-pack` entry's `match` predicate against a live hook event payload.
 * All keys in `match` use AND semantics; array values within a key use OR semantics.
 * Supports tool names, paths (glob/exact/regex), commands, regex patterns, and arbitrary event properties.
 * `attachedFolders` gives the folders the session has besides its own; a path of a rule counts from each.
 * Everything else goes on while it looks through a long text. Stopped in between, it says that it doesn't match.
 */
export async function matchesHookPackPredicate(
  match: Readonly<Record<string, unknown>> | undefined,
  payload: Readonly<Record<string, unknown>>,
  stage: PluginHookStage,
  target: string,
  attachedFolders?: () => readonly string[],
  stop?: AbortSignal,
): Promise<boolean> {
  if (!match) return true;
  try {
    return await doInSteps(predicateSteps(match, payload, stage, target, attachedFolders), stop);
  } catch (err) {
    if (stop?.aborted) return false;
    throw err;
  }
}

function* predicateSteps(
  match: Readonly<Record<string, unknown>>,
  payload: Readonly<Record<string, unknown>>,
  stage: PluginHookStage,
  target: string,
  attachedFolders?: () => readonly string[],
): FitSteps {
  const entries = Object.entries(match).filter(([k]) => !FORBIDDEN_JSON_KEYS.has(k));
  if (entries.length === 0) return true;
  let knownFolders: readonly string[] | undefined;
  const folders = (): readonly string[] => {
    const own = payload['cwd'] ?? payload['workspaceRoot'];
    return (knownFolders ??= typeof own === 'string' && own.trim() ? [own.trim(), ...(attachedFolders?.() ?? [])] : []);
  };
  const fitsPath = (path: string, expected: unknown): FitSteps =>
    pathFits(path, expected, folders(), (value, wanted) => matchSingleValue(value, wanted, { allowRegexLiteral: false, isPath: true }));

  for (const [key, expected] of entries) {
    if (key === 'stage' || key === 'stages') {
      if (!(yield* matchSingleValue(stage, expected))) return false;
      continue;
    }
    if (key === 'tool' || key === 'toolName' || key === 'tools') {
      const trimmedTarget = target.trim();
      const toolCandidate = trimmedTarget
        ? trimmedTarget
        : typeof payload['toolName'] === 'string' && payload['toolName'].trim()
          ? payload['toolName'].trim()
          : '';
      if (!(yield* matchSingleValue(toolCandidate, expected))) return false;
      continue;
    }
    if (PATH_KEYS.has(key)) {
      if (!(yield* someFits(collectPayloadPaths(payload, !isAllBut(expected)), (p) => fitsPath(p, expected)))) return false;
      continue;
    }
    if (key === 'command' || key === 'commands') {
      if (!(yield* someFits(collectPayloadCommands(payload), (c) => matchSingleValue(c, expected)))) return false;
      continue;
    }
    if (key === 'regex' || key === 'pattern') {
      const candidates: string[] = [];
      if (target) candidates.push(target);
      candidates.push(...collectPayloadCommands(payload));
      for (const path of collectPayloadPaths(payload, true)) candidates.push(...nearForms(path, folders()));
      for (const k of ['summary', 'prompt', 'detail', 'error'] as const) {
        if (typeof payload[k] === 'string' && payload[k]) candidates.push(payload[k] as string);
      }
      if (candidates.length === 0) {
        try {
          candidates.push(JSON.stringify(payload));
        } catch {
          // ignore
        }
      }
      const matcher = typeof expected === 'string' && parseRegexLiteral(expected, true) === null
        ? { regex: expected }
        : expected;
      if (!(yield* someFits(candidates, (c) => matchSingleValue(c, matcher, { explicitRegexContext: true })))) return false;
      continue;
    }

    // Generic event property lookup (dot-path or top-level / nested input / rawInput).
    // Protected lifecycle/routing/identity envelope keys MUST only read from the trusted top-level payload.
    let actual: unknown = key.includes('.') ? readDotPath(payload, key) : payload[key];
    if (actual === undefined && !key.includes('.') && !PROTECTED_HOOK_ENVELOPE_MATCH_KEYS.has(key)) {
      for (const nestedKey of ['input', 'rawInput', 'args'] as const) {
        const nested = payload[nestedKey];
        if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
          const candidate = (nested as Record<string, unknown>)[key];
          if (candidate !== undefined) {
            actual = candidate;
            break;
          }
        }
      }
    }
    const isPath = PATH_FIELD_SET.has(key.slice(key.lastIndexOf('.') + 1));
    const fits = function* (value: unknown): FitSteps {
      if (!isPath || typeof value !== 'string') return yield* matchSingleValue(value, expected);
      return (yield* fitsPath(value, expected)) || (!isAllBut(expected) && (yield* matchSingleValue(value, expected)));
    };
    if (!(yield* Array.isArray(actual) ? someFits(actual, fits) : fits(actual))) return false;
  }
  return true;
}

function* unusable(pattern: PatternOfHook | null, written: string): Generator<string, void> {
  const compiled = pattern && compiledOrWhy(pattern);
  if (typeof compiled === 'string') yield `the pattern "${shortTitle(written, 80)}": ${compiled}.`;
}

/** The patterns in what is expected of a value that can't be used. It goes through it as `matchSingleValue` does. */
function* unusableIn(expected: unknown, opts?: MatchSingleValueOptions): Generator<string, void> {
  if (Array.isArray(expected)) {
    for (const item of expected) yield* unusableIn(item, opts);
    return;
  }
  if (typeof expected === 'string') {
    if (opts?.allowRegexLiteral !== false) yield* unusable(regexLiteral(expected, opts?.explicitRegexContext), expected);
    return;
  }
  if (!expected || typeof expected !== 'object') return;
  const rule = expected as Readonly<Record<string, unknown>>;
  const asRegex = regexObject(rule);
  if (asRegex) yield* unusable(asRegex, asRegex.source);
  else if (typeof rule['glob'] !== 'string' && typeof rule['includes'] !== 'string' && !Object.hasOwn(rule, 'equals')) {
    if (Object.hasOwn(rule, 'not')) yield* unusableIn(rule['not'], opts);
    else for (const value of Object.values(rule)) yield* unusableIn(value);
  }
}

function* unusablePatterns(match: Readonly<Record<string, unknown>>): Generator<string, void> {
  for (const [key, expected] of Object.entries(match)) {
    if (key === 'regex' || key === 'pattern') {
      yield* unusableIn(typeof expected === 'string' && !regexLiteral(expected, true) ? { regex: expected } : expected, { explicitRegexContext: true });
    } else yield* unusableIn(expected, { allowRegexLiteral: !PATH_KEYS.has(key) && !PATH_FIELD_SET.has(key.slice(key.lastIndexOf('.') + 1)) });
  }
}

const unusableByMatch = new WeakMap<object, readonly string[]>();

/** The patterns in the conditions of these hooks that can't be used, a sentence with the reason for each. */
export function unusableConditions(
  hooks: readonly { readonly id?: string; readonly pattern: string; readonly match?: Readonly<Record<string, unknown>> | undefined }[],
): readonly string[] {
  return hooks.flatMap(({ id, pattern, match }) => {
    if (!match) return [];
    let found = unusableByMatch.get(match);
    if (!found) {
      found = [...unusablePatterns(match)];
      unusableByMatch.set(match, found);
    }
    return found.map((why) => `Its hook ${id === undefined ? `for ${pattern}` : `"${id}"`} can't use ${why}`);
  });
}

export interface ActivatedSkillEntry {
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly path: string;
  readonly frontmatter?: Readonly<Record<string, unknown>> | undefined;
}

export interface ActivatedSkillBundle {
  readonly id: string;
  readonly manifest: BundleManifestV1;
  readonly trustTier: PluginTrustTier;
  readonly installDir: string;
  readonly skills: readonly ActivatedSkillEntry[];
  readonly grantedCapabilities: BundleCapabilities;
}

export type HookPackEntryType = 'rule' | 'block' | 'warn' | 'log' | 'command' | 'prompt';
export type HookPackEntryAction = 'allow' | 'deny' | 'warn' | 'log';

export interface ActivatedHookPackEntry {
  readonly id: string;
  readonly stage: PluginHookStage;
  readonly pattern: string;
  readonly type: HookPackEntryType;
  readonly action?: HookPackEntryAction | undefined;
  readonly message?: string | undefined;
  readonly prompt?: string | undefined;
  readonly match?: Readonly<Record<string, unknown>> | undefined;
  readonly command?: string | undefined;
  /** When its command is ended. Without it, the command runs to its end. */
  readonly timeoutMs?: number | undefined;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface ActivatedHookPackBundle {
  readonly id: string;
  readonly manifest: BundleManifestV1;
  readonly trustTier: PluginTrustTier;
  readonly installDir: string;
  readonly hooks: readonly ActivatedHookPackEntry[];
  readonly grantedCapabilities: BundleCapabilities;
}

export interface ActivatedPolicyPackBundle {
  readonly id: string;
  readonly manifest: BundleManifestV1;
  readonly trustTier: PluginTrustTier;
  readonly installDir: string;
  readonly policy: Readonly<Record<string, unknown>>;
  readonly rules: readonly Readonly<Record<string, unknown>>[];
  readonly grantedCapabilities: BundleCapabilities;
}

export interface BundleActivationCallbacks {
  readonly onActivateSkillBundle?: ((bundle: ActivatedSkillBundle) => void | Promise<void>) | undefined;
  readonly onDeactivateSkillBundle?: ((bundleId: string) => void | Promise<void>) | undefined;
  readonly onActivateHookPackBundle?: ((bundle: ActivatedHookPackBundle) => void | Promise<void>) | undefined;
  readonly onDeactivateHookPackBundle?: ((bundleId: string) => void | Promise<void>) | undefined;
  readonly onActivatePolicyPackBundle?: ((bundle: ActivatedPolicyPackBundle) => void | Promise<void>) | undefined;
  readonly onDeactivatePolicyPackBundle?: ((bundleId: string) => void | Promise<void>) | undefined;
}

export interface BundleRuntimeStatusEntry {
  readonly id: string;
  readonly name: string;
  readonly displayName?: string | undefined;
  readonly kind: NonPluginBundleKind;
  readonly version: string;
  readonly trustTier: PluginTrustTier;
  readonly state: 'active' | 'quarantined' | 'error' | 'disabled';
  readonly reason?: string | undefined;
  /** This version did not start, and the one before goes on running. */
  readonly olderRuns?: boolean | undefined;
  readonly hooks: readonly string[];
}

export interface BundleActivationLoaderOptions {
  readonly ecosystemDir: string;
  readonly trustStorePath: string;
  readonly allowThirdPartyPlugins?: boolean | undefined;
  readonly allowUnverifiedTrusted?: boolean | undefined;
  readonly allowedPlugins?: readonly string[] | undefined;
  readonly runtimeVersion?: string | undefined;
  /** Unloaded by the owner, as `kind:id`; they are not loaded. */
  readonly unwanted?: ReadonlySet<string> | undefined;
  readonly callbacks?: BundleActivationCallbacks | undefined;
}

type ActiveBundleRecord =
  | {
      readonly kind: 'skill';
      readonly id: string;
      readonly displayName: string;
      readonly version: string;
      readonly trustTier: PluginTrustTier;
      readonly fingerprint: string;
      readonly bundle: ActivatedSkillBundle;
    }
  | {
      readonly kind: 'hook-pack';
      readonly id: string;
      readonly displayName: string;
      readonly version: string;
      readonly trustTier: PluginTrustTier;
      readonly fingerprint: string;
      readonly bundle: ActivatedHookPackBundle;
    }
  | {
      readonly kind: 'policy-pack';
      readonly id: string;
      readonly displayName: string;
      readonly version: string;
      readonly trustTier: PluginTrustTier;
      readonly fingerprint: string;
      readonly bundle: ActivatedPolicyPackBundle;
    };

function escapesDir(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return !rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel);
}

function resolveConfinedInstallDir(ecosystemDir: string, rawInstallDir: string): string | undefined {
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

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > 32) return undefined;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => sanitizeJsonValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_JSON_KEYS.has(k)) continue;
    out[k] = sanitizeJsonValue(v, depth + 1);
  }
  return out;
}

function readConfinedTextFile(rootReal: string, relPath: string): string {
  const normalized = relPath.replaceAll('\\', '/');
  if (!normalized || normalized.startsWith('/') || normalized.includes('\0')) {
    throw new Error(`Unsafe bundle file path: "${relPath}"`);
  }
  const segs = normalized.split('/');
  let cur = rootReal;
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..' || seg.toLowerCase() === '.git') {
      throw new Error(`Refused bundle file path segment in "${relPath}"`);
    }
    cur = join(cur, seg);
    const st = lstatSync(cur);
    if (st.isSymbolicLink()) {
      throw new Error(`Refused symlink inside bundle directory: "${relPath}"`);
    }
  }
  const finalStat = lstatSync(cur);
  if (!finalStat.isFile()) {
    throw new Error(`Bundle path "${relPath}" is not a regular file.`);
  }
  if (finalStat.size > MAX_BUNDLE_DOC_BYTES) {
    throw new Error(`Bundle file "${relPath}" exceeds ${MAX_BUNDLE_DOC_BYTES} byte limit.`);
  }
  const real = realpathSync(cur);
  if (escapesDir(rootReal, real)) {
    throw new Error(`Bundle file "${relPath}" escapes bundle directory.`);
  }
  return readRegularFileNoFollow(real, MAX_BUNDLE_DOC_BYTES).toString('utf8');
}

function readVerifiedSnapshotText(snapshot: CapturedPluginDirectorySnapshot, relPath: string): string {
  const bytes = readSnapshotFile(snapshot, relPath, MAX_BUNDLE_DOC_BYTES);
  if (!bytes) throw new Error(`Bundle file "${relPath}" is missing from verified snapshot.`);
  return bytes.toString('utf8');
}

function parseMarkdownFrontmatter(raw: string): {
  readonly frontmatter: Readonly<Record<string, unknown>>;
  readonly body: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) {
    return { frontmatter: {}, body: raw.trim() };
  }
  const fmBlock = match[1]!;
  const body = match[2]!.trim();
  const frontmatter: Record<string, unknown> = {};
  let currentListKey: string | undefined;

  for (const rawLine of fmBlock.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('- ') && currentListKey) {
      const arr = Array.isArray(frontmatter[currentListKey])
        ? (frontmatter[currentListKey] as string[])
        : [];
      arr.push(line.slice(2).trim().replace(/^["']|["']$/g, ''));
      frontmatter[currentListKey] = arr;
      continue;
    }
    currentListKey = undefined;
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim();
    if (!key || FORBIDDEN_JSON_KEYS.has(key)) continue;
    const valRaw = line.slice(colonIdx + 1).trim();
    if (!valRaw) {
      frontmatter[key] = [];
      currentListKey = key;
      continue;
    }
    if (valRaw.startsWith('[') && valRaw.endsWith(']')) {
      const inner = valRaw.slice(1, -1).trim();
      frontmatter[key] = inner
        ? inner.split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
        : [];
      continue;
    }
    if (valRaw === 'true' || valRaw === 'false') {
      frontmatter[key] = valRaw === 'true';
      continue;
    }
    frontmatter[key] = valRaw.replace(/^["']|["']$/g, '');
  }
  const texts = textsInHead(fmBlock);
  for (const key of ['name', 'description']) {
    const text = texts.get(key);
    if (text === undefined) delete frontmatter[key];
    else frontmatter[key] = text;
  }
  return { frontmatter, body };
}

function collectMarkdownPaths(rootReal: string, subDirRel: string, out: string[]): void {
  const absDir = join(rootReal, subDirRel);
  if (!existsSync(absDir)) return;
  const dirStat = lstatSync(absDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Refused non-directory or symlink at "${subDirRel}"`);
  }
  const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.toLowerCase() === '.git') {
      throw new Error(`Refused ".git" entry inside bundle directory.`);
    }
    const rel = `${subDirRel}/${entry.name}`;
    const abs = join(rootReal, rel);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) {
      throw new Error(`Refused symlink inside bundle directory: "${rel}"`);
    }
    if (st.isDirectory()) {
      collectMarkdownPaths(rootReal, rel, out);
    } else if (st.isFile() && extname(entry.name).toLowerCase() === '.md') {
      out.push(rel);
    }
  }
}

/** Without the texts that lie in the folder of a skill: they belong to that skill, and are none of their own. */
function skillTextsOf(paths: readonly string[]): readonly string[] {
  const isMain = (path: string): boolean => /(?:^|\/)SKILL\.md$/i.test(path);
  const folders = new Set(paths.filter(isMain).map((path) => dirname(path)));
  const isBeside = (path: string): boolean => {
    // In `skills` itself lie the folders of all of them.
    for (let folder = dirname(path); folder !== 'skills' && folder !== '.'; folder = dirname(folder)) if (folders.has(folder)) return true;
    return false;
  };
  return paths.filter((path) => isMain(path) || !isBeside(path));
}

export function parseSkillBundleFromDir(
  installDir: string,
  manifest: BundleManifestV1,
  rawBundleManifest: Readonly<Record<string, unknown>>,
  verifiedSnapshot?: CapturedPluginDirectorySnapshot,
): readonly ActivatedSkillEntry[] {
  const rootReal = verifiedSnapshot ? verifiedSnapshot.rootRealpath : realpathSync(resolve(installDir));
  const readDoc = (relPath: string): string =>
    verifiedSnapshot ? readVerifiedSnapshotText(verifiedSnapshot, relPath) : readConfinedTextFile(rootReal, relPath);
  const hasDoc = (relPath: string): boolean =>
    verifiedSnapshot ? hasSnapshotFile(verifiedSnapshot, relPath) : existsSync(join(rootReal, relPath));
  const entries: ActivatedSkillEntry[] = [];

  const mdPaths: string[] = [];
  if (hasDoc('SKILL.md')) {
    mdPaths.push('SKILL.md');
  }
  if (verifiedSnapshot) {
    const allRel = Object.keys(verifiedSnapshot.files).sort((a, b) => a.localeCompare(b));
    for (const rel of allRel) {
      if (rel.startsWith('skills/') && extname(rel).toLowerCase() === '.md') {
        mdPaths.push(rel);
      }
    }
  } else if (existsSync(join(rootReal, 'skills'))) {
    collectMarkdownPaths(rootReal, 'skills', mdPaths);
  }

  for (const relPath of skillTextsOf(mdPaths)) {
    const raw = readDoc(relPath);
    const { frontmatter, body } = parseMarkdownFrontmatter(raw);
    const fmName = typeof frontmatter['name'] === 'string' && frontmatter['name'].trim()
      ? frontmatter['name'].trim()
      : relPath === 'SKILL.md'
        ? manifest.name
        : relPath.replace(/^skills\//, '').replace(/\/SKILL\.md$/i, '').replace(/\.md$/i, '');
    const fmDesc = typeof frontmatter['description'] === 'string' && frontmatter['description'].trim()
      ? frontmatter['description'].trim()
      : manifest.description;
    entries.push({
      name: fmName,
      description: fmDesc,
      content: body,
      path: relPath,
      ...(Object.keys(frontmatter).length > 0 ? { frontmatter } : {}),
    });
  }

  for (const jsonName of ['skills.json', 'skill.json'] as const) {
    if (!hasDoc(jsonName)) continue;
    const parsed = sanitizeJsonValue(JSON.parse(readDoc(jsonName)));
    const items = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>)['skills'])
        ? ((parsed as Record<string, unknown>)['skills'] as unknown[])
        : parsed && typeof parsed === 'object'
          ? [parsed]
          : [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const content =
        typeof rec['content'] === 'string'
          ? rec['content']
          : typeof rec['prompt'] === 'string'
            ? rec['prompt']
            : typeof rec['instructions'] === 'string'
              ? rec['instructions']
              : '';
      if (!content.trim()) continue;
      entries.push({
        name: typeof rec['name'] === 'string' && rec['name'].trim() ? rec['name'].trim() : `${manifest.id}-${i + 1}`,
        description:
          typeof rec['description'] === 'string' && rec['description'].trim()
            ? rec['description'].trim()
            : manifest.description,
        content,
        path: jsonName,
      });
    }
  }

  // Fallback to inline prompt/instructions in goodvibes-bundle.json
  if (entries.length === 0) {
    const inlineContent =
      typeof rawBundleManifest['instructions'] === 'string'
        ? rawBundleManifest['instructions']
        : typeof rawBundleManifest['prompt'] === 'string'
          ? rawBundleManifest['prompt']
          : '';
    if (inlineContent.trim()) {
      entries.push({
        name: manifest.name,
        description: manifest.description,
        content: inlineContent.trim(),
        path: 'goodvibes-bundle.json',
      });
    }
  }

  if (entries.length === 0) {
    throw new Error(`Skill bundle "${manifest.id}" contains no SKILL.md, skills/*.md, or skills.json entries.`);
  }
  return entries;
}

export function parseHookPackBundleFromDir(
  installDir: string,
  manifest: BundleManifestV1,
  rawBundleManifest: Readonly<Record<string, unknown>>,
  guard: BundleCapabilityGuard,
  trustTier?: PluginTrustTier,
  verifiedSnapshot?: CapturedPluginDirectorySnapshot,
): readonly ActivatedHookPackEntry[] {
  const rootReal = verifiedSnapshot ? verifiedSnapshot.rootRealpath : realpathSync(resolve(installDir));
  const readDoc = (relPath: string): string =>
    verifiedSnapshot ? readVerifiedSnapshotText(verifiedSnapshot, relPath) : readConfinedTextFile(rootReal, relPath);
  const hasDoc = (relPath: string): boolean =>
    verifiedSnapshot ? hasSnapshotFile(verifiedSnapshot, relPath) : existsSync(join(rootReal, relPath));
  let rawHooks: unknown;

  if (hasDoc('hooks.json')) {
    const parsed = sanitizeJsonValue(JSON.parse(readDoc('hooks.json')));
    if (Array.isArray(parsed)) {
      rawHooks = parsed;
    } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>)['hooks'])) {
      rawHooks = (parsed as Record<string, unknown>)['hooks'];
    } else {
      throw new Error(`Hook-pack bundle "${manifest.id}" hooks.json must be an array or { hooks: [...] }.`);
    }
  } else if (Array.isArray(rawBundleManifest['hooks'])) {
    rawHooks = sanitizeJsonValue(rawBundleManifest['hooks']);
  } else {
    throw new Error(`Hook-pack bundle "${manifest.id}" missing hooks.json (or inline hooks array).`);
  }

  const list = rawHooks as unknown[];
  if (list.length === 0) {
    throw new Error(`Hook-pack bundle "${manifest.id}" defines zero hooks.`);
  }

  guard.enforce('runtime', 'register.hook');

  const entries: ActivatedHookPackEntry[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`Hook-pack bundle "${manifest.id}" entry #${i} must be an object.`);
    }
    const rec = item as Record<string, unknown>;
    const rawStage = typeof rec['stage'] === 'string' ? rec['stage'].trim() : '';
    const rawPattern = typeof rec['pattern'] === 'string' ? rec['pattern'].trim() : '';
    const inferredStage = rawStage || (rawPattern.includes(':') ? rawPattern.split(':', 1)[0]!.trim() : rawPattern);
    if (!isPluginHookStage(inferredStage)) {
      throw new Error(
        `Hook-pack bundle "${manifest.id}" entry #${i} has invalid hook stage "${inferredStage}".`,
      );
    }
    const stage: PluginHookStage = inferredStage;
    const pattern = rawPattern || stage;

    const rawType = typeof rec['type'] === 'string' ? rec['type'].trim() : 'rule';
    if (!ALLOWED_HOOK_PACK_TYPES.has(rawType)) {
      throw new Error(`Hook-pack bundle "${manifest.id}" entry #${i} has invalid hook type "${rawType}".`);
    }
    const type = rawType as HookPackEntryType;
    if ((type === 'command' || type === 'prompt') && trustTier !== 'trusted') {
      throw new PluginTierRefusalError(
        `Hook-pack bundle "${manifest.id}" entry #${i} of type "${type}" requires "trusted" tier (current tier: ${trustTier ?? 'untrusted'}).`,
        `register.hook:${type}`,
        'trusted',
      );
    }
    if (type === 'command') {
      guard.enforce('runtime', 'shell.exec');
    }

    if (
      !guard.allows('hooks', pattern)
      && !guard.allows('hooks', stage)
      && !guard.allows('hooks', '*')
    ) {
      guard.enforce('hooks', pattern);
    }

    let action: HookPackEntryAction | undefined;
    if (rec['action'] !== undefined) {
      if (typeof rec['action'] !== 'string' || !ALLOWED_HOOK_PACK_ACTIONS.has(rec['action'])) {
        throw new Error(`Hook-pack bundle "${manifest.id}" entry #${i} has invalid action "${String(rec['action'])}".`);
      }
      action = rec['action'] as HookPackEntryAction;
    } else if (type === 'block') {
      action = 'deny';
    } else if (type === 'warn') {
      action = 'warn';
    } else if (type === 'log') {
      action = 'log';
    }

    const id = typeof rec['id'] === 'string' && rec['id'].trim() ? rec['id'].trim() : `${manifest.id}-hook-${i + 1}`;
    const message =
      typeof rec['message'] === 'string' && rec['message'].trim()
        ? rec['message'].trim()
        : typeof rec['reason'] === 'string' && rec['reason'].trim()
          ? rec['reason'].trim()
          : undefined;
    const match =
      rec['match'] && typeof rec['match'] === 'object' && !Array.isArray(rec['match'])
        ? (rec['match'] as Record<string, unknown>)
        : undefined;
    const command = typeof rec['command'] === 'string' && rec['command'].trim() ? rec['command'].trim() : undefined;
    const prompt =
      typeof rec['prompt'] === 'string' && rec['prompt'].trim()
        ? rec['prompt'].trim()
        : typeof rec['additionalContext'] === 'string' && rec['additionalContext'].trim()
          ? rec['additionalContext'].trim()
          : typeof rec['content'] === 'string' && rec['content'].trim()
            ? rec['content'].trim()
            : undefined;

    entries.push({
      id,
      stage,
      pattern,
      type,
      ...(action !== undefined ? { action } : {}),
      ...(message !== undefined ? { message } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(match !== undefined ? { match } : {}),
      ...(command !== undefined ? { command } : {}),
      ...timeLimit(rec['timeoutMs']),
      raw: rec,
    });
  }
  return entries;
}

export function parsePolicyPackBundleFromDir(
  installDir: string,
  manifest: BundleManifestV1,
  rawBundleManifest: Readonly<Record<string, unknown>>,
  verifiedSnapshot?: CapturedPluginDirectorySnapshot,
): {
  readonly policy: Readonly<Record<string, unknown>>;
  readonly rules: readonly Readonly<Record<string, unknown>>[];
} {
  const rootReal = verifiedSnapshot ? verifiedSnapshot.rootRealpath : realpathSync(resolve(installDir));
  const readDoc = (relPath: string): string =>
    verifiedSnapshot ? readVerifiedSnapshotText(verifiedSnapshot, relPath) : readConfinedTextFile(rootReal, relPath);
  const hasDoc = (relPath: string): boolean =>
    verifiedSnapshot ? hasSnapshotFile(verifiedSnapshot, relPath) : existsSync(join(rootReal, relPath));
  let policyObj: Record<string, unknown> | undefined;

  if (hasDoc('policy.json')) {
    const parsed = sanitizeJsonValue(JSON.parse(readDoc('policy.json')));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Policy-pack bundle "${manifest.id}" policy.json must be a JSON object.`);
    }
    policyObj = parsed as Record<string, unknown>;
  } else if (hasDoc('rules.json')) {
    const parsed = sanitizeJsonValue(JSON.parse(readDoc('rules.json')));
    if (Array.isArray(parsed)) {
      policyObj = { rules: parsed };
    } else if (parsed && typeof parsed === 'object') {
      policyObj = parsed as Record<string, unknown>;
    } else {
      throw new Error(`Policy-pack bundle "${manifest.id}" rules.json must be a JSON object or array.`);
    }
  } else if (rawBundleManifest['policy'] && typeof rawBundleManifest['policy'] === 'object' && !Array.isArray(rawBundleManifest['policy'])) {
    policyObj = sanitizeJsonValue(rawBundleManifest['policy']) as Record<string, unknown>;
  } else if (Array.isArray(rawBundleManifest['rules'])) {
    policyObj = { rules: sanitizeJsonValue(rawBundleManifest['rules']) };
  }

  if (!policyObj) {
    throw new Error(`Policy-pack bundle "${manifest.id}" missing policy.json, rules.json, or inline policy.`);
  }

  const rawRules = policyObj['rules'];
  const rules: Readonly<Record<string, unknown>>[] = [];
  if (rawRules !== undefined) {
    if (!Array.isArray(rawRules)) {
      throw new Error(`Policy-pack bundle "${manifest.id}" policy.rules must be an array.`);
    }
    for (let i = 0; i < rawRules.length; i += 1) {
      const r = rawRules[i];
      if (!r || typeof r !== 'object' || Array.isArray(r)) {
        throw new Error(`Policy-pack bundle "${manifest.id}" policy.rules[${i}] must be an object.`);
      }
      rules.push(r as Record<string, unknown>);
    }
  }
  return { policy: policyObj, rules };
}

function bundleMapKey(kind: NonPluginBundleKind, id: string): string {
  return `${kind}:${id}`;
}

function unloaded({ reason: _, ...status }: Omit<BundleRuntimeStatusEntry, 'state' | 'hooks'>): BundleRuntimeStatusEntry {
  return { ...status, state: 'disabled', reason: UNLOADED, hooks: [] };
}

function readBundleManifestFromSnapshot(
  snapshot: CapturedPluginDirectorySnapshot,
): { readonly ok: true; readonly manifest: BundleManifestV1; readonly raw: Record<string, unknown> } | { readonly ok: false; readonly reason: string } {
  if (!hasSnapshotFile(snapshot, 'goodvibes-bundle.json')) {
    return { ok: false, reason: 'Missing goodvibes-bundle.json in installed bundle directory.' };
  }
  const bytes = snapshot.fileContents['goodvibes-bundle.json'];
  if (!bytes || bytes.byteLength > MAX_MANIFEST_BYTES) {
    return { ok: false, reason: `goodvibes-bundle.json exceeded ${MAX_MANIFEST_BYTES} byte limit.` };
  }
  try {
    const parsed = JSON.parse(bytes.toString('utf8')) as unknown;
    const validated = validateBundleManifest(parsed);
    if (!validated.ok) {
      return { ok: false, reason: `Invalid bundle manifest: ${validated.errors.join('; ')}` };
    }
    return { ok: true, manifest: validated.manifest, raw: parsed as Record<string, unknown> };
  } catch (err) {
    return { ok: false, reason: `Failed to parse goodvibes-bundle.json: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Trust-verified loader and lifecycle manager for non-`plugin` bundle kinds
 * (`skill`, `hook-pack`, and `policy-pack`), composed inside `PluginRuntimeHost`.
 */
export class BundleActivationLoader {
  private readonly ecosystemDir: string;
  private readonly trustStorePath: string;
  private readonly allowThirdPartyPlugins: boolean;
  private readonly allowUnverifiedTrusted: boolean;
  private readonly allowedPluginsSet: ReadonlySet<string> | undefined;
  private readonly runtimeVersion: string;
  private readonly unwanted: ReadonlySet<string> | undefined;
  private readonly callbacks: BundleActivationCallbacks;

  private readonly activeBundles = new Map<string, ActiveBundleRecord>();
  private readonly statuses = new Map<string, BundleRuntimeStatusEntry>();
  private pendingOp: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(options: BundleActivationLoaderOptions) {
    this.ecosystemDir = options.ecosystemDir;
    this.trustStorePath = options.trustStorePath;
    this.allowThirdPartyPlugins = options.allowThirdPartyPlugins !== false;
    this.allowUnverifiedTrusted = options.allowUnverifiedTrusted === true;
    this.allowedPluginsSet = normalizeAllowedPluginsSet(options.allowedPlugins);
    this.runtimeVersion = options.runtimeVersion ?? DEFAULT_PLUGIN_RUNTIME_VERSION;
    this.unwanted = options.unwanted;
    this.callbacks = options.callbacks ?? {};
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.pendingOp.then(fn, fn);
    this.pendingOp = next.then(() => undefined, () => undefined);
    return next;
  }

  getStatuses(): readonly BundleRuntimeStatusEntry[] {
    return [...this.statuses.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  listSkillBundles(): readonly ActivatedSkillBundle[] {
    const out: ActivatedSkillBundle[] = [];
    for (const rec of this.activeBundles.values()) {
      if (rec.kind === 'skill') out.push(rec.bundle);
    }
    return out;
  }

  listHookPackBundles(): readonly ActivatedHookPackBundle[] {
    const out: ActivatedHookPackBundle[] = [];
    for (const rec of this.activeBundles.values()) {
      if (rec.kind === 'hook-pack') out.push(rec.bundle);
    }
    return out;
  }

  listPolicyPackBundles(): readonly ActivatedPolicyPackBundle[] {
    const out: ActivatedPolicyPackBundle[] = [];
    for (const rec of this.activeBundles.values()) {
      if (rec.kind === 'policy-pack') out.push(rec.bundle);
    }
    return out;
  }

  async unloadBundle(bundleId: string): Promise<boolean> {
    return this.serialize(() => this.performUnloadBundle(bundleId));
  }

  private async performUnloadBundle(bundleId: string): Promise<boolean> {
    if (this.disposed) return false;
    let found = false;
    for (const [key, rec] of [...this.activeBundles.entries()]) {
      if (!isNamed(key, bundleId)) continue;
      found = true;
      await this.deactivateRecord(key, rec);
      if (this.disposed) return found;
    }
    for (const [key, status] of this.statuses) {
      if (isNamed(key, bundleId) && status.state !== 'quarantined') this.statuses.set(key, unloaded(status));
    }
    return found;
  }

  /** `isMeant` gets `kind:id`: of the installed ones, only these are loaded. */
  async reload(isMeant: (key: string) => boolean = () => true): Promise<readonly BundleRuntimeStatusEntry[]> {
    return this.serialize(() => this.performReload(isMeant));
  }

  private async performReload(isMeant: (key: string) => boolean): Promise<readonly BundleRuntimeStatusEntry[]> {
    if (this.disposed) {
      throw new Error('BundleActivationLoader has been disposed.');
    }

    const installed = listInstalledBundles(this.ecosystemDir).filter(
      (receipt): receipt is InstalledBundleReceipt & { readonly kind: NonPluginBundleKind } =>
        receipt.kind === 'skill' || receipt.kind === 'hook-pack' || receipt.kind === 'policy-pack',
    );
    const installedKeys = new Set(installed.map((r) => bundleMapKey(r.kind, r.id)));

    if (!this.allowThirdPartyPlugins) {
      for (const [key, rec] of [...this.activeBundles.entries()]) {
        await this.deactivateRecord(key, rec);
        if (this.disposed) return this.getStatuses();
      }
      if (this.disposed) return this.getStatuses();
      this.statuses.clear();
      for (const receipt of installed) {
        this.statuses.set(bundleMapKey(receipt.kind, receipt.id), {
          id: receipt.id,
          name: receipt.id,
          displayName: receipt.name,
          kind: receipt.kind,
          version: receipt.version,
          trustTier: 'untrusted',
          state: 'quarantined',
          reason: ALL_REFUSED_BY_POLICY,
          hooks: [],
        });
      }
      return this.getStatuses();
    }

    for (const [key, rec] of [...this.activeBundles.entries()]) {
      if (!installedKeys.has(key)) {
        await this.deactivateRecord(key, rec);
        if (this.disposed) return this.getStatuses();
      }
    }
    if (this.disposed) return this.getStatuses();
    for (const key of [...this.statuses.keys()]) {
      if (!installedKeys.has(key)) {
        this.statuses.delete(key);
      }
    }

    const trustStore = new PluginTrustStore(this.trustStorePath);

    for (const receipt of installed) {
      if (this.disposed) break;
      const key = bundleMapKey(receipt.kind, receipt.id);
      if (!isMeant(key)) continue;
      if (this.unwanted?.has(key)) {
        // One that still runs is ended by the unload itself.
        if (!this.activeBundles.has(key)) {
          this.statuses.set(key, unloaded(this.statuses.get(key) ?? {
            id: receipt.id, name: receipt.id, displayName: receipt.name, kind: receipt.kind, version: receipt.version, trustTier: 'untrusted',
          }));
        }
        continue;
      }

      const setQuarantined = (reason: string): void => {
        this.statuses.set(key, {
          id: receipt.id, name: receipt.id, displayName: receipt.name, kind: receipt.kind,
          version: receipt.version, trustTier: 'untrusted', state: 'quarantined', reason, hooks: [],
        });
      };

      if (!isBundleAllowedByPolicy(receipt.id, receipt.kind, this.allowedPluginsSet)) {
        await this.deactivateKeyIfActive(key);
        if (this.disposed) break;
        setQuarantined(REFUSED_BY_POLICY);
        continue;
      }

      const installDir = resolveConfinedInstallDir(this.ecosystemDir, receipt.installDir);
      if (!installDir) {
        await this.deactivateKeyIfActive(key);
        if (this.disposed) break;
        setQuarantined(FOLDER_ELSEWHERE);
        continue;
      }

      const snapshotMain = receipt.kind === 'skill'
        ? 'SKILL.md'
        : receipt.kind === 'hook-pack'
          ? 'hooks.json'
          : 'policy.json';
      const shouldCaptureControlFile = (relPosix: string, size: number): boolean => {
        if (relPosix === 'goodvibes-bundle.json') {
          return size <= MAX_MANIFEST_BYTES;
        }
        if (size > MAX_BUNDLE_DOC_BYTES) return false;
        if (receipt.kind === 'skill') {
          return (
            relPosix === 'SKILL.md'
            || relPosix === 'skills.json'
            || relPosix === 'skill.json'
            || (relPosix.startsWith('skills/') && extname(relPosix).toLowerCase() === '.md')
          );
        }
        if (receipt.kind === 'hook-pack') {
          return relPosix === 'hooks.json';
        }
        return relPosix === 'policy.json' || relPosix === 'rules.json';
      };
      let snapshot: CapturedPluginDirectorySnapshot;
      try {
        snapshot = capturePluginDirectorySnapshot(installDir, snapshotMain, {
          maxFileBytes: MAX_MANIFEST_BYTES,
          shouldCapture: shouldCaptureControlFile,
        });
      } catch (err) {
        await this.deactivateKeyIfActive(key);
        if (this.disposed) break;
        setQuarantined(filesNotRead(err));
        continue;
      }

      const manifestRead = readBundleManifestFromSnapshot(snapshot);
      if (!manifestRead.ok || manifestRead.manifest.id !== receipt.id || manifestRead.manifest.kind !== receipt.kind) {
        await this.deactivateKeyIfActive(key);
        if (this.disposed) break;
        this.statuses.set(key, {
          id: receipt.id,
          name: receipt.id,
          displayName: receipt.name,
          kind: receipt.kind,
          version: receipt.version,
          trustTier: 'untrusted',
          state: 'quarantined',
          reason: manifestRead.ok
            ? isSomethingElse(manifestRead.manifest)
            : manifestRead.reason,
          hooks: [],
        });
        continue;
      }
      const manifest = manifestRead.manifest;

      const runtimeCheck = checkMinRuntimeVersion(this.runtimeVersion, manifest.minRuntimeVersion);
      if (!runtimeCheck.ok) {
        await this.deactivateKeyIfActive(key);
        if (this.disposed) break;
        this.statuses.set(key, {
          id: manifest.id,
          name: manifest.id,
          displayName: manifest.name,
          kind: receipt.kind,
          version: manifest.version,
          trustTier: 'untrusted',
          state: 'quarantined',
          reason: runtimeCheck.reason,
          hooks: [],
        });
        continue;
      }

      const resolvedTrust = trustStore.tierForSnapshot(manifest.id, snapshot, receipt.kind);
      if (resolvedTrust.effectiveTier === 'untrusted') {
        await this.deactivateKeyIfActive(key);
        if (this.disposed) break;
        this.statuses.set(key, {
          id: manifest.id,
          name: manifest.id,
          displayName: manifest.name,
          kind: receipt.kind,
          version: manifest.version,
          trustTier: 'untrusted',
          state: 'quarantined',
          reason: notTrusted(resolvedTrust),
          hooks: [],
        });
        continue;
      }

      const effectiveTier: PluginTrustTier = resolveEffectiveRuntimeTrustTier(
        resolvedTrust,
        this.allowUnverifiedTrusted,
      );

      const plan = planBundleActivation(manifest, { trustTier: effectiveTier });
      if (plan.quarantine.required) {
        await this.deactivateKeyIfActive(key);
        if (this.disposed) break;
        this.statuses.set(key, {
          id: manifest.id,
          name: manifest.id,
          displayName: manifest.name,
          kind: receipt.kind,
          version: manifest.version,
          trustTier: effectiveTier,
          state: 'quarantined',
          reason: plan.quarantine.reason,
          hooks: [],
        });
        continue;
      }

      const fingerprint = JSON.stringify({
        kind: receipt.kind,
        root: snapshot.rootRealpath,
        digest: snapshot.aggregateDigest,
        version: manifest.version,
        tier: effectiveTier,
        caps: plan.activeCapabilities,
      });

      const prior = this.activeBundles.get(key);
      if (prior && prior.fingerprint === fingerprint) {
        this.statuses.set(key, {
          id: manifest.id,
          name: manifest.id,
          displayName: manifest.name,
          kind: receipt.kind,
          version: manifest.version,
          trustTier: effectiveTier,
          state: 'active',
          hooks: prior.kind === 'hook-pack' ? prior.bundle.hooks.map((h) => h.pattern) : [],
        });
        continue;
      }

      const downgraded = prior !== undefined
        && isBundlePrivilegeDowngraded(
          prior.trustTier,
          prior.bundle.grantedCapabilities,
          effectiveTier,
          plan.activeCapabilities,
        );
      if (downgraded && prior) {
        await this.deactivateRecord(key, prior);
        if (this.disposed) break;
      }

      const guard = createBundleCapabilityGuard(manifest.id, plan.activeCapabilities);
      let activationEntered = false;
      try {
        let nextRecord: ActiveBundleRecord;
        if (receipt.kind === 'skill') {
          const skills = parseSkillBundleFromDir(installDir, manifest, manifestRead.raw, snapshot);
          const bundle: ActivatedSkillBundle = {
            id: manifest.id,
            manifest,
            trustTier: effectiveTier,
            installDir,
            skills,
            grantedCapabilities: plan.activeCapabilities,
          };
          if (prior && this.activeBundles.has(key)) {
            await this.deactivateRecord(key, prior);
            if (this.disposed) break;
          }
          activationEntered = true;
          await this.callbacks.onActivateSkillBundle?.(bundle);
          if (this.disposed) {
            try { await this.callbacks.onDeactivateSkillBundle?.(bundle.id); } catch { /* ignore */ }
            break;
          }
          nextRecord = {
            kind: 'skill',
            id: manifest.id,
            displayName: manifest.name,
            version: manifest.version,
            trustTier: effectiveTier,
            fingerprint,
            bundle,
          };
        } else if (receipt.kind === 'hook-pack') {
          const hooks = parseHookPackBundleFromDir(installDir, manifest, manifestRead.raw, guard, effectiveTier, snapshot);
          const bundle: ActivatedHookPackBundle = {
            id: manifest.id,
            manifest,
            trustTier: effectiveTier,
            installDir,
            hooks,
            grantedCapabilities: plan.activeCapabilities,
          };
          if (prior && this.activeBundles.has(key)) {
            await this.deactivateRecord(key, prior);
            if (this.disposed) break;
          }
          activationEntered = true;
          await this.callbacks.onActivateHookPackBundle?.(bundle);
          if (this.disposed) {
            try { await this.callbacks.onDeactivateHookPackBundle?.(bundle.id); } catch { /* ignore */ }
            break;
          }
          nextRecord = {
            kind: 'hook-pack',
            id: manifest.id,
            displayName: manifest.name,
            version: manifest.version,
            trustTier: effectiveTier,
            fingerprint,
            bundle,
          };
        } else {
          const { policy, rules } = parsePolicyPackBundleFromDir(installDir, manifest, manifestRead.raw, snapshot);
          const bundle: ActivatedPolicyPackBundle = {
            id: manifest.id,
            manifest,
            trustTier: effectiveTier,
            installDir,
            policy,
            rules,
            grantedCapabilities: plan.activeCapabilities,
          };
          if (prior && this.activeBundles.has(key)) {
            await this.deactivateRecord(key, prior);
            if (this.disposed) break;
          }
          activationEntered = true;
          await this.callbacks.onActivatePolicyPackBundle?.(bundle);
          if (this.disposed) {
            try { await this.callbacks.onDeactivatePolicyPackBundle?.(bundle.id); } catch { /* ignore */ }
            break;
          }
          nextRecord = {
            kind: 'policy-pack',
            id: manifest.id,
            displayName: manifest.name,
            version: manifest.version,
            trustTier: effectiveTier,
            fingerprint,
            bundle,
          };
        }

        if (this.disposed) break;
        this.activeBundles.set(key, nextRecord);
        this.statuses.set(key, {
          id: manifest.id,
          name: manifest.id,
          displayName: manifest.name,
          kind: receipt.kind,
          version: manifest.version,
          trustTier: effectiveTier,
          state: 'active',
          hooks: nextRecord.kind === 'hook-pack' ? nextRecord.bundle.hooks.map((h) => h.pattern) : [],
        });
      } catch (err) {
        if (activationEntered) {
          try {
            if (receipt.kind === 'skill') {
              await this.callbacks.onDeactivateSkillBundle?.(manifest.id);
            } else if (receipt.kind === 'hook-pack') {
              await this.callbacks.onDeactivateHookPackBundle?.(manifest.id);
            } else {
              await this.callbacks.onDeactivatePolicyPackBundle?.(manifest.id);
            }
          } catch {
            // best-effort rollback on partial activation failure
          }
        }
        if (this.disposed) break;
        const errMsg = err instanceof Error ? err.message : String(err);
        if (prior && !downgraded && this.activeBundles.has(key)) {
          this.statuses.set(key, {
            id: prior.id,
            name: prior.id,
            displayName: prior.displayName,
            kind: prior.kind,
            version: prior.version,
            trustTier: prior.trustTier,
            state: 'error',
            reason: oldOneRuns(errMsg),
            olderRuns: true,
            hooks: prior.kind === 'hook-pack' ? prior.bundle.hooks.map((h) => h.pattern) : [],
          });
        } else {
          this.statuses.set(key, {
            id: manifest.id,
            name: manifest.id,
            displayName: manifest.name,
            kind: receipt.kind,
            version: manifest.version,
            trustTier: effectiveTier,
            state: 'error',
            reason: errMsg,
            hooks: [],
          });
        }
      }
    }

    return this.getStatuses();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const [key, rec] of [...this.activeBundles.entries()]) {
      this.activeBundles.delete(key);
      try {
        if (rec.kind === 'skill') {
          void this.callbacks.onDeactivateSkillBundle?.(rec.id);
        } else if (rec.kind === 'hook-pack') {
          void this.callbacks.onDeactivateHookPackBundle?.(rec.id);
        } else {
          void this.callbacks.onDeactivatePolicyPackBundle?.(rec.id);
        }
      } catch {
        // best-effort teardown
      }
    }
    this.statuses.clear();
  }

  private async deactivateKeyIfActive(key: string): Promise<void> {
    const active = this.activeBundles.get(key);
    if (!active) return;
    await this.deactivateRecord(key, active);
  }

  private async deactivateRecord(key: string, rec: ActiveBundleRecord): Promise<void> {
    this.activeBundles.delete(key);
    try {
      if (rec.kind === 'skill') {
        await this.callbacks.onDeactivateSkillBundle?.(rec.id);
      } else if (rec.kind === 'hook-pack') {
        await this.callbacks.onDeactivateHookPackBundle?.(rec.id);
      } else {
        await this.callbacks.onDeactivatePolicyPackBundle?.(rec.id);
      }
    } catch {
      // ignore deactivation callback errors
    }
  }
}
