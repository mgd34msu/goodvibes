/**
 * validation.ts, the door the declarative DSL is checked at.
 *
 * The rule this file exists to enforce: a trigger definition is DATA. There is
 * no probe kind that evaluates a JS expression, no extract kind that runs code,
 * and no fire action that composes a new command at fire time. The platform has no
 * JS sandbox, and a config-driven unattended watcher is not the place to add
 * one, so anything that smells like code is rejected here rather than defended
 * against later.
 *
 * Probes are argv-form: a command probe takes `command` plus an `args` array
 * and is spawned without a shell, so no extracted value can ever become a shell
 * metacharacter. Nothing in a probe is interpolated at run time.
 */

import { deliveryChannelProblem } from '../channels/delivery/types.js';
import type {
  ComparisonOperator,
  TriggerDefinition,
  TriggerExtract,
  TriggerFireAction,
  TriggerProbe,
  TriggerRule,
  TriggerSpec,
  WindowAggregate,
} from './types.js';

export class TriggerDefinitionError extends Error {
  readonly field: string;
  constructor(field: string, message: string) {
    super(`${field}: ${message}`);
    this.name = 'TriggerDefinitionError';
    this.field = field;
  }
}

const PROBE_KINDS = new Set(['http', 'file', 'command', 'platform-tool']);
const EXTRACT_KINDS = new Set(['jsonpath', 'regex', 'jq-subset', 'raw']);
const RULE_KINDS = new Set([
  'change',
  'value',
  'transition',
  'threshold',
  'debounce-n',
  'dedup-ttl',
  'rate-of-change',
  'windowed-aggregate',
  'correlation',
]);
const ACTION_KINDS = new Set(['agent-turn', 'action-grant']);
/** The operators rules.ts compare() implements; the Record keeps the list in step with the type. */
const COMPARISON_OPERATORS = new Set(Object.keys({
  eq: true, ne: true, lt: true, lte: true, gt: true, gte: true, contains: true, 'not-contains': true, matches: true,
} satisfies Record<ComparisonOperator, true>));
/** The aggregates rules.ts aggregate() computes. */
const WINDOW_AGGREGATES = new Set(Object.keys({
  min: true, max: true, mean: true, sum: true, count: true, stddev: true,
} satisfies Record<WindowAggregate, true>));

/**
 * Kinds a caller might reach for to smuggle code in. Named explicitly so the
 * refusal message says what is wrong instead of "unknown kind".
 */
const REJECTED_PROBE_KINDS: Readonly<Record<string, string>> = {
  js: 'JavaScript probes are not supported, the trigger DSL is declarative.',
  javascript: 'JavaScript probes are not supported, the trigger DSL is declarative.',
  eval: 'Expression evaluation is not a probe kind.',
  expression: 'Expression evaluation is not a probe kind.',
  script: 'Script probes are not supported, use a command probe with argv and no shell.',
  shell: 'Shell probes are not supported, use a command probe with argv and no shell.',
  function: 'Function probes are not supported, the trigger DSL is declarative.',
};

const REJECTED_ACTION_KINDS: Readonly<Record<string, string>> = {
  shell: 'A trigger may not compose a shell command at fire time. Pre-register an action grant instead.',
  command: 'A trigger may not compose a command at fire time. Pre-register an action grant instead.',
  exec: 'A trigger may not exec at fire time. Pre-register an action grant instead.',
  js: 'A trigger may not run JavaScript at fire time.',
  eval: 'A trigger may not evaluate an expression at fire time.',
};

const ALLOWED_REGEX_FLAGS = new Set(['i', 'm', 's', 'u']);
const JSONPATH_PATTERN = /^\$(?:\.[A-Za-z_][A-Za-z0-9_-]*|\["[^"\]]+"\]|\[\d+\]|\[\*\])*$/;
const JQ_SUBSET_PATTERN = /^\.(?:[A-Za-z_][A-Za-z0-9_-]*|\[\d+\]|\[\])*(?:\s*\|\s*(?:length|keys|first|last))?$/;
const MAX_REGEX_LENGTH = 512;
const MAX_STRING_LENGTH = 8_192;

function requireObject(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TriggerDefinitionError(field, 'must be an object');
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TriggerDefinitionError(field, 'must be a non-empty string');
  }
  if (value.length > MAX_STRING_LENGTH) {
    throw new TriggerDefinitionError(field, `must be at most ${MAX_STRING_LENGTH} characters`);
  }
  return value;
}

function requirePositiveInt(value: unknown, field: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || value > max) {
    throw new TriggerDefinitionError(field, `must be a positive integer no greater than ${max}`);
  }
  return value;
}

/** A zero-or-more whole count (a TTL or interval that may be 0), the form the persisted snapshot demands. */
function requireCount(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TriggerDefinitionError(field, 'must be a non-negative whole number');
  }
  return value;
}

function requireStringMap(value: unknown, field: string): void {
  const entries = requireObject(value, field);
  for (const [key, entry] of Object.entries(entries)) {
    if (typeof entry !== 'string') throw new TriggerDefinitionError(`${field}.${key}`, 'must be a string');
  }
}

function optionalString(value: unknown, field: string): void {
  if (value !== undefined && typeof value !== 'string') throw new TriggerDefinitionError(field, 'must be a string when present');
}

function optionalChoice(value: unknown, choices: readonly string[], field: string): void {
  if (value !== undefined && !(typeof value === 'string' && choices.includes(value))) {
    throw new TriggerDefinitionError(field, `must be one of ${choices.join(', ')}`);
  }
}

function requireFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TriggerDefinitionError(field, 'must be a finite number');
  }
  return value;
}

/**
 * Rejects anything non-serialisable anywhere in a definition subtree. A
 * function on any field is the exact shape "arbitrary JS" would arrive in.
 */
export function assertPlainData(value: unknown, field: string, depth = 0): void {
  if (depth > 12) {
    throw new TriggerDefinitionError(field, 'is nested too deeply');
  }
  if (value === null || value === undefined) return;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return;
  if (type === 'number') {
    // JSON has no Infinity or NaN: the snapshot store refuses them at save and would take the whole trigger family down.
    if (!Number.isFinite(value)) throw new TriggerDefinitionError(field, 'must be a finite number');
    return;
  }
  if (type === 'function') {
    throw new TriggerDefinitionError(field, 'must not be a function, the trigger DSL is declarative data, not code');
  }
  if (type !== 'object') {
    throw new TriggerDefinitionError(field, `must not be a ${type} value`);
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => { assertPlainData(entry, `${field}[${index}]`, depth + 1); });
    return;
  }
  if (value instanceof RegExp || value instanceof Date || value instanceof Map || value instanceof Set) {
    throw new TriggerDefinitionError(field, 'must be plain JSON data');
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    assertPlainData(entry, `${field}.${key}`, depth + 1);
  }
}

/** Set only while a stored definition is re-read, so a pattern saved before this rule existed does not make its whole store unreadable. It is still refused when it runs. */
let readingPersistedDefinition = false;

const MAX_QUANTIFIER_BOUND = 1_000;
const MAX_CONSECUTIVE_OPTIONALS = 8;
const MAX_AMBIGUOUS_BRANCH_FACTOR = 16;

interface CharSet {
  w0: number;
  w1: number;
  w2: number;
  w3: number;
  /** Bit 0: non-ASCII whitespace, bit 1: non-ASCII non-whitespace. */
  nonAscii: number;
}

function emptyCharSet(): CharSet {
  return { w0: 0, w1: 0, w2: 0, w3: 0, nonAscii: 0 };
}

function anyCharSet(): CharSet {
  return { w0: -1, w1: -1, w2: -1, w3: -1, nonAscii: 3 };
}

function addAsciiBit(set: CharSet, code: number): void {
  if (code < 32) set.w0 |= 1 << code;
  else if (code < 64) set.w1 |= 1 << (code - 32);
  else if (code < 96) set.w2 |= 1 << (code - 64);
  else if (code < 128) set.w3 |= 1 << (code - 96);
}

function addCharCode(set: CharSet, code: number, ignoreCase: boolean, unicode: boolean): void {
  if (code < 128) {
    addAsciiBit(set, code);
    if (ignoreCase) {
      if (code >= 65 && code <= 90) addAsciiBit(set, code + 32);
      else if (code >= 97 && code <= 122) addAsciiBit(set, code - 32);
      // Under Unicode case folding (`iu`), ASCII `k`/`K` also matches U+212A (Kelvin sign)
      // and `s`/`S` also matches U+017F (Latin small letter long s).
      if (unicode && (code === 75 || code === 107 || code === 83 || code === 115)) {
        set.nonAscii |= 2;
      }
    }
    return;
  }
  const ch = code <= 0x10ffff ? String.fromCodePoint(code) : '';
  set.nonAscii |= /\s/.test(ch) ? 1 : 2;
  if (ignoreCase && unicode) {
    if (code === 0x017f) {
      addAsciiBit(set, 83);
      addAsciiBit(set, 115);
    } else if (code === 0x212a) {
      addAsciiBit(set, 75);
      addAsciiBit(set, 107);
    }
  }
}

function addCodePointRange(set: CharSet, from: number, to: number, ignoreCase: boolean, unicode: boolean): void {
  const start = Math.max(0, from);
  const end = Math.min(127, to);
  for (let code = start; code <= end; code += 1) addCharCode(set, code, ignoreCase, unicode);
  if (to >= 128) {
    set.nonAscii = 3;
    if (ignoreCase && unicode) {
      if (from <= 0x017f && to >= 0x017f) {
        addAsciiBit(set, 83);
        addAsciiBit(set, 115);
      }
      if (from <= 0x212a && to >= 0x212a) {
        addAsciiBit(set, 75);
        addAsciiBit(set, 107);
      }
    }
  }
}

function unionCharSets(a: CharSet, b: CharSet): CharSet {
  return {
    w0: a.w0 | b.w0,
    w1: a.w1 | b.w1,
    w2: a.w2 | b.w2,
    w3: a.w3 | b.w3,
    nonAscii: a.nonAscii | b.nonAscii,
  };
}

function complementCharSet(set: CharSet): CharSet {
  return {
    w0: ~set.w0,
    w1: ~set.w1,
    w2: ~set.w2,
    w3: ~set.w3,
    nonAscii: (~set.nonAscii) & 3,
  };
}

function charSetsOverlap(a: CharSet, b: CharSet): boolean {
  return ((a.w0 & b.w0) | (a.w1 & b.w1) | (a.w2 & b.w2) | (a.w3 & b.w3) | (a.nonAscii & b.nonAscii)) !== 0;
}

function isWildcardCharSet(set: CharSet): boolean {
  // Matches letters, digits, and whitespace simultaneously (e.g. `.`, `[\s\S]`, `[^]`).
  const hasLower = (set.w3 & (1 << (97 - 96))) !== 0;
  const hasDigit = (set.w1 & (1 << (48 - 32))) !== 0;
  const hasSpace = (set.w1 & (1 << (32 - 32))) !== 0;
  return hasLower && hasDigit && hasSpace;
}

function builtinClassEscapeCharSet(ch: 'd' | 'D' | 'w' | 'W' | 's' | 'S', ignoreCase: boolean, unicode: boolean): CharSet {
  const set = emptyCharSet();
  switch (ch) {
    case 'd':
      addCodePointRange(set, 48, 57, false, false);
      return set;
    case 'D':
      addCodePointRange(set, 48, 57, false, false);
      return complementCharSet(set);
    case 'w':
      addCodePointRange(set, 48, 57, false, false);
      addCodePointRange(set, 65, 90, false, false);
      addCodePointRange(set, 97, 122, false, false);
      addAsciiBit(set, 95);
      if (ignoreCase && unicode) set.nonAscii |= 2;
      return set;
    case 'W':
      addCodePointRange(set, 48, 57, false, false);
      addCodePointRange(set, 65, 90, false, false);
      addCodePointRange(set, 97, 122, false, false);
      addAsciiBit(set, 95);
      // Even under `iu` (where `\w` adds U+017F and U+212A), `\W` still matches
      // virtually all non-ASCII non-whitespace characters, so `nonAscii` stays 3.
      return complementCharSet(set);
    case 's':
      for (const code of [9, 10, 11, 12, 13, 32]) addAsciiBit(set, code);
      set.nonAscii = 1;
      return set;
    case 'S':
      for (const code of [9, 10, 11, 12, 13, 32]) addAsciiBit(set, code);
      set.nonAscii = 1;
      return complementCharSet(set);
  }
}

const SIMPLE_CONTROL_ESCAPES: Readonly<Record<string, number>> = {
  n: 10,
  r: 13,
  t: 9,
  f: 12,
  v: 11,
};

interface ParsedRegexEscape {
  readonly next: number;
  readonly code: number | null;
  readonly set: CharSet | null;
  readonly isAssertion: boolean;
  readonly isAllNonAsciiSpace?: boolean;
  readonly isAllNonAsciiNonSpace?: boolean;
  readonly isUncertain?: boolean;
  readonly error?: string;
}

function readLegacyOctal(pattern: string, index: number): { readonly code: number; readonly next: number } {
  let value = pattern.charCodeAt(index + 1) - 48;
  let next = index + 2;
  const maxDigits = value <= 3 ? 3 : 2;
  for (let count = 1; count < maxDigits && next < pattern.length; count += 1) {
    const digit = pattern.charCodeAt(next) - 48;
    if (digit < 0 || digit > 7) break;
    value = value * 8 + digit;
    next += 1;
  }
  return { code: value, next };
}

/**
 * Parses one regex escape starting at `index` (a backslash), matching ECMAScript
 * grammar in both `u` and Annex-B non-`u` modes so the static analyzer never
 * desyncs from the JS engine on malformed escapes (`\x(`, `\u(`, `\u{...}`, `\p{...}`, `\c(`).
 */
function readRegexEscape(
  pattern: string,
  index: number,
  ignoreCase: boolean,
  unicode: boolean,
  inClass: boolean,
): ParsedRegexEscape {
  const esc = pattern[index + 1];
  if (esc === undefined) {
    return { next: index + 1, code: 92, set: null, isAssertion: false };
  }
  if (esc >= '1' && esc <= '9') {
    if (!inClass) {
      return {
        next: index + 2,
        code: null,
        set: null,
        isAssertion: false,
        error: 'uses a numeric backreference (\\1..\\9), which can backtrack exponentially on a crafted line',
      };
    }
    // Inside a character class in non-`u` mode, `\1`..`\7` are Annex-B legacy octal escapes
    // and `\8`/`\9` match literal `'8'`/`'9'`.
    if (esc <= '7') {
      const octal = readLegacyOctal(pattern, index);
      return { next: octal.next, code: octal.code, set: null, isAssertion: false };
    }
    return { next: index + 2, code: esc.charCodeAt(0), set: null, isAssertion: false };
  }
  if (esc === '0') {
    const octal = readLegacyOctal(pattern, index);
    return { next: octal.next, code: octal.code, set: null, isAssertion: false };
  }
  if (!inClass && esc === 'k' && pattern[index + 2] === '<') {
    return {
      next: index + 2,
      code: null,
      set: null,
      isAssertion: false,
      error: 'uses a named backreference (\\k<...>), which can backtrack exponentially on a crafted line',
    };
  }
  if (esc === 'b') {
    return inClass
      ? { next: index + 2, code: 8, set: null, isAssertion: false }
      : { next: index + 2, code: null, set: null, isAssertion: true };
  }
  if (esc === 'B' && !inClass) {
    return { next: index + 2, code: null, set: null, isAssertion: true };
  }
  if (esc === 'd' || esc === 'D' || esc === 'w' || esc === 'W' || esc === 's' || esc === 'S') {
    return {
      next: index + 2,
      code: null,
      set: builtinClassEscapeCharSet(esc, ignoreCase, unicode),
      isAssertion: false,
      isAllNonAsciiSpace: esc === 's',
      isAllNonAsciiNonSpace: esc === 'S',
    };
  }
  const simpleControl = Object.hasOwn(SIMPLE_CONTROL_ESCAPES, esc) ? SIMPLE_CONTROL_ESCAPES[esc] : undefined;
  if (simpleControl !== undefined) {
    return { next: index + 2, code: simpleControl, set: null, isAssertion: false };
  }
  if (esc === 'c') {
    const letter = pattern[index + 2] ?? '';
    if (/^[A-Za-z]$/.test(letter)) {
      return { next: index + 3, code: letter.charCodeAt(0) % 32, set: null, isAssertion: false };
    }
    return {
      next: index + 2,
      code: null,
      set: null,
      isAssertion: false,
      error: 'uses a malformed or Annex-B control escape (\\c), which is not permitted',
    };
  }
  if (esc === 'x') {
    const hex = pattern.slice(index + 2, index + 4);
    if (hex.length === 2 && /^[0-9a-fA-F]{2}$/.test(hex)) {
      return { next: index + 4, code: Number.parseInt(hex, 16), set: null, isAssertion: false };
    }
    // Annex-B non-`u` identity escape: `\x` without two hex digits matches literal `x` and does not consume following chars.
    return { next: index + 2, code: esc.charCodeAt(0), set: null, isAssertion: false };
  }
  if (esc === 'u') {
    if (unicode && pattern[index + 2] === '{') {
      const match = /^\{([0-9a-fA-F]+)\}/.exec(pattern.slice(index + 2));
      if (!match) {
        return { next: index + 2, code: null, set: null, isAssertion: false, error: 'uses a malformed Unicode code-point escape' };
      }
      const cp = Number.parseInt(match[1]!, 16);
      if (!Number.isFinite(cp) || cp > 0x10ffff) {
        return { next: index + 2, code: null, set: null, isAssertion: false, error: 'uses an out-of-range Unicode code-point escape' };
      }
      return { next: index + 2 + match[0].length, code: cp, set: null, isAssertion: false };
    }
    const hex = pattern.slice(index + 2, index + 6);
    if (hex.length === 4 && /^[0-9a-fA-F]{4}$/.test(hex)) {
      let cp = Number.parseInt(hex, 16);
      let next = index + 6;
      if (unicode && cp >= 0xd800 && cp <= 0xdbff && pattern[next] === '\\' && pattern[next + 1] === 'u') {
        const lowHex = pattern.slice(next + 2, next + 6);
        if (lowHex.length === 4 && /^[0-9a-fA-F]{4}$/.test(lowHex)) {
          const low = Number.parseInt(lowHex, 16);
          if (low >= 0xdc00 && low <= 0xdfff) {
            cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
            next += 6;
          }
        }
      }
      return { next, code: cp, set: null, isAssertion: false };
    }
    // Annex-B non-`u` identity escape: `\u` without four hex digits matches literal `u` and does not consume following chars.
    return { next: index + 2, code: esc.charCodeAt(0), set: null, isAssertion: false };
  }
  if ((esc === 'p' || esc === 'P') && unicode && pattern[index + 2] === '{') {
    const close = pattern.indexOf('}', index + 3);
    if (close === -1) {
      return { next: index + 2, code: null, set: null, isAssertion: false, error: 'uses a malformed Unicode property escape' };
    }
    return { next: close + 1, code: null, set: anyCharSet(), isAssertion: false, isUncertain: true };
  }
  const cp = unicode ? (pattern.codePointAt(index + 1) ?? esc.charCodeAt(0)) : esc.charCodeAt(0);
  const step = unicode && cp > 0xffff ? 3 : 2;
  return { next: index + step, code: cp, set: null, isAssertion: false };
}

function parseClassAtom(
  pattern: string,
  index: number,
  ignoreCase: boolean,
  unicode: boolean,
): ParsedRegexEscape {
  if (pattern[index] === '\\') {
    return readRegexEscape(pattern, index, ignoreCase, unicode, true);
  }
  const cp = unicode ? (pattern.codePointAt(index) ?? pattern.charCodeAt(index)) : pattern.charCodeAt(index);
  const step = unicode && cp > 0xffff ? 2 : 1;
  return { next: index + step, code: cp, set: null, isAssertion: false };
}

function parseCharClass(
  pattern: string,
  openIndex: number,
  ignoreCase: boolean,
  unicode: boolean,
): { readonly next: number; readonly set: CharSet; readonly error?: string } {
  let index = openIndex + 1;
  let negated = false;
  if (pattern[index] === '^') {
    negated = true;
    index += 1;
  }
  let set = emptyCharSet();
  let hasAllNonAsciiSpace = false;
  let hasAllNonAsciiNonSpace = false;
  let hasUncertainEscape = false;
  while (index < pattern.length) {
    if (pattern[index] === ']') {
      if (!negated) return { next: index + 1, set };
      // Complementing an uncertain property escape (`\p{...}` / `\P{...}`) must
      // over-approximate conservatively because we do not enumerate Unicode categories.
      if (hasUncertainEscape) return { next: index + 1, set: anyCharSet() };
      return {
        next: index + 1,
        set: {
          w0: ~set.w0,
          w1: ~set.w1,
          w2: ~set.w2,
          w3: ~set.w3,
          nonAscii: (hasAllNonAsciiSpace ? 0 : 1) | (hasAllNonAsciiNonSpace ? 0 : 2),
        },
      };
    }
    const first = parseClassAtom(pattern, index, ignoreCase, unicode);
    if (first.error !== undefined) return { next: first.next, set: anyCharSet(), error: first.error };
    index = first.next;
    if (first.set !== null) {
      set = unionCharSets(set, first.set);
      if (first.isAllNonAsciiSpace) hasAllNonAsciiSpace = true;
      if (first.isAllNonAsciiNonSpace) hasAllNonAsciiNonSpace = true;
      if (first.isUncertain) hasUncertainEscape = true;
      continue;
    }
    if (first.code !== null && pattern[index] === '-' && index + 1 < pattern.length && pattern[index + 1] !== ']') {
      const second = parseClassAtom(pattern, index + 1, ignoreCase, unicode);
      if (second.error !== undefined) return { next: second.next, set: anyCharSet(), error: second.error };
      if (second.code !== null) {
        addCodePointRange(set, Math.min(first.code, second.code), Math.max(first.code, second.code), ignoreCase, unicode);
        index = second.next;
        continue;
      }
    }
    if (first.code !== null) addCharCode(set, first.code, ignoreCase, unicode);
  }
  return { next: pattern.length, set: anyCharSet(), error: 'contains an unclosed character class' };
}

interface ParsedQuantifier {
  readonly next: number;
  readonly min: number;
  readonly max: number;
  readonly error?: string;
}

function parseQuantifierAt(pattern: string, index: number): ParsedQuantifier | null {
  const ch = pattern[index];
  if (ch === undefined) return null;
  let min: number;
  let max: number;
  let next: number;
  if (ch === '*') {
    min = 0; max = Infinity; next = index + 1;
  } else if (ch === '+') {
    min = 1; max = Infinity; next = index + 1;
  } else if (ch === '?') {
    min = 0; max = 1; next = index + 1;
  } else if (ch === '{') {
    const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(index));
    if (!match) return null;
    min = Number(match[1]);
    max = match[2] === undefined ? min : match[2] === '' ? Infinity : Number(match[2]);
    next = index + match[0].length;
    if (min > MAX_QUANTIFIER_BOUND || (Number.isFinite(max) && max > MAX_QUANTIFIER_BOUND)) {
      return { next, min, max, error: `uses a quantifier bound larger than ${MAX_QUANTIFIER_BOUND}` };
    }
  } else {
    return null;
  }
  if (pattern[next] === '?') next += 1;
  return { next, min, max };
}

const MAX_PREFIX_LENGTH = 32;

interface AnalyzedNode {
  readonly next: number;
  readonly hasAlternation: boolean;
  readonly hasInnerQuantifier: boolean;
  readonly nullable: boolean;
  readonly determined: boolean;
  readonly ambiguousFactor: number;
  readonly firstChars: CharSet;
  readonly allChars: CharSet;
  readonly trailingChars: CharSet | null;
  readonly prefix: readonly CharSet[];
  readonly prefixComplete: boolean;
  readonly error?: string;
}

function nodesExclusive(left: AnalyzedNode, right: AnalyzedNode): boolean {
  if (!(left.nullable && right.nullable) && !charSetsOverlap(left.firstChars, right.firstChars)) return true;
  const shared = Math.min(left.prefix.length, right.prefix.length);
  for (let i = 0; i < shared; i += 1) {
    if (!charSetsOverlap(left.prefix[i]!, right.prefix[i]!)) return true;
  }
  return false;
}

function analyzeAlternation(
  pattern: string,
  start: number,
  flags: string,
  insideGroup: boolean,
  inLookaround = false,
): AnalyzedNode {
  let index = start;
  const branches: AnalyzedNode[] = [];

  for (;;) {
    const branch = analyzeBranch(pattern, index, flags, insideGroup, inLookaround);
    if (branch.error !== undefined) return branch;
    branches.push(branch);
    index = branch.next;
    if (pattern[index] === '|') {
      index += 1;
      continue;
    }
    break;
  }

  if (branches.length === 1) return branches[0]!;

  let nullableCount = 0;
  let exclusive = true;
  let hasInnerQuantifier = false;
  let firstChars = emptyCharSet();
  let allChars = emptyCharSet();
  for (let i = 0; i < branches.length; i += 1) {
    const branch = branches[i]!;
    if (branch.nullable) nullableCount += 1;
    if (branch.hasInnerQuantifier) hasInnerQuantifier = true;
    firstChars = unionCharSets(firstChars, branch.firstChars);
    allChars = unionCharSets(allChars, branch.allChars);
    for (let j = 0; j < i && exclusive; j += 1) {
      if (!nodesExclusive(branch, branches[j]!)) exclusive = false;
    }
  }

  if (nullableCount > 1) {
    return failNode(index, 'contains an alternation with multiple empty-matching branches, which can backtrack exponentially on a crafted line');
  }

  // Compute the worst-case overlap branching factor across connected components
  // of non-exclusive branches. Strictly pairwise-exclusive branches never both
  // match the same input prefix, so taking the max across components preserves
  // wide disjoint keyword alternations while bounding overlapping fan-out.
  const visited = new Uint8Array(branches.length);
  let ambiguousFactor = 1;
  for (let i = 0; i < branches.length; i += 1) {
    if (visited[i] === 1) continue;
    visited[i] = 1;
    const stack = [i];
    let componentFactor = 0;
    while (stack.length > 0) {
      const current = stack.pop()!;
      componentFactor += branches[current]!.ambiguousFactor;
      if (componentFactor > MAX_AMBIGUOUS_BRANCH_FACTOR) {
        return failNode(index, 'contains too many overlapping alternation branches, which can backtrack exponentially on a crafted line');
      }
      for (let j = 0; j < branches.length; j += 1) {
        if (visited[j] === 1) continue;
        if (!nodesExclusive(branches[current]!, branches[j]!)) {
          visited[j] = 1;
          stack.push(j);
        }
      }
    }
    if (componentFactor > ambiguousFactor) ambiguousFactor = componentFactor;
  }

  const shared = Math.min(...branches.map((branch) => branch.prefix.length));
  const prefix: CharSet[] = [];
  for (let position = 0; position < shared; position += 1) {
    let combined = emptyCharSet();
    for (const branch of branches) combined = unionCharSets(combined, branch.prefix[position]!);
    prefix.push(combined);
  }

  const determined = exclusive && nullableCount === 0 && branches.every((branch) => branch.determined);
  return {
    next: index,
    hasAlternation: true,
    hasInnerQuantifier,
    nullable: nullableCount > 0,
    determined,
    ambiguousFactor,
    firstChars,
    allChars,
    trailingChars: determined ? null : allChars,
    prefix,
    prefixComplete: false,
  };
}

function failNode(next: number, error: string): AnalyzedNode {
  return {
    next,
    hasAlternation: false,
    hasInnerQuantifier: false,
    nullable: false,
    determined: true,
    ambiguousFactor: 1,
    firstChars: emptyCharSet(),
    allChars: emptyCharSet(),
    trailingChars: null,
    prefix: [],
    prefixComplete: true,
    error,
  };
}

function analyzeBranch(
  pattern: string,
  start: number,
  flags: string,
  insideGroup: boolean,
  inLookaround = false,
): AnalyzedNode {
  const ignoreCase = flags.includes('i');
  const dotAll = flags.includes('s');
  const unicode = flags.includes('u');
  let index = start;
  let hasAlternation = false;
  let hasInnerQuantifier = false;
  let branchNullable = true;
  let firstChars = emptyCharSet();
  let allChars = emptyCharSet();
  let pending: CharSet | null = null;
  const prefix: CharSet[] = [];
  let prefixComplete = true;
  let unboundedWildcards = 0;
  let consecutiveOptionals = 0;
  let branchAmbiguousFactor = 1;

  while (index < pattern.length) {
    const ch = pattern[index]!;
    if (ch === '|' || (insideGroup && ch === ')')) break;

    let atomNullable = false;
    let atomDetermined = true;
    let atomAmbiguousFactor = 1;
    let atomFirstChars = emptyCharSet();
    let atomChars = emptyCharSet();
    let atomTrailingChars: CharSet | null = null;
    let atomPrefix: readonly CharSet[] = [];
    let atomPrefixComplete = true;
    let atomHasInnerQuantifier = false;
    let atomHasAlternation = false;
    let isAssertion = false;
    let isGroup = false;

    if (ch === '^' || ch === '$') {
      isAssertion = true;
      atomNullable = true;
      index += 1;
    } else if (ch === '.') {
      atomChars = anyCharSet();
      if (!dotAll) {
        atomChars.w0 &= ~((1 << 10) | (1 << 13));
      }
      atomFirstChars = atomChars;
      atomPrefix = [atomChars];
      index += 1;
    } else if (ch === '[') {
      const parsed = parseCharClass(pattern, index, ignoreCase, unicode);
      if (parsed.error !== undefined) return failNode(index, parsed.error);
      atomChars = parsed.set;
      atomFirstChars = atomChars;
      atomPrefix = [atomChars];
      index = parsed.next;
    } else if (ch === '\\') {
      const parsed = readRegexEscape(pattern, index, ignoreCase, unicode, false);
      if (parsed.error !== undefined) return failNode(index, parsed.error);
      if (parsed.isAssertion) {
        isAssertion = true;
        atomNullable = true;
      } else if (parsed.set !== null) {
        atomChars = parsed.set;
        atomFirstChars = atomChars;
        atomPrefix = [atomChars];
      } else if (parsed.code !== null) {
        addCharCode(atomChars, parsed.code, ignoreCase, unicode);
        atomFirstChars = atomChars;
        atomPrefix = [atomChars];
      }
      index = parsed.next;
    } else if (ch === '(') {
      isGroup = true;
      let groupStart = index + 1;
      let isLookaround = false;
      let innerFlags = flags;
      if (pattern[groupStart] === '?') {
        const kind = pattern[groupStart + 1];
        if (kind === ':') {
          groupStart += 2;
        } else if (kind === '=' || kind === '!') {
          isLookaround = true;
          groupStart += 2;
        } else if (kind === '<') {
          const look = pattern[groupStart + 2];
          if (look === '=' || look === '!') {
            isLookaround = true;
            groupStart += 3;
          } else {
            const close = pattern.indexOf('>', groupStart + 2);
            if (close === -1) {
              return failNode(index, 'uses a malformed named capture group');
            }
            groupStart = close + 1;
          }
        } else {
          // Inline modifier group such as `(?i:...)`, `(?s:...)`, `(?-i:...)`
          const modMatch = /^([ims]*)(?:-([ims]*))?:/.exec(pattern.slice(groupStart + 1));
          if (!modMatch) {
            return failNode(index, 'uses an unsupported regex group construct');
          }
          const flagSet = new Set(flags);
          for (const added of modMatch[1] ?? '') flagSet.add(added);
          for (const removed of modMatch[2] ?? '') flagSet.delete(removed);
          innerFlags = [...flagSet].join('');
          groupStart = groupStart + 1 + modMatch[0].length;
        }
      }
      if (isLookaround) {
        if (inLookaround) {
          return failNode(index, 'nests a lookaround inside another lookaround, which can backtrack catastrophically on a crafted line');
        }
        if (pending !== null) {
          return failNode(index, 'places a lookaround after an ambiguous quantifier or alternation, which can backtrack catastrophically on a crafted line');
        }
      }
      const inner = analyzeAlternation(pattern, groupStart, innerFlags, true, inLookaround || isLookaround);
      if (inner.error !== undefined) return inner;
      index = pattern[inner.next] === ')' ? inner.next + 1 : inner.next;
      if (isLookaround) {
        if (!inner.determined || inner.hasInnerQuantifier || inner.hasAlternation) {
          return failNode(index, 'uses a lookaround containing quantifiers, alternations, or ambiguous branches, which can backtrack catastrophically on a crafted line');
        }
        isAssertion = true;
        atomNullable = true;
        atomHasInnerQuantifier = inner.hasInnerQuantifier;
        atomHasAlternation = inner.hasAlternation;
      } else {
        atomNullable = inner.nullable;
        atomDetermined = inner.determined;
        atomAmbiguousFactor = inner.ambiguousFactor;
        atomFirstChars = inner.firstChars;
        atomChars = inner.allChars;
        atomTrailingChars = inner.trailingChars;
        atomPrefix = inner.prefix;
        atomPrefixComplete = inner.prefixComplete;
        atomHasInnerQuantifier = inner.hasInnerQuantifier;
        atomHasAlternation = inner.hasAlternation;
      }
    } else {
      const cp = unicode ? (pattern.codePointAt(index) ?? ch.charCodeAt(0)) : ch.charCodeAt(0);
      addCharCode(atomChars, cp, ignoreCase, unicode);
      atomFirstChars = atomChars;
      atomPrefix = [atomChars];
      index += unicode && cp > 0xffff ? 2 : 1;
    }

    const quant = parseQuantifierAt(pattern, index);
    if (quant?.error !== undefined) return failNode(index, quant.error);
    if (quant !== null) index = quant.next;

    if (isAssertion && quant !== null) {
      return failNode(index, 'quantifies a zero-width assertion or lookaround');
    }

    const isRepeat = quant !== null && quant.max > 1;
    const isVariable = quant !== null && quant.min !== quant.max;
    const isUnbounded = quant !== null && !Number.isFinite(quant.max);

    if (isGroup && isRepeat) {
      if (atomHasInnerQuantifier) {
        return failNode(index, 'nests a quantifier inside a repeated group (for example (a+)+, (a+){1,40}, or (a{1,5})+), which can stall the daemon on a crafted line');
      }
      if (atomHasAlternation) {
        return failNode(index, 'repeats a group containing alternation (for example (a|aa)+), which can backtrack exponentially on a crafted line');
      }
      if (atomNullable) {
        return failNode(index, 'repeats a group that can match empty text, which can stall the daemon on a crafted line');
      }
      if (!atomDetermined) {
        return failNode(index, 'repeats an ambiguous group, which can backtrack exponentially on a crafted line');
      }
    }

    if (isVariable && atomNullable) {
      return failNode(index, 'applies a variable quantifier to a group that can match empty text, which can backtrack exponentially on a crafted line');
    }

    if (isUnbounded && isWildcardCharSet(atomChars)) {
      unboundedWildcards += 1;
      if (unboundedWildcards > 1) {
        return failNode(index, 'contains multiple unbounded wildcard repeats in one branch, which can stall the daemon on a crafted line');
      }
    }

    let tokenNullable: boolean;
    let tokenDetermined: boolean;
    let tokenAmbiguousFactor = 1;
    let tokenFirstChars: CharSet;
    let tokenChars: CharSet;
    let tokenTrailingChars: CharSet | null;
    let tokenPrefix: readonly CharSet[];
    let tokenPrefixComplete: boolean;

    if (quant === null) {
      tokenNullable = atomNullable;
      tokenDetermined = atomDetermined;
      tokenAmbiguousFactor = atomAmbiguousFactor;
      tokenFirstChars = atomFirstChars;
      tokenChars = atomChars;
      tokenTrailingChars = atomTrailingChars;
      tokenPrefix = atomPrefix;
      tokenPrefixComplete = atomPrefixComplete;
    } else {
      const none = quant.max === 0;
      tokenNullable = quant.min === 0 || atomNullable;
      tokenDetermined = none || (atomDetermined && quant.min === quant.max);
      if (!none && atomAmbiguousFactor > 1) {
        if (!Number.isFinite(quant.max)) {
          return failNode(index, 'applies an unbounded quantifier to an ambiguous expression, which can backtrack exponentially on a crafted line');
        }
        const repeatedFactor = Math.pow(atomAmbiguousFactor, quant.max);
        if (!Number.isFinite(repeatedFactor) || repeatedFactor > MAX_AMBIGUOUS_BRANCH_FACTOR) {
          return failNode(index, 'repeats an ambiguous expression too many times, which can backtrack exponentially on a crafted line');
        }
        tokenAmbiguousFactor = repeatedFactor;
      }
      tokenFirstChars = none ? emptyCharSet() : atomFirstChars;
      tokenChars = none ? emptyCharSet() : atomChars;
      tokenTrailingChars = tokenDetermined
        ? null
        : quant.min === quant.max
          ? (atomTrailingChars ?? atomChars)
          : atomChars;
      const repeatedPrefix: CharSet[] = [];
      for (let rep = 0; rep < quant.min && repeatedPrefix.length < MAX_PREFIX_LENGTH; rep += 1) {
        repeatedPrefix.push(...atomPrefix.slice(0, MAX_PREFIX_LENGTH - repeatedPrefix.length));
        if (!atomPrefixComplete || atomPrefix.length === 0) break;
      }
      tokenPrefix = repeatedPrefix;
      tokenPrefixComplete = none || (quant.min === quant.max && atomPrefixComplete && repeatedPrefix.length === atomPrefix.length * quant.min);
    }

    // Propagate multiplicative branching across sequential tokens without resetting
    // on disjoint literals or alphabets: `(?:a|[aA])!(?:a|[aA])!...` and
    // `(a|[aA])(b|[bB])...` still explore O(b^N) paths on a trailing mismatch.
    if (tokenAmbiguousFactor > 1) {
      branchAmbiguousFactor *= tokenAmbiguousFactor;
      if (branchAmbiguousFactor > MAX_AMBIGUOUS_BRANCH_FACTOR) {
        return failNode(index, 'chains too many ambiguous alternations, which can backtrack exponentially on a crafted line');
      }
    }

    // Track characters that may appear since the last ambiguous choice (variable quantifier
    // or non-exclusive alternation). Only a non-nullable token whose first character cannot
    // appear in `pending` decides where the previous choice ended and clears `pending`;
    // otherwise `pending` is retained (with the intervening characters unioned in), so
    // literal-separated overlapping repeats (`a+aa+`, `\S+a\S+`) and overlapping alternation
    // chains (`(?:a|aa)(?:a|aa)`) cannot slip past.
    if (pending === null) {
      if (!tokenDetermined) pending = tokenTrailingChars ?? tokenChars;
    } else if (!tokenNullable && !charSetsOverlap(tokenFirstChars, pending)) {
      pending = tokenDetermined ? null : (tokenTrailingChars ?? tokenChars);
    } else if (!tokenDetermined && charSetsOverlap(tokenFirstChars, pending)) {
      return failNode(index, 'places overlapping quantifiers or ambiguous alternations adjacent to each other (for example a+a+, a+aa+, or (?:a|aa)(?:a|aa)), which can backtrack catastrophically on a crafted line');
    } else {
      pending = unionCharSets(pending, tokenChars);
    }

    if (branchNullable) {
      firstChars = unionCharSets(firstChars, tokenFirstChars);
    }

    if (!tokenNullable) {
      branchNullable = false;
      consecutiveOptionals = 0;
    } else if (!isAssertion) {
      consecutiveOptionals += 1;
      if (consecutiveOptionals >= MAX_CONSECUTIVE_OPTIONALS) {
        return failNode(index, 'chains too many consecutive optional tokens, which can backtrack exponentially on a crafted line');
      }
    }

    if (prefixComplete && !isAssertion) {
      const room = MAX_PREFIX_LENGTH - prefix.length;
      if (room > 0) prefix.push(...tokenPrefix.slice(0, room));
      prefixComplete = tokenPrefixComplete && prefix.length < MAX_PREFIX_LENGTH;
    }

    if (atomHasAlternation) hasAlternation = true;
    if (atomHasInnerQuantifier || isVariable || isRepeat) hasInnerQuantifier = true;
    allChars = unionCharSets(allChars, tokenChars);
  }

  return {
    next: index,
    hasAlternation,
    hasInnerQuantifier,
    nullable: branchNullable,
    determined: pending === null,
    ambiguousFactor: branchAmbiguousFactor,
    firstChars,
    allChars,
    trailingChars: pending,
    prefix,
    prefixComplete,
  };
}

/**
 * Static admission check for synchronous daemon trigger regexes: refuses
 * nested quantifiers (bounded or unbounded), quantified groups containing
 * alternations, backreferences, adjacent overlapping quantifiers, chained
 * ambiguous alternations, multiple unbounded wildcards in a branch, excessive
 * quantifier bounds, and long optional chains.
 */
function unsafeRegexReason(pattern: string, flags: string): string | null {
  const result = analyzeAlternation(pattern, 0, flags, false);
  return result.error ?? null;
}

export function validateRegexSource(pattern: string, field: string, flags?: string | undefined): RegExp {
  if (pattern.length > MAX_REGEX_LENGTH) {
    throw new TriggerDefinitionError(field, `pattern must be at most ${MAX_REGEX_LENGTH} characters`);
  }
  const resolvedFlags = flags ?? '';
  for (const flag of resolvedFlags) {
    if (!ALLOWED_REGEX_FLAGS.has(flag)) {
      throw new TriggerDefinitionError(field, `flag "${flag}" is not allowed (only i, m, s and u are accepted; g and y keep lastIndex state between checks)`);
    }
  }
  let compiled: RegExp;
  try {
    compiled = new RegExp(pattern, resolvedFlags);
  } catch (error) {
    throw new TriggerDefinitionError(field, `is not a valid regular expression: ${String(error)}`);
  }
  if (!readingPersistedDefinition) {
    const reason = unsafeRegexReason(pattern, resolvedFlags);
    if (reason !== null) {
      throw new TriggerDefinitionError(field, reason);
    }
  }
  return compiled;
}

/** Compiled patterns by flags and source; a rule or extractor runs on every check, and a pattern is checked and compiled once. */
const compiledPatterns = new Map<string, RegExp>();
const MAX_COMPILED_PATTERNS = 256;

/** The checked, compiled form of a pattern, cached so a check does not re-scan and re-compile it. */
export function compiledRegex(pattern: string, field: string, flags?: string | undefined): RegExp {
  const key = `${flags ?? ''}\u0000${pattern}`;
  const cached = compiledPatterns.get(key);
  if (cached) return cached;
  const regex = validateRegexSource(pattern, field, flags);
  if (compiledPatterns.size >= MAX_COMPILED_PATTERNS) compiledPatterns.delete(compiledPatterns.keys().next().value!);
  compiledPatterns.set(key, regex);
  return regex;
}

export function validateProbe(input: unknown, field = 'probe'): TriggerProbe {
  const probe = requireObject(input, field);
  const kind = probe.kind;
  if (typeof kind === 'string' && Object.hasOwn(REJECTED_PROBE_KINDS, kind)) {
    throw new TriggerDefinitionError(`${field}.kind`, REJECTED_PROBE_KINDS[kind]!);
  }
  if (typeof kind !== 'string' || !PROBE_KINDS.has(kind)) {
    throw new TriggerDefinitionError(`${field}.kind`, `must be one of ${[...PROBE_KINDS].join(', ')}`);
  }
  assertPlainData(probe, field);
  if (probe.timeoutMs !== undefined) {
    // A stored record from before this rule may hold 0; it still loads, and runs with the default budget (runProbe).
    if (readingPersistedDefinition) requireCount(probe.timeoutMs, `${field}.timeoutMs`);
    else if (typeof probe.timeoutMs !== 'number' || !Number.isSafeInteger(probe.timeoutMs) || probe.timeoutMs <= 0) {
      throw new TriggerDefinitionError(`${field}.timeoutMs`, 'must be a positive whole number of milliseconds; omit it for the default budget');
    }
  }

  if (kind === 'http') {
    const url = requireString(probe.url, `${field}.url`);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new TriggerDefinitionError(`${field}.url`, 'must be an absolute http(s) URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new TriggerDefinitionError(`${field}.url`, 'must use http or https');
    }
    if (probe.method !== undefined && !['GET', 'HEAD', 'POST'].includes(String(probe.method))) {
      throw new TriggerDefinitionError(`${field}.method`, 'must be GET, HEAD or POST');
    }
    if (probe.headers !== undefined) requireStringMap(probe.headers, `${field}.headers`);
    optionalString(probe.body, `${field}.body`);
    optionalChoice(probe.capture, ['body', 'status', 'envelope'], `${field}.capture`);
    return probe as unknown as TriggerProbe;
  }

  if (kind === 'file') {
    requireString(probe.path, `${field}.path`);
    if (probe.maxBytes !== undefined) requirePositiveInt(probe.maxBytes, `${field}.maxBytes`, 16 * 1024 * 1024);
    optionalChoice(probe.capture, ['content', 'stat'], `${field}.capture`);
    return probe as unknown as TriggerProbe;
  }

  if (kind === 'command') {
    validateArgv(probe.command, probe.args, field);
    optionalString(probe.cwd, `${field}.cwd`);
    optionalChoice(probe.capture, ['stdout', 'stderr', 'exit-code', 'envelope'], `${field}.capture`);
    return probe as unknown as TriggerProbe;
  }

  requireString(probe.tool, `${field}.tool`);
  return probe as unknown as TriggerProbe;
}

/**
 * argv validation shared by command probes, stream commands, on-exit commands
 * and action grants. No shell is ever involved, so the only thing that matters
 * is that the executable name is a real single token and every arg is a string.
 */
export function validateArgv(command: unknown, args: unknown, field: string): { command: string; args: string[] } {
  const resolved = requireString(command, `${field}.command`);
  if (/[\n\r\0]/.test(resolved)) {
    throw new TriggerDefinitionError(`${field}.command`, 'must not contain newlines or null bytes');
  }
  if (args !== undefined && !Array.isArray(args)) {
    throw new TriggerDefinitionError(`${field}.args`, 'must be an array of strings');
  }
  const resolvedArgs = Array.isArray(args) ? args : [];
  resolvedArgs.forEach((arg, index) => {
    if (typeof arg !== 'string') {
      throw new TriggerDefinitionError(`${field}.args[${index}]`, 'must be a string');
    }
    if (arg.includes('\0')) {
      throw new TriggerDefinitionError(`${field}.args[${index}]`, 'must not contain null bytes');
    }
  });
  return { command: resolved, args: resolvedArgs as string[] };
}

export function validateExtract(input: unknown, field = 'extract'): TriggerExtract {
  const extract = requireObject(input, field);
  const kind = extract.kind;
  if (typeof kind !== 'string' || !EXTRACT_KINDS.has(kind)) {
    throw new TriggerDefinitionError(`${field}.kind`, `must be one of ${[...EXTRACT_KINDS].join(', ')}`);
  }
  assertPlainData(extract, field);

  if (kind === 'jsonpath') {
    const path = requireString(extract.path, `${field}.path`);
    if (!JSONPATH_PATTERN.test(path)) {
      throw new TriggerDefinitionError(`${field}.path`, 'must be the supported JSONPath subset: $ followed by .key, ["key"], [0] or [*]');
    }
    return extract as unknown as TriggerExtract;
  }
  if (kind === 'regex') {
    validateRegexSource(
      requireString(extract.pattern, `${field}.pattern`),
      field,
      typeof extract.flags === 'string' ? extract.flags : undefined,
    );
    if (extract.group !== undefined && (typeof extract.group !== 'number' || !Number.isInteger(extract.group) || extract.group < 0)) {
      throw new TriggerDefinitionError(`${field}.group`, 'must be a non-negative integer');
    }
    return extract as unknown as TriggerExtract;
  }
  if (kind === 'jq-subset') {
    const expression = requireString(extract.expression, `${field}.expression`);
    if (!JQ_SUBSET_PATTERN.test(expression)) {
      throw new TriggerDefinitionError(
        `${field}.expression`,
        'must be the supported jq subset: a .path[…] selector optionally piped into length, keys, first or last',
      );
    }
    return extract as unknown as TriggerExtract;
  }
  return extract as unknown as TriggerExtract;
}

/** A string the engine implements; an unknown one would make the rule silently never fire. */
function requireOneOf(value: unknown, allowed: ReadonlySet<string>, field: string): string {
  const text = requireString(value, field);
  if (!allowed.has(text)) {
    throw new TriggerDefinitionError(field, `must be one of ${[...allowed].join(', ')}`);
  }
  return text;
}

export function validateRule(input: unknown, field = 'rule', depth = 0): TriggerRule {
  if (depth > 4) {
    throw new TriggerDefinitionError(field, 'nests rules too deeply (max 4)');
  }
  const rule = requireObject(input, field);
  const kind = rule.kind;
  if (typeof kind !== 'string' || !RULE_KINDS.has(kind)) {
    throw new TriggerDefinitionError(`${field}.kind`, `must be one of ${[...RULE_KINDS].join(', ')}`);
  }
  assertPlainData(rule, field);

  switch (kind) {
    case 'change':
      break;
    case 'value':
      requireOneOf(rule.operator, COMPARISON_OPERATORS, `${field}.operator`);
      if (rule.operand === undefined) {
        throw new TriggerDefinitionError(`${field}.operand`, 'is required');
      }
      if (rule.operator === 'matches') {
        validateRegexSource(requireString(rule.operand, `${field}.operand`), `${field}.operand`);
      }
      break;
    case 'transition':
      requireString(rule.from, `${field}.from`);
      requireString(rule.to, `${field}.to`);
      break;
    case 'threshold': {
      if (rule.direction !== 'above' && rule.direction !== 'below') {
        throw new TriggerDefinitionError(`${field}.direction`, 'must be "above" or "below"');
      }
      const enter = requireFiniteNumber(rule.enter, `${field}.enter`);
      const exit = requireFiniteNumber(rule.exit, `${field}.exit`);
      if (rule.direction === 'above' && exit > enter) {
        throw new TriggerDefinitionError(`${field}.exit`, 'must be at or below `enter` for an "above" threshold (hysteresis needs a re-arm band)');
      }
      if (rule.direction === 'below' && exit < enter) {
        throw new TriggerDefinitionError(`${field}.exit`, 'must be at or above `enter` for a "below" threshold (hysteresis needs a re-arm band)');
      }
      break;
    }
    case 'debounce-n':
      requirePositiveInt(rule.count, `${field}.count`, 10_000);
      validateRule(rule.inner, `${field}.inner`, depth + 1);
      break;
    case 'dedup-ttl':
      requirePositiveInt(rule.ttlMs, `${field}.ttlMs`, 30 * 24 * 60 * 60 * 1000);
      validateRule(rule.inner, `${field}.inner`, depth + 1);
      break;
    case 'rate-of-change':
      requirePositiveInt(rule.windowMs, `${field}.windowMs`, 30 * 24 * 60 * 60 * 1000);
      requireOneOf(rule.operator, COMPARISON_OPERATORS, `${field}.operator`);
      requireFiniteNumber(rule.operand, `${field}.operand`);
      break;
    case 'windowed-aggregate':
      requirePositiveInt(rule.windowMs, `${field}.windowMs`, 30 * 24 * 60 * 60 * 1000);
      requireOneOf(rule.aggregate, WINDOW_AGGREGATES, `${field}.aggregate`);
      requireOneOf(rule.operator, COMPARISON_OPERATORS, `${field}.operator`);
      requireFiniteNumber(rule.operand, `${field}.operand`);
      if (rule.minSamples !== undefined) requirePositiveInt(rule.minSamples, `${field}.minSamples`, 10_000);
      break;
    case 'correlation': {
      if (!Array.isArray(rule.triggerIds) || rule.triggerIds.length === 0) {
        throw new TriggerDefinitionError(`${field}.triggerIds`, 'must list at least one trigger id');
      }
      if (rule.triggerIds.length > 32) {
        throw new TriggerDefinitionError(`${field}.triggerIds`, 'must list at most 32 trigger ids');
      }
      rule.triggerIds.forEach((id, index) => { requireString(id, `${field}.triggerIds[${index}]`); });
      requirePositiveInt(rule.withinMs, `${field}.withinMs`, 30 * 24 * 60 * 60 * 1000);
      if (!['all', 'any', 'sequence'].includes(String(rule.require))) {
        throw new TriggerDefinitionError(`${field}.require`, 'must be "all", "any" or "sequence"');
      }
      break;
    }
    default:
      break;
  }
  return rule as unknown as TriggerRule;
}

export function validateAction(input: unknown, field = 'action'): TriggerFireAction {
  const action = requireObject(input, field);
  const kind = action.kind;
  if (typeof kind === 'string' && Object.hasOwn(REJECTED_ACTION_KINDS, kind)) {
    throw new TriggerDefinitionError(`${field}.kind`, REJECTED_ACTION_KINDS[kind]!);
  }
  if (typeof kind !== 'string' || !ACTION_KINDS.has(kind)) {
    throw new TriggerDefinitionError(
      `${field}.kind`,
      `must be one of ${[...ACTION_KINDS].join(', ')}, a firing trigger runs an agent turn or a pre-registered action grant, never a newly composed command`,
    );
  }
  assertPlainData(action, field);
  if (kind === 'agent-turn') {
    // Optional: each watcher kind renders a default template that already
    // states what happened. This field only prepends standing instructions.
    if (action.prompt !== undefined && typeof action.prompt !== 'string') {
      throw new TriggerDefinitionError(`${field}.prompt`, 'must be a string when present');
    }
    if (typeof action.prompt === 'string' && action.prompt.length > MAX_STRING_LENGTH) {
      throw new TriggerDefinitionError(`${field}.prompt`, `must be at most ${MAX_STRING_LENGTH} characters`);
    }
    // Where the answer goes: a channel as configuration writes one. Refused here, not at fire time.
    if (action.deliverTo !== undefined) {
      if (typeof action.deliverTo !== 'string' || action.deliverTo.trim() === '') {
        throw new TriggerDefinitionError(`${field}.deliverTo`, 'must be a channel such as "telegram" or "slack:C123" when present');
      }
      const problem = deliveryChannelProblem(action.deliverTo.trim());
      if (problem) throw new TriggerDefinitionError(`${field}.deliverTo`, `${problem}; leave it out to deliver the answer to the owner inbox`);
    }
    // A fired trigger starts its own agent; nothing attaches it to an existing session.
    // Refusing the field beats accepting it and running the turn somewhere else.
    if (action.sessionId !== undefined && !readingPersistedDefinition) {
      throw new TriggerDefinitionError(`${field}.sessionId`, 'is not supported: a fired trigger starts its own agent and cannot run inside a session. Leave sessionId out; the agent that fired is listed with the trigger\'s history');
    }
  } else {
    requireString(action.grantId, `${field}.grantId`);
    requireString(action.digest, `${field}.digest`);
  }
  return action as unknown as TriggerFireAction;
}

export function validateSpec(input: unknown, field = 'spec'): TriggerSpec {
  const spec = requireObject(input, field);
  assertPlainData(spec, field);
  switch (spec.kind) {
    case 'stream':
      validateArgv(spec.command, spec.args, field);
      validateExtract({ ...requireObject(spec.match, `${field}.match`), kind: 'regex' }, `${field}.match`);
      if (spec.exclude !== undefined) {
        validateExtract({ ...requireObject(spec.exclude, `${field}.exclude`), kind: 'regex' }, `${field}.exclude`);
      }
      optionalString(spec.cwd, `${field}.cwd`);
      if (spec.restart !== undefined && typeof spec.restart !== 'boolean') throw new TriggerDefinitionError(`${field}.restart`, 'must be true or false');
      if (spec.dedupTtlMs !== undefined) requireCount(spec.dedupTtlMs, `${field}.dedupTtlMs`);
      if (spec.batchIntervalMs !== undefined) requireCount(spec.batchIntervalMs, `${field}.batchIntervalMs`);
      if (spec.batchLines !== undefined) requirePositiveInt(spec.batchLines, `${field}.batchLines`, 10_000);
      if (spec.queueLimit !== undefined) requirePositiveInt(spec.queueLimit, `${field}.queueLimit`, 1_000_000);
      return spec as unknown as TriggerSpec;
    case 'condition':
      validateProbe(spec.probe, `${field}.probe`);
      validateExtract(spec.extract, `${field}.extract`);
      validateRule(spec.rule, `${field}.rule`);
      if (spec.intervalMs !== undefined) requirePositiveInt(spec.intervalMs, `${field}.intervalMs`, 24 * 60 * 60 * 1000);
      return spec as unknown as TriggerSpec;
    case 'on-exit':
      validateArgv(spec.command, spec.args, field);
      optionalString(spec.cwd, `${field}.cwd`);
      if (spec.env !== undefined) requireStringMap(spec.env, `${field}.env`);
      if (spec.outputTailBytes !== undefined) requireCount(spec.outputTailBytes, `${field}.outputTailBytes`);
      if (spec.maxDurationMs !== undefined) {
        requirePositiveInt(spec.maxDurationMs, `${field}.maxDurationMs`, 7 * 24 * 60 * 60 * 1000);
      }
      if (spec.stdin !== undefined && spec.stdin !== 'none' && spec.stdin !== 'empty') {
        throw new TriggerDefinitionError(
          `${field}.stdin`,
          'must be "none" or "empty", there is no interactive option because nobody is at the keyboard',
        );
      }
      return spec as unknown as TriggerSpec;
    default:
      throw new TriggerDefinitionError(`${field}.kind`, 'must be "stream", "condition" or "on-exit"');
  }
}

export function validateDefinition(input: unknown, options: { readonly persisted?: boolean } = {}): TriggerDefinition {
  if (options.persisted !== true) return validateDefinitionFields(input);
  readingPersistedDefinition = true;
  try { return validateDefinitionFields(input); } finally { readingPersistedDefinition = false; }
}

function validateDefinitionFields(input: unknown): TriggerDefinition {
  const definition = requireObject(input, 'definition');
  const id = requireString(definition.id, 'definition.id');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
    throw new TriggerDefinitionError('definition.id', 'must be 1-128 characters of letters, digits, dot, underscore or hyphen');
  }
  requireString(definition.label, 'definition.label');
  optionalString(definition.description, 'definition.description');
  optionalString(definition.ownerSessionId, 'definition.ownerSessionId');
  optionalString(definition.workingDirectory, 'definition.workingDirectory');
  validateSpec(definition.spec);
  validateAction(definition.action);
  // The whole definition is saved as JSON, so a non-finite number in createdAt or any extra top-level field must be refused here, not at save.
  assertPlainData(definition, 'definition');
  return {
    ...(definition as unknown as TriggerDefinition),
    createdAt: typeof definition.createdAt === 'number' ? definition.createdAt : Date.now(),
  };
}
