import type { Database } from 'bun:sqlite';
import type { PermissionMode } from '@goodvibes/contracts';
import type { DecisionLog, JudgmentPort } from '@goodvibes/judgment';
import { classifyCredentialScope, type ExposureTracker, type UntrustedContentLedger } from '@goodvibes/policy';
import { GitHubForgeService } from '@goodvibes/forge-github';
import { createForgejoModule, ForgejoService } from '@goodvibes/forge-forgejo';
import { createGitLabForgeModule, GitLabForgeService } from '@goodvibes/forge-gitlab';
import { createBookmarksModule } from '@goodvibes/mod-bookmarks';
import { BrowserController, createBrowserModule, isAllowedBrowserSecretKey } from '@goodvibes/mod-browser';
import { createCalendarModule } from '@goodvibes/mod-calendar';
import { ChannelManager, createChannelsModule } from '@goodvibes/mod-channels';
import { createCheckinsModule } from '@goodvibes/mod-checkins';
import { CiWatchService, createCiWatchModule, type CiWatchTarget } from '@goodvibes/mod-ci-watch';
import { createCloudflareModule, discoverCloudflaredBinary } from '@goodvibes/mod-cloudflare';
import { createClusterModule, type ClusterService } from '@goodvibes/mod-cluster';
import { createContractsModule, type ContractEngine, type ContractRunLauncherFn } from '@goodvibes/mod-contracts';
import { createEmailModule } from '@goodvibes/mod-email';
import { createHomeAssistantModule, HomeAssistantClient } from '@goodvibes/mod-homeassistant';
import { createHooksModule, type HookChainEngine } from '@goodvibes/mod-hooks';
import { createKnowledgeModule, type KnowledgeGraphStore } from '@goodvibes/mod-knowledge';
import { createMemoryModule, type MemoryModuleHandle } from '@goodvibes/mod-memory';
import { createObserveModule, type ObserveService } from '@goodvibes/mod-observe';
import { createOccasionsModule } from '@goodvibes/mod-occasions';
import { createOwnerProfileModule, type OwnerProfileStore } from '@goodvibes/mod-owner-profile';
import { CardMaterialRedactor, createPaymentsModule, type PaymentsRuntimeHandle } from '@goodvibes/mod-payments';
import { createPeerLinksModule, type PeerLinkStore } from '@goodvibes/mod-peer-links';
import { createPowerModule, type PowerManager, type PowerManagerOptions, type PowerSleepEdgeEvent } from '@goodvibes/mod-power';
import { createRemoteAccessModule, type RemoteAccessService } from '@goodvibes/mod-remote-access';
import { createSchedulesModule, type ScheduleRecord } from '@goodvibes/mod-schedules';
import { createSkillsModule } from '@goodvibes/mod-skills';
import { createSshModule } from '@goodvibes/mod-ssh';
import { createTailscaleModule } from '@goodvibes/mod-tailscale';
import { createTemplatesModule } from '@goodvibes/mod-templates';
import { createTriggersModule, type TriggerEngine } from '@goodvibes/mod-triggers';
import { createVoiceModule, VoiceService } from '@goodvibes/mod-voice';
import { createWatchersModule, type WatcherChange, type WatcherRegistry } from '@goodvibes/mod-watchers';
import { createWorkflowsModule, type WorkflowStepRunner } from '@goodvibes/mod-workflows';
import { createOnePasswordModule, OnePasswordService } from '@goodvibes/secrets-1password';
import { createJiraTrackerModule, JiraTrackerService } from '@goodvibes/tracker-jira';
import { createLinearTrackerModule, LinearTrackerService } from '@goodvibes/tracker-linear';
import type { OptInModuleEntry } from './server.ts';

const BROWSER_SECRET_KEY_RE = /^[A-Za-z0-9._-]{1,128}$/;

function stripSecretUriPrefixes(raw: string): string {
  let cur = raw.trim();
  for (let i = 0; i < 6; i += 1) {
    const lower = cur.toLowerCase();
    if (lower.startsWith('goodvibes://secrets/goodvibes/')) {
      cur = cur.slice('goodvibes://secrets/goodvibes/'.length).trim();
    } else if (lower.startsWith('goodvibes://secrets/')) {
      cur = cur.slice('goodvibes://secrets/'.length).trim();
    } else if (lower.startsWith('secret://')) {
      cur = cur.slice('secret://'.length).trim();
    } else {
      break;
    }
  }
  return cur;
}

/**
 * Vault-only secret resolver for `mod-browser`:
 * - Strictly reads from `secretPort.get(canonical)` (NEVER falls back to `process.env`).
 * - Enforces valid vault key format, prototype-key guard, `isAllowedBrowserSecretKey`,
 *   internal prefix denylist, and case-insensitive `daemon-needed` scope rejection.
 */
export function createBrowserSecretResolver(
  secretPort: { readonly get: (key: string) => string | undefined },
): (key: string) => string | undefined {
  return (key: string): string | undefined => {
    const trimmed = key.trim();
    const canonical = stripSecretUriPrefixes(trimmed);
    if (
      !BROWSER_SECRET_KEY_RE.test(canonical)
      || canonical === '__proto__'
      || canonical === 'constructor'
      || canonical === 'prototype'
      || !isAllowedBrowserSecretKey(trimmed)
    ) {
      return undefined;
    }
    const normalized = canonical.toLowerCase();
    if (
      normalized.startsWith('payments.')
      || normalized.startsWith('email.')
      || normalized.startsWith('calendar.')
      || normalized.startsWith('channels.')
      || normalized.startsWith('hooks.')
      || normalized.startsWith('push.')
      || normalized.startsWith('mcp.')
      || normalized.startsWith('goodvibes_')
      || normalized.startsWith('otel_')
      || normalized.startsWith('home_assistant_')
      || normalized.startsWith('homeassistant_')
      || normalized.startsWith('ha_')
      || normalized.startsWith('gh_')
      || normalized.startsWith('hf_')
      || normalized.startsWith('smtp_')
      || normalized.startsWith('imap_')
      || normalized.startsWith('caldav_')
      || normalized.startsWith('gmail_')
      || normalized.startsWith('ntfy_')
      || normalized.startsWith('copilot_')
      || normalized.startsWith('searxng_')
      || classifyCredentialScope(canonical)?.scope === 'daemon-needed'
      || classifyCredentialScope(canonical.toUpperCase())?.scope === 'daemon-needed'
    ) {
      return undefined;
    }
    return secretPort.get(canonical);
  };
}

function createSecretBackedEnv(secretResolver?: (key: string) => string | undefined): Readonly<Record<string, string | undefined>> {
  if (!secretResolver) return process.env;
  return new Proxy<Record<string, string | undefined>>(process.env, {
    get(target, prop) {
      if (typeof prop === 'string') {
        const fromSecrets = secretResolver(prop);
        if (fromSecrets !== undefined) return fromSecrets;
      }
      return Reflect.get(target, prop);
    },
  });
}

/**
 * Default catalog of opt-in modules that operators can enable/disable live
 * via `modules.setEnabled` in WebUI, Desktop, or CLI.
 * Every factory is strictly lazy so disabled modules create no SQLite tables
 * or in-memory state, and re-enabling yields a clean instance.
 */
export function createDefaultOptInCatalog(deps: {
  readonly db: Database;
  readonly dataDir?: string | undefined;
  readonly exposure: ExposureTracker;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
  readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  readonly secretPort?: {
    get(key: string): string | undefined;
    set(key: string, value: string): void;
    delete(key: string): boolean;
    has?(key: string): boolean;
  } | undefined;
  readonly onPaymentsReady?: ((handle: PaymentsRuntimeHandle | null) => void) | undefined;
  readonly onBrowserReady?: ((ctrl: BrowserController | null) => void) | undefined;
  readonly sharedCardRedactor?: CardMaterialRedactor | undefined;
  readonly getHostCeiling?: (() => PermissionMode) | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  readonly onScheduleDue?: ((schedule: ScheduleRecord) => Promise<void> | void) | undefined;
  readonly getTimeZone?: (() => string | undefined) | undefined;
  readonly onWatcherChanges?: ((changes: readonly WatcherChange[]) => Promise<void> | void) | undefined;
  readonly onWatchersReady?: ((registry: WatcherRegistry | null) => void) | undefined;
  readonly launchContractAttempt?: ContractRunLauncherFn | undefined;
  readonly hasDecisionId?: ((id: string) => boolean) | undefined;
  readonly onContractsReady?: ((engine: ContractEngine | null) => void) | undefined;
  readonly workflowStepRunner?: WorkflowStepRunner | undefined;
  readonly onHooksReady?: ((engine: HookChainEngine | null) => void) | undefined;
  readonly onMemoryReady?: ((handle: MemoryModuleHandle | null) => void) | undefined;
  readonly onKnowledgeReady?: ((store: KnowledgeGraphStore | null) => void) | undefined;
  readonly isIdle?: (() => boolean) | undefined;
  readonly onObserveReady?: ((svc: ObserveService | null) => void) | undefined;
  readonly onRemoteAccessReady?: ((svc: RemoteAccessService | null) => void) | undefined;
  readonly defaultRelayUrl?: (() => string | undefined) | undefined;
  readonly isRelayedCaller?: (() => boolean) | undefined;
  readonly getRelayReachabilitySnapshot?: (() => import('@goodvibes/mod-remote-access').RelayReachabilitySnapshot | null | undefined) | undefined;
  readonly onRelayCodeRevoked?: ((event: { readonly codeId?: string | undefined; readonly deviceId?: string | undefined }) => void) | undefined;
  readonly onRelayIdentityRotated?: (() => void) | undefined;
  readonly resolveWebAuthnPolicy?: (() => { readonly rpId: string; readonly expectedOrigins: readonly string[] }) | undefined;
  readonly isStepUpRequired?: (() => boolean) | undefined;
  readonly onClusterReady?: ((svc: ClusterService | null) => void) | undefined;
  readonly onPeerLinksReady?: ((store: PeerLinkStore | null) => void) | undefined;
  readonly onDeviceRevoked?: ((deviceId: string, authKind?: 'device' | 'peer') => void) | undefined;
  readonly getCallerPrincipal?: (() => import('@goodvibes/mod-remote-access').RemoteAccessCallerPrincipal | undefined) | undefined;
  readonly onTriggersReady?: ((engine: TriggerEngine | null) => void) | undefined;
  readonly onCiWatchReady?: ((svc: CiWatchService | null) => void) | undefined;
  readonly decisionLog?: (() => DecisionLog | undefined) | undefined;
  readonly onOwnerProfileReady?: ((store: OwnerProfileStore | null) => void) | undefined;
  readonly onPowerReady?: ((mgr: PowerManager | null) => void) | undefined;
  readonly onPowerBeforeSleep?: ((event: PowerSleepEdgeEvent) => void | Promise<void>) | undefined;
  readonly onPowerWake?: ((event: PowerSleepEdgeEvent) => void | Promise<void>) | undefined;
  readonly powerManagerOptions?: PowerManagerOptions | undefined;
  readonly readSetting?: ((key: string) => unknown) | undefined;
  readonly writeSetting?: ((key: string, value: unknown) => void) | undefined;
  readonly subscribeSetting?: ((key: string, cb: (newValue: unknown) => void) => () => void) | undefined;
  readonly onCiFailure?: ((target: CiWatchTarget, checks?: readonly import('@goodvibes/forge-github').GitHubCheckRun[]) => Promise<void> | void) | undefined;
  readonly onVolumeAlert?: ((alert: import('@goodvibes/mod-observe').JudgmentVolumeAlert) => void) | undefined;
  readonly onPromptTrigger?: ((outcome: import('@goodvibes/mod-triggers').TriggerEvaluationOutcome) => Promise<void> | void) | undefined;
  readonly onConsolidationReceipt?: ((receipt: import('@goodvibes/mod-memory').MemoryConsolidationReceipt, formatted: string) => void) | undefined;
  readonly resolveEntryTransport?: (() => import('@goodvibes/mod-payments').PaymentEntryTransport) | undefined;
  readonly onHomeAssistantTurn?: ((req: { readonly text: string; readonly conversationId?: string | undefined; readonly deviceId?: string | undefined }) => Promise<string>) | undefined;
  readonly isHomeAssistantDevicePaired?: ((deviceId: string) => boolean) | undefined;
  readonly onChannelInbound?: ((msg: { readonly channelId: string; readonly sender: string; readonly content: string; readonly sessionId?: string | undefined }) => Promise<void> | void) | undefined;
  readonly isNeverRun?: ((command: string, workspaceRoot?: string) => string | undefined) | undefined;
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly hasAnyNonOwnerSession?: (() => boolean) | undefined;
  readonly getSessionProjectId?: ((sessionId: string) => string | undefined) | undefined;
  readonly emailPollIntervalMs?: number | undefined;
  readonly onEmailTriageNotice?: ((notice: import('@goodvibes/mod-email').InboundTriageNotice) => Promise<void> | void) | undefined;
  readonly occasionsTickerIntervalMs?: number | undefined;
  readonly onOccasionDue?: ((due: ReadonlyArray<import('@goodvibes/mod-occasions').OccasionRecord & { readonly daysUntil: number; readonly targetYear: number; readonly cadenceStage: import('@goodvibes/mod-occasions').OccasionCadenceStage }>) => Promise<void> | void) | undefined;
}): OptInModuleEntry[] {
  const secretEnv = createSecretBackedEnv(deps.secretResolver);
  const vaultSecretResolver = deps.secretPort
    ? (key: string): string | undefined => deps.secretPort!.get(key)
    : deps.secretResolver;
  const sharedCardRedactor = deps.sharedCardRedactor ?? new CardMaterialRedactor();
  let activeBrowser: BrowserController | null = null;
  let activePayments: PaymentsRuntimeHandle | null = null;
  let activeOwnerProfile: OwnerProfileStore | null = null;
  let activeChannels: ChannelManager | null = null;
  const browserSecretResolver = deps.secretPort
    ? createBrowserSecretResolver(deps.secretPort)
    : undefined;
  const effectiveExposure: ExposureTracker = new Proxy(deps.exposure, {
    get(target, prop) {
      if (prop === 'isExposed') {
        return (sessionId: string): boolean =>
          target.isExposed(sessionId) || Boolean(deps.isNonOwnerSession?.(sessionId));
      }
      if (prop === 'hasAnyExposed') {
        return (): boolean =>
          target.hasAnyExposed() || Boolean(deps.hasAnyNonOwnerSession?.());
      }
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value === 'function') {
        return (...args: unknown[]): unknown =>
          Reflect.apply(value as (...fnArgs: unknown[]) => unknown, target, args);
      }
      return value;
    },
  });
  const recordUntrustedModuleRead = (info: { readonly sessionId: string; readonly origin: string; readonly content: string }): void => {
    effectiveExposure.record(info.sessionId, 'mcp', info.origin);
    deps.taintLedger?.recordRead(info.sessionId, 'mcp', info.origin, info.content);
  };
  const factories = [
    // Milestone 2 — Intelligence, Browser & Automation
    () => createMemoryModule(deps.db, {
      judgmentPort: deps.judgmentPort,
      isIdle: deps.isIdle,
      isSessionExposed: (sid) => effectiveExposure.isExposed(sid),
      isNonOwnerSession: deps.isNonOwnerSession,
      getSessionProjectId: deps.getSessionProjectId,
      getCallerPrincipal: deps.getCallerPrincipal,
      onUntrustedRead: recordUntrustedModuleRead,
      onReady: deps.onMemoryReady,
      ...(deps.onConsolidationReceipt ? { onConsolidationReceipt: deps.onConsolidationReceipt } : {}),
    }),
    () => createKnowledgeModule(deps.db, {
      judgmentPort: deps.judgmentPort,
      isNonOwnerSession: deps.isNonOwnerSession,
      getSessionProjectId: deps.getSessionProjectId,
      getCallerPrincipal: deps.getCallerPrincipal,
      onUntrustedRead: recordUntrustedModuleRead,
      onReady: deps.onKnowledgeReady,
    }),
    () => createSchedulesModule(deps.db, {
      onDue: deps.onScheduleDue,
      getTimeZone: deps.getTimeZone,
      isNonOwnerSession: deps.isNonOwnerSession,
    }),
    () => createWatchersModule(deps.db, { onChanges: deps.onWatcherChanges, onReady: deps.onWatchersReady, pollIntervalMs: 10_000 }),
    () => createTriggersModule(deps.db, deps.onTriggersReady, {
      isNeverRun: deps.isNeverRun,
      ...(deps.onPromptTrigger ? { onPromptTrigger: deps.onPromptTrigger } : {}),
    }),
    () => createCiWatchModule(
      () => new CiWatchService(new GitHubForgeService({ secretResolver: deps.secretResolver }), deps.db),
      { pollIntervalMs: 60_000, onFailure: deps.onCiFailure, onReady: deps.onCiWatchReady },
    ),
    () => createWorkflowsModule(deps.db, deps.workflowStepRunner, { isNonOwnerSession: deps.isNonOwnerSession }),
    () => createBrowserModule(() => new BrowserController(effectiveExposure, fetch, {
      secretResolver: browserSecretResolver,
      secretValuesProvider: deps.getExtraSecrets,
      taintLedger: deps.taintLedger,
      judgmentPort: deps.judgmentPort,
      cardFieldGuard: sharedCardRedactor,
    }), {
      isNonOwnerSession: deps.isNonOwnerSession,
      onReady: (b) => {
        activeBrowser = b;
        deps.onBrowserReady?.(b);
      },
    }),
    () => createSkillsModule(deps.db, {
      secretResolver: deps.secretResolver,
      getExtraSecrets: deps.getExtraSecrets,
      isNonOwnerSession: deps.isNonOwnerSession,
    }),
    () => createTemplatesModule(deps.db),
    () => createHooksModule(deps.db, deps.onHooksReady, {
      isNeverRun: deps.isNeverRun,
      judgmentPort: deps.judgmentPort,
      getExtraSecrets: deps.getExtraSecrets,
      secretStore: deps.secretPort,
    }),
    // Milestone 3 — Personal Ops & Channels
    () => createEmailModule(deps.db, effectiveExposure, undefined, {
      secretResolver: vaultSecretResolver,
      secretStore: deps.secretPort,
      getExtraSecrets: deps.getExtraSecrets,
      env: process.env,
      taintLedger: deps.taintLedger,
      judgmentPort: deps.judgmentPort,
      isNonOwnerSession: deps.isNonOwnerSession,
      pollIntervalMs: deps.emailPollIntervalMs ?? 60_000,
      ...(deps.onEmailTriageNotice ? {
        onTriageNotice: (notice) => {
          void Promise.resolve(deps.onEmailTriageNotice?.(notice)).catch(() => {});
        },
      } : {}),
    }),
    () => createCalendarModule(deps.db, {
      secretResolver: vaultSecretResolver,
      secretStore: deps.secretPort,
      getExtraSecrets: deps.getExtraSecrets,
      exposure: effectiveExposure,
      taintLedger: deps.taintLedger,
      isNonOwnerSession: deps.isNonOwnerSession,
    }),
    () => createVoiceModule(
      () => new VoiceService(fetch, process.env, deps.getExtraSecrets, undefined, undefined, vaultSecretResolver),
    ),
    () => createPaymentsModule(deps.db, {
      isSessionExposed: (sid) => effectiveExposure.isExposed(sid),
      hasAnyExposedSession: () => effectiveExposure.hasAnyExposed(),
      isNonOwnerSession: deps.isNonOwnerSession,
      taintLedger: deps.taintLedger,
      judgmentPort: deps.judgmentPort,
      cardSecrets: deps.secretPort,
      redactor: sharedCardRedactor,
      browserEngine: () => activeBrowser ?? undefined,
      resolveEntryTransport: deps.resolveEntryTransport ?? (() => 'remote-unpaired'),
      getExtraSecrets: deps.getExtraSecrets,
      onReady: (handle) => {
        activePayments = handle;
        deps.onPaymentsReady?.(handle);
      },
    }),
    () => createHomeAssistantModule(
      () => new HomeAssistantClient(fetch, process.env, undefined, {
        exposure: effectiveExposure,
        taintLedger: deps.taintLedger,
        getExtraSecrets: deps.getExtraSecrets,
        secretStore: deps.secretPort,
        db: deps.db,
      }),
      { isNonOwnerSession: deps.isNonOwnerSession },
    ),
    () => createBookmarksModule(deps.db),
    () => createCheckinsModule(deps.db),
    () => createOccasionsModule(deps.db, {
      getOwnerNames: () => activeOwnerProfile?.ownerNames() ?? [],
      exposure: effectiveExposure,
      isSessionExposed: (sid) => effectiveExposure.isExposed(sid),
      isNonOwnerSession: deps.isNonOwnerSession,
      judgmentPort: deps.judgmentPort,
      getExtraSecrets: deps.getExtraSecrets,
      ...(deps.onOccasionDue ? {
        tickerIntervalMs: deps.occasionsTickerIntervalMs ?? 3_600_000,
        onDue: deps.onOccasionDue,
      } : {}),
    }),
    () => createChannelsModule(deps.db, effectiveExposure, undefined, {
      secretResolver: vaultSecretResolver,
      secretStore: deps.secretPort,
      getExtraSecrets: deps.getExtraSecrets,
      onInboundMessage: deps.onChannelInbound,
      onPaymentReplyOffer: async (replyText) => {
        if (!activePayments) return { handled: false };
        const res = await activePayments.windows.offerOwnerReply({ replyText, transport: 'paired-channel' });
        return { handled: res.handled };
      },
      onHealthAlert: async (alert) => {
        if (!activeChannels || alert.notifyChannelId === alert.failedChannelId) return;
        await activeChannels.send(alert.notifyChannelId, alert.message, { skipDlq: true }).catch(() => {});
      },
      onReady: (mgr) => { activeChannels = mgr; },
      ...(deps.onHomeAssistantTurn ? { onHomeAssistantTurn: deps.onHomeAssistantTurn } : {}),
      ...(deps.isHomeAssistantDevicePaired ? { isHomeAssistantDevicePaired: deps.isHomeAssistantDevicePaired } : {}),
      ...(deps.getCallerPrincipal ? { getCallerPrincipal: deps.getCallerPrincipal } : {}),
      taintLedger: deps.taintLedger,
      isNonOwnerSession: deps.isNonOwnerSession,
    }),
    () => createOwnerProfileModule(
      deps.db,
      (store) => {
        activeOwnerProfile = store;
        deps.onOwnerProfileReady?.(store);
      },
      {
        exposure: effectiveExposure,
        isSessionExposed: (sid) => effectiveExposure.isExposed(sid),
        isNonOwnerSession: deps.isNonOwnerSession,
        judgmentPort: deps.judgmentPort,
        getExtraSecrets: deps.getExtraSecrets,
      },
    ),
    // Milestone 4 — Multi-Environment, Remote, Cluster & Extra Forges/Trackers
    () => createTailscaleModule(),
    () => createCloudflareModule(undefined, {
      managerOptions: {
        db: deps.db,
        secretStore: deps.secretPort,
        getExtraSecrets: deps.getExtraSecrets,
        env: process.env,
        connectorOptions: {
          findBinary: () => {
            const found = Bun.which('cloudflared', { PATH: process.env['PATH'] ?? '' });
            return found ? discoverCloudflaredBinary(found) : null;
          },
        },
      },
    }),
    () => createSshModule(deps.db),
    () => createPeerLinksModule(
      deps.db,
      deps.getHostCeiling,
      deps.onPeerLinksReady,
      deps.onDeviceRevoked ? (linkId) => deps.onDeviceRevoked!(linkId, 'peer') : undefined,
    ),
    () => createClusterModule(deps.db, {
      secretStore: deps.secretPort
        ? {
            get: (k) => deps.secretPort!.get(k) ?? null,
            set: (k, v) => { deps.secretPort!.set(k, v); },
            delete: (k) => deps.secretPort!.delete(k),
          }
        : undefined,
      getExtraSecrets: deps.getExtraSecrets,
      onServiceReady: deps.onClusterReady,
    }),
    () => createRemoteAccessModule(
      deps.db,
      undefined,
      deps.onRemoteAccessReady,
      deps.onDeviceRevoked ? (deviceId) => deps.onDeviceRevoked!(deviceId, 'device') : undefined,
      deps.getCallerPrincipal,
      {
        secretStore: deps.secretPort,
        defaultRelayUrl: deps.defaultRelayUrl,
        isRelayedCaller: deps.isRelayedCaller,
        getExtraSecrets: deps.getExtraSecrets,
        getRelayReachabilitySnapshot: deps.getRelayReachabilitySnapshot,
        onRelayCodeRevoked: deps.onRelayCodeRevoked,
        onRelayIdentityRotated: deps.onRelayIdentityRotated,
        resolveWebAuthnPolicy: deps.resolveWebAuthnPolicy,
        isStepUpRequired: deps.isStepUpRequired,
      },
    ),
    () => createGitLabForgeModule(new GitLabForgeService(fetch, secretEnv)),
    () => createForgejoModule(new ForgejoService(fetch, secretEnv)),
    () => createLinearTrackerModule(new LinearTrackerService(fetch, secretEnv)),
    () => createJiraTrackerModule(new JiraTrackerService(fetch, secretEnv)),
    () => createOnePasswordModule(new OnePasswordService(undefined, secretEnv)),
    // Milestone 6 — Work Contracts, Power & Observability
    () => createContractsModule(deps.db, {
      launchAttempt: deps.launchContractAttempt,
      judgmentPort: deps.judgmentPort,
      hasDecisionId: deps.hasDecisionId,
      isNonOwnerSession: deps.isNonOwnerSession,
      getSessionProjectId: deps.getSessionProjectId,
      onReady: deps.onContractsReady,
    }),
    () => createPowerModule(undefined, deps.onPowerReady, {
      managerOptions: {
        ...(deps.powerManagerOptions ?? {}),
        ...(deps.readSetting ? { readConfig: (key) => deps.readSetting!(key) } : {}),
        ...(deps.writeSetting ? { writeConfig: (key, value) => deps.writeSetting!(key, value) } : {}),
        ...(deps.subscribeSetting ? { subscribeConfig: (key, cb) => deps.subscribeSetting!(key, cb) } : {}),
      },
      onBeforeSleep: deps.onPowerBeforeSleep,
      onWake: deps.onPowerWake,
    }),
    () => createObserveModule(
      deps.db,
      {
        getExtraSecrets: deps.getExtraSecrets,
        decisionLog: deps.decisionLog,
        getOtlpAuthHeader: () => deps.secretResolver?.('OTEL_EXPORTER_OTLP_AUTH_HEADER'),
        ...(deps.onVolumeAlert ? { onVolumeAlert: deps.onVolumeAlert } : {}),
      },
      deps.onObserveReady,
    ),
  ];
  return factories.map((create) => ({
    manifest: create().manifest,
    create,
  }));
}
