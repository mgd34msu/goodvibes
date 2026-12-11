import {
  ApprovalScopeSchema,
  DRIVER_IDS,
  DriverIdSchema,
  EventEnvelopeSchema,
  PERMISSION_MODES,
  PermissionModeSchema,
  SessionEventSchema,
  WsClientFrameSchema,
  WsServerFrameSchema,
} from '../packages/contracts/src/index.ts';

const REQUIRED_DRIVERS = ['native', 'claude-code', 'codex', 'opencode', 'muse', 'acp', 'antigravity'] as const;
const REQUIRED_MODES = ['ask', 'jev-decides', 'plan', 'just-vibes', 'yolo'] as const;

let errors = 0;
const assertCheck = (cond: boolean, msg: string): void => {
  if (!cond) {
    console.error(`CONTRACT VIOLATION: ${msg}`);
    errors += 1;
  }
};

for (const id of REQUIRED_DRIVERS) {
  assertCheck((DRIVER_IDS as readonly string[]).includes(id), `Missing required driver ID "${id}"`);
  assertCheck(DriverIdSchema.safeParse(id).success, `DriverIdSchema failed for "${id}"`);
}
assertCheck(!DriverIdSchema.safeParse('unknown-driver').success, 'DriverIdSchema accepted invalid driver');

for (const mode of REQUIRED_MODES) {
  assertCheck((PERMISSION_MODES as readonly string[]).includes(mode), `Missing required permission mode "${mode}"`);
  assertCheck(PermissionModeSchema.safeParse(mode).success, `PermissionModeSchema failed for "${mode}"`);
}
assertCheck(!PermissionModeSchema.safeParse('invalid-mode').success, 'PermissionModeSchema accepted invalid mode');

for (const scope of ['once', 'session', 'workspace', 'always']) {
  assertCheck(ApprovalScopeSchema.safeParse(scope).success, `ApprovalScopeSchema failed for "${scope}"`);
}

assertCheck(
  WsClientFrameSchema.safeParse({ kind: 'rpc.request', requestId: 'req_1', method: 'shell.snapshot', params: {} }).success,
  'WsClientFrameSchema failed valid rpc.request',
);
assertCheck(
  WsServerFrameSchema.safeParse({ kind: 'rpc.response', requestId: 'req_1', ok: true, result: { ok: true } }).success,
  'WsServerFrameSchema failed valid rpc.response',
);
assertCheck(
  SessionEventSchema.safeParse({
    type: 'settings.updated',
    permissionMode: 'jev-decides',
    defaultDriver: 'native',
    providerDrivers: {},
  }).success,
  'SessionEventSchema failed valid settings.updated event',
);
assertCheck(
  EventEnvelopeSchema.safeParse({
    seq: 1,
    eventId: 'ev_1',
    ts: Date.now(),
    event: {
      type: 'settings.updated',
      permissionMode: 'ask',
      defaultDriver: 'native',
      providerDrivers: {},
    },
  }).success,
  'EventEnvelopeSchema failed valid envelope',
);

if (errors > 0) {
  console.error(`contracts:check FAILED (${errors} violation(s)).`);
  process.exit(1);
}
console.log(`contracts:check OK (${DRIVER_IDS.length} drivers, ${PERMISSION_MODES.length} permission modes, WS/RPC & event schemas verified).`);
