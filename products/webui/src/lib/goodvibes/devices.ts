import type { OperatorMethodInput, OperatorMethodOutput } from '@goodvibes/engine/contracts';
import { invokeGatewayMethod, invokeOperator } from './transport';

// ─── Web Push (push.*) ───────────────────────────────────────────────────────
// The daemon never returns a subscription's endpoint or keys: the read shape is the
// redacted public view (origin and a hash). The browser holds the full endpoint and keys
// only transiently, from its own PushManager, to hand to push.subscriptions.create.

export type PushSubscriptionCreateInput = OperatorMethodInput<'push.subscriptions.create'>;
export type PushSubscriptionKeys = PushSubscriptionCreateInput['keys'];
/** Reconcile heals the daemon's record for a device it already knows, so `deviceId` is required here. */
export type PushSubscriptionReconcileInput = OperatorMethodInput<'push.subscriptions.reconcile'>;
export type PublicPushSubscription = OperatorMethodOutput<'push.subscriptions.list'>['subscriptions'][number];
/** This operator's push devices and the most recent device the daemon removed, with why. */
export type PushSubscriptionListResult = OperatorMethodOutput<'push.subscriptions.list'>;
export type PushSubscriptionRemoval = NonNullable<PushSubscriptionListResult['lastRemoval']>;
/** What reconcile changed: created, endpoint-updated, keys-updated or unchanged. */
export type PushReconcileDrift = OperatorMethodOutput<'push.subscriptions.reconcile'>['drift'];

// ─── Pairing (pairing.tokens.*, pairing.handoff.*, pairing.posture.get) ──────
// The literal token string comes back only once, at mint time; list, rename and delete
// see the redacted view (id, name, timestamps).

export type PublicPairingToken = OperatorMethodOutput<'pairing.tokens.list'>['tokens'][number];
export type PublicRelayCode = OperatorMethodOutput<'relay.codes.list'>['codes'][number];
/** A device asking to pair as a node (a phone, a peer daemon), waiting for the owner's approve or reject. */
export type RemotePairRequest = OperatorMethodOutput<'remote.pair.requests.list'>['requests'][number];
/** An origin's TLS/capability posture: each browser-gated capability is available or carries the daemon's own reason. */
export type OriginPosture = OperatorMethodOutput<'pairing.posture.get'>['posture'];
export type PairingHandoffCompleteInput = OperatorMethodInput<'pairing.handoff.complete'>;
type PairingHandoffAccept = NonNullable<PairingHandoffCompleteInput['accept']>;
export type PairingHandoffCompleteNotificationsAccept = NonNullable<PairingHandoffAccept['notifications']>;
export type PairingHandoffCompletePasskeyAccept = NonNullable<PairingHandoffAccept['passkey']>;
/** One accepted offer's outcome, never silently half-applied. */
export type PairingHandoffOutcome = OperatorMethodOutput<'pairing.handoff.complete'>['results'][number];

// ─── WebAuthn step-up (stepup.*) ─────────────────────────────────────────────

/** A minted, short-lived, single-use challenge for navigator.credentials.get. */
export type StepUpMintChallengeResult = OperatorMethodOutput<'stepup.challenge.mint'>;
/** A passkey the daemon will verify step-up assertions against. */
export type StepUpRegisterCredentialInput = OperatorMethodInput<'stepup.credentials.register'>;
/** One registered step-up passkey as the daemon reports it (no key material). */
export type StepUpCredentialSummary = OperatorMethodOutput<'stepup.credentials.list'>['credentials'][number];

// stepup.*, the WebAuthn step-up ceremony's two server verbs. mintChallenge is the
// bootstrap call the relay gate exempts from step-up (it is the prerequisite for
// producing an assertion); registerCredential persists this device's passkey public
// key so the daemon can verify later assertions. All four are REST-routed and
// resolve through invokeOperator.
export const stepupClient = {
  mintChallenge: (input?: OperatorMethodInput<'stepup.challenge.mint'>, signal?: AbortSignal): Promise<StepUpMintChallengeResult> =>
    invokeOperator('stepup.challenge.mint', input ?? {}, signal),
  registerCredential: (input: StepUpRegisterCredentialInput) =>
    invokeOperator('stepup.credentials.register', input),
  // The daemon's registered passkeys (admin-only).
  listCredentials: (signal?: AbortSignal) =>
    invokeOperator('stepup.credentials.list', {}, signal),
  removeCredential: (credentialId: string) =>
    invokeOperator('stepup.credentials.remove', { credentialId }),
};

// push.* (Web Push), ws-only, generic-invoke. The PWA reads the public VAPID key,
// registers/lists/removes its own browser subscription, and can send itself a live
// test push. Every capability URL and key stays off the wire; the daemon hands back
// the redacted view.
export const pushClient = {
  vapidKey: () => invokeGatewayMethod('push.vapid.get', {}),
  subscribe: (input: PushSubscriptionCreateInput) => invokeGatewayMethod('push.subscriptions.create', input),
  list: (): Promise<PushSubscriptionListResult> => invokeGatewayMethod('push.subscriptions.list', {}),
  unsubscribe: (subscriptionId: string) => invokeGatewayMethod('push.subscriptions.delete', { subscriptionId }),
  verify: (subscriptionId: string) => invokeGatewayMethod('push.subscriptions.verify', { subscriptionId }),
  // reconcile: the reconcile-on-open self-heal call, see
  // reconcilePushSubscriptionOnOpen in lib/push/push-client.ts.
  reconcile: (input: PushSubscriptionReconcileInput) => invokeGatewayMethod('push.subscriptions.reconcile', input),
};

// ─── Pairing (pairing.tokens.*, pairing.handoff.*, pairing.posture.get) ──────
//
// Per-device revocable pairing tokens: each paired surface (a phone, a second
// laptop, …) gets its OWN named token, so revoking one device never signs out
// every other device. ws-only, generic-invoke.
//
// handoff.* is the QR/deep-link bundle: create mints a per-device token AND
// an offer set (notifications/relay/passkey, each independently declinable)
// in one pass; complete drives the accepted offers. See usePairingHandoff
// (src/hooks/usePairingHandoff.ts) for the client flow.
export const pairingClient = {
  tokens: {
    list: () => invokeGatewayMethod('pairing.tokens.list', {}),
    create: (name: string) => invokeGatewayMethod('pairing.tokens.create', { name }),
    // migrate: mint a new per-device token for a client still on the legacy
    // shared token, without yet revoking it. Minted through the API, so the token
    // is an automation token, never your device: a browser becomes your own with the
    // sign-in code your own screen shows (Settings, Paired devices, "Make this browser yours").
    migrate: (name: string) => invokeGatewayMethod('pairing.tokens.migrate', { name }),
    rename: (id: string, name: string) => invokeGatewayMethod('pairing.tokens.rename', { id, name }),
    delete: (id: string) => invokeGatewayMethod('pairing.tokens.delete', { id }),
    // revokeShared: once every device has its own token, this ends every
    // copy of the shared token devices hold; the daemon replaces it with a
    // value only its own machine's apps read. legacySharedRevoked also comes
    // back on tokens.list, so a caller can render whether this happened.
    revokeShared: () => invokeGatewayMethod('pairing.tokens.revokeShared', {}),
  },
  handoff: {
    // forThisMachine: a code for a browser on the daemon's own machine, asked for
    // when the daemon answers that a phone could not open one.
    create: (name: string, offers?: readonly string[], forThisMachine = false) =>
      invokeGatewayMethod('pairing.handoff.create', {
        name,
        ...(offers && offers.length > 0 ? { offers } : {}),
        ...(forThisMachine ? { forThisMachine: true } : {}),
      }),
    complete: (input: PairingHandoffCompleteInput) => invokeGatewayMethod('pairing.handoff.complete', input),
  },
  // posture.get: the same honest TLS/capability read outside a pairing exchange, a
  // surface passes ITS OWN current origin (usePairingHandoff, useOriginPosture pass
  // window.location.origin) so the labels describe wherever it is actually running,
  // not wherever the daemon's configured web origin happens to be.
  posture: {
    get: (origin?: string) => invokeGatewayMethod('pairing.posture.get', origin ? { origin } : {}),
  },
};

// Per-device relay codes: every relay pairing carries a code of its own, so one
// phone is cut off the relay without touching any other. ws-only, generic-invoke.
export const relayClient = {
  codes: {
    list: () => invokeGatewayMethod('relay.codes.list', {}),
    revoke: (id: string) => invokeGatewayMethod('relay.codes.revoke', { id }),
  },
};

// Devices asking to pair as a node (Settings, Devices, Phone node on another browser, a
// peer daemon): listed with what they announce, then approved or rejected by the owner.
// approve refuses with 409 REMOTE_PAIR_REPLACES_PEER when the request names an existing
// peer; it is sent again with confirmReplace only after the owner says it is that device.
export const remoteClient = {
  pairRequests: {
    list: () => invokeGatewayMethod('remote.pair.requests.list', {}),
    approve: (requestId: string, confirmReplace = false) =>
      invokeGatewayMethod('remote.pair.requests.approve', confirmReplace ? { requestId, confirmReplace: true } : { requestId }),
    reject: (requestId: string) => invokeGatewayMethod('remote.pair.requests.reject', { requestId }),
  },
};

// tailscale.get / tailscale.serve.run: the one confirmed action behind a "needs
// https, available via tailscale" label. get is a read-only probe (binary present,
// logged in, MagicDNS name, the https URL serve would yield, the last serve
// receipt); a surface offers the action only when it reports a usable environment.
// serve.run is the one state-changing tailscale command the daemon runs, only from
// this explicit verb, with a receipt either way; on success web.publicBaseUrl
// becomes the same https URL. serve.stop turns that serve off and puts
// web.publicBaseUrl back when it still names the tailnet URL. ws-only, generic-invoke.
export const tailscaleClient = {
  get: () => invokeGatewayMethod('tailscale.get', {}),
  serveRun: () => invokeGatewayMethod('tailscale.serve.run', {}),
  serveStop: () => invokeGatewayMethod('tailscale.serve.stop', {}),
};
