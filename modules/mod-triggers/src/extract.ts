import { createHash } from 'node:crypto';
import { firstChars, type ExtractorSpec, type TriggerRuleOperator } from '@goodvibes/contracts';
import { compileSafeRegex, doAtOnce, type SafeRegex } from '@goodvibes/sandbox';

export type TriggerValue =
  | null
  | boolean
  | number
  | string
  | readonly TriggerValue[]
  | { readonly [key: string]: TriggerValue };

export interface TriggerObservation {
  readonly at: number;
  readonly value: TriggerValue;
  readonly text: string;
  readonly numeric: number | null;
  readonly hash: string;
  readonly truncated?: boolean | undefined;
}

export type { ExtractorSpec, TriggerRuleOperator };

export const OBSERVATION_SAMPLE_CHARS = 512;
const MAX_PATH_STEPS = 32;

/** Writing JSON that is nested deeper takes seconds, and then fails. */
const MAX_NESTING = 10_000;

function isNestedTooDeep(json: string): boolean {
  let depth = 0;
  let isInString = false;
  for (let at = 0; at < json.length; at += 1) {
    const sign = json.charAt(at);
    if (sign === '"') isInString = !isInString;
    else if (isInString) at += sign === '\\' ? 1 : 0;
    else if (sign === '[' || sign === '{') {
      depth += 1;
      if (depth > MAX_NESTING) return true;
    } else if (sign === ']' || sign === '}') depth -= 1;
  }
  return false;
}

/** An event as the rules read it: all of it, taken apart once for all of them. */
export class EventPayload {
  private parsed: { readonly value: TriggerValue; readonly isJson: boolean } | undefined;
  private compact: string | undefined;
  private whole: TriggerObservation | undefined;

  constructor(private readonly received: string) {}

  /** What it says as JSON, or the text as it came. */
  get value(): TriggerValue {
    return this.read().value;
  }

  /** JSON in its compact form, everything else as it came. */
  get text(): string {
    this.compact ??= this.read().isJson && /^\s*[{["]/.test(this.received) && !isNestedTooDeep(this.received)
      ? JSON.stringify(this.value)
      : this.received;
    return this.compact;
  }

  /** What a rule sees that looks at all of it. */
  observation(at: number): TriggerObservation {
    if (!this.whole) {
      try {
        this.whole = toObservation(this.value, at);
      } catch (err) {
        // Nested deeper than anybody can follow: as a text it is complete too
        if (!(err instanceof RangeError)) throw err;
        this.whole = toObservation(this.received, at);
      }
    }
    return this.whole;
  }

  private read(): { readonly value: TriggerValue; readonly isJson: boolean } {
    if (!this.parsed) {
      const trimmed = this.received.trim();
      this.parsed = { value: this.received, isJson: false };
      if (/^(?:[[{"]|-?\d|(?:true|false|null)$)/.test(trimmed)) {
        try {
          this.parsed = { value: JSON.parse(trimmed) as TriggerValue, isJson: true };
        } catch {
          // Not JSON after all
        }
      }
    }
    return this.parsed;
  }
}

export function stableText(value: TriggerValue): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(stableText).join(',')}]`;
  const entries = Object.entries(value as Record<string, TriggerValue>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${k}:${stableText(v)}`).join(',')}}`;
}

export function numericOf(value: TriggerValue): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (Array.isArray(value)) return value.length;
  return null;
}

export function compileSafeTriggerRegex(pattern: string, label = 'Trigger regex'): SafeRegex {
  return compileSafeRegex(pattern, { label });
}

export function textHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

export function observationHash(observation: TriggerObservation): string {
  return observation.hash || textHash(observation.text);
}

export function observationLabel(observation: TriggerObservation): string {
  return observation.truncated === true ? `${observation.text}… (${observation.hash})` : observation.text;
}

export function toObservation(value: TriggerValue, at = Date.now()): TriggerObservation {
  const text = stableText(value);
  return { at, value, text, numeric: numericOf(value), hash: textHash(text) };
}

export function storedObservation(observation: TriggerObservation): TriggerObservation {
  if (observation.text.length <= OBSERVATION_SAMPLE_CHARS) return observation;
  const sample = firstChars(observation.text, OBSERVATION_SAMPLE_CHARS);
  return {
    at: observation.at,
    value: sample,
    text: sample,
    numeric: observation.numeric,
    hash: observationHash(observation),
    truncated: true,
  };
}

interface PathStep {
  readonly kind: 'key' | 'index' | 'wildcard';
  readonly key?: string | undefined;
  readonly index?: number | undefined;
}

function parseJsonPath(expr: string): PathStep[] {
  const trimmed = expr.trim();
  if (!trimmed || (trimmed !== '$' && !trimmed.startsWith('$') && !trimmed.startsWith('.'))) {
    throw new Error(`Invalid jsonpath expression: ${expr}`);
  }
  let pos = trimmed.startsWith('$') ? 1 : 0;
  const steps: PathStep[] = [];
  while (pos < trimmed.length) {
    if (steps.length >= MAX_PATH_STEPS) {
      throw new Error(`JSONPath exceeded maximum depth (${MAX_PATH_STEPS}): ${expr}`);
    }
    const ch = trimmed[pos];
    if (ch === '.') {
      pos += 1;
      if (trimmed[pos] === '*') {
        steps.push({ kind: 'wildcard' });
        pos += 1;
        continue;
      }
      const start = pos;
      while (pos < trimmed.length && trimmed[pos] !== '.' && trimmed[pos] !== '[') pos += 1;
      const key = trimmed.slice(start, pos);
      if (key) steps.push({ kind: 'key', key });
    } else if (ch === '[') {
      const close = trimmed.indexOf(']', pos + 1);
      if (close === -1) throw new Error(`Unterminated bracket in path: ${expr}`);
      const inner = trimmed.slice(pos + 1, close).trim();
      if (inner === '*' || inner === '') {
        steps.push({ kind: 'wildcard' });
      } else if ((inner.startsWith("'") && inner.endsWith("'")) || (inner.startsWith('"') && inner.endsWith('"'))) {
        steps.push({ kind: 'key', key: inner.slice(1, -1) });
      } else if (/^-?\d+$/.test(inner)) {
        steps.push({ kind: 'index', index: Number(inner) });
      } else {
        steps.push({ kind: 'key', key: inner });
      }
      pos = close + 1;
    } else {
      const start = pos;
      while (pos < trimmed.length && trimmed[pos] !== '.' && trimmed[pos] !== '[') pos += 1;
      const key = trimmed.slice(start, pos);
      if (key) steps.push({ kind: 'key', key });
    }
  }
  return steps;
}

function applyPathSteps(root: TriggerValue, steps: readonly PathStep[]): TriggerValue {
  let current: TriggerValue[] = [root];
  let usedWildcard = false;

  for (const step of steps) {
    const next: TriggerValue[] = [];
    for (const item of current) {
      if (item === null || typeof item !== 'object') continue;
      if (step.kind === 'wildcard') {
        usedWildcard = true;
        const values = Array.isArray(item)
          ? item
          : Object.values(item as Record<string, TriggerValue>);
        for (const v of values) next.push(v);
      } else if (step.kind === 'index') {
        if (Array.isArray(item)) {
          const idx = step.index! < 0 ? item.length + step.index! : step.index!;
          if (idx >= 0 && idx < item.length) next.push(item[idx]!);
        }
      } else if (step.kind === 'key' && step.key !== undefined) {
        if (!Array.isArray(item) && Object.prototype.hasOwnProperty.call(item, step.key)) {
          next.push((item as Record<string, TriggerValue>)[step.key]!);
        }
      }
    }
    current = next;
    if (current.length === 0) break;
  }

  if (usedWildcard) return current;
  return current.length > 0 ? current[0]! : null;
}

function splitJqPipeline(expr: string): string[] {
  const stages: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      current += ch;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      current += ch;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      current += ch;
      continue;
    }
    if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      current += ch;
      continue;
    }
    if (ch === '|' && parenDepth === 0 && bracketDepth === 0) {
      const trimmed = current.trim();
      if (trimmed) stages.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }
  const trailing = current.trim();
  if (trailing) stages.push(trailing);
  return stages;
}

const JQ_JOIN_RE = /^join\(\s*["']([^"']*)["']\s*\)$/;
/** A value in quotes may hold a closing bracket, and with a backslash before it a quote. */
const JQ_SELECT_RE = /^select\(\s*(\.[A-Za-z0-9_.\[\]'"]+)\s*(==|!=|>=|<=|>|<)\s*("(?:[^"\\]|\\.)*"\s*|'(?:[^'\\]|\\.)*'\s*|[^)]+)\)$/;
const JQ_BUILTIN_STAGES = new Set(['.', 'length', 'keys', 'first', 'last', 'tonumber', 'tostring']);

function validateJqStage(stage: string): void {
  const s = stage.trim();
  if (!s) {
    throw new Error('Empty jq pipeline stage');
  }
  if (JQ_BUILTIN_STAGES.has(s)) return;
  if (JQ_JOIN_RE.test(s)) return;
  const selectMatch = JQ_SELECT_RE.exec(s);
  if (selectMatch) {
    const [, fieldExpr, , rawRhs] = selectMatch;
    if (!rawRhs || !rawRhs.trim()) {
      throw new Error(`Invalid jq select() stage: ${s}`);
    }
    parseJsonPath(fieldExpr!);
    return;
  }
  if (s.startsWith('.') || s.startsWith('$')) {
    parseJsonPath(s);
    return;
  }
  throw new Error(`Unsupported jq stage: ${s}`);
}

export function validateExtractorSpec(spec: ExtractorSpec): void {
  switch (spec.kind) {
    case 'raw':
      return;
    case 'regex':
      compileSafeTriggerRegex(spec.pattern, 'Trigger extractor regex');
      return;
    case 'jsonpath':
      parseJsonPath(spec.path);
      return;
    case 'jq': {
      const trimmed = spec.expr.trim();
      if (!trimmed) {
        throw new Error('Trigger jq extractor expression cannot be empty');
      }
      let quote: '"' | "'" | null = null;
      let escaped = false;
      let parenDepth = 0;
      let bracketDepth = 0;
      let current = '';
      for (let i = 0; i < trimmed.length; i += 1) {
        const ch = trimmed[i]!;
        if (escaped) {
          current += ch;
          escaped = false;
          continue;
        }
        if (quote !== null) {
          current += ch;
          if (ch === '\\') escaped = true;
          else if (ch === quote) quote = null;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          current += ch;
        } else if (ch === '(') {
          parenDepth += 1;
          current += ch;
        } else if (ch === ')') {
          parenDepth -= 1;
          if (parenDepth < 0) throw new Error(`Unbalanced parentheses in jq expression: ${spec.expr}`);
          current += ch;
        } else if (ch === '[') {
          bracketDepth += 1;
          current += ch;
        } else if (ch === ']') {
          bracketDepth -= 1;
          if (bracketDepth < 0) throw new Error(`Unbalanced brackets in jq expression: ${spec.expr}`);
          current += ch;
        } else if (ch === '|' && parenDepth === 0 && bracketDepth === 0) {
          if (!current.trim()) {
            throw new Error(`Empty stage in jq pipeline: ${spec.expr}`);
          }
          current = '';
        } else {
          current += ch;
        }
      }
      if (quote !== null) throw new Error(`Unterminated string in jq expression: ${spec.expr}`);
      if (parenDepth !== 0) throw new Error(`Unbalanced parentheses in jq expression: ${spec.expr}`);
      if (bracketDepth !== 0) throw new Error(`Unbalanced brackets in jq expression: ${spec.expr}`);
      if (!current.trim()) throw new Error(`Empty stage in jq pipeline: ${spec.expr}`);

      const stages = splitJqPipeline(trimmed);
      if (stages.length === 0) {
        throw new Error('Trigger jq extractor expression cannot be empty');
      }
      for (const stage of stages) {
        validateJqStage(stage);
      }
      return;
    }
  }
}

function evalJqStage(value: TriggerValue, stage: string): TriggerValue {
  const s = stage.trim();
  if (!s || s === '.') return value;
  if (s === 'length') {
    if (typeof value === 'string' || Array.isArray(value)) return value.length;
    if (value && typeof value === 'object') return Object.keys(value).length;
    return 0;
  }
  if (s === 'keys') {
    if (Array.isArray(value)) return value.map((_, i) => i);
    if (value && typeof value === 'object') return Object.keys(value).sort();
    return [];
  }
  if (s === 'first') {
    return Array.isArray(value) && value.length > 0 ? value[0]! : null;
  }
  if (s === 'last') {
    return Array.isArray(value) && value.length > 0 ? value[value.length - 1]! : null;
  }
  if (s === 'tonumber') {
    return numericOf(value);
  }
  if (s === 'tostring') {
    return stableText(value);
  }
  const joinMatch = JQ_JOIN_RE.exec(s);
  if (joinMatch) {
    const sep = joinMatch[1]!;
    return Array.isArray(value) ? value.map(stableText).join(sep) : stableText(value);
  }
  const selectMatch = JQ_SELECT_RE.exec(s);
  if (selectMatch) {
    const [, fieldExpr, op, rawRhs] = selectMatch;
    const rhsTrim = rawRhs!.trim();
    const rhs = (rhsTrim.startsWith('"') && rhsTrim.endsWith('"')) || (rhsTrim.startsWith("'") && rhsTrim.endsWith("'"))
      ? rhsTrim.slice(1, -1).replace(/\\(["'\\])/g, '$1')
      : rhsTrim === 'true' ? true : rhsTrim === 'false' ? false : rhsTrim === 'null' ? null : (rhsTrim.length > 0 && Number.isFinite(Number(rhsTrim))) ? Number(rhsTrim) : rhsTrim;
    const steps = parseJsonPath(fieldExpr!);
    const testItem = (item: TriggerValue): boolean => {
      const lhs = applyPathSteps(item, steps);
      switch (op) {
        case '==': return stableText(lhs) === stableText(rhs);
        case '!=': return stableText(lhs) !== stableText(rhs);
        case '>': return (numericOf(lhs) ?? -Infinity) > (numericOf(rhs) ?? Infinity);
        case '>=': return (numericOf(lhs) ?? -Infinity) >= (numericOf(rhs) ?? Infinity);
        case '<': return (numericOf(lhs) ?? Infinity) < (numericOf(rhs) ?? -Infinity);
        case '<=': return (numericOf(lhs) ?? Infinity) <= (numericOf(rhs) ?? -Infinity);
        default: return false;
      }
    };
    if (Array.isArray(value)) return value.filter(testItem);
    return testItem(value) ? value : null;
  }
  if (s.startsWith('.') || s.startsWith('$')) {
    return applyPathSteps(value, parseJsonPath(s));
  }
  throw new Error(`Unsupported jq stage: ${s}`);
}

/** What a rule takes out of an event, in steps, because a pattern needs a while for a long one. */
export function* extracting(event: EventPayload, spec: ExtractorSpec): Generator<void, TriggerValue> {
  switch (spec.kind) {
    case 'raw':
      return event.value;
    case 'regex': {
      const found = yield* compileSafeTriggerRegex(spec.pattern, 'Regex extractor pattern').execSteps(event.text);
      return found && ((spec.group ? found.groups[spec.group - 1] : found.match) ?? null);
    }
    case 'jsonpath':
      return applyPathSteps(event.value, parseJsonPath(spec.path));
    case 'jq': {
      let current = event.value;
      for (const stage of splitJqPipeline(spec.expr)) {
        current = evalJqStage(current, stage);
        yield;
      }
      return current;
    }
  }
}

export const extractValue = (payloadText: string, spec: ExtractorSpec): TriggerValue =>
  doAtOnce(extracting(new EventPayload(payloadText), spec));

const plainWords = (text: string): string => text.normalize('NFC').toLowerCase().replace(/\s+/g, ' ');

/** Whether words occur in what was said, whatever their capitals are and also over the end of a line. A long text is only made ready once. */
export function wordsIn(said: string): (words: string | undefined) => boolean {
  let plain: string | undefined;
  return (words) => !words || (plain ??= plainWords(said)).includes(plainWords(words));
}

export function matchesCondition(params: {
  readonly operator: TriggerRuleOperator;
  readonly current: TriggerObservation;
  readonly previous?: TriggerObservation | undefined;
  readonly targetValue?: string | undefined;
  readonly fromValue?: string | undefined;
}): boolean {
  const { operator, current, previous, targetValue, fromValue } = params;
  switch (operator) {
    case 'contains':
      return targetValue === undefined || targetValue === ''
        ? true
        : current.text.includes(targetValue);
    case 'equals':
      if (targetValue === undefined) return false;
      return current.truncated === true
        ? observationHash(current) === textHash(targetValue)
        : current.text === targetValue;
    case 'changed':
      return previous !== undefined && observationHash(current) !== observationHash(previous);
    case 'transition': {
      if (!previous) return false;
      const fromMatches = fromValue === undefined || fromValue === ''
        || (previous.truncated === true
          ? observationHash(previous) === textHash(fromValue)
          : previous.text === fromValue);
      const toMatches = targetValue === undefined || targetValue === ''
        || (current.truncated === true
          ? observationHash(current) === textHash(targetValue)
          : current.text === targetValue);
      return fromMatches && toMatches && observationHash(current) !== observationHash(previous);
    }
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      if (current.numeric === null || targetValue === undefined) return false;
      const threshold = numericOf(targetValue);
      if (threshold === null) return false;
      if (operator === 'gt') return current.numeric > threshold;
      if (operator === 'gte') return current.numeric >= threshold;
      if (operator === 'lt') return current.numeric < threshold;
      return current.numeric <= threshold;
    }
  }
}
