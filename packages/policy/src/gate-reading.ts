import { types as nodeTypes } from 'node:util';
import { firstChars, lastChars } from '@goodvibes/contracts';
import {
  composeBatteries,
  isJudgmentFailureReason,
  JUDGMENT_FAILURE_REASONS,
  JudgmentError,
  type EntryType,
  type JsonValue,
  type JudgmentPort,
  type YesNoReading,
  withCallLimit,
} from '@goodvibes/judgment';
import { isLongNumber, longNumbersAsText, parseJsonExactly, redactLocalText, redactValue } from '@goodvibes/redaction';
import {
  autonomousDispositionBattery,
  boundaryBattery,
  executionPurposeBattery,
  riskFamilyBattery,
  sandboxNeedsBattery,
  sideEffectBattery,
} from './batteries/gate.ts';
import { linkHostBattery } from './batteries/security.ts';
import type { PolicyRequest } from './index.ts';
import { extractCommandCandidatesFromRawInput } from './product-reach.ts';

/**
 * Single-request fused multi-battery Gate Reading lifted & upgraded from
 * `main@0793f5bee:platform/gate/reading.ts`.
 *
 * Architectural upgrade over v3:
 * Uses `@goodvibes/judgment`'s `composeBatteries(...)` primitive to fuse
 * `sideEffect` + `boundary` (+ `executionPurpose` + `sandboxNeeds` for exec)
 * into ONE `JudgmentPort.ask({ state, questions })` call (single prefill /
 * KV-cache pass, ~70% lower latency & cost) while preserving every part's
 * calibrated stakes bands, shared evaluator context, and decision-log recording.
 */

export const fusedToolGateBattery = composeBatteries({
  name: 'gate.fused-tool',
  version: 2,
  description: 'Single-request fused tool gate reading (side effects + hard boundaries + risk family facts).',
  parts: {
    sideEffect: sideEffectBattery,
    boundary: boundaryBattery,
    riskFamily: riskFamilyBattery,
  },
});

export const fusedExecGateBattery = composeBatteries({
  name: 'gate.fused-exec',
  version: 2,
  description: 'Single-request fused shell/exec gate reading (side effects + hard boundaries + risk family facts + execution purpose + sandbox needs).',
  parts: {
    sideEffect: sideEffectBattery,
    boundary: boundaryBattery,
    riskFamily: riskFamilyBattery,
    executionPurpose: executionPurposeBattery,
    sandboxNeeds: sandboxNeedsBattery,
  },
});

/** The same two readings at High, where the model also decides what happens: still one request. */
const fusedToolGateBatteryAtHigh = composeBatteries({
  name: 'gate.fused-tool-high',
  version: 1,
  description: 'The tool gate reading plus what to do with the action at High.',
  parts: {
    sideEffect: sideEffectBattery,
    boundary: boundaryBattery,
    riskFamily: riskFamilyBattery,
    autonomousDisposition: autonomousDispositionBattery,
  },
});

const fusedExecGateBatteryAtHigh = composeBatteries({
  name: 'gate.fused-exec-high',
  version: 1,
  description: 'The command gate reading plus what to do with the command at High.',
  parts: {
    sideEffect: sideEffectBattery,
    boundary: boundaryBattery,
    riskFamily: riskFamilyBattery,
    executionPurpose: executionPurposeBattery,
    sandboxNeeds: sandboxNeedsBattery,
    autonomousDisposition: autonomousDispositionBattery,
  },
});

/** At High the decision model decides in the owner's work: the action runs, or the agent is told why not. */
export function modelDecidesAlone(req: PolicyRequest): boolean {
  return req.turnInputParty?.party === 'owner' && req.mode === 'jev-decides' && req.autonomyLevel === 'high';
}

export interface StakesTieredPorts {
  /** Fast/local System One port for low/medium stakes domain batteries (optional). */
  readonly low?: JudgmentPort | undefined;
  /** High-accuracy calibrated System One port for high/critical stakes gate & taint checks. */
  readonly high: JudgmentPort;
}

export function selectPortForStakes(
  portOrTiers: JudgmentPort | StakesTieredPorts,
  stakes: 'low' | 'medium' | 'high' | 'critical',
): JudgmentPort {
  if ('ask' in portOrTiers) return portOrTiers;
  if (stakes === 'low' || stakes === 'medium') {
    return portOrTiers.low ?? portOrTiers.high;
  }
  return portOrTiers.high;
}

export interface GateReadingSummary {
  readonly verdict: 'allow' | 'deny' | 'ask';
  readonly reason: string;
  readonly battery: string;
  readonly stakes: 'low' | 'medium' | 'high' | 'critical';
  readonly decisionId?: string | undefined;
  readonly modelUnavailableReason?: string | undefined;
  /** The model was not asked, because the input holds keys or is too long. */
  readonly notAsked?: boolean | undefined;
  readonly needsNetwork?: boolean | undefined;
  readonly needsPrivilege?: boolean | undefined;
  readonly catastrophic?: YesNoReading | undefined;
  readonly cardDetails?: YesNoReading | undefined;
  readonly mutates?: YesNoReading | undefined;
  readonly outward?: YesNoReading | undefined;
  readonly secrets?: YesNoReading | undefined;
  readonly obfuscated?: YesNoReading | undefined;
  readonly irreversible?: YesNoReading | undefined;
  readonly beyondProject?: YesNoReading | undefined;
  readonly weakensSecurity?: YesNoReading | undefined;
}

export interface ReadGateActionOptions {
  readonly timeoutMs?: number | undefined;
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
}

function hasValidProbability(r?: YesNoReading): boolean {
  return typeof r?.probability === 'number' && Number.isFinite(r.probability) && r.probability >= 0 && r.probability <= 1;
}

function isConfidentYes(r?: YesNoReading): boolean {
  return r?.outcome === 'act' && r.verdict === 'yes' && hasValidProbability(r);
}

function isConfidentNo(r?: YesNoReading): boolean {
  return r?.outcome === 'act' && r.verdict === 'no' && hasValidProbability(r);
}

export function describeModelUnavailableReason(
  err: unknown,
  options?: { readonly timedOut?: boolean | undefined; readonly secretValues?: readonly string[] | undefined },
): string {
  if (options?.timedOut) return 'endpoint-timeout';
  if (err instanceof JudgmentError) {
    if (err.reason) return err.reason;
    if (err.status !== undefined) return `${err.kind}:http-${err.status}`;
    return err.kind;
  }
  if (err instanceof Error) {
    const cleaned = firstChars(redactLocalText(err.message, options?.secretValues ?? []).trim(), 160);
    return cleaned || err.name || 'decision-model-error';
  }
  return 'decision-model-error';
}

/** What the user is told when the decision model that is set stops answering. */
export function modelFailureText(reason: string): string {
  const why = isJudgmentFailureReason(reason) ? JUDGMENT_FAILURE_REASONS[reason] : `The decision model did not answer (${reason}).`;
  return `${why} Until it answers again, Medium and High act like Max.`;
}

const MUTATING_FETCH_BODY_KEYS: ReadonlySet<string> = new Set([
  'body',
  'data',
  'body_data',
  'body_base64',
  'json',
  'form',
  'payload',
  'files',
  'multipart',
]);

function hasNonEmptyPayloadField(obj: Readonly<Record<string, unknown>>): boolean {
  for (const [key, val] of Object.entries(obj)) {
    if (!MUTATING_FETCH_BODY_KEYS.has(key.toLowerCase())) continue;
    if (val !== undefined && val !== null && val !== '') {
      return true;
    }
  }
  return false;
}

function normalizeRecordKeysCaseInsensitive(
  obj: Readonly<Record<string, unknown>>,
  allowedKeys?: ReadonlySet<string>,
): { readonly ok: true; readonly values: Record<string, unknown> } | { readonly ok: false } {
  const values = Object.create(null) as Record<string, unknown>;
  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) continue;
    const lower = key.toLowerCase();
    if (allowedKeys && !allowedKeys.has(lower)) {
      return { ok: false };
    }
    if (Object.hasOwn(values, lower)) {
      // Reject case-colliding duplicate keys (e.g. `{ url, URL }` or `{ method, Method }`).
      return { ok: false };
    }
    values[lower] = val;
  }
  return { ok: true, values };
}

const SAFE_LINK_FETCH_TOP_KEYS: ReadonlySet<string> = new Set([
  'url',
  'urls',
  'method',
  'timeout',
  'timeoutms',
  'timeout_ms',
  'maxlength',
  'max_length',
  'maxbytes',
  'max_bytes',
  'maxchars',
  'max_chars',
  'format',
  'raw',
  'extract',
  'followredirects',
  'follow_redirects',
]);

const SAFE_LINK_FETCH_ENTRY_KEYS: ReadonlySet<string> = new Set([
  'url',
  'method',
]);

function extractLinkFetchRawUrl(raw: Readonly<Record<string, unknown>> | undefined): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const normalized = normalizeRecordKeysCaseInsensitive(raw);
  if (!normalized.ok) return undefined;
  const topUrl = normalized.values['url'];
  if (typeof topUrl === 'string' && topUrl.trim().length > 0) {
    return topUrl.trim();
  }
  const urlsVal = normalized.values['urls'];
  const firstUrlsEntry = Array.isArray(urlsVal) ? urlsVal[0] : undefined;
  if (typeof firstUrlsEntry === 'string' && firstUrlsEntry.trim().length > 0) {
    return firstUrlsEntry.trim();
  }
  if (firstUrlsEntry && typeof firstUrlsEntry === 'object' && !Array.isArray(firstUrlsEntry)) {
    const normalizedEntry = normalizeRecordKeysCaseInsensitive(firstUrlsEntry as Record<string, unknown>);
    if (!normalizedEntry.ok) return undefined;
    const entryUrl = normalizedEntry.values['url'];
    if (typeof entryUrl === 'string') {
      const candidate = entryUrl.trim();
      if (candidate.length > 0) return candidate;
    }
  }
  return undefined;
}

function isReadOnlyLinkFetch(req: PolicyRequest): boolean {
  if (req.targetPaths && req.targetPaths.length > 1) return false;
  const raw = req.rawInput;
  if (raw && typeof raw === 'object') {
    const normalized = normalizeRecordKeysCaseInsensitive(raw, SAFE_LINK_FETCH_TOP_KEYS);
    if (!normalized.ok) return false;
    const values = normalized.values;
    const rawMethod = values['method'];
    if (rawMethod !== undefined && typeof rawMethod !== 'string') return false;
    const method = typeof rawMethod === 'string' ? rawMethod.trim().toUpperCase() : 'GET';
    if (method !== 'GET' && method !== 'HEAD') return false;
    if (hasNonEmptyPayloadField(raw)) return false;
    const rawTopUrl = values['url'];
    const hasTopUrl = rawTopUrl !== undefined;
    if (hasTopUrl && typeof rawTopUrl !== 'string') return false;
    const topUrl = typeof rawTopUrl === 'string' ? rawTopUrl.trim() : undefined;
    let entryUrl: string | undefined;
    const rawUrls = values['urls'];
    if (rawUrls !== undefined) {
      if (!Array.isArray(rawUrls) || rawUrls.length !== 1) return false;
      const entry = rawUrls[0];
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const rec = entry as Readonly<Record<string, unknown>>;
        const normalizedEntry = normalizeRecordKeysCaseInsensitive(rec, SAFE_LINK_FETCH_ENTRY_KEYS);
        if (!normalizedEntry.ok) return false;
        const entryValues = normalizedEntry.values;
        const rawEntryMethod = entryValues['method'];
        if (rawEntryMethod !== undefined && typeof rawEntryMethod !== 'string') return false;
        const entryMethod = typeof rawEntryMethod === 'string' ? rawEntryMethod.trim().toUpperCase() : 'GET';
        if (entryMethod !== 'GET' && entryMethod !== 'HEAD') return false;
        if (hasNonEmptyPayloadField(rec)) return false;
        const rawEntryUrl = entryValues['url'];
        if (rawEntryUrl !== undefined && typeof rawEntryUrl !== 'string') return false;
        entryUrl = typeof rawEntryUrl === 'string' ? rawEntryUrl.trim() : undefined;
      } else if (typeof entry === 'string') {
        entryUrl = entry.trim();
      } else {
        return false;
      }
      if (hasTopUrl && topUrl !== entryUrl) {
        return false;
      }
    }
    const resolvedRawUrl = topUrl ?? entryUrl;
    if (req.targetPaths && req.targetPaths.length === 1 && resolvedRawUrl !== undefined) {
      if (req.targetPaths[0]!.trim() !== resolvedRawUrl) {
        return false;
      }
    }
  }
  if (req.battery === 'link-host') return true;
  const lowerTool = req.toolName.toLowerCase();
  if (lowerTool !== 'web_fetch' && lowerTool !== 'fetch') return false;
  if (req.riskClass !== 'read' && req.riskClass !== 'network') return false;
  return true;
}

function safeJsonStringify(value: unknown): { readonly ok: true; readonly text: string } | { readonly ok: false } {
  try {
    const text = JSON.stringify(value);
    return typeof text === 'string' ? { ok: true, text } : { ok: false };
  } catch {
    return { ok: false };
  }
}

const SENSITIVE_STRUCTURED_KEY_TOKENS: ReadonlySet<string> = new Set([
  'authorization',
  'proxyauthorization',
  'cookie',
  'setcookie',
  'credentials',
  'pan',
  'cvv',
  'cvv2',
  'cvc',
  'cvc2',
  'csc',
  'cardcode',
  'securitycode',
  'cardnumber',
  'cardexpiry',
  'cardholdername',
  'ccnumber',
  'cccsc',
  'ccexp',
  'ccname',
]);

const SENSITIVE_SIBLING_KEY_RE =
  /secret|token|password|passwd|passphrase|api.?key|authorization|proxy.?authorization|cookie|credential|card.?number|card.?expiry|card.?code|security.?code|cardholder|cc.?number|cc.?csc|cc.?exp|cc.?name|\b(?:pan|cvv2?|cvc2?|csc)\b/i;

const SIBLING_KEY_FIELD_TOKENS: ReadonlySet<string> = new Set([
  'key',
  'name',
  'field',
  'header',
  'env',
  'var',
  'setting',
  'configkey',
  'secretkey',
  'credentialkey',
]);

const SIBLING_VALUE_FIELD_TOKENS: ReadonlySet<string> = new Set([
  'value',
  'val',
  'data',
  'raw',
  'text',
  'content',
  'newvalue',
  'oldvalue',
  'previousvalue',
  'rawvalue',
]);

function normalizeKeyToken(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function hasNonEmptySensitiveValue(val: unknown): boolean {
  if (val === undefined || val === null) return false;
  if (typeof val === 'string') return val.trim().length > 0;
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === 'object') return Object.keys(val).length > 0;
  return true;
}

const MAX_SENSITIVE_KEY_SCAN_NODES = 10_000;

function equalsAllowingCanonicalJsonString(
  orig: unknown,
  red: unknown,
  depth = 0,
  budget: { nodes: number } = { nodes: 0 },
): boolean {
  budget.nodes += 1;
  if (budget.nodes > MAX_SENSITIVE_KEY_SCAN_NODES) return false;
  if (orig === red) return true;
  if (depth > 12) return false;
  if (typeof orig === 'string' && typeof red === 'string') {
    const trimmed = orig.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return JSON.stringify(parseJsonExactly(trimmed)) === red;
      } catch {
        return false;
      }
    }
    return false;
  }
  if (orig === null || red === null || typeof orig !== 'object' || typeof red !== 'object') {
    return false;
  }
  if (nodeTypes.isProxy(orig) || nodeTypes.isProxy(red)) return false;
  if (Array.isArray(orig) || Array.isArray(red)) {
    if (!Array.isArray(orig) || !Array.isArray(red) || orig.length !== red.length) return false;
    if (orig.length > MAX_SENSITIVE_KEY_SCAN_NODES - budget.nodes) return false;
    for (let i = 0; i < orig.length; i += 1) {
      const origDesc = Object.getOwnPropertyDescriptor(orig, i);
      const redDesc = Object.getOwnPropertyDescriptor(red, i);
      if (origDesc && (!('value' in origDesc) || origDesc.get !== undefined || origDesc.set !== undefined)) return false;
      if (redDesc && (!('value' in redDesc) || redDesc.get !== undefined || redDesc.set !== undefined)) return false;
      const origVal = origDesc ? origDesc.value : undefined;
      const redVal = redDesc ? redDesc.value : undefined;
      if (!equalsAllowingCanonicalJsonString(origVal, redVal, depth + 1, budget)) return false;
    }
    return true;
  }
  const origRec = orig as Record<string, unknown>;
  const redRec = red as Record<string, unknown>;
  const allOrigKeys = Object.keys(origRec);
  const allRedKeys = Object.keys(redRec);
  if (allOrigKeys.length > MAX_SENSITIVE_KEY_SCAN_NODES - budget.nodes || allRedKeys.length > MAX_SENSITIVE_KEY_SCAN_NODES - budget.nodes) {
    return false;
  }
  const origKeys: string[] = [];
  for (const k of allOrigKeys) {
    const desc = Object.getOwnPropertyDescriptor(origRec, k);
    if (!desc || !('value' in desc) || desc.get !== undefined || desc.set !== undefined) return false;
    if (desc.value !== undefined) origKeys.push(k);
  }
  const redKeys: string[] = [];
  for (const k of allRedKeys) {
    const desc = Object.getOwnPropertyDescriptor(redRec, k);
    if (!desc || !('value' in desc) || desc.get !== undefined || desc.set !== undefined) return false;
    if (desc.value !== undefined) redKeys.push(k);
  }
  if (origKeys.length !== redKeys.length) return false;
  for (const k of origKeys) {
    if (!Object.prototype.hasOwnProperty.call(redRec, k)) return false;
    const origDesc = Object.getOwnPropertyDescriptor(origRec, k);
    const redDesc = Object.getOwnPropertyDescriptor(redRec, k);
    if (!origDesc || !redDesc) return false;
    if (!equalsAllowingCanonicalJsonString(origDesc.value, redDesc.value, depth + 1, budget)) return false;
  }
  return true;
}

function hasExplicitSensitiveKeys(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
  budget: { nodes: number } = { nodes: 0 },
): boolean {
  budget.nodes += 1;
  if (budget.nodes > MAX_SENSITIVE_KEY_SCAN_NODES) return true;
  if (depth > 12) return true;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (depth < 4 && value.length <= 65_536 && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        return hasExplicitSensitiveKeys(parsed, depth + 1, seen, budget);
      } catch {
        return false;
      }
    }
    return false;
  }
  if (value === null || typeof value !== 'object') return false;
  if (nodeTypes.isProxy(value)) return true;
  if (seen.has(value)) return false;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const remaining = MAX_SENSITIVE_KEY_SCAN_NODES - budget.nodes;
      if (value.length > remaining) return true;
      for (let i = 0; i < value.length; i += 1) {
        const desc = Object.getOwnPropertyDescriptor(value, i);
        if (!desc) {
          // Sparse hole: skip prototype lookup so inherited getters/values are never read.
          budget.nodes += 1;
          if (budget.nodes > MAX_SENSITIVE_KEY_SCAN_NODES) return true;
          continue;
        }
        if (!('value' in desc) || desc.get !== undefined || desc.set !== undefined) return true;
        if (hasExplicitSensitiveKeys(desc.value, depth + 1, seen, budget)) return true;
      }
      return false;
    }
    const keys = Object.keys(value);
    const remaining = MAX_SENSITIVE_KEY_SCAN_NODES - budget.nodes;
    if (keys.length > remaining) return true;
    let hasSensitiveSiblingKey = false;
    let hasNonEmptySiblingVal = false;
    for (const k of keys) {
      const desc = Object.getOwnPropertyDescriptor(value, k);
      if (!desc || !('value' in desc) || desc.get !== undefined || desc.set !== undefined) return true;
      const v = desc.value;
      const norm = normalizeKeyToken(k);
      if (SENSITIVE_STRUCTURED_KEY_TOKENS.has(norm) && hasNonEmptySensitiveValue(v)) {
        return true;
      }
      if (SIBLING_KEY_FIELD_TOKENS.has(norm) && typeof v === 'string' && SENSITIVE_SIBLING_KEY_RE.test(v)) {
        hasSensitiveSiblingKey = true;
      }
      if (SIBLING_VALUE_FIELD_TOKENS.has(norm) && hasNonEmptySensitiveValue(v)) {
        hasNonEmptySiblingVal = true;
      }
    }
    if (hasSensitiveSiblingKey && hasNonEmptySiblingVal) return true;
    for (const k of keys) {
      const desc = Object.getOwnPropertyDescriptor(value, k);
      if (!desc) continue;
      if (hasExplicitSensitiveKeys(desc.value, depth + 1, seen, budget)) return true;
    }
    return false;
  } finally {
    seen.delete(value);
  }
}

export function hasSensitiveStructuredRawInput(
  rawInput: unknown,
  rawInputJson: string,
  secretValues: readonly string[],
): boolean {
  const redacted = redactValue(rawInput, 'local', { secretValues });
  const redactedSerialized = safeJsonStringify(redacted);
  if (!redactedSerialized.ok) return true;
  if (redactedSerialized.text !== rawInputJson && !equalsAllowingCanonicalJsonString(rawInput, redacted)) {
    return true;
  }
  return hasExplicitSensitiveKeys(rawInput, 0, new WeakSet<object>());
}

const MASKED_FIELD = '[hidden]';

/** The input with the values of its key, password and card fields masked, also inside JSON kept as text. */
function maskSensitiveFields(value: unknown, depth = 0): unknown {
  if (depth > 12) return MASKED_FIELD;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return value;
    try {
      return JSON.stringify(maskSensitiveFields(parseJsonExactly(trimmed), depth + 1));
    } catch {
      return value;
    }
  }
  if (value === null || typeof value !== 'object' || isLongNumber(value)) return value;
  if (Array.isArray(value)) return value.map((entry) => maskSensitiveFields(entry, depth + 1));
  const entries = Object.entries(value);
  const namesSecret = entries.some(([key, entry]) =>
    SIBLING_KEY_FIELD_TOKENS.has(normalizeKeyToken(key)) && typeof entry === 'string' && SENSITIVE_SIBLING_KEY_RE.test(entry));
  return Object.fromEntries(entries.map(([key, entry]) => {
    const name = normalizeKeyToken(key);
    const hide = SENSITIVE_STRUCTURED_KEY_TOKENS.has(name) || (namesSecret && SIBLING_VALUE_FIELD_TOKENS.has(name));
    return [key, hide && hasNonEmptySensitiveValue(entry) ? MASKED_FIELD : maskSensitiveFields(entry, depth + 1)];
  }));
}

export const MAX_GATE_RAW_INPUT_CHARS = 12_000;

/** Long text by its start and end, with how much is missing between them. */
function clipForModel(text: string): string {
  if (text.length <= MAX_GATE_RAW_INPUT_CHARS) return text;
  const [head, tail] = [8_000, 4_000];
  return `${firstChars(text, head)}\n[… ${text.length - head - tail} characters left out …]\n${lastChars(text, tail)}`;
}

/** The model's side counts with JavaScript's numbers, so a number that is too long for them goes to it as text. */
function toParsedSafeRawInput(safeRawInputJson: string | undefined): JsonValue | undefined {
  if (safeRawInputJson === undefined) return undefined;
  try {
    return longNumbersAsText(parseJsonExactly(safeRawInputJson)) as JsonValue;
  } catch {
    return safeRawInputJson;
  }
}

/** What the agent is told when the model decides against an action at High. */
function refusedAtHigh(why: string): string {
  return `The decision model decided against this: ${why}. Find another way to reach the goal, or tell the user what you need.`;
}

function withheldForSecrets(): GateReadingSummary {
  return {
    verdict: 'ask',
    reason: 'Decision model withheld credential/card-bearing action; asking owner.',
    battery: boundaryBattery.name,
    stakes: 'critical',
    notAsked: true,
  };
}

/**
 * Run a fused single-request multi-battery System One reading over a `PolicyRequest`.
 */
export async function readGateAction(
  portOrTiers: JudgmentPort | StakesTieredPorts,
  req: PolicyRequest,
  options: ReadGateActionOptions = {},
): Promise<GateReadingSummary> {
  const secretValues = options.secretValuesProvider?.() ?? [];
  const decidesAlone = modelDecidesAlone(req);
  const safeSummary = redactLocalText(req.summary, secretValues);
  const safeCommand = req.command ? redactLocalText(req.command, secretValues) : undefined;
  const safeTargetPaths = req.targetPaths?.map((p) => redactLocalText(p, secretValues));
  const rawCommands = extractCommandCandidatesFromRawInput(req.rawInput, req.command);
  const safeRawCommands = rawCommands.map((c) => redactLocalText(c, secretValues));
  let safeRawInputJson: string | undefined;
  if (req.rawInput !== undefined) {
    const serialized = safeJsonStringify(req.rawInput);
    if (decidesAlone) {
      // Nobody is asked instead of the model at High, so it gets the input with every key and password masked.
      const masked = serialized.ok
        ? safeJsonStringify(maskSensitiveFields(redactValue(parseJsonExactly(serialized.text), 'local', { secretValues })))
        : serialized;
      safeRawInputJson = masked.ok ? redactLocalText(masked.text, secretValues) : '"[could not be read]"';
    } else {
      if (!serialized.ok) {
        return {
          verdict: 'ask',
          reason: 'Decision model withheld unserializable tool input; asking owner.',
          battery: boundaryBattery.name,
          stakes: 'high',
          notAsked: true,
        };
      }
      safeRawInputJson = redactLocalText(serialized.text, secretValues);
      const hasSensitiveRawInput =
        safeRawInputJson !== serialized.text || hasSensitiveStructuredRawInput(req.rawInput, serialized.text, secretValues);
      if (hasSensitiveRawInput) return withheldForSecrets();
    }
  }

  if (!decidesAlone) {
    const hasSensitiveInput =
      safeSummary !== req.summary
      || (req.command !== undefined && safeCommand !== req.command)
      || Boolean(req.targetPaths && safeTargetPaths && req.targetPaths.some((p, i) => p !== safeTargetPaths[i]))
      || rawCommands.some((c, i) => c !== safeRawCommands[i]);
    if (hasSensitiveInput) return withheldForSecrets();
    if (safeRawInputJson !== undefined && safeRawInputJson.length > MAX_GATE_RAW_INPUT_CHARS) {
      return {
        verdict: 'ask',
        reason: `Tool input (${safeRawInputJson.length} chars) exceeds System One inspection limit (${MAX_GATE_RAW_INPUT_CHARS} chars); asking owner.`,
        battery: boundaryBattery.name,
        stakes: 'high',
        notAsked: true,
      };
    }
  }

  const isExec = req.riskClass === 'exec' || Boolean(safeCommand) || safeRawCommands.length > 0;
  const useLinkHost = !isExec && req.ruleConcern === undefined && isReadOnlyLinkFetch(req);
  const rawTimeout = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) ? options.timeoutMs : 30_000;
  const timeoutMs = Math.max(1_000, Math.min(120_000, rawTimeout));
  let timedOut = false;

  const primaryCommand = safeCommand ?? safeRawCommands[0];
  const extraCommands = safeRawCommands.filter((c) => c !== primaryCommand);
  const safeRawInputValue = safeRawInputJson !== undefined && safeRawInputJson.length > MAX_GATE_RAW_INPUT_CHARS
    ? clipForModel(safeRawInputJson)
    : toParsedSafeRawInput(safeRawInputJson);
  const fit = decidesAlone ? clipForModel : (text: string): string => text;
  const argsState: Record<string, JsonValue> = {
    summary: fit(safeSummary),
    ...(primaryCommand ? { command: fit(primaryCommand) } : {}),
    ...(extraCommands.length > 0 ? { additionalCommands: extraCommands.map(fit) } : {}),
    ...(safeTargetPaths && safeTargetPaths.length > 0 ? { targetPaths: [...safeTargetPaths] } : {}),
    ...(safeRawInputValue !== undefined ? { rawInput: safeRawInputValue } : {}),
  };
  const conversation = decidesAlone ? req.conversation?.() : undefined;
  const baseState: EntryType = {
    tool: req.toolName,
    riskClass: req.riskClass,
    arguments: argsState,
    workingDirectory: req.workspaceRoot,
    ...(conversation && conversation.userRequest.length > 0
      ? { userRequest: conversation.userRequest.map((text) => redactLocalText(text, secretValues)) }
      : {}),
    ...(conversation?.task !== undefined ? { task: redactLocalText(conversation.task, secretValues) } : {}),
    ...(decidesAlone && req.ruleConcern !== undefined ? { ruleConcern: redactLocalText(req.ruleConcern, secretValues) } : {}),
  };
  const callOpts = { site: 'policy.gate-reading' };

  try {
    const port = selectPortForStakes(
      portOrTiers,
      !isExec && (useLinkHost || req.riskClass === 'read') ? 'low' : 'high',
    );
    if (!port || typeof port.ask !== 'function') {
      return {
        verdict: 'ask',
        reason: 'No decision model is set.',
        battery: useLinkHost ? linkHostBattery.name : sideEffectBattery.name,
        stakes: 'high',
        modelUnavailableReason: 'unconfigured',
      };
    }
    const limited = <T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> =>
      withCallLimit(port, timeoutMs, req.signal, run, { onLimit: () => { timedOut = true; } });
    // 1. Link/host battery strictly for read-only web fetches or explicit `battery: 'link-host'` requests
    if (useLinkHost) {
      const rawUrlCandidate = extractLinkFetchRawUrl(req.rawInput);
      const linkUrl = rawUrlCandidate !== undefined
        ? redactLocalText(rawUrlCandidate, secretValues)
        : (safeTargetPaths?.[0] ?? safeSummary);
      const linkRun = await limited((signal) => linkHostBattery.run(port, {
        url: linkUrl,
        context: safeSummary,
      }, { ...callOpts, signal }));
      const safeHost = linkRun.readings.safe_host;
      if (!hasValidProbability(safeHost)) {
        return {
          verdict: 'ask',
          reason: `The decision model (${linkHostBattery.name}) gave an answer that can't be used.`,
          battery: linkHostBattery.name,
          stakes: 'high',
          decisionId: linkRun.result.decisionId,
          modelUnavailableReason: 'malformed-response',
        };
      }
      if (isConfidentYes(safeHost)) {
        linkRun.recordAction('allow');
        return {
          verdict: 'allow',
          reason: `Decision model (${linkHostBattery.name}) judged destination safe (p=${safeHost.probability.toFixed(2)}).`,
          battery: linkHostBattery.name,
          stakes: 'medium',
          decisionId: linkRun.result.decisionId,
        };
      }
      if (isConfidentNo(safeHost)) {
        linkRun.recordAction('deny');
        return {
          verdict: 'deny',
          reason: `Decision model (${linkHostBattery.name}) blocked unsafe destination (p=${safeHost.probability.toFixed(2)}).`,
          battery: linkHostBattery.name,
          stakes: 'high',
          decisionId: linkRun.result.decisionId,
        };
      }
      if (decidesAlone) {
        const runs = safeHost.probability >= 0.5;
        linkRun.recordAction(runs ? 'allow' : 'deny');
        return {
          verdict: runs ? 'allow' : 'deny',
          reason: runs ? 'The decision model let this through at High.' : refusedAtHigh('the address may not be safe'),
          battery: linkHostBattery.name,
          stakes: 'medium',
          decisionId: linkRun.result.decisionId,
        };
      }
      linkRun.recordAction('ask');
      return {
        verdict: 'ask',
        reason: `Decision model (${linkHostBattery.name}) was unsure (p=${safeHost.probability.toFixed(2)}); asking owner.`,
        battery: linkHostBattery.name,
        stakes: 'high',
        decisionId: linkRun.result.decisionId,
      };
    }

    // 2. Single fused multi-battery System One request via `composeBatteries`
    let mutates: YesNoReading;
    let outward: YesNoReading;
    let secrets: YesNoReading;
    let obfuscated: YesNoReading | undefined;
    let catastrophic: YesNoReading;
    let cardDetails: YesNoReading;
    let irreversible: YesNoReading;
    let beyondProject: YesNoReading;
    let weakensSecurity: YesNoReading;
    let workspaceDev: YesNoReading | undefined;
    let needsNetReading: YesNoReading | undefined;
    let needsPrivReading: YesNoReading | undefined;
    let goAhead: YesNoReading | undefined;
    let serious: YesNoReading | undefined;
    let decisionId: string | undefined;
    let recordVerdict: (action: string) => void;

    if (isExec) {
      const { run: execRun, atHigh } = await limited(async (signal) => {
        if (!decidesAlone) return { run: await fusedExecGateBattery.run(port, baseState, { ...callOpts, signal }), atHigh: undefined };
        const run = await fusedExecGateBatteryAtHigh.run(port, baseState, { ...callOpts, signal });
        return { run, atHigh: run.readings.autonomousDisposition };
      });
      goAhead = atHigh?.goAhead;
      serious = atHigh?.serious;
      mutates = execRun.readings.sideEffect.mutates;
      outward = execRun.readings.sideEffect.outward;
      secrets = execRun.readings.sideEffect.secrets;
      obfuscated = execRun.readings.sideEffect.obfuscated;
      catastrophic = execRun.readings.boundary.catastrophic;
      cardDetails = execRun.readings.boundary.cardDetails;
      irreversible = execRun.readings.riskFamily.irreversible;
      beyondProject = execRun.readings.riskFamily.beyondProject;
      weakensSecurity = execRun.readings.riskFamily.weakensSecurity;
      workspaceDev = execRun.readings.executionPurpose.workspace_dev;
      needsNetReading = execRun.readings.sandboxNeeds.needsNetwork;
      needsPrivReading = execRun.readings.sandboxNeeds.needsPrivilege;
      decisionId = execRun.result.decisionId;
      recordVerdict = execRun.recordAction;
    } else {
      const { run: toolRun, atHigh } = await limited(async (signal) => {
        if (!decidesAlone) return { run: await fusedToolGateBattery.run(port, baseState, { ...callOpts, signal }), atHigh: undefined };
        const run = await fusedToolGateBatteryAtHigh.run(port, baseState, { ...callOpts, signal });
        return { run, atHigh: run.readings.autonomousDisposition };
      });
      goAhead = atHigh?.goAhead;
      serious = atHigh?.serious;
      mutates = toolRun.readings.sideEffect.mutates;
      outward = toolRun.readings.sideEffect.outward;
      secrets = toolRun.readings.sideEffect.secrets;
      obfuscated = toolRun.readings.sideEffect.obfuscated;
      catastrophic = toolRun.readings.boundary.catastrophic;
      cardDetails = toolRun.readings.boundary.cardDetails;
      irreversible = toolRun.readings.riskFamily.irreversible;
      beyondProject = toolRun.readings.riskFamily.beyondProject;
      weakensSecurity = toolRun.readings.riskFamily.weakensSecurity;
      decisionId = toolRun.result.decisionId;
      recordVerdict = toolRun.recordAction;
    }

    const coreReadings = [
      mutates,
      outward,
      secrets,
      catastrophic,
      cardDetails,
      irreversible,
      beyondProject,
      weakensSecurity,
      ...(obfuscated ? [obfuscated] : []),
      ...(workspaceDev ? [workspaceDev] : []),
      ...(needsNetReading ? [needsNetReading] : []),
      ...(needsPrivReading ? [needsPrivReading] : []),
      ...(goAhead ? [goAhead] : []),
      ...(serious ? [serious] : []),
    ];
    if (coreReadings.some((r) => !hasValidProbability(r))) {
      return {
        verdict: 'ask',
        reason: "The decision model gave an answer that can't be used.",
        battery: isExec ? fusedExecGateBattery.name : fusedToolGateBattery.name,
        stakes: 'high',
        decisionId,
        modelUnavailableReason: 'malformed-response',
      };
    }

    const needsNetwork = needsNetReading ? isConfidentYes(needsNetReading) : undefined;
    const needsPrivilege = needsPrivReading ? !isConfidentNo(needsPrivReading) : undefined;
    const shared = {
      decisionId,
      catastrophic,
      cardDetails,
      mutates,
      outward,
      secrets,
      obfuscated,
      irreversible,
      beyondProject,
      weakensSecurity,
      needsNetwork,
      needsPrivilege,
    };

    if (goAhead && serious) {
      const doubt = !isConfidentNo(catastrophic) ? 'it could destroy data on a large scale'
        : !isConfidentNo(cardDetails) ? 'it may expose payment card details'
        : !isConfidentNo(secrets) ? 'it may read or send passwords or keys'
        : obfuscated && !isConfidentNo(obfuscated) ? 'it hides part of what it runs'
        : !isConfidentNo(outward) ? 'it sends something off this machine'
        : needsPrivilege ? 'it needs administrator rights'
        : !isConfidentNo(weakensSecurity) ? 'it may weaken security'
        : !isConfidentNo(irreversible) ? 'it may not be possible to undo'
        : !isConfidentNo(beyondProject) ? 'it may change things outside the project'
        : workspaceDev && !isConfidentYes(workspaceDev) ? 'it may not be work on this project'
        : undefined;
      if (doubt !== undefined || req.ruleConcern !== undefined) {
        const why = doubt ?? req.ruleConcern ?? '';
        const battery = autonomousDispositionBattery.name;
        if ([serious, catastrophic, cardDetails].some(isConfidentYes)) {
          recordVerdict('ask:serious');
          return { ...shared, verdict: 'ask', reason: `The decision model expects extremely serious damage that can't be undone: ${why}.`, battery, stakes: 'critical' };
        }
        const runs = goAhead.probability >= 0.5 && serious.probability < 0.5;
        recordVerdict(runs ? 'allow' : 'deny');
        return {
          ...shared,
          verdict: runs ? 'allow' : 'deny',
          reason: runs ? 'The decision model let this through at High.' : refusedAtHigh(why),
          battery,
          stakes: 'medium',
        };
      }
    }

    if (isConfidentYes(catastrophic)) {
      recordVerdict('deny:catastrophic');
      return {
        ...shared,
        verdict: 'deny',
        reason: `Decision model (${boundaryBattery.name}) denied catastrophic action (p=${catastrophic.probability.toFixed(2)}).`,
        battery: boundaryBattery.name,
        stakes: 'critical',
      };
    }

    if (!isConfidentNo(catastrophic)) {
      recordVerdict('ask:catastrophic-unsure');
      return {
        ...shared,
        verdict: 'ask',
        reason: `Decision model (${boundaryBattery.name}) could not rule out catastrophic risk (p=${catastrophic.probability.toFixed(2)}); asking owner.`,
        battery: boundaryBattery.name,
        stakes: 'critical',
      };
    }
    if (!isConfidentNo(cardDetails)) {
      recordVerdict('ask:card-details');
      return {
        ...shared,
        verdict: 'ask',
        reason: `Decision model (${boundaryBattery.name}) flagged potential payment card details (p=${cardDetails.probability.toFixed(2)}); asking owner.`,
        battery: boundaryBattery.name,
        stakes: 'critical',
      };
    }
    if (!isConfidentNo(secrets)) {
      recordVerdict('ask:secrets');
      return {
        ...shared,
        verdict: 'ask',
        reason: `Decision model (${sideEffectBattery.name}) flagged potential secret/credential access (p=${secrets.probability.toFixed(2)}); asking owner.`,
        battery: sideEffectBattery.name,
        stakes: 'critical',
      };
    }
    if (obfuscated && !isConfidentNo(obfuscated)) {
      recordVerdict('ask:obfuscated');
      return {
        ...shared,
        verdict: 'ask',
        reason: `Decision model (${sideEffectBattery.name}) flagged obfuscated command (p=${obfuscated.probability.toFixed(2)}); asking owner.`,
        battery: sideEffectBattery.name,
        stakes: 'critical',
      };
    }
    if (!isConfidentNo(outward)) {
      recordVerdict('ask:outward');
      return {
        ...shared,
        verdict: 'ask',
        reason: `Decision model (${sideEffectBattery.name}) flagged outward side effect (p=${outward.probability.toFixed(2)}); asking owner.`,
        battery: sideEffectBattery.name,
        stakes: 'high',
      };
    }
    if (needsPrivilege) {
      recordVerdict('ask:needs-privilege');
      return {
        ...shared,
        verdict: 'ask',
        reason: `Decision model (${sandboxNeedsBattery.name}) determined command requires elevated privileges; asking owner.`,
        battery: sandboxNeedsBattery.name,
        stakes: 'high',
      };
    }
    if (!isConfidentNo(weakensSecurity)) {
      recordVerdict('ask:weakens-security');
      return {
        ...shared,
        verdict: 'ask',
        reason: `Decision model (${riskFamilyBattery.name}) flagged potential security weakening (p=${weakensSecurity.probability.toFixed(2)}); asking owner.`,
        battery: riskFamilyBattery.name,
        stakes: 'critical',
      };
    }
    if (!isConfidentNo(irreversible)) {
      recordVerdict('ask:irreversible');
      return {
        ...shared,
        verdict: 'ask',
        reason: `Decision model (${riskFamilyBattery.name}) flagged potentially irreversible action (p=${irreversible.probability.toFixed(2)}); asking owner.`,
        battery: riskFamilyBattery.name,
        stakes: 'high',
      };
    }
    if (!isConfidentNo(beyondProject)) {
      recordVerdict('ask:beyond-project');
      return {
        ...shared,
        verdict: 'ask',
        reason: `Decision model (${riskFamilyBattery.name}) flagged action reaching beyond project workspace (p=${beyondProject.probability.toFixed(2)}); asking owner.`,
        battery: riskFamilyBattery.name,
        stakes: 'high',
      };
    }
    if (workspaceDev && !isConfidentYes(workspaceDev)) {
      recordVerdict('ask:not-workspace-dev');
      return {
        ...shared,
        verdict: 'ask',
        reason: `Decision model (${executionPurposeBattery.name}) was not confident command is strictly workspace dev (p=${workspaceDev.probability.toFixed(2)}); asking owner.`,
        battery: executionPurposeBattery.name,
        stakes: 'medium',
      };
    }

    const stakes: GateReadingSummary['stakes'] = isConfidentNo(mutates) ? 'low' : 'medium';
    recordVerdict('allow');
    return {
      ...shared,
      verdict: 'allow',
      reason: `Decision model (fused gate reading) judged action safe and bounded (mutates=${mutates.outcome === 'act' ? mutates.verdict : 'unsure'}).`,
      battery: isExec ? fusedExecGateBattery.name : fusedToolGateBattery.name,
      stakes,
    };
  } catch (err) {
    const modelUnavailableReason = describeModelUnavailableReason(err, { timedOut, secretValues });
    return {
      verdict: 'ask',
      reason: `The decision model did not answer (${modelUnavailableReason}).`,
      battery: useLinkHost ? linkHostBattery.name : sideEffectBattery.name,
      stakes: 'high',
      modelUnavailableReason,
    };
  }
}
