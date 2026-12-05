import type { JsonValue, OperatorMethodInput, OperatorMethodOutput } from '@goodvibes/engine/contracts';
import { readFeatureRestartStatus, type FeatureRestartStatus } from '../feature-restart-status';
import type { AppliedAnswer } from '../owner-approval';
import type { CostAttributionGetInput, CostAttributionGetResult } from '../contract-bridge-types';
import {
  asRecord,
  invokeGatewayMethod,
  invokeOperator,
  requestJson,
  scopedPlatform,
} from './transport';

/**
 * One undelivered daemon receipt, served by control.status only when called with a
 * `receipts` mode. The daemon pre-renders the human line (a crash restart, a
 * self-update, a migration) in `text`; the webui renders it verbatim as a one-line
 * dismissible notice. `at` is the epoch-ms the event happened; `id` is the dedupe key.
 */
export type DaemonReceipt = NonNullable<OperatorMethodOutput<'control.status'>['receipts']>[number];

// ─── Config and credentials ──────────────────────────────────────────────────

/** config.set's and config.reset's outcome: where the value landed (`persistedTo`), its tier, and whether the daemon owns the key. */
export type ConfigSetOutcome = AppliedAnswer<OperatorMethodOutput<'config.set'>>;
/** config.setMany's outcome: the configuration revision and, per key, what the host now holds and where. */
export type ConfigSetManyOutcome = AppliedAnswer<OperatorMethodOutput<'config.setMany'>>;
/** Where credentials.set put the credential, never the value. */
export type CredentialSetOutcome = OperatorMethodOutput<'credentials.set'>;

/** Whether a value survives JSON as it is: no function, symbol, class instance, NaN or Infinity silently changed on the way. */
function isJsonValue(value: unknown, depth = 0): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || depth > 64) return false;
  if (Array.isArray(value)) return value.every((entry) => isJsonValue(entry, depth + 1));
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  // An undefined field is left out of the JSON, as the daemon reads it.
  return Object.values(value).every((entry) => entry === undefined || isJsonValue(entry, depth + 1));
}

/** The config.set value: one JSON cannot carry as it is is refused before anything is sent. */
function configSetValue(key: string, value: unknown): JsonValue {
  if (isJsonValue(value)) return value;
  throw new Error(`The value for ${key} is not plain JSON (text, numbers, true/false, null, and lists or objects of those), so nothing was written. Enter it again.`);
}

export const controlClient = {
  // A plain status read is receipt-NEUTRAL (never consumes). Once per
  // daemon connect, not per poll, pass { receipts: 'peek' } to receive
  // undelivered update/crash/migration receipts without marking them, then
  // { receipts: 'ack', ids } for the ones shown.
  status: (input?: { receipts?: 'peek' | 'ack'; ids?: string }) => scopedPlatform.operator.invoke('control.status', input ?? {}),
  snapshot: () => scopedPlatform.operator.invoke('control.snapshot', {}),
  // methodInfo: a read-only capability probe. The method being checked can be any
  // string, including one this daemon build has never heard of: an unregistered id
  // answers 404 rather than pretending. Callers use it to decide whether to offer a
  // capability rather than rendering it and letting it fail.
  methodInfo: (methodId: string) => invokeOperator('control.methods.get', { methodId }),
};

export const accountsClient = {
  snapshot: () => scopedPlatform.operator.invoke('accounts.snapshot', {}),
};

export const providersClient = {
  list: () => scopedPlatform.operator.invoke('providers.list', {}),
  get: (providerId: string) => scopedPlatform.operator.invoke('providers.get', { providerId }),
  usage: (providerId: string) => scopedPlatform.operator.invoke('providers.usage.get', { providerId }),
};

export const credentialsClient = {
  // Cross-surface secret-free credential status. The browser reaches the shared
  // store only over the daemon. Status only, never bytes.
  get: () => invokeOperator('credentials.get'),
  // Writes a credential into the daemon's own secret store and leaves a
  // reference in config. ws-only (no REST binding), so it goes through the
  // generic invoke endpoint. The response never contains the value.
  set: (input: OperatorMethodInput<'credentials.set'>): Promise<CredentialSetOutcome> =>
    invokeGatewayMethod('credentials.set', input),
};

// config.*, REST-routed through EXTRA_METHOD_ROUTES.
// get() returns the daemon's FULL config tree unredacted (configManager.
// getAll(), verified against system-routes.ts). Two consumers: the voice
// surface reads the SHARED tts.provider/tts.voice defaults so the browser
// speaks in the same voice as the TUI and agent; the model/config
// workspace browses the same snapshot, callers there MUST run it through
// src/lib/config-redaction.ts before rendering, never display it raw.
// set() writes one key and reports where it landed (persistedTo, tier,
// daemonOwned); setMany() writes settings that belong together as one update,
// so a refusal leaves none of them half-applied.
export const configClient = {
  get: () => invokeOperator('config.get'),
  set: async (key: string, value: unknown): Promise<ConfigSetOutcome> =>
    invokeOperator('config.set', { key, value: configSetValue(key, value) }),
  setMany: async (entries: readonly (readonly [string, unknown])[]): Promise<ConfigSetManyOutcome> =>
    invokeOperator('config.setMany', { entries: entries.map(([key, value]) => ({ key, value: configSetValue(key, value) })) }),
  // Removes the key's explicit value so it reads as its default again; the
  // outcome reports the value the daemon now holds and the file it came from.
  reset: (key: string): Promise<ConfigSetOutcome> => invokeOperator('config.reset', { key }),
};

// flags.status: restart-gated features whose saved setting the running
// daemon has not applied yet (config.get carries saved values only).
// ws-only verb, so it goes through the generic invoke endpoint.
export const flagsClient = {
  status: async (): Promise<FeatureRestartStatus> =>
    readFeatureRestartStatus(await requestJson('/api/control-plane/methods/flags.status/invoke', { method: 'POST', body: { body: {} } })),
};

// Restarts the daemon's managed service so saved startup settings apply.
// Service management being off is a thrown error. A restart the service
// manager could not carry out comes back as a status whose actionError names
// why (a failed systemctl or launchctl call, no unit installed for a daemon run
// by hand, a manually run service asked to restart itself): that is thrown
// too, so a refusal never reads as a restart. The answer is the daemon's own
// sentence about what happens next, when it gives one.
export const servicesClient = {
  restart: async (): Promise<{ readonly accepted: string | null }> => {
    const status = asRecord(await invokeOperator('services.restart', {}));
    if (typeof status.actionError === 'string' && status.actionError.trim()) throw new Error(status.actionError);
    return { accepted: typeof status.accepted === 'string' && status.accepted.trim() ? status.accepted : null };
  },
};

// Power (power.status.get / power.keepAwake.set), REST-routed through
// EXTRA_METHOD_ROUTES. status/keepAwake.set return the SAME shape: `work` (the automatic inhibitor, held, grantedClasses,
// deniedClasses, live "held because X" reasons, cap/expiry) and `keepAwake` (the
// owner toggle, enabled, held, grantedClasses/deniedClasses, and an honest `note`
// when part of the requested coverage was refused, e.g. lid-close suspend the OS
// controls directly). Both emit runtime.ops OPS_POWER_STATE_CHANGED, which
// useRealtimeInvalidation invalidates queryKeys.power on, see that hook's
// DOMAIN_INVALIDATIONS map.
export const powerClient = {
  status: () => invokeOperator('power.status.get', {}),
  setKeepAwake: (enabled: boolean) => invokeOperator('power.keepAwake.set', { enabled }),
};

// Memory governance (ops.memory.get): the MemoryGovernor's own observability
// snapshot, current pressure tier, budget vs RSS/heap, per-cache footprints the
// governor can shrink, paused deferrable jobs, and the leak-tripwire state.
// REST-routed through EXTRA_METHOD_ROUTES. OPS_MEMORY_PRESSURE rides the 'ops'
// runtime domain (see useRealtimeInvalidation's DOMAIN_INVALIDATIONS map), the same
// domain OPS_POWER_STATE_CHANGED already rides.
export const opsClient = {
  memory: {
    get: () => invokeOperator('ops.memory.get', {}),
  },
};

// models.* (GET /api/models, GET /api/models/current, PATCH /api/models/current).
// `current` nests get/set to mirror the real verb ids
// (models.current.get / models.current.set) exactly, the same way `wake.model.get`
// nests in voice.ts.
export const modelsClient = {
  list: () => invokeOperator('models.list'),
  // Read the model lists again from the providers now (one provider, or every one).
  refresh: (providerId?: string) => invokeOperator('models.refresh', providerId ? { providerId } : {}),
  current: {
    get: () => invokeOperator('models.current.get'),
    // null CLEARS the persisted effort back to the provider default; omission leaves it untouched.
    set: (registryKey: string, effort?: string | null) =>
      invokeOperator('models.current.set', effort === undefined ? { registryKey } : { registryKey, effort }),
  },
};

// cost.attribution.get: windowed (24h/7d), cache-aware-priced cost
// attribution grouped by a dimension (agent/tool/hook/mcp/model/provider/session).
// `transport: ["ws"]` only, generic-invoke-only like sessions.changes.get.
// Honest-unpriced: a row's costUsd is null when nothing in it could be priced,
// costState says priced/estimated/unpriced, callers render that state, never treat
// a null cost as zero. The per-session compact cost line (SessionsView) passes
// dimension:"session" and reads the row whose key equals the session id.
export const costClient = {
  attribution: {
    get: (input: CostAttributionGetInput) =>
      invokeGatewayMethod<'cost.attribution.get', CostAttributionGetResult>('cost.attribution.get', input),
  },
};
