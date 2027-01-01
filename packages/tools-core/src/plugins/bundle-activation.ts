import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { shortTitle } from '@goodvibes/contracts';
import { textsInHead } from '@goodvibes/contracts/front-matter';
import { PLUGIN_HOOK_STAGES, type PluginHookStage } from '@goodvibes/plugin-sdk';
import { doInSteps, realPath, safeRegexOrWhy, type SafeRegex } from '@goodvibes/sandbox';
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
  noneRuns,
  notTrusted,
  oldOneRuns,
  REFUSED_BY_POLICY,
  UNLOADED,
} from './not-running-reasons.ts';
import { forgetRan, keptVersion, noteRuns, type PluginPlaces } from './last-run-version.ts';
import { nearForms, pathFits, slashesOfCall, someFits, type FitSteps } from './rule-paths.ts';
import { isBundleAllowedByPolicy, normalizeAllowedPluginsSet } from './status-mappers.ts';
import { ToldMap } from './observable-map.ts';
import {
  checkMinRuntimeVersion,
  DEFAULT_PLUGIN_RUNTIME_VERSION,
  hasSnapshotFile,
  MAX_MANIFEST_BYTES,
  PluginTierRefusalError,
  PluginTrustStore,
  readRegularFileNoFollow,
  readSnapshotFile,
  resolveEffectiveRuntimeTrustTier,
  snapshotInSteps,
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

/** At these the agent reads nothing: its reply is over, its chat is gone, or what it has read is being summed up. */
const STAGES_WITHOUT_READER: ReadonlySet<string> = new Set<PluginHookStage>(['post-turn', 'post-session', 'pre-compact', 'post-compact']);

/** The hooks that only have a text for the agent, at a moment when it reads none, a sentence for each. */
export function textsNobodyReads(
  hooks: readonly { readonly id?: string; readonly pattern: string; readonly stage?: string; readonly type: string; readonly action?: string | undefined }[],
): readonly string[] {
  return hooks.flatMap(({ id, pattern, stage = pattern.split(':', 1)[0]!, type, action = 'allow' }) => (
    type === 'prompt' && action === 'allow' && STAGES_WITHOUT_READER.has(stage)
      ? [`Its hook${id === undefined ? '' : ` "${id}"`} for ${stage} has a text for the agent, which reads nothing then.`]
      : []
  ));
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
  /** The version that is installed did not start, and this one, which ran before, goes on running. */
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
  readonly onStatusChange?: (() => void) | undefined;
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
    bundlesRootReal = realPath(bundlesRoot);
  } catch {
    return undefined;
  }

  const candidate = resolve(rawInstallDir);
  if (escapesDir(bundlesRoot, candidate)) return undefined;
  try {
    const st = lstatSync(candidate);
    if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
    const candidateReal = realPath(candidate);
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
  const real = realPath(cur);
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
  const rootReal = verifiedSnapshot ? verifiedSnapshot.rootRealpath : realPath(resolve(installDir));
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
  const rootReal = verifiedSnapshot ? verifiedSnapshot.rootRealpath : realPath(resolve(installDir));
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
  const rootReal = verifiedSnapshot ? verifiedSnapshot.rootRealpath : realPath(resolve(installDir));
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

function unloaded({ reason: _, olderRuns: _older, ...status }: Omit<BundleRuntimeStatusEntry, 'state' | 'hooks'>): BundleRuntimeStatusEntry {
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

const MAIN_FILES: Readonly<Record<NonPluginBundleKind, string>> = { skill: 'SKILL.md', 'hook-pack': 'hooks.json', 'policy-pack': 'policy.json' };

/** Which files of a pack are read. Of the others only the digest is taken. */
const isReadOf = (kind: NonPluginBundleKind) => (relPosix: string, size: number): boolean => {
  if (relPosix === 'goodvibes-bundle.json') return size <= MAX_MANIFEST_BYTES;
  if (size > MAX_BUNDLE_DOC_BYTES) return false;
  if (kind === 'skill') {
    return relPosix === 'SKILL.md' || relPosix === 'skills.json' || relPosix === 'skill.json'
      || (relPosix.startsWith('skills/') && extname(relPosix).toLowerCase() === '.md');
  }
  return kind === 'hook-pack' ? relPosix === 'hooks.json' : relPosix === 'policy.json' || relPosix === 'rules.json';
};

interface GivenToPack {
  /** Where it is installed. The files of one that was kept lie in another folder. */
  readonly root: string;
  readonly tier: PluginTrustTier;
  readonly granted: BundleCapabilities;
}

function fingerprintOf(kind: NonPluginBundleKind, { version }: BundleManifestV1, snapshot: CapturedPluginDirectorySnapshot, { root, tier, granted }: GivenToPack): string {
  return JSON.stringify({ kind, root, digest: snapshot.aggregateDigest, version, tier, caps: granted });
}

/** Throws when it can't be used as it is. */
function parsePack(
  kind: NonPluginBundleKind,
  { manifest, raw }: { readonly manifest: BundleManifestV1; readonly raw: Record<string, unknown> },
  snapshot: CapturedPluginDirectorySnapshot,
  given: GivenToPack,
): ActiveBundleRecord {
  const { id, name: displayName, version } = manifest;
  const { tier: trustTier, granted: grantedCapabilities } = given;
  const installDir = snapshot.rootRealpath;
  const record = { id, displayName, version, trustTier, fingerprint: fingerprintOf(kind, manifest, snapshot, given) };
  const bundle = { id, manifest, trustTier, installDir, grantedCapabilities };
  if (kind === 'skill') {
    return { ...record, kind, bundle: { ...bundle, skills: parseSkillBundleFromDir(installDir, manifest, raw, snapshot) } };
  }
  if (kind === 'hook-pack') {
    const guard = createBundleCapabilityGuard(id, grantedCapabilities);
    return { ...record, kind, bundle: { ...bundle, hooks: parseHookPackBundleFromDir(installDir, manifest, raw, guard, trustTier, snapshot) } };
  }
  return { ...record, kind, bundle: { ...bundle, ...parsePolicyPackBundleFromDir(installDir, manifest, raw, snapshot) } };
}

/** The row of one that runs. */
function rowOf(pack: ActiveBundleRecord): BundleRuntimeStatusEntry {
  const { id, displayName, kind, version, trustTier } = pack;
  return {
    id, name: id, displayName, kind, version, trustTier, state: 'active',
    hooks: pack.kind === 'hook-pack' ? pack.bundle.hooks.map((hook) => hook.pattern) : [],
  };
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Trust-verified loader and lifecycle manager for non-`plugin` bundle kinds
 * (`skill`, `hook-pack`, and `policy-pack`), composed inside `PluginRuntimeHost`.
 */
export class BundleActivationLoader {
  private readonly places: PluginPlaces;
  private readonly allowThirdPartyPlugins: boolean;
  private readonly allowUnverifiedTrusted: boolean;
  private readonly allowedPluginsSet: ReadonlySet<string> | undefined;
  private readonly runtimeVersion: string;
  private readonly unwanted: ReadonlySet<string> | undefined;
  private readonly callbacks: BundleActivationCallbacks;

  private readonly activeBundles = new Map<string, ActiveBundleRecord>();
  /** Of the packs that don't run, the version that ran last, when it ended only because other files took its place. */
  private readonly ranLast = new Map<string, ActiveBundleRecord>();
  private readonly statuses: Map<string, BundleRuntimeStatusEntry>;
  private pendingOp: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(options: BundleActivationLoaderOptions) {
    this.places = { ecosystemDir: options.ecosystemDir, trustStorePath: options.trustStorePath };
    this.allowThirdPartyPlugins = options.allowThirdPartyPlugins !== false;
    this.allowUnverifiedTrusted = options.allowUnverifiedTrusted === true;
    this.allowedPluginsSet = normalizeAllowedPluginsSet(options.allowedPlugins);
    this.runtimeVersion = options.runtimeVersion ?? DEFAULT_PLUGIN_RUNTIME_VERSION;
    this.unwanted = options.unwanted;
    this.callbacks = options.callbacks ?? {};
    this.statuses = new ToldMap(options.onStatusChange ?? (() => {}));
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
      if (!isNamed(key, bundleId)) continue;
      this.forget(status.kind, status.id);
      if (status.state !== 'quarantined') this.statuses.set(key, unloaded(status));
    }
    return found;
  }

  /** The version that ran last isn't to run again. */
  forget(kind: BundleKind, id: string): void {
    this.ranLast.delete(`${kind}:${id}`);
    forgetRan(this.places, kind, id);
  }

  /** `isMeant` gets `kind:id`: of the installed ones, only these are loaded. */
  async reload(isMeant: (key: string) => boolean = () => true): Promise<readonly BundleRuntimeStatusEntry[]> {
    return this.serialize(() => this.performReload(isMeant));
  }

  private async performReload(isMeant: (key: string) => boolean): Promise<readonly BundleRuntimeStatusEntry[]> {
    if (this.disposed) {
      throw new Error('BundleActivationLoader has been disposed.');
    }

    const installed = listInstalledBundles(this.places.ecosystemDir).filter(
      (receipt): receipt is InstalledBundleReceipt & { readonly kind: NonPluginBundleKind } =>
        receipt.kind === 'skill' || receipt.kind === 'hook-pack' || receipt.kind === 'policy-pack',
    );
    const installedKeys = new Set(installed.map((r) => bundleMapKey(r.kind, r.id)));

    if (!this.allowThirdPartyPlugins) {
      for (const { kind, id } of [...this.activeBundles.values()]) {
        await this.stop(kind, id, false);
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
        this.ranLast.delete(key);
      }
    }

    const trustStore = new PluginTrustStore(this.places.trustStorePath);

    const isUnloaded = (key: string, { id, name: displayName, kind, version }: (typeof installed)[number]): boolean => {
      if (!this.unwanted?.has(key)) return false;
      // One that still runs is ended by the unload itself.
      if (!this.activeBundles.has(key)) {
        this.statuses.set(key, unloaded(this.statuses.get(key) ?? { id, name: id, displayName, kind, version, trustTier: 'untrusted' }));
      }
      return true;
    };

    for (const receipt of installed) {
      if (this.disposed) break;
      const key = bundleMapKey(receipt.kind, receipt.id);
      if (!isMeant(key) || isUnloaded(key, receipt)) continue;

      const { kind, id } = receipt;
      /** Ends the one that runs, and says in its row why this one can't. */
      const turnAway = async (
        reason: string,
        { name: displayName, version }: Pick<BundleManifestV1, 'name' | 'version'>,
        { keepsRights = true, trustTier = 'untrusted' }: { readonly keepsRights?: boolean; readonly trustTier?: PluginTrustTier } = {},
      ): Promise<void> => {
        await this.stop(kind, id, keepsRights);
        if (this.disposed) return;
        this.statuses.set(key, { id, name: id, displayName, kind, version, trustTier, state: 'quarantined', reason, hooks: [] });
      };

      if (!isBundleAllowedByPolicy(id, kind, this.allowedPluginsSet)) {
        await turnAway(REFUSED_BY_POLICY, receipt, { keepsRights: false });
        continue;
      }

      const installDir = resolveConfinedInstallDir(this.places.ecosystemDir, receipt.installDir);
      if (!installDir) {
        await turnAway(FOLDER_ELSEWHERE, receipt);
        continue;
      }

      let snapshot: CapturedPluginDirectorySnapshot;
      try {
        snapshot = await doInSteps(snapshotInSteps(installDir, MAIN_FILES[kind], { maxFileBytes: MAX_MANIFEST_BYTES, shouldCapture: isReadOf(kind) }));
      } catch (err) {
        await turnAway(filesNotRead(err), receipt);
        continue;
      }
      if (this.disposed) break;
      if (isUnloaded(key, receipt)) continue;

      const manifestRead = readBundleManifestFromSnapshot(snapshot);
      if (!manifestRead.ok || manifestRead.manifest.id !== id || manifestRead.manifest.kind !== kind) {
        await turnAway(manifestRead.ok ? isSomethingElse(manifestRead.manifest) : manifestRead.reason, receipt);
        continue;
      }
      const manifest = manifestRead.manifest;

      const runtimeCheck = checkMinRuntimeVersion(this.runtimeVersion, manifest.minRuntimeVersion);
      if (!runtimeCheck.ok) {
        await turnAway(runtimeCheck.reason, manifest);
        continue;
      }

      const resolvedTrust = trustStore.tierForSnapshot(id, snapshot, kind);
      if (resolvedTrust.effectiveTier === 'untrusted') {
        // When only the files on the disk are others, the one that runs is still the one that was trusted.
        await turnAway(notTrusted(resolvedTrust, manifest), manifest, { keepsRights: resolvedTrust.unappliedTier !== undefined });
        continue;
      }

      const effectiveTier: PluginTrustTier = resolveEffectiveRuntimeTrustTier(
        resolvedTrust,
        this.allowUnverifiedTrusted,
      );

      const plan = planBundleActivation(manifest, { trustTier: effectiveTier });
      const root = snapshot.rootRealpath;
      const kept = await this.ranBefore(kind, id, root);
      if (this.disposed) break;
      const prior = this.activeBundles.get(key);
      // Since another one was installed over it, its files lie in the folder of the kept one.
      const last = kept && kept.bundle.installDir !== prior?.bundle.installDir ? kept : prior ?? this.ranLast.get(key);
      if (plan.quarantine.required) {
        await turnAway(plan.quarantine.reason, manifest, { keepsRights: last?.trustTier === effectiveTier, trustTier: effectiveTier });
        continue;
      }

      const given = { root, tier: effectiveTier, granted: plan.activeCapabilities };
      const fingerprint = fingerprintOf(kind, manifest, snapshot, given);
      if (prior && prior.fingerprint === fingerprint && prior.bundle.installDir === root) {
        this.statuses.set(key, rowOf(prior));
        noteRuns(this.places, kind, id, effectiveTier, snapshot.aggregateDigest);
        continue;
      }

      const downgraded = last !== undefined
        && isBundlePrivilegeDowngraded(last.trustTier, last.bundle.grantedCapabilities, effectiveTier, plan.activeCapabilities);
      if (downgraded) {
        await this.stop(kind, id, false);
        if (this.disposed) break;
      }

      try {
        const next = parsePack(kind, manifestRead, snapshot, given);
        await this.stop(kind, id);
        if (this.disposed) break;
        await this.activate(key, next);
        if (this.disposed) break;
        this.statuses.set(key, rowOf(next));
        noteRuns(this.places, kind, id, effectiveTier, snapshot.aggregateDigest);
      } catch (err) {
        const why = messageOf(err);
        const whyNotOlder = last && !downgraded && last.fingerprint !== fingerprint && !this.disposed ? await this.goBackTo(key, last) : undefined;
        if (this.disposed) break;
        const running = this.activeBundles.get(key);
        this.statuses.set(key, running
          ? { ...rowOf(running), reason: oldOneRuns(why), olderRuns: true }
          : {
              id, name: id, displayName: manifest.name, kind, version: manifest.version, trustTier: effectiveTier,
              state: 'error', reason: whyNotOlder === undefined ? why : noneRuns(why, whyNotOlder), hooks: [],
            });
      }
    }

    return this.getStatuses();
  }

  /** The version that ran before GoodVibes started, when another one was installed over it since then and hasn't started yet. */
  private async ranBefore(kind: NonPluginBundleKind, id: string, root: string): Promise<ActiveBundleRecord | undefined> {
    const kept = await keptVersion(this.places, kind, id, MAIN_FILES[kind], isReadOf(kind));
    if (!kept) return undefined;
    const read = readBundleManifestFromSnapshot(kept.snapshot);
    if (!read.ok || !checkMinRuntimeVersion(this.runtimeVersion, read.manifest.minRuntimeVersion).ok) return undefined;
    const { quarantine, activeCapabilities: granted } = planBundleActivation(read.manifest, { trustTier: kept.tier });
    if (quarantine.required) return undefined;
    try {
      return parsePack(kind, read, kept.snapshot, { root, tier: kept.tier, granted });
    } catch {
      return undefined;
    }
  }

  /** The one that ran last goes on, or runs again. Gives why it can't. */
  private async goBackTo(key: string, older: ActiveBundleRecord): Promise<string | undefined> {
    const active = this.activeBundles.get(key);
    if (active?.fingerprint === older.fingerprint && active.bundle.installDir === older.bundle.installDir) return undefined;
    await this.stop(older.kind, older.id);
    if (this.disposed) return undefined;
    try {
      await this.activate(key, older);
      return undefined;
    } catch (err) {
      return messageOf(err);
    }
  }

  private async activate(key: string, pack: ActiveBundleRecord): Promise<void> {
    try {
      if (pack.kind === 'skill') await this.callbacks.onActivateSkillBundle?.(pack.bundle);
      else if (pack.kind === 'hook-pack') await this.callbacks.onActivateHookPackBundle?.(pack.bundle);
      else await this.callbacks.onActivatePolicyPackBundle?.(pack.bundle);
    } catch (err) {
      // What it had put in place until then goes again.
      await this.deactivateRecord(key, pack);
      throw err;
    }
    if (this.disposed) {
      await this.deactivateRecord(key, pack);
      return;
    }
    this.activeBundles.set(key, pack);
    this.ranLast.delete(key);
  }

  /** Ends the one that runs. Unless its rights were taken away, it stays the one that ran last. */
  private async stop(kind: NonPluginBundleKind, id: string, keepsRights = true): Promise<void> {
    const key = bundleMapKey(kind, id);
    const active = this.activeBundles.get(key);
    if (!keepsRights) this.forget(kind, id);
    else if (active) this.ranLast.set(key, active);
    if (active) await this.deactivateRecord(key, active);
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
