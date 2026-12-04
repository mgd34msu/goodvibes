import type { GatewayMethodDescriptor } from '../control-plane/index.js';
import { CALLER_RULES_ABSENT, callerPathRefusal, pathNamerOf } from '../control-plane/caller-paths.js';
import type { ArtifactTurnMaker } from '../artifacts/turn-maker.js';
import { callerReachRefusal, reachableAnswer } from '../control-plane/caller-reach.js';
import { SHARED_KIND_NOT_GIVEN } from '../control-plane/shared-kinds.js';
import { daemonSharedKindRule, sharedKindAdmission } from './shared-kind-gifts.js';
import { RECORD_NOT_YOURS } from '../control-plane/method-catalog.js';
import { projectNamerOf, type CallerProjectVerdict, type ProjectNamer } from '../workspace/caller-project.js';
import { describeCardTransportRefusal, mayCrossWithCardDetails } from '../payments/entry-policy.js';
import { validateInvocationInput } from '../control-plane/invoke-input-validation.js';
import {
  decidedMarkAct,
  decidedMarkCovers,
  ownerApprovalCovers,
  spendCapabilityDecidedMark,
  spendOwnerApprovalGrant,
  type OwnerApprovedCallGrant,
} from '../control-plane/owner-approved-call.js';
import { methodCallRisk, OWNER_ONLY_WHERE, ownerOnlyMethodArea, type MethodRisk } from '../control-plane/method-risk.js';
import { modelNeverMakes } from '../security/effect-authority.js';
import {
  AGENT_CREDENTIAL_OWNER_ONLY_WORDS,
  ANSWER_METHOD_IDS,
  callerAdmitted,
  makesOwnerOnlyAct,
  methodCallPutToOwner,
  mintsAgentCredential,
  MODEL_NEVER,
  modelNeverWords,
  nestedAnswerAdmitted,
  OWNER_ANSWERS_ONLY,
  OWNER_ANSWERS_ONLY_WORDS,
  OWNER_DEVICE_ANSWER_METHOD_IDS,
  OWNER_ONLY_ACT,
  ownerAnswers,
  ownerOnlyActWords,
  ownersAgentProgram,
  ownersDevice,
  ownerHimself,
  wellFormedActor,
  type CallerFacts,
} from './method-owner-decision.js';
import { turnInputParty } from '../security/turn-input-party.js';
import { withFirstUseCall, type FirstUseCall } from './capability-owner-gate.js';
import type { SettingAct } from '@goodvibes/engine/daemon-api/control-routes';
import { EngineErrorCodes } from '@goodvibes/engine/errors';
import type { Actor, CredentialKind } from './http-policy.js';
import type { ControlPlaneAuthHelper } from './control-plane-auth.js';
import {
  refusalBody,
  type ControlPlaneCallResult,
  type DaemonControlPlaneContext,
  type GatewayMethodCallInput,
} from './control-plane-types.js';

/** The settings writes that keep who made them and how it was decided (daemon-api control-routes.ts `SettingAct`). */
export const SETTING_WRITE_METHOD_IDS: ReadonlySet<string> = new Set(['config.set', 'config.setMany', 'config.reset', 'credentials.set', 'credentials.delete']);

/** The method every call put to the owner goes through (control-plane/routes/capabilities.ts). */
export const CAPABILITY_RUN_METHOD = 'capabilities.run';

/** The methods that make a credential: each records who made it (`credentialMakerOf`). */
export const CREDENTIAL_MINT_METHOD_IDS: ReadonlySet<string> = new Set(['pairing.tokens.create', 'pairing.tokens.migrate', 'pairing.outsideAgent.issue']);

/** A risk class in words, for a refusal that names why the owner decides a call. */
export const METHOD_RISK_WORDS: Readonly<Record<Exclude<MethodRisk, 'none'>, string>> = {
  'loosens-a-protection': 'loosens a protection', 'runs-later': 'sets something to run by itself later',
  'steers-a-model': 'writes what steers a model in the owner\'s turns',
  'cannot-be-undone': 'cannot be undone', 'spends-money': 'spends money',
  'writes-a-secret': 'writes a secret', 'owner-act': 'is an act only the owner makes',
  'answers-the-owner': 'answers something addressed to the owner',
};

/**
 * Who makes a credential: the user from any credential (their sign-in, a device, the operator token, a command line), or the
 * caller it was put to the owner for, on the owner's yes; undefined for anyone else (such a mint is held for the owner
 * first). A yes gives that caller what its card said.
 */
export function credentialMakerOf(
  authenticated: { readonly principalId: string; readonly credentialKind?: CredentialKind | null | undefined; readonly actor?: Actor | undefined } | null | undefined,
  caller: { readonly actor: Actor | undefined; readonly registration: string | undefined },
  ownerApproved: boolean,
): { readonly owner: true } | { readonly caller: string; readonly ownersYes: true } | undefined {
  // The daemon's own in-process act is not the owner being there: it records no maker (never the owner's device).
  if (caller.actor?.class === 'system') return undefined;
  // The user from any credential (method-owner-decision.ts `makesOwnerOnlyAct`, the one test).
  if (authenticated && makesOwnerOnlyAct({ actor: authenticated.actor, credentialKind: authenticated.credentialKind ?? undefined, registration: caller.registration })) return { owner: true };
  if (ownerApproved) return { caller: authenticated?.principalId ?? 'a caller the daemon could not name', ownersYes: true };
  return undefined;
}

/**
 * Who made a settings write and how it was decided: what the capability it is nested in recorded (its run's act), else
 * the owner's yes to this call put to them, the owner's own press, or admitted under the owner's rules for the caller. A paired
 * device is named as the owner reads it, from its token; nothing else is looked up.
 */
export function settingActOf(
  controlPlaneContext: DaemonControlPlaneContext,
  authToken: string,
  context: { readonly actor?: Actor | undefined; readonly principalId?: string | undefined; readonly explicitUserRequest?: boolean | undefined } | undefined,
  upstream: SettingAct | undefined,
  ownerApproved: boolean,
  inPerson: boolean,
): SettingAct {
  const actor = context?.actor;
  const by = upstream?.by ?? context?.principalId ?? actor?.id ?? 'unknown';
  // The user from any credential (method-owner-decision.ts `ownerHimself`, `ownersCommandLine`): this record is what the
  // group's other machines read as the owner's own act.
  const owner = upstream?.owner ?? inPerson;
  const how = upstream?.how ?? (ownerApproved ? 'yes' : context?.explicitUserRequest === true && owner ? 'press' : 'rules');
  let name: string | undefined;
  try {
    const device = authToken ? controlPlaneContext.pairingTokens?.authenticate(authToken) : null;
    if (device && (by === `pairing:${device.id}` || by.endsWith(device.id))) name = `the paired device "${device.name}"`;
  } catch { name = undefined; }
  return { by, owner, how, ...(name ? { name } : {}) };
}

/**
 * A model is behind this call: a call nested in one of the daemon's own turns (its model's tool call), or one made
 * with the Agent's credential (the owner's model in their program, or a script holding that credential). Read from the
 * credential and the turn, never from the actor a grant put on the call.
 */
export function modelBehind(input: GatewayMethodCallInput, principal: GatewayMethodCallInput['principal'] | null): boolean {
  return input.daemonTurn === true || principal?.credentialKind === 'agent' || principal?.actor?.agentFor !== undefined;
}

/**
 * The owner's own model in their own turn (method-owner-decision.ts `makesOwnerOnlyAct`): a call nested in one of the
 * daemon's turns, or a turn it hosts, on the owner's own input (security/turn-input-party.ts); or their Agent program's
 * model (its credential with its program's checked registration) in a conversation on their own input.
 */
export function ownersOwnTurnCall(input: GatewayMethodCallInput, principal: GatewayMethodCallInput['principal'] | null): boolean {
  const call = input.context?.call;
  if (input.daemonTurn === true || (call?.daemonHosted === true && principal?.credentialKind === 'local')) return turnInputParty().party === 'owner';
  return ownersAgentProgram({ actor: principal?.actor, credentialKind: principal?.credentialKind ?? undefined, registration: call?.registration,
    daemonHosted: call?.daemonHosted === true }) && call?.othersInput !== true;
}

/** A settings write naming a permission setting (the mode, the rules): a model never makes it (`modelNeverWords`). */
export function namesPermissionSettings(methodId: string, body: unknown): boolean {
  if (methodId !== 'config.set' && methodId !== 'config.setMany' && methodId !== 'config.reset') return false;
  const record = body !== null && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const keyOf = (change: unknown): unknown => change !== null && typeof change === 'object' ? (change as Record<string, unknown>)['key'] : undefined;
  // config.setMany names its keys in `entries` (method-catalog-admin.ts); `changes` and `keys` are read too.
  const keys = [record['key'], ...(Array.isArray(record['entries']) ? record['entries'].map(keyOf) : []),
    ...(Array.isArray(record['changes']) ? record['changes'].map(keyOf) : []),
    ...(Array.isArray(record['keys']) ? record['keys'] : [])];
  return keys.some((key) => typeof key === 'string' && (key === 'permissions' || key.startsWith('permissions.')));
}

/** A knowledge call's maker: its caller, and the project its call context, body or query names, as the one check reads it. */
export function knowledgeMakerOf(
  controlPlaneContext: DaemonControlPlaneContext,
  input: GatewayMethodCallInput,
  principal: GatewayMethodCallInput['principal'] | null,
): ArtifactTurnMaker | undefined {
  const field = (source: unknown): string | undefined => {
    const value = source !== null && typeof source === 'object' && !Array.isArray(source) ? (source as Record<string, unknown>)['workingDirectory'] : undefined;
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  };
  const raw = input.context?.call?.project?.trim() || field(input.body) || field(input.query);
  let project: string | undefined;
  if (raw) {
    const namer = pathNamerOf({ ...(principal?.credentialKind ? { credentialKind: principal.credentialKind } : {}), ...(principal ? { principalId: principal.principalId } : {}),
      ...(principal?.actor ? { actor: principal.actor } : {}), ...(input.context?.call ? { call: input.context.call } : {}) } as Parameters<typeof pathNamerOf>[0]);
    const verdict = (controlPlaneContext.gatewayMethods.pathRules?.() ?? CALLER_RULES_ABSENT).project(raw, namer);
    // Not a project this caller may name: the dispatch refuses the call before anything runs.
    project = verdict.ok ? verdict.project : undefined;
  }
  const createdBy = principal?.principalId;
  return createdBy || project ? { ...(createdBy ? { createdBy } : {}), ...(project ? { project } : {}) } : undefined;
}

/** A call nested in one of the daemon's own turns: the turn's project, which is all it names (`daemonTurn`). */
export function turnProjectOf(input: GatewayMethodCallInput): { readonly turnProject?: string } {
  if (input.daemonTurn !== true || input.context?.call?.daemonTurn !== true) return {};
  const project = input.context?.call?.project;
  return typeof project === 'string' && project.trim() ? { turnProject: project.trim() } : {};
}

/**
 * The projects a call names (its body's and query's `workingDirectory`, its call context's project), each checked by
 * `callerProject` for the credential that made the call and replaced by the checked project; or why one is refused.
 */
export function checkNamedProjects(
  controlPlaneContext: DaemonControlPlaneContext,
  input: GatewayMethodCallInput,
  authenticated: GatewayMethodCallInput['principal'] | null,
): { readonly ok: true; readonly input: GatewayMethodCallInput } | { readonly ok: false; readonly reason: string } {
  const check = controlPlaneContext.callerProject;
  if (!check) return { ok: true, input };
  const who: ProjectNamer = projectNamerOf({ credentialKind: authenticated?.credentialKind, actor: authenticated?.actor,
    registration: input.context?.call?.registration, principalId: authenticated?.principalId,
    daemonHosted: input.context?.call?.daemonHosted === true, ...turnProjectOf(input) });
  const record = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  let next = input;
  const verdictOf = (raw: unknown): CallerProjectVerdict | undefined => typeof raw === 'string' && raw.trim() ? check(raw, who) : undefined;
  const body = record(input.body);
  const inBody = verdictOf(body?.['workingDirectory']);
  if (inBody && !inBody.ok) return inBody;
  if (inBody?.ok) next = { ...next, body: { ...body, workingDirectory: inBody.project } };
  const query = record(input.query);
  const inQuery = verdictOf(query?.['workingDirectory']);
  if (inQuery && !inQuery.ok) return inQuery;
  if (inQuery?.ok) next = { ...next, query: { ...query, workingDirectory: inQuery.project } as GatewayMethodCallInput['query'] };
  const inContext = verdictOf(input.context?.call?.project);
  if (inContext && !inContext.ok) return inContext;
  if (inContext?.ok && next.context?.call) next = { ...next, context: { ...next.context, call: { ...next.context.call, project: inContext.project } } };
  // Every other folder and file the call names is checked where every call reaches its handler (the method catalog's
  // `invoke`, control-plane/caller-paths.ts), and for a method served only by its route in the dispatch below.
  return { ok: true, input: next };
}

export interface AdmittedGatewayMethodCall {
  readonly input: GatewayMethodCallInput;
  readonly descriptor: GatewayMethodDescriptor;
  readonly context: GatewayMethodCallInput['context'];
  readonly authenticated: GatewayMethodCallInput['principal'] | null;
  readonly granted: OwnerApprovedCallGrant | undefined;
  readonly ownerApproved: boolean;
  readonly runsCapability: string | undefined;
  readonly firstUse: FirstUseCall;
  readonly reachable: (answer: unknown) => Promise<unknown>;
  readonly decidedInRun: boolean;
  readonly decidedByCapabilityGate: boolean;
  readonly upstreamAct: SettingAct | undefined;
  readonly callerFacts: CallerFacts;
  readonly ownerAdmitted: boolean;
  readonly heldMethod: { readonly id: string; readonly body: unknown; readonly query: Record<string, unknown> } | undefined;
}

export type GatewayAdmissionOutcome =
  | { readonly ok: true; readonly admitted: AdmittedGatewayMethodCall }
  | { readonly ok: false; readonly response: ControlPlaneCallResult };

/**
 * Run every pre-execution gate for a gateway method call: daemon-turn normalization,
 * credential & actor narrowing, card transport, owner-approval grant, invocation binding,
 * model-never & owner-only checks, first-use project checks, caller path/reach/shared-kind
 * checks, input schema validation, and owner-decision/answer routing.
 */
export async function admitGatewayMethodCall(
  controlPlaneContext: DaemonControlPlaneContext,
  auth: ControlPlaneAuthHelper,
  rawInput: GatewayMethodCallInput,
  authenticated: GatewayMethodCallInput['principal'] | null,
): Promise<GatewayAdmissionOutcome> {
  let input = rawInput;
  // A call nested in one of the daemon's own turns is marked so, for every check after this one (it names its turn's
  // project only, control-plane/caller-paths.ts `daemonTurnProjectOf`); any other call carries no such mark.
  {
    const call = input.context?.call;
    if (input.daemonTurn === true) {
      input = { ...input, context: { ...input.context, clientKind: 'daemon-turn', ...(call ? { call: { ...call, daemonTurn: true } } : {}) } };
    } else if (call?.daemonTurn !== undefined) {
      const { daemonTurn: _forged, ...rest } = call;
      input = { ...input, context: { ...input.context, call: rest } };
    }
  }
  const descriptor = controlPlaneContext.gatewayMethods.get(input.methodId);
  if (!descriptor) {
    return {
      ok: false,
      response: {
        status: 404,
        ok: false,
        // Machine-readable, mirroring the NOT_INVOKABLE convention just below
        // (validateGatewayInvocation), the uncataloged-id 404 gets its own code so
        // no consumer has to string-match "Unknown gateway method".
        body: refusalBody(`Unknown gateway method: ${input.methodId}`, EngineErrorCodes.METHOD_NOT_FOUND, 404),
      },
    };
  }
  // Open connections do not preserve revoked credentials or old roles.
  // Remote peers have a separate credential verifier on their HTTP routes.
  let context = input.context;
  if (descriptor.access !== 'public' && descriptor.access !== 'remote-peer') {
    const principal = authenticated;
    if (!principal || (context?.principalId !== undefined && context.principalId !== principal.principalId)
      || (context?.principalKind !== undefined && context.principalKind !== principal.principalKind)) {
      return { ok: false, response: { status: 401, ok: false, body: refusalBody('Operator authentication is no longer valid', 'AUTH_REQUIRED', 401) } };
    }
    const cachedScopes = new Set(context?.scopes ?? principal.scopes);
    const scopes = cachedScopes.has('*') ? principal.scopes
      : principal.scopes.includes('*') ? [...cachedScopes]
      : principal.scopes.filter(scope => cachedScopes.has(scope));
    const admin = (context === undefined || context.admin === true) && principal.admin;
    context = {
      ...context, principalId: principal.principalId, principalKind: principal.principalKind,
      admin, scopes,
      ...(principal.credentialKind ? { credentialKind: principal.credentialKind } : {}),
      actor: auth.callActor(principal, admin, scopes),
    };
  }
  // card.enter crosses only this machine, TLS or the tailnet: refused before any other check reads the body.
  if (descriptor.effects?.includes('card.enter') && !mayCrossWithCardDetails(authenticated?.transport)) {
    return { ok: false, response: { status: 403, ok: false, body: refusalBody(describeCardTransportRefusal(), 'CARD_ENTRY_TRANSPORT', 403) } };
  }
  // A call the owner approved (in Waiting for you, or on the card their program put to them): the owner's approval is the
  // person's request for its own nested method that needs one, and that method's act is admitted as the owner's, for this
  // one call only (control-plane/owner-approved-call.ts). When the caller is not the owner and the act was the owner's, the
  // grant carries the owner's actor: this nested call is made with the owner's authority, never the caller's.
  const offered = input.ownerApproved;
  const granted = offered !== undefined && (offered.owner !== undefined || (context?.explicitUserRequest === true && ownerApprovalCovers(descriptor)))
    ? spendOwnerApprovalGrant(offered) : undefined;
  const ownerApproved = granted !== undefined;
  if (granted?.owner !== undefined) context = { ...context, actor: granted.owner, admin: true };
  else if (granted !== undefined && context?.actor?.agentFor !== undefined) context = { ...context, actor: context.actor.agentFor };
  const denied = auth.validateGatewayInvocation(descriptor, context);
  if (denied) return { ok: false, response: denied };
  // The client frame asserts that a person asked for this call. Only a principal
  // the transport itself established as a person's (a login session, a paired
  // device, or an app on the daemon's own machine) can make that claim; the
  // operator token from elsewhere, the Agent's credential for the calls it
  // makes on the owner's behalf, a bot, service or peer cannot, so their claim
  // is dropped before any handler reads it. A literal false stays: it only restricts.
  // The operator token on this machine (`local`) is the user's whichever process holds it, with or without a program's
  // registration: its claim is kept as the released daemon kept it.
  const credential = authenticated?.credentialKind;
  if (context?.explicitUserRequest === true && !ownerApproved
    && (credential !== 'user-session' && credential !== 'device-token' && credential !== 'local')) {
    context = { ...context, explicitUserRequest: undefined };
  }
  // A model never makes what the effect table says no model causes (the acts v3.5.0 refused a model on this route:
  // granting or withdrawing access, a sign-in, a credential, a pairing, the permission rules, a card): refused for any
  // model in every mode, the user's own turn included, whatever its call was decided as or carries (a grant from the
  // user's yes included). Answers keep their own rule. Every other act a model asks for is decided by the permission mode.
  // Before anything else is decided (a first use, a project, the gate), so it is never put to anyone.
  if (!ANSWER_METHOD_IDS.has(descriptor.id) && modelBehind(input, authenticated)
    && ((descriptor.effects ?? []).some(modelNeverMakes) || namesPermissionSettings(descriptor.id, input.body))) {
    return { ok: false, response: { status: 403, ok: false, body: refusalBody(modelNeverWords(`${descriptor.title} (${descriptor.id})`), MODEL_NEVER, 403) } };
  }
  // An act only the user makes (method-risk.ts `owner-act`; a write of the permission mode or rules): the user makes it from
  // any credential and the user's own model in the user's own turn under the mode; a guest, a peer and a model on someone
  // else's input are refused, in every mode, before anything is decided or put to anyone
  // (method-owner-decision.ts `makesOwnerOnlyAct`).
  if ((methodCallRisk(descriptor, input.body) === 'owner-act' || namesPermissionSettings(descriptor.id, input.body))
    && !makesOwnerOnlyAct({ actor: authenticated?.actor, credentialKind: credential ?? undefined,
      registration: input.context?.call?.registration, ownersOwnTurn: ownersOwnTurnCall(input, authenticated) })) {
    const area = methodCallRisk(descriptor, input.body) === 'owner-act' ? ownerOnlyMethodArea(descriptor.id) : 'permissions';
    return { ok: false, response: { status: 403, ok: false, body: refusalBody(ownerOnlyActWords(`${descriptor.title} (${descriptor.id})`, OWNER_ONLY_WHERE[area]), OWNER_ONLY_ACT, 403) } };
  }
  // A first use this call needs (a project for the outside agent or an unverified program, one of the owner's shared
  // things) is decided together with the call, in one decision naming both (capability-owner-gate.ts `FirstUseCall`):
  // allowed, the call is not decided again below. One act, one decision.
  // A capability run is named by the capability it runs (its id), as the owner's card names it.
  const runsCapability = descriptor.id === CAPABILITY_RUN_METHOD && typeof (input.body as { id?: unknown } | null | undefined)?.id === 'string'
    ? String((input.body as { id: string }).id) : undefined;
  const firstUse: FirstUseCall = { label: runsCapability !== undefined ? `run ${runsCapability}` : `${descriptor.title} (${descriptor.id})`,
    risk: methodCallRisk(descriptor, input.body), covered: false };
  // The outside agent's own credential naming a project it was not given (daemon/outside-agent.ts): giving it that
  // project is decided under the owner's mode (under Ask me the call waits on the owner's answer); given, the call goes on.
  if (controlPlaneContext.outsideAgentProject && authenticated?.principalId) {
    const record = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
    const folders = [record(input.body)?.['workingDirectory'], record(input.query)?.['workingDirectory'], input.context?.call?.project]
      .filter((folder): folder is string => typeof folder === 'string' && folder.trim() !== '').map((folder) => folder.trim());
    const outsideAgentProject = controlPlaneContext.outsideAgentProject;
    const principalId = authenticated.principalId;
    const answer = folders.length > 0 ? await withFirstUseCall(firstUse, () => outsideAgentProject(principalId, [...new Set(folders)], input.signal)) : undefined;
    if (answer && !answer.ok) return { ok: false, response: { status: 403, ok: false, body: refusalBody(`Not done: ${answer.reason}. Nothing was read or changed.`, 'PROJECT_NOT_ALLOWED', 403) } };
  }
  // A program this daemon cannot verify (another system, or no program socket) naming a folder it was not given: decided
  // the same way (daemon/unverified-programs.ts).
  if (controlPlaneContext.unverifiedProgramProject && authenticated?.principalId) {
    const record = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
    const folders = [record(input.body)?.['workingDirectory'], record(input.query)?.['workingDirectory'], input.context?.call?.project]
      .filter((folder): folder is string => typeof folder === 'string' && folder.trim() !== '').map((folder) => folder.trim());
    const unverifiedProgramProject = controlPlaneContext.unverifiedProgramProject;
    const asker = { principalId: authenticated.principalId, credentialKind: authenticated.credentialKind, registration: input.context?.call?.registration };
    const answer = folders.length > 0 ? await withFirstUseCall(firstUse, () => unverifiedProgramProject(asker, [...new Set(folders)], input.signal)) : undefined;
    if (answer && !answer.ok) return { ok: false, response: { status: 403, ok: false, body: refusalBody(`Not done: ${answer.reason}. Nothing was read or changed.`, 'PROJECT_NOT_ALLOWED', 403) } };
  }
  // The project the caller named, checked once for every handler (workspace/caller-project.ts): refused before any
  // handler reads it; the handler sees only the checked project.
  const projectChecked = checkNamedProjects(controlPlaneContext, input, authenticated);
  if (!projectChecked.ok) return { ok: false, response: { status: 403, ok: false, body: refusalBody(`Not done: ${projectChecked.reason}. Nothing was read or changed.`, 'PROJECT_NOT_ALLOWED', 403) } };
  input = projectChecked.input;
  // Every other folder and file the call names, by the same rules the method catalog's `invoke` applies (it checks
  // again for a call that reaches a handler, and is what the daemon's own in-process calls pass): here before
  // anything else reads the call, so a call that will be refused is never put to the owner first, and a method served
  // only by its route is checked too (control-plane/caller-paths.ts).
  // No rules to read is never no check (caller-paths.ts `CALLER_RULES_ABSENT`): only the owner in person names a folder.
  const pathRules = controlPlaneContext.gatewayMethods.pathRules?.() ?? CALLER_RULES_ABSENT;
  const pathRefusal = callerPathRefusal(descriptor, input.body, input.query,
    { ...(authenticated?.credentialKind ? { credentialKind: authenticated.credentialKind } : {}), ...(authenticated ? { principalId: authenticated.principalId } : {}),
      ...(authenticated?.actor ? { actor: authenticated.actor } : {}),
      ...(input.daemonTurn === true ? { clientKind: 'daemon-turn' } : {}),
      ...(input.context?.call ? { call: input.context.call } : {}) }, pathRules);
  if (pathRefusal !== undefined) return { ok: false, response: { status: 403, ok: false, body: refusalBody(`Not done: ${pathRefusal}. Nothing was read or changed.`, 'PROJECT_NOT_ALLOWED', 403) } };
  // What the call names by id, by the one rule of what a caller may reach (control-plane/caller-reach.ts), here too
  // before anything is put to the owner, and for a method served only by its route; its list answers filtered below.
  const reachRules = controlPlaneContext.gatewayMethods.reachRules?.() ?? CALLER_RULES_ABSENT;
  const reachContext = { ...(authenticated?.credentialKind ? { credentialKind: authenticated.credentialKind } : {}), ...(authenticated ? { principalId: authenticated.principalId } : {}),
    ...(authenticated?.actor ? { actor: authenticated.actor } : {}), ...(input.context?.call ? { call: input.context.call } : {}),
    ...(input.context?.clientKind ? { clientKind: input.context.clientKind } : {}) };
  const reachRefusal = await callerReachRefusal(descriptor.id, input.body, input.query, reachContext, reachRules);
  if (reachRefusal !== undefined) return { ok: false, response: { status: 403, ok: false, body: refusalBody(`Not done: ${reachRefusal}. Nothing was read or changed.`, RECORD_NOT_YOURS, 403) } };
  const reachable = async (answer: unknown): Promise<unknown> => reachableAnswer(descriptor.id, answer, reachContext, reachRules, input.body);
  // The owner's shared things (their mail, calendar, channels, knowledge, money, profile, dates, home, notifications):
  // theirs, their programs' and their own turns'; anyone else's only with the owner's gift of that kind, its first use decided under
  // the owner's mode (control-plane/shared-kinds.ts). Before anything else is decided or run.
  // A public or peer method (an inbound webhook a provider signs, a peer's own call) is admitted by its own proof.
  const shared = descriptor.access === 'public' || descriptor.access === 'remote-peer' ? { ok: true as const }
    : await withFirstUseCall(firstUse, () => sharedKindAdmission(controlPlaneContext.sharedKind ?? daemonSharedKindRule(), descriptor.id, input.body,
      { ...reachContext, ...(context?.actor ? { actor: context.actor } : {}), ...(input.daemonTurn === true ? { daemonTurn: true } : {}) }, input.signal));
  if (!shared.ok) return { ok: false, response: { status: 403, ok: false, body: refusalBody(`Not done: ${shared.reason}. Nothing was read or changed.`, SHARED_KIND_NOT_GIVEN, 403) } };
  // The owner's own Agent program, by who it is: its credential with the registration the daemon issued the Agent
  // process it verified, or a turn the daemon hosts (method-owner-decision.ts `ownersAgentProgram`). The credential
  // alone is a script whoever minted it, and what it says decided its call decides nothing.
  const agentProgram = ownersAgentProgram({ actor: context?.actor, credentialKind: credential ?? undefined,
    registration: input.context?.call?.registration, daemonHosted: input.context?.call?.daemonHosted === true });
  // A run's own answerer decided this call: kept only from the owner's own Agent program (see GatewayMethodCallInput).
  const decidedInRun = input.context?.decidedInRun === true && agentProgram;
  // The program's capability gate decided this call: kept only from the owner's own Agent program.
  const decidedByCapabilityGate = input.context?.decidedByCapabilityGate === true && agentProgram;
  // The Agent's credential is made only for the owner in person (method-owner-decision.ts `mintsAgentCredential`):
  // anyone else asking is refused here, before anything is put to the owner, since no yes of the owner's makes it the asker's.
  const agentCredentialMint = descriptor.id === 'pairing.tokens.create' && input.body !== null && typeof input.body === 'object'
    && (input.body as Record<string, unknown>)['client'] === 'agent';
  if (agentCredentialMint && !mintsAgentCredential({ actor: context?.actor, credentialKind: credential ?? undefined,
    registration: input.context?.call?.registration, daemonHosted: input.context?.call?.daemonHosted === true })) {
    return { ok: false, response: { status: 403, ok: false, body: refusalBody(AGENT_CREDENTIAL_OWNER_ONLY_WORDS, 'OWNER_ONLY', 403) } };
  }
  // Input validation gate: reject a wrong-typed / missing-required body against
  // the verb's typed inputSchema before the handler runs (honest 400, not silent
  // coercion). Only body-carrying invocations are checked, a handler method
  // (no http binding) or a POST/PATCH verb receives its params in the body;
  // GET/DELETE params arrive as query strings that cannot be soundly type-checked.
  const carriesBody = !descriptor.http || descriptor.http.method === 'POST' || descriptor.http.method === 'PATCH';
  if (carriesBody) {
    const invalid = validateInvocationInput(descriptor, input.body);
    if (invalid) {
      return {
        ok: false,
        response: {
          status: 400,
          ok: false,
          body: refusalBody(invalid.detail, invalid.code, 400),
        },
      };
    }
  }
  // The method's risk class, decided as the capability that does the same act would be (method-owner-decision.ts):
  // anyone but the owner's own program with a person's press is handed to the daemon's gate, through `capabilities.run`,
  // which decides it under the owner's mode and runs the call as it came when allowed. Decided here only,
  // once: a call nested in a decided capability, one the owner approved, or one the program's gate decided is not.
  // Who made the capability's act this call is nested in, and how it was decided (read before the mark is spent).
  const upstreamAct = decidedMarkAct(input.decidedUpstream);
  const upstreamCovers = decidedMarkCovers(input.decidedUpstream);
  const spentUpstream = spendCapabilityDecidedMark(input.decidedUpstream);
  // The owner's own terminal program (its registration checked by the router, daemon/program-registrations.ts, on a
  // credential that is the owner's and keeps a person's claim) says its gate decided this call: one decision, the program's.
  const callerFacts: CallerFacts = {
    actor: context?.actor,
    credentialKind: credential,
    registration: input.context?.call?.registration,
    personAsked: context?.explicitUserRequest === true,
    daemonHosted: input.context?.call?.daemonHosted === true,
  };
  // (Any credential of the user: a registration decides nothing, so the program's mark counts with or without one.)
  const ownProgramGate = input.context?.decidedByCapabilityGate === true && ownerHimself(callerFacts);
  const callRisk = methodCallRisk(descriptor, input.body);
  // The capability's decision stands for its nested method only as far as it went: the owner's own press, their yes, or
  // a decision that covered this method's class. A stricter class it did not cover (a setting write admitted under the
  // rules that stores a credential through credentials.set) is decided here, by the method's own class.
  const decidedUpstream = spentUpstream && (callRisk === 'none' || upstreamCovers === undefined
    || upstreamAct?.how === 'press' || upstreamAct?.how === 'yes' || upstreamAct?.how === 'carried' || upstreamCovers.has(callRisk));
  // A call with no actor the daemon built (a method reached without a verified principal, or one whose actor is
  // malformed) is never admitted at once, never put to the owner as someone's ask, and never answers: refused.
  if ((callRisk !== 'none' || ANSWER_METHOD_IDS.has(descriptor.id)) && !ownerApproved && !decidedUpstream && !wellFormedActor(context?.actor)) {
    return { ok: false, response: { status: 403, ok: false, body: refusalBody(`${descriptor.id} was not run: the daemon could not name who is calling, and an act the owner decides is never made by nobody. Nothing was changed.`, 'OWNER_ONLY', 403) } };
  }
  // Its first use, decided just now together with it (above), decided it: not decided again.
  const decidedWithFirstUse = firstUse.covered && firstUse.risk === callRisk;
  const putToOwner = methodCallPutToOwner({
    ...callerFacts, methodId: descriptor.id, risk: callRisk, ownerApproved, decidedUpstream: decidedUpstream || decidedWithFirstUse, decidedInRun,
    decidedByProgramGate: decidedByCapabilityGate || ownProgramGate, agentCredentialMint,
  });
  // A method whose class depends on its value is told whether the rule admits this caller at once; when its handler
  // finds the value is the owner's to decide for a caller it does not admit, the same call comes back here held.
  const ownerAdmitted = ownerApproved || decidedUpstream || decidedWithFirstUse || decidedInRun || decidedByCapabilityGate || ownProgramGate
    || callerAdmitted(callerFacts, callRisk === 'none' ? 'loosens-a-protection' : callRisk);
  // Answering a question addressed to the owner is never itself a question: the owner's own press or sign-in answers at
  // once, anyone else is refused outright (method-owner-decision.ts `ownerAnswers`).
  // Nested in a capability run, it answers only when that run's caller was admitted as the owner answering (or it ran
  // on the owner's own press or yes): a run decided any other way (under the mode, by a program's gate) answers nothing.
  const upstreamAnswered = spentUpstream && nestedAnswerAdmitted({ covers: upstreamCovers, how: upstreamAct?.how });
  // The owner's own device answers an approval some other caller raised: its answer goes on to the approval route,
  // whose viewer refuses a question it, or a credential made from it, raised (approval-actions.ts). Nothing else.
  const deviceAnswering = ownersDevice(callerFacts) && OWNER_DEVICE_ANSWER_METHOD_IDS.has(descriptor.id);
  if (ANSWER_METHOD_IDS.has(descriptor.id) && !ownerApproved && !deviceAnswering && !ownerAnswers(callerFacts, { decidedInRun, decidedUpstream: upstreamAnswered })) {
    return { ok: false, response: { status: 403, ok: false, body: refusalBody(OWNER_ANSWERS_ONLY_WORDS, OWNER_ANSWERS_ONLY, 403) } };
  }
  const heldMethod = putToOwner === undefined && input.ownerDecisionNeeded !== true ? undefined : { id: descriptor.id, body: input.body ?? {}, query: input.query ?? {} };
  if (heldMethod && !controlPlaneContext.gatewayMethods.hasHandler(CAPABILITY_RUN_METHOD)) {
    return { ok: false, response: { status: 403, ok: false, body: refusalBody(`${descriptor.id} was not run: it ${METHOD_RISK_WORDS[putToOwner ?? (callRisk === 'none' ? 'owner-act' : callRisk)]}, so it is the owner's to decide, and this daemon has no way to ask the owner. Nothing was changed.`, 'OWNER_ONLY', 403) } };
  }
  return {
    ok: true,
    admitted: {
      input,
      descriptor,
      context,
      authenticated,
      granted,
      ownerApproved,
      runsCapability,
      firstUse,
      reachable,
      decidedInRun,
      decidedByCapabilityGate,
      upstreamAct,
      callerFacts,
      ownerAdmitted,
      heldMethod,
    },
  };
}
