import type { Database } from 'bun:sqlite';
import type { PermissionMode } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { GitHubForgeService } from '@goodvibes/forge-github';
import { createForgejoModule, ForgejoService } from '@goodvibes/forge-forgejo';
import { createGitLabForgeModule, GitLabForgeService } from '@goodvibes/forge-gitlab';
import { createBookmarksModule } from '@goodvibes/mod-bookmarks';
import { BrowserController, createBrowserModule } from '@goodvibes/mod-browser';
import { createCalendarModule } from '@goodvibes/mod-calendar';
import { createChannelsModule } from '@goodvibes/mod-channels';
import { createCheckinsModule } from '@goodvibes/mod-checkins';
import { CiWatchService, createCiWatchModule } from '@goodvibes/mod-ci-watch';
import { CloudflareService, createCloudflareModule } from '@goodvibes/mod-cloudflare';
import { createClusterModule } from '@goodvibes/mod-cluster';
import { createContractsModule, type ContractRunLauncherFn } from '@goodvibes/mod-contracts';
import { createEmailModule } from '@goodvibes/mod-email';
import { createHomeAssistantModule, HomeAssistantClient } from '@goodvibes/mod-homeassistant';
import { createHooksModule, type HookChainEngine } from '@goodvibes/mod-hooks';
import { createKnowledgeModule } from '@goodvibes/mod-knowledge';
import { createMemoryModule } from '@goodvibes/mod-memory';
import { createObserveModule, type ObserveService } from '@goodvibes/mod-observe';
import { createOccasionsModule } from '@goodvibes/mod-occasions';
import { createOwnerProfileModule, type OwnerProfileStore } from '@goodvibes/mod-owner-profile';
import { createPaymentsModule } from '@goodvibes/mod-payments';
import { createPeerLinksModule, type PeerLinkStore } from '@goodvibes/mod-peer-links';
import { createPowerModule, type PowerManager } from '@goodvibes/mod-power';
import { createRemoteAccessModule, type RemoteAccessService } from '@goodvibes/mod-remote-access';
import { createSchedulesModule, type ScheduleRecord } from '@goodvibes/mod-schedules';
import { createSkillsModule } from '@goodvibes/mod-skills';
import { createSshModule } from '@goodvibes/mod-ssh';
import { createTailscaleModule } from '@goodvibes/mod-tailscale';
import { createTemplatesModule } from '@goodvibes/mod-templates';
import { createTriggersModule, type TriggerEngine } from '@goodvibes/mod-triggers';
import { createVoiceModule, VoiceService } from '@goodvibes/mod-voice';
import { createWatchersModule, type WatcherChange } from '@goodvibes/mod-watchers';
import { createWorkflowsModule, type WorkflowStepRunner } from '@goodvibes/mod-workflows';
import { createOnePasswordModule, OnePasswordService } from '@goodvibes/secrets-1password';
import { createJiraTrackerModule, JiraTrackerService } from '@goodvibes/tracker-jira';
import { createLinearTrackerModule, LinearTrackerService } from '@goodvibes/tracker-linear';
import type { OptInModuleEntry } from './server.ts';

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
  readonly exposure: ExposureTracker;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
  readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  readonly getHostCeiling?: (() => PermissionMode) | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  readonly onScheduleDue?: ((schedule: ScheduleRecord) => Promise<void> | void) | undefined;
  readonly getTimeZone?: (() => string | undefined) | undefined;
  readonly onWatcherChanges?: ((changes: readonly WatcherChange[]) => Promise<void> | void) | undefined;
  readonly launchContractAttempt?: ContractRunLauncherFn | undefined;
  readonly workflowStepRunner?: WorkflowStepRunner | undefined;
  readonly onHooksReady?: ((engine: HookChainEngine | null) => void) | undefined;
  readonly onObserveReady?: ((svc: ObserveService | null) => void) | undefined;
  readonly onRemoteAccessReady?: ((svc: RemoteAccessService | null) => void) | undefined;
  readonly onPeerLinksReady?: ((store: PeerLinkStore | null) => void) | undefined;
  readonly onDeviceRevoked?: ((deviceId: string) => void) | undefined;
  readonly onTriggersReady?: ((engine: TriggerEngine | null) => void) | undefined;
  readonly onOwnerProfileReady?: ((store: OwnerProfileStore | null) => void) | undefined;
  readonly onPowerReady?: ((mgr: PowerManager | null) => void) | undefined;
  readonly onCiFailure?: ((target: { readonly id: string; readonly owner: string; readonly repo: string; readonly ref: string; readonly failingChecks: readonly string[] }) => Promise<void> | void) | undefined;
  readonly onChannelInbound?: ((msg: { readonly channelId: string; readonly sender: string; readonly content: string; readonly sessionId?: string | undefined }) => Promise<void> | void) | undefined;
  readonly isNeverRun?: ((command: string, workspaceRoot?: string) => string | undefined) | undefined;
}): OptInModuleEntry[] {
  const secretEnv = createSecretBackedEnv(deps.secretResolver);
  const factories = [
    // Milestone 2 — Intelligence, Browser & Automation
    () => createMemoryModule(deps.db, { judgmentPort: deps.judgmentPort }),
    () => createKnowledgeModule(deps.db, { judgmentPort: deps.judgmentPort }),
    () => createSchedulesModule(deps.db, { onDue: deps.onScheduleDue, getTimeZone: deps.getTimeZone }),
    () => createWatchersModule(deps.db, { onChanges: deps.onWatcherChanges, pollIntervalMs: 10_000 }),
    () => createTriggersModule(deps.db, deps.onTriggersReady),
    () => createCiWatchModule(
      () => new CiWatchService(new GitHubForgeService({ secretResolver: deps.secretResolver }), deps.db),
      { pollIntervalMs: 60_000, onFailure: deps.onCiFailure },
    ),
    () => createWorkflowsModule(deps.db, deps.workflowStepRunner),
    () => createBrowserModule(() => new BrowserController(deps.exposure, fetch, {
      secretResolver: deps.secretResolver,
      secretValuesProvider: deps.getExtraSecrets,
      taintLedger: deps.taintLedger,
      judgmentPort: deps.judgmentPort,
    })),
    () => createSkillsModule(deps.db),
    () => createTemplatesModule(deps.db),
    () => createHooksModule(deps.db, deps.onHooksReady, { isNeverRun: deps.isNeverRun }),
    // Milestone 3 — Personal Ops & Channels
    () => createEmailModule(deps.db, deps.exposure, undefined, { secretResolver: deps.secretResolver, env: secretEnv, taintLedger: deps.taintLedger }),
    () => createCalendarModule(deps.db, { secretResolver: deps.secretResolver }),
    () => createVoiceModule(new VoiceService(fetch, secretEnv)),
    () => createPaymentsModule(deps.db, {
      isSessionExposed: (sid) => deps.exposure.isExposed(sid),
      hasAnyExposedSession: () => deps.exposure.hasAnyExposed(),
      judgmentPort: deps.judgmentPort,
    }),
    () => createHomeAssistantModule(new HomeAssistantClient(fetch, secretEnv)),
    () => createBookmarksModule(deps.db),
    () => createCheckinsModule(deps.db),
    () => createOccasionsModule(deps.db),
    () => createChannelsModule(deps.db, deps.exposure, undefined, {
      secretResolver: deps.secretResolver,
      onInboundMessage: deps.onChannelInbound,
      taintLedger: deps.taintLedger,
    }),
    () => createOwnerProfileModule(deps.db, deps.onOwnerProfileReady),
    // Milestone 4 — Multi-Environment, Remote, Cluster & Extra Forges/Trackers
    () => createTailscaleModule(),
    () => createCloudflareModule(new CloudflareService(fetch, secretEnv)),
    () => createSshModule(deps.db),
    () => createPeerLinksModule(deps.db, deps.getHostCeiling, deps.onPeerLinksReady, deps.onDeviceRevoked),
    () => createClusterModule(deps.db),
    () => createRemoteAccessModule(deps.db, undefined, deps.onRemoteAccessReady, deps.onDeviceRevoked),
    () => createGitLabForgeModule(new GitLabForgeService(fetch, secretEnv)),
    () => createForgejoModule(new ForgejoService(fetch, secretEnv)),
    () => createLinearTrackerModule(new LinearTrackerService(fetch, secretEnv)),
    () => createJiraTrackerModule(new JiraTrackerService(fetch, secretEnv)),
    () => createOnePasswordModule(new OnePasswordService(undefined, secretEnv)),
    // Milestone 6 — Work Contracts, Power & Observability
    () => createContractsModule(deps.db, { launchAttempt: deps.launchContractAttempt, judgmentPort: deps.judgmentPort }),
    () => createPowerModule(undefined, deps.onPowerReady),
    () => createObserveModule(deps.db, deps.getExtraSecrets, deps.onObserveReady),
  ];
  return factories.map((create) => ({
    manifest: create().manifest,
    create,
  }));
}
