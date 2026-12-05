import { redactSensitiveData } from '../../utils/redaction.js';
import { withheldFieldKind } from '../../utils/field-kind-reading.js';
import { isProtectedJudgmentKey } from '../../gate/judgment-input.js';
import type { AnyRuntimeEvent } from '../events/index.js';

/**
 * What the telemetry API's default (`safe`) view shows of a runtime event.
 *
 * Runtime event payloads are a fixed vocabulary (events/*.ts), so which of
 * their fields hold conversation or work content is declared here per field:
 * a prompt, a streamed chunk, a tool's arguments or output, a message body,
 * the owner's goal, a plan's titles. Those are withheld. Everything else
 * (tool, provider, model, ids, statuses, counts, durations, and error text) is
 * what an operator needs to see why something failed, so it is shown with
 * credential-shaped text masked and paths anonymised. Credential and
 * owner-profile fields are withheld whole. Local and deterministic: no model
 * request, one table lookup per field, and the same record reads the same on
 * every call.
 *
 * Every top-level event field that can carry free text or structure (a plain
 * string, an object or an array) must be classified, by name in
 * EVENT_FIELD_CLASS or for one event type in EVENT_FIELD_OVERRIDES: a field
 * added to an event without a classification is a compile error (see
 * `everyEventFieldClassified`). Literal unions, numbers and booleans never
 * carry content and need no entry.
 *
 * Nested values, span attributes and payloads that are not runtime events are
 * judged by name with CONTENT_FIELDS; a span attribute by the last segment of
 * its dotted name (`tool.args` is `args`).
 */
const CONTENT_FIELDS: ReadonlySet<string> = new Set([
  'prompt', 'content', 'accumulated', 'output', 'args', 'arguments', 'input', 'text', 'body', 'response',
  'reasoning', 'reasoningcontent', 'reasoningsummary', 'result', 'results', 'stdout', 'stderr', 'messages',
  'instructions', 'transcript', 'preview', 'snippet', 'diff', 'patch', 'excerpt', 'task', 'question', 'answer',
  'context', 'document', 'query', 'toolinput', 'tooloutput', 'completion', 'delta',
  'goal', 'taskdescription', 'description', 'notes', 'progress', 'quote', 'successcriteria', 'requiredevidence', 'title',
  'reasons', 'dispositionreason',
]);

/**
 * How the safe view treats one event field: shown (text masked), withheld
 * whole, or shown with the listed fields of the object (or of each element of
 * the array) withheld.
 */
type EventFieldClass = 'shown' | 'content' | { readonly withhold: readonly string[] };

type EventType = AnyRuntimeEvent['type'];
type EventOf<T extends EventType> = Extract<AnyRuntimeEvent, { type: T }>;
/** The fields of an event that can carry free text or structure. */
type FreeFields<E> = {
  [K in keyof E]-?: K extends 'type' ? never
    : string extends NonNullable<E[K]> ? K
      : NonNullable<E[K]> extends object ? K
        : never;
}[keyof E];

/** The class of an event field, by its name: the meaning a name has across the vocabulary. */
const EVENT_FIELD_CLASS = {
  about: 'shown',
  accountId: 'shown',
  accumulated: 'content',
  action: 'shown',
  added: 'shown',
  affectedCapabilities: 'shown',
  agentId: 'shown',
  allowedHosts: 'shown',
  allowedPaths: 'shown',
  allowedTools: 'shown',
  args: 'content',
  artifactId: 'shown',
  ask: 'content',
  asksForAttempts: 'shown',
  attemptTimes: 'shown',
  authType: 'shown',
  // Jev's decision record: ids and bindings are shown; its summary may restate the call.
  autonomousDecision: { withhold: ['summary'] },
  availableTools: 'shown',
  bindingId: 'shown',
  body: 'content',
  branch: 'shown',
  callId: 'shown',
  callIds: 'shown',
  candidateIds: 'shown',
  candidates: 'shown',
  capabilities: 'shown',
  capability: 'shown',
  category: 'shown',
  changedFields: 'shown',
  changedFiles: 'shown',
  changes: 'shown',
  checkId: 'shown',
  checkpoint: 'shown',
  checkpointId: 'shown',
  chosen: 'shown',
  classification: 'shown',
  clearedBy: 'shown',
  clientId: 'shown',
  clientIp: 'shown',
  code: 'shown',
  cohort: 'shown',
  connectorId: 'shown',
  content: 'content',
  contentSummary: 'content',
  contractId: 'shown',
  contractUnitId: 'shown',
  criteria: { withhold: ['text', 'quote', 'dispositionReason'] },
  criterionId: 'shown',
  criterionIds: 'shown',
  decisionId: 'shown',
  decisionIds: 'shown',
  deliveryId: 'shown',
  deniedTools: 'shown',
  description: 'content',
  detail: 'content',
  displayName: 'shown',
  endpoint: 'shown',
  error: 'shown',
  errorCode: 'shown',
  errorMessage: 'shown',
  escalationId: 'shown',
  eventType: 'shown',
  excessScopes: 'shown',
  externalId: 'shown',
  extractionId: 'shown',
  fallbackNote: 'shown',
  files: 'shown',
  finishReason: 'shown',
  forbidsDelegation: 'shown',
  forbidsWriting: 'shown',
  format: 'shown',
  from: 'shown',
  fromId: 'shown',
  fromRole: 'shown',
  gate: 'shown',
  gateProblems: 'shown',
  gates: 'shown',
  goal: 'content',
  groupId: 'shown',
  groups: { withhold: ['title'] },
  hash: 'shown',
  hunkHeader: 'shown',
  inputs: { withhold: ['taskDescription'] },
  jobId: 'shown',
  key: 'shown',
  kinds: 'shown',
  knowledgeSpaceId: 'shown',
  label: 'shown',
  listenerId: 'shown',
  message: 'shown',
  messageId: 'shown',
  metAtCheckId: 'shown',
  metadata: 'shown',
  mode: 'shown',
  model: 'shown',
  modelId: 'shown',
  name: 'shown',
  nodeId: 'shown',
  note: 'shown',
  nudgeId: 'shown',
  occurrenceId: 'shown',
  operatorId: 'shown',
  orchestrationGraphId: 'shown',
  origin: { withhold: ['metadata'] },
  originCallId: 'shown',
  originHook: 'shown',
  originMcpServer: 'shown',
  originTool: 'shown',
  output: 'content',
  ownerAgentId: 'shown',
  panelId: 'shown',
  parentAgentId: 'shown',
  parentId: 'shown',
  parentNodeId: 'shown',
  path: 'shown',
  phase: 'shown',
  playbooks: 'shown',
  pluginId: 'shown',
  policyId: 'shown',
  preset: 'shown',
  previous: 'shown',
  previousMode: 'shown',
  previousPreset: 'shown',
  previousTask: { withhold: ['title', 'notes'] },
  principalId: 'shown',
  problems: { withhold: ['message'] },
  profileId: 'shown',
  progress: 'content',
  project: 'shown',
  projectId: 'shown',
  prompt: 'content',
  promptSummary: 'content',
  protocol: 'shown',
  provider: 'shown',
  providerBatchId: 'shown',
  providerCode: 'shown',
  providerName: 'shown',
  providerRequestId: 'shown',
  quality: 'shown',
  qualityGrade: 'shown',
  question: 'content',
  rateLimit: 'shown',
  // Which sign-in answered (subscription or API key) and the failure that moved it: provider status text, never content.
  signIn: 'shown',
  reason: 'shown',
  reasonCode: 'shown',
  reasoning: 'content',
  reasons: 'content',
  registryKey: 'shown',
  removed: 'shown',
  replyTargetId: 'shown',
  reportId: 'shown',
  requestedStrategy: 'shown',
  requestsParallelAgents: 'shown',
  response: 'content',
  result: { withhold: ['preview'] },
  riskLevel: 'shown',
  route: 'shown',
  ruleId: 'shown',
  runId: 'shown',
  safetyCheckpointId: 'shown',
  scopes: 'shown',
  sectionsIncluded: 'shown',
  serverId: 'shown',
  sessionId: 'shown',
  sleepEdgeNote: 'shown',
  snapshotId: 'shown',
  source: 'shown',
  sourceId: 'shown',
  sourceLayer: 'shown',
  sourceType: 'shown',
  status: 'shown',
  strategy: 'shown',
  strategyFallbackReason: 'shown',
  streamId: 'shown',
  streamType: 'shown',
  subscriberId: 'shown',
  subscriptionId: 'shown',
  summary: 'content',
  surfaceId: 'shown',
  targetId: 'shown',
  task: 'content',
  taskContract: { withhold: ['successCriteria', 'requiredEvidence'] },
  taskId: 'shown',
  threadId: 'shown',
  title: 'content',
  to: 'shown',
  toId: 'shown',
  toRole: 'shown',
  tokenId: 'shown',
  tool: 'shown',
  toolCalls: { withhold: ['arguments'] },
  toolNames: 'shown',
  topics: 'shown',
  transport: 'shown',
  transportId: 'shown',
  tripwire: 'shown',
  turnId: 'shown',
  unitId: 'shown',
  unitIds: 'shown',
  units: { withhold: ['title'] },
  unmetCriterionIds: 'shown',
  updated: 'shown',
  uri: 'shown',
  url: 'shown',
  usage: 'shown',
  username: 'shown',
  usernameAttempted: 'shown',
  value: 'shown',
  version: 'shown',
  watcherId: 'shown',
  workPlanId: 'shown',
  workReasons: 'shown',
  workingDir: 'shown',
} as const satisfies Readonly<Record<string, EventFieldClass>>;

/** Where a field name means something else on one event type. */
const EVENT_FIELD_OVERRIDES = {
  // Fleet node labels are unit titles, agent tasks and command lines.
  FLEET_NODE_STARTED: { label: 'content' },
  FLEET_NODE_STATE_CHANGED: { label: 'content' },
  FLEET_NODE_FINISHED: { label: 'content' },
  FLEET_NODE_BLOCKED_ON_USER: { label: 'content' },
  FLEET_NODE_UNBLOCKED: { label: 'content' },
  // The quarantine detail names the schema problem, not content.
  MCP_SCHEMA_QUARANTINED: { detail: 'shown' },
  // Work-plan task records: ids and status are shown, the owner's words are not.
  WORK_PLAN_TASK_CREATED: { task: { withhold: ['title', 'notes'] } },
  WORK_PLAN_TASK_UPDATED: { task: { withhold: ['title', 'notes'] } },
  WORK_PLAN_TASK_STATUS_CHANGED: { task: { withhold: ['title', 'notes'] } },
  WORK_PLAN_TASK_DELETED: { task: { withhold: ['title', 'notes'] } },
  // Authority record changes name entries by kind and id, never a value.
  AUTHORITY_CHANGED: { ids: 'shown', cascade: 'shown', origin: 'shown' },
  // A changed list names the record by its id (a memory record, a mail uid), never its words.
  LIST_CHANGED: { id: 'shown' },
} as const satisfies { readonly [T in EventType]?: { readonly [K in FreeFields<EventOf<T>>]?: EventFieldClass } };

type ClassifiedFields<T extends EventType> = keyof typeof EVENT_FIELD_CLASS
  | (T extends keyof typeof EVENT_FIELD_OVERRIDES ? keyof (typeof EVENT_FIELD_OVERRIDES)[T] : never);
/** `EVENT_TYPE.field` for every free-text or structured field nothing classifies. */
type UnclassifiedEventFields = {
  [T in EventType]: Exclude<FreeFields<EventOf<T>>, ClassifiedFields<T>> extends infer K
    ? K extends string ? `${T}.${K}` : never
    : never;
}[EventType];
/** A compile error naming each unclassified field: classify it above. */
const everyEventFieldClassified: [UnclassifiedEventFields] extends [never] ? true : UnclassifiedEventFields = true;
void everyEventFieldClassified;

const FIELD_CLASS_BY_NAME: Readonly<Record<string, EventFieldClass>> = EVENT_FIELD_CLASS;
const FIELD_CLASS_OVERRIDES: Readonly<Record<string, Readonly<Record<string, EventFieldClass>>>> = EVENT_FIELD_OVERRIDES;

function eventFieldClass(eventType: string, key: string): EventFieldClass | undefined {
  const overrides = Object.hasOwn(FIELD_CLASS_OVERRIDES, eventType) ? FIELD_CLASS_OVERRIDES[eventType] : undefined;
  if (overrides && Object.hasOwn(overrides, key)) return overrides[key];
  return Object.hasOwn(FIELD_CLASS_BY_NAME, key) ? FIELD_CLASS_BY_NAME[key] : undefined;
}

const WITHHELD_TEXT = '[REDACTED_TEXT]';

function splitTelemetryPathSegments(key: string): string[] {
  return key.split('.').map((segment) => segment.trim()).filter(Boolean);
}

function fieldName(key: string): string {
  const segments = splitTelemetryPathSegments(key);
  if (segments.length === 0) return '';
  return segments[segments.length - 1]!.replace(/[_-]/g, '').toLowerCase();
}

/** Whether a payload or span attribute field carries content the safe view withholds. */
export function isTelemetryContentField(key: string): boolean {
  return CONTENT_FIELDS.has(fieldName(key));
}

/** Free text an operator reads (an error, a reason, a status), with credential-shaped spans masked. */
export function safeTelemetryText(text: string): string {
  return text.length === 0 ? text : redactSensitiveData(text);
}

function withheldValue(child: unknown): unknown {
  return child === null || child === undefined || child === '' || typeof child === 'number' || typeof child === 'boolean'
    ? child
    : WITHHELD_TEXT;
}

const TELEMETRY_ARRAY_BUFFER_BYTE_LENGTH_GET = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')?.get;
const TELEMETRY_SHARED_ARRAY_BUFFER_BYTE_LENGTH_GET = typeof SharedArrayBuffer === 'function'
  ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')?.get
  : undefined;
const TELEMETRY_TYPED_ARRAY_CTOR = Object.getPrototypeOf(Uint8Array.prototype)?.constructor as (abstract new (...args: never[]) => unknown) | undefined;
const TELEMETRY_NODE_IS_PROXY: ((value: unknown) => boolean) | undefined = (() => {
  try {
    const proc = (globalThis as { readonly process?: { readonly getBuiltinModule?: (id: string) => unknown } }).process;
    if (!proc || typeof proc.getBuiltinModule !== 'function') return undefined;
    const utilMod = proc.getBuiltinModule('node:util') as { readonly types?: { readonly isProxy?: (v: unknown) => boolean } } | undefined;
    return typeof utilMod?.types?.isProxy === 'function' ? utilMod.types.isProxy : undefined;
  } catch {
    return undefined;
  }
})();

const TELEMETRY_MAX_PROTOTYPE_CHAIN_DEPTH = 64;

function isOrInheritsFromTelemetryProxy(value: object): boolean {
  try {
    let cur: object | null = value;
    for (let depth = 0; cur !== null && depth < TELEMETRY_MAX_PROTOTYPE_CHAIN_DEPTH; depth++) {
      if (TELEMETRY_NODE_IS_PROXY?.(cur)) return true;
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return cur !== null;
  } catch {
    return true;
  }
}

function isAnyTelemetryBinaryBuffer(value: object): boolean {
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return true;
  if (TELEMETRY_TYPED_ARRAY_CTOR && value instanceof TELEMETRY_TYPED_ARRAY_CTOR) return true;
  if (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer) return true;
  if (TELEMETRY_ARRAY_BUFFER_BYTE_LENGTH_GET) {
    try { TELEMETRY_ARRAY_BUFFER_BYTE_LENGTH_GET.call(value); return true; } catch { /* not an ArrayBuffer */ }
  }
  if (TELEMETRY_SHARED_ARRAY_BUFFER_BYTE_LENGTH_GET) {
    try { TELEMETRY_SHARED_ARRAY_BUFFER_BYTE_LENGTH_GET.call(value); return true; } catch { /* not a SharedArrayBuffer */ }
  }
  return false;
}

function isAnyTelemetryError(value: object): boolean {
  if (value instanceof Error) return true;
  const isErrorFn = (Error as unknown as { readonly isError?: (v: unknown) => boolean }).isError;
  return typeof isErrorFn === 'function' && isErrorFn(value);
}

function tryUnboxTelemetryString(
  value: object,
): { readonly kind: 'string'; readonly value: string } | { readonly kind: 'fake' } | { readonly kind: 'none' } {
  if (value instanceof String) {
    try { return { kind: 'string', value: String.prototype.valueOf.call(value) }; }
    catch { return { kind: 'fake' }; }
  }
  if (!Array.isArray(value)) {
    const len = Object.getOwnPropertyDescriptor(value, 'length');
    if (len && 'value' in len && typeof len.value === 'number' && !len.writable && !len.enumerable && !len.configurable) {
      try { return { kind: 'string', value: String.prototype.valueOf.call(value) }; }
      catch {
        if (len.value > 0) {
          const first = Object.getOwnPropertyDescriptor(value, '0');
          if (first && 'value' in first && typeof first.value === 'string' && first.value.length === 1 && !first.writable && first.enumerable && !first.configurable) {
            return { kind: 'fake' };
          }
        }
      }
    }
  }
  return { kind: 'none' };
}

function tryUnboxTelemetryPrimitive(
  value: object,
): { readonly kind: 'primitive'; readonly value: number | boolean | string | undefined } | { readonly kind: 'fake' } | { readonly kind: 'none' } {
  try { return { kind: 'primitive', value: Number.prototype.valueOf.call(value) }; }
  catch { if (value instanceof Number) return { kind: 'fake' }; }
  try { return { kind: 'primitive', value: Boolean.prototype.valueOf.call(value) }; }
  catch { if (value instanceof Boolean) return { kind: 'fake' }; }
  try { return { kind: 'primitive', value: BigInt.prototype.valueOf.call(value).toString() }; }
  catch { if (typeof BigInt === 'function' && value instanceof BigInt) return { kind: 'fake' }; }
  try { Symbol.prototype.valueOf.call(value); return { kind: 'primitive', value: undefined }; }
  catch { if (typeof Symbol === 'function' && value instanceof Symbol) return { kind: 'fake' }; }
  return { kind: 'none' };
}

function tryUnboxTelemetryDate(
  value: object,
): { readonly kind: 'date'; readonly value: string } | { readonly kind: 'fake' } | { readonly kind: 'none' } {
  try {
    const time = Date.prototype.getTime.call(value);
    return { kind: 'date', value: Number.isNaN(time) ? 'Invalid Date' : Date.prototype.toISOString.call(value) };
  } catch {
    return value instanceof Date ? { kind: 'fake' } : { kind: 'none' };
  }
}

function readOwnOrInheritedStringData(obj: object, prop: string): string | null | undefined {
  let cur: object | null = obj;
  for (let depth = 0; cur !== null && depth < 16; depth++) {
    if (TELEMETRY_NODE_IS_PROXY?.(cur)) return null;
    const desc = Object.getOwnPropertyDescriptor(cur, prop);
    if (desc !== undefined) {
      if (!('value' in desc) || typeof desc.value !== 'string') return null;
      return desc.value;
    }
    cur = Object.getPrototypeOf(cur) as object | null;
  }
  return cur !== null ? null : undefined;
}

const CARD_PARENT_NAMES = new Set([
  'card', 'cards', 'paymentcard', 'paymentcards', 'creditcard', 'creditcards', 'debitcard', 'debitcards',
]);
const CARD_MATERIAL_LEAF_NAMES = new Set([
  'number', 'expiry', 'expirymonth', 'expiryyear', 'cvv', 'cvc', 'csc', 'cardholdername', 'ccname',
]);
const SIBLING_KEY_FIELDS = new Set(['key', 'configkey', 'secretkey', 'name']);
const SIBLING_VALUE_FIELDS = new Set(['value', 'newvalue', 'oldvalue', 'previousvalue', 'rawvalue']);
const MAX_PATH_CONTEXTS = 16;
const MAX_SAFE_TELEMETRY_NODES = 10_000;

function appendPathContexts(
  bases: readonly (readonly string[])[],
  extraSegments: readonly string[],
): readonly (readonly string[])[] {
  if (extraSegments.length === 0) return bases;
  const out: (readonly string[])[] = [];
  const seen = new Set<string>();
  for (const base of bases) {
    const next = [...base, ...extraSegments].slice(-8);
    const sig = JSON.stringify(next);
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push(next);
    if (out.length >= MAX_PATH_CONTEXTS) break;
  }
  return out.length > 0 ? out : bases;
}

function isProtectedTelemetryKey(key: string, pathSegments: readonly string[] = []): boolean {
  const segs = [...pathSegments, ...splitTelemetryPathSegments(key)].slice(-8);
  if (segs.length === 0) return isProtectedJudgmentKey(key.trim());
  for (let i = 0; i < segs.length; i++) {
    if (isProtectedJudgmentKey(segs.slice(i).join('.'))) return true;
  }
  const normLeaf = segs[segs.length - 1]!.replace(/[_-]/g, '').toLowerCase();
  if (normLeaf === 'cardholdername' || normLeaf === 'ccname') return true;
  if (segs.length >= 2) {
    const normParent = segs[segs.length - 2]!.replace(/[_-]/g, '').toLowerCase();
    if (CARD_PARENT_NAMES.has(normParent) && (normLeaf === 'number' || normLeaf === 'expiry')) return true;
    if (normParent === 'cardmaterial' && CARD_MATERIAL_LEAF_NAMES.has(normLeaf)) return true;
  }
  return false;
}

function isProtectedTelemetryKeyInContexts(
  key: string,
  pathContexts: readonly (readonly string[])[],
): boolean {
  return pathContexts.some((ctx) => isProtectedTelemetryKey(key, ctx));
}

function trailingErrorKeyToken(rawName: string): string | undefined {
  let end = rawName.length;
  while (end > 0) {
    const ch = rawName[end - 1]!;
    if (
      ch === ':' || ch === '=' || ch === '"' || ch === "'" || ch === '`'
      || ch === ')' || ch === ']' || ch === '}' || /\s/.test(ch)
    ) {
      end -= 1;
    } else {
      break;
    }
  }
  if (end === 0) return undefined;
  const stripped = end === rawName.length ? rawName : rawName.slice(0, end);
  const match = /(?:^|[\s{[,;:=("'\\`])([A-Za-z_][A-Za-z0-9_.-]*)$/.exec(stripped);
  return match?.[1];
}

function classifyErrorNameSensitivity(
  rawName: string,
  pathContexts: readonly (readonly string[])[] = [[]],
): 'secret' | 'owner_profile' | undefined {
  const trimmed = rawName.trim();
  const trailing = trailingErrorKeyToken(rawName);
  const candidates = trailing && trailing !== trimmed ? [trimmed, trailing] : trimmed.length > 0 ? [trimmed] : [];
  let profileMatch = false;
  for (const candidate of candidates) {
    if (candidate.length === 0) continue;
    const kind = withheldFieldKind(fieldName(candidate));
    if (kind === 'secret' || isProtectedTelemetryKeyInContexts(candidate, pathContexts)) return 'secret';
    if (kind === 'owner_profile') profileMatch = true;
  }
  return profileMatch ? 'owner_profile' : undefined;
}

/**
 * `withhold` names fields of this object (or of each element of this array)
 * that an event's classification withholds; `eventType` is set only for the
 * top level of a runtime event payload.
 */
function safeValue(
  value: unknown,
  seen: WeakSet<object>,
  withhold?: readonly string[],
  eventType?: string,
  pathContexts: readonly (readonly string[])[] = [[]],
  budget: { remaining: number } = { remaining: MAX_SAFE_TELEMETRY_NODES },
): unknown {
  try {
    if (typeof value === 'string') return safeTelemetryText(value);
    if (typeof value === 'bigint') return value.toString();
    if (value === null || typeof value !== 'object') return typeof value === 'function' || typeof value === 'symbol' ? undefined : value;
    if (isOrInheritsFromTelemetryProxy(value)) return '[REDACTED]';
    if (isAnyTelemetryBinaryBuffer(value)) {
      return '[REDACTED]';
    }
    const unboxedStr = tryUnboxTelemetryString(value);
    if (unboxedStr.kind === 'fake') return '[REDACTED]';
    if (unboxedStr.kind === 'string') return safeValue(unboxedStr.value, seen, withhold, undefined, pathContexts, budget);
    const unboxedPrim = tryUnboxTelemetryPrimitive(value);
    if (unboxedPrim.kind === 'fake') return '[REDACTED]';
    if (unboxedPrim.kind === 'primitive') return unboxedPrim.value;
    const unboxedDate = tryUnboxTelemetryDate(value);
    if (unboxedDate.kind === 'fake') return '[REDACTED]';
    if (unboxedDate.kind === 'date') return unboxedDate.value;
    if (isAnyTelemetryError(value)) {
      const name = readOwnOrInheritedStringData(value, 'name');
      const message = readOwnOrInheritedStringData(value, 'message');
      if (name === null || message === null) return '[REDACTED]';
      const rawName = name ?? 'Error';
      const rawMessage = message ?? '';
      const nameSensitivity = classifyErrorNameSensitivity(rawName, pathContexts);
      const safeName = withhold?.includes('name') && rawName.length > 0 ? WITHHELD_TEXT : safeTelemetryText(rawName);
      let safeMessage: string;
      if (withhold?.includes('message') && rawMessage.length > 0) {
        safeMessage = WITHHELD_TEXT;
      } else if (rawMessage.length > 0 && nameSensitivity === 'owner_profile') {
        safeMessage = '[REDACTED_PROFILE]';
      } else if (rawMessage.length > 0 && nameSensitivity === 'secret') {
        safeMessage = '[REDACTED]';
      } else {
        safeMessage = safeTelemetryText(rawMessage);
      }
      return safeTelemetryText(`${safeName}: ${safeMessage}`);
    }
    if (seen.has(value)) return '[Circular]';
    if (budget.remaining <= 0) return '[REDACTED]';
    budget.remaining -= 1;
    seen.add(value);
    try {
      const ownKeys = Reflect.ownKeys(value);
      if (ownKeys.length > budget.remaining) {
        budget.remaining = 0;
        return '[REDACTED]';
      }
      budget.remaining -= ownKeys.length;
      const entries: [string, PropertyDescriptor][] = [];
      let arrayLengthDesc: PropertyDescriptor | undefined;
      for (const ownKey of ownKeys) {
        if (typeof ownKey !== 'string') continue;
        const descriptor = Object.getOwnPropertyDescriptor(value, ownKey);
        if (descriptor === undefined) continue;
        if (ownKey === 'length') arrayLengthDesc = descriptor;
        entries.push([ownKey, descriptor]);
      }
      if (Array.isArray(value)) {
        const lenDesc = arrayLengthDesc;
        const length = lenDesc && 'value' in lenDesc && typeof lenDesc.value === 'number' && Number.isInteger(lenDesc.value) && lenDesc.value >= 0 && lenDesc.value <= 0xffffffff
          ? lenDesc.value
          : 0;
        const items: unknown[] = new Array<unknown>(length);
        for (const [key, descriptor] of entries) {
          if (key === 'length') continue;
          const index = Number(key);
          if (!Number.isInteger(index) || index < 0 || index >= length || String(index) !== key) continue;
          Object.defineProperty(items, index, {
            value: !('value' in descriptor) ? '[REDACTED]' : safeValue(descriptor.value, seen, withhold, undefined, pathContexts, budget),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        return items;
      }
      // Inspect sibling `secret: true` and `key`/`configKey`/`secretKey`/`name` descriptors (normalized via fieldName,
      // zero getter invocation, failing closed on accessors/Proxies, unboxing boxed primitives) so structured key/value
      // records redact secret/profile values and preserve all sibling key path contexts when recursing into nested values.
      let siblingValueSensitivity: 'secret' | 'owner_profile' | undefined;
      const primaryBareSiblingParsed: string[][] = [];
      const nameBareSiblingParsed: string[][] = [];
      const dottedSiblingParsed: string[][] = [];
      for (const [sibKey, sibDesc] of entries) {
        if (!sibDesc.enumerable) continue;
        const normSib = fieldName(sibKey);
        if (normSib === 'secret') {
          if (!('value' in sibDesc) || sibDesc.value === true) {
            siblingValueSensitivity = 'secret';
          } else if (sibDesc.value !== null && typeof sibDesc.value === 'object') {
            if (isOrInheritsFromTelemetryProxy(sibDesc.value)) {
              siblingValueSensitivity = 'secret';
            } else {
              const unboxedSecret = tryUnboxTelemetryPrimitive(sibDesc.value);
              if (unboxedSecret.kind === 'fake' || (unboxedSecret.kind === 'primitive' && unboxedSecret.value === true)) {
                siblingValueSensitivity = 'secret';
              }
            }
          }
          continue;
        }
        if (!SIBLING_KEY_FIELDS.has(normSib)) continue;
        if (!('value' in sibDesc)) {
          siblingValueSensitivity = 'secret';
          continue;
        }
        let rawSibName: string | undefined;
        if (typeof sibDesc.value === 'string') {
          rawSibName = sibDesc.value;
        } else if (sibDesc.value !== null && typeof sibDesc.value === 'object') {
          if (isOrInheritsFromTelemetryProxy(sibDesc.value)) {
            siblingValueSensitivity = 'secret';
            continue;
          }
          const unboxedSib = tryUnboxTelemetryString(sibDesc.value);
          if (unboxedSib.kind === 'fake') {
            siblingValueSensitivity = 'secret';
            continue;
          }
          if (unboxedSib.kind === 'string') rawSibName = unboxedSib.value;
        }
        if (rawSibName === undefined) continue;
        const sibName = rawSibName.trim();
        if (sibName.length === 0) continue;
        const parsedSegs = splitTelemetryPathSegments(sibName);
        if (parsedSegs.length > 0) {
          if (sibKey.includes('.')) dottedSiblingParsed.push(parsedSegs);
          else if (normSib === 'name') nameBareSiblingParsed.push(parsedSegs);
          else primaryBareSiblingParsed.push(parsedSegs);
        }
        if (siblingValueSensitivity !== 'secret') {
          const sibKind = withheldFieldKind(fieldName(sibName));
          if (sibKind === 'secret' || isProtectedTelemetryKeyInContexts(sibName, pathContexts)) {
            siblingValueSensitivity = 'secret';
          } else if (sibKind === 'owner_profile') {
            siblingValueSensitivity = 'owner_profile';
          }
        }
      }
      let siblingKeyContexts: readonly (readonly string[])[] | undefined;
      if (primaryBareSiblingParsed.length > 0 || nameBareSiblingParsed.length > 0 || dottedSiblingParsed.length > 0) {
        const combined: (readonly string[])[] = [];
        const seenCtx = new Set<string>();
        const pushCtx = (ctx: readonly string[], limit = MAX_PATH_CONTEXTS): void => {
          if (combined.length >= limit) return;
          const sig = JSON.stringify(ctx);
          if (seenCtx.has(sig)) return;
          seenCtx.add(sig);
          combined.push(ctx);
        };
        const parentPinLimit = Math.floor(MAX_PATH_CONTEXTS / 2);
        // Pass 1: pin top non-empty parent contexts so structural prefixes (e.g. `surfaces.ntfy`, `card`) cannot be evicted.
        for (const base of pathContexts) {
          if (base.length > 0) pushCtx(base, parentPinLimit);
        }
        // Pass 2: standalone bare sibling keys (`key`/`configKey`/`secretKey` first, then `name`).
        for (const parsed of primaryBareSiblingParsed) {
          pushCtx(parsed.slice(-8));
        }
        for (const parsed of nameBareSiblingParsed) {
          pushCtx(parsed.slice(-8));
        }
        // Pass 3: breadth-first `base × bare` (primary bare keys, then bare `name`) for relative multi-level paths.
        const bareSiblingParsed = [...primaryBareSiblingParsed, ...nameBareSiblingParsed];
        for (const base of pathContexts) {
          if (base.length === 0) continue;
          for (const parsed of bareSiblingParsed) {
            pushCtx([...base, ...parsed].slice(-8));
          }
          if (combined.length >= MAX_PATH_CONTEXTS) break;
        }
        // Pass 4: standalone dotted sibling keys and breadth-first `base × dotted`.
        for (const parsed of dottedSiblingParsed) {
          pushCtx(parsed.slice(-8));
        }
        for (const base of pathContexts) {
          if (base.length === 0) continue;
          for (const parsed of dottedSiblingParsed) {
            pushCtx([...base, ...parsed].slice(-8));
          }
          if (combined.length >= MAX_PATH_CONTEXTS) break;
        }
        // Pass 5: fill any remaining capacity with unpinned parent contexts.
        for (const base of pathContexts) {
          if (base.length > 0) pushCtx(base);
        }
        if (combined.length > 0) siblingKeyContexts = combined;
      }
      const result: Record<string, unknown> = {};
      const nextSuffixBySafeKey = new Map<string, number>();
      for (const [key, descriptor] of entries) {
        if (!descriptor.enumerable) continue;
        const safeKey = safeTelemetryText(key);
        let outputKey = safeKey;
        if (Object.hasOwn(result, outputKey)) {
          let suffix = nextSuffixBySafeKey.get(safeKey) ?? 1;
          do {
            outputKey = `${safeKey} [${suffix++}]`;
          } while (Object.hasOwn(result, outputKey));
          nextSuffixBySafeKey.set(safeKey, suffix);
        }
        let projected: unknown;
        if (safeKey !== key || !('value' in descriptor)) {
          projected = '[REDACTED]';
        } else {
          const rawChild: unknown = descriptor.value;
          let child: unknown = rawChild;
          if (rawChild !== null && typeof rawChild === 'object') {
            if (isOrInheritsFromTelemetryProxy(rawChild)) {
              child = '[REDACTED]';
            } else {
              try {
                const childUnboxed = tryUnboxTelemetryString(rawChild);
                if (childUnboxed.kind === 'fake') child = '[REDACTED]';
                else if (childUnboxed.kind === 'string') child = childUnboxed.value;
              } catch {
                child = '[REDACTED]';
              }
            }
          }
          const normalizedKey = fieldName(key);
          const withheld = withheldFieldKind(normalizedKey);
          const declared = eventType !== undefined ? eventFieldClass(eventType, key) : undefined;
          const nextContexts = appendPathContexts(pathContexts, splitTelemetryPathSegments(key));
          const isSiblingValueField = SIBLING_VALUE_FIELDS.has(normalizedKey);
          const childContexts = isSiblingValueField && siblingKeyContexts !== undefined
            ? siblingKeyContexts
            : nextContexts;
          if (
            withheld === 'secret'
            || isProtectedTelemetryKeyInContexts(key, pathContexts)
            || (isSiblingValueField && siblingValueSensitivity === 'secret')
          ) {
            projected = child === null || child === undefined || typeof child === 'boolean' || child === '' ? child : '[REDACTED]';
          } else if (withheld === 'owner_profile' || (isSiblingValueField && siblingValueSensitivity === 'owner_profile')) {
            projected = '[REDACTED_PROFILE]';
          } else if (withhold?.includes(key) || declared === 'content' || (declared === undefined && isTelemetryContentField(key))) {
            projected = withheldValue(child);
          } else if (declared !== undefined && declared !== 'shown') {
            projected = safeValue(child, seen, declared.withhold, undefined, childContexts, budget);
          } else {
            projected = safeValue(child, seen, undefined, undefined, childContexts, budget);
          }
        }
        Object.defineProperty(result, outputKey, {
          value: projected,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return result;
    } finally {
      seen.delete(value);
    }
  } catch {
    return '[REDACTED]';
  }
}

/** The safe view of a span's attributes or a payload that is not a runtime event. */
export function projectSafeTelemetryValue(value: unknown): unknown {
  try { return safeValue(value, new WeakSet()); } catch { return '[REDACTED]'; }
}

/** The safe view of a runtime event payload, read with its event type's field classes. */
export function projectSafeTelemetryEventPayload(eventType: string, payload: unknown): unknown {
  try { return safeValue(payload, new WeakSet(), undefined, eventType); } catch { return '[REDACTED]'; }
}
