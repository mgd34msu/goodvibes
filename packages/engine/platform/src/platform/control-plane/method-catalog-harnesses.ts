/**
 * method-catalog-harnesses.ts
 *
 * Operator RPC method descriptors for interactive ToS-safe hosted CLI harness
 * discovery and per-session selection (`harnesses.list`, `harnesses.select`).
 *
 * Like `acp.*` and `sessions.hosted.*`, these declare `transport: ['ws']` and
 * are served through `/api/control-plane/methods/{id}/invoke` and WebSocket.
 */
import { HOSTED_HARNESS_SELECTION_IDS } from '../harnesses/types.js';
import type { GatewayMethodDescriptor } from './method-catalog-shared.js';
import {
  BOOLEAN_SCHEMA,
  STRING_SCHEMA,
  arraySchema,
  methodDescriptor,
  objectSchema,
  stringEnumSchema,
} from './method-catalog-shared.js';

const HARNESS_SELECTION_SCHEMA = stringEnumSchema(HOSTED_HARNESS_SELECTION_IDS);

const HARNESS_TRANSPORT_SCHEMA = stringEnumSchema([
  'native',
  'claude-agent-sdk',
  'codex-app-server',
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
      { code: 'HARNESS_NOT_AVAILABLE', status: 404, meaning: 'The requested CLI harness binary is not installed in PATH or known install directories.' },
      { code: 'SESSION_NOT_FOUND', status: 404, meaning: 'The named session does not exist.' },
      { code: 'SESSION_BUSY', status: 409, meaning: 'The named session currently has a turn in flight and cannot switch harness until it finishes.' },
      { code: 'SESSION_CLOSED', status: 409, meaning: 'The named chat session is closed and cannot change harness.' },
      { code: 'SESSION_TERMINATED', status: 409, meaning: 'The named hosted session has already ended and cannot change harness.' },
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
];
