// Proves: Domain 3 daemon, control-plane, fleet, cluster, MCP, and relay security boundaries hold against cross-project leaks, replay/amplification, cross-daemon injection, traversal/flag injection, revoked SSE persistence, cross-origin cookie renewal, and conformance-stub crashes.
// Red when: registerFleetControlGatewayMethods throws on stub registries; work.list leaves prepared recovery-required runs stuck in starting; AuthoritySync accepts stale timestamps, replayed AUTH_PART without matching pull nonce, or floods AUTH_PULL; RelayHub allows cross-daemon frame injection or leaks slots on throwing client sockets; service.serviceName accepts traversal or flags; fleet/automation listings leak cross-project records; MCP SSE stays open after principal revocation; or GET /api/control-plane/auth renews a cookie for a foreign Origin.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CALL_CLIENT_HOST_HEADER,
  CALL_CLIENT_PID_HEADER,
  CALL_CLIENT_PROGRAM_HEADER,
  createDaemonControlRouteHandlers,
  createDaemonKnowledgeRouteHandlers,
  createDaemonRuntimeAutomationRouteHandlers,
  createDaemonTelemetryRouteHandlers,
  createRelayDaemonRegistration,
  RelayHub,
  scopeMatches,
  withRecordReach,
  type DaemonKnowledgeRouteContext,
  type DaemonRuntimeRouteContext,
  type RelayClientWebSocket,
  type RelayServerSocket,
} from '../daemon-api/src/index.js';
import { noticeWaiting, WAITING_LINES_HEADER } from '../daemon-api/src/control-routes.js';
import { parseStrictContentLength as parseDaemonContentLength } from '../daemon-api/src/content-length.js';
import { createArtifactFromUploadRequest, describeArtifactUpload } from '../daemon-api/src/artifact-upload.js';
import { intersectScopes } from '../daemon-api/src/route-helpers.js';
import { createBrowserJudgmentHttpHandler } from '../daemon-api/src/browser-judgment-routes.js';
import { registerTailscaleGatewayMethods, verifyHttpsAnswers } from '../platform/src/platform/control-plane/routes/tailscale.js';
import { assertLoopbackCdpEndpoint } from '../platform/src/platform/control-plane/routes/browser.js';
import { cdpEndpointCandidates, cdpEndpointOrigin, firstReachableCdpEndpoint } from '../platform/src/platform/browser/browser-cdp.js';
import { BrowserNetworkGuard } from '../platform/src/platform/browser/browser-network-guard.js';
import { checkDestination, classifyResolvedAddress, egress } from '../platform/src/platform/runtime/network/destination.js';
import { isLoopbackHost, isPrivateNetworkHost } from '../transport-http/src/private-network.js';
import { classifyHostTrustTier } from '../platform/src/platform/tools/fetch/trust-tiers.js';
import { safeResponseText } from '../platform/src/platform/cloudflare/utils.js';
import { AcmeClient, newAccountKey, validateAcmeResourceUrl } from '../platform/src/platform/daemon/lan-https/acme.js';
import { DiscordIntegration } from '../platform/src/platform/integrations/discord.js';
import { SlackIntegration } from '../platform/src/platform/integrations/slack.js';
import { applyDiscordTagEffects } from '../platform/src/platform/intake/triage/tagger/discord.js';
import { createUntrustedContentPort, UntrustedContentLedger } from '../platform/src/platform/security/untrusted-content.js';
import { probeBuiltinCredentials } from '../platform/src/platform/channels/builtin/credential-probe.js';
import type { BuiltinChannelRuntimeDeps } from '../platform/src/platform/channels/builtin/shared.js';
import { createFleetCleanHandler } from '../platform/src/platform/control-plane/routes/fleet-clean.js';
import { registerFleetCheckpointsSearchGatewayMethods } from '../platform/src/platform/control-plane/routes/register-fleet-checkpoints-search.js';
import { resolveResourceUrl } from '../platform/src/platform/calendar/caldav-gateway-config.js';
import { GatewayVerbError } from '../platform/src/platform/control-plane/routes/gateway-verb-error.js';
import { ownBrowserOrigins } from '../platform/src/platform/daemon/http/browser-origin.js';
import { isPlaceholderHostname, normalizeHostname } from '../platform/src/platform/cloudflare/utils.js';
import { listGraphCalendars } from '../platform/src/platform/calendar/microsoft-graph-api.js';
import { CalendarApiError } from '../platform/src/platform/calendar/calendar-api-shared.js';
import { watchDefinitionFromValues, WatchValuesError } from '../platform/src/platform/triggers/watch-definition.js';
import { hostModeForHostname } from '../platform/src/platform/support/service-posture.js';
import {
  createRelayPairingPayload,
  decodeControlFrame,
  decodeTunnelFrame,
  encodeControlFrame,
  encodeTunnelFrame,
  encodeUtf8,
  framePipePayload,
  generateRelayIdentity,
  proveRelayRegistration,
  relayIdentityPublicKeyBase64Url,
  relayIdentityRendezvousId,
  RelaySecureChannel,
  respondToHandshake,
  type RelayChallengeFrame,
  type RelayConnectedFrame,
  type RelayPipeOpenFrame,
} from '../transport-core/src/relay/index.js';
import { createRelayClient, type RelayWebSocketLike } from '../transport-realtime/src/relay-transport.js';
import { createHttpJsonTransport } from '../transport-http/src/http-core.js';
import { ContractError } from '@goodvibes/engine/errors';
import { KnowledgeGraphqlService } from '../platform/src/platform/knowledge/graphql.js';
import { ControlPlaneAuthHelper } from '../platform/src/platform/daemon/control-plane-auth.js';
import { PROGRAM_NONCE_PATH } from '../platform/src/platform/daemon/program-socket.js';
import { bindLocalOrigin } from '../platform/src/platform/daemon/client-address.js';
import { AuthorityRecordFile } from '../platform/src/platform/cluster/authority-record-file.js';
import { AuthoritySync } from '../platform/src/platform/cluster/authority-sync.js';
import { toAuthorityWire } from '../platform/src/platform/cluster/authority-record.js';
import { generateNodeKeyMaterial, sealForMember } from '../platform/src/platform/cluster/group-crypto.js';
import {
  encodeIdentityClassMessage,
  GROUP_MESSAGE_TYPES,
  peekIdentityClassMessage,
} from '../platform/src/platform/cluster/group-membership.js';
import type { GroupStateDocument } from '../platform/src/platform/cluster/group-state.js';
import { MAX_DATAGRAM_SKEW_MS } from '../platform/src/platform/cluster/protocol.js';
import { runtimeSecondaryConfigSettings } from '../platform/src/platform/config/schema-domain-runtime.js';
import { ControlPlaneGateway } from '../platform/src/platform/control-plane/gateway.js';
import { GatewayMethodCatalog } from '../platform/src/platform/control-plane/method-catalog.js';
import { methodListsOf } from '../platform/src/platform/control-plane/record-addresses.js';
import {
  createFleetArchiveFinishedHandler,
  createFleetArchivedListHandler,
  createFleetAttemptsListHandler,
  createFleetAttemptsPickHandler,
  createFleetConflictsListHandler,
  createFleetConflictsResolveHandler,
  createFleetGraphGetHandler,
  type FleetAttemptsController,
  type FleetConflictsDeps,
} from '../platform/src/platform/control-plane/routes/fleet.js';
import {
  registerFleetControlGatewayMethods,
  type FleetControlRegistry,
} from '../platform/src/platform/control-plane/routes/fleet-control.js';
import { registerWorkGatewayMethods, type WorkItemView } from '../platform/src/platform/control-plane/routes/work.js';
import { registerWorkLedgerGatewayMethods } from '../platform/src/platform/control-plane/routes/work-ledger.js';
import { mintedPairingScopes } from '../platform/src/platform/control-plane/routes/pairing.js';
import { PermissionResolver } from '../platform/src/client-auth/permission-resolver.js';
import { parseStrictContentLength, readTextBodyWithinLimit } from '../platform/src/platform/utils/request-body.js';
import { lanHttpsOriginOf } from '../platform/src/platform/pairing/web-origin.js';
import { DaemonControlPlaneHelper, type DaemonControlPlaneContext } from '../platform/src/platform/daemon/control-plane.js';
import { createAuthFailureAudit } from '../platform/src/platform/daemon/auth-failure-audit.js';
import { dispatchPreAuthRoutes } from '../platform/src/platform/daemon/http/router-pre-auth.js';
import { createRouterAdmission, peekBoundedJsonBody } from '../platform/src/platform/daemon/http/router-admission.js';
import { ProjectPlanningRoutes } from '../platform/src/platform/daemon/http/project-planning-routes.js';
import { gateGatewayBinding } from '../platform/src/platform/daemon/http/gateway-binding-gate.js';
import { IdempotentReplayStore, replayKeyedRequest } from '../platform/src/platform/control-plane/idempotent-replay.js';
import { sharedKindsOfScopes } from '../platform/src/platform/daemon/shared-kind-gifts.js';
import { admitGatewayMethodCall } from '../platform/src/platform/daemon/control-plane-admission.js';
import type { DaemonHttpRouterContext } from '../platform/src/platform/daemon/http/router-types.js';
import { bindRequestContext, createRequestContext, requestContextOf } from '../platform/src/platform/daemon/request-context.js';
import { definitionPath, resolveServiceName } from '../platform/src/platform/daemon/service-manager-templates.js';
import { createUniversalHttpMcpHandler, OperatorMcpServer } from '../platform/src/platform/mcp/server/index.js';
import { detectGuidedHttpsOptions } from '../platform/src/platform/remote-access/guided-https.js';
import { RuntimeEventBus } from '../platform/src/platform/runtime/events/index.js';
import { createProcessRegistry, withFleetArchive, type ProcessNode } from '../platform/src/platform/runtime/fleet/index.js';
import { OPERATOR_SESSION_COOKIE_NAME } from '../platform/src/platform/security/http-auth.js';
import { Secret } from '../platform/src/platform/security/secret.js';
import { UserAuthManager } from '../platform/src/platform/security/user-auth.js';
import type { AgentRecord } from '../platform/src/platform/tools/agent/record.js';
import type { WorkLedgerReadClient } from '../platform/src/platform/workflow/work-ledger/index.js';
import { AddressRateLimiter } from '../daemon-api/src/relay-server.js';
import { ArtifactStore } from '../platform/src/platform/artifacts/index.js';
import { createMatrixDeliveryStrategy } from '../platform/src/platform/channels/delivery/strategies-enterprise.js';
import { ConfigManager } from '../platform/src/platform/config/manager.js';
import { ServiceRegistry } from '../platform/src/platform/config/service-registry.js';
import {
  coseP256ToRawPoint,
  derToRawEcdsaSignature,
  verifyStepUpAssertion,
} from '../platform/src/platform/relay/step-up-webauthn.js';
import { StepUpService } from '../platform/src/platform/relay/step-up-service.js';
import { createDiscordDeliveryStrategy } from '../platform/src/platform/channels/delivery/strategies-core.js';
import { deliveryFetch, extractResponseId, requireOkResponse } from '../platform/src/platform/channels/delivery/shared.js';
import { ControlPlaneWebSocketHelper } from '../platform/src/platform/daemon/control-plane-ws.js';
import { defaultTailscaleRunner, TailscaleServeReceiptStore } from '../platform/src/platform/remote-access/tailscale.js';
import { TriggerManager } from '../platform/src/platform/triggers/manager.js';
import { toBase64Url } from '../transport-core/src/relay/index.js';
import { builtinGenerationProviders } from '../platform/src/platform/media/builtin-generation-providers.js';
import { createFeedFetcher } from '../platform/src/platform/calendar/local-calendar.js';
import { addCustomProvider } from '../platform/src/platform/capabilities/builtin/custom-providers.js';
import { CLUSTER_CAPABILITIES } from '../platform/src/platform/capabilities/builtin/cluster.js';
import { readBoundedResponseText } from '../platform/src/platform/utils/bounded-response.js';
import { assertSafeBundleSource, computeSha256, fetchAndVerifyBundle, fetchPinnedPublicText } from '../platform/src/platform/runtime/ecosystem/bundle-pin.js';
import { handlePluginBundlesCommand } from '../terminal-shell/src/plugin-bundles-command.js';
import { HookDispatcher } from '../platform/src/platform/hooks/dispatcher.js';
import { startHostServices } from '../platform/src/platform/runtime/bootstrap-services.js';
import { resolveDaemonTarget } from '../platform/src/platform/runtime/client/daemon-target-resolver.js';
import type { RuntimeServices } from '../platform/src/platform/runtime/services.js';
import {
  createDaemonIdentityProof,
  DAEMON_CHALLENGE_HEADER,
  DAEMON_PROOF_HEADER,
  DAEMON_PROOF_PORT_HEADER,
} from '../platform/src/platform/daemon/identity-proof.js';
import {
  applyConfigWrite,
  applyDaemonConfigWrites,
  probeDaemonIdentity,
  readDaemonConfig,
} from '../platform/src/platform/config/daemon-config-route.js';
import { settingsApplyFailure, settingsCaptureRefusal } from '../platform/src/platform/config/settings-owner-wire.js';
import { captureRemoteSettingsPrecondition, resolvePreparedConfigWriteRoute } from '../platform/src/platform/config/settings-precondition-client.js';
import { CloudflareControlPlaneManager } from '../platform/src/platform/cloudflare/manager.js';
import { createDefaultProbeIo } from '../platform/src/platform/triggers/probes.js';
import { voiceFetch, voiceStreamFetch } from '../platform/src/platform/voice/providers/shared.js';
import { AnthropicProvider } from '../platform/src/platform/providers/anthropic.js';
import { AnthropicCompatProvider } from '../platform/src/platform/providers/anthropic-compat.js';
import { GeminiProvider } from '../platform/src/platform/providers/gemini.js';
import {
  fetchAnthropicModels,
  fetchFireworksModelIds,
  fetchGeminiModelIds,
  fetchModelIdsFromListing,
  fetchOpenAIModelIds,
} from '../platform/src/platform/providers/live-model-discovery.js';
import { fetchOpenRouterUserModelIds } from '../platform/src/platform/providers/openrouter-user-models.js';
import { fetchBedrockModelIds } from '../platform/src/platform/providers/amazon-bedrock.js';
import { AnthropicVertexProvider } from '../platform/src/platform/providers/anthropic-vertex.js';
import { fetchOpenAISubscriptionModelIds } from '../platform/src/platform/providers/openai-codex.js';
import { fetchAdapter } from '../platform/src/platform/calendar/http-fetch-adapter.js';
import { revokeToken } from '../platform/src/platform/calendar/oauth-flow.js';
import { authedRequest } from '../platform/src/platform/calendar/calendar-api-shared.js';
import type { ResolvedClientConfig } from '../platform/src/platform/calendar/oauth-types.js';
import { GoogleApiClient } from '../platform/src/platform/google/api-client.js';
import type { GoogleTokenManager } from '../platform/src/platform/google/token-manager.js';
import { NtfyIntegration } from '../platform/src/platform/integrations/ntfy.js';
import { GitHubIntegration } from '../platform/src/platform/integrations/github.js';
import { readModelCatalogArchive } from '../platform/src/platform/providers/model-catalog-repository.js';
import { OtlpExporter, OtlpMetricsExporter } from '../platform/src/platform/runtime/telemetry/exporters/otlp.js';
import { OtlpLogExporter } from '../platform/src/platform/runtime/telemetry/exporters/otlp-logs.js';
import { exportDecisions } from '../platform/src/platform/runtime/permissions/decision-otlp.js';
import { handleSlackSurfacePayload } from '../platform/src/platform/adapters/slack/index.js';
import { surfaceDaemon } from './_helpers/surface-daemon.js';
import type { ReadableSpan } from '../platform/src/platform/runtime/telemetry/types.js';
import { discoverContextWindows } from '../platform/src/platform/providers/context-discovery.js';
import { run as runHttpHook } from '../platform/src/platform/hooks/runners/http.js';
import type { HookEvent } from '../platform/src/platform/hooks/types.js';
import { captureScreeningSource, proposeScreeningSpans } from '../platform/src/platform/security/source-screening/proposal.js';
import { deliverSlackApprovalUpdate } from '../platform/src/platform/daemon/surface-approval-delivery.js';
import { deliverSlackAgentReply } from '../platform/src/platform/daemon/surface-direct-delivery.js';
import { normalizeHomeAssistantBaseUrl } from '../platform/src/platform/integrations/homeassistant.js';
import { createGoodVibesCloudflareWorker } from '../platform/src/workers.js';
import { withCloudflareAccess } from '../platform/src/platform/cloudflare/access-client.js';
import { OllamaProvider } from '../platform/src/platform/providers/ollama.js';
import { LMStudioProvider } from '../platform/src/platform/providers/lm-studio.js';
import { LlamaCppProvider } from '../platform/src/platform/providers/llama-cpp.js';

const FAST_SCRYPT = { N: 1024, r: 1, p: 1 };

let dir: string;
const cleanups: Array<() => void | Promise<void>> = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gv-domain3-310-'));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  rmSync(dir, { recursive: true, force: true });
});

function makeAgent(id: string, status: AgentRecord['status'] = 'completed', principal?: string): AgentRecord {
  return {
    id,
    task: `task-${id}`,
    template: 'general',
    tools: ['read'],
    status,
    startedAt: 1_000,
    ...(status !== 'running' ? { completedAt: 2_000 } : {}),
    toolCallCount: 0,
    orchestrationDepth: 0,
    executionProtocol: 'direct',
    reviewMode: 'none',
    communicationLane: 'direct',
    ...(principal ? { clientOrigin: { host: hostname(), program: 'goodvibes', pid: process.pid, principal } } : {}),
  };
}

describe('Domain 3 v3.10.0 security and conformance proofs', () => {
  test('1. registerFleetControlGatewayMethods succeeds on minimal/partial stubs and work.list marks prepared recovery-required executions as interrupted', async () => {
    const catalog1 = new GatewayMethodCatalog();
    expect(() => registerFleetControlGatewayMethods(catalog1, {} as unknown as FleetControlRegistry)).not.toThrow();
    expect(catalog1.hasHandler('fleet.stop')).toBe(true);
    expect(catalog1.hasHandler('fleet.clean')).toBe(false);

    const catalog2 = new GatewayMethodCatalog();
    const partialRegistry = {
      query: () => ({ capturedAt: 1_000, nodes: [] }),
    } as unknown as FleetControlRegistry;
    expect(() => registerFleetControlGatewayMethods(catalog2, partialRegistry)).not.toThrow();
    expect(catalog2.hasHandler('fleet.clean')).toBe(true);

    // work.list: execution.state === 'prepared' with recovery === 'required' must report 'interrupted', not 'starting'.
    const workCatalog = new GatewayMethodCatalog();
    const reader: WorkLedgerReadClient = {
      projectId: 'proj-prepared',
      readSnapshot: async () => ({
        projectId: 'proj-prepared', revision: 1, cursor: 1,
        works: [{
          work: { id: 'w-prep', title: 'Interrupted prepare', goal: 'Recover cleanly', criteria: [], revision: 1, criteriaRevision: 1, currentAttemptId: 'att-1', reportedState: 'in_progress', source: null, createdAt: 1_000, updatedAt: 2_000 },
          attempt: { id: 'att-1', workId: 'w-prep', predecessorId: null, ownerId: 'local-owner', revision: 1, state: 'active', report: null, blocker: null, createdAt: 1_000, updatedAt: 2_000 },
          verification: { state: 'unverified', reason: '', evidence: null },
          attention: [],
        }],
      }),
      history: async () => [],
      subscribe: () => () => {},
      dispose: () => {},
    };
    registerWorkGatewayMethods(workCatalog, {
      projectId: 'proj-prepared',
      reader,
      acquire: async () => ({
        statusByAttempt: () => ({
          kind: 'execution' as const,
          execution: { state: 'prepared' } as never,
          contract: null,
          currentTarget: null,
          currentAttempt: true,
          recovery: 'required' as const,
          integration: { state: 'unavailable' as const, reason: 'recovery-required' as const },
        }),
      }),
    });
    const nativeSnapshot = {
      kind: 'local' as const,
      tokenId: 'tok-local',
      principalId: 'local-owner',
      authorityId: 'local-owner',
      authorityRevision: 'tok-local',
      scopes: ['read:work-ledger', 'write:fleet'],
    };
    const listed = (await workCatalog.invoke('work.list', {
      query: {},
      body: {},
      isAuthorized: () => true,
      nativeExecutionAuthority: {
        current: () => nativeSnapshot,
        withCurrent: async (_expected, callback) => callback(() => nativeSnapshot),
      },
      context: {
        principalId: 'local-owner',
        principalKind: 'user',
        credentialKind: 'local',
        actor: { class: 'owner', id: 'local-owner', scopes: 'all', via: 'local' },
        admin: true,
        scopes: ['read:work-ledger', 'write:fleet'],
      },
    })) as { readonly works: readonly WorkItemView[] };
    expect(listed.works[0]?.state).toBe('interrupted');
  });

  test('2. AuthoritySync rejects stale AUTH_* timestamps, rejects replayed/unsolicited AUTH_PART with missing or wrong pull nonce, and rate-limits repeated inbound AUTH_PULL', async () => {
    let clock = 1_700_000_000_000;
    const groupId = 'grp-domain3-test';
    const nodeAKeys = generateNodeKeyMaterial();
    const nodeBKeys = generateNodeKeyMaterial();

    const fileA = new AuthorityRecordFile({
      filePath: join(dir, 'authority-a.json'),
      nodeId: 'node-a',
      now: () => clock,
      retentionMs: () => 60_000,
    });
    const fileB = new AuthorityRecordFile({
      filePath: join(dir, 'authority-b.json'),
      nodeId: 'node-b',
      now: () => clock,
      retentionMs: () => 60_000,
    });
    await fileA.rescope({ groupId });
    await fileB.rescope({ groupId });
    await fileB.noteSynced(groupId);

    // Put a live local entry on A (never synced with group yet -> standing() === 'never') and a different entry on B.
    const tokenEntry = (id: string, name: string) => ({
      kind: 'device-token' as const,
      id,
      public: { name, tokenHash: `hash-${id}`, createdAt: clock, client: 'device' as const, scopes: null, rotationIssuedAt: clock },
      private: null,
    });
    await fileA.write((view) => ({
      kind: 'issue',
      entries: [tokenEntry('local-new-token', 'keep-me')],
      value: view.head,
    }));
    await fileB.write((view) => ({
      kind: 'issue',
      entries: [tokenEntry('peer-token', 'from-b')],
      value: view.head,
    }));

    const roster: GroupStateDocument = {
      version: 1,
      groupId,
      displayName: 'test-group',
      members: [
        {
          nodeId: 'node-a',
          displayName: 'A',
          identityKey: nodeAKeys.identity.publicKey,
          agreementKey: nodeAKeys.agreement.publicKey,
          admittedAt: clock,
          gen: 1,
        },
        {
          nodeId: 'node-b',
          displayName: 'B',
          identityKey: nodeBKeys.identity.publicKey,
          agreementKey: nodeBKeys.agreement.publicKey,
          admittedAt: clock,
          gen: 1,
        },
      ],
      tombstones: [],
      groupSigning: { publicKey: nodeAKeys.identity.publicKey, generation: 1 },
    };

    const sentByA: string[] = [];
    const sentByB: string[] = [];
    let seqA = 1;
    let seqB = 1;
    const silentLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

    const syncA = new AuthoritySync({
      nodeId: 'node-a',
      version: '3.10.0',
      file: fileA,
      logger: silentLogger,
      now: () => clock,
      membership: () => ({ groupId, node: nodeAKeys }),
      roster: () => roster,
      send: async (raw) => { sentByA.push(raw); },
      nextSeq: () => seqA++,
      epochSecrets: () => [],
      installEpochs: async () => {},
    });
    const syncB = new AuthoritySync({
      nodeId: 'node-b',
      version: '3.10.0',
      file: fileB,
      logger: silentLogger,
      now: () => clock,
      membership: () => ({ groupId, node: nodeBKeys }),
      roster: () => roster,
      send: async (raw) => { sentByB.push(raw); },
      nextSeq: () => seqB++,
      epochSecrets: () => [],
      installEpochs: async () => {},
    });
    cleanups.push(() => { syncA.close(); syncB.close(); });

    const bWireRecord = toAuthorityWire(fileB.view()!.record);

    // 2a. Stale AUTH_DELTA timestamp (> MAX_DATAGRAM_SKEW_MS old) is rejected before applying.
    const staleDelta = encodeIdentityClassMessage({
      type: GROUP_MESSAGE_TYPES.authorityDelta,
      nodeId: 'node-b',
      nodeVersion: '3.10.0',
      seq: 1,
      ts: clock - MAX_DATAGRAM_SKEW_MS - 1_000,
      body: {
        revision: fileB.view()!.record.revision,
        revocationFloor: 0,
        entries: [...fileB.view()!.record.entries.values()].map((e) => ({ ...e, private: null })),
      },
    }, groupId, nodeBKeys.identity);
    await syncA.handle(staleDelta, GROUP_MESSAGE_TYPES.authorityDelta);
    expect(fileA.view()!.record.entries.has('device-token:peer-token')).toBe(false);

    // 2b. Unsolicited / replayed AUTH_PART without a matching in-flight pull nonce is rejected (does NOT execute adoptGroupTruth).
    const forgedPartNoNonce = encodeIdentityClassMessage({
      type: GROUP_MESSAGE_TYPES.authorityPart,
      nodeId: 'node-b',
      nodeVersion: '3.10.0',
      seq: 2,
      ts: clock,
      body: {
        forNodeId: 'node-a',
        transferId: 'tx-no-nonce',
        index: 0,
        count: 1,
        data: JSON.stringify(sealForMember(
          nodeAKeys.agreement.publicKey,
          JSON.stringify({ record: bWireRecord, epochs: [], standing: 'current' }),
          'goodvibes-cluster-authority-v1',
        )),
      },
    }, groupId, nodeBKeys.identity);
    await syncA.handle(forgedPartNoNonce, GROUP_MESSAGE_TYPES.authorityPart);
    expect(fileA.view()!.record.entries.has('device-token:local-new-token')).toBe(true);
    expect(fileA.view()!.record.entries.has('device-token:peer-token')).toBe(false);

    // 2c. Legitimate pull -> AUTH_PULL carries nonce -> B echoes nonce -> wrong nonce still rejected, valid nonce succeeds once, replay fails.
    await syncA.pullAll();
    expect(sentByA.length).toBe(1);
    const pullEnvelope = peekIdentityClassMessage(sentByA[0]!);
    expect(typeof pullEnvelope?.body['nonce']).toBe('string');

    // Wrong nonce AUTH_PART rejected even while a real pull is in flight.
    const wrongNoncePart = encodeIdentityClassMessage({
      type: GROUP_MESSAGE_TYPES.authorityPart,
      nodeId: 'node-b',
      nodeVersion: '3.10.0',
      seq: 3,
      ts: clock,
      body: {
        forNodeId: 'node-a',
        transferId: 'tx-wrong-nonce',
        index: 0,
        count: 1,
        data: JSON.stringify(sealForMember(
          nodeAKeys.agreement.publicKey,
          JSON.stringify({ record: bWireRecord, epochs: [], standing: 'current', nonce: 'wrong-nonce' }),
          'goodvibes-cluster-authority-v1',
        )),
      },
    }, groupId, nodeBKeys.identity);
    await syncA.handle(wrongNoncePart, GROUP_MESSAGE_TYPES.authorityPart);
    expect(fileA.view()!.record.entries.has('device-token:peer-token')).toBe(false);

    // 2d. Inbound AUTH_PULL rate limiting on B: first pull produces AUTH_PART; immediate second pull is dropped!
    await syncB.handle(sentByA[0]!, GROUP_MESSAGE_TYPES.authorityPull);
    const partsAfterFirstPull = sentByB.length;
    expect(partsAfterFirstPull).toBeGreaterThan(0);

    const rapidSecondPull = encodeIdentityClassMessage({
      type: GROUP_MESSAGE_TYPES.authorityPull,
      nodeId: 'node-a',
      nodeVersion: '3.10.0',
      seq: 99,
      ts: clock + 100,
      body: { forNodeId: 'node-b', revision: 0, digest: '', standing: 'never', nonce: 'second-rapid-nonce' },
    }, groupId, nodeAKeys.identity);
    await syncB.handle(rapidSecondPull, GROUP_MESSAGE_TYPES.authorityPull);
    expect(sentByB.length).toBe(partsAfterFirstPull);

    // Deliver B's real AUTH_PART (carrying the matching pull nonce) to A -> adoptGroupTruth succeeds!
    for (const part of sentByB) {
      await syncA.handle(part, GROUP_MESSAGE_TYPES.authorityPart);
    }
    expect(fileA.view()!.record.entries.has('device-token:peer-token')).toBe(true);
    expect(fileA.syncStanding(groupId)).toBe('current');

    // Add a fresh token on A; replaying the exact same captured AUTH_PART from B must NOT wipe it (nonce already consumed).
    await fileA.write((view) => ({
      kind: 'issue',
      entries: [tokenEntry('after-sync-token', 'new-live')],
      value: view.head,
    }));
    for (const part of sentByB) {
      await syncA.handle(part, GROUP_MESSAGE_TYPES.authorityPart);
    }
    expect(fileA.view()!.record.entries.has('device-token:after-sync-token')).toBe(true);
  });

  test('3. RelayHub._daemonToClient drops cross-daemon frame injection and _unregister frees daemon/pipe slots when client socket throws', async () => {
    const hub = new RelayHub();

    interface FakeSock extends RelayServerSocket {
      readonly sent: Array<string | Uint8Array>;
      closed: boolean;
      throwOnSend?: boolean;
      throwOnClose?: boolean;
      onSend?: ((data: string | Uint8Array) => void) | undefined;
    }
    const makeSock = (opts: { throwOnSend?: boolean; throwOnClose?: boolean } = {}): FakeSock => {
      const sock: FakeSock = {
        sent: [],
        closed: false,
        ...opts,
        send(data) {
          if (sock.throwOnSend) throw new Error('broken client pipe');
          sock.sent.push(data);
          sock.onSend?.(data);
        },
        close() {
          sock.closed = true;
          if (sock.throwOnClose) throw new Error('close failed');
        },
      };
      return sock;
    };

    const registerDaemon = async (sock: FakeSock) => {
      const identity = await generateRelayIdentity();
      const rid = await relayIdentityRendezvousId(identity);
      const conn = hub.accept(sock, '127.0.0.1');
      conn.handleText(encodeControlFrame({ t: 'register', role: 'daemon', protocol: 1, rid }));
      const challenge = JSON.parse(sock.sent.pop() as string) as RelayChallengeFrame;
      const proof = await proveRelayRegistration(identity, rid, challenge.nonce);
      const registered = new Promise<void>((resolve, reject) => {
        sock.onSend = (frame) => {
          if (typeof frame === 'string') {
            const parsed = JSON.parse(frame) as { t: string; message?: string };
            sock.onSend = undefined;
            if (parsed.t === 'registered') resolve();
            else reject(new Error(`Relay registration failed: ${frame}`));
          }
        };
      });
      conn.handleText(encodeControlFrame(proof));
      await registered;
      sock.sent.pop();
      return { rid, conn };
    };

    const daemonASock = makeSock();
    const daemonBSock = makeSock();
    const daemonA = await registerDaemon(daemonASock);
    const daemonB = await registerDaemon(daemonBSock);

    // Client connects to Daemon A.
    const clientASock = makeSock();
    const clientAConn = hub.accept(clientASock, '127.0.0.2');
    clientAConn.handleText(encodeControlFrame({ t: 'connect', role: 'client', protocol: 1, rid: daemonA.rid }));
    const connectedA = JSON.parse(clientASock.sent.pop() as string) as RelayConnectedFrame;
    const pipeOpenA = JSON.parse(daemonASock.sent.pop() as string) as RelayPipeOpenFrame;
    expect(pipeOpenA.pipe).toBe(connectedA.pipe);
    const pipeIdBytesA = new Uint8Array(Buffer.from(connectedA.pipe, 'base64url'));

    // Daemon B attempts to inject a binary frame addressed to Daemon A's pipeId -> MUST be dropped!
    const injectedPayload = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    daemonB.conn.handleBinary(framePipePayload(pipeIdBytesA, injectedPayload));
    expect(clientASock.sent.length).toBe(0);

    // Daemon A (the real owner) sends a binary frame -> delivered to client A!
    const realPayload = new Uint8Array([1, 2, 3, 4]);
    daemonA.conn.handleBinary(framePipePayload(pipeIdBytesA, realPayload));
    expect(clientASock.sent.length).toBe(1);
    expect(new Uint8Array(clientASock.sent[0] as Uint8Array)).toEqual(realPayload);

    // Connect a second client socket to Daemon A, make it throw on send/close, then disconnect Daemon A.
    const throwingClientSock = makeSock();
    const throwingClientConn = hub.accept(throwingClientSock, '127.0.0.3');
    throwingClientConn.handleText(encodeControlFrame({ t: 'connect', role: 'client', protocol: 1, rid: daemonA.rid }));
    throwingClientSock.throwOnSend = true;
    throwingClientSock.throwOnClose = true;
    expect(hub.stats()).toEqual({ daemons: 2, pipes: 2 });

    expect(() => daemonA.conn.handleClose()).not.toThrow();
    // Both pipes and Daemon A's slot MUST be freed despite throwingClientSock throwing on send() and close().
    expect(hub.stats()).toEqual({ daemons: 1, pipes: 0 });
    expect(clientASock.closed).toBe(true);
    expect(throwingClientSock.closed).toBe(true);
  });

  test('4. service.serviceName schema, resolveServiceName, and definitionPath reject traversal and CLI flag injection', () => {
    const schemaEntry = runtimeSecondaryConfigSettings.find((entry) => entry.key === 'service.serviceName');
    expect(schemaEntry?.validate).toBeDefined();

    // Valid names pass schema + resolver + definitionPath.
    expect(schemaEntry!.validate!('')).toBe(true);
    expect(schemaEntry!.validate!('goodvibes')).toBe(true);
    expect(schemaEntry!.validate!('sh.goodvibes.daemon')).toBe(true);
    expect(schemaEntry!.validate!('goodvibes@alice_1-prod')).toBe(true);
    expect(resolveServiceName({ get: () => 'goodvibes-daemon' })).toBe('goodvibes-daemon');
    expect(definitionPath('systemd', 'goodvibes-daemon', { workingDirectory: dir, homeDirectory: dir }))
      .toContain('goodvibes-daemon.service');

    // Malicious names are rejected everywhere.
    for (const bad of ['../../tmp/foo', '--user', '-flag', 'foo/bar', 'foo\\bar', 'foo..bar', 'good vibes', 'a'.repeat(129)]) {
      expect(schemaEntry!.validate!(bad)).toBe(false);
      expect(() => resolveServiceName({ get: () => bad })).toThrow(/Invalid service\.serviceName/);
      expect(() => definitionPath('systemd', bad, { workingDirectory: dir, homeDirectory: dir })).toThrow(/Invalid service\.serviceName/);
    }
  });

  test('5. fleet.archived.list, fleet.archiveFinished, fleet workstream verbs, automation.schedules.list, and automation.heartbeat.list enforce caller reach', async () => {
    const runtimeBus = new RuntimeEventBus();
    const agents: AgentRecord[] = [
      makeAgent('agent-proj-a', 'completed', 'caller-a'),
      makeAgent('agent-proj-b', 'completed', 'caller-b'),
    ];
    const baseRegistry = createProcessRegistry({
      agentManager: { list: () => agents, cancel: () => false },
      processManager: { list: () => [], stop: () => false, getStatus: () => undefined },
      watcherRegistry: { list: () => [], stopWatcher: () => null },
      workflow: {
        workflowManager: { list: () => [], cancel: () => false },
        hookActions: { list: () => [], remove: () => false, disable: () => false, enable: () => false },
        scheduleManager: { list: () => [], remove: () => false, disable: () => false, enable: () => false },
      },
      runtimeBus,
      now: () => 5_000,
      timers: { setInterval: () => 1, clearInterval: () => {} },
    });
    const registry = withFleetArchive(baseRegistry);
    cleanups.push(() => registry.dispose());

    const reachOnlyA = (kind: string, id: string) => kind === 'task' && id === 'agent-proj-a';

    // fleet.archiveFinished under restricted reach archives ONLY agent-proj-a, leaving agent-proj-b untouched.
    const archiveFinishedHandler = createFleetArchiveFinishedHandler(registry);
    const archivedResult = (await withRecordReach(reachOnlyA, () =>
      archiveFinishedHandler({ query: {}, body: {}, context: { principalId: 'caller-a', admin: false } }),
    )) as { archivedCount: number };
    expect(archivedResult.archivedCount).toBe(1);
    expect(registry.listArchived().nodes.map((n) => n.id)).toEqual(['agent-proj-a']);

    // Now archive agent-proj-b as owner too, then list archived under restricted reach -> only agent-proj-a returned with evaluated origin.alive!
    registry.archive('agent-proj-b');
    const archivedListHandler = createFleetArchivedListHandler(registry);
    const filteredArchive = (await withRecordReach(reachOnlyA, () =>
      archivedListHandler({ query: {}, body: {}, context: { principalId: 'caller-a', admin: false } }),
    )) as { nodes: readonly ProcessNode[] };
    expect(filteredArchive.nodes.map((n) => n.id)).toEqual(['agent-proj-a']);
    expect(filteredArchive.nodes[0]?.origin?.alive).toBe(true);

    // fleet.attempts.*, fleet.conflicts.*, fleet.graph.get enforce unrestricted reach.
    const attemptsStub: FleetAttemptsController = {
      listHeldMergeGroups: async () => [{ groupId: 'ctr-1:g1', workstreamId: 'ctr-1:w1', title: 'g1', candidates: [], judgment: null, autoAccept: false } as never],
      getGraphSnapshot: () => ({ workstreamId: 'ctr-1:w1', title: 'w1', nodes: [], edges: [], pool: null }),
      pickAttemptWinner: async () => ({ groupId: 'ctr-1:g1', winnerItemId: 'ctr-1:i1', loserItemIds: [], losers: [], auto: false }),
      proposeAttemptWinner: async () => ({ groupId: 'ctr-1:g1', proposedWinnerItemId: null, scoredBy: 'model', reasons: [], confidence: 0 } as never),
    };
    const conflictsStub: FleetConflictsDeps = {
      listWorkstreams: () => [{ id: 'ctr-1:w1', items: [{ id: 'ctr-1:i1', title: 't', mergeState: 'conflict', worktreePath: '/tmp/wt' }] }],
      stampConflictSession: () => true,
      startResolutionSession: async () => ({ sessionId: 'sess-res' }),
    };
    expect(await withRecordReach(reachOnlyA, () =>
      createFleetAttemptsListHandler(attemptsStub)({ query: {}, body: {}, context: {} }),
    )).toEqual({ groups: [] });
    expect(await withRecordReach(reachOnlyA, () =>
      createFleetConflictsListHandler(conflictsStub)({ query: {}, body: {}, context: {} }),
    )).toEqual({ conflicts: [] });
    expect(() => withRecordReach(reachOnlyA, () =>
      createFleetGraphGetHandler(attemptsStub)({ query: {}, body: { workstreamId: 'ctr-1:w1' }, context: {} }),
    )).toThrow(/only reachable by the daemon owner/);
    await expect(withRecordReach(reachOnlyA, () =>
      createFleetAttemptsPickHandler(attemptsStub)({ query: {}, body: { groupId: 'ctr-1:g1', winnerItemId: 'ctr-1:i1' }, context: {} }),
    )).rejects.toThrow(/only reachable by the daemon owner/);
    await expect(withRecordReach(reachOnlyA, () =>
      createFleetConflictsResolveHandler(conflictsStub)({ query: {}, body: { itemId: 'ctr-1:i1' }, context: {} }),
    )).rejects.toThrow(/only reachable by the daemon owner/);

    // automation.schedules.list filters jobs AND runs before slicing, and automation.heartbeat.list filters pending wakes.
    expect(methodListsOf('automation.schedules.list')).toEqual([
      { at: 'jobs', kind: 'schedule' },
      { at: 'items', kind: 'schedule' },
      { at: 'runs', kind: 'schedule-run' },
    ]);
    expect(methodListsOf('automation.heartbeat.list')).toEqual([
      { at: 'pending', kind: 'schedule', id: 'jobId' },
    ]);

    const manyRuns = [
      ...Array.from({ length: 60 }, (_, idx) => ({ id: `run-other-${idx}`, jobId: 'job-other', status: 'completed', queuedAt: 100 + idx })),
      { id: 'run-mine-1', jobId: 'job-mine', status: 'completed', queuedAt: 50 },
    ];
    const autoHandlers = createDaemonRuntimeAutomationRouteHandlers({
      automationManager: {
        listJobs: () => [{ id: 'job-mine' }, { id: 'job-other' }],
        listRuns: () => manyRuns,
        defaultTimezone: () => 'UTC',
        listHeartbeatWakes: () => [{ jobId: 'job-mine', dueAt: 10 }, { jobId: 'job-other', dueAt: 20 }],
      },
    } as unknown as DaemonRuntimeRouteContext);

    const scheduleReach = (kind: string, id: string) =>
      (kind === 'schedule' && id === 'job-mine') || (kind === 'schedule-run' && id === 'run-mine-1');

    const schedResp = await withRecordReach(scheduleReach, () => autoHandlers.getSchedules());
    const schedBody = (await schedResp.json()) as { jobs: Array<{ id: string }>; runs: Array<{ id: string }> };
    expect(schedBody.jobs.map((j) => j.id)).toEqual(['job-mine']);
    // Filtered BEFORE slicing to 50, so run-mine-1 (at index 60) is preserved and other projects' runs are hidden!
    expect(schedBody.runs.map((r) => r.id)).toEqual(['run-mine-1']);

    const hbResp = await withRecordReach(scheduleReach, () => autoHandlers.getAutomationHeartbeat());
    const hbBody = (await hbResp.json()) as { pending: Array<{ jobId: string }> };
    expect(hbBody.pending.map((w) => w.jobId)).toEqual(['job-mine']);
  });

  test('6. Open MCP SSE streams (/mcp and /mcp/sse) close immediately when principal revocation signal aborts', async () => {
    const server = new OperatorMcpServer({
      toolSet: { tools: [], methodIdByToolName: new Map() },
      invoke: async () => ({}),
    });
    const revocation = new AbortController();
    const mcp = createUniversalHttpMcpHandler(server, {
      heartbeatIntervalMs: 0,
      resolveOwnerKey: () => 'principal-1',
      resolveRequestSignal: (req) => requestContextOf(req)?.signal ?? req.signal,
    });
    cleanups.push(() => mcp.close());

    const bindPrincipal = (req: Request): Request => {
      bindRequestContext(req, createRequestContext(
        {
          principalId: 'principal-1',
          principalKind: 'user',
          credentialKind: 'user-session',
          admin: true,
          scopes: ['*'],
          scopeSet: new Set(['*']),
          roles: ['admin'],
          actor: { class: 'owner', id: 'principal-1', scopes: 'all', via: 'http' },
          authRevision: 1,
        },
        req.signal,
        () => revocation.signal,
      ));
      return req;
    };

    const streamableReq = bindPrincipal(new Request('http://127.0.0.1:3421/mcp', { method: 'GET', headers: { Accept: 'text/event-stream' } }));
    const legacyReq = bindPrincipal(new Request('http://127.0.0.1:3421/mcp/sse', { method: 'GET' }));
    const [streamableRes, legacyRes] = await Promise.all([mcp.handle(streamableReq), mcp.handle(legacyReq)]);
    expect(streamableRes.status).toBe(200);
    expect(legacyRes.status).toBe(200);
    expect(mcp.legacySessions.sessionCount).toBe(1);

    const streamableReader = streamableRes.body!.getReader();
    const legacyReader = legacyRes.body!.getReader();
    expect((await streamableReader.read()).done).toBe(false);
    expect((await legacyReader.read()).done).toBe(false);

    // Revoke the principal! Both open SSE streams must immediately close (done: true).
    const nextStreamable = streamableReader.read();
    const nextLegacy = legacyReader.read();
    revocation.abort('credential-revoked');

    expect((await nextStreamable).done).toBe(true);
    expect((await nextLegacy).done).toBe(true);
    expect(mcp.legacySessions.sessionCount).toBe(0);
  });

  test('7. GET /api/control-plane/auth with session cookie refuses foreign Origin with 403 and does not renew cookie; WS risky call forwards principalId/connectionId/clientOrigin', async () => {
    const userAuth = new UserAuthManager({
      bootstrapFilePath: join(dir, 'users.json'),
      bootstrapCredentialPath: join(dir, 'bootstrap.txt'),
      scryptParams: FAST_SCRYPT,
    });
    const ownerName = userAuth.ownerUsername()!;
    const session = userAuth.createSession(ownerName);
    const runtimeBus = new RuntimeEventBus();
    const catalog = new GatewayMethodCatalog();

    const recordedInvocations: Array<{
      principalId?: string | undefined;
      clientOrigin?: unknown;
    }> = [];
    const targetDescriptor = catalog.get('config.set');
    if (targetDescriptor) {
      catalog.register(targetDescriptor, (inv) => {
        recordedInvocations.push({
          principalId: inv.context.principalId,
          clientOrigin: inv.context.call?.clientOrigin,
        });
        return { ok: true };
      }, { replace: true });
    }

    const helper = new DaemonControlPlaneHelper({
      gatewayMethods: catalog,
      userAuth,
      controlPlaneGateway: new ControlPlaneGateway({ runtimeBus }),
      authToken: () => 'fixture-operator-token',
      trustProxyEnabled: () => false,
      host: '127.0.0.1',
      port: 3421,
      dispatchApiRoutes: async () => Response.json({ ok: true }),
    } as unknown as DaemonControlPlaneContext);

    const preAuthDeps = {
      context: {
        configManager: {
          get: (key: string) => {
            if (key === 'controlPlane.hostMode') return 'local';
            if (key === 'controlPlane.host') return '127.0.0.1';
            if (key === 'controlPlane.port') return 3421;
            if (key === 'controlPlane.tls.mode') return 'off';
            return '';
          },
        },
        authenticateRequest: (req: Request) => helper.authenticateRequest(req),
        channelPlugins: { getByPath: () => null, handleInbound: async () => null },
      } as unknown as DaemonHttpRouterContext,
      authFailures: createAuthFailureAudit(runtimeBus),
      signInLimiter: new AddressRateLimiter(10),
      pairRequestLimiter: new AddressRateLimiter(10),
      principalOf: (req: Request) => helper.authenticateRequest(req)?.principal ?? null,
      parseJsonBody: async () => ({}),
      dispatchRequest: async () => Response.json({ authenticated: true }),
    };

    // Foreign Origin with session cookie -> 403 ORIGIN_NOT_ALLOWED, NO Set-Cookie!
    const foreignCookieReq = new Request('http://127.0.0.1:3421/api/control-plane/auth', {
      method: 'GET',
      headers: {
        Cookie: `${OPERATOR_SESSION_COOKIE_NAME}=${session.token}`,
        Origin: 'https://evil.example',
      },
    });
    const foreignRes = await dispatchPreAuthRoutes(preAuthDeps, foreignCookieReq);
    expect(foreignRes?.status).toBe(403);
    expect(foreignRes?.headers.get('set-cookie')).toBeNull();

    // Same-origin (no Origin header) with session cookie -> 200 and renews Set-Cookie!
    const sameOriginCookieReq = new Request('http://127.0.0.1:3421/api/control-plane/auth', {
      method: 'GET',
      headers: {
        Cookie: `${OPERATOR_SESSION_COOKIE_NAME}=${session.token}`,
      },
    });
    const sameOriginRes = await dispatchPreAuthRoutes(preAuthDeps, sameOriginCookieReq);
    expect(sameOriginRes?.status).toBe(200);
    expect(sameOriginRes?.headers.get('set-cookie')).toContain(OPERATOR_SESSION_COOKIE_NAME);

    // Bearer token with foreign Origin -> 200 (not cookie-authenticated) and no cookie written.
    const bearerReq = new Request('http://127.0.0.1:3421/api/control-plane/auth', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${session.token}`,
        Origin: 'https://other.example',
      },
    });
    const bearerRes = await dispatchPreAuthRoutes(preAuthDeps, bearerReq);
    expect(bearerRes?.status).toBe(200);
    expect(bearerRes?.headers.get('set-cookie')).toBeNull();

    // Verify WS risky { method, path } call forwards principalId, connectionId, and clientOrigin.
    const ownerPrincipal = helper.describeRequestPrincipal(session.token)!;
    const wsRes = await helper.invokeWebSocketControlPlaneCall({
      authToken: session.token,
      method: 'POST',
      path: '/config',
      body: { key: 'relay.label', value: 'studio' },
      principal: ownerPrincipal,
      caller: 'connection:ws-conn-42',
      context: {
        principalKind: ownerPrincipal.principalKind,
        admin: ownerPrincipal.admin,
        scopes: ownerPrincipal.scopes,
        actor: ownerPrincipal.actor,
      },
      headers: {
        [CALL_CLIENT_PROGRAM_HEADER]: 'goodvibes-tui',
        [CALL_CLIENT_PID_HEADER]: '4321',
        [CALL_CLIENT_HOST_HEADER]: 'studio.local',
      },
    });
    expect(wsRes.status).toBe(200);
    expect(recordedInvocations).toEqual([{
      principalId: ownerPrincipal.principalId,
      clientOrigin: { program: 'goodvibes-tui', pid: 4321, host: 'studio.local' },
    }]);
  });

  test('8. Round-2 Track B: AuthoritySync chunk/null/prune, RelayHub send rollbacks, cross-port cookie defense, pre-aborted MCP SSE/POST, and win32 PATH delimiter', async () => {
    // 8a. AuthoritySync: oversized AUTH_PART (> 12 KiB) dropped, JSON "null" sealed privates do not crash, housekeeping prunes lastPullAt & lastRemovedAt.
    let clock = 1_700_000_000_000;
    const groupId = 'grp-r2-trackb';
    const nodeA = generateNodeKeyMaterial();
    const nodeB = generateNodeKeyMaterial();
    const fileA = new AuthorityRecordFile({ filePath: join(dir, 'auth-r2-a.json'), nodeId: 'node-a', now: () => clock, retentionMs: () => 60_000 });
    await fileA.rescope({ groupId });
    await fileA.noteSynced(groupId);
    let members: GroupStateDocument['members'] = [
      { nodeId: 'node-a', displayName: 'A', identityKey: nodeA.identity.publicKey, agreementKey: nodeA.agreement.publicKey, admittedAt: clock, gen: 1 },
      { nodeId: 'node-b', displayName: 'B', identityKey: nodeB.identity.publicKey, agreementKey: nodeB.agreement.publicKey, admittedAt: clock, gen: 1 },
    ];
    const roster = (): GroupStateDocument => ({
      version: 1,
      groupId,
      displayName: 'r2',
      members,
      tombstones: [],
      groupSigning: { publicKey: nodeA.identity.publicKey, generation: 1 },
    });
    const syncA = new AuthoritySync({
      nodeId: 'node-a',
      version: '3.10.0',
      file: fileA,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      now: () => clock,
      membership: () => ({ groupId, node: nodeA }),
      roster,
      send: async () => {},
      nextSeq: () => 1,
      epochSecrets: () => [],
      installEpochs: async () => {},
    });
    cleanups.push(() => syncA.close());

    // Oversized single part (> 12 KiB) must be rejected before storing in transfers.
    const oversizedPart = encodeIdentityClassMessage({
      type: GROUP_MESSAGE_TYPES.authorityPart,
      nodeId: 'node-b',
      nodeVersion: '3.10.0',
      seq: 1,
      ts: clock,
      body: { forNodeId: 'node-a', transferId: 'tx-big', index: 0, count: 2, data: 'x'.repeat(12 * 1024 + 1) },
    }, groupId, nodeB.identity);
    await syncA.handle(oversizedPart, GROUP_MESSAGE_TYPES.authorityPart);
    expect((syncA as unknown as { transfers: Map<string, unknown> }).transfers.size).toBe(0);

    // AUTH_DELTA with sealed JSON "null" must not throw TypeError.
    const nullPrivatesDelta = encodeIdentityClassMessage({
      type: GROUP_MESSAGE_TYPES.authorityDelta,
      nodeId: 'node-b',
      nodeVersion: '3.10.0',
      seq: 2,
      ts: clock,
      body: {
        revision: 1,
        revocationFloor: 0,
        entries: [{ kind: 'device-token', id: 'dt-1', origin: 'node-b', rev: 1, at: clock, revoked: null, public: { name: 'n', tokenHash: 'h', createdAt: clock, client: 'device', scopes: null, rotationIssuedAt: clock }, private: null }],
        sealed: { 'node-a': sealForMember(nodeA.agreement.publicKey, 'null', 'goodvibes-cluster-authority-v1') },
      },
    }, groupId, nodeB.identity);
    await expect(syncA.handle(nullPrivatesDelta, GROUP_MESSAGE_TYPES.authorityDelta)).resolves.toBeUndefined();

    // Housekeeping prunes departed peer from lastPullAt and stale entries from lastRemovedAt.
    await syncA.pullAll();
    const internal = syncA as unknown as { lastPullAt: Map<string, number>; lastRemovedAt: Map<string, number> };
    expect(internal.lastPullAt.has('node-b')).toBe(true);
    internal.lastRemovedAt.set('node-old', clock);
    members = members.filter((m) => m.nodeId !== 'node-b');
    clock += 10_000;
    await syncA.housekeeping();
    expect(internal.lastPullAt.has('node-b')).toBe(false);
    expect(internal.lastRemovedAt.has('node-old')).toBe(false);

    // 8b. RelayHub / RelayConnection: throwing daemon socket rolls back _openPipe and closes pipe on forward failure; fail() never throws.
    const hub = new RelayHub();
    const makeSock = (opts: { throwOnSend?: boolean; throwOnClose?: boolean } = {}) => {
      const sock = {
        sent: [] as Array<string | Uint8Array>,
        closed: false,
        throwOnSend: opts.throwOnSend ?? false,
        throwOnClose: opts.throwOnClose ?? false,
        send(data: string | Uint8Array) {
          if (sock.throwOnSend) throw new Error('send boom');
          sock.sent.push(data);
        },
        close() {
          sock.closed = true;
          if (sock.throwOnClose) throw new Error('close boom');
        },
      };
      return sock;
    };
    const identity = await generateRelayIdentity();
    const rid = await relayIdentityRendezvousId(identity);
    const daemonSock = makeSock();
    const daemonConn = hub.accept(daemonSock, '127.0.0.1');
    daemonConn.handleText(encodeControlFrame({ t: 'register', role: 'daemon', protocol: 1, rid }));
    const challenge = JSON.parse(daemonSock.sent.pop() as string) as RelayChallengeFrame;
    const proof = await proveRelayRegistration(identity, rid, challenge.nonce);
    daemonConn.handleText(encodeControlFrame(proof));
    // Wait a microtask for async verifyRelayRegistration
    await Promise.resolve();
    await new Promise<void>((r) => queueMicrotask(r));
    // Re-register directly if still proving via synchronous check in hub
    if (hub.stats().daemons === 0) hub._register(rid, daemonSock);
    daemonSock.throwOnSend = true;
    const clientSock = makeSock();
    const clientConn = hub.accept(clientSock, '127.0.0.2');
    expect(() => clientConn.handleText(encodeControlFrame({ t: 'connect', role: 'client', protocol: 1, rid }))).not.toThrow();
    expect(hub.stats().pipes).toBe(0);
    expect(clientSock.closed).toBe(true);

    // Throwing client socket on fail() must not throw unhandled errors.
    const badSock = makeSock({ throwOnSend: true, throwOnClose: true });
    const badConn = hub.accept(badSock, '127.0.0.3');
    expect(() => badConn.handleText('not-json')).not.toThrow();

    // 8c. Same-site cross-port GET cookie renewal defense (Sec-Fetch-Site: same-site & foreign Referer rejected).
    const userAuth = new UserAuthManager({
      bootstrapFilePath: join(dir, 'users-r2.json'),
      bootstrapCredentialPath: join(dir, 'bootstrap-r2.txt'),
      scryptParams: FAST_SCRYPT,
    });
    const session = userAuth.createSession(userAuth.ownerUsername()!);
    const runtimeBus = new RuntimeEventBus();
    const helper = new DaemonControlPlaneHelper({
      gatewayMethods: new GatewayMethodCatalog(),
      userAuth,
      controlPlaneGateway: new ControlPlaneGateway({ runtimeBus }),
      authToken: () => 'fixture-operator-token',
      trustProxyEnabled: () => false,
      host: '127.0.0.1',
      port: 3421,
      dispatchApiRoutes: async () => Response.json({ ok: true }),
    } as unknown as DaemonControlPlaneContext);
    const preAuthDeps = {
      context: {
        configManager: {
          get: (key: string) => (key === 'controlPlane.hostMode' ? 'local' : key === 'controlPlane.host' ? '127.0.0.1' : key === 'controlPlane.port' ? 3421 : key === 'controlPlane.tls.mode' ? 'off' : ''),
        },
        authenticateRequest: (req: Request) => helper.authenticateRequest(req),
        channelPlugins: { getByPath: () => null, handleInbound: async () => null },
      } as unknown as DaemonHttpRouterContext,
      authFailures: createAuthFailureAudit(runtimeBus),
      signInLimiter: new AddressRateLimiter(10),
      pairRequestLimiter: new AddressRateLimiter(10),
      principalOf: (req: Request) => helper.authenticateRequest(req)?.principal ?? null,
      parseJsonBody: async () => ({}),
      dispatchRequest: async () => Response.json({ authenticated: true }),
    };

    const sameSiteRes = await dispatchPreAuthRoutes(preAuthDeps, new Request('http://127.0.0.1:3421/api/control-plane/auth', {
      method: 'GET',
      headers: { Cookie: `${OPERATOR_SESSION_COOKIE_NAME}=${session.token}`, 'Sec-Fetch-Site': 'same-site' },
    }));
    expect(sameSiteRes?.status).toBe(403);
    expect(sameSiteRes?.headers.get('set-cookie')).toBeNull();

    const crossPortRefererRes = await dispatchPreAuthRoutes(preAuthDeps, new Request('http://127.0.0.1:3421/api/control-plane/auth', {
      method: 'GET',
      headers: { Cookie: `${OPERATOR_SESSION_COOKIE_NAME}=${session.token}`, Referer: 'http://127.0.0.1:9999/attack' },
    }));
    expect(crossPortRefererRes?.status).toBe(403);
    expect(crossPortRefererRes?.headers.get('set-cookie')).toBeNull();

    const sameOriginFetchRes = await dispatchPreAuthRoutes(preAuthDeps, new Request('http://127.0.0.1:3421/api/control-plane/auth', {
      method: 'GET',
      headers: {
        Cookie: `${OPERATOR_SESSION_COOKIE_NAME}=${session.token}`,
        'Sec-Fetch-Site': 'same-origin',
        Referer: 'http://127.0.0.1:3421/app',
      },
    }));
    expect(sameOriginFetchRes?.status).toBe(200);

    // 8d. Pre-aborted signal on MCP SSE streams & POST messages closes immediately without registering/dispatching.
    let mcpInvocations = 0;
    const mcpServer = new OperatorMcpServer({
      toolSet: { tools: [], methodIdByToolName: new Map() },
      invoke: async () => { mcpInvocations += 1; return {}; },
    });
    const preAborted = new AbortController();
    preAborted.abort('already-revoked');
    const mcp = createUniversalHttpMcpHandler(mcpServer, {
      heartbeatIntervalMs: 0,
      resolveOwnerKey: () => 'principal-1',
      resolveRequestSignal: () => preAborted.signal,
    });
    cleanups.push(() => mcp.close());

    const abortedLegacy = await mcp.handle(new Request('http://127.0.0.1:3421/mcp/sse', { method: 'GET' }));
    expect(abortedLegacy.status).toBe(200);
    expect(mcp.legacySessions.sessionCount).toBe(0);
    expect((await abortedLegacy.body!.getReader().read()).done).toBe(true);

    const abortedStreamable = await mcp.handle(new Request('http://127.0.0.1:3421/mcp', {
      method: 'GET',
      headers: { Accept: 'text/event-stream' },
    }));
    expect(abortedStreamable.status).toBe(200);
    expect((await abortedStreamable.body!.getReader().read()).done).toBe(true);
    expect(mcpInvocations).toBe(0);

    // 8e. guided-https uses ';' for win32 platform regardless of host OS delimiter.
    const winHttps = detectGuidedHttpsOptions({
      probeTailscale: false,
      platform: 'win32',
      envPath: 'C:\\Windows\\System32;C:\\Tools\\bin',
      fileExists: (p) => p.endsWith('mkcert.exe'),
    });
    expect(winHttps.mkcert.available).toBe(true);
    expect(winHttps.mkcert.binaryPath).toContain('mkcert.exe');
  });

  test('9. R3 Track B: WebAuthn CBOR DoS & DER bounds, Matrix PUT delivery, and TriggerManager chosenId correlation scoped to project', async () => {
    // 9a. WebAuthn CBOR DoS (5-byte map claiming 0xffffffff pairs, truncated bytes, deep nesting, trailing bytes)
    //     and DER ECDSA signature parser strict length / EOF validation.
    const cborMapDos = new Uint8Array([0xba, 0xff, 0xff, 0xff, 0xff]);
    expect(coseP256ToRawPoint(cborMapDos)).toBeNull();
    // Truncated byte string claiming 32 bytes with only 2 present.
    expect(coseP256ToRawPoint(new Uint8Array([0xa1, 0x01, 0x58, 0x20, 0xaa, 0xbb]))).toBeNull();
    // Excessive nesting depth (> 8 nested maps).
    const deepNested = new Uint8Array(24);
    for (let i = 0; i < 12; i += 1) {
      deepNested[i * 2] = 0xa1; // map(1)
      deepNested[i * 2 + 1] = 0x01; // key 1
    }
    expect(coseP256ToRawPoint(deepNested)).toBeNull();

    // Valid COSE_Key EC2 P-256 map: { 1: 2, -1: 1, -2: x(32), -3: y(32) }
    const xCoord = new Uint8Array(32).fill(0x11);
    const yCoord = new Uint8Array(32).fill(0x22);
    const validCose = new Uint8Array([
      0xa4, // map(4)
      0x01, 0x02, // 1: 2 (EC2)
      0x20, 0x01, // -1: 1 (P-256)
      0x21, 0x58, 0x20, ...xCoord, // -2: bstr(32)
      0x22, 0x58, 0x20, ...yCoord, // -3: bstr(32)
    ]);
    const rawPoint = coseP256ToRawPoint(validCose);
    expect(rawPoint).not.toBeNull();
    expect(rawPoint!.length).toBe(65);
    expect(rawPoint![0]).toBe(0x04);
    // Trailing garbage byte after valid COSE map MUST be rejected.
    expect(coseP256ToRawPoint(new Uint8Array([...validCose, 0x00]))).toBeNull();

    // Valid DER ECDSA signature: SEQUENCE { INTEGER r, INTEGER s }.
    const validDer = new Uint8Array([
      0x30, 0x08,
      0x02, 0x02, 0x01, 0x02,
      0x02, 0x02, 0x03, 0x04,
    ]);
    const rawSig = derToRawEcdsaSignature(validDer);
    expect(rawSig).not.toBeNull();
    expect(rawSig!.length).toBe(64);
    expect(rawSig![30]).toBe(0x01);
    expect(rawSig![31]).toBe(0x02);
    expect(rawSig![62]).toBe(0x03);
    expect(rawSig![63]).toBe(0x04);
    // Wrong SEQUENCE length (declares 6 when payload is 8) / trailing bytes -> null.
    expect(derToRawEcdsaSignature(new Uint8Array([0x30, 0x06, 0x02, 0x02, 0x01, 0x02, 0x02, 0x02, 0x03, 0x04]))).toBeNull();
    // Truncated second integer (offset + 2 > der.length) -> null.
    expect(derToRawEcdsaSignature(new Uint8Array([0x30, 0x06, 0x02, 0x04, 0x01, 0x02, 0x03, 0x04]))).toBeNull();
    // Zero-length integer -> null.
    expect(derToRawEcdsaSignature(new Uint8Array([0x30, 0x06, 0x02, 0x00, 0x02, 0x02, 0x03, 0x04]))).toBeNull();
    // High-bit length byte on integer -> null.
    expect(derToRawEcdsaSignature(new Uint8Array([0x30, 0x08, 0x02, 0x81, 0x01, 0x02, 0x02, 0x02, 0x03, 0x04]))).toBeNull();

    // 9b. Matrix outbound delivery uses HTTP PUT (never POST, which causes 405 Method Not Allowed on Matrix homeservers).
    const matrixRequests: Array<{ method: string; path: string; body: unknown }> = [];
    const matrixServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = await req.json().catch(() => null);
        matrixRequests.push({ method: req.method, path: url.pathname, body });
        return Response.json({ event_id: '$ev-put-ok' }, { status: 200 });
      },
    });
    cleanups.push(() => { matrixServer.stop(true); });
    const matrixConfig = new ConfigManager({
      configDir: join(dir, 'matrix-config'),
      surfaceRoot: 'goodvibes',
      workingDir: dir,
      homeDir: dir,
      ownsDaemonTier: true,
    });
    matrixConfig.set('surfaces.matrix.homeserverUrl', `http://127.0.0.1:${matrixServer.port}`);
    matrixConfig.set('surfaces.matrix.defaultRoomId', '!room:example.test');
    matrixConfig.set('surfaces.matrix.accessToken', 'goodvibes://secrets/goodvibes/MATRIX_ACCESS_TOKEN');
    const matrixStrategy = createMatrixDeliveryStrategy(
      matrixConfig,
      new ServiceRegistry(join(dir, 'services.json'), { secretsManager: {} as never, subscriptionManager: {} as never }),
      new ArtifactStore({ rootDir: join(dir, 'artifacts') }),
      {
        get: async (key) => (key === 'MATRIX_ACCESS_TOKEN' ? Secret.of('matrix-access-placeholder', key) : null),
        getGlobalHome: () => dir,
      },
    );
    const matrixDelivery = await matrixStrategy.deliver({
      jobId: 'job-matrix-1',
      runId: 'run-matrix-1',
      title: 'Matrix PUT test',
      includeLinks: false,
      body: 'Hello Matrix room',
      target: { kind: 'surface', surfaceKind: 'matrix', address: '!room:example.test' },
    });
    expect(matrixDelivery.responseId).toBe('$ev-put-ok');
    expect(matrixRequests).toHaveLength(1);
    expect(matrixRequests[0]!.method).toBe('PUT');
    expect(matrixRequests[0]!.path).toMatch(/^\/_matrix\/client\/v3\/rooms\/!room%3Aexample\.test\/send\/m\.room\.message\/.+$/);

    // 9c. TriggerManager correlation rules referencing sibling triggers by chosenId fire within the same project
    //     and NEVER leak across projects.
    const projA = join(dir, 'proj-a');
    const projB = join(dir, 'proj-b');
    let clock = 10_000;
    const firedTriggers: string[] = [];
    const probeValues: Record<string, string> = {
      'https://probe.example.test/proj-a-step1': 'ok',
      'https://probe.example.test/proj-a-step2': 'ok',
      'https://probe.example.test/proj-b-step1': 'ok',
      'https://probe.example.test/corr-a': 'tick',
    };
    const triggerManager = new TriggerManager({
      storePath: join(dir, 'triggers-corr.json'),
      config: { enabled: true },
      now: () => clock,
      probeIo: {
        fetch: async (url) => ({ status: 200, ok: true, text: async () => probeValues[url] ?? '' }),
        readFile: async () => '',
        statFile: () => null,
        runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        callTool: async () => '',
      },
      actions: {
        runAgentTurn: async (req) => {
          firedTriggers.push(req.triggerId);
          return 'ok';
        },
        runGrant: async () => 'ok',
      },
    });
    cleanups.push(async () => {
      triggerManager.shutdown();
      await triggerManager.join();
    });

    // Create sibling trigger with chosenId 'deploy-ok' in project B (different project!) and fire it first.
    const bStep1 = await triggerManager.create({
      id: 'deploy-ok',
      label: 'Proj B deploy',
      workingDirectory: projB,
      createdAt: clock,
      spec: {
        kind: 'condition',
        probe: { kind: 'http', url: 'https://probe.example.test/proj-b-step1' },
        extract: { kind: 'raw' },
        rule: { kind: 'value', operator: 'eq', operand: 'ok' },
      },
      action: { kind: 'agent-turn', prompt: 'proj B deploy' },
    });
    await triggerManager.runCheck(bStep1.definition.id);
    await triggerManager.join();
    expect(firedTriggers).toEqual([bStep1.definition.id]);

    // Create correlation trigger in project A referencing chosenId 'deploy-ok' -> MUST NOT fire from project B!
    const aCorrAny = await triggerManager.create({
      id: 'watch-deploy',
      label: 'Proj A corr',
      workingDirectory: projA,
      createdAt: clock,
      spec: {
        kind: 'condition',
        probe: { kind: 'http', url: 'https://probe.example.test/corr-a' },
        extract: { kind: 'raw' },
        rule: { kind: 'correlation', triggerIds: ['deploy-ok', 'smoke-ok'], require: 'sequence', withinMs: 60_000 },
      },
      action: { kind: 'agent-turn', prompt: 'proj A correlated' },
    });
    clock += 100;
    await triggerManager.runCheck(aCorrAny.definition.id);
    await triggerManager.join();
    expect(firedTriggers).toEqual([bStep1.definition.id]);

    // Now create 'deploy-ok' and 'smoke-ok' in project A and fire them in order.
    const aStep1 = await triggerManager.create({
      id: 'deploy-ok',
      label: 'Proj A deploy',
      workingDirectory: projA,
      createdAt: clock,
      spec: {
        kind: 'condition',
        probe: { kind: 'http', url: 'https://probe.example.test/proj-a-step1' },
        extract: { kind: 'raw' },
        rule: { kind: 'value', operator: 'eq', operand: 'ok' },
      },
      action: { kind: 'agent-turn', prompt: 'proj A deploy' },
    });
    const aStep2 = await triggerManager.create({
      id: 'smoke-ok',
      label: 'Proj A smoke',
      workingDirectory: projA,
      createdAt: clock,
      spec: {
        kind: 'condition',
        probe: { kind: 'http', url: 'https://probe.example.test/proj-a-step2' },
        extract: { kind: 'raw' },
        rule: { kind: 'value', operator: 'eq', operand: 'ok' },
      },
      action: { kind: 'agent-turn', prompt: 'proj A smoke' },
    });
    clock += 100;
    await triggerManager.runCheck(aStep1.definition.id);
    await triggerManager.join();
    clock += 100;
    await triggerManager.runCheck(aStep2.definition.id);
    await triggerManager.join();
    clock += 100;
    await triggerManager.runCheck(aCorrAny.definition.id);
    await triggerManager.join();
    // Sequence correlation on chosenIds ['deploy-ok', 'smoke-ok'] fired for project A!
    expect(firedTriggers).toContain(aCorrAny.definition.id);
  });

  test('10. R4 Track B: Discord repeatSafe precedence, extractResponseId native IDs, AddressRateLimiter LRU under refused retries, StepUp corrupt key & NaN TTL, TriggerManager eventProjects pruning, WS explicitUserRequest, and Tailscale UTF-8 truncation', async () => {
    // 10a. Discord repeatSafe() matches deliver() precedence (trimmed applicationId+interactionToken first, then https webhook, then channelId).
    const discordConfig = new ConfigManager({
      configDir: join(dir, 'discord-config'),
      surfaceRoot: 'goodvibes',
      workingDir: dir,
      homeDir: dir,
      ownsDaemonTier: true,
    });
    const discordStrategy = createDiscordDeliveryStrategy(
      new ServiceRegistry(join(dir, 'discord-services.json'), { secretsManager: {} as never, subscriptionManager: {} as never }),
      discordConfig,
      new ArtifactStore({ rootDir: join(dir, 'discord-artifacts') }),
      { get: async () => null, getGlobalHome: () => dir },
    );
    const baseDiscordReq = {
      jobId: 'job-d',
      runId: 'run-d',
      title: 'Discord test',
      includeLinks: false,
      body: 'hi',
      target: { kind: 'surface' as const, surfaceKind: 'discord' as const, address: 'https://discord.com/api/webhooks/1/tok' },
    };
    // Interaction credentials take precedence over webhook address and channelId -> true!
    expect(discordStrategy.repeatSafe!({
      ...baseDiscordReq,
      binding: {
        id: 'route-1',
        surfaceKind: 'discord',
        surfaceId: 'discord',
        externalId: 'chan-1',
        metadata: { applicationId: '  app-123  ', interactionToken: '  tok-456  ' },
      },
    })).toBe(true);
    // Whitespace-only interaction credentials do NOT count as repeat-safe.
    expect(discordStrategy.repeatSafe!({
      ...baseDiscordReq,
      target: { kind: 'surface', surfaceKind: 'discord' },
      binding: {
        id: 'route-2',
        surfaceKind: 'discord',
        surfaceId: 'discord',
        externalId: '',
        metadata: { applicationId: '   ', interactionToken: '  ' },
      },
    })).toBe(false);
    // Explicit webhook URL without interaction credentials -> false even with announces.
    expect(discordStrategy.repeatSafe!({
      ...baseDiscordReq,
      announces: 'announce-1',
    })).toBe(false);
    // Channel ID without announces -> false; with announces -> true.
    expect(discordStrategy.repeatSafe!({
      ...baseDiscordReq,
      target: { kind: 'surface', surfaceKind: 'discord', address: '123456789' },
    })).toBe(false);
    expect(discordStrategy.repeatSafe!({
      ...baseDiscordReq,
      target: { kind: 'surface', surfaceKind: 'discord', address: '123456789' },
      announces: 'announce-2',
    })).toBe(true);

    // 10b. extractResponseId extracts Matrix, Twilio, WhatsApp Meta Cloud, BlueBubbles, and existing fields.
    expect(extractResponseId({ event_id: '$ev-matrix-1' })).toBe('$ev-matrix-1');
    expect(extractResponseId({ sid: 'SM1234567890' })).toBe('SM1234567890');
    expect(extractResponseId({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.HBgM123' }] })).toBe('wamid.HBgM123');
    expect(extractResponseId({ status: 200, message: 'Success', data: { guid: 'bb-guid-nested' } })).toBe('bb-guid-nested');
    expect(extractResponseId({ guid: 'bb-guid-top' })).toBe('bb-guid-top');
    expect(extractResponseId({ id: 42 })).toBe('42');
    expect(extractResponseId({ name: 'spaces/AAA/messages/BBB' })).toBe('spaces/AAA/messages/BBB');
    expect(extractResponseId({ ok: true, result: { message_id: 99 } })).toBe('99');

    // 10c. AddressRateLimiter preserves LRU order when an older address makes refused retries.
    const limiter = new AddressRateLimiter(1, 2);
    expect(limiter.allow('10.0.0.1', 1_000)).toBe(true);
    expect(limiter.allow('10.0.0.2', 2_000)).toBe(true);
    // Refused retry by older 10.0.0.1 MUST NOT promote it past fresher 10.0.0.2!
    expect(limiter.allow('10.0.0.1', 3_000)).toBe(false);
    // New 3rd address forces capacity eviction of oldest (10.0.0.1), keeping fresher 10.0.0.2!
    expect(limiter.allow('10.0.0.3', 4_000)).toBe(true);
    expect(limiter.trackedAddresses).toBe(2);
    // 10.0.0.2 is STILL tracked (so its retry at t=5000 is refused), whereas evicted 10.0.0.1 was forgotten.
    expect(limiter.allow('10.0.0.2', 5_000)).toBe(false);
    // Refused retry before expiry also does not prevent expired entry from being trimmed later.
    const expiryLimiter = new AddressRateLimiter(1, 10);
    expect(expiryLimiter.allow('10.1.0.1', 1_000)).toBe(true);
    expect(expiryLimiter.allow('10.1.0.2', 20_000)).toBe(true);
    expect(expiryLimiter.allow('10.1.0.1', 30_000)).toBe(false);
    // At t = 65_000, cutoff is 5_000: 10.1.0.1 (newest=1_000) is expired and trimmed; 10.1.0.2 (newest=20_000) remains.
    expect(expiryLimiter.allow('10.1.0.3', 65_000)).toBe(true);
    expect(expiryLimiter.trackedAddresses).toBe(2);

    // 10d. verifyStepUpAssertion handles corrupt base64url publicKeyCose cleanly; StepUpService.mintChallenge guards NaN/Infinity TTL.
    const rpId = 'daemon.example.test';
    const rpHash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rpId)));
    const authDataBytes = new Uint8Array(37);
    authDataBytes.set(rpHash, 0);
    authDataBytes[32] = 0x05; // UP + UV
    authDataBytes[36] = 1; // signCount = 1
    const challengeStr = 'test-challenge-r4';
    const clientDataBytes = new TextEncoder().encode(JSON.stringify({
      type: 'webauthn.get',
      challenge: challengeStr,
      origin: 'https://daemon.example.test',
    }));
    const validDer = new Uint8Array([0x30, 0x08, 0x02, 0x02, 0x01, 0x02, 0x02, 0x02, 0x03, 0x04]);
    const corruptKeyResult = await verifyStepUpAssertion({
      envelope: {
        credentialId: 'cred-corrupt',
        authenticatorData: toBase64Url(authDataBytes),
        clientDataJSON: toBase64Url(clientDataBytes),
        signature: toBase64Url(validDer),
      },
      credential: {
        credentialId: 'cred-corrupt',
        publicKeyCose: '!!!not+valid/base64url===',
        signCount: 0,
        createdAt: 1_000,
      },
      expectedChallenge: challengeStr,
      rpId,
      allowedOrigins: ['https://daemon.example.test'],
      requireUserVerification: true,
    });
    expect(corruptKeyResult).toEqual({ ok: false, reason: 'bad-public-key' });

    const stepUpNow = 1_700_000_000_000;
    const stepUp = new StepUpService({
      secrets: { get: async () => null, set: async () => {} },
      now: () => stepUpNow,
    });
    const nanChallenge = stepUp.mintChallenge({ ttlMs: Number.NaN, principalId: 'p-1' });
    const infChallenge = stepUp.mintChallenge({ ttlMs: Number.POSITIVE_INFINITY, principalId: 'p-1' });
    expect(Number.isFinite(nanChallenge.expiresAt)).toBe(true);
    expect(nanChallenge.expiresAt).toBe(stepUpNow + 120_000);
    expect(infChallenge.expiresAt).toBe(stepUpNow + 120_000);

    // 10e. TriggerManager.eventProjects prunes removed triggers whose events have been swept/trimmed.
    let trigClock = 10_000;
    const trigMgr = new TriggerManager({
      storePath: join(dir, 'triggers-prune.json'),
      config: { enabled: true },
      now: () => trigClock,
      probeIo: {
        fetch: async () => ({ status: 200, ok: true, text: async () => 'go' }),
        readFile: async () => '',
        statFile: () => null,
        runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        callTool: async () => '',
      },
      actions: {
        runAgentTurn: async () => 'done',
        runGrant: async () => 'done',
      },
    });
    cleanups.push(async () => {
      trigMgr.shutdown();
      await trigMgr.join();
    });
    const ephemeral = await trigMgr.create({
      id: 'ephemeral-prune',
      label: 'Ephemeral',
      workingDirectory: join(dir, 'proj-prune'),
      createdAt: trigClock,
      spec: {
        kind: 'condition',
        probe: { kind: 'http', url: 'https://probe.example.test/go' },
        extract: { kind: 'raw' },
        rule: { kind: 'value', operator: 'eq', operand: 'go' },
      },
      action: { kind: 'agent-turn', prompt: 'run' },
    });
    await trigMgr.runCheck(ephemeral.definition.id);
    await trigMgr.join();
    const eventProjects = (trigMgr as unknown as { eventProjects: Map<string, string> }).eventProjects;
    expect(eventProjects.has(ephemeral.definition.id)).toBe(true);
    trigMgr.remove(ephemeral.definition.id);
    // Advance clock past default 24h eventLogTtlMs and run sweep() -> event & eventProjects entry are pruned.
    trigClock += 8 * 24 * 60 * 60 * 1000;
    trigMgr.sweep();
    expect(eventProjects.has(ephemeral.definition.id)).toBe(false);

    // 10f. ControlPlaneWebSocketHelper forwards x-goodvibes-explicit-user-request on WS method+path calls only when explicitUserRequest === true.
    const wsForwardedHeaders: Array<Record<string, string> | undefined> = [];
    const wsHelper = new ControlPlaneWebSocketHelper(
      {
        controlPlaneGateway: new ControlPlaneGateway({ runtimeBus: new RuntimeEventBus() }),
        authToken: () => 'fixture-operator-token',
      } as unknown as DaemonControlPlaneContext,
      {
        authRevision: () => 1,
      } as never,
      {
        invokeGatewayMethodCall: async () => ({ status: 200, ok: true, body: {} }),
        invokeWebSocketControlPlaneCall: async (input) => {
          wsForwardedHeaders.push(input.headers);
          return { status: 200, ok: true, body: { ok: true } };
        },
      },
    );
    const fakeWs = {
      data: {
        channel: 'control-plane' as const,
        domains: [],
        clientKind: 'tui' as const,
        authenticated: true,
        principalId: 'owner-1',
        principalKind: 'user' as const,
        admin: true,
        scopes: ['*'],
        authToken: 'fixture-operator-token',
        authRevision: 1,
        clientId: 'ws-1',
      },
      send() {},
    };
    await wsHelper.handleControlPlaneWebSocketMessage(
      fakeWs,
      JSON.stringify({ type: 'call', id: 'c1', method: 'POST', path: '/config', explicitUserRequest: true }),
    );
    await wsHelper.handleControlPlaneWebSocketMessage(
      fakeWs,
      JSON.stringify({ type: 'call', id: 'c2', method: 'POST', path: '/config', explicitUserRequest: 'true' }),
    );
    expect(wsForwardedHeaders[0]?.['x-goodvibes-explicit-user-request']).toBe('true');
    expect(wsForwardedHeaders[1]?.['x-goodvibes-explicit-user-request']).toBeUndefined();

    // 10g. Tailscale async runner truncates bounded stderr on a valid UTF-8 character boundary (never splits multi-byte sequences into U+FFFD).
    const tsResult = await defaultTailscaleRunner().runAsync!(
      process.execPath,
      ['-e', "process.stderr.write('€'.repeat(25000))"],
    );
    expect(tsResult.status).toBe(0);
    expect(tsResult.stderr.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(tsResult.stderr, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    expect(tsResult.stderr).not.toContain('\uFFFD');
  });

  test('11. Round-5 Track B: RelaySecureChannel bigint >= 2^53 counters, canonical DER ECDSA, wildcard scopes, bounded GraphQL/OTLP/nonce reads, waitingLines cancel, and http-core dot-segment refusal', async () => {
    // 11a. RelaySecureChannel handles 64-bit bigint counters >= 2^53 without float64 precision loss or false replay rejection.
    const rawKeyA = new Uint8Array(32).fill(0x11);
    const rawKeyB = new Uint8Array(32).fill(0x22);
    const clientToDaemonKey = await crypto.subtle.importKey('raw', rawKeyA, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    const daemonToClientKey = await crypto.subtle.importKey('raw', rawKeyB, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    const transcriptHash = new Uint8Array(32).fill(0x33);
    const keys = { clientToDaemonKey, daemonToClientKey, transcriptHash };
    const sender = new RelaySecureChannel(keys, 'client');
    const receiver = new RelaySecureChannel(keys, 'daemon');
    const highBase = (1n << 53n) + 1n; // 9007199254740993n: beyond Number.MAX_SAFE_INTEGER
    (sender as unknown as { sendCounter: bigint }).sendCounter = highBase;
    (receiver as unknown as { lastRecvCounter: bigint }).lastRecvCounter = highBase - 1n;

    const frame1 = await sender.seal(new TextEncoder().encode('frame-high-1'));
    const frame2 = await sender.seal(new TextEncoder().encode('frame-high-2'));
    expect(new DataView(frame1.buffer).getBigUint64(0, false)).toBe(highBase);
    expect(new DataView(frame2.buffer).getBigUint64(0, false)).toBe(highBase + 1n);

    expect(new TextDecoder().decode(await receiver.open(frame1))).toBe('frame-high-1');
    expect(new TextDecoder().decode(await receiver.open(frame2))).toBe('frame-high-2');
    // Replaying frame1 must be rejected.
    await expect(receiver.open(frame1)).rejects.toThrow(/replay or reorder/i);

    // 11b. derToRawEcdsaSignature enforces strict canonical ASN.1 DER positive integer encoding.
    // Negative r (high bit set without leading 0x00) -> null.
    expect(derToRawEcdsaSignature(new Uint8Array([0x30, 0x06, 0x02, 0x01, 0x80, 0x02, 0x01, 0x01]))).toBeNull();
    // Non-canonical redundant leading 0x00 when next byte high bit is 0 -> null.
    expect(derToRawEcdsaSignature(new Uint8Array([0x30, 0x07, 0x02, 0x02, 0x00, 0x7f, 0x02, 0x01, 0x01]))).toBeNull();
    // Double leading 0x00 -> null.
    expect(derToRawEcdsaSignature(new Uint8Array([0x30, 0x08, 0x02, 0x03, 0x00, 0x00, 0x80, 0x02, 0x01, 0x01]))).toBeNull();
    // Canonical single leading 0x00 when next byte has high bit set -> valid 64-byte signature!
    const canonicalHighBit = derToRawEcdsaSignature(new Uint8Array([0x30, 0x07, 0x02, 0x02, 0x00, 0x80, 0x02, 0x01, 0x01]));
    expect(canonicalHighBit).not.toBeNull();
    expect(canonicalHighBit![31]).toBe(0x80);
    expect(canonicalHighBit![63]).toBe(0x01);

    // 11c. KnowledgeGraphqlService writeAccessRefusal honors wildcard scopes ['*'] and ['write:*'], and rejects ['read:*'].
    let deletedSchedules = 0;
    const gqlService = new KnowledgeGraphqlService({
      deleteSchedule: async () => {
        deletedSchedules += 1;
        return true;
      },
    } as never);
    const mutation = 'mutation { deleteSchedule(id: "sched-1") }';
    const starRes = await gqlService.execute({ query: mutation, admin: true, scopes: ['*'] });
    expect(starRes.errors).toBeUndefined();
    const prefixRes = await gqlService.execute({ query: mutation, admin: true, scopes: ['write:*'] });
    expect(prefixRes.errors).toBeUndefined();
    expect(deletedSchedules).toBe(2);
    const deniedRes = await gqlService.execute({ query: mutation, admin: true, scopes: ['read:*'] });
    expect(deniedRes.errors?.[0]?.message).toContain('write:knowledge');
    expect(deletedSchedules).toBe(2);

    // ControlPlaneAuthHelper.requireRemotePeer honors wildcard peer scopes ['*'] and ['peer:*'].
    const peerAuthHelper = new ControlPlaneAuthHelper({
      runtimeBus: new RuntimeEventBus(),
      trustProxyEnabled: () => false,
      distributedRuntime: {
        authenticatePeerToken: async (tok: string) => {
          if (tok === 'star') return { peer: { id: 'p1' }, token: { scopes: ['*'] } };
          if (tok === 'prefix') return { peer: { id: 'p2' }, token: { scopes: ['peer:*'] } };
          if (tok === 'limited') return { peer: { id: 'p3' }, token: { scopes: ['read:peer'] } };
          return null;
        },
      },
    } as unknown as DaemonControlPlaneContext);
    const reqWithPeer = (tok: string) => new Request('http://127.0.0.1:3421/api/peer/heartbeat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}` },
    });
    expect(await peerAuthHelper.requireRemotePeer(reqWithPeer('star'), 'peer:heartbeat')).not.toBeInstanceOf(Response);
    expect(await peerAuthHelper.requireRemotePeer(reqWithPeer('prefix'), 'peer:heartbeat')).not.toBeInstanceOf(Response);
    const deniedPeer = await peerAuthHelper.requireRemotePeer(reqWithPeer('limited'), 'peer:heartbeat');
    expect(deniedPeer).toBeInstanceOf(Response);
    expect((deniedPeer as Response).status).toBe(403);

    // 11d. PROGRAM_NONCE_PATH uses deps.parseJsonBody instead of unbounded req.json().
    let parseJsonBodyCalled = false;
    const nonceReq = new Request(`http://127.0.0.1:3421${PROGRAM_NONCE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nonce: 'a'.repeat(64) }),
    });
    bindLocalOrigin(nonceReq);
    const nonceRes = await dispatchPreAuthRoutes({
      context: {
        configManager: { get: () => false },
        channelPlugins: { getByPath: () => null, handleInbound: async () => null },
      } as unknown as DaemonHttpRouterContext,
      authFailures: createAuthFailureAudit(new RuntimeEventBus()),
      signInLimiter: new AddressRateLimiter(10),
      pairRequestLimiter: new AddressRateLimiter(10),
      principalOf: () => ({
        principalId: 'local',
        principalKind: 'user',
        credentialKind: 'local',
        admin: true,
        scopes: ['*'],
        scopeSet: new Set(['*']),
        roles: ['admin'],
        actor: { class: 'owner', id: 'local', scopes: 'all', via: 'local' },
        authRevision: 1,
      }),
      parseJsonBody: async () => {
        parseJsonBodyCalled = true;
        return Response.json({ error: 'Payload exceeds limit' }, { status: 413 });
      },
      dispatchRequest: async () => null,
    }, nonceReq);
    expect(parseJsonBodyCalled).toBe(true);
    expect(nonceRes?.status).toBe(413);

    // 11e. Knowledge application/graphql and OTLP ingest stream with byte caps and cancel oversized chunked bodies before buffering.
    let gqlStreamCancelled = false;
    let gqlChunksPulled = 0;
    const hugeGqlStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        gqlChunksPulled += 1;
        controller.enqueue(new Uint8Array(256 * 1024).fill(0x20));
      },
      cancel() {
        gqlStreamCancelled = true;
      },
    });
    const knowledgeHandlers = createDaemonKnowledgeRouteHandlers({
      resolveAuthenticatedPrincipal: () => ({ principalId: 'owner', principalKind: 'user', admin: true, scopes: ['*'] }),
      parseOptionalJsonBody: async () => null,
      parseJsonText: () => ({}),
    } as unknown as DaemonKnowledgeRouteContext);
    const gqlRes = await knowledgeHandlers.executeKnowledgeGraphql(new Request('http://127.0.0.1:3421/api/v1/knowledge/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/graphql' },
      body: hugeGqlStream,
    }));
    expect(gqlRes.status).toBe(413);
    expect(gqlStreamCancelled).toBe(true);
    expect(gqlChunksPulled).toBeLessThanOrEqual(6);

    let otlpStreamCancelled = false;
    let otlpChunksPulled = 0;
    const hugeOtlpStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        otlpChunksPulled += 1;
        controller.enqueue(new Uint8Array(1024 * 1024).fill(0x20));
      },
      cancel() {
        otlpStreamCancelled = true;
      },
    });
    const telemetryHandlers = createDaemonTelemetryRouteHandlers({
      telemetryApi: null,
      resolveAuthenticatedPrincipal: () => ({
        principalId: 'owner',
        principalKind: 'user',
        admin: true,
        scopes: ['ingest:telemetry'],
      }),
      ingestSink: { ingestLogs: () => {}, ingestTraces: () => {}, ingestMetrics: () => {} },
    });
    const otlpRes = await telemetryHandlers.postTelemetryOtlpLogs(new Request('http://127.0.0.1:3421/v1/logs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: hugeOtlpStream,
    }));
    expect(otlpRes.status).toBe(413);
    expect(otlpStreamCancelled).toBe(true);
    expect(otlpChunksPulled).toBeLessThanOrEqual(6);

    // 11f. waitingLinesResponse handles client disconnect/cancel mid-wait cleanly without unhandled rejection.
    let releaseInvoke!: (res: Response) => void;
    const controlHandlers = createDaemonControlRouteHandlers({
      gatewayMethods: { get: () => ({ id: 'status.get', access: 'operator' }) },
      resolveAuthenticatedPrincipal: () => ({
        principalId: 'owner',
        principalKind: 'user',
        credentialKind: 'local',
        admin: true,
        scopes: ['*'],
        actor: { class: 'owner', id: 'owner', scopes: 'all', via: 'local' },
      }),
      parseOptionalJsonBody: async () => ({ body: {} }),
      extractAuthToken: () => 'tok',
      invokeGatewayMethodCall: () => new Promise((resolve) => {
        noticeWaiting({ question: 'Approve?', where: 'card-1' });
        releaseInvoke = (response) => resolve({ status: response.status, body: { ok: true } });
      }),
    } as never);
    const waitingRes = await controlHandlers.invokeGatewayMethod('status.get', new Request('http://127.0.0.1:3421/api/control-plane/methods/status.get', {
      method: 'POST',
      headers: { [WAITING_LINES_HEADER]: '1', 'content-type': 'application/json' },
      body: JSON.stringify({ body: {} }),
    }));
    expect(waitingRes.status).toBe(200);
    const waitReader = waitingRes.body!.getReader();
    const firstChunk = await waitReader.read();
    expect(new TextDecoder().decode(firstChunk.value)).toContain('Approve?');
    await waitReader.cancel('client-disconnected');
    // Resolving after client disconnect must not throw or trigger an unhandled promise rejection.
    releaseInvoke(Response.json({ ok: true }));
    await Promise.resolve();

    // 11g. transport-http/http-core rejects '.' and '..' path parameters with ContractError.
    const transport = createHttpJsonTransport({ baseUrl: 'http://127.0.0.1:3421' });
    expect(() => transport.resolveContractRequest('GET', '/api/v1/sessions/{sessionId}', { sessionId: '..' })).toThrow(ContractError);
    expect(() => transport.resolveContractRequest('GET', '/api/v1/sessions/{sessionId}', { sessionId: '.' })).toThrow(ContractError);
    expect(transport.resolveContractRequest('GET', '/api/v1/sessions/{sessionId}', { sessionId: 'sess-123' }).url)
      .toBe('http://127.0.0.1:3421/api/v1/sessions/sess-123');
  });

  test('12. R6 Track B: pre-route 413 body cap, wildcard scopeMatches intersection & degenerate :* rejection, and relay-transport 204/205/304 streamed answers', async () => {
    // 12a. Pre-route bounded JSON peek caps oversized bodies at 413 across router-admission, ProjectPlanningRoutes, and replayKeyedRequest.
    const makeOversizedStream = (onCancel: () => void) => new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(512 * 1024).fill(0x20));
      },
      cancel() { onCancel(); },
    });

    const catalog = new GatewayMethodCatalog();
    const ownerPrincipal = {
      principalId: 'owner',
      principalKind: 'user' as const,
      credentialKind: 'local' as const,
      admin: true,
      scopes: ['*'],
      scopeSet: new Set(['*']),
      roles: ['admin'],
      actor: { class: 'owner' as const, id: 'owner', scopes: 'all' as const, via: 'local' as const },
      authRevision: 1,
    };
    const admission = createRouterAdmission({
      context: {
        gatewayMethods: catalog,
        authenticateRequest: () => ({ principal: ownerPrincipal }),
      } as unknown as DaemonHttpRouterContext,
      knowledgeMakers: new WeakMap(),
      getRouteTable: () => ({ handlers: {} }) as never,
    });

    let folderStreamCancelled = false;
    const hugeFolderReq = new Request('http://127.0.0.1:3421/api/sessions/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: makeOversizedStream(() => { folderStreamCancelled = true; }),
    });
    const folderRes = await admission.refuseUnreachableRecords(hugeFolderReq);
    expect(folderRes?.status).toBe(413);
    expect(folderStreamCancelled).toBe(true);

    // Caching: a normal JSON request is parsed once and reused across repeated peeks.
    const smallReq = new Request('http://127.0.0.1:3421/api/projects/planning/work-plan/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workingDirectory: '/tmp/demo' }),
    });
    const peek1 = await peekBoundedJsonBody(smallReq);
    const peek2 = await peekBoundedJsonBody(smallReq);
    expect(peek1).toEqual({ kind: 'ok', body: { workingDirectory: '/tmp/demo' } });
    expect(peek2).toBe(peek1);

    // ProjectPlanningRoutes.handle returns 413 immediately on oversized body in namedProject.
    let planningStreamCancelled = false;
    const planningRoutes = new ProjectPlanningRoutes({
      projectPlanningService: {} as never,
      parseJsonBody: async () => ({}),
      parseOptionalJsonBody: async () => null,
      requireAdmin: () => null,
    });
    const hugePlanningReq = new Request('http://127.0.0.1:3421/api/projects/planning/work-plan/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: makeOversizedStream(() => { planningStreamCancelled = true; }),
    });
    const planningRes = await planningRoutes.handle(hugePlanningReq);
    expect(planningRes?.status).toBe(413);
    expect(planningStreamCancelled).toBe(true);

    // replayKeyedRequest returns 413 immediately on oversized non-upload body without dispatching.
    let replayStreamCancelled = false;
    let replayDispatched = false;
    const replayStore = new IdempotentReplayStore(join(dir, 'replay'));
    const hugeReplayReq = new Request('http://127.0.0.1:3421/api/sessions/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'k-oversized-1' },
      body: makeOversizedStream(() => { replayStreamCancelled = true; }),
    });
    const replayRes = await replayKeyedRequest(
      replayStore,
      {
        principalId: 'owner',
        methodId: 'sessions.register',
        key: 'k-oversized-1',
        req: hugeReplayReq,
        withBody: (from, body) => new Request(from.url, { method: from.method, headers: from.headers, body }),
      },
      async () => {
        replayDispatched = true;
        return Response.json({ ok: true });
      },
    );
    expect(replayRes.status).toBe(413);
    expect(replayStreamCancelled).toBe(true);
    expect(replayDispatched).toBe(false);

    // 12b. scopeMatches rejects degenerate ':*', and all wildcard scope checks honor prefix wildcards.
    expect(scopeMatches(':*', ':foo')).toBe(false);
    expect(scopeMatches(':*', 'read:foo')).toBe(false);
    expect(scopeMatches(':*', ':*')).toBe(true);
    expect(scopeMatches('read:*', 'read:sessions')).toBe(true);
    expect(scopeMatches('read:*', 'write:sessions')).toBe(false);

    // streamAuthority: opened with ['read:sessions'] stays authorized under ['read:*'], closes when narrowed from ['read:*'] to ['read:sessions'].
    let currentStreamPrincipal = {
      ...ownerPrincipal,
      admin: false,
      scopes: ['read:sessions'],
      scopeSet: new Set(['read:sessions']),
    };
    const streamAdmission = createRouterAdmission({
      context: {
        gatewayMethods: catalog,
        authenticateRequest: () => ({ principal: currentStreamPrincipal }),
      } as unknown as DaemonHttpRouterContext,
      knowledgeMakers: new WeakMap(),
      getRouteTable: () => ({ handlers: {} }) as never,
    });
    const streamAuth1 = streamAdmission.streamAuthority(new Request('http://127.0.0.1:3421/api/events'));
    currentStreamPrincipal = { ...currentStreamPrincipal, scopes: ['read:*'], scopeSet: new Set(['read:*']) };
    expect(streamAuth1.isAuthorized?.()).toBe(true);

    const streamAuth2 = streamAdmission.streamAuthority(new Request('http://127.0.0.1:3421/api/events'));
    currentStreamPrincipal = { ...currentStreamPrincipal, scopes: ['read:sessions'], scopeSet: new Set(['read:sessions']) };
    expect(streamAuth2.isAuthorized?.()).toBe(false);

    // gateGatewayBinding (followsOwnSessions) admits control.events.stream for wildcard 'read:*', refuses ':*'.
    const streamReq = new Request('http://127.0.0.1:3421/api/control-plane/events', { method: 'GET' });
    expect(gateGatewayBinding(streamReq, {
      gatewayMethods: catalog,
      authenticateRequest: () => ({
        principal: {
          actor: { class: 'device', id: 'dev-1', scopes: new Set(['read:*']), via: 'http' },
        },
      }),
    })).toBeNull();
    const deniedDegenerate = gateGatewayBinding(streamReq, {
      gatewayMethods: catalog,
      authenticateRequest: () => ({
        principal: {
          actor: { class: 'device', id: 'dev-1', scopes: new Set([':*']), via: 'http' },
        },
      }),
    });
    expect(deniedDegenerate?.status).toBe(403);

    // sharedKindsOfScopes matches prefix wildcards and rejects ':*'.
    const kindScopes = new Map([
      ['calendar' as const, new Set(['read:calendar', 'write:calendar'])],
      ['mail' as const, new Set(['read:email'])],
    ]);
    expect(sharedKindsOfScopes(['read:*'], kindScopes)).toEqual(['calendar', 'mail']);
    expect(sharedKindsOfScopes([':*'], kindScopes)).toEqual([]);

    // admitGatewayMethodCall computes wildcard-aware scope intersection.
    let observedAdmittedScopes: readonly string[] | undefined;
    const listDesc = catalog.get('sessions.list')!;
    const callAuth = new ControlPlaneAuthHelper({
      gatewayMethods: catalog,
      authToken: () => 'tok',
      trustProxyEnabled: () => false,
    } as never);
    const wildcardFreshPrincipal = {
      principalId: 'user-1',
      principalKind: 'user' as const,
      credentialKind: 'device-token' as const,
      admin: false,
      scopes: ['read:sessions', 'write:sessions'],
      scopeSet: new Set(['read:sessions', 'write:sessions']),
      roles: [],
      actor: { class: 'device' as const, id: 'user-1', scopes: new Set(['read:sessions', 'write:sessions']), via: 'http' as const },
      authRevision: 1,
    };
    const admittedWildcard = await admitGatewayMethodCall(
      { gatewayMethods: catalog } as unknown as DaemonControlPlaneContext,
      {
        ...callAuth,
        callActor: (_p: unknown, _a: boolean, scopes: readonly string[]) => {
          observedAdmittedScopes = scopes;
          return { class: 'device', id: 'user-1', scopes: new Set(scopes), via: 'http' };
        },
        validateGatewayInvocation: () => null,
      } as unknown as ControlPlaneAuthHelper,
      {
        methodId: listDesc.id,
        authToken: 'tok',
        context: {
          principalId: 'user-1',
          principalKind: 'user',
          admin: false,
          scopes: ['read:*'],
        },
      },
      wildcardFreshPrincipal,
    );
    expect(admittedWildcard.ok).toBe(true);
    expect(observedAdmittedScopes).toEqual(['read:sessions']);

    // 12c. relay-transport handles streamed 204/205/304 responses without throwing or tearing down the WebSocket.
    const daemonKey = await generateRelayIdentity();
    const rid = await relayIdentityRendezvousId(daemonKey);
    const pairing = createRelayPairingPayload({
      relayUrl: 'wss://relay.invalid/connect',
      rid,
      daemonPublicKey: await relayIdentityPublicKeyBase64Url(daemonKey),
      code: 'relay-code-null-body-test',
    });
    let daemonChannel: RelaySecureChannel | null = null;
    let wsClosed = false;
    const mockRelayWs = (): RelayWebSocketLike => {
      const listeners = new Map<string, Array<(event: unknown) => void>>();
      const fire = (type: string, event: unknown) => queueMicrotask(() => {
        for (const listener of listeners.get(type) ?? []) listener(event);
      });
      const toClient = (data: string | Uint8Array) => {
        fire('message', { data: typeof data === 'string' ? data : data.slice().buffer });
      };
      fire('open', {});
      return {
        binaryType: 'arraybuffer',
        addEventListener: (type, listener) => {
          listeners.set(type, [...(listeners.get(type) ?? []), listener]);
        },
        close: () => { wsClosed = true; },
        send: (data) => {
          if (typeof data === 'string') {
            if (decodeControlFrame(data)?.t === 'connect') {
              toClient(encodeControlFrame({ t: 'connected', pipe: 'pipe-204' }));
            }
            return;
          }
          const frameBytes = new Uint8Array(data instanceof ArrayBuffer ? data : data.slice().buffer);
          void (async () => {
            if (!daemonChannel) {
              const answered = await respondToHandshake(daemonKey, encodeUtf8(rid), frameBytes);
              daemonChannel = new RelaySecureChannel(answered.keys, 'daemon');
              toClient(answered.message2);
              return;
            }
            const frame = decodeTunnelFrame(await daemonChannel.open(frameBytes));
            if (!frame) return;
            if (frame.header.kind === 'stream-open') {
              const status = frame.header.path === '/stream-204' ? 204
                : frame.header.path === '/stream-205' ? 205
                : 304;
              toClient(await daemonChannel.seal(encodeTunnelFrame(
                { id: frame.header.id, kind: 'response', status, headers: [['x-null-body', 'yes']] },
                new Uint8Array(0),
              )));
              return;
            }
            if (frame.header.kind === 'request') {
              toClient(await daemonChannel.seal(encodeTunnelFrame(
                { id: frame.header.id, kind: 'response', status: 200, headers: [['content-type', 'application/json']] },
                encodeUtf8(JSON.stringify({ stillAlive: true })),
              )));
            }
          })();
        },
      };
    };
    const relayClient = createRelayClient({ pairing, webSocketImpl: mockRelayWs });
    try {
      for (const [path, expectedStatus] of [['/stream-204', 204], ['/stream-205', 205], ['/stream-304', 304]] as const) {
        const res = await relayClient.fetch(`http://daemon.local${path}`, {
          headers: { Accept: 'text/event-stream' },
        });
        expect(res.status).toBe(expectedStatus);
        expect(res.body).toBeNull();
      }
      expect(wsClosed).toBe(false);
      expect(relayClient.ready).toBe(true);
      const after = await relayClient.fetch('http://daemon.local/api/health');
      expect(after.status).toBe(200);
      expect(await after.json()).toEqual({ stillAlive: true });
    } finally {
      relayClient.close();
    }
  });

  test('13. R7 Track B: strict Content-Length + relay recomputation, wildcard scopes, null-body 204/205/304 responses, and loopback lanHttpsOriginOf', async () => {
    // 13a. parseStrictContentLength rejects negative, comma-separated, trailing-char, and chunked headers.
    expect(parseStrictContentLength(new Request('http://127.0.0.1/x', { method: 'POST', headers: { 'content-length': '42' } }))).toBe(42);
    expect(parseStrictContentLength(new Request('http://127.0.0.1/x', { method: 'POST', headers: { 'content-length': '0' } }))).toBe(0);
    for (const headers of [
      { 'content-length': '-1' },
      { 'content-length': '1, 999999' },
      { 'content-length': '10abc' },
      { 'content-length': '10.5' },
      { 'content-length': '1', 'transfer-encoding': 'chunked' },
    ] as ReadonlyArray<Record<string, string>>) {
      expect(parseStrictContentLength(new Request('http://127.0.0.1/x', { method: 'POST', headers })), JSON.stringify(headers)).toBeNull();
    }

    // All 3 daemon body readers enforce maxBytes via streaming even when Content-Length is spoofed (e.g. -1, comma, chunked).
    const makeOversizedStreamReq = (headers: Record<string, string>, payloadBytes = 256) =>
      new Request('http://127.0.0.1/api/test', {
        method: 'POST',
        headers,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(JSON.stringify({ data: 'x'.repeat(payloadBytes) })));
            controller.close();
          },
        }),
      });
    for (const spoofHeaders of [
      { 'content-length': '-1', 'content-type': 'application/json' },
      { 'content-length': '1, 999999', 'content-type': 'application/json' },
      { 'content-length': '1', 'transfer-encoding': 'chunked', 'content-type': 'application/json' },
    ] as ReadonlyArray<Record<string, string>>) {
      const textRes = await readTextBodyWithinLimit(makeOversizedStreamReq(spoofHeaders), 64);
      expect(textRes instanceof Response && textRes.status === 413, JSON.stringify(spoofHeaders)).toBe(true);

      const peekRes = await peekBoundedJsonBody(makeOversizedStreamReq(spoofHeaders), 64);
      expect(peekRes.kind, JSON.stringify(spoofHeaders)).toBe('too-large');
      if (peekRes.kind === 'too-large') expect(peekRes.response.status).toBe(413);
    }

    // idempotent-replay body reader also rejects oversized body with spoofed Content-Length (-1 / chunked) AND handles 204/205/304 responses without throwing.
    const replayStore = new IdempotentReplayStore(join(dir, 'replay-r7'));
    const spoofedReplayReq = makeOversizedStreamReq(
      { 'content-length': '-1', 'content-type': 'application/json' },
      1_100_000,
    );
    const replayOversize = await replayKeyedRequest(
      replayStore,
      {
        principalId: 'owner-1',
        methodId: 'test.write',
        key: 'key-oversize',
        req: spoofedReplayReq,
        withBody: (from, body) => new Request(from.url, { method: from.method, headers: from.headers, body }),
      },
      async () => Response.json({ ok: true }),
    );
    expect(replayOversize.status).toBe(413);

    for (const status of [204, 205, 304] as const) {
      let dispatchCalls = 0;
      const makeKeyedReq = () => new Request(`http://127.0.0.1/api/null-${status}`, { method: 'POST', body: '{}' });
      const first = await replayKeyedRequest(
        replayStore,
        {
          principalId: 'owner-1',
          methodId: `test.null.${status}`,
          key: `key-null-${status}`,
          req: makeKeyedReq(),
          withBody: (from, body) => new Request(from.url, { method: from.method, headers: from.headers, body }),
        },
        async () => {
          dispatchCalls += 1;
          return new Response(null, { status });
        },
      );
      expect(first.status).toBe(status);
      expect(first.body).toBeNull();
      const replayed = await replayKeyedRequest(
        replayStore,
        {
          principalId: 'owner-1',
          methodId: `test.null.${status}`,
          key: `key-null-${status}`,
          req: makeKeyedReq(),
          withBody: (from, body) => new Request(from.url, { method: from.method, headers: from.headers, body }),
        },
        async () => {
          dispatchCalls += 1;
          return new Response(null, { status });
        },
      );
      expect(replayed.status).toBe(status);
      expect(replayed.body).toBeNull();
      expect(replayed.headers.get('Idempotent-Replayed')).toBe('true');
      expect(dispatchCalls).toBe(1);
    }

    // control-routes gatewayCallResponse returns null-body Response for 204/205/304 instead of throwing from Response.json.
    for (const status of [204, 205, 304] as const) {
      const controlHandlers = createDaemonControlRouteHandlers({
        version: '3.10.0',
        gatewayMethods: { get: () => ({ id: 'test.null', access: 'authenticated' }) },
        parseOptionalJsonBody: async () => ({ body: {} }),
        extractAuthToken: () => 'tok',
        resolveAuthenticatedPrincipal: () => ({
          principalId: 'owner-1',
          principalKind: 'user',
          credentialKind: 'local',
          admin: true,
          scopes: ['*'],
          scopeSet: new Set(['*']),
          roles: ['admin'],
          actor: { class: 'owner', id: 'owner-1', scopes: 'all', via: 'local' },
          authRevision: 1,
        }),
        invokeGatewayMethodCall: async () => ({ status, body: null }),
      } as never);
      const res = await controlHandlers.invokeGatewayMethod(
        'test.null',
        new Request('http://127.0.0.1:3421/api/control-plane/methods/test.null/invoke', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
      );
      expect(res.status).toBe(status);
      expect(res.body).toBeNull();
    }

    // 13b. Server-side relay-registration strips remote Transfer-Encoding & spoofed Content-Length, recomputes Content-Length from local body.byteLength, AND sends 204/205/304 stream-open response frames cleanly.
    const hub = new RelayHub();
    const relayIdentity = await generateRelayIdentity();
    const relayRid = await relayIdentityRendezvousId(relayIdentity);
    const bridgeToHub = (remoteAddress: string): RelayClientWebSocket & RelayWebSocketLike => {
      const listeners = new Map<string, Array<(event: unknown) => void>>();
      const fire = (type: string, event: unknown) => queueMicrotask(() => {
        for (const listener of listeners.get(type) ?? []) listener(event);
      });
      const serverSock: RelayServerSocket = {
        send(data) {
          fire('message', { data: typeof data === 'string' ? data : data.slice().buffer });
        },
        close(code, reason) {
          fire('close', { code, reason });
        },
      };
      const conn = hub.accept(serverSock, remoteAddress);
      fire('open', {});
      return {
        binaryType: 'arraybuffer',
        addEventListener(type, listener) {
          listeners.set(type, [...(listeners.get(type) ?? []), listener]);
        },
        send(data) {
          if (typeof data === 'string') conn.handleText(data);
          else conn.handleBinary(new Uint8Array(data instanceof ArrayBuffer ? data : data.slice().buffer));
        },
        close() {
          conn.handleClose();
        },
      };
    };

    const observedRelayHeaders: Array<{ path: string; contentLength: string | null; transferEncoding: string | null; actualBytes: number }> = [];
    let resolveRegistered!: () => void;
    const registeredReady = new Promise<void>((resolve) => { resolveRegistered = resolve; });
    const registration = createRelayDaemonRegistration({
      relayUrl: 'wss://relay.invalid/connect',
      identity: relayIdentity,
      localBaseUrl: 'http://127.0.0.1:3421',
      webSocketImpl: () => bridgeToHub('127.0.0.10'),
      onStatusChange: (status) => { if (status === 'registered') resolveRegistered(); },
      dispatch: async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/api/relay-cl-check') {
          const bytes = new Uint8Array(await req.arrayBuffer());
          observedRelayHeaders.push({
            path: pathname,
            contentLength: req.headers.get('content-length'),
            transferEncoding: req.headers.get('transfer-encoding'),
            actualBytes: bytes.byteLength,
          });
          return Response.json({ ok: true, bytes: bytes.byteLength });
        }
        if (pathname === '/api/relay-stream-204') return new Response(null, { status: 204, headers: { 'x-empty': 'yes' } });
        if (pathname === '/api/relay-stream-205') return new Response(null, { status: 205 });
        if (pathname === '/api/relay-stream-304') return new Response(null, { status: 304, headers: { etag: '"v1"' } });
        return new Response('Not found', { status: 404 });
      },
    });
    registration.start();
    await registeredReady;

    const realPairing = createRelayPairingPayload({
      relayUrl: 'wss://relay.invalid/connect',
      rid: relayRid,
      daemonPublicKey: await relayIdentityPublicKeyBase64Url(relayIdentity),
      code: 'relay-code-r7-server',
    });
    const client = createRelayClient({ pairing: realPairing, webSocketImpl: () => bridgeToHub('127.0.0.11') });
    try {
      const payload = JSON.stringify({ payload: 'A'.repeat(200) });
      const expectedBytes = Buffer.byteLength(payload, 'utf8');
      const postRes = await client.fetch('http://daemon.local/api/relay-cl-check', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': '1',
          'transfer-encoding': 'chunked',
        },
        body: payload,
      });
      expect(postRes.status).toBe(200);
      expect(observedRelayHeaders).toEqual([{
        path: '/api/relay-cl-check',
        contentLength: String(expectedBytes),
        transferEncoding: null,
        actualBytes: expectedBytes,
      }]);

      for (const [path, expectedStatus] of [
        ['/api/relay-stream-204', 204],
        ['/api/relay-stream-205', 205],
        ['/api/relay-stream-304', 304],
      ] as const) {
        const res = await client.fetch(`http://daemon.local${path}`, {
          headers: { Accept: 'text/event-stream' },
        });
        expect(res.status, path).toBe(expectedStatus);
        expect(res.body, path).toBeNull();
      }
    } finally {
      client.close();
      registration.stop();
    }

    // 13c. Wildcard scope matching across work.ts, work-ledger.ts, pairing.ts, and PermissionResolver.
    const ledgerReader: WorkLedgerReadClient = {
      projectId: 'proj-wildcard',
      readSnapshot: async () => ({ projectId: 'proj-wildcard', revision: 1, cursor: 1, works: [] }),
      history: async () => [],
      subscribe: () => () => {},
      dispose: () => {},
    };
    const scopeCatalog = new GatewayMethodCatalog();
    registerWorkGatewayMethods(scopeCatalog, {
      projectId: 'proj-wildcard',
      reader: ledgerReader,
      acquire: async () => ({
        statusByAttempt: () => ({
          kind: 'intent' as const,
          intent: null as never,
          currentTarget: null,
          currentAttempt: false,
          recovery: 'pending' as const,
        }),
      }),
    });
    registerWorkLedgerGatewayMethods(scopeCatalog, ledgerReader);

    const wildcardCtx = (scopes: readonly string[]) => ({
      query: {},
      body: { projectId: 'proj-wildcard' },
      isAuthorized: () => true,
      context: {
        principalId: 'device-1',
        principalKind: 'service' as const,
        credentialKind: 'device-token' as const,
        actor: { class: 'owner' as const, id: 'device-1', scopes: new Set(scopes), via: 'http' as const },
        admin: false,
        scopes: [...scopes],
      },
    });
    await expect(scopeCatalog.invoke('work.list', wildcardCtx(['read:*']))).resolves.toMatchObject({ works: [] });
    await expect(scopeCatalog.invoke('work.list', wildcardCtx(['write:*']))).rejects.toThrow(/read:work-ledger/i);
    await expect(scopeCatalog.invoke('workLedger.project', { ...wildcardCtx(['read:*']), body: {} })).resolves.toEqual({ projectId: 'proj-wildcard' });
    await expect(scopeCatalog.invoke('workLedger.project', { ...wildcardCtx(['write:*']), body: {} })).rejects.toThrow(/read:work-ledger/i);
    await expect(scopeCatalog.invoke('workLedger.snapshot', wildcardCtx(['read:*']))).resolves.toMatchObject({ projectId: 'proj-wildcard' });
    await expect(scopeCatalog.invoke('workLedger.snapshot', wildcardCtx(['write:*']))).rejects.toThrow(/read:work-ledger/i);

    expect(
      mintedPairingScopes({ principalId: 'dev-1', admin: false, scopes: ['read:*'] }, ['read:sessions', 'read:work-ledger']),
    ).toEqual(['read:sessions', 'read:work-ledger']);
    expect(() =>
      mintedPairingScopes({ principalId: 'dev-1', admin: false, scopes: ['read:*'] }, ['write:sessions']),
    ).toThrow(/write:sessions/);

    const resolver = new PermissionResolver({
      authenticated: true,
      authMode: 'shared-token',
      tokenPresent: true,
      authorizationHeaderPresent: true,
      sessionCookiePresent: false,
      admin: false,
      principalId: 'dev-1',
      principalKind: 'service',
      roles: ['viewer'],
      scopes: ['read:*'],
    });
    expect(resolver.hasScope('read:sessions')).toBe(true);
    expect(resolver.hasScope('write:sessions')).toBe(false);
    expect(resolver.hasAllScopes(['read:sessions', 'read:work-ledger'])).toBe(true);
    expect(resolver.hasAllScopes(['read:sessions', 'write:sessions'])).toBe(false);
    expect(resolver.hasAnyScope(['write:sessions', 'read:health'])).toBe(true);
    expect(resolver.hasAnyScope(['write:sessions', 'admin:config'])).toBe(false);
    const starResolver = new PermissionResolver({
      authenticated: true,
      authMode: 'shared-token',
      tokenPresent: true,
      authorizationHeaderPresent: true,
      sessionCookiePresent: false,
      admin: true,
      principalId: 'owner-1',
      principalKind: 'user',
      roles: ['admin'],
      scopes: ['*'],
    });
    expect(starResolver.hasAllScopes(['read:sessions', 'write:config'])).toBe(true);

    // 13d. lanHttpsOriginOf uses isLoopbackHost so loopback aliases return undefined while LAN hosts get https.
    for (const loopbackOrigin of [
      'http://localhost:3421',
      'http://localhost.:3421',
      'http://sub.localhost:3421',
      'http://127.0.0.1:3421',
      'http://[::1]:3421',
      'http://[0:0:0:0:0:0:0:1]:3421',
      'http://[::ffff:127.0.0.1]:3421',
    ]) {
      expect(lanHttpsOriginOf(loopbackOrigin, 3443), loopbackOrigin).toBeUndefined();
    }
    expect(lanHttpsOriginOf('http://192.168.1.42:3421', 3443)).toBe('https://192.168.1.42:3443');
  });

  test('14. R8 Track B: tailscale verifyHttpsAnswers timeout/cancel, browser CDP IPv6 & scheme check, watch-definition regex safety, daemon-api strict Content-Length, and hostModeForHostname brackets/loopback', async () => {
    const originalFetch = globalThis.fetch;
    try {
      // 14a. tailscale verifyHttpsAnswers uses fetchWithTimeout + redirect: manual, cancels body, and forwards invocation.signal.
      let tsSignal: AbortSignal | null | undefined;
      let tsRedirect: RequestRedirect | undefined;
      let tsBodyCancelled = false;
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        tsSignal = init?.signal;
        tsRedirect = init?.redirect;
        return new Response(
          new ReadableStream<Uint8Array>({ cancel() { tsBodyCancelled = true; } }),
          { status: 200 },
        );
      }) as unknown as typeof fetch;

      const okVerify = await verifyHttpsAnswers('https://box.tailnet.ts.net');
      expect(okVerify.ok).toBe(true);
      expect(tsSignal).toBeInstanceOf(AbortSignal);
      expect(tsRedirect).toBe('manual');
      expect(tsBodyCancelled).toBe(true);

      const preAborted = new AbortController();
      preAborted.abort(new Error('caller-stopped'));
      let abortedFetchCalled = false;
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        abortedFetchCalled = true;
        if (init?.signal?.aborted) throw init.signal.reason ?? new Error('aborted');
        return new Response('ok', { status: 200 });
      }) as unknown as typeof fetch;
      const abortedVerify = await verifyHttpsAnswers('https://box.tailnet.ts.net', preAborted.signal);
      expect(abortedVerify.ok).toBe(false);
      expect(abortedFetchCalled).toBe(true);

      // tailscale.serve.run forwards invocation.signal into deps.verifyHttps.
      let receivedSignal: AbortSignal | undefined;
      const tsCatalog = new GatewayMethodCatalog();
      registerTailscaleGatewayMethods(tsCatalog, {
        runner: {
          run: (_command, args) => {
            if (args[0] === 'status') {
              return { status: 0, stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'box.tailnet.ts.net.' } }), stderr: '' };
            }
            return { status: 0, stdout: '', stderr: '' };
          },
        },
        receipts: new TailscaleServeReceiptStore(join(dir, 'tailscale-receipts.json')),
        resolveWebUiPort: () => 3421,
        setPublicBaseUrl: () => {},
        verifyHttps: async (_url, signal) => {
          receivedSignal = signal;
          return { ok: true, detail: 'ok' };
        },
      });
      const invAc = new AbortController();
      await tsCatalog.invoke('tailscale.serve.run', {
        query: {},
        body: {},
        signal: invAc.signal,
        context: { principalId: 'owner-1', admin: true },
      });
      expect(receivedSignal).toBe(invAc.signal);

      // 14b. browser-cdp IPv6 fallback + assertLoopbackCdpEndpoint scheme enforcement.
      expect(cdpEndpointCandidates('http://[::1]:9222')).toEqual([
        'http://[::1]:9222',
        'http://127.0.0.1:9222',
      ]);
      expect(() => assertLoopbackCdpEndpoint('http://[::1]:9222')).not.toThrow();
      expect(() => assertLoopbackCdpEndpoint('ws://127.0.0.1:9222/devtools/browser')).not.toThrow();
      for (const badScheme of ['file://localhost/etc/passwd', 'ftp://127.0.0.1:9222', 'javascript:alert(1)']) {
        expect(() => assertLoopbackCdpEndpoint(badScheme), badScheme).toThrow(/unsupported protocol|not a port/i);
      }

      // 14c. watch-definition rejects empty/whitespace and ReDoS nested-quantifier match patterns with WatchValuesError.
      for (const badMatch of [undefined, '', '   ', '(a+)+', 'a'.repeat(513), '[unclosed']) {
        expect(
          () => watchDefinitionFromValues({ name: 'Log watch', kind: 'prints', command: 'tail -f app.log', match: badMatch }, undefined),
          String(badMatch),
        ).toThrow(WatchValuesError);
      }
      const validWatch = watchDefinitionFromValues(
        { name: 'Log watch', kind: 'prints', command: 'tail\n-f\napp.log', match: 'ERROR\\s+\\d+' },
        undefined,
      );
      expect(validWatch['id']).toBe('log-watch');

      // 14d. daemon-api strict Content-Length parsing and route adoption (knowledge GraphQL, OTLP telemetry, artifact upload).
      expect(parseDaemonContentLength(new Request('http://127.0.0.1/x', { headers: { 'content-length': '128' } }))).toBe(128);
      for (const badHeaders of [
        { 'content-length': '128', 'transfer-encoding': 'chunked' },
        { 'content-length': '' },
        { 'content-length': '-5' },
        { 'content-length': '1e6' },
        { 'content-length': '10, 20' },
        { 'content-length': '999999999999999999999' },
      ] as ReadonlyArray<Record<string, string>>) {
        expect(parseDaemonContentLength(new Request('http://127.0.0.1/x', { headers: badHeaders }))).toBeNull();
      }

      // Artifact upload with Transfer-Encoding + forged giant Content-Length falls through to real stream size (not false 413).
      const smallUploadReq = new Request('http://127.0.0.1/api/artifacts', {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': '999999999',
          'transfer-encoding': 'chunked',
        },
        body: new Uint8Array([1, 2, 3, 4]),
      });
      const uploadResult = await createArtifactFromUploadRequest(
        {
          getMaxBytes: () => 1024,
          create: async () => ({ id: 'art-1' }),
        },
        smallUploadReq,
      );
      expect(uploadResult).not.toBeInstanceOf(Response);

      // Telemetry OTLP ingest with Transfer-Encoding + forged giant Content-Length accepts real small JSON body.
      const ingestedLogs: Record<string, unknown>[] = [];
      const telemetryHandlers = createDaemonTelemetryRouteHandlers({
        telemetryApi: null,
        resolveAuthenticatedPrincipal: () => ({
          principalId: 'owner',
          principalKind: 'user',
          admin: true,
          scopes: ['ingest:telemetry'],
        }),
        ingestSink: {
          ingestLogs: (p) => { ingestedLogs.push(p); },
          ingestTraces: () => {},
          ingestMetrics: () => {},
        },
      });
      const otlpRes = await telemetryHandlers.postTelemetryOtlpLogs(new Request('http://127.0.0.1/api/v1/telemetry/otlp/v1/logs', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': '999999999',
          'transfer-encoding': 'chunked',
        },
        body: JSON.stringify({ resourceLogs: [] }),
      }));
      expect(otlpRes.status).toBe(200);
      expect(ingestedLogs).toHaveLength(1);

      // Knowledge GraphQL with Transfer-Encoding + forged giant Content-Length falls through to real stream (not false 413).
      const knowledgeHandlers = createDaemonKnowledgeRouteHandlers({
        resolveAuthenticatedPrincipal: () => ({ principalId: 'owner', principalKind: 'user', admin: true, scopes: ['*'] }),
        parseOptionalJsonBody: async () => null,
        parseJsonText: () => ({}),
      } as unknown as DaemonKnowledgeRouteContext);
      const gqlChunkedRes = await knowledgeHandlers.executeKnowledgeGraphql(new Request('http://127.0.0.1/api/v1/knowledge/graphql', {
        method: 'POST',
        headers: {
          'content-type': 'application/graphql',
          'content-length': '999999999',
          'transfer-encoding': 'chunked',
        },
        body: '{ __typename }',
      }));
      expect(gqlChunkedRes.status).not.toBe(413);

      // 14e. hostModeForHostname strips brackets and delegates local detection to isLoopbackHost.
      expect(hostModeForHostname('[::]')).toBe('network');
      expect(hostModeForHostname('::')).toBe('network');
      expect(hostModeForHostname('0.0.0.0')).toBe('network');
      expect(hostModeForHostname('[::1]')).toBe('local');
      expect(hostModeForHostname('::1')).toBe('local');
      expect(hostModeForHostname('127.0.0.2')).toBe('local');
      expect(hostModeForHostname('sub.localhost')).toBe('local');
      expect(hostModeForHostname('[::ffff:127.0.0.1]')).toBe('local');
      expect(hostModeForHostname('192.168.1.5')).toBe('custom');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('15. R9 Audit B high/medium hardening: chunked multipart bounds, wildcard scope intersection, CDP loopback enforcement, probe safety, fleet detach parity, and CalDAV fail-closed', async () => {
    const originalFetch = globalThis.fetch;
    try {
      // 15a. Chunked multipart upload caps (totalReadBytes, totalNonFileBytes across preamble/extra-file/unnamed, fieldCount) and raw describeArtifactUpload Content-Length precheck.
      const boundary = 'r9bound';
      const chunkedMultipart = (chunks: readonly string[]): Request => new Request('http://127.0.0.1/api/artifacts', {
        method: 'POST',
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'transfer-encoding': 'chunked',
        },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
            controller.close();
          },
        }),
      });
      const tinyStore = { getMaxBytes: () => 64, create: async () => ({ id: 'art-r9' }) };

      // Control: valid small chunked multipart succeeds.
      const okMultipart = await createArtifactFromUploadRequest(
        tinyStore,
        chunkedMultipart([
          `--${boundary}\r\nContent-Disposition: form-data; name="kind"\r\n\r\nfile\r\n`,
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="ok.txt"\r\nContent-Type: text/plain\r\n\r\nhello\r\n--${boundary}--\r\n`,
        ]),
      );
      expect(okMultipart).not.toBeInstanceOf(Response);

      // Oversized preamble (> 1 MiB) without Content-Length -> 413 immediately.
      const bigPreambleRes = await createArtifactFromUploadRequest(
        tinyStore,
        chunkedMultipart([
          'X'.repeat(600 * 1024),
          'Y'.repeat(600 * 1024),
          `\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\nhi\r\n--${boundary}--\r\n`,
        ]),
      );
      expect(bigPreambleRes).toBeInstanceOf(Response);
      expect((bigPreambleRes as Response).status).toBe(413);

      // Oversized extra file part (> 1 MiB) -> 413.
      const extraFileRes = await createArtifactFromUploadRequest(
        tinyStore,
        chunkedMultipart([
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\nhi\r\n`,
          `--${boundary}\r\nContent-Disposition: form-data; name="extra"; filename="b.bin"\r\n\r\n`,
          'Z'.repeat(1_100 * 1024),
          `\r\n--${boundary}--\r\n`,
        ]),
      );
      expect(extraFileRes).toBeInstanceOf(Response);
      expect((extraFileRes as Response).status).toBe(413);

      // > 128 fields -> 413.
      const manyFields = Array.from({ length: 130 }, (_, i) =>
        `--${boundary}\r\nContent-Disposition: form-data; name="f${i}"\r\n\r\nv\r\n`,
      );
      manyFields.push(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\nhi\r\n--${boundary}--\r\n`);
      const manyFieldsRes = await createArtifactFromUploadRequest(tinyStore, chunkedMultipart(manyFields));
      expect(manyFieldsRes).toBeInstanceOf(Response);
      expect((manyFieldsRes as Response).status).toBe(413);

      // Raw describeArtifactUpload rejects oversized Content-Length before streaming.
      let rawReadCalled = false;
      const oversizedRawReq = new Request('http://127.0.0.1/api/artifacts', {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'content-length': '2048' },
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            rawReadCalled = true;
            controller.close();
          },
        }),
      });
      await expect(describeArtifactUpload(oversizedRawReq, 64)).rejects.toThrow(/64-byte limit/);
      expect(rawReadCalled).toBe(true); // drained during early rejection

      // 15b. Prefix-wildcard scope intersection preserves covered scopes in intersectScopes and ControlPlaneAuthHelper.
      expect(intersectScopes(['sessions:*'], ['sessions:read', 'sessions:write', 'tasks:read'])).toEqual([
        'sessions:read',
        'sessions:write',
      ]);
      expect(intersectScopes(['sessions:read', 'tasks:*'], ['*'])).toEqual(['sessions:read', 'tasks:*']);
      const wildcardCatalog = new GatewayMethodCatalog();
      wildcardCatalog.register({
        id: 'r9.sessions.read',
        title: 'Read sessions',
        category: 'sessions',
        source: 'plugin',
        description: 'Read sessions',
        access: 'authenticated',
        transport: ['http'],
        scopes: ['sessions:read'],
        inputSchema: { type: 'object' },
      }, () => ({ ok: true }));
      wildcardCatalog.register({
        id: 'r9.tasks.read',
        title: 'Read tasks',
        category: 'tasks',
        source: 'plugin',
        description: 'Read tasks',
        access: 'authenticated',
        transport: ['http'],
        scopes: ['tasks:read'],
        inputSchema: { type: 'object' },
      }, () => ({ ok: true }));
      const nativeSnapshot = {
        kind: 'pairing-token' as const,
        tokenId: 'tok-r9',
        principalId: 'paired:r9',
        authorityId: 'paired:r9',
        authorityRevision: 'rev-1',
        scopes: ['sessions:*'],
      };
      const pairingOwner = {
        authenticate: () => ({
          token: { id: 'tok-r9', deviceId: 'dev-r9', scopes: ['sessions:*'] },
          principalId: 'paired:r9',
          principalKind: 'paired-device' as const,
          admin: false,
          scopes: ['sessions:*'],
        }),
        authenticateNative: () => nativeSnapshot,
        withNativeAuthority: async <T>(
          _cred: unknown,
          _expected: unknown,
          op: (assertPaired: () => void) => T | Promise<T>,
        ): Promise<T> => op(() => {}),
      };
      const authHelper = new ControlPlaneAuthHelper({
        gatewayMethods: wildcardCatalog,
        authToken: () => undefined,
        pairingTokens: pairingOwner,
        runtimeBus: new RuntimeEventBus(),
      } as unknown as DaemonControlPlaneContext);
      const authority = authHelper.createNativeExecutionAuthority('gvpair_test_token', ['sessions:*'], 'device-token', false, true);
      expect(authority).not.toBeNull();
      const resolvedScopes = authority!.current()?.scopes ?? [];
      expect(resolvedScopes).toContain('sessions:read');
      expect(resolvedScopes).not.toContain('tasks:read');

      // 15c. Loopback-only CDP enforcement: port bounds, non-loopback host, redirect: 'manual', non-loopback webSocketDebuggerUrl, 64 KiB cap.
      expect(() => assertLoopbackCdpEndpoint('9222')).not.toThrow();
      expect(() => assertLoopbackCdpEndpoint('http://[::ffff:127.0.0.1]:9222')).not.toThrow();
      for (const badPort of ['0', '65536', '99999999']) {
        expect(() => assertLoopbackCdpEndpoint(badPort), badPort).toThrow(/not a valid port/i);
      }
      expect(() => assertLoopbackCdpEndpoint('http://127.evil.com:9222')).toThrow(/loopback/i);

      let seenRedirect: RequestRedirect | undefined;
      let fetchMode: 'redirect' | 'foreign-ws' | 'oversized' | 'loopback-ok' = 'redirect';
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        seenRedirect = init?.redirect;
        if (fetchMode === 'redirect') {
          return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/json/version' } });
        }
        if (fetchMode === 'foreign-ws') {
          return new Response(JSON.stringify({ webSocketDebuggerUrl: 'ws://169.254.169.254:9222/devtools/browser/1' }), { status: 200 });
        }
        if (fetchMode === 'oversized') {
          return new Response(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/1', pad: 'A'.repeat(70 * 1024) }), { status: 200 });
        }
        return new Response(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/1' }), { status: 200 });
      }) as unknown as typeof fetch;

      expect(await firstReachableCdpEndpoint(['http://127.0.0.1:9222'])).toBeNull();
      expect(seenRedirect).toBe('manual');

      fetchMode = 'foreign-ws';
      expect(await firstReachableCdpEndpoint(['http://127.0.0.1:9222'])).toBeNull();

      fetchMode = 'oversized';
      expect(await firstReachableCdpEndpoint(['http://127.0.0.1:9222'])).toBeNull();

      fetchMode = 'loopback-ok';
      expect(await firstReachableCdpEndpoint(['http://127.0.0.1:9222'])).toEqual({
        endpoint: 'http://127.0.0.1:9222',
        webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/1',
      });

      // 15d. probeBuiltinCredentials catches invalid path segments in whatsapp and telephony instead of throwing.
      const makeProbeDeps = (values: Record<string, string>): BuiltinChannelRuntimeDeps => ({
        configManager: { get: (key: string) => values[key] },
        serviceRegistry: { resolveSecret: async () => 'probe-token-value' },
      } as unknown as BuiltinChannelRuntimeDeps);
      const waResult = await probeBuiltinCredentials(makeProbeDeps({ 'surfaces.whatsapp.phoneNumberId': '..' }), 'whatsapp');
      expect(waResult.ok).toBe(false);
      expect(waResult.probed).toBe(false);
      expect(waResult.reason).toContain('WhatsApp phone number id');

      const telResult = await probeBuiltinCredentials(makeProbeDeps({ 'surfaces.telephony.accountSid': '..' }), 'telephony');
      expect(telResult.ok).toBe(false);
      expect(telResult.probed).toBe(false);
      expect(telResult.reason).toContain('Twilio account SID');

      // 15e. Fleet detach-protection parity across fleet.clean and fleet.snapshot/fleet.list.
      const baseFleetCaps = {
        killable: true,
        pausable: false,
        interruptible: false,
        resumable: false,
        steerable: false,
        streamable: false,
        inspectable: true,
      } as const;
      const surviveRawNode: ProcessNode = {
        id: 'agent:survive-raw',
        kind: 'agent',
        label: 'Survive via raw',
        state: 'executing-tool',
        serves: 'you',
        elapsedMs: 1_000,
        costState: 'unpriced',
        capabilities: baseFleetCaps,
        startedAt: 1_000,
        origin: { host: hostname(), program: 'goodvibes', pid: 4_194_299 },
        raw: { effectiveDetachPolicy: 'survive' },
      };
      const unprotectedOrphanNode: ProcessNode = {
        id: 'agent:unprotected-orphan',
        kind: 'agent',
        label: 'Unprotected orphan',
        state: 'executing-tool',
        serves: 'you',
        elapsedMs: 1_000,
        costState: 'unpriced',
        capabilities: baseFleetCaps,
        startedAt: 1_000,
        origin: { host: hostname(), program: 'goodvibes', pid: 4_194_299 },
      };
      const surviveSessionNode: ProcessNode = {
        id: 'agent:survive-sess',
        kind: 'agent',
        label: 'Survive via session callback',
        state: 'executing-tool',
        serves: 'you',
        elapsedMs: 1_000,
        costState: 'unpriced',
        capabilities: baseFleetCaps,
        startedAt: 1_000,
        sessionRef: { sessionId: 'sess-survive-1' },
        origin: { host: hostname(), program: 'goodvibes', pid: 4_194_299, sessionId: 'sess-survive-1' },
      };
      const daemonInfo = () => ({ host: hostname(), pid: process.pid, version: '3.10.0', startedAt: 1_000 });
      const cleanHandler = createFleetCleanHandler(
        {
          query: () => ({ capturedAt: 2_000, nodes: [surviveRawNode, unprotectedOrphanNode] }),
          kill: () => ['agent:unprotected-orphan'],
        },
        { daemonInfo },
      );
      const cleanResult = (await cleanHandler({
        query: {},
        body: { dryRun: true },
        context: {
          principalId: 'owner',
          principalKind: 'user',
          credentialKind: 'local',
          admin: true,
          actor: { class: 'owner', id: 'owner', scopes: 'all', via: 'local' },
        },
      })) as { readonly matched: readonly { readonly id: string }[] };
      expect(cleanResult.matched.map((m) => m.id)).toEqual(['agent:unprotected-orphan']);

      const fleetCatalog = new GatewayMethodCatalog();
      registerFleetCheckpointsSearchGatewayMethods(fleetCatalog, {
        processRegistry: {
          query: () => ({ capturedAt: 2_000, nodes: [surviveSessionNode] }),
          get: () => surviveSessionNode,
          kill: () => [surviveSessionNode.id],
        } as unknown as Parameters<typeof registerFleetCheckpointsSearchGatewayMethods>[1]['processRegistry'],
        workspaceCheckpointManager: {} as never,
        sessionBroker: {} as never,
        daemonInfo,
        isDetachedSurviveSession: (sessionId) => sessionId === 'sess-survive-1',
      });
      const snap = (await fleetCatalog.invoke('fleet.snapshot', {
        query: {},
        body: {},
        context: {
          principalId: 'owner',
          principalKind: 'user',
          credentialKind: 'local',
          admin: true,
          actor: { class: 'owner', id: 'owner', scopes: 'all', via: 'local' },
        },
      })) as { readonly nodes: readonly ProcessNode[] };
      expect(snap.nodes).toHaveLength(1);
      expect(snap.nodes[0]?.origin?.detached).toBe(true);

      // 15f. CalDAV resolveResourceUrl fails closed with GatewayVerbError(400) on unparseable URLs instead of returning raw candidate.
      expect(resolveResourceUrl('/dav/user/cal/', 'https://cal.example.com/', 'evt-1.ics')).toBe('https://cal.example.com/dav/user/cal/evt-1.ics');
      expect(() => resolveResourceUrl('/dav/user/cal/', 'not-a-valid-base', 'evt-1.ics')).toThrow(GatewayVerbError);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('16. R9 Audit B low hardening: browser-origin loopback check, cloudflare hostnames, Graph paging loop/userinfo, browser-judgment Content-Length, and knowledge GraphQL media-type', async () => {
    // 16a. ownBrowserOrigins does not treat 127.evil.com as loopback.
    const origins = ownBrowserOrigins(
      { get: () => undefined },
      () => ({ host: '127.evil.com', port: 3421, scheme: 'http' }),
    );
    expect(origins).toContain('http://127.evil.com:3421');
    expect(origins).not.toContain('http://localhost:3421');
    expect(origins).not.toContain('http://127.0.0.1:3421');

    // 16b. cloudflare normalizeHostname strips trailing dots after stripping :port and /path; isPlaceholderHostname catches apex example.{net,org,test}.
    expect(normalizeHostname('example.com.:8080/path')).toBe('example.com');
    expect(normalizeHostname('api.example.org./v1')).toBe('api.example.org');
    for (const placeholder of ['example.com', 'example.net', 'example.org', 'example.test', 'sub.example.test.']) {
      expect(isPlaceholderHostname(placeholder), placeholder).toBe(true);
    }
    expect(isPlaceholderHostname('goodvibes.dev')).toBe(false);

    // 16c. Microsoft Graph paging rejects duplicate @odata.nextLink and userinfo-bearing nextLink.
    const dupFetch = async (req: { readonly url: string }) => {
      const payload = { value: [], '@odata.nextLink': req.url };
      return {
        status: 200,
        ok: true,
        header: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null),
        json: async () => payload,
        text: async () => JSON.stringify(payload),
      };
    };
    await expect(listGraphCalendars(dupFetch, 'tok')).rejects.toThrow(CalendarApiError);

    const userinfoFetch = async () => {
      const payload = { value: [], '@odata.nextLink': 'https://user:pass@graph.microsoft.com/v1.0/me/calendars?$skiptoken=2' };
      return {
        status: 200,
        ok: true,
        header: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null),
        json: async () => payload,
        text: async () => JSON.stringify(payload),
      };
    };
    await expect(listGraphCalendars(userinfoFetch, 'tok')).rejects.toThrow(CalendarApiError);

    // 16d. browser-judgment-routes returns 400 JUDGMENT_INVALID_INPUT for malformed Content-Length and skips Content-Length when Transfer-Encoding is present.
    const judgmentHandler = createBrowserJudgmentHttpHandler({
      authenticate: () => ({
        principalId: 'owner',
        principalKind: 'user',
        admin: true,
        scopes: ['write:judgment'],
        scopeSet: new Set(['write:judgment']),
      }),
      sameOrigins: () => ['http://127.0.0.1:3421'],
      cors: () => ({ enabled: false, allowedOrigins: [] }),
    });
    const badClRes = await judgmentHandler(new Request('http://127.0.0.1:3421/api/judgment/batteries/run', {
      method: 'POST',
      headers: {
        origin: 'http://127.0.0.1:3421',
        'content-type': 'application/json',
        'content-length': 'not-a-number',
      },
      body: '{}',
    }));
    expect(badClRes.status).toBe(400);
    const badClBody = (await badClRes.json()) as { readonly error?: { readonly code?: string } };
    expect(badClBody.error?.code).toBe('JUDGMENT_INVALID_INPUT');

    const chunkedClRes = await judgmentHandler(new Request('http://127.0.0.1:3421/api/judgment/batteries/run', {
      method: 'POST',
      headers: {
        origin: 'http://127.0.0.1:3421',
        'content-type': 'application/json',
        'content-length': '999999999',
        'transfer-encoding': 'chunked',
      },
      body: '{}',
    }));
    // Skipped bogus Content-Length -> parsed JSON `{}` -> failed closed schema validation (400), not 413.
    expect(chunkedClRes.status).toBe(400);

    // 16e. knowledge-routes requires exact application/graphql media type, not prefix match on application/graphql-response+json.
    let parsedJsonCalled = false;
    const knowledgeHandlers = createDaemonKnowledgeRouteHandlers({
      resolveAuthenticatedPrincipal: () => ({ principalId: 'owner', principalKind: 'user', admin: true, scopes: ['*'] }),
      parseOptionalJsonBody: async () => {
        parsedJsonCalled = true;
        return null;
      },
      parseJsonText: () => ({}),
    } as unknown as DaemonKnowledgeRouteContext);
    const gqlJsonRes = await knowledgeHandlers.executeKnowledgeGraphql(new Request('http://127.0.0.1/api/v1/knowledge/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/graphql-response+json; charset=utf-8' },
      body: JSON.stringify({ query: '{ __typename }' }),
    }));
    expect(parsedJsonCalled).toBe(true);
    expect(gqlJsonRes.status).toBe(400);
  });

  test('17. R10 Burn-Down B: non-canonical IPv6, egress redirects, artifact SSRF/caps, pinned browser guard bounds, CDP origins, ACME/webhook/integration bounds, and Discord tagger path safety', async () => {
    // 17a. Non-canonical IPv6 loopback, unspecified, and ::/96 IPv4-compatible classification across destination.ts, private-network.ts, and trust-tiers.ts.
    expect(classifyResolvedAddress('0:0:0:0:0:0:0:0')).toBe('unspecified');
    expect(classifyResolvedAddress('0:0:0:0:0:0:0:1')).toBe('loopback');
    expect(classifyResolvedAddress('::127.0.0.1')).toBe('loopback');
    expect(classifyResolvedAddress('::169.254.169.254')).toBe('metadata');
    expect(classifyResolvedAddress('::100.100.100.200')).toBe('metadata');
    expect(classifyResolvedAddress('::8.8.8.8')).toBe('reserved');
    expect(classifyResolvedAddress('100.100.100.200')).toBe('metadata');
    expect(classifyResolvedAddress('2001:db8::1')).toBeNull();

    for (const priv of ['0:0:0:0:0:0:0:1', '0:0:0:0:0:0:0:0', '::127.0.0.1', '0:0:0:0:0:ffff:10.0.0.1', '64:ff9b::10.0.0.1', '2002:0a00:0001::']) {
      expect(isPrivateNetworkHost(priv), priv).toBe(true);
    }
    expect(isLoopbackHost('0:0:0:0:0:0:0:1')).toBe(true);
    expect(isPrivateNetworkHost('2001:db8::1')).toBe(false);
    expect(isPrivateNetworkHost('2002:5db8:d70e::')).toBe(false);

    expect(classifyHostTrustTier('0:0:0:0:0:0:0:1').tier).toBe('localhost');
    expect(classifyHostTrustTier('::ffff:127.0.0.1').tier).toBe('blocked');
    expect(classifyHostTrustTier('::7f00:1').tier).toBe('blocked');
    expect(classifyHostTrustTier('100.100.100.200').tier).toBe('blocked');

    // 17b. cdpEndpointOrigin bare ports & case-insensitive ws:// / wss:// in cdpEndpointCandidates.
    expect(cdpEndpointOrigin('9222')).toBe('http://127.0.0.1:9222');
    expect(cdpEndpointOrigin('  9333  ')).toBe('http://127.0.0.1:9333');
    expect(cdpEndpointCandidates('WS://127.0.0.1:9222/devtools/browser/abc')).toEqual(['WS://127.0.0.1:9222/devtools/browser/abc']);
    expect(cdpEndpointCandidates('WSS://127.0.0.1:9222/devtools/browser/abc')).toEqual(['WSS://127.0.0.1:9222/devtools/browser/abc']);

    // 17c. egress() redirect loop: only 301/302/303/307/308 followed; cross-origin strips sensitive headers; 303 & POST 302 rewrite to GET without body/content-type/content-length.
    const originalFetch = globalThis.fetch;
    try {
      const resolver = async (host: string) => {
        if (host === 'origin-a.test') return [{ address: '203.0.113.10', family: 4 }];
        if (host === 'origin-b.test') return [{ address: '203.0.113.20', family: 4 }];
        throw new Error(`ENOTFOUND ${host}`);
      };
      const seenHops: Array<{ url: string; method: string; auth: string | null; cookie: string | null; proxyAuth: string | null; contentType: string | null; contentLength: string | null; hasBody: boolean }> = [];
      let mode: '304' | '302-post-cross' | '303-put' = '304';
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const headers = new Headers(init?.headers);
        seenHops.push({
          url,
          method: init?.method ?? 'GET',
          auth: headers.get('authorization'),
          cookie: headers.get('cookie'),
          proxyAuth: headers.get('proxy-authorization'),
          contentType: headers.get('content-type'),
          contentLength: headers.get('content-length'),
          hasBody: init?.body !== undefined && init?.body !== null,
        });
        if (mode === '304') {
          return new Response(null, { status: 304, headers: { location: 'https://origin-b.test/other' } });
        }
        if (seenHops.length === 1) {
          return new Response('', {
            status: mode === '302-post-cross' ? 302 : 303,
            headers: { location: 'https://origin-b.test/final' },
          });
        }
        return new Response('done', { status: 200 });
      }) as unknown as typeof fetch;

      const destA = await checkDestination('https://origin-a.test/start', 'fetch-tool', { resolver });
      const res304 = await egress(destA, { method: 'GET' }, { resolver });
      expect(res304.status).toBe(304);
      expect(seenHops).toHaveLength(1);

      seenHops.length = 0;
      mode = '302-post-cross';
      const res302 = await egress(destA, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer secret',
          Cookie: 'sid=1',
          'Proxy-Authorization': 'Basic abc',
          'Content-Type': 'application/json',
          'Content-Length': '2',
        },
        body: '{}',
      }, { resolver });
      expect(res302.status).toBe(200);
      expect(seenHops).toHaveLength(2);
      expect(seenHops[1]).toEqual({
        url: 'https://203.0.113.20/final',
        method: 'GET',
        auth: null,
        cookie: null,
        proxyAuth: null,
        contentType: null,
        contentLength: null,
        hasBody: false,
      });

      seenHops.length = 0;
      mode = '303-put';
      const res303 = await egress(destA, {
        method: 'PUT',
        headers: { 'Content-Type': 'text/plain', 'Content-Length': '4' },
        body: 'data',
      }, { resolver });
      expect(res303.status).toBe(200);
      expect(seenHops[1]?.method).toBe('GET');
      expect(seenHops[1]?.hasBody).toBe(false);
      expect(seenHops[1]?.contentType).toBeNull();

      // 17d. ArtifactStore allow-private-hosts: blocks metadata, link-local, encoded IP, non-http(s) redirect scheme, public->private redirect, and !response.body > maxBytes.
      const store = new ArtifactStore({ rootDir: join(dir, 'artifacts-r10'), allowPrivateHostFetches: true, maxBytes: 16 });
      for (const blockedUri of [
        'http://169.254.169.254/latest/meta-data/',
        'http://100.100.100.200/latest/meta-data/',
        'http://[fd00:ec2::254]/latest/meta-data/',
        'http://169.254.1.1/link-local',
        'http://[fe80::1]/link-local',
        'http://0x7f000001/encoded',
        'http://2130706433/encoded',
      ]) {
        await expect(store.create({ kind: 'file', uri: blockedUri, allowPrivateHosts: true })).rejects.toThrow(/SSRF/i);
      }
      let artifactSignalSeen = false;
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        if (init?.signal) artifactSignalSeen = true;
        return new Response(null, { status: 302, headers: { location: 'file:///etc/passwd' } });
      }) as unknown as typeof fetch;
      await expect(store.create({ kind: 'file', uri: 'http://127.0.0.1:8080/start', allowPrivateHosts: true })).rejects.toThrow(/Unsupported artifact URI redirect scheme/i);
      expect(artifactSignalSeen).toBe(true);

      globalThis.fetch = (async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:8080/internal' } })) as unknown as typeof fetch;
      await expect(store.create({ kind: 'file', uri: 'http://93.184.215.14/public', allowPrivateHosts: true })).rejects.toThrow(/SSRF/i);

      // !response.body fallback enforces maxBytes.
      globalThis.fetch = (async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/plain' }),
        body: null,
        arrayBuffer: async () => new TextEncoder().encode('0123456789abcdef_overflow').buffer,
      }) as unknown as Response) as unknown as typeof fetch;
      await expect(store.create({ kind: 'file', uri: 'http://127.0.0.1:8080/big', allowPrivateHosts: true })).rejects.toThrow(/exceeds the 16-byte limit/i);

      // 17e. BrowserNetworkGuard.fulfilPinned: passes timeout signal, rejects oversized Content-Length and oversized streaming body with stream cancel + route.abort('failed').
      const guard = new BrowserNetworkGuard({
        untrusted: createUntrustedContentPort({ surface: 'web-page', toolName: 'browser', ledger: new UntrustedContentLedger() }),
        options: {
          screenshotDirectory: join(dir, 'shots'),
          untrusted: createUntrustedContentPort({ surface: 'web-page', toolName: 'browser', ledger: new UntrustedContentLedger() }),
          destinationConfig: { get: (k: string) => (k === 'browser.network.pinned' ? true : undefined) },
          destinationResolver: async () => [{ address: '203.0.113.10', family: 4 }],
        },
        requireOutwardEffectAllowed: async () => undefined,
        pinnedTimeoutMs: 5_000,
        pinnedMaxResponseBytes: 1024,
      });
      let routeHandler: ((route: unknown) => Promise<void>) | undefined;
      const fakeContext = {
        route: async (_pat: string, handler: (route: unknown) => Promise<void>) => { routeHandler = handler; },
        routeWebSocket: async () => undefined,
      };
      const fakePage = { context: () => fakeContext, on: () => undefined };
      await guard.watchMainFrame('s1', 'p1', fakePage as never);
      expect(routeHandler).toBeDefined();

      let pinnedSignalPresent = false;
      let clBodyCancelled = false;
      globalThis.fetch = (async (_u: string | URL | Request, init?: RequestInit) => {
        pinnedSignalPresent = Boolean(init?.signal);
        return new Response(new ReadableStream<Uint8Array>({ cancel() { clBodyCancelled = true; } }), {
          status: 200,
          headers: { 'content-length': '2048' },
        });
      }) as unknown as typeof fetch;
      const abortedCodes: string[] = [];
      const makeRoute = () => ({
        request: () => ({ url: () => 'https://public.test/huge', method: () => 'GET', headers: () => ({}), postDataBuffer: () => null }),
        abort: async (code: string) => { abortedCodes.push(code); },
        fulfill: async () => { throw new Error('must not fulfill oversized response'); },
        continue: async () => undefined,
      });
      await routeHandler!(makeRoute());
      expect(pinnedSignalPresent).toBe(true);
      expect(clBodyCancelled).toBe(true);
      expect(abortedCodes).toEqual(['failed']);

      let streamBodyCancelled = false;
      let streamChunks = 0;
      globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          streamChunks += 1;
          controller.enqueue(new Uint8Array(600).fill(0x41));
        },
        cancel() { streamBodyCancelled = true; },
      }), { status: 200 })) as unknown as typeof fetch;
      await routeHandler!(makeRoute());
      expect(streamBodyCancelled).toBe(true);
      expect(streamChunks).toBeLessThanOrEqual(3);
      expect(abortedCodes).toEqual(['failed', 'failed']);

      // 17f. Bounded response reads & body cancellations: cloudflare safeResponseText, delivery requireOkResponse, AcmeClient, DiscordIntegration, SlackIntegration.
      let cfCancelled = false;
      const cfText = await safeResponseText(new Response(new ReadableStream<Uint8Array>({
        pull(controller) { controller.enqueue(new Uint8Array(32 * 1024).fill(0x61)); },
        cancel() { cfCancelled = true; },
      }), { status: 500 }));
      expect(cfCancelled).toBe(true);
      expect(cfText.length).toBe(64 * 1024);

      let deliveryJsonCancelled = false;
      const deliveryPayload = await requireOkResponse('test', new Response(new ReadableStream<Uint8Array>({
        pull(controller) { controller.enqueue(new Uint8Array(512 * 1024).fill(0x20)); },
        cancel() { deliveryJsonCancelled = true; },
      }), { status: 200, headers: { 'content-type': 'application/json' } }));
      expect(deliveryJsonCancelled).toBe(true);
      expect(deliveryPayload).toBeNull();

      let acmeSignalSeen = false;
      let acmeDirCancelled = false;
      const acme = new AcmeClient({
        directoryUrl: 'https://acme.example.test/directory',
        fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
          acmeSignalSeen = Boolean(init?.signal);
          return new Response(new ReadableStream<Uint8Array>({
            pull(controller) { controller.enqueue(new Uint8Array(512 * 1024).fill(0x20)); },
            cancel() { acmeDirCancelled = true; },
          }), { status: 200 });
        }) as unknown as typeof fetch,
      });
      await expect(acme.termsOfService()).rejects.toThrow(/oversized response/i);
      expect(acmeSignalSeen).toBe(true);
      expect(acmeDirCancelled).toBe(true);

      let discordErrCancelled = false;
      globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
        pull(controller) { controller.enqueue(new Uint8Array(32 * 1024).fill(0x45)); },
        cancel() { discordErrCancelled = true; },
      }), { status: 500 })) as unknown as typeof fetch;
      const discord = new DiscordIntegration('https://discord.com/api/webhooks/1/tok', 'bot-tok');
      await expect(discord.postWebhook('hi')).rejects.toThrow(/failed \(500\)/);
      expect(discordErrCancelled).toBe(true);

      let slackJsonCancelled = false;
      globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
        pull(controller) { controller.enqueue(new Uint8Array(2 * 1024 * 1024).fill(0x20)); },
        cancel() { slackJsonCancelled = true; },
      }), { status: 200 })) as unknown as typeof fetch;
      const slack = new SlackIntegration('', 'xoxb-tok');
      await expect(slack.postMessage('C123', 'hi')).rejects.toThrow(/exceeded the 4194304-byte limit/i);
      expect(slackJsonCancelled).toBe(true);

      // 17g. Discord triage tagger rejects path traversal in channel/message/reaction.
      const dummyGuard = { signal: new AbortController().signal, current: () => undefined } as never;
      await expect(applyDiscordTagEffects({ channel: '../evil', message: '123' }, [], [], 'tok', dummyGuard)).rejects.toThrow(/Invalid Discord target/i);
      await expect(applyDiscordTagEffects({ channel: '123', message: '..' }, [], [], 'tok', dummyGuard)).rejects.toThrow(/Invalid Discord target/i);
      await expect(applyDiscordTagEffects({ channel: '123', message: '456' }, [{ name: 'urgent', reaction: '..' }], [], 'tok', dummyGuard)).rejects.toThrow(/Invalid Discord triage reaction/i);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('18. R11 Burn-Down B: media SSRF/plaintext fal/redirect, calendar allowPrivateHosts SSRF, ArtifactStore WHATWG bypass, capabilities & bounded-response proofs', async () => {
    const originalFetch = globalThis.fetch;
    const originalFalKey = process.env['FAL_KEY'];
    try {
      // 18a. Media generation providers: fal rejects plaintext http:// and credentialed queue URLs, blocks SSRF output URLs, and uses redirect: 'manual'.
      process.env['FAL_KEY'] = 'fixture-fal-key-r11';
      const artifactStore = new ArtifactStore({ rootDir: join(dir, 'artifacts-r11-media') });
      const fal = builtinGenerationProviders({ artifactStore }).find((p) => p.id === 'fal')!;
      let fetchCalls = 0;
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        return new Response('{}', { status: 200 });
      }) as unknown as typeof fetch;
      await expect(fal.collect!({
        providerId: 'fal',
        taskId: 'job-http',
        resume: {
          statusUrl: 'http://queue.fal.run/fal-ai/flux/requests/job-http/status',
          responseUrl: 'https://queue.fal.run/fal-ai/flux/requests/job-http',
          output: 'image',
        },
      })).rejects.toThrow(/outside https:\/\/queue\.fal\.run/i);
      await expect(fal.collect!({
        providerId: 'fal',
        taskId: 'job-cred',
        resume: {
          statusUrl: 'https://user:pass@queue.fal.run/fal-ai/flux/requests/job-cred/status',
          responseUrl: 'https://queue.fal.run/fal-ai/flux/requests/job-cred',
          output: 'image',
        },
      })).rejects.toThrow(/outside https:\/\/queue\.fal\.run/i);
      expect(fetchCalls).toBe(0);

      let seenRedirectMode: RequestRedirect | undefined;
      let redirectBodyCancelled = false;
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        seenRedirectMode = init?.redirect;
        return new Response(new ReadableStream<Uint8Array>({ cancel() { redirectBodyCancelled = true; } }), {
          status: 302,
          headers: { location: 'https://evil.example/steal-key' },
        });
      }) as unknown as typeof fetch;
      await expect(fal.collect!({
        providerId: 'fal',
        taskId: 'job-redir',
        resume: {
          statusUrl: 'https://queue.fal.run/fal-ai/flux/requests/job-redir/status',
          responseUrl: 'https://queue.fal.run/fal-ai/flux/requests/job-redir',
          output: 'image',
        },
      })).rejects.toThrow(/failed \(302\)/i);
      expect(seenRedirectMode).toBe('manual');
      expect(redirectBodyCancelled).toBe(true);

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.endsWith('/status')) return Response.json({ status: 'COMPLETED' });
        if (url.endsWith('/requests/job-ssrf')) return Response.json({ image: { url: 'http://169.254.169.254/latest/meta-data/' } });
        throw new Error(`must not fetch SSRF output URL: ${url}`);
      }) as unknown as typeof fetch;
      await expect(fal.collect!({
        providerId: 'fal',
        taskId: 'job-ssrf',
        resume: {
          statusUrl: 'https://queue.fal.run/fal-ai/flux/requests/job-ssrf/status',
          responseUrl: 'https://queue.fal.run/fal-ai/flux/requests/job-ssrf',
          output: 'image',
        },
      })).rejects.toThrow(/metadata|Request blocked/i);

      // 18b. createFeedFetcher allowPrivateHosts blocks cloud metadata, link-local, credentials, encoded IP, webcal:// redirect, and public -> private redirect.
      const privateFeed = createFeedFetcher({ allowPrivateHosts: true });
      for (const blocked of [
        'https://169.254.169.254/feed.ics',
        'https://100.100.100.200/feed.ics',
        'https://[fd00:ec2::254]/feed.ics',
        'https://[::ffff:169.254.169.254]/feed.ics',
        'https://169.254.1.2/feed.ics',
        'https://[fe80::1]/feed.ics',
        'https://user:pass@127.0.0.1/feed.ics',
        'https://0x7f000001/feed.ics',
      ]) {
        const res = await privateFeed({ url: blocked });
        expect(res.kind).toBe('error');
      }
      let feedRedirectCancelled = false;
      const webcalRedirectFeed = createFeedFetcher({
        allowPrivateHosts: true,
        send: async () => new Response(new ReadableStream<Uint8Array>({ cancel() { feedRedirectCancelled = true; } }), {
          status: 302,
          headers: { location: 'webcal://127.0.0.1/internal.ics' },
        }),
      });
      const webcalRes = await webcalRedirectFeed({ url: 'https://cal.example/start.ics' });
      expect(webcalRes.kind).toBe('error');
      expect(feedRedirectCancelled).toBe(true);

      let publicHopFetched = 0;
      globalThis.fetch = (async () => {
        publicHopFetched += 1;
        return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/private.ics' } });
      }) as unknown as typeof fetch;
      const downgraded = await privateFeed({ url: 'https://93.184.215.14/public.ics' });
      expect(downgraded.kind).toBe('error');
      expect(publicHopFetched).toBe(1);

      // 18c. ArtifactStore WHATWG backslash/tab encoded IPv4 and credentials bypass prevention.
      const store = new ArtifactStore({ rootDir: join(dir, 'artifacts-r11-whatwg'), allowPrivateHostFetches: true });
      for (const badUri of [
        'http:\\\\0x7f000001/x',
        'http://0x7f\t000001/x',
        'http://user:pass@127.0.0.1/x',
      ]) {
        await expect(store.create({ kind: 'file', uri: badUri, allowPrivateHosts: true })).rejects.toThrow(/SSRF/i);
      }
      globalThis.fetch = (async () => new Response(null, { status: 302, headers: { location: '\\\\2130706433/secret' } })) as unknown as typeof fetch;
      await expect(store.create({ kind: 'file', uri: 'http://127.0.0.1:8080/start', allowPrivateHosts: true })).rejects.toThrow(/SSRF/i);

      // 18d. Built-in capabilities: custom-providers and cluster hard-block cloud metadata & credentials.
      const noopSecrets = { set: async () => undefined };
      await expect(addCustomProvider({
        name: 'imds-test',
        address: 'http://169.254.169.254/v1',
        apiKey: undefined,
        directory: join(dir, 'custom-providers'),
        codeEditing: false,
      }, noopSecrets)).rejects.toThrow(/cloud metadata/i);

      const clusterStatus = CLUSTER_CAPABILITIES.find((c) => c.capability.id === 'cluster.status')!;
      const stubServices = { cluster: { verbs: () => null } };
      await expect(clusterStatus.run({ address: 'http://user:pass@127.0.0.1:3421', token: 'tok' }, stubServices, {})).rejects.toThrow(/user name or password/i);
      await expect(clusterStatus.run({ address: 'http://169.254.169.254:3421', token: 'tok' }, stubServices, {})).rejects.toThrow(/cloud metadata/i);

      // 18e. Shared bounded-response helper & ipv6Groups colon anchor.
      let boundedCancelled = false;
      await expect(readBoundedResponseText(new Response(new ReadableStream<Uint8Array>({
        pull(controller) { controller.enqueue(new Uint8Array(64).fill(0x41)); },
        cancel() { boundedCancelled = true; },
      }), { status: 200 }), 32, 'test')).rejects.toThrow(/exceeds 32 bytes/i);
      expect(boundedCancelled).toBe(true);

      await expect(readBoundedResponseText({
        headers: new Headers({ 'content-length': '128' }),
        body: null,
        arrayBuffer: async () => new Uint8Array(128).buffer,
      }, 32, 'test-cl')).rejects.toThrow(/exceeds 32 bytes/i);

      expect(isPrivateNetworkHost('::ffff127.0.0.1')).toBe(false);
      expect(isPrivateNetworkHost('::ffff:127.0.0.1')).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalFalKey === undefined) delete process.env['FAL_KEY'];
      else process.env['FAL_KEY'] = originalFalKey;
    }
  });

  test('19. R12 Burn-Down B: bundle-pin SSRF/DNS-pinning/body-cancel, WHATWG C0 & cross-scheme redirects, context-discovery, http-hook allowInternal metadata, screening proposal, CDP remote host, Slack responseUrl, HomeAssistant/Comfy/fal', async () => {
    const originalFetch = globalThis.fetch;
    const originalFalKey = process.env['FAL_KEY'];
    const originalComfyBase = process.env['COMFY_BASE_URL'];
    try {
      // 19a. bundle-pin refuses credentials, CGNAT, cloud metadata, NAT64, 6to4, IPv4-compatible, private DNS answers, and cancels 3xx/!ok bodies.
      const dummySha = computeSha256(new Uint8Array([1, 2, 3]));
      for (const badUrl of [
        'https://user:pass@bundles.example.test/b.tgz',
        'https://100.64.0.1/b.tgz',
        'https://100.100.100.200/b.tgz',
        'https://[fd00:ec2::254]/b.tgz',
        'https://[64:ff9b::169.254.169.254]/b.tgz',
        'https://[2002:7f00:1::1]/b.tgz',
        'https://[::127.0.0.1]/b.tgz',
      ]) {
        expect(() => assertSafeBundleSource({ kind: 'url', location: badUrl, sha256: dummySha })).toThrow(/refused/i);
      }

      let bundleFetchCalled = false;
      await expect(fetchAndVerifyBundle(
        { kind: 'url', location: 'https://rebind.example.test/b.tgz', sha256: dummySha },
        {
          resolveHost: async () => [{ address: '169.254.169.254', family: 4 }],
          fetchImpl: (async () => {
            bundleFetchCalled = true;
            return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
          }) as unknown as typeof fetch,
        },
      )).rejects.toThrow(/metadata|Request blocked/i);
      expect(bundleFetchCalled).toBe(false);

      let bundle3xxCancelled = false;
      let bundle500Cancelled = false;
      await expect(fetchAndVerifyBundle(
        { kind: 'url', location: 'https://bundles.example.test/b.tgz', sha256: dummySha },
        {
          resolveHost: async () => [{ address: '93.184.215.14', family: 4 }],
          fetchImpl: (async (input: string | URL | Request) => {
            if (String(input).endsWith('/b.tgz')) {
              return new Response(new ReadableStream<Uint8Array>({ cancel() { bundle3xxCancelled = true; } }), {
                status: 302,
                headers: { location: 'https://bundles.example.test/next.tgz' },
              });
            }
            return new Response(new ReadableStream<Uint8Array>({ cancel() { bundle500Cancelled = true; } }), {
              status: 500,
            });
          }) as unknown as typeof fetch,
        },
      )).rejects.toThrow(/HTTP 500/i);
      expect(bundle3xxCancelled).toBe(true);
      expect(bundle500Cancelled).toBe(true);

      // 19b. ArtifactStore & LocalCalendar reject C0-control encoded IPv4 and cross-scheme single-slash redirects.
      const store = new ArtifactStore({ rootDir: join(dir, 'artifacts-r12'), allowPrivateHostFetches: true });
      await expect(store.create({ kind: 'file', uri: '\u0001http://0x7f000001/x', allowPrivateHosts: true })).rejects.toThrow(/SSRF/i);
      globalThis.fetch = (async () => new Response(null, { status: 302, headers: { location: 'https:/0x7f000001/secret' } })) as unknown as typeof fetch;
      await expect(store.create({ kind: 'file', uri: 'http://127.0.0.1:8080/start', allowPrivateHosts: true })).rejects.toThrow(/SSRF/i);
      // Oversized non-safe-integer Content-Length is rejected immediately.
      let clCancelled = false;
      globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({ cancel() { clCancelled = true; } }), {
        status: 200,
        headers: { 'content-length': '9999999999999999999999' },
      })) as unknown as typeof fetch;
      await expect(store.create({ kind: 'file', uri: 'http://127.0.0.1:8080/big', allowPrivateHosts: true })).rejects.toThrow(/exceeds/i);
      expect(clCancelled).toBe(true);

      const privateFeed = createFeedFetcher({ allowPrivateHosts: true });
      const c0FeedRes = await privateFeed({ url: '\u0001https://0x7f000001/feed.ics' });
      expect(c0FeedRes.kind).toBe('error');
      const crossSchemeFeed = createFeedFetcher({
        allowPrivateHosts: true,
        send: async () => new Response(null, { status: 302, headers: { location: 'http:/0x7f000001/secret.ics' } }),
      });
      const crossSchemeRes = await crossSchemeFeed({ url: 'https://127.0.0.1:8443/feed.ics' });
      expect(crossSchemeRes.kind).toBe('error');

      // 19c. context-discovery uses redirect: 'manual', cancels non-OK bodies, and bounds JSON.
      let ctxRedirectMode: RequestRedirect | undefined;
      let ctxNonOkCancelled = false;
      let ctxOversizedCancelled = false;
      const ctxMap = await discoverContextWindows('http://127.0.0.1:11434/v1', undefined, undefined, undefined, async (url, init) => {
        ctxRedirectMode = init?.redirect;
        if (url.endsWith('/api/v1/models')) {
          return new Response(new ReadableStream<Uint8Array>({ cancel() { ctxNonOkCancelled = true; } }), { status: 404 });
        }
        if (url.endsWith('/api/tags')) {
          return new Response(new ReadableStream<Uint8Array>({
            pull(controller) { controller.enqueue(new Uint8Array(2 * 1024 * 1024).fill(0x20)); },
            cancel() { ctxOversizedCancelled = true; },
          }), { status: 200 });
        }
        return new Response(null, { status: 404 });
      });
      expect(ctxMap.size).toBe(0);
      expect(ctxRedirectMode).toBe('manual');
      expect(ctxNonOkCancelled).toBe(true);
      expect(ctxOversizedCancelled).toBe(true);

      // 19d. http hook runner unconditionally rejects credentials, cloud metadata, and link-local even when allowInternal is true.
      const dummyHookEvent = { event: 'Pre:tool:read', timestamp: Date.now() } as unknown as HookEvent;
      for (const blockedHookUrl of [
        'http://user:pass@127.0.0.1:8080/hook',
        'http://169.254.169.254/latest/meta-data/',
        'http://100.100.100.200/latest/meta-data/',
        'http://[fd00:ec2::254]/latest/meta-data/',
        'http://[::ffff:169.254.169.254]/',
        'http://[64:ff9b::169.254.169.254]/',
        'http://[2002:a9fe:a9fe::1]/',
        'http://[::169.254.169.254]/',
        'http://169.254.1.2/hook',
        'http://[fe80::1]/hook',
      ]) {
        const res = await runHttpHook(
          { type: 'http', match: '*', url: blockedHookUrl, allowInternal: true },
          dummyHookEvent,
        );
        expect(res.ok).toBe(false);
        expect(res.error).toContain('http hook blocked');
      }

      // 19e. source-screening proposal uses redirect: 'manual' and cancels body on !ok and stale guard.
      const screeningSource = captureScreeningSource(['hello world']);
      let proposalRedirect: RequestRedirect | undefined;
      let proposalErrCancelled = false;
      await expect(proposeScreeningSpans(screeningSource, {
        endpoint: 'https://reader.example.test',
        model: 'test-model',
        signal: new AbortController().signal,
        assertCurrent: () => undefined,
        fetch: async (_input, init) => {
          proposalRedirect = init.redirect;
          return new Response(new ReadableStream<Uint8Array>({ cancel() { proposalErrCancelled = true; } }), { status: 503 });
        },
      })).rejects.toThrow(/unavailable/i);
      expect(proposalRedirect).toBe('manual');
      expect(proposalErrCancelled).toBe(true);

      let proposalStaleCancelled = false;
      let calls = 0;
      await expect(proposeScreeningSpans(screeningSource, {
        endpoint: 'https://reader.example.test',
        model: 'test-model',
        signal: new AbortController().signal,
        assertCurrent: () => {
          calls += 1;
          if (calls > 1) throw new Error('stale turn');
        },
        fetch: async () => new Response(new ReadableStream<Uint8Array>({ cancel() { proposalStaleCancelled = true; } }), { status: 200 }),
      })).rejects.toThrow(/stale turn/i);
      expect(proposalStaleCancelled).toBe(true);

      // 19f. Remote CDP endpoint cannot redirect WebSocket to loopback or cloud metadata or foreign host.
      globalThis.fetch = (async () => Response.json({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/1' })) as unknown as typeof fetch;
      expect(await firstReachableCdpEndpoint(['http://remote-browser.example.test:9222'])).toBeNull();
      globalThis.fetch = (async () => Response.json({ webSocketDebuggerUrl: 'ws://169.254.169.254/devtools/browser/1' })) as unknown as typeof fetch;
      expect(await firstReachableCdpEndpoint(['http://remote-browser.example.test:9222'])).toBeNull();
      globalThis.fetch = (async () => Response.json({ webSocketDebuggerUrl: 'ws://REMOTE-BROWSER.EXAMPLE.TEST:9222/devtools/browser/1' })) as unknown as typeof fetch;
      const matchedCdp = await firstReachableCdpEndpoint(['http://remote-browser.example.test:9222']);
      expect(matchedCdp?.webSocketDebuggerUrl).toBe('ws://REMOTE-BROWSER.EXAMPLE.TEST:9222/devtools/browser/1');

      // 19g. Slack responseUrl attaches timeout signal, cancels body, and falls back / fails on !res.ok.
      let slackResUrlSignal = false;
      let slackResUrlCancelled = false;
      let slackFallbackCalled = false;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const u = String(input instanceof Request ? input.url : input);
        if (u.includes('slack.com/api/chat.postMessage')) {
          slackFallbackCalled = true;
          return Response.json({ ok: true, ts: '1.0' });
        }
        slackResUrlSignal = Boolean(init?.signal);
        return new Response(new ReadableStream<Uint8Array>({ cancel() { slackResUrlCancelled = true; } }), { status: 500 });
      }) as unknown as typeof fetch;
      const approvalDelivery = await deliverSlackApprovalUpdate(
        {
          serviceRegistry: { resolveSecret: async () => null },
          configManager: { get: () => undefined as never },
          controlPlaneWebUrl: () => undefined,
          resolveSlackWebhookUrl: async () => null,
          resolveSlackBotToken: async () => 'xoxb-test-token',
          resolveHost: async () => [{ address: '93.184.215.14', family: 4 }],
        },
        {
          id: 'appr-1',
          status: 'pending',
          sessionId: 'sess-1',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          request: { tool: 'exec', args: { command: 'echo test' }, analysis: { summary: 'run test', risk: 'low', reasons: [], reading: undefined } },
        } as unknown as Parameters<typeof deliverSlackApprovalUpdate>[1],
        {
          id: 'bind-1',
          surfaceKind: 'slack',
          surfaceId: 'slack',
          externalId: 'U1',
          channelId: 'C1',
          metadata: { responseUrl: 'https://hooks.slack.com/actions/T1/1/abc' },
        } as unknown as Parameters<typeof deliverSlackApprovalUpdate>[2],
      );
      expect(approvalDelivery.delivered).toBe(true);
      expect(slackResUrlSignal).toBe(true);
      expect(slackResUrlCancelled).toBe(true);
      expect(slackFallbackCalled).toBe(true);

      let directCancel = false;
      globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({ cancel() { directCancel = true; } }), { status: 502 })) as unknown as typeof fetch;
      await expect(deliverSlackAgentReply(
        {
          serviceRegistry: { resolveSecret: async () => null },
          configManager: { get: () => undefined as never },
          agentManager: { getStatus: () => null },
          resolveSlackWebhookUrl: async () => null,
          resolveSlackBotToken: async () => null,
          resolveWebhookDefaultTarget: async () => null,
          signWebhookPayload: () => '',
          resolveHost: async () => [{ address: '93.184.215.14', family: 4 }],
        },
        {
          surfaceKind: 'slack',
          agentId: 'agent-1',
          task: 'task',
          responseUrl: 'https://hooks.slack.com/actions/T1/2/def',
        } as unknown as Parameters<typeof deliverSlackAgentReply>[1],
        'done',
      )).rejects.toThrow(/HTTP 502/i);
      expect(directCancel).toBe(true);

      // 19h. HomeAssistant rejects credentials & metadata; Comfy rejects non-http(s) COMFY_BASE_URL; fal rewrites uppercase FAL.RUN.
      expect(() => normalizeHomeAssistantBaseUrl('http://user:pass@127.0.0.1:8123')).toThrow(/credentials/i);
      expect(() => normalizeHomeAssistantBaseUrl('http://169.254.169.254')).toThrow(/cloud metadata/i);

      process.env['COMFY_BASE_URL'] = 'file:///etc/passwd';
      const artifactStore = new ArtifactStore({ rootDir: join(dir, 'artifacts-r12-media') });
      const comfy = builtinGenerationProviders({ artifactStore }).find((p) => p.id === 'comfy')!;
      await expect(comfy.generate!({ prompt: 'cat' })).rejects.toThrow(/http or https/i);
      delete process.env['COMFY_BASE_URL'];

      process.env['FAL_KEY'] = 'fixture-fal-key-r12';
      const fal = builtinGenerationProviders({ artifactStore }).find((p) => p.id === 'fal')!;
      let falRequestedUrl = '';
      globalThis.fetch = (async (input: string | URL | Request) => {
        falRequestedUrl = String(input instanceof Request ? input.url : input);
        return Response.json({ status: 'FAILED', error: 'probe-stop' });
      }) as unknown as typeof fetch;
      await expect(fal.collect!({
        providerId: 'fal',
        taskId: 'job-upper',
        resume: {
          baseUrl: 'https://FAL.RUN',
          statusUrl: 'https://queue.fal.run/fal-ai/flux/requests/job-upper/status',
          responseUrl: 'https://queue.fal.run/fal-ai/flux/requests/job-upper',
          output: 'image',
        },
      })).rejects.toThrow(/fal generation failed/i);
      expect(falRequestedUrl).toBe('https://queue.fal.run/fal-ai/flux/requests/job-upper/status');
    } finally {
      globalThis.fetch = originalFetch;
      if (originalFalKey === undefined) delete process.env['FAL_KEY'];
      else process.env['FAL_KEY'] = originalFalKey;
      if (originalComfyBase === undefined) delete process.env['COMFY_BASE_URL'];
      else process.env['COMFY_BASE_URL'] = originalComfyBase;
    }
  });

  test('20. R13 Burn-Down B: daemon identity/config redirect & bounded reads, plugin bundles browse hardening, Slack follow-up manual redirect & cancel, OTLP manual redirect, and remaining response-body cancels/bounds', async () => {
    const originalFetch = globalThis.fetch;
    try {
      // 20a. B-1: bootstrap-services probe refuses redirected identity proof and never sends the bearer token.
      const r13Token = 'fixture-daemon-token-r13';
      const seenAuthOnRedirect: string[] = [];
      const redirectServer = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(request, self) {
          const auth = request.headers.get('authorization');
          if (auth) seenAuthOnRedirect.push(auth);
          const url = new URL(request.url);
          if (url.pathname === '/status') {
            return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${self.port!}/proved` } });
          }
          const challenge = request.headers.get(DAEMON_CHALLENGE_HEADER) ?? '';
          return Response.json(
            { error: 'unauthorized' },
            {
              status: 401,
              headers: {
                [DAEMON_PROOF_HEADER]: createDaemonIdentityProof(r13Token, challenge, self.port!),
                [DAEMON_PROOF_PORT_HEADER]: String(self.port!),
              },
            },
          );
        },
      });
      cleanups.push(() => { void redirectServer.stop(true); });
      const bootCfg = new ConfigManager({ configDir: join(dir, 'boot-r13-cfg') });
      const bootHandle = await startHostServices(
        bootCfg,
        new HookDispatcher(),
        { localUserAuthManager: undefined, configManager: bootCfg } as unknown as RuntimeServices,
        {
          daemon: resolveDaemonTarget({
            configManager: bootCfg,
            homeDirectory: join(dir, 'boot-r13-home'),
            explicit: { url: `http://127.0.0.1:${redirectServer.port!}`, token: r13Token },
          }),
          localDaemonVersion: '1.0.0',
        },
      );
      await bootHandle.stop();
      expect(bootHandle.daemonStatus.mode).toBe('blocked');
      expect(seenAuthOnRedirect).toEqual([]);

      // 20b. B-1: daemon-config-route passes redirect:'error', rejects response.redirected, cancels bodies, and bounds reads.
      const endpoint = { baseUrl: 'http://127.0.0.1:43210', token: r13Token, source: 'test', certain: true };
      const redirectedResponse = (status = 200, onCancel?: () => void): Response => {
        const res = new Response(new ReadableStream<Uint8Array>({ cancel() { onCancel?.(); } }), { status });
        Object.defineProperty(res, 'redirected', { value: true });
        return res;
      };
      let probeRedirectMode: RequestRedirect | undefined;
      let probeCancelled = false;
      expect(await probeDaemonIdentity(endpoint, {
        fetchImpl: (async (_input, init) => {
          probeRedirectMode = init?.redirect;
          return redirectedResponse(401, () => { probeCancelled = true; });
        }) as typeof fetch,
      })).toBe('absent');
      expect(probeRedirectMode).toBe('error');
      expect(probeCancelled).toBe(true);

      let probe200Cancelled = false;
      expect(await probeDaemonIdentity(endpoint, {
        fetchImpl: (async () => new Response(new ReadableStream<Uint8Array>({ cancel() { probe200Cancelled = true; } }), { status: 200 })) as unknown as typeof fetch,
      })).toBe('absent');
      expect(probe200Cancelled).toBe(true);

      let readRedirectMode: RequestRedirect | undefined;
      let readRedirectCancelled = false;
      await expect(readDaemonConfig(endpoint, {
        fetchImpl: (async (_input, init) => {
          readRedirectMode = init?.redirect;
          return redirectedResponse(200, () => { readRedirectCancelled = true; });
        }) as typeof fetch,
      })).rejects.toThrow(/redirected/i);
      expect(readRedirectMode).toBe('error');
      expect(readRedirectCancelled).toBe(true);

      let readNotOkCancelled = false;
      await expect(readDaemonConfig(endpoint, {
        fetchImpl: (async () => new Response(new ReadableStream<Uint8Array>({ cancel() { readNotOkCancelled = true; } }), { status: 500 })) as unknown as typeof fetch,
      })).rejects.toThrow(/500/i);
      expect(readNotOkCancelled).toBe(true);

      let writeRedirectMode: RequestRedirect | undefined;
      let writeRedirectCancelled = false;
      const stubLocal = {
        setDynamic: () => {},
        get: () => undefined,
        getConfigPath: () => join(dir, 'unused.json'),
      };
      await expect(applyConfigWrite('surfaces.telegram.enabled', true, stubLocal, {
        hostsDaemon: false,
        endpoint,
        fetchImpl: (async (_input, init) => {
          writeRedirectMode = init?.redirect;
          return redirectedResponse(200, () => { writeRedirectCancelled = true; });
        }) as typeof fetch,
      })).rejects.toThrow(/redirected/i);
      expect(writeRedirectMode).toBe('error');
      expect(writeRedirectCancelled).toBe(true);

      let manyRedirectMode: RequestRedirect | undefined;
      let manyRedirectCancelled = false;
      await expect(applyDaemonConfigWrites([{ key: 'surfaces.telegram.enabled', value: true }], {
        hostsDaemon: false,
        endpoint,
        fetchImpl: (async (_input, init) => {
          manyRedirectMode = init?.redirect;
          return redirectedResponse(200, () => { manyRedirectCancelled = true; });
        }) as typeof fetch,
      })).rejects.toThrow(/redirected/i);
      expect(manyRedirectMode).toBe('error');
      expect(manyRedirectCancelled).toBe(true);

      // 20c. B-2: fetchPinnedPublicText and `plugin bundles browse` block HTTP, private/metadata hosts, DNS rebinding, private redirects, and oversized local/remote indexes.
      await expect(fetchPinnedPublicText('http://bundles.example.test/index.json')).rejects.toThrow(/only https/i);
      await expect(fetchPinnedPublicText('https://169.254.169.254/latest/meta-data/')).rejects.toThrow(/refused/i);
      await expect(fetchPinnedPublicText('https://rebind.example.test/index.json', {
        resolveHost: async () => [{ address: '169.254.169.254', family: 4 }],
        fetchImpl: (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
      })).rejects.toThrow(/metadata|Request blocked/i);
      let hopCancelled = false;
      await expect(fetchPinnedPublicText('https://bundles.example.test/index.json', {
        resolveHost: async () => [{ address: '93.184.215.14', family: 4 }],
        fetchImpl: (async () => new Response(
          new ReadableStream<Uint8Array>({ cancel() { hopCancelled = true; } }),
          { status: 302, headers: { location: 'https://127.0.0.1/secret.json' } },
        )) as unknown as typeof fetch,
      })).rejects.toThrow(/refused/i);
      expect(hopCancelled).toBe(true);
      await expect(fetchPinnedPublicText('https://bundles.example.test/index.json', {
        maxBytes: 16,
        resolveHost: async () => [{ address: '93.184.215.14', family: 4 }],
        fetchImpl: (async () => new Response('x'.repeat(64), { status: 200 })) as unknown as typeof fetch,
      })).rejects.toThrow(/exceeds 16 bytes/i);

      const browseRuntime = {
        cli: { flags: { outputFormat: 'json' } },
        workingDirectory: dir,
        homeDirectory: dir,
      };
      const httpBrowse = await handlePluginBundlesCommand(browseRuntime, ['browse', 'http://bundles.example.test/index.json'], { binary: 'goodvibes', confirmed: false });
      expect(httpBrowse.exitCode).toBe(1);
      expect(httpBrowse.output).toContain('only https');

      const metaBrowse = await handlePluginBundlesCommand(browseRuntime, ['browse', 'https://169.254.169.254/index.json'], { binary: 'goodvibes', confirmed: false });
      expect(metaBrowse.exitCode).toBe(1);
      expect(metaBrowse.output).toContain('refused');

      const oversizedIndexPath = join(dir, 'oversized-index.json');
      writeFileSync(oversizedIndexPath, ' '.repeat(4 * 1024 * 1024 + 32));
      const oversizedBrowse = await handlePluginBundlesCommand(browseRuntime, ['browse', oversizedIndexPath], { binary: 'goodvibes', confirmed: false });
      expect(oversizedBrowse.exitCode).toBe(1);
      expect(oversizedBrowse.output).toContain('exceeds');

      const validIndexPath = join(dir, 'valid-index.json');
      writeFileSync(validIndexPath, JSON.stringify({ version: 1, bundles: [] }));
      const validBrowse = await handlePluginBundlesCommand(browseRuntime, ['browse', validIndexPath], { binary: 'goodvibes', confirmed: false });
      expect(validBrowse.exitCode).toBe(0);

      // 20d. B-4: Slack slash-command follow-up uses redirect:'manual' and cancels response body.
      let slackFollowUpRedirect: RequestRedirect | undefined;
      let slackFollowUpCancelled = false;
      let resolveFollowUpDone!: () => void;
      const followUpDone = new Promise<void>((resolve) => { resolveFollowUpDone = resolve; });
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        slackFollowUpRedirect = init?.redirect;
        return new Response(new ReadableStream<Uint8Array>({
          cancel() {
            slackFollowUpCancelled = true;
            resolveFollowUpDone();
          },
        }), { status: 302, headers: { location: 'https://evil.example.test/' } });
      }) as unknown as typeof fetch;
      const slackDaemon = await surfaceDaemon({
        root: join(dir, 'slack-r13-daemon'),
        policies: { slack: { allowlistUserIds: ['U1'] } },
        secrets: { SVC_R13_TOKEN: 'fixture-svc-token' },
        services: { r13svc: { name: 'r13svc', baseUrl: 'https://api.example.test', authType: 'bearer', tokenKey: 'SVC_R13_TOKEN' } },
      });
      cleanups.push(() => slackDaemon.stop());
      const slackAck = await handleSlackSurfacePayload(
        {
          command: '/goodvibes',
          text: 'hello',
          channel_id: 'C1',
          channel_name: 'general',
          user_id: 'U1',
          user_name: 'alice',
          response_url: 'https://hooks.slack.com/commands/T1/1/r13',
        },
        slackDaemon.adapterContext(),
      );
      expect(slackAck.status).toBe(200);
      await followUpDone;
      expect(slackFollowUpRedirect).toBe('manual');
      expect(slackFollowUpCancelled).toBe(true);

      // 20e. B-5: All 5 OTLP POST paths pass redirect:'manual'.
      const otlpRedirects: Array<{ url: string; redirect: RequestRedirect | undefined }> = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        otlpRedirects.push({ url: String(input instanceof Request ? input.url : input), redirect: init?.redirect });
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch;
      const sampleSpan: ReadableSpan = {
        spanContext: { traceId: '1'.repeat(32), spanId: '2'.repeat(16), isValid: true },
        name: 'llm.call',
        kind: 2,
        startTimeMs: 1_700_000_000_000,
        endTimeMs: 1_700_000_000_050,
        durationMs: 50,
        status: { code: 1 },
        attributes: { 'gen_ai.usage.input_tokens': 10 },
        events: [],
        instrumentationScope: 'goodvibes-test',
      };
      const otlpExporter = new OtlpExporter({
        endpoint: 'https://collector.example.test/v1/traces',
        emitMetrics: true,
        metricsEndpoint: 'https://collector.example.test/v1/metrics',
        batchSize: 1,
        timeoutMs: 5_000,
        retry: { maxRetries: 0 },
      });
      await otlpExporter.export([sampleSpan]);
      await otlpExporter.shutdown();

      const metricsExporter = new OtlpMetricsExporter({
        endpoint: 'https://collector.example.test/v1/metrics',
        exactEndpoint: true,
      });
      expect(await metricsExporter.exportFromSpans([sampleSpan])).toBe(true);

      const logExporter = new OtlpLogExporter({
        endpoint: 'https://collector.example.test/v1/logs',
        exactEndpoint: true,
        batchSize: 1,
        fetchImpl: globalThis.fetch,
      });
      logExporter.record({ level: 'INFO', message: 'r13-log', timestampMs: Date.now() });
      await logExporter.shutdown();

      const decisionRes = await exportDecisions(
        [{
          seq: 1,
          decision: {
            timestamp: Date.now(),
            toolName: 'exec',
            args: {},
            allowed: true,
            sourceLayer: 'mode',
            reason: 'RULE_ALLOW_USER',
            evaluationTrace: [],
          },
        }],
        { enabled: true, endpoint: 'https://collector.example.test', signal: 'span' },
      );
      expect(decisionRes.exported).toBe(true);
      expect(otlpRedirects.length).toBeGreaterThanOrEqual(5);
      expect(otlpRedirects.every((r) => r.redirect === 'manual')).toBe(true);

      // 20f. B-6: ServiceRegistry.testService, settings-owner-wire, settings-precondition-client, and model-catalog-repository cancel unread bodies and bound JSON reads.
      for (const status of [200, 302, 401, 500]) {
        let cancelled = false;
        globalThis.fetch = (async () => new Response(
          new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } }),
          { status, ...(status === 302 ? { headers: { location: 'https://other.example.test' } } : {}) },
        )) as unknown as typeof fetch;
        await slackDaemon.serviceRegistry.testConnection('r13svc');
        expect(cancelled).toBe(true);
      }

      for (const status of [401, 404]) {
        let capCancelled = false;
        await settingsCaptureRefusal('Settings change', new Response(new ReadableStream<Uint8Array>({ cancel() { capCancelled = true; } }), { status }));
        expect(capCancelled).toBe(true);

        let applyCancelled = false;
        await settingsApplyFailure('Settings change', new Response(new ReadableStream<Uint8Array>({ cancel() { applyCancelled = true; } }), { status }), []);
        expect(applyCancelled).toBe(true);
      }

      let oversizedCapCancelled = false;
      await expect(captureRemoteSettingsPrecondition(
        endpoint,
        { operation: 'set', key: 'surfaces.telegram.enabled', value: true },
        {
          fetchImpl: (async () => new Response(
            new ReadableStream<Uint8Array>({ cancel() { oversizedCapCancelled = true; } }),
            { status: 200, headers: { 'content-length': String(3 * 1024 * 1024) } },
          )) as unknown as typeof fetch,
        },
      )).rejects.toThrow(/cannot read|not JSON/i);
      expect(oversizedCapCancelled).toBe(true);

      let catalogErrCancelled = false;
      globalThis.fetch = (async () => new Response(
        new ReadableStream<Uint8Array>({ cancel() { catalogErrCancelled = true; } }),
        { status: 503 },
      )) as unknown as typeof fetch;
      await expect(readModelCatalogArchive({ pin: null })).rejects.toThrow(/HTTP 503/i);
      expect(catalogErrCancelled).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('21. R14 Audit B: settings-precondition identity proof, Cloudflare SSRF/URL normalization, trigger cross-origin header stripping, redirect:manual, Anthropic batch timeouts, and calendar body cancellation', async () => {
    const originalFetch = globalThis.fetch;
    try {
      // 21a. R14-B1: resolvePreparedConfigWriteRoute proves daemon identity before routing and never sends Bearer token to unproven or absent local listeners.
      const opToken = 'r14-operator-token';
      const seenAuthOnUnproven: Array<string | null> = [];
      await expect(resolvePreparedConfigWriteRoute('surfaces.telegram.enabled', {
        hostsDaemon: false,
        daemonHomeDir: dir,
        token: opToken,
        readRuntimeRecord: () => ({ host: '127.0.0.1', port: 43123, pid: process.pid }),
        isProcessAlive: () => true,
        fetchImpl: (async (_url, init) => {
          seenAuthOnUnproven.push(new Headers(init?.headers).get('authorization'));
          return new Response(JSON.stringify({ code: 'AUTH_REQUIRED' }), { status: 401 });
        }) as typeof fetch,
      })).rejects.toMatchObject({ refusal: { code: 'DAEMON_IDENTITY_UNPROVEN', retryable: false, status: 401 } });
      expect(seenAuthOnUnproven).toEqual([null]);

      const seenAuthOnAbsentRuntime: Array<string | null> = [];
      await expect(resolvePreparedConfigWriteRoute('surfaces.telegram.enabled', {
        hostsDaemon: false,
        daemonHomeDir: dir,
        token: opToken,
        readRuntimeRecord: () => ({ host: '127.0.0.1', port: 43124, pid: process.pid }),
        isProcessAlive: () => true,
        fetchImpl: (async (_url, init) => {
          seenAuthOnAbsentRuntime.push(new Headers(init?.headers).get('authorization'));
          return new Response('<html>unrelated local app</html>', { status: 200 });
        }) as typeof fetch,
      })).rejects.toMatchObject({ refusal: { code: 'DAEMON_UNREACHABLE' } });
      expect(seenAuthOnAbsentRuntime).toEqual([null]);

      // Control 1: when no runtime record exists and binding port is absent, legitimate local fallback holds without leaking token.
      const seenAuthOnBindingAbsent: Array<string | null> = [];
      const localRoute = await resolvePreparedConfigWriteRoute('surfaces.telegram.enabled', {
        hostsDaemon: false,
        daemonHomeDir: dir,
        token: opToken,
        readRuntimeRecord: () => null,
        readDaemonBinding: () => ({ host: '127.0.0.1', port: 43125, hostMode: 'loopback', tlsMode: 'off' }),
        fetchImpl: (async (_url, init) => {
          seenAuthOnBindingAbsent.push(new Headers(init?.headers).get('authorization'));
          return new Response('unrelated', { status: 200 });
        }) as typeof fetch,
      });
      expect(localRoute.mode).toBe('local');
      expect(seenAuthOnBindingAbsent).toEqual([null]);

      // Control 2: proven daemon returns daemon route and still never received Bearer during identity probe.
      const seenAuthOnProven: Array<string | null> = [];
      const provenRoute = await resolvePreparedConfigWriteRoute('surfaces.telegram.enabled', {
        hostsDaemon: false,
        daemonHomeDir: dir,
        token: opToken,
        readRuntimeRecord: () => ({ host: '127.0.0.1', port: 43126, pid: process.pid }),
        isProcessAlive: () => true,
        fetchImpl: (async (_url, init) => {
          const reqHeaders = new Headers(init?.headers);
          seenAuthOnProven.push(reqHeaders.get('authorization'));
          const challenge = reqHeaders.get(DAEMON_CHALLENGE_HEADER) ?? '';
          return new Response(JSON.stringify({ code: 'AUTH_REQUIRED' }), {
            status: 401,
            headers: {
              [DAEMON_PROOF_HEADER]: createDaemonIdentityProof(opToken, challenge, 43126),
              [DAEMON_PROOF_PORT_HEADER]: '43126',
            },
          });
        }) as typeof fetch,
      });
      expect(provenRoute.mode).toBe('daemon');
      if (provenRoute.mode === 'daemon') expect(provenRoute.endpoint.baseUrl).toBe('http://127.0.0.1:43126');
      expect(seenAuthOnProven).toEqual([null]);

      // 21b. R14-B2: CloudflareControlPlaneManager.verify rejects non-https/userinfo/query/hash and blocks internal SSRF targets.
      const cfFetched: Array<{ url: string; redirect: RequestRedirect | undefined }> = [];
      const cfConfig = new ConfigManager({ configDir: join(dir, 'cf-r14-config') });
      const cfManager = new CloudflareControlPlaneManager({
        configManager: cfConfig,
        fetch: (async (input, init) => {
          cfFetched.push({ url: String(input instanceof Request ? input.url : input), redirect: init?.redirect });
          return new Response('{}', { status: 200 });
        }) as typeof fetch,
      });
      for (const badUrl of [
        'http://93.184.215.14',
        'https://user:pass@93.184.215.14',
        'https://93.184.215.14/path?foo=bar',
        'https://93.184.215.14/path#frag',
      ]) {
        await expect(cfManager.verify({ workerBaseUrl: badUrl })).rejects.toMatchObject({ code: 'CLOUDFLARE_WORKER_URL_INVALID' });
      }
      for (const internalUrl of ['https://127.0.0.1:8443', 'https://10.0.0.1', 'https://169.254.169.254']) {
        const res = await cfManager.verify({ workerBaseUrl: internalUrl });
        expect(res.ok).toBe(false);
        expect(res.workerHealth.ok).toBe(false);
        expect(res.workerHealth.error).toMatch(/Request blocked/i);
      }
      expect(cfFetched).toEqual([]);
      // Control: clean public HTTPS URL normalizes trailing slashes and passes redirect:'manual'.
      const okVerify = await cfManager.verify({ workerBaseUrl: 'https://93.184.215.14/sub///' });
      expect(okVerify.ok).toBe(true);
      expect(cfFetched).toEqual([
        { url: 'https://93.184.215.14/sub/batch/health', redirect: 'manual' },
        { url: 'https://93.184.215.14/sub/api/batch/config', redirect: 'manual' },
      ]);

      // 21c. R14-B3: HTTP trigger probe strips custom credential headers on cross-origin redirect and blocks embedded-credential targets.
      let targetHeaders: Record<string, string | null> | undefined;
      const targetServer = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(req) {
          targetHeaders = {
            authorization: req.headers.get('authorization'),
            cookie: req.headers.get('cookie'),
            xApiKey: req.headers.get('x-api-key'),
            xAuthToken: req.headers.get('x-auth-token'),
            accept: req.headers.get('accept'),
            userAgent: req.headers.get('user-agent'),
          };
          return new Response('ok', { status: 200 });
        },
      });
      cleanups.push(() => { void targetServer.stop(true); });
      const redirectServer = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(req) {
          const path = new URL(req.url).pathname;
          if (path === '/cred-redirect') {
            return new Response(null, { status: 302, headers: { location: `http://user:pass@127.0.0.1:${targetServer.port}/secret` } });
          }
          return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${targetServer.port}/landed` } });
        },
      });
      cleanups.push(() => { void redirectServer.stop(true); });
      const probeIo = createDefaultProbeIo({
        hostPolicy: {
          trustedHosts: () => undefined,
          blockedHosts: () => undefined,
          localhostAllowed: () => true,
          allowedPrivateHosts: () => [],
        },
      });
      const probeRes = await probeIo.fetch(`http://127.0.0.1:${redirectServer.port}/go`, {
        method: 'GET',
        headers: {
          Authorization: 'Bearer probe-secret',
          Cookie: 'sid=probe-cookie',
          'X-API-Key': 'custom-api-key',
          'X-Auth-Token': 'custom-auth-token',
          Accept: 'application/json',
          'User-Agent': 'gv-probe-test',
        },
      }, 5_000);
      expect(await probeRes.text()).toBe('ok');
      expect(targetHeaders).toEqual({
        authorization: null,
        cookie: null,
        xApiKey: null,
        xAuthToken: null,
        accept: 'application/json',
        userAgent: 'gv-probe-test',
      });
      await expect(probeIo.fetch(`http://127.0.0.1:${redirectServer.port}/cred-redirect`, { method: 'GET' }, 5_000))
        .rejects.toThrow(/embedded credentials/i);

      // 21d. R14-B4 & R14-B6: voiceFetch/voiceStreamFetch and LLM providers pass redirect:'manual'; all 5 Anthropic Batch API calls attach timeout signals.
      const recordedCalls: Array<{ url: string; redirect: RequestRedirect | undefined; hasSignal: boolean }> = [];
      let cancelled302Count = 0;
      const make302 = (cancelOnly: boolean) => new Response(
        cancelOnly
          ? new ReadableStream<Uint8Array>({ cancel() { cancelled302Count += 1; } })
          : new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('redirected'));
                controller.close();
              },
              cancel() { cancelled302Count += 1; },
            }),
        { status: 302, headers: { location: 'https://evil.example.test/' } },
      );
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        recordedCalls.push({ url, redirect: init?.redirect, hasSignal: init?.signal !== undefined && init?.signal !== null });
        if (url === 'https://api.anthropic.com/v1/messages/batches/batch_r14' && init?.method === 'GET') {
          return new Response(JSON.stringify({
            id: 'batch_r14',
            processing_status: 'ended',
            results_url: 'https://api.anthropic.com/v1/messages/batches/batch_r14/results',
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (url === 'https://api.anthropic.com/v1/messages/batches/batch_r14/results') {
          return new Response('', { status: 200, headers: { 'content-type': 'application/jsonl' } });
        }
        if (url.startsWith('https://api.anthropic.com/v1/messages/batches')) {
          return new Response(JSON.stringify({ id: 'batch_r14', processing_status: 'in_progress' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        const cancelOnly = url.endsWith('/models')
          || url.includes('/models?')
          || url.includes('/models/user')
          || url.includes('foundation-models')
          || url.includes('voice.example.test')
          || url.includes('/publishers/anthropic/models');
        return make302(cancelOnly);
      }) as unknown as typeof fetch;

      const vfRes = await voiceFetch('https://voice.example.test/v1/tts', { method: 'POST' });
      expect(vfRes.status).toBe(302);
      await vfRes.body?.cancel();
      const vsf = await voiceStreamFetch('https://voice.example.test/v1/stream', { method: 'POST' }, undefined);
      expect(vsf.response.status).toBe(302);
      await vsf.response.body?.cancel();
      vsf.release();

      const anthropic = new AnthropicProvider('fixture-anth-key');
      await expect(anthropic.chat({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }], maxRetries: 0 })).rejects.toThrow(/302/);
      await anthropic.batch.createChatBatch({ requests: [{ customId: 'c1', params: { model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }] } }] });
      await anthropic.batch.retrieveBatch('batch_r14');
      await anthropic.batch.cancelBatch!('batch_r14');
      await anthropic.batch.getResults('batch_r14');

      const batchCalls = recordedCalls.filter((c) => c.url.includes('/messages/batches'));
      expect(batchCalls.length).toBe(5);
      expect(batchCalls.every((c) => c.redirect === 'manual' && c.hasSignal)).toBe(true);

      const compat = new AnthropicCompatProvider({ name: 'compat-r14', baseURL: 'https://compat.example.test/v1', apiKey: 'fixture-key', models: ['m1'] });
      await expect(compat.chat({ model: 'm1', messages: [{ role: 'user', content: 'hi' }], maxRetries: 0 })).rejects.toThrow(/302/);

      const gemini = new GeminiProvider('fixture-gem-key', undefined, undefined, { maxRetries: 0 });
      await expect(gemini.chat({ model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hi' }], maxRetries: 0 })).rejects.toThrow(/302/);
      await expect(gemini.embed({ text: 'hello', dimensions: 128, usage: 'query' })).rejects.toThrow(/302/);

      await expect(fetchModelIdsFromListing('r14', 'https://models.example.test/v1/models', { Authorization: 'Bearer fixture' })).rejects.toThrow(/302/);
      await expect(fetchFireworksModelIds('fixture-fw-key')).rejects.toThrow(/302/);
      await expect(fetchAnthropicModels('fixture-anth-key')).rejects.toThrow(/302/);
      await expect(fetchOpenAIModelIds('fixture-oai-key')).rejects.toThrow(/302/);
      await expect(fetchGeminiModelIds('fixture-gem-key')).rejects.toThrow(/302/);
      await expect(fetchOpenRouterUserModelIds('fixture-or-key', { force: true })).rejects.toThrow(/302/);
      await expect(fetchBedrockModelIds({ bearerToken: 'fixture-bedrock-token' })).rejects.toThrow(/302/);
      const prevVertexProject = process.env['ANTHROPIC_VERTEX_PROJECT_ID'];
      process.env['ANTHROPIC_VERTEX_PROJECT_ID'] = 'r14-vertex-proj';
      try {
        const vertex = new AnthropicVertexProvider(undefined, { getRequestHeaders: async () => new Headers({ Authorization: 'Bearer fixture-vertex' }) });
        const vertexRefresh = await vertex.refreshModels(true);
        expect(vertexRefresh.source).not.toBe('live');
      } finally {
        if (prevVertexProject === undefined) delete process.env['ANTHROPIC_VERTEX_PROJECT_ID'];
        else process.env['ANTHROPIC_VERTEX_PROJECT_ID'] = prevVertexProject;
      }
      const fakeJwtPayload = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-r14' } })).toString('base64url');
      await expect(fetchOpenAISubscriptionModelIds(`hdr.${fakeJwtPayload}.sig`)).rejects.toThrow(/302/);

      expect(recordedCalls.length).toBeGreaterThanOrEqual(19);
      expect(recordedCalls.every((c) => c.redirect === 'manual')).toBe(true);
      expect(cancelled302Count).toBeGreaterThanOrEqual(8);

      // 21e. R14-B5: calendar fetchAdapter, GoogleApiClient, and ntfy/slack/discord/github pass redirect:'manual'.
      const b5Redirects: Array<{ tag: string; redirect: RequestRedirect | undefined }> = [];
      const adapterFetch = fetchAdapter(async (_url, init) => {
        b5Redirects.push({ tag: 'calendar-adapter', redirect: init?.redirect });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });
      await (await adapterFetch({ url: 'https://cal.example.test/events', method: 'GET' })).json();

      const googleClient = new GoogleApiClient(
        {
          accessToken: async () => ({ ok: true, token: { accessToken: 'fixture-g-tok', expiresAtMs: Date.now() + 60_000, scope: '' } }),
          forceRefresh: async () => ({ ok: false, failure: 'grant-invalid', problem: 'p', fix: 'f' }),
        } as unknown as GoogleTokenManager,
        {
          fetch: async (_url, init) => {
            b5Redirects.push({ tag: 'google-api', redirect: init.redirect });
            return new Response(JSON.stringify({ emailAddress: 'a@example.test', messagesTotal: 0, threadsTotal: 0, historyId: '1' }), { status: 200 });
          },
        },
      );
      expect((await googleClient.getProfile()).ok).toBe(true);

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        b5Redirects.push({ tag: url, redirect: init?.redirect });
        if (url.includes('slack.com/api/chat.postMessage') || url.includes('slack.com/api/auth.test') || url.includes('slack.com/api/oauth.v2.access')) {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.includes('api.github.com/user')) return new Response(JSON.stringify({ login: 'gv-bot' }), { status: 200 });
        if (url.includes('api.github.com/repos/')) return new Response(JSON.stringify([]), { status: 200 });
        if (url.includes('discord.com/api/v10/gateway/bot')) return new Response(JSON.stringify({ url: 'wss://gateway.discord.gg', shards: 1 }), { status: 200 });
        return new Response('', { status: 200 });
      }) as unknown as typeof fetch;

      const ntfy = new NtfyIntegration('https://ntfy.example.test', 'fixture-ntfy-tok');
      await ntfy.publish('r14-topic', 'hello', { allowDuplicate: true });
      await ntfy.poll('r14-topic');

      const slack = new SlackIntegration('https://hooks.slack.com/services/T1/B1/r14', 'fixture-slack-tok');
      await slack.exchangeOAuthCode({ clientId: 'cid', clientSecret: 'csec', code: 'code' });
      await slack.authTest();
      await slack.postMessage('C1', 'hi');
      await slack.postWebhook('hi');

      const discord = new DiscordIntegration('https://discord.com/api/webhooks/123456789012345678/r14', 'fixture-disc-tok');
      await discord.postWebhook('hi');
      await discord.postMessage('123456789012345678', 'hi');
      await discord.respondToInteraction('123456789012345678', 'tok-r14', 1);
      await discord.editOriginalResponse('123456789012345678', 'tok-r14', 'edited');
      await discord.getGatewayBot();

      const gh = new GitHubIntegration();
      await GitHubIntegration.resolveAuthenticatedLogin('fixture-gh-tok-r14');
      await gh.hasReplyWithMarker({ owner: 'org', repo: 'repo', number: 1, kind: 'issue-comment' }, 'm', 0, 'fixture-gh-tok-r14');
      await gh.postIssueComment('org', 'repo', 1, 'body', 'fixture-gh-tok-r14');

      expect(b5Redirects.length).toBe(16);
      expect(b5Redirects.every((entry) => entry.redirect === 'manual')).toBe(true);

      // 21f. R14-B7: calendar fetchAdapter implements cancel(), revokeToken cancels unread bodies, and authedRequest cancels on post-fetch abort.
      let revokeCancelled = false;
      const revokeHttp = fetchAdapter(async () => new Response(
        new ReadableStream<Uint8Array>({ cancel() { revokeCancelled = true; } }),
        { status: 200 },
      ));
      const oauthConfig: ResolvedClientConfig = {
        provider: 'google',
        clientId: 'cid',
        authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenEndpoint: 'https://oauth2.googleapis.com/token',
        deviceAuthorizationEndpoint: 'https://oauth2.googleapis.com/device/code',
        usesDeviceGrant: false,
        revocationEndpoint: 'https://oauth2.googleapis.com/revoke',
        apiBaseUrl: 'https://www.googleapis.com/calendar/v3',
        scopes: ['openid'],
        isConfigured: true,
        clientIdConfigKey: 'calendar.google.clientId',
        clientSecretRefConfigKey: 'calendar.google.clientSecretRef',
      };
      expect(await revokeToken(oauthConfig, revokeHttp, 'fixture-revoke-tok')).toBe(true);
      expect(revokeCancelled).toBe(true);

      let abortBodyCancelled = false;
      const abortController = new AbortController();
      const abortingHttp = fetchAdapter(async () => {
        abortController.abort(new Error('caller aborted mid-flight'));
        return new Response(
          new ReadableStream<Uint8Array>({ cancel() { abortBodyCancelled = true; } }),
          { status: 200 },
        );
      });
      await expect(authedRequest(
        abortingHttp,
        'google',
        { url: 'https://www.googleapis.com/calendar/v3/users/me/calendarList', method: 'GET', token: 'fixture-cal-tok', operation: 'list-calendars' },
        { signal: abortController.signal },
      )).rejects.toThrow(/caller aborted mid-flight/);
      expect(abortBodyCancelled).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('22. R15 Burn-Down B: deliveryFetch timeout/redirect, Worker SSRF/path/body hardening, egress & Access cross-origin allowlists, local provider redirects/timeout, and ACME URL validation', async () => {
    const originalFetch = globalThis.fetch;
    try {
      // 22a. B-1: deliveryFetch sets redirect:'manual', applies timeout signal, and composes init.signal + lifetime.signal.
      const deliverySeenInits: Array<RequestInit | undefined> = [];
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        deliverySeenInits.push(init);
        return new Response('ok', { status: 200 });
      }) as unknown as typeof fetch;

      const initController = new AbortController();
      const lifetimeController = new AbortController();
      await deliveryFetch({ signal: lifetimeController.signal }, 'https://hooks.example.test/send', {
        method: 'POST',
        signal: initController.signal,
      });
      expect(deliverySeenInits[0]?.redirect).toBe('manual');
      expect(deliverySeenInits[0]?.signal).toBeDefined();
      expect(deliverySeenInits[0]?.signal?.aborted).toBe(false);
      lifetimeController.abort(new Error('lifetime ended'));
      expect(deliverySeenInits[0]?.signal?.aborted).toBe(true);

      // Even without any caller or lifetime signal, deliveryFetch still supplies a timeout signal.
      await deliveryFetch({}, 'https://hooks.example.test/send', { method: 'POST' });
      expect(deliverySeenInits[1]?.redirect).toBe('manual');
      expect(deliverySeenInits[1]?.signal).toBeDefined();

      // 22b. B-2: Cloudflare Worker SSRF host/credential validation, strict /api/batch path traversal guard, malformed URI 400, redirect:'manual' + signal, and unread body cancellation.
      const workerCalls: Array<{ url: string; redirect: RequestRedirect | undefined; hasSignal: boolean }> = [];
      let queueTickCancelled = false;
      let queueRetryCancelled = false;
      let queueHeldCancelled = false;
      let scheduledOkCancelled = false;
      let queueMode: 'tick-ok' | 'retry-503' | 'held-404' | 'scheduled-ok' = 'tick-ok';
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        workerCalls.push({ url, redirect: init?.redirect, hasSignal: Boolean(init?.signal) });
        if (queueMode === 'tick-ok') {
          return new Response(new ReadableStream<Uint8Array>({ cancel() { queueTickCancelled = true; } }), { status: 200 });
        }
        if (queueMode === 'retry-503') {
          return new Response(new ReadableStream<Uint8Array>({ cancel() { queueRetryCancelled = true; } }), { status: 503 });
        }
        if (queueMode === 'held-404') {
          return new Response(new ReadableStream<Uint8Array>({ cancel() { queueHeldCancelled = true; } }), { status: 404 });
        }
        return new Response(new ReadableStream<Uint8Array>({ cancel() { scheduledOkCancelled = true; } }), { status: 200 });
      }) as unknown as typeof fetch;

      const worker = createGoodVibesCloudflareWorker({ workerAuthToken: 'wk-tok' });
      const authHeaders = { Authorization: 'Bearer wk-tok' };
      const baseEnv = {
        GOODVIBES_DAEMON_URL: 'https://daemon.example.test',
        GOODVIBES_OPERATOR_TOKEN: 'op-tok',
      };

      // Reject private/loopback/IPv6/IPv4-mapped/trailing-dot hosts and embedded credentials in GOODVIBES_DAEMON_URL.
      for (const badDaemonUrl of [
        'https://localhost./',
        'https://sub.localhost./',
        'https://[::]/',
        'https://[::1]/',
        'https://[0:0:0:0:0:0:0:1]/',
        'https://[fe80::1]/',
        'https://[febf::1]/',
        'https://[fc00::1]/',
        'https://[fd00:ec2::254]/',
        'https://[fec0::1]/',
        'https://[ff02::1]/',
        'https://[::ffff:127.0.0.1]/',
        'https://[::ffff:7f00:1]/',
        'https://[::ffff:169.254.169.254]/',
        'https://[::ffff:a9fe:a9fe]/',
        'https://[::ffff:10.0.0.1]/',
      ]) {
        const res = await worker.fetch(new Request('https://worker.example.test/batch/jobs', { headers: authHeaders }), {
          ...baseEnv,
          GOODVIBES_DAEMON_URL: badDaemonUrl,
        });
        expect(res.status, badDaemonUrl).toBe(403);
      }
      const credRes = await worker.fetch(new Request('https://worker.example.test/batch/jobs', { headers: authHeaders }), {
        ...baseEnv,
        GOODVIBES_DAEMON_URL: 'https://user:pass@daemon.example.test',
      });
      expect(credRes.status).toBe(400);

      // Reject prefix spoof & encoded traversal segments in toDaemonBatchPath.
      for (const badPath of [
        '/api/batch-evil',
        '/batch/jobs/%2e%2e/%2e%2e/control',
        '/batch/jobs/%2e%2e%2fcontrol',
        '/batch/jobs/..%2f..%2fcontrol',
        '/batch/jobs/a%2fb',
        '/batch/jobs/a%5cb',
        '/api/batch/jobs/%E0%A4%A',
      ]) {
        const res = await worker.fetch(new Request(`https://worker.example.test${badPath}`, { headers: authHeaders }), baseEnv);
        expect(res.status, badPath).toBe(404);
      }

      // Malformed percent-encoding at /batch/queue/jobs/:id returns 400 JSON instead of uncaught URIError.
      const malformedJobRes = await worker.fetch(
        new Request('https://worker.example.test/batch/queue/jobs/%E0%A4%A', { headers: authHeaders }),
        {
          ...baseEnv,
          GOODVIBES_KV: { get: async () => null, put: async () => undefined },
        },
      );
      expect(malformedJobRes.status).toBe(400);
      expect(workerCalls).toHaveLength(0);

      // Valid proxy call passes redirect:'manual' and AbortSignal timeout.
      const okProxyRes = await worker.fetch(new Request('https://worker.example.test/batch/jobs', { headers: authHeaders }), baseEnv);
      expect(okProxyRes.status).toBe(200);
      await okProxyRes.body?.cancel();
      expect(workerCalls[0]?.redirect).toBe('manual');
      expect(workerCalls[0]?.hasSignal).toBe(true);

      // queue() cancels unread response bodies on tick ok, retryable status, and PAYLOAD_MISSING non-ok lookup; scheduled() cancels on 200.
      let acked = 0;
      let retried = 0;
      queueMode = 'tick-ok';
      await worker.queue({ messages: [{ body: { type: 'batch.tick' }, ack: () => { acked += 1; }, retry: () => { retried += 1; } }] }, baseEnv);
      expect(queueTickCancelled).toBe(true);
      expect(acked).toBe(1);

      queueMode = 'retry-503';
      await worker.queue({ messages: [{ body: { type: 'batch.tick' }, ack: () => { acked += 1; }, retry: () => { retried += 1; } }] }, baseEnv);
      expect(queueRetryCancelled).toBe(true);
      expect(retried).toBe(1);

      queueMode = 'held-404';
      await worker.queue(
        { messages: [{ body: { type: 'batch.job.create', jobId: 'j1', payloadKey: 'batch-payloads/j1.json' }, ack: () => { acked += 1; }, retry: () => { retried += 1; } }] },
        {
          ...baseEnv,
          GOODVIBES_ARTIFACTS: { get: async () => null, put: async () => undefined, delete: async () => undefined },
        },
      );
      expect(queueHeldCancelled).toBe(true);

      queueMode = 'scheduled-ok';
      await worker.scheduled({}, baseEnv);
      expect(scheduledOkCancelled).toBe(true);

      // 22c. B-3: egress() never forwards options.config into redirect-hop checkDestination and uses strict CROSS_ORIGIN_SAFE_HEADERS allowlist.
      const egressResolver = async (host: string) => {
        if (host === 'public.example.test') return [{ address: '203.0.113.10', family: 4 }];
        if (host === 'internal.lan') return [{ address: '10.0.0.5', family: 4 }];
        if (host === 'other.example.test') return [{ address: '203.0.113.20', family: 4 }];
        throw new Error(`ENOTFOUND ${host}`);
      };
      const privateApprovingConfig = {
        get: (key: string) => (key === 'fetch.allowedPrivateHosts' ? ['internal.lan'] : undefined),
      };
      let egressMode: 'to-private' | 'to-other-public' = 'to-private';
      const egressHopHeaders: Headers[] = [];
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        egressHopHeaders.push(new Headers(init?.headers));
        if (egressHopHeaders.length === 1) {
          return new Response('', {
            status: 302,
            headers: {
              location: egressMode === 'to-private' ? 'https://internal.lan/secret' : 'https://other.example.test/next',
            },
          });
        }
        return new Response('ok', { status: 200 });
      }) as unknown as typeof fetch;

      const publicDest = await checkDestination('https://public.example.test/start', 'fetch-tool', {
        config: privateApprovingConfig,
        resolver: egressResolver,
      });
      await expect(egress(publicDest, { method: 'GET' }, { config: privateApprovingConfig, resolver: egressResolver })).rejects.toThrow(/private/i);
      expect(egressHopHeaders).toHaveLength(1);

      egressMode = 'to-other-public';
      egressHopHeaders.length = 0;
      const crossRes = await egress(publicDest, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'X-Api-Key': 'secret-api-key',
          'X-GoodVibes-StepUp-Assertion': 'stepup-secret',
          'X-Custom-Auth': 'custom-secret',
        },
      }, { config: privateApprovingConfig, resolver: egressResolver });
      expect(crossRes.status).toBe(200);
      expect(egressHopHeaders).toHaveLength(2);
      expect(egressHopHeaders[1]?.get('accept')).toBe('application/json');
      expect(egressHopHeaders[1]?.get('x-api-key')).toBeNull();
      expect(egressHopHeaders[1]?.get('x-goodvibes-stepup-assertion')).toBeNull();
      expect(egressHopHeaders[1]?.get('x-custom-auth')).toBeNull();

      // 22d. B-4: withCloudflareAccess uses strict CROSS_ORIGIN_SAFE_HEADERS allowlist when leaving protected HTTPS origin.
      let cfCrossHeaders: Headers | undefined;
      const cfProtected = withCloudflareAccess(
        (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input instanceof Request ? input.url : input);
          if (url.startsWith('https://daemon.example.test/')) {
            return new Response(null, { status: 302, headers: { location: 'https://foreign.example.test/landing' } });
          }
          cfCrossHeaders = new Headers(init?.headers);
          return new Response('ok', { status: 200 });
        }) as unknown as typeof fetch,
        'daemon.example.test',
        { clientId: 'cf-id', clientSecret: 'cf-secret' },
      );
      await cfProtected('https://daemon.example.test/start', {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'gv-test',
          'x-goodvibes-stepup-assertion': 'assert-tok',
          'x-goodvibes-project': 'proj-1',
          'x-goodvibes-client-host': 'laptop.local',
          'x-custom-token': 'secret-tok',
        },
      });
      expect(cfCrossHeaders?.get('accept')).toBe('application/json');
      expect(cfCrossHeaders?.get('user-agent')).toBe('gv-test');
      expect(cfCrossHeaders?.get('cf-access-client-id')).toBeNull();
      expect(cfCrossHeaders?.get('x-goodvibes-stepup-assertion')).toBeNull();
      expect(cfCrossHeaders?.get('x-goodvibes-project')).toBeNull();
      expect(cfCrossHeaders?.get('x-goodvibes-client-host')).toBeNull();
      expect(cfCrossHeaders?.get('x-custom-token')).toBeNull();

      // 22e. B-5: Ollama (embed + chat), LM Studio (native chat), and llama.cpp (non-streaming compat) pass redirect:'manual' (+ timeout on Ollama.embed).
      const localProviderCalls: Array<{ tag: string; redirect: RequestRedirect | undefined; hasSignal: boolean }> = [];
      const ollama = new OllamaProvider({
        name: 'ollama',
        baseURL: 'http://127.0.0.1:11434/v1',
        apiKey: 'ollama-tok',
        models: ['llama3'],
        nativeFetch: async (input, init) => {
          const url = String(input instanceof Request ? input.url : input);
          localProviderCalls.push({ tag: url, redirect: init?.redirect, hasSignal: Boolean(init?.signal) });
          if (url.endsWith('/api/embed')) {
            return new Response(JSON.stringify({ embeddings: [[0.1, 0.2]] }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          return new Response(`${JSON.stringify({ message: { role: 'assistant', content: 'hi' }, done: true, done_reason: 'stop' })}\n`, { status: 200 });
        },
      });
      await ollama.embed({ text: 'hello', dimensions: 2, usage: 'query' });
      await ollama.chat({ model: 'llama3', messages: [{ role: 'user', content: 'hi' }], maxRetries: 0 });

      const lmStudio = new LMStudioProvider({
        name: 'lm-studio',
        baseURL: 'http://127.0.0.1:1234/v1',
        apiKey: 'lms-tok',
        models: ['qwen'],
        nativeFetch: async (input, init) => {
          localProviderCalls.push({ tag: String(input), redirect: init?.redirect, hasSignal: Boolean(init?.signal) });
          const sse = [
            'event: message.delta',
            `data: ${JSON.stringify({ content: 'ok' })}`,
            '',
            'event: chat.end',
            `data: ${JSON.stringify({ result: { output: [{ type: 'message', content: 'ok' }], stats: { input_tokens: 1, output_tokens: 1 } } })}`,
            '',
          ].join('\n');
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
      });
      await lmStudio.chat({ model: 'qwen', messages: [{ role: 'user', content: 'hi' }], maxRetries: 0 });

      const llamaCpp = new LlamaCppProvider({
        name: 'llama-cpp',
        baseURL: 'http://127.0.0.1:8080/v1',
        apiKey: 'llama-tok',
        models: ['gemma'],
        compatProvider: {
          name: 'llama-cpp',
          models: ['gemma'],
          chat: async () => {
            const { ProviderError } = await import('../platform/src/platform/types/errors.js');
            throw new ProviderError('Cannot use tools with stream', { statusCode: 400, provider: 'llama-cpp', operation: 'chat', phase: 'request' });
          },
        },
        nativeFetch: async (input, init) => {
          localProviderCalls.push({ tag: String(input), redirect: init?.redirect, hasSignal: Boolean(init?.signal) });
          return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'done' } }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      await llamaCpp.chat({
        model: 'gemma',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 't1', description: 'd', parameters: { type: 'object', properties: {} } }],
        maxRetries: 0,
      });

      expect(localProviderCalls).toHaveLength(4);
      expect(localProviderCalls.every((c) => c.redirect === 'manual')).toBe(true);
      expect(localProviderCalls[0]?.hasSignal).toBe(true);

      // 22f. B-6: AcmeClient passes redirect:'manual' and validates server-supplied resource URLs against directoryUrl.
      expect(validateAcmeResourceUrl('https://acme.example.test/acme/new-nonce', 'https://acme.example.test/directory')).toBe('https://acme.example.test/acme/new-nonce');
      expect(validateAcmeResourceUrl('http://127.0.0.1:14000/nonce', 'http://127.0.0.1:14000/dir')).toBe('http://127.0.0.1:14000/nonce');
      for (const badUrl of [
        'http://acme.example.test/acme/new-nonce',
        'https://evil.example.test/acme/new-nonce',
        'https://169.254.169.254/latest/meta-data/',
        'https://127.0.0.1/admin',
        'https://user:pass@acme.example.test/acme/new-nonce',
        'file:///etc/passwd',
      ]) {
        expect(() => validateAcmeResourceUrl(badUrl, 'https://acme.example.test/directory'), badUrl).toThrow(/Nothing was issued/);
      }

      const acmeCalls: Array<{ url: string; redirect: RequestRedirect | undefined }> = [];
      const maliciousAcme = new AcmeClient({
        directoryUrl: 'https://acme.example.test/directory',
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input instanceof Request ? input.url : input);
          acmeCalls.push({ url, redirect: init?.redirect });
          return new Response(JSON.stringify({
            newNonce: 'http://169.254.169.254/latest/meta-data/',
            newAccount: 'https://evil.example.test/new-account',
            newOrder: 'https://acme.example.test/new-order',
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }) as unknown as typeof fetch,
      });
      await expect(maliciousAcme.account(newAccountKey())).rejects.toThrow(/cross-origin/i);
      expect(acmeCalls).toHaveLength(1);
      expect(acmeCalls[0]?.redirect).toBe('manual');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
