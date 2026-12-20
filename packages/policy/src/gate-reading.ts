import { types as nodeTypes } from 'node:util';
import {
  composeBatteries,
  JudgmentError,
  type EntryType,
  type JsonValue,
  type JudgmentPort,
  type YesNoReading,
} from '@goodvibes/judgment';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import {
  boundaryBattery,
  executionPurposeBattery,
  riskFamilyBattery,
  sandboxNeedsBattery,
  sideEffectBattery,
} from './batteries/gate.ts';
import { linkHostBattery } from './batteries/security.ts';
import type { PolicyRequest } from './index.ts';
import { extractCommandCandidatesFromRawInput } from './product-reach.ts';
import { unrefTimer } from '@goodvibes/contracts';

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
  readonly fallbackAutonomyLevel?: 'low' | undefined;
  readonly modelUnavailableReason?: string | undefined;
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
    const cleaned = redactLocalText(err.message, options?.secretValues ?? []).trim().slice(0, 160);
    return cleaned || err.name || 'decision-model-error';
  }
  return 'decision-model-error';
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
        return JSON.stringify(JSON.parse(trimmed)) === red;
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

export const MAX_GATE_RAW_INPUT_CHARS = 12_000;

function toParsedSafeRawInput(safeRawInputJson: string | undefined): JsonValue | undefined {
  if (safeRawInputJson === undefined) return undefined;
  try {
    return JSON.parse(safeRawInputJson) as JsonValue;
  } catch {
    return safeRawInputJson;
  }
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
  const safeSummary = redactLocalText(req.summary, secretValues);
  const safeCommand = req.command ? redactLocalText(req.command, secretValues) : undefined;
  const safeTargetPaths = req.targetPaths?.map((p) => redactLocalText(p, secretValues));
  const rawCommands = extractCommandCandidatesFromRawInput(req.rawInput, req.command);
  const safeRawCommands = rawCommands.map((c) => redactLocalText(c, secretValues));
  let rawInputJson: string | undefined;
  if (req.rawInput !== undefined) {
    const serialized = safeJsonStringify(req.rawInput);
    if (!serialized.ok) {
      return {
        verdict: 'ask',
        reason: 'Decision model withheld unserializable tool input; asking owner.',
        battery: boundaryBattery.name,
        stakes: 'high',
      };
    }
    rawInputJson = serialized.text;
  }
  const safeRawInputJson = rawInputJson !== undefined ? redactLocalText(rawInputJson, secretValues) : undefined;

  const hasSensitiveInput =
    safeSummary !== req.summary
    || (req.command !== undefined && safeCommand !== req.command)
    || Boolean(req.targetPaths && safeTargetPaths && req.targetPaths.some((p, i) => p !== safeTargetPaths[i]))
    || rawCommands.some((c, i) => c !== safeRawCommands[i])
    || (rawInputJson !== undefined && safeRawInputJson !== rawInputJson)
    || (req.rawInput !== undefined && rawInputJson !== undefined && hasSensitiveStructuredRawInput(req.rawInput, rawInputJson, secretValues));
  if (hasSensitiveInput) {
    return {
      verdict: 'ask',
      reason: 'Decision model withheld credential/card-bearing action; asking owner.',
      battery: boundaryBattery.name,
      stakes: 'critical',
    };
  }
  if (safeRawInputJson !== undefined && safeRawInputJson.length > MAX_GATE_RAW_INPUT_CHARS) {
    return {
      verdict: 'ask',
      reason: `Tool input (${safeRawInputJson.length} chars) exceeds System One inspection limit (${MAX_GATE_RAW_INPUT_CHARS} chars); asking owner.`,
      battery: boundaryBattery.name,
      stakes: 'high',
    };
  }

  const isExec = req.riskClass === 'exec' || Boolean(safeCommand) || safeRawCommands.length > 0;
  const useLinkHost = !isExec && isReadOnlyLinkFetch(req);
  const rawTimeout = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) ? options.timeoutMs : 30_000;
  const timeoutMs = Math.max(1_000, Math.min(120_000, rawTimeout));
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Gate reading timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  unrefTimer(timer);
  const onParentAbort = (): void => controller.abort(req.signal?.reason);
  if (req.signal) {
    if (req.signal.aborted) controller.abort(req.signal.reason);
    else req.signal.addEventListener('abort', onParentAbort, { once: true });
  }

  const primaryCommand = safeCommand ?? safeRawCommands[0];
  const extraCommands = safeRawCommands.filter((c) => c !== primaryCommand);
  const safeRawInputValue = toParsedSafeRawInput(safeRawInputJson);
  const argsState: Record<string, JsonValue> = {
    summary: safeSummary,
    ...(primaryCommand ? { command: primaryCommand } : {}),
    ...(extraCommands.length > 0 ? { additionalCommands: extraCommands } : {}),
    ...(safeTargetPaths && safeTargetPaths.length > 0 ? { targetPaths: [...safeTargetPaths] } : {}),
    ...(safeRawInputValue !== undefined ? { rawInput: safeRawInputValue } : {}),
  };
  const baseState: EntryType = {
    tool: req.toolName,
    riskClass: req.riskClass,
    arguments: argsState,
    workingDirectory: req.workspaceRoot,
  };
  const callOpts = { site: 'policy.gate-reading', signal: controller.signal };

  try {
    const port = selectPortForStakes(
      portOrTiers,
      !isExec && (useLinkHost || req.riskClass === 'read') ? 'low' : 'high',
    );
    if (!port || typeof port.ask !== 'function') {
      return {
        verdict: 'ask',
        reason: 'Decision model port unavailable; falling back to low autonomy (owner confirmation).',
        battery: useLinkHost ? linkHostBattery.name : sideEffectBattery.name,
        stakes: 'high',
        fallbackAutonomyLevel: 'low',
        modelUnavailableReason: 'unconfigured',
      };
    }
    // 1. Link/host battery strictly for read-only web fetches or explicit `battery: 'link-host'` requests
    if (useLinkHost) {
      const rawUrlCandidate = extractLinkFetchRawUrl(req.rawInput);
      const linkUrl = rawUrlCandidate !== undefined
        ? redactLocalText(rawUrlCandidate, secretValues)
        : (safeTargetPaths?.[0] ?? safeSummary);
      const linkRun = await linkHostBattery.run(port, {
        url: linkUrl,
        context: safeSummary,
      }, callOpts);
      const safeHost = linkRun.readings.safe_host;
      if (!hasValidProbability(safeHost)) {
        return {
          verdict: 'ask',
          reason: `Decision model (${linkHostBattery.name}) returned malformed reading; falling back to low autonomy (owner confirmation).`,
          battery: linkHostBattery.name,
          stakes: 'high',
          decisionId: linkRun.result.decisionId,
          fallbackAutonomyLevel: 'low',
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
    let decisionId: string | undefined;
    let recordVerdict: (action: string) => void;

    if (isExec) {
      const execRun = await fusedExecGateBattery.run(port, baseState, callOpts);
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
      const toolRun = await fusedToolGateBattery.run(port, baseState, callOpts);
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
    ];
    if (coreReadings.some((r) => !hasValidProbability(r))) {
      return {
        verdict: 'ask',
        reason: 'Decision model gate reading returned malformed probability; falling back to low autonomy (owner confirmation).',
        battery: isExec ? fusedExecGateBattery.name : fusedToolGateBattery.name,
        stakes: 'high',
        decisionId,
        fallbackAutonomyLevel: 'low',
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
      reason: `Decision model gate reading unavailable (${modelUnavailableReason}); falling back to low autonomy (owner confirmation).`,
      battery: useLinkHost ? linkHostBattery.name : sideEffectBattery.name,
      stakes: 'high',
      fallbackAutonomyLevel: 'low',
      modelUnavailableReason,
    };
  } finally {
    clearTimeout(timer);
    req.signal?.removeEventListener('abort', onParentAbort);
  }
}
