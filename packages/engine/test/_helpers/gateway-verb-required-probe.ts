import { registerWorkLedgerGatewayMethods } from '../../platform/src/platform/control-plane/routes/work-ledger.js';
/**
 * _helpers/gateway-verb-required-probe.ts
 *
 * The machinery behind `test/gateway-verb-required-conformance.test.ts`.
 *
 * WHAT IT CHECKS. A gateway verb is described twice: its method-catalog
 * descriptor declares `inputSchema.required`, and its route handler decides at
 * runtime what it will actually refuse without. The `required` array is what
 * consumers compile against (packages/contracts' generated typed IO) and what
 * `invoke-input-validation.ts` enforces before dispatch. When a handler refuses
 * a field the descriptor never declared required, every consumer type-checks
 * clean and every consumer 400s at runtime. That has now been found three
 * separate times in this control plane, each time by a human reading one file.
 *
 * HOW IT CHECKS IT, and why this shape rather than a static rule. Enforcement
 * here is arbitrary TypeScript inside closures produced by factory functions
 * and composed through injected service objects. A static analyzer would have
 * to model data flow across module boundaries and would either cry wolf or,
 * far worse, silently pass the handlers it could not model. So this probe does
 * the one thing that cannot be wrong about a handler's behaviour: it RUNS the
 * handler.
 *
 * For each verb it builds a params object containing exactly the fields the
 * descriptor declares required (typed sample values), invokes the real
 * registered handler over stub services, and looks at what comes back. A
 * handler that then refuses, naming a field outside the declared set, is the
 * defect, reported with the field name.
 *
 * WHAT IT DOES NOT CLAIM. The probe explores one point in the input space, so
 * a requirement that only appears once some OTHER field holds a particular
 * value is not reached. That incompleteness is real and is reported per verb
 * rather than hidden: every verb lands in exactly one verdict, the counts are
 * asserted, and no verb is silently skipped. A gate that reports green while
 * checking a different property than it claims is worse than no gate.
 *
 * The field name never comes from parsing an error message. It comes from
 * `GatewayVerbError.field`, which the handlers set explicitly, see that
 * class's doc comment for why prose parsing was rejected.
 */
import { GatewayMethodCatalog } from '../../platform/src/platform/control-plane/method-catalog.js';
import {
  GatewayVerbError,
  isGatewayVerbError,
} from '../../platform/src/platform/control-plane/routes/gateway-verb-error.js';
import type {
  GatewayMethodDescriptor,
  GatewayMethodInvocationContext,
} from '../../platform/src/platform/control-plane/method-catalog-shared.js';

import { registerAcpGatewayMethods } from '../../platform/src/platform/control-plane/routes/acp.js';
import { registerApprovalRaiseGatewayMethods } from '../../platform/src/platform/control-plane/routes/approvals-raise.js';
import { registerAuthorityStatusGatewayMethods } from '../../platform/src/platform/control-plane/routes/authority-status.js';
import { registerCredentialWriteGatewayMethods } from '../../platform/src/platform/control-plane/routes/credentials-write.js';
import { registerBrowserGatewayMethods } from '../../platform/src/platform/control-plane/routes/browser.js';
import { registerCalendarGatewayMethods } from '../../platform/src/platform/control-plane/routes/calendar.js';
import { registerCapabilityGatewayMethods } from '../../platform/src/platform/control-plane/routes/capabilities.js';
import { registerChannelProfilesGatewayMethods } from '../../platform/src/platform/control-plane/routes/channel-profiles.js';
import { registerChannelTestGatewayMethods } from '../../platform/src/platform/control-plane/routes/channel-test.js';
import { registerRelayGatewayMethods } from '../../platform/src/platform/control-plane/routes/relay.js';
import { registerTriggerSupervisorGatewayMethods } from '../../platform/src/platform/control-plane/routes/trigger-supervisor.js';
import { registerUpdateGatewayMethods } from '../../platform/src/platform/control-plane/routes/update.js';
import { registerCheckinGatewayMethods } from '../../platform/src/platform/control-plane/routes/checkin.js';
import { registerCiGatewayMethods } from '../../platform/src/platform/control-plane/routes/ci.js';
import { registerCostGatewayMethods } from '../../platform/src/platform/control-plane/routes/cost.js';
import { registerHarnessGatewayMethods } from '../../platform/src/platform/control-plane/routes/harnesses.js';
import { registerDevicesGatewayMethods } from '../../platform/src/platform/control-plane/routes/devices.js';
import { registerDaemonEmailVerbs } from '../../platform/src/platform/control-plane/routes/email-composition.js';
import { registerEmailGatewayMethods } from '../../platform/src/platform/control-plane/routes/email.js';
import { registerEmailExpectationGatewayMethods } from '../../platform/src/platform/control-plane/routes/email-expectations.ts';
import { registerOccasionsGatewayMethods } from '../../platform/src/platform/control-plane/routes/occasions.ts';
import { registerOwnerProfileGatewayMethods } from '../../platform/src/platform/control-plane/routes/owner-profile.ts';
import { registerFlagsGraduationGatewayMethods } from '../../platform/src/platform/control-plane/routes/flags-graduation.js';
import { registerFlagsStatusGatewayMethods } from '../../platform/src/platform/control-plane/routes/flags-status.js';
import { registerFleetControlGatewayMethods } from '../../platform/src/platform/control-plane/routes/fleet-control.js';
import { registerMemorySnapshotGatewayMethods } from '../../platform/src/platform/control-plane/routes/memory-snapshot-verbs.js';
import { registerNotificationDeadLetterGatewayMethods } from '../../platform/src/platform/control-plane/routes/notification-dead-letters.js';
import { registerRuntimeStateGatewayMethods } from '../../platform/src/platform/control-plane/routes/runtime-state.js';
import { registerPaymentsMethods } from '../../platform/src/platform/payments/host/register.js';
import { registerFleetCheckpointsSearchGatewayMethods } from '../../platform/src/platform/control-plane/routes/register-fleet-checkpoints-search.js';
import { registerMemoryGatewayMethods } from '../../platform/src/platform/control-plane/routes/memory.js';
import { registerMemoryProjectionsGatewayMethods } from '../../platform/src/platform/control-plane/routes/memory-projections.js';
import { registerPairingGatewayMethods } from '../../platform/src/platform/control-plane/routes/pairing.js';
import { registerPairingHandoffGatewayMethods } from '../../platform/src/platform/control-plane/routes/pairing-handoff.js';
import { registerPermissionRulesGatewayMethods } from '../../platform/src/platform/control-plane/routes/permission-rules.js';
import { registerOwnerInboxGatewayMethods } from '../../platform/src/platform/control-plane/routes/owner-inbox.js';
import { registerPowerGatewayMethods } from '../../platform/src/platform/control-plane/routes/power.js';
import { registerPrincipalsGatewayMethods } from '../../platform/src/platform/control-plane/routes/principals.js';
import { registerPushGatewayMethods } from '../../platform/src/platform/control-plane/routes/push.js';
import { registerProviderSignInGatewayMethods } from '../../platform/src/platform/control-plane/routes/provider-sign-in.js';
import { registerRewindGatewayMethods } from '../../platform/src/platform/control-plane/routes/rewind.js';
import { createConversationRewindHostBroker, registerRewindConversationHostGatewayMethods } from '../../platform/src/platform/control-plane/routes/rewind-conversation-hosts.js';
import { registerRuntimeMetricsGatewayMethods } from '../../platform/src/platform/control-plane/routes/runtime-metrics.js';
import { registerSessionRuntimeGatewayMethods } from '../../platform/src/platform/control-plane/routes/session-runtime.js';
import { registerHostedSessionGatewayMethods } from '../../platform/src/platform/control-plane/routes/hosted-sessions.js';
import { registerSkillsGatewayMethods } from '../../platform/src/platform/control-plane/routes/skills.js';
import { registerStepUpGatewayMethods } from '../../platform/src/platform/control-plane/routes/stepup.js';
import { registerTailscaleGatewayMethods } from '../../platform/src/platform/control-plane/routes/tailscale.js';
import { registerSecureAddressGatewayMethods } from '../../platform/src/platform/control-plane/routes/secure-address.js';
import { registerVoiceSetupGatewayMethods } from '../../platform/src/platform/control-plane/routes/voice-setup.js';
import { registerWorkspacesGatewayMethods } from '../../platform/src/platform/control-plane/routes/workspaces.js';
import { registerWorktreeSetupGatewayMethods } from '../../platform/src/platform/control-plane/routes/worktree-setup.js';
import { registerContextWindowLearnedGatewayMethods } from '../../platform/src/platform/control-plane/routes/context-windows-learned.js';
import { registerHookTraceGatewayMethods } from '../../platform/src/platform/control-plane/routes/hook-trace.js';
import { registerPolicyAuditGatewayMethods } from '../../platform/src/platform/control-plane/routes/policy-audit.js';
import { registerWorkGatewayMethods } from '../../platform/src/platform/control-plane/routes/work.js';

/**
 * A stand-in for whatever service/deps a route group is handed.
 *
 * Every property read yields another stub and every call returns an empty
 * object, so a handler reaches its own input validation without any real
 * backend. Once validation passes, the handler is free to fail inside the stub
 * (an empty object where it wanted an array), that failure is not a
 * GatewayVerbError and the probe reads it for exactly what it is: the input was
 * accepted.
 *
 * `then` is deliberately undefined so awaiting a stub cannot deadlock.
 */
function stubDeps(): never {
  const target = function stubbed(): undefined { return undefined; };
  return new Proxy(target, {
    get(_target, property) {
      if (property === 'then' || property === 'catch' || property === 'finally') return undefined;
      if (typeof property === 'symbol') return undefined;
      if (property === 'constructor') return Object;
      return stubDeps();
    },
    apply() { return Promise.resolve({}); },
    construct() { return stubDeps(); },
    has() { return true; },
  }) as never;
}

/** A relay reachability stub whose registration has rested at `registered`. */
function registeredRelayStub(): never {
  const inner = stubDeps() as object;
  return new Proxy(inner, {
    get(target, property) { return property === 'status' ? 'registered' : Reflect.get(target, property); },
  }) as never;
}

/** Secure address deps whose service follows no group lead (a stub's answer would read as one). */
function ownMachineSecureAddressStub(): never {
  const service = new Proxy(stubDeps() as object, { get: (target, property) => property === 'groupFollowing' ? () => null : Reflect.get(target, property) });
  const listener = new Proxy(stubDeps() as object, { get: (target, property) => property === 'secureAddress' ? service : Reflect.get(target, property) });
  return new Proxy(stubDeps() as object, { get: (target, property) => property === 'listener' ? listener : Reflect.get(target, property) }) as never;
}

/**
 * Every route module that attaches handlers to catalog descriptors.
 *
 * `expectedRouteRegistrars` (below) is asserted against the routes directory,
 * so a new verb family cannot be added without either appearing here or making
 * the conformance test red, which is the point: an unprobed family is an
 * unchecked family.
 */
const ROUTE_REGISTRARS: ReadonlyArray<readonly [string, (catalog: GatewayMethodCatalog) => void | Promise<void>]> = [
  ['acp', (catalog) => registerAcpGatewayMethods(catalog, stubDeps())],
  ['approvals-raise', (catalog) => registerApprovalRaiseGatewayMethods(catalog, stubDeps())],
  ['authority-status', (catalog) => registerAuthorityStatusGatewayMethods(catalog, stubDeps())],
  ['credentials-write', (catalog) => registerCredentialWriteGatewayMethods(catalog, stubDeps())],
  ['browser', (catalog) => registerBrowserGatewayMethods(catalog, stubDeps())],
  ['calendar', (catalog) => registerCalendarGatewayMethods(catalog, stubDeps())],
  ['capabilities', (catalog) => registerCapabilityGatewayMethods(catalog, stubDeps())],
  ['channel-profiles', (catalog) => registerChannelProfilesGatewayMethods(catalog, stubDeps(), stubDeps())],
  ['channel-test', (catalog) => registerChannelTestGatewayMethods(catalog, stubDeps())],
  ['checkin', (catalog) => registerCheckinGatewayMethods(catalog, stubDeps())],
  ['ci', (catalog) => registerCiGatewayMethods(catalog, stubDeps())],
  ['cost', (catalog) => registerCostGatewayMethods(catalog, stubDeps())],
  ['devices', (catalog) => registerDevicesGatewayMethods(catalog, stubDeps())],
  ['email', (catalog) => registerEmailGatewayMethods(catalog, stubDeps())],
  ['email-expectations', (catalog) => registerEmailExpectationGatewayMethods(catalog, stubDeps())],
  ['occasions', (catalog) => registerOccasionsGatewayMethods(catalog, stubDeps())],
  ['owner-profile', (catalog) => registerOwnerProfileGatewayMethods(catalog, stubDeps())],
  ['email-composition', (catalog) => registerDaemonEmailVerbs(catalog, stubDeps())],
  ['flags-graduation', (catalog) => registerFlagsGraduationGatewayMethods(catalog)],
  ['flags-status', (catalog) => registerFlagsStatusGatewayMethods(catalog, stubDeps())],
  ['fleet-control', (catalog) => registerFleetControlGatewayMethods(catalog, stubDeps())],
  ['memory-snapshot-verbs', (catalog) => registerMemorySnapshotGatewayMethods(catalog, stubDeps())],
  ['notification-dead-letters', (catalog) => registerNotificationDeadLetterGatewayMethods(catalog, stubDeps())],
  ['runtime-state', (catalog) => registerRuntimeStateGatewayMethods(catalog, stubDeps())],
  // The payment verbs are attached by the payments host, outside routes/; its handlers attach after boot recovery settles.
  ['payments', async (catalog) => { await registerPaymentsMethods(catalog, stubDeps()).ready; }],
  ['fleet-checkpoints-search', (catalog) => registerFleetCheckpointsSearchGatewayMethods(catalog, stubDeps())],
  ['memory', (catalog) => registerMemoryGatewayMethods(catalog, stubDeps())],
  ['memory-projections', (catalog) => registerMemoryProjectionsGatewayMethods(catalog, stubDeps())],
  ['pairing', (catalog) => registerPairingGatewayMethods(catalog, stubDeps())],
  ['pairing-handoff', (catalog) => registerPairingHandoffGatewayMethods(catalog, stubDeps())],
  ['permission-rules', (catalog) => registerPermissionRulesGatewayMethods(catalog, stubDeps())],
  ['owner-inbox', (catalog) => registerOwnerInboxGatewayMethods(catalog, stubDeps())],
  ['power', (catalog) => registerPowerGatewayMethods(catalog, stubDeps())],
  ['principals', (catalog) => registerPrincipalsGatewayMethods(catalog, stubDeps())],
  ['push', (catalog) => registerPushGatewayMethods(catalog, stubDeps())],
  ['provider-sign-in', (catalog) => registerProviderSignInGatewayMethods(catalog, stubDeps())],
  // The accessor shape the daemon passes: the controller is built at start and
  // dropped at stop, so the verbs take a function rather than an instance.
  // Its registration reads `registered`: a mint waits for a registration on its
  // way to rest, and a stub's status never would, so the probe would never return.
  ['relay', (catalog) => registerRelayGatewayMethods(catalog, () => registeredRelayStub(), stubDeps())],
  ['rewind', (catalog) => registerRewindGatewayMethods(catalog, stubDeps(), () => [])],
  // A real broker rather than a stub: it holds no I/O and no timers until a
  // request is raised, and the probe's point is to run the handler the daemon
  // runs. A stub here would probe a function that does not exist in production.
  ['rewind-conversation-hosts', (catalog) => registerRewindConversationHostGatewayMethods(catalog, createConversationRewindHostBroker())],
  ['runtime-metrics', (catalog) => registerRuntimeMetricsGatewayMethods(catalog)],
  ['hosted-sessions', (catalog) => registerHostedSessionGatewayMethods(catalog, stubDeps())],
  ['harnesses', (catalog) => registerHarnessGatewayMethods(catalog, stubDeps())],
  ['session-runtime', (catalog) => registerSessionRuntimeGatewayMethods(catalog, stubDeps())],
  ['skills', (catalog) => registerSkillsGatewayMethods(catalog, stubDeps())],
  ['stepup', (catalog) => registerStepUpGatewayMethods(catalog, stubDeps())],
  ['tailscale', (catalog) => registerTailscaleGatewayMethods(catalog, stubDeps())],
  // A machine of its own (no group lead to follow), so the handlers reach their input checks.
  ['secure-address', (catalog) => registerSecureAddressGatewayMethods(catalog, ownMachineSecureAddressStub())],
  ['trigger-supervisor', (catalog) => registerTriggerSupervisorGatewayMethods(catalog, {
    inspectRecords: () => [], executionOwnership: 'unclaimed',
  })],
  ['update', (catalog) => registerUpdateGatewayMethods(catalog, stubDeps())],
  ['voice-setup', (catalog) => registerVoiceSetupGatewayMethods(catalog, stubDeps())],
  ['work-ledger', (catalog) => registerWorkLedgerGatewayMethods(catalog, { projectId: 'probe', async readSnapshot() { return { projectId: 'probe', revision: 1, cursor: 1, works: [] }; }, async history() { return []; }, subscribe() { return () => {}; }, dispose() {} })],
  ['workspaces', (catalog) => registerWorkspacesGatewayMethods(catalog, stubDeps())],
  ['worktree-setup', (catalog) => registerWorktreeSetupGatewayMethods(catalog, stubDeps())],
  ['context-windows-learned', (catalog) => registerContextWindowLearnedGatewayMethods(catalog, stubDeps())],
  ['hook-trace', (catalog) => registerHookTraceGatewayMethods(catalog, stubDeps())],
  ['policy-audit', (catalog) => registerPolicyAuditGatewayMethods(catalog, stubDeps())],
  ['work', (catalog) => registerWorkGatewayMethods(catalog, stubDeps())],
];

/**
 * Every `export function register…GatewayMethods` / `…Verbs` the routes
 * directory is expected to contain. Some entries are deliberately NOT probed
 * directly: `registerGatewayVerbGroups` is the composition root that calls the
 * others, and `registerFleetGatewayMethods` / `registerCheckpointGatewayMethods`
 * / `registerContractGatewayMethods` are reached through
 * `registerFleetCheckpointsSearchGatewayMethods`.
 * The four native registrars require live paired-token authority before any
 * of them inspects input: probed with generic stubs as a user principal they
 * would only exercise FORBIDDEN, so they are listed here and not probed.
 */
export const EXPECTED_ROUTE_REGISTRARS: readonly string[] = [
  'registerAcpGatewayMethods',
  'registerApprovalRaiseGatewayMethods',
  'registerAuthorityStatusGatewayMethods',
  'registerBrowserGatewayMethods',
  'registerCalendarGatewayMethods',
  'registerCapabilityGatewayMethods',
  'registerChannelProfilesGatewayMethods',
  'registerChannelTestGatewayMethods',
  'registerCheckinGatewayMethods',
  // Attaches the same four handlers registerCheckinGatewayMethods attaches, which are probed.
  'registerComposedCheckinGatewayMethods',
  'registerCheckpointGatewayMethods',
  'registerCiGatewayMethods',
  'registerContractGatewayMethods',
  'registerCostGatewayMethods',
  'registerCredentialWriteGatewayMethods',
  'registerDaemonEmailVerbs',
  'registerDevicesGatewayMethods',
  'registerEmailGatewayMethods',
  'registerEmailExpectationGatewayMethods',
  'registerOccasionsGatewayMethods',
  'registerOwnerProfileGatewayMethods',
  'registerFlagsGraduationGatewayMethods',
  'registerFlagsStatusGatewayMethods',
  'registerFleetControlGatewayMethods',
  'registerFleetCheckpointsSearchGatewayMethods',
  'registerFleetGatewayMethods',
  'registerGatewayVerbGroups',
  'registerHarnessGatewayMethods',
  'registerHostedSessionGatewayMethods',
  'registerMemoryGatewayMethods',
  'registerMemoryProjectionsGatewayMethods',
  'registerMemorySnapshotGatewayMethods',
  'registerNativeConversationIntakeGatewayMethods',
  'registerNativeHostedTurnGatewayMethods',
  'registerNativeWorkExecutionGatewayMethods',
  'registerNativeWorkSubmissionGatewayMethods',
  'registerNotificationDeadLetterGatewayMethods',
  'registerPairingGatewayMethods',
  'registerPairingHandoffGatewayMethods',
  'registerPermissionRulesGatewayMethods',
  'registerOwnerInboxGatewayMethods',
  'registerPowerGatewayMethods',
  'registerPrincipalsGatewayMethods',
  'registerProviderSignInGatewayMethods',
  'registerPushGatewayMethods',
  'registerRelayGatewayMethods',
  'registerRewindConversationHostGatewayMethods',
  'registerRewindGatewayMethods',
  'registerRuntimeMetricsGatewayMethods',
  'registerRuntimeStateGatewayMethods',
  'registerSecureAddressGatewayMethods',
  'registerSessionRuntimeGatewayMethods',
  'registerSkillsGatewayMethods',
  'registerStepUpGatewayMethods',
  'registerTailscaleGatewayMethods',
  'registerTriggerSupervisorGatewayMethods',
  'registerUpdateGatewayMethods',
  'registerVoiceSetupGatewayMethods',
  'registerWorkLedgerGatewayMethods',
  'registerWorkspacesGatewayMethods',
  'registerWorktreeSetupGatewayMethods',
  'registerContextWindowLearnedGatewayMethods',
  'registerHookTraceGatewayMethods',
  'registerPolicyAuditGatewayMethods',
  'registerWorkGatewayMethods',
];

/**
 * Sample values for declared-required fields whose schema does not pin the
 * value domain (a plain `{ type: 'string' }` for a field the handler will only
 * accept from a fixed set). Without these the probe stops at `value-rejected`
 * and learns nothing about the rest of the verb's input, so each entry buys
 * real coverage. Keyed `verbId.fieldName`; anything absent falls back to a
 * value derived from the declared schema.
 */
/** A well-formed uncompressed P-256 point (0x04 marker + 64 bytes), base64url. */
const PROBE_P256DH = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0x01)]).toString('base64url');
/** A well-formed 16-byte push auth secret, base64url. */
const PROBE_AUTH_SECRET = Buffer.alloc(16, 0x02).toString('base64url');
const PROBE_PUSH_KEYS = { p256dh: PROBE_P256DH, auth: PROBE_AUTH_SECRET };

const SAMPLE_OVERRIDES: Readonly<Record<string, unknown>> = {
  'sessions.permissionMode.set.mode': 'normal',
  'rewind.plan.scope': 'both',
  'rewind.apply.scope': 'both',
  'cost.attribution.get.window': '24h',
  'cost.attribution.get.dimension': 'agent',
  'checkpoints.create.kind': 'manual',
  // A directory the handler will find on disk, so the probe gets past the
  // existence check and can see the rest of the verb's requirements.
  'acp.sessions.create.cwd': process.cwd(),
  'push.subscriptions.create.endpoint': 'https://example.invalid/push/probe',
  'push.subscriptions.create.keys': PROBE_PUSH_KEYS,
  'push.subscriptions.reconcile.endpoint': 'https://example.invalid/push/probe',
  'push.subscriptions.reconcile.keys': PROBE_PUSH_KEYS,
  // The choice that needs nothing more: lets-encrypt also needs a name unless one is stored, own-files the two paths.
  'secureAddress.set.certificate': 'local-authority',
};

function sampleForSchema(schema: unknown): unknown {
  if (schema === null || typeof schema !== 'object') return 'probe';
  const record = schema as Record<string, unknown>;
  if (Array.isArray(record.enum) && record.enum.length > 0) return record.enum[0];
  switch (record.type) {
    case 'string': return 'probe';
    case 'number': case 'integer': return 1;
    case 'boolean': return true;
    case 'array': return [sampleForSchema(record.items)];
    case 'object': return {};
    default: return 'probe';
  }
}

/** Codes a refusal uses when it is ABOUT the shape of the caller's input. */
const INPUT_SHAPE_CODES: ReadonlySet<string> = new Set([
  'INVALID_ARGUMENT',
  'INVALID_INPUT',
  'CONFIRMATION_REQUIRED',
  'VALIDATION_ERROR',
]);

export type VerbVerdict =
  /** Handler accepted the declared-required set; nothing further was demanded. */
  | 'declared-satisfied'
  /** THE DEFECT: handler demanded a field the descriptor does not declare required. */
  | 'undeclared-requirement'
  /** Handler rejected a declared-required field on VALUE grounds; probe stops there. */
  | 'value-rejected'
  /** Input-shaped refusal that names no field, the probe cannot attribute it. */
  | 'unattributed-refusal'
  /** A plain `Error` escaped the handler: the probe cannot tell a refused input from a failing stub. */
  | 'unclassified-throw';

export interface VerbConformance {
  readonly id: string;
  readonly declaredRequired: readonly string[];
  readonly verdict: VerbVerdict;
  readonly field: string | undefined;
  readonly code: string | undefined;
  readonly message: string | undefined;
}

const PROBE_CONTEXT: GatewayMethodInvocationContext = {
  principalId: 'required-conformance-probe',
  principalKind: 'user',
  admin: true,
  scopes: ['*'],
  metadata: {},
};

/**
 * The fields the contract tells a caller to send: `required`, plus those of
 * the first alternative of an `anyOf` (method-catalog-shared.ts
 * `branchedSchema`) or a `oneOf`, of which typed clients must satisfy one.
 */
function declaredRequiredOf(descriptor: GatewayMethodDescriptor): readonly string[] {
  const schema = descriptor.inputSchema;
  if (!schema) return [];
  const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
  const record = schema as Record<string, unknown>;
  const alternatives = Array.isArray(record.anyOf) ? record.anyOf : Array.isArray(record.oneOf) ? record.oneOf : [];
  const first: unknown = alternatives[0];
  const firstRequired = typeof first === 'object' && first !== null ? strings((first as Record<string, unknown>).required) : [];
  return [...new Set([...strings(record.required), ...firstRequired])];
}

function buildProbeParams(descriptor: GatewayMethodDescriptor, required: readonly string[]): Record<string, unknown> {
  const schema = (descriptor.inputSchema ?? {}) as Record<string, unknown>;
  const properties = (schema.properties ?? {}) as Record<string, unknown>;
  const params: Record<string, unknown> = {};
  for (const field of required) {
    const override = `${descriptor.id}.${field}`;
    params[field] = Object.hasOwn(SAMPLE_OVERRIDES, override)
      ? SAMPLE_OVERRIDES[override]
      : sampleForSchema(properties[field]);
  }
  return params;
}

/** Build the catalog every registrar has attached its handlers to. */
export async function buildProbeCatalog(): Promise<GatewayMethodCatalog> {
  const catalog = new GatewayMethodCatalog();
  // Awaited because async registrars (payments runs boot recovery first)
  // attach their handlers after their first suspension point.
  for (const [, register] of ROUTE_REGISTRARS) await register(catalog);
  return catalog;
}

/** Probe one verb. See the module comment for what each verdict means. */
export async function probeVerb(
  catalog: GatewayMethodCatalog,
  descriptor: GatewayMethodDescriptor,
): Promise<VerbConformance> {
  const declaredRequired = declaredRequiredOf(descriptor);
  const params = buildProbeParams(descriptor, declaredRequired);
  const base = { id: descriptor.id, declaredRequired };
  try {
    await catalog.invoke(descriptor.id, { body: params, query: {}, context: PROBE_CONTEXT });
    return { ...base, verdict: 'declared-satisfied', field: undefined, code: undefined, message: undefined };
  } catch (error) {
    if (!isGatewayVerbError(error)) {
      // A TypeError, RangeError or ReferenceError comes from the stub services
      // dereferencing something they do not model: past input validation, so
      // the input was accepted. A plain `Error` is how a handler words a
      // refusal, which the probe cannot attribute, so it gets its own verdict.
      const failure = error instanceof Error ? error : undefined;
      const fromStub = failure instanceof TypeError || failure instanceof RangeError || failure instanceof ReferenceError;
      if (fromStub || failure === undefined) {
        return { ...base, verdict: 'declared-satisfied', field: undefined, code: undefined, message: undefined };
      }
      return { ...base, verdict: 'unclassified-throw', field: undefined, code: failure.name, message: failure.message };
    }
    const verbError = error as GatewayVerbError;
    if (!INPUT_SHAPE_CODES.has(verbError.code) && verbError.field === undefined) {
      // A refusal about the state of the world (unknown id, wrong node kind,
      // missing principal), not about the caller's input shape. A refusal that
      // names a field is about input whatever its code (CALENDAR_BAD_RANGE,
      // INVALID_CURSOR, ...), so it falls through to be attributed.
      return { ...base, verdict: 'declared-satisfied', field: undefined, code: verbError.code, message: undefined };
    }
    const details = { field: verbError.field, code: verbError.code, message: verbError.message };
    if (verbError.field === undefined) {
      return { ...base, verdict: 'unattributed-refusal', ...details };
    }
    const root = verbError.field.split(/[.[]/)[0] ?? verbError.field;
    const isDeclared = declaredRequired.includes(verbError.field) || declaredRequired.includes(root);
    return { ...base, verdict: isDeclared ? 'value-rejected' : 'undeclared-requirement', ...details };
  }
}

/** Probe every verb in the catalog that has a registered handler. */
export async function probeAllHandlerVerbs(catalog: GatewayMethodCatalog): Promise<readonly VerbConformance[]> {
  const results: VerbConformance[] = [];
  for (const descriptor of catalog.list()) {
    if (!catalog.hasHandler(descriptor.id)) continue;
    results.push(await probeVerb(catalog, descriptor));
  }
  return results;
}
