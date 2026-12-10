/**
 * method-catalog-harnesses.ts
 *
 * Operator RPC method descriptors for interactive ToS-safe hosted CLI harness
 * discovery, per-session selection, in-app subscription sign-in/out, live
 * subscription quota polling, and dynamic model/effort discovery:
 * - `harnesses.list`, `harnesses.select`
 * - `harnesses.auth.status`, `harnesses.auth.start`, `harnesses.auth.submitCode`,
 *   `harnesses.auth.cancel`, `harnesses.auth.logout`
 * - `harnesses.usage`, `harnesses.models`
 *
 * Like `acp.*` and `sessions.hosted.*`, these declare `transport: ['ws']` and
 * are served through `/api/control-plane/methods/{id}/invoke` and WebSocket.
 */
import { HOSTED_HARNESS_SELECTION_IDS } from '../harnesses/types.js';
import type { GatewayMethodDescriptor } from './method-catalog-shared.js';
import {
  BOOLEAN_SCHEMA,
  NUMBER_SCHEMA,
  STRING_SCHEMA,
  arraySchema,
  methodDescriptor,
  objectSchema,
  stringEnumSchema,
} from './method-catalog-shared.js';

const HARNESS_SELECTION_SCHEMA = stringEnumSchema(HOSTED_HARNESS_SELECTION_IDS);

const HARNESS_ID_SCHEMA = stringEnumSchema([
  'claude-code',
  'codex',
  'antigravity',
  'muse',
  'opencode',
  'acp',
]);

const MANAGED_AUTH_HARNESS_ID_SCHEMA = stringEnumSchema([
  'claude-code',
  'antigravity',
]);

const HARNESS_TRANSPORT_SCHEMA = stringEnumSchema([
  'native',
  'claude-agent-sdk',
  'claude-cli',
  'codex-app-server',
  'muse-msp',
  'opencode-http',
  'acp',
]);

const HARNESS_OPTION_SCHEMA = objectSchema({
  id: HARNESS_SELECTION_SCHEMA,
  title: STRING_SCHEMA,
  transport: HARNESS_TRANSPORT_SCHEMA,
  available: BOOLEAN_SCHEMA,
  binaryPath: STRING_SCHEMA,
  setupNote: STRING_SCHEMA,
}, ['id', 'title', 'transport', 'available']);

const HARNESS_AUTH_METHOD_SCHEMA = objectSchema({
  id: STRING_SCHEMA,
  name: STRING_SCHEMA,
  description: STRING_SCHEMA,
}, ['id', 'name', 'description']);

const HARNESS_AUTH_FLOW_PHASE_SCHEMA = stringEnumSchema([
  'idle',
  'starting',
  'waiting',
  'verifying',
  'succeeded',
  'failed',
  'cancelled',
]);

const HARNESS_AUTH_FLOW_SCHEMA = objectSchema({
  flowId: STRING_SCHEMA,
  harnessId: HARNESS_ID_SCHEMA,
  profileId: STRING_SCHEMA,
  methodId: STRING_SCHEMA,
  phase: HARNESS_AUTH_FLOW_PHASE_SCHEMA,
  authorizationUrl: STRING_SCHEMA,
  acceptsCode: BOOLEAN_SCHEMA,
  message: STRING_SCHEMA,
  expiresAt: STRING_SCHEMA,
}, ['flowId', 'harnessId', 'profileId', 'methodId', 'phase', 'acceptsCode']);

const HARNESS_AUTH_ACCOUNT_SCHEMA = objectSchema({
  email: STRING_SCHEMA,
  subscriptionType: STRING_SCHEMA,
  planLabel: STRING_SCHEMA,
  tokenSource: STRING_SCHEMA,
  apiKeySource: STRING_SCHEMA,
});

const HARNESS_USAGE_WINDOW_SCHEMA = objectSchema({
  id: STRING_SCHEMA,
  kind: stringEnumSchema(['session', 'weekly', 'spend', 'other']),
  label: STRING_SCHEMA,
  usedPercent: NUMBER_SCHEMA,
  resetsAt: STRING_SCHEMA,
  windowDurationMins: NUMBER_SCHEMA,
}, ['id', 'kind', 'label', 'usedPercent']);

const HARNESS_DISCOVERED_MODEL_SCHEMA = objectSchema({
  id: STRING_SCHEMA,
  resolvedModel: STRING_SCHEMA,
  name: STRING_SCHEMA,
  description: STRING_SCHEMA,
  isDefault: BOOLEAN_SCHEMA,
  effortLevels: arraySchema(STRING_SCHEMA),
  defaultEffort: STRING_SCHEMA,
}, ['id', 'name']);

export const builtinGatewayHarnessMethodDescriptors: readonly GatewayMethodDescriptor[] = [
  methodDescriptor({
    id: 'harnesses.list',
    title: 'List Hosted CLI Harnesses',
    description: 'Read-only discovery of all supported interactive session harnesses (GoodVibes Native, Claude Code, Codex, Antigravity agy, OpenCode, ACP) with availability, resolved binary paths, and the active harness selected for an optional sessionId. Never executes vendor binaries, never reads vendor credentials, and makes zero network requests.',
    category: 'acp',
    effects: ['sessions.read'],
    transport: ['ws'],
    inputSchema: objectSchema({
      sessionId: STRING_SCHEMA,
    }),
    outputSchema: objectSchema({
      harnesses: arraySchema(HARNESS_OPTION_SCHEMA),
      activeHarness: HARNESS_SELECTION_SCHEMA,
      sessionId: STRING_SCHEMA,
    }, ['harnesses', 'activeHarness']),
  }),
  methodDescriptor({
    id: 'harnesses.select',
    title: 'Select Hosted CLI Harness for a Session',
    description: 'Set or clear the active hosted CLI harness for a session (`native` restores GoodVibes Native; `claude-code`, `codex`, `antigravity`, `opencode`, or `acp` routes subsequent session turns through HostedHarnessManager with approvals bridged to the daemon approval broker).',
    category: 'acp',
    effects: ['sessions.write'],
    transport: ['ws'],
    risk: 'loosens-a-protection',
    repeat: 'safe',
    errorCodes: [
      { code: 'INVALID_ARGUMENT', status: 400, meaning: 'sessionId or harness is missing or not one of the supported harness ids.' },
      { code: 'CROSS_PROVIDER_HARNESS_MISMATCH', status: 400, meaning: 'The requested CLI harness does not support the session active model provider.' },
      { code: 'HARNESS_NOT_AVAILABLE', status: 404, meaning: 'The requested CLI harness binary is not installed in PATH or known install directories.' },
      { code: 'SESSION_NOT_FOUND', status: 404, meaning: 'The named session does not exist.' },
      { code: 'SESSION_BUSY', status: 409, meaning: 'The named session currently has a turn in flight and cannot switch harness until it finishes.' },
      { code: 'SESSION_CLOSED', status: 409, meaning: 'The named chat session is closed and cannot change harness.' },
      { code: 'HOSTED_SESSION_TERMINATED', status: 409, meaning: 'The named hosted session has already ended and cannot change harness.' },
    ],
    inputSchema: objectSchema({
      sessionId: STRING_SCHEMA,
      harness: HARNESS_SELECTION_SCHEMA,
    }, ['sessionId', 'harness']),
    outputSchema: objectSchema({
      sessionId: STRING_SCHEMA,
      harness: HARNESS_SELECTION_SCHEMA,
      previousHarness: HARNESS_SELECTION_SCHEMA,
      available: BOOLEAN_SCHEMA,
      binaryPath: STRING_SCHEMA,
    }, ['sessionId', 'harness', 'previousHarness', 'available']),
  }),
  methodDescriptor({
    id: 'harnesses.auth.status',
    title: 'Get Hosted Harness Sign-In Status',
    description: 'Check subscription sign-in status, available sign-in methods, account summary, and any active in-app login flow for a hosted CLI harness (`claude-code` or `antigravity`) and optional profileId. Never reads or returns credential tokens.',
    category: 'providers',
    effects: ['providers.read'],
    transport: ['ws'],
    inputSchema: objectSchema({
      harness: HARNESS_ID_SCHEMA,
      profileId: STRING_SCHEMA,
    }, ['harness']),
    outputSchema: objectSchema({
      harnessId: HARNESS_ID_SCHEMA,
      profileId: STRING_SCHEMA,
      loggedIn: BOOLEAN_SCHEMA,
      available: BOOLEAN_SCHEMA,
      binaryPath: STRING_SCHEMA,
      account: HARNESS_AUTH_ACCOUNT_SCHEMA,
      authMethods: arraySchema(HARNESS_AUTH_METHOD_SCHEMA),
      activeFlow: HARNESS_AUTH_FLOW_SCHEMA,
      message: STRING_SCHEMA,
    }, ['harnessId', 'profileId', 'loggedIn', 'available', 'authMethods']),
  }),
  methodDescriptor({
    id: 'harnesses.auth.start',
    title: 'Start Hosted Harness OAuth Sign-In',
    description: 'Start an in-app subscription OAuth sign-in flow using the locally installed official CLI (`claude auth login` or `agy acp --login`), returning a validated authorizationUrl to open in a browser and whether a one-time code should be pasted back via harnesses.auth.submitCode. Admin.',
    category: 'providers',
    effects: ['providers.administer'],
    transport: ['ws'],
    risk: 'none',
    repeat: 'safe',
    errorCodes: [
      { code: 'INVALID_ARGUMENT', status: 400, meaning: 'harness or methodId is unsupported.' },
      { code: 'HARNESS_NOT_AVAILABLE', status: 404, meaning: 'The requested CLI binary is not installed.' },
    ],
    inputSchema: objectSchema({
      harness: MANAGED_AUTH_HARNESS_ID_SCHEMA,
      methodId: STRING_SCHEMA,
      profileId: STRING_SCHEMA,
      sameMachine: BOOLEAN_SCHEMA,
    }, ['harness']),
    outputSchema: HARNESS_AUTH_FLOW_SCHEMA,
  }),
  methodDescriptor({
    id: 'harnesses.auth.submitCode',
    title: 'Submit Hosted Harness OAuth Code',
    description: 'Deliver the one-time authorization code or callback URL shown after signing in to an active harnesses.auth.start flow (`claude-code` or `antigravity`). Admin.',
    category: 'providers',
    effects: ['providers.administer'],
    transport: ['ws'],
    risk: 'none',
    repeat: 'unsafe',
    errorCodes: [
      { code: 'INVALID_ARGUMENT', status: 400, meaning: 'harness, flowId, or code is missing or rejected.' },
    ],
    inputSchema: objectSchema({
      harness: MANAGED_AUTH_HARNESS_ID_SCHEMA,
      flowId: STRING_SCHEMA,
      code: STRING_SCHEMA,
      profileId: STRING_SCHEMA,
    }, ['harness', 'flowId', 'code']),
    outputSchema: HARNESS_AUTH_FLOW_SCHEMA,
  }),
  methodDescriptor({
    id: 'harnesses.auth.cancel',
    title: 'Cancel Hosted Harness Sign-In Flow',
    description: 'Cancel an active in-app OAuth sign-in flow for a hosted CLI harness and terminate its login child process. Admin.',
    category: 'providers',
    effects: ['providers.administer'],
    transport: ['ws'],
    risk: 'none',
    repeat: 'safe',
    inputSchema: objectSchema({
      harness: MANAGED_AUTH_HARNESS_ID_SCHEMA,
      flowId: STRING_SCHEMA,
      profileId: STRING_SCHEMA,
    }, ['harness']),
    outputSchema: objectSchema({
      cancelled: BOOLEAN_SCHEMA,
    }, ['cancelled']),
  }),
  methodDescriptor({
    id: 'harnesses.auth.logout',
    title: 'Sign Out of Hosted Harness',
    description: 'Sign out a hosted CLI harness profile (`claude auth logout` for Claude Code or removing isolated profile OAuth tokens for Antigravity) and clear cached usage/model probes. Admin.',
    category: 'providers',
    effects: ['providers.administer'],
    transport: ['ws'],
    risk: 'none',
    repeat: 'safe',
    inputSchema: objectSchema({
      harness: MANAGED_AUTH_HARNESS_ID_SCHEMA,
      profileId: STRING_SCHEMA,
    }, ['harness']),
    outputSchema: objectSchema({
      ok: BOOLEAN_SCHEMA,
      message: STRING_SCHEMA,
    }, ['ok', 'message']),
  }),
  methodDescriptor({
    id: 'harnesses.usage',
    title: 'Get Hosted Harness Subscription Quota Limits',
    description: 'Read live subscription quota windows (5-hour session, weekly, per-model, or spend limits) for Claude Code (via local Agent SDK initialization + usage IPC) or Antigravity (via isolated `agy usage --json`), with caching and optional forceRefresh.',
    category: 'providers',
    effects: ['providers.read'],
    transport: ['ws'],
    inputSchema: objectSchema({
      harness: HARNESS_ID_SCHEMA,
      profileId: STRING_SCHEMA,
      forceRefresh: BOOLEAN_SCHEMA,
    }, ['harness']),
    outputSchema: objectSchema({
      harnessId: HARNESS_ID_SCHEMA,
      profileId: STRING_SCHEMA,
      checkedAt: STRING_SCHEMA,
      windows: arraySchema(HARNESS_USAGE_WINDOW_SCHEMA),
      unavailableReason: stringEnumSchema(['unsupported', 'unauthenticated', 'probeFailed']),
      message: STRING_SCHEMA,
    }, ['harnessId', 'profileId', 'checkedAt', 'windows']),
  }),
  methodDescriptor({
    id: 'harnesses.models',
    title: 'Discover Hosted Harness Models & Effort Levels',
    description: 'Dynamically discover offered models and per-model effort/thinking levels for Claude Code (from SDK initializationResult) or Antigravity (from ACP session configOptions), with caching and optional forceRefresh.',
    category: 'providers',
    effects: ['providers.read'],
    transport: ['ws'],
    inputSchema: objectSchema({
      harness: HARNESS_ID_SCHEMA,
      profileId: STRING_SCHEMA,
      forceRefresh: BOOLEAN_SCHEMA,
    }, ['harness']),
    outputSchema: objectSchema({
      harnessId: HARNESS_ID_SCHEMA,
      profileId: STRING_SCHEMA,
      models: arraySchema(HARNESS_DISCOVERED_MODEL_SCHEMA),
    }, ['harnessId', 'profileId', 'models']),
  }),
];
