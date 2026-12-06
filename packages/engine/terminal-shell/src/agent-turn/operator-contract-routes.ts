/**
 * operator-contract-routes.ts, one place that turns an operator method id into
 * the HTTP request that reaches the daemon.
 *
 * The daemon's operator contract already carries, per method, the verb and the
 * path template it is served on (`method.http.method` / `method.http.path`).
 * Anything in this product that needs to CALL a method reads it from there.
 *
 * Why this module exists rather than a table per caller: a hand-written table
 * is a copy of the contract that nothing re-checks. The path moves in the
 * daemon, the contract moves with it, and the copy keeps pointing at a route
 * that now 404s, which reads to an operator as a broken feature rather than as
 * a stale binding. Deriving means the two cannot disagree, and the drift test
 * beside this module pins the ids so a method that DISAPPEARS from the contract
 * fails loudly instead of resolving to nothing at runtime.
 *
 * `substituteOperatorPath` consumes the parameters it fills, so what remains in
 * the payload is exactly the body (or the query string, for a read), the same
 * split every caller needs and none of them should re-derive.
 */

import { getOperatorContract } from '@goodvibes/engine/platform/contracts';
import { builtinGatewayCapabilityMethodDescriptors } from '@goodvibes/engine/platform/platform/capabilities';

export type JsonRecord = Record<string, unknown>;

/** The subset of a contract method entry this module reads. */
export interface OperatorContractMethodEntry {
  readonly id: string;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly category?: string | undefined;
  readonly access?: string | undefined;
  readonly scopes?: readonly string[] | undefined;
  readonly http?: {
    readonly method?: string | undefined;
    readonly path?: string | undefined;
  } | undefined;
  readonly inputSchema?: Record<string, unknown> | undefined;
  readonly invokable?: boolean | undefined;
  /** Only the owner's own credential makes it (the catalog's `ownerOnly`). */
  readonly ownerOnly?: boolean | undefined;
  /** A model's call of it is refused, whoever it acts for (the catalog's `modelRefused`). */
  readonly modelRefused?: boolean | undefined;
  /** The call cannot be undone: the owner decides a model's call (the catalog's `irreversible`). */
  readonly irreversible?: boolean | undefined;
  /** The call changes what a running contract requires: the owner decides a model's call (`changesContract`). */
  readonly changesContract?: boolean | undefined;
  /** Input paths of the recipients the call sends to as the owner (`recipients`). */
  readonly recipients?: readonly string[] | undefined;
}

/** A method's HTTP binding, exactly as the contract states it. */
export interface OperatorHttpBinding {
  readonly methodId: string;
  /** Upper-cased verb: GET, POST, DELETE, … */
  readonly httpMethod: string;
  /** Path template with `{name}` placeholders, un-substituted. */
  readonly pathTemplate: string;
}

/** A request prepared for the wire: verb, substituted path, remaining payload. */
export interface PreparedOperatorRequest {
  readonly methodId: string;
  readonly httpMethod: string;
  /** Path with every `{name}` filled in and URL-encoded. */
  readonly path: string;
  /** What was left after the path parameters were consumed. */
  readonly payload: JsonRecord;
}

export const READ_ONLY_HTTP_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

let methodIndex: Map<string, OperatorContractMethodEntry> | null = null;
let lowerCaseIndex: Map<string, OperatorContractMethodEntry> | null = null;

function buildMethodIndex(): Map<string, OperatorContractMethodEntry> {
  const contract = getOperatorContract();
  const methods = Array.isArray(contract.operator?.methods)
    ? (contract.operator.methods as OperatorContractMethodEntry[])
    : [];
  const index = new Map<string, OperatorContractMethodEntry>();
  for (const method of methods) {
    if (typeof method?.id === 'string' && method.id) index.set(method.id, method);
  }
  // The two capability methods are declared by this program's own platform; a generated contract older than
  // them still reaches them (capabilities.find, capabilities.run).
  // Their schemas share the recursive JSON-value schema, so only the plain facts a caller reads are kept here.
  for (const method of builtinGatewayCapabilityMethodDescriptors) {
    if (index.has(method.id)) continue;
    index.set(method.id, {
      id: method.id, title: method.title, description: method.description, category: method.category, access: method.access,
      scopes: [...method.scopes], invokable: method.invokable ?? true,
      ...(method.ownerOnly ? { ownerOnly: true } : {}), ...(method.modelRefused ? { modelRefused: true } : {}),
      ...(method.irreversible ? { irreversible: true } : {}), ...(method.changesContract ? { changesContract: true } : {}),
    });
  }
  return index;
}

function operatorMethodIndex(): Map<string, OperatorContractMethodEntry> {
  methodIndex ??= buildMethodIndex();
  return methodIndex;
}

/** Every method the contract publishes, by id. Read-only view; callers filter it. */
export function operatorContractMethods(): readonly OperatorContractMethodEntry[] {
  return [...operatorMethodIndex().values()];
}

let ownerOnlyIds: readonly string[] | null = null;

/** The ids of the methods a model never calls (the contract's `modelRefused`). Built once. */
export function ownerOnlyOperatorMethodIds(): readonly string[] {
  ownerOnlyIds ??= Object.freeze(operatorContractMethods().filter((method) => method.modelRefused === true).map((method) => method.id));
  return ownerOnlyIds;
}

/** What the owner decides among a tool's calls that name operator methods (ToolDefinition.ownerDecisions). */
export interface OperatorOwnerDecisions {
  readonly field: string;
  readonly irreversible: readonly string[];
  readonly contractChanges: readonly string[];
  readonly recipients?: Readonly<Record<string, readonly string[]>> | undefined;
}

/**
 * The owner's decisions among the methods a tool names by `field`, read from
 * the contract's `irreversible`, `changesContract` and `recipients`. With
 * `inputPath`, each sending method's recipient paths are given under it (the
 * method tool carries the method's input in `input`); without it none are.
 * `ids` limits the methods to the ones the tool can name.
 */
export function operatorOwnerDecisions(field: string, inputPath?: string, ids?: readonly string[]): OperatorOwnerDecisions {
  const allowed = ids === undefined ? undefined : new Set(ids);
  const methods = operatorContractMethods().filter((method) => allowed === undefined || allowed.has(method.id));
  const recipients: Record<string, readonly string[]> = {};
  if (inputPath !== undefined) {
    for (const method of methods) {
      if (method.recipients && method.recipients.length > 0) recipients[method.id] = method.recipients.map((path) => `${inputPath}.${path}`);
    }
  }
  return Object.freeze({
    field,
    irreversible: Object.freeze(methods.filter((method) => method.irreversible === true).map((method) => method.id)),
    contractChanges: Object.freeze(methods.filter((method) => method.changesContract === true).map((method) => method.id)),
    ...(inputPath === undefined ? {} : { recipients: Object.freeze(recipients) }),
  });
}

/** The contract entry for a method id, or null when the contract has no such id. */
export function findOperatorContractMethod(methodId: string): OperatorContractMethodEntry | null {
  return operatorMethodIndex().get(methodId) ?? null;
}

/**
 * The contract entry a model-supplied id names: the exact id, else the one id
 * that matches ignoring case. Both are lookups in indexes built once (the
 * contract is a build artifact and does not change while the process runs).
 */
export function resolveOperatorContractMethod(methodId: string): OperatorContractMethodEntry | null {
  const exact = findOperatorContractMethod(methodId);
  if (exact) return exact;
  if (!lowerCaseIndex) {
    lowerCaseIndex = new Map();
    for (const [id, method] of operatorMethodIndex()) {
      const key = id.toLowerCase();
      if (!lowerCaseIndex.has(key)) lowerCaseIndex.set(key, method);
    }
  }
  return lowerCaseIndex.get(methodId.toLowerCase()) ?? null;
}

/** A method's HTTP binding, or null when the id is unknown or has no HTTP route. */
export function findOperatorHttpBinding(methodId: string): OperatorHttpBinding | null {
  const method = findOperatorContractMethod(methodId);
  const httpMethod = method?.http?.method?.toUpperCase();
  const pathTemplate = method?.http?.path;
  if (!httpMethod || !pathTemplate) return null;
  return { methodId, httpMethod, pathTemplate };
}

/**
 * A method's HTTP binding, or a thrown error naming the id.
 *
 * Used where the id is a compile-time constant of this product: reaching the
 * throw means the contract this build was compiled against no longer serves a
 * method this build calls, which is a build-time mistake wearing a runtime
 * costume and should be loud.
 */
export function requireOperatorHttpBinding(methodId: string): OperatorHttpBinding {
  const binding = findOperatorHttpBinding(methodId);
  if (!binding) {
    throw new Error(`operator method '${methodId}' has no HTTP binding in the operator contract.`);
  }
  return binding;
}

/**
 * A path parameter of `.`, `..` or nothing is collapsed or dropped by URL parsing even when
 * percent-encoded as a whole, so the request would reach another route than the declared one.
 */
export function assertSafeOperatorPathValue(value: string, name: string): void {
  if (value === '' || value === '.' || value === '..') {
    throw new Error(`operator path parameter '${name}' must be a real identifier, not '${value}'.`);
  }
}

function encodePathValue(value: unknown, name: string): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    assertSafeOperatorPathValue(String(value), name);
    return encodeURIComponent(String(value));
  }
  throw new Error(`operator method path parameter '${name}' must be a string, number, or boolean.`);
}

/**
 * Fill a path template from a payload, REMOVING each parameter it consumes.
 *
 * Mutates `payload` deliberately: what is left over is the body (or the query
 * string), and a path parameter echoed into the body as well is how a daemon
 * ends up rejecting a request for an unexpected property.
 */
export function substituteOperatorPath(pathTemplate: string, payload: JsonRecord): string {
  let path = pathTemplate.replace(/\{([^}]+)\}/g, (_match, rawName: string) => {
    const name = rawName.trim();
    if (!Object.hasOwn(payload, name)) throw new Error(`operator method path parameter '${name}' is required.`);
    const encoded = encodePathValue(payload[name], name);
    delete payload[name];
    return encoded;
  });
  path = path.replace(/:([A-Za-z][A-Za-z0-9_]*)/g, (match, name: string) => {
    if (!Object.hasOwn(payload, name)) return match;
    const encoded = encodePathValue(payload[name], name);
    delete payload[name];
    return encoded;
  });
  return path;
}

/** Append the leftover payload as a query string. For read verbs. */
export function appendOperatorQuery(path: string, payload: JsonRecord): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(payload)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      query.set(key, String(value));
    } else {
      query.set(key, JSON.stringify(value));
    }
  }
  const queryString = query.toString();
  if (!queryString) return path;
  return `${path}${path.includes('?') ? '&' : '?'}${queryString}`;
}

/**
 * Prepare a request for a method id and an input object.
 *
 * The input is copied before path substitution, so a caller's object is never
 * mutated by having its ids removed.
 */
export function prepareOperatorRequest(methodId: string, input: unknown): PreparedOperatorRequest {
  const binding = requireOperatorHttpBinding(methodId);
  const payload: JsonRecord = input && typeof input === 'object' && !Array.isArray(input)
    ? { ...(input as JsonRecord) }
    : {};
  const path = substituteOperatorPath(binding.pathTemplate, payload);
  return { methodId, httpMethod: binding.httpMethod, path, payload };
}

/**
 * True when calling the method only reads. The contract's scopes are its closed
 * authorization grammar and decide first (`knowledge.ask` is a read-scoped
 * POST); the HTTP verb decides only for a method that declares no scopes.
 */
export function operatorMethodIsReadOnly(method: OperatorContractMethodEntry, input?: unknown): boolean {
  // The screenshot route writes the file when the caller names a destination;
  // its default owned observation artifact is an ordinary read.
  if (method.id === 'browser.screenshot' && input && typeof input === 'object' && !Array.isArray(input)
    && typeof (input as JsonRecord).path === 'string' && ((input as JsonRecord).path as string).trim()) return false;
  const scopes = method.scopes ?? [], httpMethod = method.http?.method?.toUpperCase();
  return scopes.length > 0 ? scopes.every(scope => scope.startsWith('read:')) : httpMethod !== undefined && READ_ONLY_HTTP_METHODS.has(httpMethod);
}

/**
 * The full request path for a prepared request, query string included for a
 * read verb, untouched for a write.
 */
export function operatorRequestPath(request: PreparedOperatorRequest): string {
  return READ_ONLY_HTTP_METHODS.has(request.httpMethod)
    ? appendOperatorQuery(request.path, request.payload)
    : request.path;
}
