import { createHash } from 'node:crypto';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import { compileSafeRegex, type SafeRegex } from '@goodvibes/sandbox';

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

export type ExtractorSpec =
  | { readonly kind: 'raw' }
  | { readonly kind: 'jsonpath'; readonly path: string }
  | { readonly kind: 'regex'; readonly pattern: string; readonly group?: number | undefined }
  | { readonly kind: 'jq'; readonly expr: string };

export type TriggerRuleOperator =
  | 'contains'
  | 'equals'
  | 'changed'
  | 'transition'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte';

export const OBSERVATION_SAMPLE_CHARS = 512;
export const MAX_TRIGGER_PAYLOAD_CHARS = 512_000;
const MAX_OBSERVED_DEPTH = 32;
const MAX_REGEX_INPUT_CHARS = 65_536;

export function looksLikeJsonPayload(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.startsWith('{')
    || trimmed.startsWith('[')
    || (trimmed.startsWith('"') && (trimmed.endsWith('"') || /^"\s*(?:\\?"|[\[{])/.test(trimmed)))
  );
}

export function redactJsonScalars(
  value: unknown,
  depth = 0,
  jsonUnwrapDepth = 0,
  extraSecrets?: readonly string[],
): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'undefined') {
    return value;
  }
  const redactOpts = extraSecrets && extraSecrets.length > 0 ? { secretValues: extraSecrets } : undefined;
  if (typeof value === 'number') {
    const asStr = String(value);
    const redacted = redactLocalText(asStr, extraSecrets);
    return redacted !== asStr ? redacted : value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const looksLikeJson = looksLikeJsonPayload(trimmed);
    if (looksLikeJson) {
      if (value.length > MAX_TRIGGER_PAYLOAD_CHARS || trimmed.length > MAX_TRIGGER_PAYLOAD_CHARS) {
        return '[OVERSIZED_JSON_REDACTED]';
      }
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (jsonUnwrapDepth >= 4) {
          return '[NESTED_JSON_REDACTED]';
        }
        return JSON.stringify(
          redactJsonScalars(redactValue(parsed, 'local', redactOpts), 0, jsonUnwrapDepth + 1, extraSecrets),
        );
      } catch {
        // Not valid JSON; fall through to text redaction
      }
    }
    return redactLocalText(value, extraSecrets);
  }
  if (depth >= MAX_OBSERVED_DEPTH) {
    return '[...]';
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => redactJsonScalars(item, depth + 1, jsonUnwrapDepth, extraSecrets));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, raw] of Object.entries(value as Record<string, unknown>)) {
      let safeVal = redactJsonScalars(raw, depth + 1, jsonUnwrapDepth, extraSecrets);
      if (typeof safeVal === 'number' || (typeof safeVal === 'string' && !safeVal.startsWith('[REDACTED'))) {
        const pair = `${k}:${String(safeVal)}`;
        const redactedPair = redactLocalText(pair, extraSecrets);
        if (redactedPair !== pair) {
          safeVal = redactedPair.startsWith(`${k}:`) ? redactedPair.slice(k.length + 1) : '[REDACTED]';
        }
      }
      if (k === '__proto__') {
        Object.defineProperty(out, k, {
          value: safeVal,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        out[k] = safeVal;
      }
    }
    return out;
  }
  return value;
}

export function redactPayloadForExtraction(payloadText: string, extraSecrets?: readonly string[]): string {
  const redactOpts = extraSecrets && extraSecrets.length > 0 ? { secretValues: extraSecrets } : undefined;
  const trimmed = payloadText.trim();
  const looksLikeJson = looksLikeJsonPayload(trimmed);
  if (looksLikeJson) {
    if (payloadText.length > MAX_TRIGGER_PAYLOAD_CHARS || trimmed.length > MAX_TRIGGER_PAYLOAD_CHARS) {
      return '[OVERSIZED_JSON_REDACTED]';
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return JSON.stringify(redactJsonScalars(redactValue(parsed, 'local', redactOpts), 0, 0, extraSecrets));
    } catch {
      // Not valid JSON; fall through to bounded text redaction
    }
  }
  const bounded = payloadText.length > MAX_TRIGGER_PAYLOAD_CHARS
    ? payloadText.slice(0, MAX_TRIGGER_PAYLOAD_CHARS)
    : payloadText;
  const redacted = redactValue(bounded, 'local', redactOpts);
  return typeof redacted === 'string' ? redacted : redactLocalText(bounded, extraSecrets);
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

export function toJsonValue(value: unknown, depth = 0): TriggerValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value !== 'object') return value === undefined ? null : String(value);
  if (depth >= MAX_OBSERVED_DEPTH) return '[max-depth]';
  if (Array.isArray(value)) return value.map((entry: unknown) => toJsonValue(entry, depth + 1));
  const result: Record<string, TriggerValue> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === undefined) continue;
    const converted = toJsonValue(entry, depth + 1);
    if (key === '__proto__') {
      Object.defineProperty(result, key, {
        value: converted,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      result[key] = converted;
    }
  }
  return result;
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

export function toObservation(raw: TriggerValue, at = Date.now()): TriggerObservation {
  const value = toJsonValue(raw);
  const text = stableText(value);
  return { at, value, text, numeric: numericOf(value), hash: textHash(text) };
}

export function storedObservation(observation: TriggerObservation): TriggerObservation {
  if (observation.text.length <= OBSERVATION_SAMPLE_CHARS) return observation;
  const sample = observation.text.slice(0, OBSERVATION_SAMPLE_CHARS);
  return {
    at: observation.at,
    value: sample,
    text: sample,
    numeric: observation.numeric,
    hash: observationHash(observation),
    truncated: true,
  };
}

function parseJsonIfPossible(input: TriggerValue): TriggerValue {
  if (typeof input !== 'string') return input;
  if (input.length > MAX_TRIGGER_PAYLOAD_CHARS) return input;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > MAX_TRIGGER_PAYLOAD_CHARS) return input;
  const first = trimmed[0];
  if (
    first !== '{'
    && first !== '['
    && first !== '"'
    && !/^-?\d/.test(trimmed)
    && trimmed !== 'true'
    && trimmed !== 'false'
    && trimmed !== 'null'
  ) {
    return input;
  }
  try {
    return toJsonValue(JSON.parse(trimmed) as unknown);
  } catch {
    return input;
  }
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
    if (steps.length >= MAX_OBSERVED_DEPTH) {
      throw new Error(`JSONPath exceeded maximum depth (${MAX_OBSERVED_DEPTH}): ${expr}`);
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

const MAX_JSONPATH_FANOUT = 4_096;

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
        for (const v of values) {
          if (next.length >= MAX_JSONPATH_FANOUT) {
            throw new Error(`JSONPath wildcard expansion exceeded limit (${MAX_JSONPATH_FANOUT})`);
          }
          next.push(v);
        }
      } else if (step.kind === 'index') {
        if (Array.isArray(item)) {
          const idx = step.index! < 0 ? item.length + step.index! : step.index!;
          if (idx >= 0 && idx < item.length) {
            if (next.length >= MAX_JSONPATH_FANOUT) {
              throw new Error(`JSONPath expansion exceeded limit (${MAX_JSONPATH_FANOUT})`);
            }
            next.push(item[idx]!);
          }
        }
      } else if (step.kind === 'key' && step.key !== undefined) {
        if (!Array.isArray(item) && Object.prototype.hasOwnProperty.call(item, step.key)) {
          if (next.length >= MAX_JSONPATH_FANOUT) {
            throw new Error(`JSONPath expansion exceeded limit (${MAX_JSONPATH_FANOUT})`);
          }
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
const JQ_SELECT_RE = /^select\(\s*(\.[A-Za-z0-9_.\[\]'"]+)\s*(==|!=|>|>=|<|<=)\s*([^)]+)\)$/;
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
    if (!Array.isArray(value)) return stableText(value);
    const parts: string[] = [];
    let totalLen = 0;
    for (let i = 0; i < value.length; i += 1) {
      const piece = stableText(value[i]!);
      const added = piece.length + (i > 0 ? sep.length : 0);
      if (totalLen + added > MAX_TRIGGER_PAYLOAD_CHARS) {
        throw new Error(`jq join() output exceeded maximum length (${MAX_TRIGGER_PAYLOAD_CHARS} chars)`);
      }
      parts.push(piece);
      totalLen += added;
    }
    return parts.join(sep);
  }
  const selectMatch = JQ_SELECT_RE.exec(s);
  if (selectMatch) {
    const [, fieldExpr, op, rawRhs] = selectMatch;
    const rhsTrim = rawRhs!.trim();
    const rhs = (rhsTrim.startsWith('"') && rhsTrim.endsWith('"')) || (rhsTrim.startsWith("'") && rhsTrim.endsWith("'"))
      ? rhsTrim.slice(1, -1)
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

export function extractValue(rawPayload: string, spec?: ExtractorSpec): TriggerValue {
  if (!spec || spec.kind === 'raw') {
    return parseJsonIfPossible(rawPayload);
  }
  if (spec.kind === 'regex') {
    const input = rawPayload.length > MAX_REGEX_INPUT_CHARS
      ? rawPayload.slice(0, MAX_REGEX_INPUT_CHARS)
      : rawPayload;
    const re = compileSafeTriggerRegex(spec.pattern, 'Regex extractor pattern');
    const m = re.exec(input);
    if (!m) return null;
    const groupIdx = spec.group ?? 0;
    return m[groupIdx] ?? null;
  }
  if (spec.kind === 'jsonpath') {
    const parsed = parseJsonIfPossible(rawPayload);
    return applyPathSteps(parsed, parseJsonPath(spec.path));
  }
  if (spec.kind === 'jq') {
    let current = parseJsonIfPossible(rawPayload);
    const stages = splitJqPipeline(spec.expr);
    for (const stage of stages) {
      current = evalJqStage(current, stage);
    }
    return current;
  }
  return rawPayload;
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
