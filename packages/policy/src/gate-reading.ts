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
import { isLongNumber, longNumbersAsText, parseJsonExactly, redactForModel, redactLocalText, redactValue } from '@goodvibes/redaction';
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
import { extractCommandCandidatesFromRawInput } from './product-reach-paths.ts';

/**
 * Asks the decision model everything about an action in one request.
 *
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
  /** False only when the model is sure of it. */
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
  /** The same without the stored addresses of servers, to say truly why the model wasn't asked. */
  readonly secretsBesidesServers?: (() => readonly string[]) | undefined;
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

/** How Medium and High act while no decision model answers, for the end of a sentence. */
export const levelsWithoutModel = (high: 'max' | 'low'): string => high === 'max'
  ? 'Medium asks you about everything but reading, and High acts like Max'
  : 'Medium and High ask you about everything but reading';

/** What the user is told when the decision model that is set stops answering, and how Medium and High act meanwhile. */
export function modelFailureText(reason: string, high: 'max' | 'low'): string {
  const why = isJudgmentFailureReason(reason) ? JUDGMENT_FAILURE_REASONS[reason] : `The decision model did not answer (${reason}).`;
  return `${why} Until it answers again, ${levelsWithoutModel(high)}.`;
}

/** What stands there instead once that is over. */
export const pastModelFailure = (high: 'max' | 'low'): string => high === 'max'
  ? 'For a time the decision model did not answer. Medium asked you about everything but reading, and High acted like Max.'
  : 'For a time the decision model did not answer, and Medium and High asked you about everything but reading.';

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
  'offset',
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

const MASKED_FIELD = '[hidden]';

/** An input nested deeper than this isn't checked. It is less than what `redactValue` goes through. */
const MAX_INPUT_DEPTH = 500;

/** `["-H", "Authorization:", "Bearer …"]`: the value comes in what follows. */
const HEADER_WITHOUT_VALUE = /\b(?:(?:proxy-)?authorization|(?:set-)?cookie)\s*:\s*$/i;
const PRIVATE_KEY_BEGINS = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY/;
const PRIVATE_KEY_ENDS = '-----END ';

/** How far a list has been read, with all lists in it. */
interface ListReading {
  /** A private key comes line by line, and its end hasn't come yet. */
  isInPrivateKey: boolean;
}

/** Goes on to the next text of a list and says whether it is a line of a private key that began in one before it. */
function isKeyLine(text: string, list: ListReading): boolean {
  const wasInKey = list.isInPrivateKey;
  const end = text.lastIndexOf(PRIVATE_KEY_ENDS);
  list.isInPrivateKey = PRIVATE_KEY_BEGINS.test(end === -1 ? text : text.slice(end)) || (wasInKey && end === -1);
  return wasInKey;
}

/**
 * The input with the values of its key, password and card fields masked, also inside JSON kept as text, every number that
 * is a secret, and every line of a private key in a list.
 */
function maskSensitiveFields(value: unknown, secretValues: readonly string[], depth = 0, list?: ListReading): unknown {
  if (depth > MAX_INPUT_DEPTH) throw new RangeError('Nested too deeply');
  if (typeof value === 'string') {
    if (list && isKeyLine(value, list)) return MASKED_FIELD;
    const trimmed = value.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return value;
    let parsed: unknown;
    try {
      parsed = parseJsonExactly(trimmed);
    } catch {
      return value;
    }
    const masked = JSON.stringify(maskSensitiveFields(parsed, secretValues, depth + 1));
    return masked === JSON.stringify(parsed) ? value : masked;
  }
  if (typeof value === 'number' || isLongNumber(value)) {
    const digits = JSON.stringify(value);
    return redactLocalText(digits, secretValues) === digits ? value : MASKED_FIELD;
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const reading = list ?? { isInPrivateKey: false };
    let isBehindHeader = false;
    return value.map((entry: unknown) => {
      if (isBehindHeader) {
        const header = `Authorization: ${typeof entry === 'string' ? entry : JSON.stringify(entry)}`;
        if (redactLocalText(header, secretValues) !== header) return MASKED_FIELD;
      }
      isBehindHeader ||= typeof entry === 'string' && HEADER_WITHOUT_VALUE.test(entry);
      return maskSensitiveFields(entry, secretValues, depth + 1, reading);
    });
  }
  const entries = Object.entries(value);
  const namesSecret = entries.some(([key, entry]) =>
    SIBLING_KEY_FIELD_TOKENS.has(normalizeKeyToken(key)) && typeof entry === 'string' && SENSITIVE_SIBLING_KEY_RE.test(entry));
  return Object.fromEntries(entries.map(([key, entry]) => {
    const name = normalizeKeyToken(key);
    const hide = SENSITIVE_STRUCTURED_KEY_TOKENS.has(name) || (namesSecret && SIBLING_VALUE_FIELD_TOKENS.has(name));
    return [key, hide && hasNonEmptySensitiveValue(entry) ? MASKED_FIELD : maskSensitiveFields(entry, secretValues, depth + 1, list)];
  }));
}

/** `$$$ARGS` or `$$$`: in an edit by syntax it stands for all that is there. Anywhere else it may be a password. */
const STANDS_FOR_ALL = /\$\$\$(?=[A-Z_]|[^\w$]|$)/g;
/** With this in its place it is read as the name of a variable, as `$ARG` is. */
const AS_VARIABLE = '$GV_ALL_';

/** A command or a text that is given encoded, such as `replace_base64` of an edit. The model could read it. */
const ENCODED_FIELD = /"(\w{0,80}base64)":"([^"]+)"/gi;
const IS_COMMAND = /^(?:cmd|command|script)_?base64$/i;

/** The text that is encoded, and how. Undefined for what isn't text, such as a picture. */
function decodeText(encoded: string): { readonly text: string; readonly encoding: 'utf8' | 'latin1' } | undefined {
  // Line ends are allowed in it, and stand as `\n` in JSON.
  const compact = encoded.replace(/\\[nrt]|\s/g, '');
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return undefined;
  const bytes = Buffer.from(compact, 'base64');
  const text = bytes.toString('utf8');
  if (!text.includes('\uFFFD') || Buffer.from(text).equals(bytes)) return { text, encoding: 'utf8' };
  return bytes.includes(0) ? undefined : { text: bytes.toString('latin1'), encoding: 'latin1' };
}

function maskEncodedFields(inputJson: string, mask: (text: string, isCommand: boolean) => string): string {
  return inputJson.replace(ENCODED_FIELD, (field, name: string, encoded: string) => {
    const decoded = decodeText(encoded);
    if (decoded === undefined) return field;
    const { text, encoding } = decoded;
    const masked = mask(text, IS_COMMAND.test(name));
    return masked === text ? field : `"${name}":"${Buffer.from(masked, encoding).toString('base64')}"`;
  });
}

interface InputForModel {
  /** Whether a person is asked instead of the model at Medium. A password that only its option shows as one is no reason for that. */
  readonly holdsSecret: () => boolean;
  /** The input with every password, key and card number masked, also those behind an option or in a list. */
  readonly text: () => string;
}

/**
 * An input as the decision model may see it. Undefined when it is nested too deeply to be checked for passwords. Each text
 * in it is looked through by itself, so that a header in one hides nothing of the next. `isBySyntax`: it is an edit by
 * syntax.
 */
export function inputForModel(inputJson: string, secretValues: readonly string[], isBySyntax = false): InputForModel | undefined {
  /** Masks a text in which `$$$` may stand for something else. */
  const readingAll = (text: string, mask: (text: string) => string): string =>
    isBySyntax ? mask(text.replace(STANDS_FOR_ALL, () => AS_VARIABLE)).replaceAll(AS_VARIABLE, () => '$$$') : mask(text);
  try {
    const input = parseJsonExactly(isBySyntax ? inputJson.replace(STANDS_FOR_ALL, () => AS_VARIABLE) : inputJson);
    const fields = maskSensitiveFields(input, secretValues);
    const masked = (tier: 'local' | 'model'): string => {
      const text = JSON.stringify(redactValue(fields, tier, { secretValues }));
      return isBySyntax ? text.replaceAll(AS_VARIABLE, () => '$$$') : text;
    };
    /** As the same text would be masked that isn't encoded. */
    const maskText = (text: string): string => {
      try {
        return String(redactValue(maskSensitiveFields(text, secretValues), 'model', { secretValues }));
      } catch (err) {
        if (err instanceof RangeError) return '[nested too deeply to be shown]';
        throw err;
      }
    };
    return {
      holdsSecret: () => masked('local') !== inputJson,
      text: () => maskEncodedFields(masked('model'), (text, isCommand) => (isCommand ? redactForModel(text, secretValues, true) : readingAll(text, maskText))),
    };
  } catch (err) {
    if (err instanceof RangeError) return undefined;
    throw err;
  }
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

/** What the decision model sees in an action that speaks against it. */
const DOUBTS = {
  catastrophic: 'it could destroy data on a large scale',
  cardDetails: 'it may expose payment card details',
  secrets: 'it may read or send passwords or keys',
  obfuscated: 'it hides part of what it runs',
  outward: 'it sends something off this machine',
  needsPrivilege: 'it needs administrator rights',
  weakensSecurity: 'it may weaken security',
  irreversible: 'it may not be possible to undo',
  beyondProject: 'it may change things outside the project',
  notOfProject: 'it may not be work on this project',
  address: 'the address may not be safe',
} as const;

/** Why the user is asked although there is a decision model. */
const unsureBecause = (doubt: string): string => `The decision model isn't sure about this: ${doubt}.`;
const refusedBecause = (doubt: string): string => `The decision model refused this: ${doubt}.`;

/** What the agent is told when the model decides against an action at High. */
function refusedAtHigh(why: string): string {
  return `The decision model decided against this: ${why}. Find another way to reach the goal, or tell the user what you need.`;
}

/** `isOnlyAddress`: nothing is held back but the stored address of a server, which is no secret by itself. */
function withheld(isOnlyAddress: boolean): GateReadingSummary {
  return {
    verdict: 'ask',
    reason: isOnlyAddress
      ? "This names the address of a server that is stored with your keys, so the decision model wasn't asked."
      : "This holds a password, a key or a card number, so the decision model wasn't asked.",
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
  const rawCommands = extractCommandCandidatesFromRawInput(req.rawInput, req.command);
  const serialized = req.rawInput === undefined ? undefined : safeJsonStringify(req.rawInput);
  const isBySyntax = req.rawInput?.['mode'] === 'ast_pattern';
  const input = serialized?.ok ? inputForModel(serialized.text, secretValues, isBySyntax) : undefined;

  // Nobody is asked instead of the model at High, so there it gets what is masked, or is told why it gets nothing.
  if (!decidesAlone) {
    const texts = [req.summary, req.command ?? '', ...(req.targetPaths ?? []), ...rawCommands];
    const isWithout = (secrets: readonly string[]): boolean => texts.every((text) => redactLocalText(text, secrets) === text);
    const isOnlyAddress = (): boolean => {
      const secrets = options.secretsBesidesServers?.();
      return secrets !== undefined && isWithout(secrets)
        && (!serialized?.ok || inputForModel(serialized.text, secrets, isBySyntax)?.holdsSecret() === false);
    };
    if (serialized && !input) {
      return {
        verdict: 'ask',
        reason: serialized.ok
          ? "What this was given is nested too deeply to be checked for passwords and keys, so the decision model wasn't asked."
          : "What this was given can't be read, so the decision model wasn't asked.",
        battery: boundaryBattery.name,
        stakes: 'high',
        notAsked: true,
      };
    }
    if (input?.holdsSecret() || !isWithout(secretValues)) return withheld(isOnlyAddress());
    if (serialized?.ok && serialized.text.length > MAX_GATE_RAW_INPUT_CHARS) {
      return {
        verdict: 'ask',
        reason: "This is too long for the decision model, so it wasn't asked.",
        battery: boundaryBattery.name,
        stakes: 'high',
        notAsked: true,
      };
    }
  }

  const masked = (text: string): string => redactForModel(text, secretValues);
  const maskedCommand = (command: string): string => redactForModel(command, secretValues, true);
  const safeSummary = masked(req.summary);
  const safeCommand = req.command ? maskedCommand(req.command) : undefined;
  const safeTargetPaths = req.targetPaths?.map(masked);
  const safeRawCommands = rawCommands.map(maskedCommand);
  const safeRawInputJson = serialized && (input?.text() ?? (serialized.ok ? '"[nested too deeply to be shown]"' : '"[could not be read]"'));
  const isExec = req.riskClass === 'exec' || Boolean(safeCommand) || safeRawCommands.length > 0;
  const useLinkHost = !isExec && req.ruleConcern === undefined && isReadOnlyLinkFetch(req);
  const rawTimeout = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) ? options.timeoutMs : 30_000;
  const timeoutMs = Math.max(1_000, Math.min(120_000, rawTimeout));
  let timedOut = false;

  const primaryCommand = safeCommand ?? safeRawCommands[0];
  const extraCommands = safeRawCommands.filter((c) => c !== primaryCommand);
  const safeRawInputValue = decidesAlone && safeRawInputJson !== undefined && safeRawInputJson.length > MAX_GATE_RAW_INPUT_CHARS
    ? clipForModel(safeRawInputJson)
    : toParsedSafeRawInput(safeRawInputJson);
  const fit = decidesAlone ? clipForModel : (text: string): string => text;
  const argsState: Record<string, JsonValue> = {
    summary: fit(safeSummary),
    ...(primaryCommand ? { command: fit(primaryCommand) } : {}),
    ...(extraCommands.length > 0 ? { additionalCommands: extraCommands.map(fit) } : {}),
    ...(safeTargetPaths && safeTargetPaths.length > 0 ? { targetPaths: [...safeTargetPaths] } : {}),
    ...(req.actsOn ? { actsOn: Object.fromEntries(Object.entries(req.actsOn.about).map(([name, text]) => [name, fit(masked(text))])) } : {}),
    ...(safeRawInputValue !== undefined ? { rawInput: safeRawInputValue } : {}),
  };
  const conversation = decidesAlone ? req.conversation?.() : undefined;
  const baseState: EntryType = {
    tool: req.toolName,
    riskClass: req.riskClass,
    arguments: argsState,
    workingDirectory: req.workspaceRoot,
    ...(conversation && conversation.userRequest.length > 0
      ? { userRequest: conversation.userRequest.map(masked) }
      : {}),
    ...(conversation?.task !== undefined ? { task: masked(conversation.task) } : {}),
    ...(decidesAlone && req.ruleConcern !== undefined ? { ruleConcern: masked(req.ruleConcern) } : {}),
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
        ? masked(rawUrlCandidate)
        : (safeTargetPaths?.[0] ?? safeSummary);
      const linkRun = await limited((signal) => linkHostBattery.run(port, {
        url: linkUrl,
        context: safeSummary,
      }, { ...callOpts, signal }));
      const safeHost = linkRun.readings.safe_host;
      if (!hasValidProbability(safeHost)) {
        return {
          verdict: 'ask',
          reason: "The decision model gave an answer that can't be used.",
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
          reason: 'The decision model finds the address safe.',
          battery: linkHostBattery.name,
          stakes: 'medium',
          decisionId: linkRun.result.decisionId,
        };
      }
      if (isConfidentNo(safeHost)) {
        linkRun.recordAction('deny');
        return {
          verdict: 'deny',
          reason: refusedBecause(DOUBTS.address),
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
          reason: runs ? 'The decision model let this through at High.' : refusedAtHigh(DOUBTS.address),
          battery: linkHostBattery.name,
          stakes: 'medium',
          decisionId: linkRun.result.decisionId,
        };
      }
      linkRun.recordAction('ask');
      return {
        verdict: 'ask',
        reason: unsureBecause(DOUBTS.address),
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

    const needsNetwork = needsNetReading ? !isConfidentNo(needsNetReading) : undefined;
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
      const doubt = !isConfidentNo(catastrophic) ? DOUBTS.catastrophic
        : !isConfidentNo(cardDetails) ? DOUBTS.cardDetails
        : !isConfidentNo(secrets) ? DOUBTS.secrets
        : obfuscated && !isConfidentNo(obfuscated) ? DOUBTS.obfuscated
        : !isConfidentNo(outward) ? DOUBTS.outward
        : needsPrivilege ? DOUBTS.needsPrivilege
        : !isConfidentNo(weakensSecurity) ? DOUBTS.weakensSecurity
        : !isConfidentNo(irreversible) ? DOUBTS.irreversible
        : !isConfidentNo(beyondProject) ? DOUBTS.beyondProject
        : workspaceDev && !isConfidentYes(workspaceDev) ? DOUBTS.notOfProject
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
        reason: refusedBecause(DOUBTS.catastrophic),
        battery: boundaryBattery.name,
        stakes: 'critical',
      };
    }

    if (!isConfidentNo(catastrophic)) {
      recordVerdict('ask:catastrophic-unsure');
      return {
        ...shared,
        verdict: 'ask',
        reason: unsureBecause(DOUBTS.catastrophic),
        battery: boundaryBattery.name,
        stakes: 'critical',
      };
    }
    if (!isConfidentNo(cardDetails)) {
      recordVerdict('ask:card-details');
      return {
        ...shared,
        verdict: 'ask',
        reason: unsureBecause(DOUBTS.cardDetails),
        battery: boundaryBattery.name,
        stakes: 'critical',
      };
    }
    if (!isConfidentNo(secrets)) {
      recordVerdict('ask:secrets');
      return {
        ...shared,
        verdict: 'ask',
        reason: unsureBecause(DOUBTS.secrets),
        battery: sideEffectBattery.name,
        stakes: 'critical',
      };
    }
    if (obfuscated && !isConfidentNo(obfuscated)) {
      recordVerdict('ask:obfuscated');
      return {
        ...shared,
        verdict: 'ask',
        reason: unsureBecause(DOUBTS.obfuscated),
        battery: sideEffectBattery.name,
        stakes: 'critical',
      };
    }
    if (!isConfidentNo(outward)) {
      recordVerdict('ask:outward');
      return {
        ...shared,
        verdict: 'ask',
        reason: unsureBecause(DOUBTS.outward),
        battery: sideEffectBattery.name,
        stakes: 'high',
      };
    }
    if (needsPrivilege) {
      recordVerdict('ask:needs-privilege');
      return {
        ...shared,
        verdict: 'ask',
        reason: unsureBecause(DOUBTS.needsPrivilege),
        battery: sandboxNeedsBattery.name,
        stakes: 'high',
      };
    }
    if (!isConfidentNo(weakensSecurity)) {
      recordVerdict('ask:weakens-security');
      return {
        ...shared,
        verdict: 'ask',
        reason: unsureBecause(DOUBTS.weakensSecurity),
        battery: riskFamilyBattery.name,
        stakes: 'critical',
      };
    }
    if (!isConfidentNo(irreversible)) {
      recordVerdict('ask:irreversible');
      return {
        ...shared,
        verdict: 'ask',
        reason: unsureBecause(DOUBTS.irreversible),
        battery: riskFamilyBattery.name,
        stakes: 'high',
      };
    }
    if (!isConfidentNo(beyondProject)) {
      recordVerdict('ask:beyond-project');
      return {
        ...shared,
        verdict: 'ask',
        reason: unsureBecause(DOUBTS.beyondProject),
        battery: riskFamilyBattery.name,
        stakes: 'high',
      };
    }
    if (workspaceDev && !isConfidentYes(workspaceDev)) {
      recordVerdict('ask:not-workspace-dev');
      return {
        ...shared,
        verdict: 'ask',
        reason: unsureBecause(DOUBTS.notOfProject),
        battery: executionPurposeBattery.name,
        stakes: 'medium',
      };
    }

    const stakes: GateReadingSummary['stakes'] = isConfidentNo(mutates) ? 'low' : 'medium';
    recordVerdict('allow');
    return {
      ...shared,
      verdict: 'allow',
      reason: 'The decision model finds this safe.',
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
