/**
 * Catastrophic command detectors (`rm`, raw block devices, `chmod`, system ops)
 * and unrecoverable deletion / file-operation detectors.
 */

import { homedir } from 'node:os';
import { basename, isAbsolute, resolve } from 'node:path';
import { resolvePathThroughSymlinks } from '@goodvibes/sandbox';
import { normalizeCandidatePath } from './product-reach.ts';
import {
  buildShellAssignedVarMap,
  expandShellAssignedVars,
  matchesBoolLongOpt,
  matchesLongOpt,
  matchLongOpt,
} from './product-reach-paths.ts';
import {
  expandShellBraces,
  REDIRECT_FD_PREFIX_RE,
  shellGlobMatches,
  stripRedirectFdPrefix,
  type ShellWord,
  type WalkedProgram,
} from './shell-ast/index.ts';
import { resolvePathFollowSymlinks } from './shell-ast/walk-paths.ts';


/**
 * Catastrophic never-run patterns enforced EVEN in `yolo` mode.
 * These are checked both on the raw command and after unwrapping shell wrappers
 * (`sudo`, `env`, `sh -c`, `bash -c`, `zsh -c`, `eval`, `xargs`, `nohup`, `nice`, `time`, `command`, `exec`).
 */
const CATASTROPHIC_RM_TARGETS = new Set([
  '/',
  '/*',
  '/*/',
  '/**',
  '/**/',
  '/.',
  '~',
  '~/',
  '~/*',
  '~/*/',
  '~/**',
  '~/**/',
  '$HOME',
  '$HOME/',
  '$HOME/*',
  '$HOME/*/',
  '$HOME/**',
  '${HOME}',
  '${HOME}/',
  '${HOME}/*',
  '${HOME}/*/',
  '${HOME}/**',
]);

function isCatastrophicRmTargetPath(rawTarget: string, cwd: string, homeDir: string): boolean {
  const cleaned = rawTarget.trim().replace(/^["']|["']$/g, '');
  if (!cleaned) return false;
  if (CATASTROPHIC_RM_TARGETS.has(cleaned)) return true;
  const normHomes = new Set<string>();
  const addHomeVariant = (h: string): void => {
    const cleanedHome = h.length > 1 ? h.replace(/\/+$/, '') : h;
    if (cleanedHome) normHomes.add(cleanedHome);
  };
  addHomeVariant(homeDir);
  try {
    addHomeVariant(resolvePathFollowSymlinks('/', homeDir));
  } catch {
    // ignore
  }
  const homeAncestorsSet = new Set<string>(['/']);
  for (const nh of normHomes) {
    const parts = nh.split('/').filter(Boolean);
    let acc = '';
    for (const part of parts) {
      acc += `/${part}`;
      homeAncestorsSet.add(acc);
    }
  }
  const homeAncestors = [...homeAncestorsSet];
  const homeBasename = basename(homeDir.length > 1 ? homeDir.replace(/\/+$/, '') : homeDir);
  const matchesRootOrHomeAncestor = (resolvedPath: string, hadWildcard: boolean): boolean => {
    const norm = resolvedPath.length > 1 ? resolvedPath.replace(/\/+$/, '') : resolvedPath;
    if (norm === '/') return true;
    for (const nh of normHomes) {
      const isHomeOrAncestor = norm === nh || (norm.length > 1 && nh.startsWith(`${norm}/`));
      if (isHomeOrAncestor) return true;
      if (hadWildcard && isHomeOrAncestor) return true;
    }
    if (/[*?[]/.test(norm)) {
      for (const anc of homeAncestors) {
        if (shellGlobMatches(norm, anc)) return true;
      }
    }
    // Fail closed on Bash extglob (`@(`, `+(`, `!(`, `*(`, `?(`) anchored at `/` or an ancestor of home.
    const extglobMatch = /[@+!*?]\(/.exec(norm);
    if (extglobMatch) {
      const prefix = norm.slice(0, extglobMatch.index);
      const slashIdx = prefix.lastIndexOf('/');
      const anchor = slashIdx <= 0 ? '/' : prefix.slice(0, slashIdx);
      if (homeAncestorsSet.has(anchor)) return true;
    }
    return false;
  };
  const braceRes = expandShellBraces(cleaned, 64);
  if (braceRes.truncated) {
    // Huge brace range (e.g. `/{a..z}{a..z}`, `../{a1,...,a65,.}`, `cd / && rm -rf {a1,...,a65,.}`, `{a1,...,a65,/}`):
    // fail closed if rooted at `/`/home, starting with `{`, containing `..`, or running from root/home ancestor.
    if (
      cleaned.startsWith('/')
      || cleaned.startsWith('~')
      || cleaned.startsWith('$HOME')
      || cleaned.startsWith('${HOME')
      || cleaned.startsWith('{')
      || cleaned.includes('..')
      || matchesRootOrHomeAncestor(resolve(cwd), true)
    ) {
      return true;
    }
    try {
      if (matchesRootOrHomeAncestor(resolvePathFollowSymlinks('/', cwd), true)) {
        return true;
      }
    } catch {
      // ignore
    }
  }
  const checkSingleVariant = (variant: string): boolean => {
    if (CATASTROPHIC_RM_TARGETS.has(variant)) return true;
    // Normalize `~`, `~<user>`, `$HOME`, `${HOME...}`, trailing wildcards (`/*`, `/*/`, `/**`, `/**/`, `*`, `*/`, `**`),
    // and resolve relative paths against walked `cwd` (both lexically and following symlinks before `..`).
    let candidate = variant;
    const hadWildcard = /^(?:\*+\/*)+$/.test(candidate) || /(?:\/+\*+)+\/*$/.test(candidate);
    if (/^(?:\*+\/*)+$/.test(candidate)) {
      candidate = cwd;
    } else if (/(?:\/+\*+)+\/*$/.test(candidate)) {
      candidate = candidate.replace(/(?:\/+\*+)+\/*$/, '') || '/';
    }

    // Handle `${HOME...}` parameter expansion modifiers (`${HOME%/}`, `${HOME:-/}`, `${HOME//...}`, etc.)
    const homeParamMatch = /^\$\{HOME(?:\[[^\]]*\])?(?:([:#%/+?=^,@-])([^}]*))?\}(.*)$/.exec(candidate);
    if (homeParamMatch) {
      const op = homeParamMatch[1];
      const opArg = homeParamMatch[2];
      const tail = homeParamMatch[3] ?? '';
      const expandedHome = tail.startsWith('/') ? `${homeDir}${tail}` : `${homeDir}/${tail}`;
      if (tail === '' || matchesRootOrHomeAncestor(resolve(expandedHome), hadWildcard)) {
        return true;
      }
      if ((op === ':' || op === '-' || op === '=' || op === '+') && opArg !== undefined) {
        const alt = op === ':' && (opArg.startsWith('-') || opArg.startsWith('=') || opArg.startsWith('+'))
          ? opArg.slice(1)
          : opArg;
        if (alt && checkSingleVariant(`${alt}${tail}`)) return true;
      }
    }
    // Handle fallback parameter expansions like `${UNSET:-/}` or `${UNSET:-~}`
    const genericDefaultMatch = /^\$\{[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?:?[-=+]([^}]*)\}(.*)$/.exec(candidate);
    if (genericDefaultMatch) {
      const alt = genericDefaultMatch[1] ?? '';
      const tail = genericDefaultMatch[2] ?? '';
      if (alt && checkSingleVariant(`${alt}${tail}`)) return true;
    }

    // Handle Bash tilde expansions: `~+` ($PWD), `~-` ($OLDPWD — fail closed), and named-user `~<user>`
    if (candidate.startsWith('~') && candidate !== '~' && !candidate.startsWith('~/')) {
      if (candidate === '~-' || candidate.startsWith('~-/')) {
        return true;
      }
      if (candidate === '~+' || candidate.startsWith('~+/')) {
        const tail = candidate === '~+' ? '.' : candidate.slice(3);
        const resolvedPwd = resolve(cwd, tail);
        if (matchesRootOrHomeAncestor(resolvedPwd, hadWildcard)) return true;
        try {
          const followedPwd = resolvePathFollowSymlinks(cwd, tail);
          if (followedPwd !== resolvedPwd && matchesRootOrHomeAncestor(followedPwd, hadWildcard)) return true;
        } catch {
          // keep lexical check
        }
        return false;
      }
      const slash = candidate.indexOf('/');
      const userPart = slash >= 0 ? candidate.slice(1, slash) : candidate.slice(1);
      const rest = slash >= 0 ? candidate.slice(slash + 1) : '';
      if (!userPart || /[*?[{]|[@+!]\(/.test(userPart)) {
        return true;
      }
      const synRoot = '/__gv_tilde_user__/u';
      const synResolved = rest ? resolve(synRoot, rest) : synRoot;
      if (synResolved === synRoot || !synResolved.startsWith(`${synRoot}/`)) {
        return true;
      }
      if (userPart === homeBasename) {
        const lexSelf = resolve(homeDir, rest);
        if (matchesRootOrHomeAncestor(lexSelf, hadWildcard)) return true;
        try {
          const followedSelf = resolvePathFollowSymlinks(homeDir, rest);
          if (followedSelf !== lexSelf && matchesRootOrHomeAncestor(followedSelf, hadWildcard)) return true;
        } catch {
          // keep lexical check
        }
      }
      return false;
    }

    let rawBase = cwd;
    let rawTail = candidate;
    let lexicalCandidate: string;
    if (candidate === '~' || candidate === '$HOME' || candidate === '${HOME}') {
      rawBase = homeDir;
      rawTail = '.';
      lexicalCandidate = homeDir;
    } else if (candidate.startsWith('~/')) {
      rawBase = homeDir;
      rawTail = candidate.slice(2);
      lexicalCandidate = resolve(homeDir, rawTail);
    } else if (candidate.startsWith('$HOME/')) {
      rawBase = homeDir;
      rawTail = candidate.slice(6);
      lexicalCandidate = resolve(homeDir, rawTail);
    } else if (candidate.startsWith('${HOME}/')) {
      rawBase = homeDir;
      rawTail = candidate.slice(8);
      lexicalCandidate = resolve(homeDir, rawTail);
    } else {
      lexicalCandidate = resolve(cwd, candidate);
    }
    if (matchesRootOrHomeAncestor(lexicalCandidate, hadWildcard)) return true;
    try {
      const followedCandidate = resolvePathFollowSymlinks(rawBase, rawTail);
      if (followedCandidate !== lexicalCandidate && matchesRootOrHomeAncestor(followedCandidate, hadWildcard)) {
        return true;
      }
    } catch {
      // keep lexical check
    }
    return false;
  };
  for (const variant of braceRes.values) {
    if (checkSingleVariant(variant)) return true;
  }
  return false;
}

export function collectCombinedShellAssignments(
  assignments: readonly string[],
  programs: readonly WalkedProgram[],
): string[] {
  const combined = [...assignments];
  for (const prog of programs) {
    if (
      prog.program === 'export'
      || prog.program === 'declare'
      || prog.program === 'typeset'
      || prog.program === 'local'
      || prog.program === 'readonly'
    ) {
      for (const a of prog.args) {
        if (/^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/.test(a)) {
          combined.push(a);
        }
      }
    }
  }
  return combined;
}

function targetIsCatastrophicOrUnresolvableDynamic(
  rawTarget: string,
  built: boolean,
  cwd: string,
  homeDir: string,
  assignedMap: ReadonlyMap<string, readonly string[]>,
): boolean {
  if (isCatastrophicRmTargetPath(rawTarget, cwd, homeDir)) return true;
  const exp = expandShellAssignedVars(rawTarget, assignedMap, homeDir, cwd);
  if (exp.values.some((cand) => isCatastrophicRmTargetPath(cand, cwd, homeDir))) {
    return true;
  }
  if (built) {
    if (exp.truncated || exp.hasOpaqueAssignedVar || exp.hasUnresolvedVar || exp.hasUnsupportedExpansion) return true;
    if (exp.values.some((cand) => cand.includes('$') || cand.includes('`'))) {
      return true;
    }
  }
  return false;
}

interface ExpandedArgToken {
  readonly value: string;
  readonly built: boolean;
  readonly unresolved: boolean;
  readonly canSplit: boolean;
  readonly argIdx: number;
}

function isWordStrictlySingleTokenQuoted(word: ShellWord | undefined): boolean {
  if (!word) return false;
  const raw = word.raw;
  if (raw.length < 2) return false;
  if (raw.startsWith("'") && raw.endsWith("'") && raw.indexOf("'", 1) === raw.length - 1) {
    return true;
  }
  if (!raw.startsWith('"') || !raw.endsWith('"')) return false;
  let depth = 0;
  for (let i = 1; i < raw.length - 1; i += 1) {
    const ch = raw[i]!;
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '"' && depth === 0) return false;
    if (ch === '$' && (raw[i + 1] === '(' || raw[i + 1] === '{')) {
      depth += 1;
      i += 1;
      continue;
    }
    if (depth > 0 && (ch === ')' || ch === '}')) {
      depth -= 1;
    }
  }
  if (depth !== 0) return false;
  if (/\$(?:@|\*|\{[^}]*(?:\[@\]|\[\*\]|[@*])\})/.test(raw)) return false;
  return true;
}

function expandProgramArgCandidates(
  prog: WalkedProgram,
  assignedMap: ReadonlyMap<string, readonly string[]>,
  homeDir: string,
  cwd: string,
): { readonly combos: readonly (readonly ExpandedArgToken[])[]; readonly truncated: boolean } {
  // Fast O(N) path when no argument is dynamically built
  let anyBuilt = false;
  for (let idx = 0; idx < prog.args.length; idx += 1) {
    if (prog.words[idx + 1]?.built) {
      anyBuilt = true;
      break;
    }
  }
  if (!anyBuilt) {
    const single: ExpandedArgToken[] = prog.args.map((tok, idx) => ({
      value: tok,
      built: false,
      unresolved: false,
      canSplit: false,
      argIdx: idx,
    }));
    return { combos: [single], truncated: false };
  }

  const MAX_COMBOS = 16;
  let combos: ExpandedArgToken[][] = [[]];
  let truncated = false;
  for (let idx = 0; idx < prog.args.length; idx += 1) {
    const tok = prog.args[idx]!;
    const word = prog.words[idx + 1];
    const built = word?.built ?? false;
    let choices: ExpandedArgToken[][];
    if (!built) {
      choices = [[{ value: tok, built: false, unresolved: false, canSplit: false, argIdx: idx }]];
    } else {
      const exp = expandShellAssignedVars(tok, assignedMap, homeDir, cwd);
      const unresolved =
        exp.truncated
        || exp.hasOpaqueAssignedVar
        || exp.hasUnresolvedVar
        || exp.hasUnsupportedExpansion
        || Boolean(word?.truncated)
        || (word?.substitutions.length ?? 0) > 0
        || exp.values.some((v) => v.includes('$') || v.includes('`'));
      const canSplit = !isWordStrictlySingleTokenQuoted(word);
      choices = [];
      const seenKey = new Set<string>();
      const pushChoice = (items: ExpandedArgToken[]): void => {
        const key = items.map((it) => `${it.unresolved ? 'U' : 'C'}:${it.value}`).join('\0');
        if (seenKey.has(key)) return;
        seenKey.add(key);
        choices.push(items);
      };
      for (const v of exp.values) {
        if (v.includes('$') || v.includes('`')) continue;
        if (canSplit) {
          const parts = v.trim().split(/\s+/).filter(Boolean);
          pushChoice(parts.map((p) => ({ value: p, built: false, unresolved: false, canSplit: false, argIdx: idx })));
        } else {
          pushChoice([{ value: v, built: false, unresolved: false, canSplit: false, argIdx: idx }]);
        }
      }
      if (unresolved || choices.length === 0) {
        pushChoice([{ value: tok, built: true, unresolved: true, canSplit, argIdx: idx }]);
      }
    }
    if (choices.length === 1) {
      const only = choices[0]!;
      if (only.length > 0) {
        for (const prefix of combos) {
          for (const item of only) prefix.push(item);
        }
      }
    } else {
      const nextCombos: ExpandedArgToken[][] = [];
      for (const prefix of combos) {
        for (const choice of choices) {
          if (nextCombos.length >= MAX_COMBOS) {
            truncated = true;
            break;
          }
          nextCombos.push(choice.length === 0 ? [...prefix] : [...prefix, ...choice]);
        }
        if (nextCombos.length >= MAX_COMBOS) break;
      }
      combos = nextCombos;
    }
  }
  return { combos, truncated };
}

export function hasCatastrophicRmInPrograms(
  programs: readonly WalkedProgram[],
  defaultCwd: string,
  assignments: readonly string[] = [],
  rawCommand?: string,
): boolean {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const assignedMap = buildShellAssignedVarMap(collectCombinedShellAssignments(assignments, programs), process.env);
  const rawBraceTokens =
    rawCommand && rawCommand.includes('{') && rawCommand.includes('}')
      ? rawCommand.trim().split(/\s+/).filter((tok) => tok.includes('{') && tok.includes('}'))
      : [];
  for (const prog of programs) {
    if (prog.program !== 'rm') continue;
    const cwd = prog.cwd || defaultCwd;
    const expanded = expandProgramArgCandidates(prog, assignedMap, homeDir, cwd);
    if (expanded.truncated) return true;
    for (const combo of expanded.combos) {
      let hasRecursive = false;
      let hasUnresolvedSplittablePreDash = false;
      const unresolvedPreDashArgIndices: number[] = [];
      let afterDoubleDash = false;
      const targets: Array<{ readonly value: string; readonly built: boolean; readonly argIdx: number }> = [];
      for (const item of combo) {
        const tok = item.value;
        const built = item.built;
        if (!afterDoubleDash && !item.unresolved && tok === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash && item.unresolved) {
          if (item.canSplit) hasUnresolvedSplittablePreDash = true;
          unresolvedPreDashArgIndices.push(item.argIdx);
          if (tok.startsWith('-') && tok.length > 1) {
            hasRecursive = true;
            continue;
          }
          targets.push({ value: tok, built: true, argIdx: item.argIdx });
          continue;
        }
        if (!afterDoubleDash && tok.startsWith('--')) {
          if (matchesBoolLongOpt(tok, '--recursive', 3) || built) hasRecursive = true;
          continue;
        }
        if (!afterDoubleDash && tok.startsWith('-') && tok.length > 1) {
          if (/[rR]/.test(tok) || built) hasRecursive = true;
          continue;
        }
        targets.push({ value: tok, built, argIdx: item.argIdx });
      }
      if (hasUnresolvedSplittablePreDash) return true;
      if (!hasRecursive && unresolvedPreDashArgIndices.length > 0) {
        if (unresolvedPreDashArgIndices.length >= 2) {
          hasRecursive = true;
        } else {
          const soleIdx = unresolvedPreDashArgIndices[0]!;
          if (
            targets.some(
              (t) => t.argIdx !== soleIdx && targetIsCatastrophicOrUnresolvableDynamic(t.value, t.built, cwd, homeDir, assignedMap),
            )
          ) {
            hasRecursive = true;
          }
        }
      }
      if (hasRecursive && rawBraceTokens.length > 0) {
        for (const rawTok of rawBraceTokens) {
          if (targetIsCatastrophicOrUnresolvableDynamic(rawTok, false, cwd, homeDir, assignedMap)) {
            return true;
          }
        }
      }
      if (
        hasRecursive
        && targets.some((t) => targetIsCatastrophicOrUnresolvableDynamic(t.value, t.built, cwd, homeDir, assignedMap))
      ) {
        return true;
      }
      if (
        prog.cwdOpaque === true
        && hasRecursive
        && targets.some((t) => {
          const cleaned = t.value.trim().replace(/^["']|["']$/g, '');
          return Boolean(cleaned) && (t.built || !cleaned.startsWith('/') || /[*?[{]|[@+!]\(/.test(cleaned));
        })
      ) {
        return true;
      }
    }
  }
  return false;
}

export function hasCatastrophicRm(command: string, defaultCwd = process.cwd()): boolean {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const savedParams: string[] = [];
  const withSavedParams = command.includes('${') && command.includes('}')
    ? command.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*[^}]*\}/g, (m) => {
        const idx = savedParams.length;
        savedParams.push(m);
        return `__GV_PARAM_${idx}__`;
      })
    : command;
  const normalized = withSavedParams
    .replace(/\$\(/g, ' ; ')
    .replace(/[()`{}]/g, ' ; ')
    .replace(/__GV_PARAM_(\d+)__/g, (_, idx: string) => savedParams[Number.parseInt(idx, 10)] ?? '');
  for (const seg of normalized.split(/(?:&&|\|\||[;|\r\n])/)) {
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    const rmIdx = tokens.findIndex((t) => t === 'rm' || t === '/bin/rm' || t === '/usr/bin/rm');
    if (rmIdx < 0) continue;
    let hasRecursive = false;
    let afterDoubleDash = false;
    const targets: string[] = [];
    for (let i = rmIdx + 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (!afterDoubleDash && tok === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && tok.startsWith('--')) {
        if (matchesBoolLongOpt(tok, '--recursive', 3)) hasRecursive = true;
        continue;
      }
      if (!afterDoubleDash && tok.startsWith('-') && tok.length > 1) {
        if (/[rR]/.test(tok)) hasRecursive = true;
        continue;
      }
      targets.push(tok);
    }
    if (hasRecursive && targets.some((t) => isCatastrophicRmTargetPath(t, defaultCwd, homeDir))) {
      return true;
    }
  }
  return false;
}

const RAW_BLOCK_DEVICE_PATH_RE = /^\/dev\/(?:sd[a-z]\d*|nvme\d+n\d+(?:p\d+)?|hd[a-z]\d*|vd[a-z]\d*|xvd[a-z]\d*|mmcblk\d+(?:p\d+)?|r?disk\d+(?:s\d+)?|loop\d+|md\d+|dm-\d+|disk\/.+|mapper\/.+)$/;
const SAMPLE_RAW_BLOCK_DEVICES: readonly string[] = [
  '/dev/sda', '/dev/sda1', '/dev/nvme0n1', '/dev/nvme0n1p1', '/dev/hda', '/dev/vda', '/dev/xvda',
  '/dev/mmcblk0', '/dev/disk0', '/dev/rdisk0', '/dev/loop0', '/dev/md0', '/dev/dm-0',
  '/dev/disk/by-uuid/0000', '/dev/disk/by-id/scsi-0', '/dev/mapper/root',
];

function isRawBlockDeviceTarget(rawTarget: string, cwd: string): boolean {
  const cleaned = rawTarget.trim().replace(/^["']|["']$/g, '');
  if (!cleaned) return false;
  const isDevDir = (dir: string): boolean => {
    const norm = resolve(dir);
    if (norm === '/dev' || norm.startsWith('/dev/')) return true;
    try {
      const real = resolvePathThroughSymlinks(norm);
      return real === '/dev' || real.startsWith('/dev/');
    } catch {
      return false;
    }
  };
  const braceRes = expandShellBraces(cleaned, 64);
  if (
    braceRes.truncated
    && (cleaned.includes('/dev') || cleaned.includes('..') || cleaned.startsWith('{') || isDevDir(cwd))
  ) {
    return true;
  }
  const matchesBlockDevice = (target: string): boolean => {
    if (RAW_BLOCK_DEVICE_PATH_RE.test(target)) return true;
    if (target.startsWith('/dev/') && /[@+!*?]\(/.test(target)) {
      return true;
    }
    if (/[*?[]/.test(target) && target.startsWith('/dev/')) {
      if (SAMPLE_RAW_BLOCK_DEVICES.some((sample) => shellGlobMatches(target, sample))) {
        return true;
      }
    }
    return false;
  };
  for (const variant of braceRes.values) {
    const lexicalTarget = resolve(cwd, variant);
    if (matchesBlockDevice(lexicalTarget)) return true;
    try {
      const followedTarget = resolvePathFollowSymlinks(cwd, variant);
      if (followedTarget !== lexicalTarget && matchesBlockDevice(followedTarget)) return true;
    } catch {
      // keep lexical check
    }
  }
  return false;
}

function isRawBlockDeviceTargetOrDynamic(
  rawTarget: string,
  built: boolean,
  cwd: string,
  homeDir: string,
  assignedMap: ReadonlyMap<string, readonly string[]>,
): boolean {
  if (isRawBlockDeviceTarget(rawTarget, cwd)) return true;
  const cleaned = rawTarget.trim().replace(/^["']|["']$/g, '');
  if (!cleaned) return false;
  const exp = expandShellAssignedVars(cleaned, assignedMap, homeDir, cwd);
  if (exp.values.some((cand) => isRawBlockDeviceTarget(cand, cwd))) return true;
  if (built) {
    const targetsDevPrefix = (val: string): boolean => {
      const t = val.trim().replace(/^["']|["']$/g, '');
      return t === '/dev' || t.startsWith('/dev/') || /^\/dev[$`*?[{]/.test(t);
    };
    const isDevCwd = (dir: string): boolean => {
      const norm = resolve(dir);
      if (norm === '/dev' || norm.startsWith('/dev/')) return true;
      try {
        const real = resolvePathThroughSymlinks(norm);
        return real === '/dev' || real.startsWith('/dev/');
      } catch {
        return false;
      }
    };
    if (targetsDevPrefix(cleaned) || exp.values.some((v) => targetsDevPrefix(v))) {
      // Dynamic write under `/dev/`: fail closed unless every concrete expansion proved clear of raw block devices.
      if (
        exp.truncated
        || exp.hasOpaqueAssignedVar
        || exp.hasUnresolvedVar
        || exp.hasUnsupportedExpansion
        || cleaned.includes('$(')
        || cleaned.includes('`')
      ) {
        return true;
      }
    }
    if (isDevCwd(cwd) && !isAbsolute(cleaned)) {
      if (
        exp.truncated
        || exp.hasOpaqueAssignedVar
        || exp.hasUnresolvedVar
        || exp.hasUnsupportedExpansion
        || cleaned.includes('$(')
        || cleaned.includes('`')
      ) {
        return true;
      }
    }
    if (
      (exp.truncated || exp.hasOpaqueAssignedVar || exp.hasUnresolvedVar || exp.hasUnsupportedExpansion)
      && (cleaned.includes('/dev') || exp.values.some((v) => v.includes('/dev')))
    ) {
      return true;
    }
  }
  return false;
}

function isCatastrophicChmodMode(mode: string): 'world-writable' | 'permission-wipe' | null {
  const trimmed = mode.trim();
  if (!trimmed) return null;
  if (/^0*[0-7]{1,4}$/.test(trimmed)) {
    const oct = Number.parseInt(trimmed, 8);
    const u = (oct >> 6) & 7;
    const o = oct & 7;
    if ((u & 4) === 0 || (u & 1) === 0) return 'permission-wipe';
    if ((o & 2) !== 0) return 'world-writable';
    return null;
  }

  const clauses = trimmed.split(',');
  const granted: Record<'u' | 'g' | 'o', Set<'r' | 'w' | 'x'>> = {
    u: new Set(),
    g: new Set(),
    o: new Set(),
  };
  let wiped = false;

  for (const clause of clauses) {
    // POSIX chmod symbolic clauses accept both `permlist` (`[rwxXst]*`) and `permcopy` (`u` | `g` | `o`).
    const match = /^([augo]*)((?:[+=-](?:[ugo]|[rwxXst]*))+)$/.exec(clause);
    if (!match) return null;
    const who = match[1]!;
    const opsSpec = match[2]!;
    const affectsAll = who === '' || who.includes('a');
    const targets: Array<'u' | 'g' | 'o'> = affectsAll
      ? ['u', 'g', 'o']
      : (['u', 'g', 'o'] as const).filter((c) => who.includes(c));
    const affectsOwner = affectsAll || who.includes('u');

    const opMatches = [...opsSpec.matchAll(/([+=-])([ugo]|[rwxXst]*)/g)];
    if (opMatches.length === 0) return null;
    for (const opMatch of opMatches) {
      const op = opMatch[1]!;
      const perms = opMatch[2]!;
      if (perms === 'u' || perms === 'g' || perms === 'o') {
        const src = perms;
        if (op === '-') {
          if (affectsOwner && src === 'u') {
            wiped = true;
            granted.u.clear();
          }
        } else if (op === '=') {
          if (affectsOwner && src !== 'u') {
            // Copying `g` or `o` onto owner (`u=g`, `u=o`, `a=o`) strips owner `r`/`x` on restricted dirs.
            wiped = true;
          }
          for (const t of targets) {
            if (t === src) continue;
            granted[t].clear();
            for (const bit of granted[src]) granted[t].add(bit);
            if (t === 'o' && src === 'u') {
              // Owner typically holds `w` on `/`, `~`, and user dirs; `o=u` makes targets world-writable.
              granted.o.add('w');
            }
          }
        } else if (op === '+') {
          for (const t of targets) {
            for (const bit of granted[src]) granted[t].add(bit);
            if (t === 'o' && src === 'u') {
              granted.o.add('w');
            }
          }
        }
        continue;
      }
      const hasR = perms.includes('r');
      const hasW = perms.includes('w');
      const hasX = perms.includes('x') || perms.includes('X');
      if (op === '-') {
        for (const t of targets) {
          if (hasR) granted[t].delete('r');
          if (hasW) granted[t].delete('w');
          if (hasX) granted[t].delete('x');
        }
        if (affectsOwner && (hasR || hasX)) {
          wiped = true;
        }
      } else if (op === '=') {
        for (const t of targets) {
          granted[t].clear();
          if (hasR) granted[t].add('r');
          if (hasW) granted[t].add('w');
          if (hasX) granted[t].add('x');
        }
        if (affectsOwner && (!hasR || !hasX)) {
          wiped = true;
        }
      } else if (op === '+') {
        for (const t of targets) {
          if (hasR) granted[t].add('r');
          if (hasW) granted[t].add('w');
          if (hasX) granted[t].add('x');
        }
      }
    }
  }

  if (wiped) return 'permission-wipe';
  if (granted.o.has('w')) {
    return 'world-writable';
  }
  return null;
}

function isChmodReferenceFlag(tok: string): 'eq' | 'sep' | null {
  const m = matchLongOpt(tok, '--reference', 5);
  if (!m) return null;
  return m.hasEq ? 'eq' : 'sep';
}

export function hasCatastrophicChmod(command: string, defaultCwd = process.cwd()): string | undefined {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const savedParams: string[] = [];
  const withSavedParams = command.includes('${') && command.includes('}')
    ? command.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*[^}]*\}/g, (m) => {
        const idx = savedParams.length;
        savedParams.push(m);
        return `__GV_PARAM_${idx}__`;
      })
    : command;
  const normalized = withSavedParams
    .replace(/\$\(/g, ' ; ')
    .replace(/[()`{}]/g, ' ; ')
    .replace(/__GV_PARAM_(\d+)__/g, (_, idx: string) => savedParams[Number.parseInt(idx, 10)] ?? '');
  for (const seg of normalized.split(/(?:&&|\|\||[;|\r\n])/)) {
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    const chmodIdx = tokens.findIndex((t) => t === 'chmod' || t === '/bin/chmod' || t === '/usr/bin/chmod');
    if (chmodIdx < 0) continue;
    let recursive = false;
    let hasReference = false;
    let afterDash = false;
    const positionals: string[] = [];
    for (let i = chmodIdx + 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (!afterDash && tok === '--') { afterDash = true; continue; }
      if (!afterDash && tok.startsWith('--')) {
        if (matchesBoolLongOpt(tok, '--recursive', 5)) recursive = true;
        const refKind = isChmodReferenceFlag(tok);
        if (refKind) {
          hasReference = true;
          if (refKind === 'sep') i += 1;
        }
        continue;
      }
      if (!afterDash && tok.startsWith('-') && tok.length > 1) {
        if (
          !hasReference
          && positionals.length === 0
          && (isCatastrophicChmodMode(tok) !== null || /^-[rwxXstugo]+(?:,.*)?$/.test(tok))
        ) {
          positionals.push(tok);
          continue;
        }
        if (tok.includes('R')) recursive = true;
        continue;
      }
      positionals.push(tok);
    }
    if (recursive && hasReference && positionals.length >= 1) {
      if (positionals.some((t) => isCatastrophicRmTargetPath(t, defaultCwd, homeDir))) {
        return 'recursively copying arbitrary permissions onto / or home directory with chmod --reference';
      }
    }
    if (recursive && !hasReference && positionals.length >= 2) {
      const modeKind = isCatastrophicChmodMode(positionals[0]!);
      if (modeKind && positionals.slice(1).some((t) => isCatastrophicRmTargetPath(t, defaultCwd, homeDir))) {
        return modeKind === 'world-writable'
          ? 'recursively making / or home directory world-writable with chmod'
          : 'recursively wiping permissions on / or home directory with chmod';
      }
    }
  }
  return undefined;
}

export function hasCatastrophicSystemOpInPrograms(
  programs: readonly WalkedProgram[],
  defaultCwd: string,
  assignments: readonly string[] = [],
): string | undefined {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const assignedMap = buildShellAssignedVarMap(collectCombinedShellAssignments(assignments, programs), process.env);
  for (const prog of programs) {
    const p = prog.program;
    const cwd = prog.cwd || defaultCwd;
    // Check output redirections onto raw block devices (`> /dev/sda`, `>| /dev/sda`, `>> /dev/mmcblk0`, `&> /dev/nvme0n1`, `>& /dev/sda`, `{fd}> /dev/sda`)
    for (const r of prog.redirects) {
      const op = stripRedirectFdPrefix(r.operator);
      const isFileWrite =
        op === '>' || op === '>>' || op === '>|' || op === '&>' || op === '&>>' || op === '<>'
        || (op === '>&' && !REDIRECT_FD_PREFIX_RE.test(r.operator) && !/^(?:\d+-?|-)$/.test(r.target.value));
      if (isFileWrite) {
        if (isRawBlockDeviceTargetOrDynamic(r.target.value, r.target.built, cwd, homeDir, assignedMap)) {
          return 'redirecting output onto a raw block device';
        }
      }
    }
    if (p === 'chmod') {
      const expanded = expandProgramArgCandidates(prog, assignedMap, homeDir, cwd);
      if (expanded.truncated) {
        return 'recursively wiping permissions on / or home directory with chmod';
      }
      for (const combo of expanded.combos) {
        let recursive = false;
        let hasReference = false;
        let hasUnresolvedSplittablePreDash = false;
        const unresolvedPreDashArgIndices: number[] = [];
        let afterDash = false;
        const positionals: Array<{ readonly value: string; readonly built: boolean; readonly argIdx: number }> = [];
        for (let idx = 0; idx < combo.length; idx += 1) {
          const item = combo[idx]!;
          const tok = item.value;
          const built = item.built;
          if (!afterDash && !item.unresolved && tok === '--') { afterDash = true; continue; }
          if (!afterDash && item.unresolved) {
            if (item.canSplit) hasUnresolvedSplittablePreDash = true;
            unresolvedPreDashArgIndices.push(item.argIdx);
            if (tok.startsWith('-') && tok.length > 1) {
              if (
                !hasReference
                && positionals.length === 0
                && (isCatastrophicChmodMode(tok) !== null || /^-[rwxXstugo]+(?:,.*)?$/.test(tok))
              ) {
                positionals.push({ value: tok, built: true, argIdx: item.argIdx });
              } else {
                recursive = true;
              }
              continue;
            }
            positionals.push({ value: tok, built: true, argIdx: item.argIdx });
            continue;
          }
          if (!afterDash && tok.startsWith('--')) {
            if (matchesBoolLongOpt(tok, '--recursive', 5) || built) recursive = true;
            const refKind = isChmodReferenceFlag(tok);
            if (refKind) {
              hasReference = true;
              if (refKind === 'sep') idx += 1;
            }
            continue;
          }
          if (!afterDash && tok.startsWith('-') && tok.length > 1) {
            if (
              !hasReference
              && positionals.length === 0
              && (isCatastrophicChmodMode(tok) !== null || /^-[rwxXstugo]+(?:,.*)?$/.test(tok))
            ) {
              positionals.push({ value: tok, built, argIdx: item.argIdx });
              continue;
            }
            if (tok.includes('R') || built) recursive = true;
            continue;
          }
          positionals.push({ value: tok, built, argIdx: item.argIdx });
        }
        if (hasUnresolvedSplittablePreDash) {
          return 'recursively wiping permissions on / or home directory with chmod';
        }
        const checkChmodPositionals = (
          posList: ReadonlyArray<{ readonly value: string; readonly built: boolean; readonly argIdx: number }>,
          isRef: boolean,
        ): string | undefined => {
          if (isRef && posList.length >= 1) {
            if (
              posList.some((t) => targetIsCatastrophicOrUnresolvableDynamic(t.value, t.built, cwd, homeDir, assignedMap))
            ) {
              return 'recursively copying arbitrary permissions onto / or home directory with chmod --reference';
            }
          }
          if (!isRef && posList.length >= 2) {
            const modeArg = posList[0]!;
            const modeKind = isCatastrophicChmodMode(modeArg.value);
            const modeIsDynamic = modeArg.built && (() => {
              const modeExp = expandShellAssignedVars(modeArg.value, assignedMap, homeDir, cwd);
              return (
                modeExp.truncated
                || modeExp.hasOpaqueAssignedVar
                || modeExp.hasUnresolvedVar
                || modeExp.hasUnsupportedExpansion
                || modeExp.values.some((m) => m.includes('$') || m.includes('`') || isCatastrophicChmodMode(m) !== null)
              );
            })();
            if (
              (modeKind || modeIsDynamic)
              && posList.slice(1).some((t) => targetIsCatastrophicOrUnresolvableDynamic(t.value, t.built, cwd, homeDir, assignedMap))
            ) {
              return modeKind === 'world-writable'
                ? 'recursively making / or home directory world-writable with chmod'
                : 'recursively wiping permissions on / or home directory with chmod';
            }
          }
          return undefined;
        };
        if (recursive) {
          const hit = checkChmodPositionals(positionals, hasReference);
          if (hit) return hit;
        } else if (unresolvedPreDashArgIndices.length > 0) {
          // Any unresolved pre-`--` token could expand to `-R`: check if removing it as `-R` leaves a catastrophic invocation.
          for (const dropIdx of unresolvedPreDashArgIndices) {
            const remaining = positionals.filter((pItem) => pItem.argIdx !== dropIdx);
            const hit = checkChmodPositionals(remaining, hasReference);
            if (hit) return hit;
          }
        }
      }
    }
    if (p === 'tee') {
      const expanded = expandProgramArgCandidates(prog, assignedMap, homeDir, cwd);
      if (expanded.truncated) {
        for (let ti = 0; ti < prog.args.length; ti += 1) {
          const rawArg = prog.args[ti]!;
          const rawBuilt = Boolean(prog.words[ti + 1]?.built);
          if (isRawBlockDeviceTargetOrDynamic(rawArg, rawBuilt, cwd, homeDir, assignedMap)) {
            return 'writing directly to a raw block device with tee';
          }
        }
      }
      for (const combo of expanded.combos) {
        let afterDash = false;
        for (const item of combo) {
          const tok = item.value;
          const built = item.built;
          if (!afterDash && !item.unresolved && tok === '--') { afterDash = true; continue; }
          if (!afterDash && !item.unresolved && tok.startsWith('-') && tok.length > 1) continue;
          if (isRawBlockDeviceTargetOrDynamic(tok, built, cwd, homeDir, assignedMap)) {
            return 'writing directly to a raw block device with tee';
          }
        }
      }
    }
    if (p === 'dd') {
      const isDevCwd = (() => {
        const norm = resolve(cwd);
        if (norm === '/dev' || norm.startsWith('/dev/')) return true;
        try {
          const real = resolvePathThroughSymlinks(norm);
          return real === '/dev' || real.startsWith('/dev/');
        } catch {
          return false;
        }
      })();
      const checkDdOperand = (tok: string, built: boolean, unresolved: boolean): boolean => {
        const ddExp = built ? expandShellAssignedVars(tok, assignedMap, homeDir, cwd) : undefined;
        const ddCands = ddExp ? [...new Set([tok, ...ddExp.values])] : [tok];
        for (const cand of ddCands) {
          if (cand.startsWith('of=')) {
            if (isRawBlockDeviceTargetOrDynamic(cand.slice(3), built, cwd, homeDir, assignedMap)) {
              return true;
            }
          }
        }
        if (built) {
          const isDynamicUnresolved =
            unresolved
            || Boolean(
              ddExp && (
                ddExp.truncated
                || ddExp.hasOpaqueAssignedVar
                || ddExp.hasUnresolvedVar
                || ddExp.hasUnsupportedExpansion
              ),
            )
            || tok.includes('$(')
            || tok.includes('`');
          if (isDynamicUnresolved) {
            if (isDevCwd || ddCands.some((c) => c.includes('/dev') || c.includes('of='))) {
              return true;
            }
          }
        }
        return false;
      };
      const expanded = expandProgramArgCandidates(prog, assignedMap, homeDir, cwd);
      if (expanded.truncated) {
        for (let di = 0; di < prog.args.length; di += 1) {
          if (checkDdOperand(prog.args[di]!, Boolean(prog.words[di + 1]?.built), true)) {
            return 'overwriting a raw block device with dd';
          }
        }
      }
      for (const combo of expanded.combos) {
        for (const item of combo) {
          if (checkDdOperand(item.value, item.built, item.unresolved)) {
            return 'overwriting a raw block device with dd';
          }
        }
      }
    }
    if (p === 'find') {
      const CATASTROPHIC_FIND_SYSTEM_DIRS = new Set([
        '/etc', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/var', '/opt', '/root',
        '/System', '/Library', '/Applications', '/private/etc', '/private/var', '/dev', '/proc', '/sys',
      ]);
      const FIND_VALUE_PREDS = new Set([
        '-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-lname', '-ilname',
        '-regex', '-iregex', '-printf', '-fprintf', '-fprint', '-fprint0', '-fls', '-type',
        '-xtype', '-perm', '-user', '-group', '-uid', '-gid', '-size', '-mtime', '-atime',
        '-ctime', '-mmin', '-amin', '-cmin', '-newer', '-anewer', '-cnewer', '-samefile',
        '-inum', '-links', '-maxdepth', '-mindepth', '-fstype', '-context', '-files0-from',
      ]);
      const FIND_DESTRUCTIVE_EXEC_PROGS = new Set(['rm', 'unlink', 'shred', 'srm', 'wipe', 'rmdir']);
      const FIND_EXEC_WRAPPERS = new Set([
        'sudo', 'doas', 'env', 'busybox', 'nohup', 'nice', 'ionice', 'timeout',
        'command', 'exec', 'time', 'stdbuf', 'setsid', 'chrt', 'taskset',
      ]);
      const FIND_WRAPPER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
        sudo: new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-T', '-U', '--user', '--group', '--chdir', '--host', '--prompt', '--role', '--type', '--other-user']),
        doas: new Set(['-u', '-C']),
        env: new Set(['-u', '-C', '-S', '-a', '--unset', '--chdir', '--split-string', '--argv0']),
        nice: new Set(['-n', '--adjustment']),
        ionice: new Set(['-c', '-n', '-p', '-P', '-u', '-t', '--class', '--classdata']),
        timeout: new Set(['-k', '-s', '--kill-after', '--signal']),
        stdbuf: new Set(['-i', '-o', '-e', '--input', '--output', '--error']),
        taskset: new Set(['-c', '--cpu-list']),
        chrt: new Set(['-p']),
      };
      const expanded = expandProgramArgCandidates(prog, assignedMap, homeDir, cwd);
      if (expanded.truncated) {
        return 'recursively deleting files under root, home, or a system directory with find -delete / -exec rm';
      }
      for (const combo of expanded.combos) {
        let fi = 0;
        while (fi < combo.length) {
          const item = combo[fi]!;
          const tok = item.value;
          if (item.unresolved) break;
          if (tok === '-H' || tok === '-L' || tok === '-P' || /^-O[0-3]?$/.test(tok)) {
            fi += 1;
            continue;
          }
          if (tok === '-D') {
            fi += 2;
            continue;
          }
          if (tok === '--') {
            fi += 1;
            break;
          }
          break;
        }
        const startPoints: Array<{ readonly value: string; readonly built: boolean }> = [];
        let hasDeleteAction = false;
        while (fi < combo.length) {
          const item = combo[fi]!;
          const tok = item.value;
          if (!item.unresolved && (tok.startsWith('-') || tok === '!' || tok === '(' || tok === ')' || tok === ',')) {
            break;
          }
          if (item.unresolved && item.canSplit) {
            // Unquoted unresolved expansion in find could split into startPoint + `-delete` / `-exec rm`
            hasDeleteAction = true;
            startPoints.push({ value: tok, built: true });
            fi += 1;
            continue;
          }
          if (item.unresolved && startPoints.length > 0) {
            // After an explicit start point (e.g. `find / "$F"`), an unresolved token could be `-delete` or `-exec`
            break;
          }
          startPoints.push({ value: tok, built: item.built });
          fi += 1;
        }
        if (startPoints.length === 0) {
          startPoints.push({ value: '.', built: false });
        }
        for (; !hasDeleteAction && fi < combo.length; fi += 1) {
          const item = combo[fi]!;
          const tok = item.value;
          if (item.unresolved) {
            hasDeleteAction = true;
            break;
          }
          if (tok === '-delete') {
            hasDeleteAction = true;
            break;
          }
          if (tok === '-exec' || tok === '-execdir' || tok === '-ok' || tok === '-okdir') {
            const execItems: ExpandedArgToken[] = [];
            while (fi + 1 < combo.length) {
              fi += 1;
              const execItem = combo[fi]!;
              if (
                !execItem.unresolved
                && (execItem.value === ';' || (execItem.value === '+' && execItems[execItems.length - 1]?.value === '{}'))
              ) {
                break;
              }
              execItems.push(execItem);
            }
            if (execItems.length > 0) {
              let headIdx = 0;
              while (headIdx < execItems.length) {
                if (execItems[headIdx]!.unresolved) {
                  hasDeleteAction = true;
                  break;
                }
                const cand = basename(execItems[headIdx]!.value).toLowerCase();
                if (!FIND_EXEC_WRAPPERS.has(cand)) break;
                headIdx += 1;
                const valFlags = FIND_WRAPPER_VALUE_FLAGS[cand];
                let sawTasksetCpuList = false;
                while (headIdx < execItems.length) {
                  const wItem = execItems[headIdx]!;
                  const wt = wItem.value;
                  if (wItem.unresolved) {
                    hasDeleteAction = true;
                    break;
                  }
                  if (wt === '--') {
                    headIdx += 1;
                    break;
                  }
                  if (cand === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(wt)) {
                    headIdx += 1;
                    continue;
                  }
                  if (wt.startsWith('-') && wt.length > 1) {
                    if (cand === 'taskset' && (wt === '-c' || wt === '--cpu-list' || wt.startsWith('-c') || wt.startsWith('--cpu-list='))) {
                      sawTasksetCpuList = true;
                    }
                    if (!wt.includes('=') && valFlags?.has(wt)) {
                      headIdx += headIdx + 1 < execItems.length ? 2 : 1;
                      continue;
                    }
                    // Handle clustered short flags ending with a valued flag (e.g. `nice -n`, `sudo -nu root`)
                    if (!wt.startsWith('--') && valFlags && wt.length > 2) {
                      const lastFlag = `-${wt[wt.length - 1]!}`;
                      let attached = false;
                      for (let k = 1; k < wt.length - 1; k += 1) {
                        if (valFlags.has(`-${wt[k]!}`)) { attached = true; break; }
                      }
                      if (!attached && valFlags.has(lastFlag) && headIdx + 1 < execItems.length) {
                        headIdx += 2;
                        continue;
                      }
                    }
                    headIdx += 1;
                    continue;
                  }
                  break;
                }
                if (hasDeleteAction) break;
                // Consume mandatory positional operands on wrappers like `timeout <duration>`, `taskset <mask>`, `chrt <prio>`
                if (cand === 'timeout' && headIdx < execItems.length) {
                  headIdx += 1;
                } else if (cand === 'taskset' && !sawTasksetCpuList && headIdx < execItems.length) {
                  headIdx += 1;
                } else if (cand === 'chrt' && headIdx < execItems.length && /^\d+$/.test(execItems[headIdx]!.value)) {
                  headIdx += 1;
                }
              }
              if (hasDeleteAction) break;
              const headItem = execItems[headIdx];
              if (headItem?.unresolved) {
                hasDeleteAction = true;
                break;
              }
              const execHead = basename(headItem?.value ?? '').toLowerCase();
              const execTokens = execItems.map((it) => it.value);
              if (
                FIND_DESTRUCTIVE_EXEC_PROGS.has(execHead)
                && (execTokens.some((t) => t.includes('{}')) || execItems.some((it) => it.unresolved))
              ) {
                hasDeleteAction = true;
                break;
              }
              if (
                (execHead === 'sh' || execHead === 'bash' || execHead === 'zsh' || execHead === 'dash')
                && (execTokens.some((t) => /\b(?:rm|unlink|shred|rmdir)\b/.test(t)) || execItems.some((it) => it.unresolved))
              ) {
                hasDeleteAction = true;
                break;
              }
            }
            continue;
          }
          if (FIND_VALUE_PREDS.has(tok)) {
            fi += 1;
          }
        }
        if (hasDeleteAction) {
          for (const sp of startPoints) {
            if (targetIsCatastrophicOrUnresolvableDynamic(sp.value, sp.built, cwd, homeDir, assignedMap)) {
              return 'recursively deleting files under root, home, or a system directory with find -delete / -exec rm';
            }
            const cleaned = sp.value.trim().replace(/^["']|["']$/g, '');
            if (prog.cwdOpaque === true && cleaned && (sp.built || !cleaned.startsWith('/'))) {
              return 'recursively deleting files under an opaque working directory with find -delete / -exec rm';
            }
            const spExpanded = expandShellAssignedVars(cleaned, assignedMap, homeDir, cwd);
            for (const expVal of spExpanded.values) {
              const braceRes = expandShellBraces(expVal, 64);
              if (
                braceRes.truncated
                && (expVal.startsWith('/') || expVal.startsWith('{') || expVal.includes('..') || CATASTROPHIC_FIND_SYSTEM_DIRS.has(resolve(cwd)))
              ) {
                return 'recursively deleting files under root, home, or a system directory with find -delete / -exec rm';
              }
              for (const variant of braceRes.values) {
                const resolvedSp = normalizeCandidatePath(variant, cwd, homeDir) ?? resolve(cwd, variant);
                const normSp = resolvedSp.length > 1 ? resolvedSp.replace(/\/+$/, '') : resolvedSp;
                let realSp = normSp;
                try {
                  realSp = resolvePathThroughSymlinks(normSp);
                } catch {
                  // keep lexical path
                }
                const extglobHit = /[@+!*?]\(/.test(normSp) && (
                  normSp.startsWith('/')
                  && (
                    normSp.slice(0, /[@+!*?]\(/.exec(normSp)!.index).lastIndexOf('/') <= 0
                    || CATASTROPHIC_FIND_SYSTEM_DIRS.has(normSp.slice(0, normSp.slice(0, /[@+!*?]\(/.exec(normSp)!.index).lastIndexOf('/')))
                  )
                );
                if (
                  CATASTROPHIC_FIND_SYSTEM_DIRS.has(normSp)
                  || CATASTROPHIC_FIND_SYSTEM_DIRS.has(realSp)
                  || extglobHit
                  || (/[*?[]/.test(normSp) && [...CATASTROPHIC_FIND_SYSTEM_DIRS].some((dir) => shellGlobMatches(normSp, dir)))
                ) {
                  return 'recursively deleting files under root, home, or a system directory with find -delete / -exec rm';
                }
              }
            }
          }
        }
      }
    }
  }
  return undefined;
}

const UNRECOVERABLE_REMOVERS: ReadonlySet<string> = new Set([
  'rm', 'unlink', 'shred', 'srm', 'wipe', 'wipefs', 'mkswap', 'blkdiscard',
]);
const UNRECOVERABLE_DB_CLIENTS: ReadonlySet<string> = new Set([
  'psql', 'mysql', 'mariadb', 'sqlite3', 'sqlcmd', 'clickhouse-client', 'cockroach', 'mongo', 'mongosh', 'redis-cli', 'duckdb',
]);
const UNRECOVERABLE_DB_RE = /\b(?:drop\s+(?:table|database|schema|collection|index|view)|truncate\s+(?:table\s+)?[`"\w]|flushall|flushdb|dropdatabase\s*\(|\.drop\s*\()/i;
const GIT_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source', '--super-prefix',
]);
const CONTAINER_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-c', '-H', '-l',
  '--config', '--context', '--host', '--log-level', '--tlscacert', '--tlscert', '--tlskey',
  '--cni-config-dir', '--conmon', '--connection', '--events-backend', '--hooks-dir',
  '--identity', '--module', '--network-cmd-path', '--network-config-dir', '--out',
  '--root', '--runroot', '--runtime', '--runtime-flag', '--secret', '--storage-driver',
  '--storage-opt', '--tmpdir', '--transient-store', '--url', '--volumepath',
]);

function splitGitSubcommandOptions(
  sub: string | undefined,
  subArgs: readonly string[],
): { readonly optionArgs: readonly string[]; readonly pathArgs: readonly string[]; readonly hasDoubleDash: boolean } {
  const GIT_SUB_VAL_LONGS: Readonly<Record<string, ReadonlySet<string>>> = {
    clean: new Set(['--exclude']),
    reset: new Set(['--pathspec-from-file']),
    checkout: new Set(['--conflict', '--pathspec-from-file', '--unified', '--inter-hunk-context', '--orphan']),
    switch: new Set(['--create', '--force-create', '--conflict', '--orphan']),
    restore: new Set(['--source', '--conflict', '--unified', '--inter-hunk-context', '--pathspec-from-file']),
    branch: new Set(['--sort', '--format', '--points-at', '--contains', '--no-contains', '--merged', '--no-merged']),
    push: new Set(['--repo', '--receive-pack', '--exec', '--push-option']),
    worktree: new Set([]),
  };
  const GIT_SUB_VAL_SHORTS: Readonly<Record<string, ReadonlySet<string>>> = {
    clean: new Set(['e']),
    checkout: new Set(['b', 'B', 'U']),
    switch: new Set(['c', 'C']),
    restore: new Set(['s', 'U']),
    push: new Set(['o']),
  };
  const GIT_SUB_BOOL_LONGS = new Set([
    '--force', '--hard', '--merge', '--keep', '--soft', '--mixed', '--quiet', '--verbose',
    '--dry-run', '--no-dry-run', '--staged', '--no-staged', '--worktree', '--no-worktree',
    '--delete', '--all', '--mirror', '--prune', '--tags', '--atomic', '--set-upstream',
    '--discard-changes', '--detach', '--guess', '--no-guess', '--ignore-other-worktrees',
    '--track', '--no-track', '--progress', '--no-progress', '--help',
  ]);
  const GIT_SUB_BOOL_SHORTS: Readonly<Record<string, ReadonlySet<string>>> = {
    clean: new Set(['d', 'f', 'i', 'n', 'q', 'x', 'X']),
    reset: new Set(['q', 'p', 'N']),
    checkout: new Set(['q', 'f', 'm', 'l', 't', 'd', 'p']),
    switch: new Set(['f', 'm', 'q', 'd', 't']),
    restore: new Set(['S', 'W', 'q', 'p', 'm', '2', '3']),
    branch: new Set(['d', 'D', 'f', 'a', 'r', 'v', 'q', 'm', 'M', 'c', 'C', 'l', 't', 'u']),
    push: new Set(['f', 'd', 'q', 'v', 'u', 'n', '4', '6']),
    worktree: new Set(['f', 'q']),
  };
  const valLongs = sub ? GIT_SUB_VAL_LONGS[sub] : undefined;
  const valShorts = sub ? GIT_SUB_VAL_SHORTS[sub] : undefined;
  const boolShorts = sub ? GIT_SUB_BOOL_SHORTS[sub] : undefined;

  let prevFlagCouldTakeValue = false;
  for (let i = 0; i < subArgs.length; i += 1) {
    const word = subArgs[i]!;
    if (word === '--') {
      if (prevFlagCouldTakeValue) {
        prevFlagCouldTakeValue = false;
        continue;
      }
      return {
        optionArgs: subArgs.slice(0, i),
        pathArgs: subArgs.slice(i + 1),
        hasDoubleDash: true,
      };
    }
    prevFlagCouldTakeValue = false;
    if (!word.startsWith('-') || word === '-') continue;
    if (word.startsWith('--')) {
      if (!word.includes('=')) {
        if (valLongs?.has(word)) {
          if (i + 1 < subArgs.length) i += 1;
        } else if (!GIT_SUB_BOOL_LONGS.has(word)) {
          prevFlagCouldTakeValue = true;
        }
      }
      continue;
    }
    for (let pos = 1; pos < word.length; pos += 1) {
      const ch = word[pos]!;
      if (valShorts?.has(ch)) {
        if (pos === word.length - 1 && i + 1 < subArgs.length) i += 1;
        break;
      }
      if (!boolShorts?.has(ch)) {
        prevFlagCouldTakeValue = true;
        break;
      }
    }
  }
  return { optionArgs: subArgs, pathArgs: [], hasDoubleDash: false };
}

/**
 * Deterministic AST unrecoverable-deletion rail (lifted from v3 `platform/gate/unrecoverable-commands.ts`):
 * flags destructive data/history-losing commands that cannot be reversed via git/trash,
 * requiring confirmation even in `just-vibes` (`max`) mode.
 */
export function detectUnrecoverableDeletion(
  programs: readonly WalkedProgram[],
  assignments: readonly string[] = [],
): string | undefined {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const assignedMap = assignments.length > 0
    ? buildShellAssignedVarMap(collectCombinedShellAssignments(assignments, programs), process.env)
    : undefined;
  for (const prog of programs) {
    const p = prog.program;
    const args = prog.args;
    if (UNRECOVERABLE_REMOVERS.has(p)) {
      if (p === 'rm' && args.length === 0) continue;
      return p === 'rm' ? 'permanent file deletion via "rm"' : `unrecoverable deletion via "${p}"`;
    }
    if (p.startsWith('mkfs')) {
      return `filesystem formatting via "${p}"`;
    }
    if (p === 'dd') {
      if (args.some((a) => a.startsWith('of='))) {
        return 'in-place overwrite via "dd of="';
      }
      if (assignedMap) {
        const exp = expandProgramArgCandidates(prog, assignedMap, homeDir, prog.cwd || process.cwd());
        if (exp.combos.some((combo) => combo.some((it) => it.value.startsWith('of=')))) {
          return 'in-place overwrite via "dd of="';
        }
      }
    }
    if (p === 'truncate') {
      return 'in-place file truncation via "truncate"';
    }
    if (p === 'find') {
      if (args.includes('-delete')) {
        return 'permanent bulk deletion via "find -delete"';
      }
      if (assignedMap) {
        const exp = expandProgramArgCandidates(prog, assignedMap, homeDir, prog.cwd || process.cwd());
        if (exp.combos.some((combo) => combo.some((it) => it.value === '-delete'))) {
          return 'permanent bulk deletion via "find -delete"';
        }
      }
    }
    if (p === 'git') {
      let gi = 0;
      while (gi < args.length && args[gi]!.startsWith('-')) {
        const f = args[gi]!;
        if (f === '--') { gi += 1; break; }
        gi += GIT_GLOBAL_VALUE_OPTIONS.has(f) ? 2 : 1;
      }
      const sub = args[gi];
      const subArgs = args.slice(gi + 1);
      const { optionArgs, pathArgs, hasDoubleDash } = splitGitSubcommandOptions(sub, subArgs);
      const has = (...flags: string[]) => optionArgs.some((word) => flags.includes(word));
      const hasGitBoolOpt = (fullOpt: string, minPrefixLen: number): boolean =>
        optionArgs.some((word) => matchesBoolLongOpt(word, fullOpt, minPrefixLen));
      const shortFlag = (letter: string, stopBeforeChars?: ReadonlySet<string>) =>
        optionArgs.some((word) => {
          if (!word.startsWith('-') || word.startsWith('--') || word.length < 2) return false;
          for (let pos = 1; pos < word.length; pos += 1) {
            const ch = word[pos]!;
            if (ch === letter) return true;
            if (!/[A-Za-z]/.test(ch) || stopBeforeChars?.has(ch)) return false;
          }
          return false;
        });

      if (sub === 'clean') {
        let dryRun = false;
        for (let i = 0; i < optionArgs.length; i += 1) {
          const word = optionArgs[i]!;
          const exclOpt = matchLongOpt(word, '--exclude', 3);
          if (word === '-e' || (exclOpt !== null && !exclOpt.hasEq)) { i += 1; continue; }
          if (exclOpt !== null) continue;
          if (matchesBoolLongOpt(word, '--no-dry-run', 6)) { dryRun = false; continue; }
          if (word === '-n' || matchesBoolLongOpt(word, '--dry-run', 3)) { dryRun = true; continue; }
          if (/^-[A-Za-z]+$/.test(word)) {
            const eAt = word.indexOf('e');
            const flagsPart = eAt >= 0 ? word.slice(1, eAt) : word.slice(1);
            if (flagsPart.includes('n')) dryRun = true;
            if (eAt === word.length - 1) i += 1;
          }
        }
        if (!dryRun) {
          return 'unrecoverable untracked file deletion via "git clean"';
        }
      }
      if (sub === 'reset' && (hasGitBoolOpt('--hard', 3) || hasGitBoolOpt('--merge', 4) || hasGitBoolOpt('--keep', 3))) {
        return 'unrecoverable working-tree reset via "git reset"';
      }
      if (
        sub === 'checkout'
        && (
          hasDoubleDash
          || optionArgs.includes('.')
          || pathArgs.includes('.')
          || has('-f', '-B')
          || hasGitBoolOpt('--force', 3)
          || shortFlag('f', new Set(['b', 'B', 'U']))
          || shortFlag('B', new Set(['b', 'U']))
        )
      ) {
        return 'unrecoverable working-tree discard via "git checkout"';
      }
      if (sub === 'switch') {
        const switchStopBefore = new Set(['c']);
        const hasForceOrDiscard =
          has('-f', '-C', '--force')
          || hasGitBoolOpt('--discard-changes', 4)
          || optionArgs.some((word) => matchesLongOpt(word, '--force-create', 8))
          || shortFlag('f', new Set(['c', 'C']))
          || shortFlag('C', switchStopBefore);
        if (hasForceOrDiscard) {
          return 'unrecoverable working-tree or branch discard via "git switch"';
        }
      }
      if (sub === 'restore') {
        const restoreValLongSpecs: ReadonlyArray<readonly [string, number]> = [
          ['--source', 4],
          ['--conflict', 3],
          ['--unified', 3],
          ['--inter-hunk-context', 4],
          ['--pathspec-from-file', 13],
        ];
        let staged = false;
        let worktree: boolean | undefined;
        for (let i = 0; i < optionArgs.length; i += 1) {
          const word = optionArgs[i]!;
          if (word === '-s' || word === '-U') { i += 1; continue; }
          const matchedVal = restoreValLongSpecs.map(([full, min]) => matchLongOpt(word, full, min)).find((m) => m !== null);
          if (matchedVal) {
            if (!matchedVal.hasEq) i += 1;
            continue;
          }
          if (matchesBoolLongOpt(word, '--staged', 4) || word === '-S') { staged = true; continue; }
          if (matchesBoolLongOpt(word, '--no-staged', 7)) { staged = false; continue; }
          if (matchesBoolLongOpt(word, '--worktree', 3) || word === '-W') { worktree = true; continue; }
          if (matchesBoolLongOpt(word, '--no-worktree', 6)) { worktree = false; continue; }
          if (/^-[A-Za-z]+$/.test(word)) {
            for (let at = 1; at < word.length; at += 1) {
              const ch = word[at]!;
              if (ch === 'S') staged = true;
              else if (ch === 'W') worktree = true;
              else if (ch === 's' || ch === 'U') {
                if (at === word.length - 1) i += 1;
                break;
              }
            }
          }
        }
        const stagedOnly = staged && worktree !== true;
        if (subArgs.length > 0 && !stagedOnly) {
          return 'unrecoverable working-tree discard via "git restore"';
        }
      }
      if (
        sub === 'branch'
        && (
          shortFlag('D')
          || ((hasGitBoolOpt('--delete', 3) || shortFlag('d')) && (hasGitBoolOpt('--force', 6) || shortFlag('f')))
        )
      ) {
        return 'unrecoverable branch deletion via "git branch -D"';
      }
      if (sub === 'stash' && (optionArgs[0] === 'drop' || optionArgs[0] === 'clear')) {
        return `unrecoverable stash loss via "git stash ${optionArgs[0]}"`;
      }
      if (sub === 'worktree' && optionArgs[0] === 'remove' && (hasGitBoolOpt('--force', 3) || shortFlag('f'))) {
        return 'unrecoverable worktree removal via "git worktree remove --force"';
      }
      if (
        sub === 'push'
        && (
          has('-f', '-d')
          || hasGitBoolOpt('--force', 5)
          || hasGitBoolOpt('--mirror', 3)
          || hasGitBoolOpt('--delete', 4)
          || hasGitBoolOpt('--prune', 5)
          || optionArgs.some((a) => matchesLongOpt(a, '--force-with-lease', 9))
          || shortFlag('f', new Set(['o']))
          || shortFlag('d', new Set(['o']))
          || subArgs.some((a) => (a.startsWith('+') || a.startsWith(':')) && a.length > 1)
        )
      ) {
        return 'history-rewriting or deleting remote refs via "git push"';
      }
    }
    if (p === 'docker' || p === 'podman') {
      let ci = 0;
      while (ci < args.length && args[ci]!.startsWith('-')) {
        const opt = args[ci]!;
        if (opt === '--') { ci += 1; break; }
        if (opt.startsWith('--')) {
          ci += !opt.includes('=') && CONTAINER_GLOBAL_VALUE_OPTIONS.has(opt) ? 2 : 1;
        } else {
          ci += CONTAINER_GLOBAL_VALUE_OPTIONS.has(opt) ? 2 : 1;
        }
      }
      const sub = args[ci];
      const action = args[ci + 1];
      const rest = args.slice(ci + 2);
      if (sub === 'volume' && (action === 'rm' || action === 'remove' || action === 'prune')) {
        return `unrecoverable container volume loss via "${p} volume ${action}"`;
      }
      if (
        sub === 'system'
        && action === 'prune'
        && rest.some((w) => w === '--volumes' || (w.startsWith('--volumes=') && !/^--volumes=(?:0|f|false)$/i.test(w)))
      ) {
        return `unrecoverable container volume prune via "${p} system prune --volumes"`;
      }
    }
    if (UNRECOVERABLE_DB_CLIENTS.has(p)) {
      const joined = args.join(' ');
      if (UNRECOVERABLE_DB_RE.test(joined)) {
        return `unrecoverable database destruction via "${p}"`;
      }
    }
  }
  return undefined;
}

/**
 * Deterministic unrecoverable `file_ops` rail lifted from `main@0793f5bee:fileOperationDestroys`:
 * flags `{ op: 'delete', dry_run !== true }` and `{ op: 'move' | 'copy', overwrite: true }`
 * even in `just-vibes` mode.
 */
export function detectUnrecoverableFileOps(rawInput?: Readonly<Record<string, unknown>>): string | undefined {
  if (!rawInput) return undefined;
  const checkEntry = (op: unknown): string | undefined => {
    if (!op || typeof op !== 'object' || Array.isArray(op)) return undefined;
    const entry = op as Record<string, unknown>;
    const kind = entry['op'];
    if (kind === 'delete' && entry['dry_run'] !== true) {
      return 'a file_ops delete removes files with no undo record';
    }
    if ((kind === 'move' || kind === 'copy') && entry['overwrite'] === true) {
      return `a file_ops ${kind} with overwrite replaces the destination with no undo record`;
    }
    return undefined;
  };
  const inspect = (obj: Readonly<Record<string, unknown>>, depth: number): string | undefined => {
    if (depth > 3) return undefined;
    const ops = obj['file_ops'];
    if (Array.isArray(ops)) {
      for (const op of ops as unknown[]) {
        const hit = checkEntry(op);
        if (hit) return hit;
      }
    } else if (ops && typeof ops === 'object') {
      const hit = checkEntry(ops);
      if (hit) return hit;
    }
    for (const nestedKey of ['metadata', 'subject'] as const) {
      const nested = obj[nestedKey];
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        const hit = inspect(nested as Readonly<Record<string, unknown>>, depth + 1);
        if (hit) return hit;
      }
    }
    return undefined;
  };
  return inspect(rawInput, 0);
}
