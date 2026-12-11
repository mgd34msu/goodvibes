import type { Database } from 'bun:sqlite';
import type { PermissionMode } from '@goodvibes/contracts';
import type { ExposureTracker } from '@goodvibes/policy-jev';
import { createForgejoModule } from '@goodvibes/forge-forgejo';
import { createGitLabForgeModule } from '@goodvibes/forge-gitlab';
import { createBookmarksModule } from '@goodvibes/mod-bookmarks';
import { BrowserController, createBrowserModule } from '@goodvibes/mod-browser';
import { createCalendarModule } from '@goodvibes/mod-calendar';
import { createChannelsModule } from '@goodvibes/mod-channels';
import { createCheckinsModule } from '@goodvibes/mod-checkins';
import { createCiWatchModule } from '@goodvibes/mod-ci-watch';
import { createCloudflareModule } from '@goodvibes/mod-cloudflare';
import { createClusterModule } from '@goodvibes/mod-cluster';
import { createContractsModule } from '@goodvibes/mod-contracts';
import { createEmailModule } from '@goodvibes/mod-email';
import { createHomeAssistantModule } from '@goodvibes/mod-homeassistant';
import { createHooksModule } from '@goodvibes/mod-hooks';
import { createKnowledgeModule } from '@goodvibes/mod-knowledge';
import { createMemoryModule } from '@goodvibes/mod-memory';
import { createObserveModule } from '@goodvibes/mod-observe';
import { createOccasionsModule } from '@goodvibes/mod-occasions';
import { createOwnerProfileModule } from '@goodvibes/mod-owner-profile';
import { createPaymentsModule } from '@goodvibes/mod-payments';
import { createPeerLinksModule } from '@goodvibes/mod-peer-links';
import { createPowerModule } from '@goodvibes/mod-power';
import { createRemoteAccessModule } from '@goodvibes/mod-remote-access';
import { createSchedulesModule, type ScheduleRecord } from '@goodvibes/mod-schedules';
import { createSkillsModule } from '@goodvibes/mod-skills';
import { createSshModule } from '@goodvibes/mod-ssh';
import { createTailscaleModule } from '@goodvibes/mod-tailscale';
import { createTemplatesModule } from '@goodvibes/mod-templates';
import { createTriggersModule } from '@goodvibes/mod-triggers';
import { createVoiceModule } from '@goodvibes/mod-voice';
import { createWatchersModule } from '@goodvibes/mod-watchers';
import { createWorkflowsModule } from '@goodvibes/mod-workflows';
import { createOnePasswordModule } from '@goodvibes/secrets-1password';
import { createJiraTrackerModule } from '@goodvibes/tracker-jira';
import { createLinearTrackerModule } from '@goodvibes/tracker-linear';
import type { OptInModuleEntry } from './server.ts';

/**
 * Default catalog of opt-in modules that operators can enable/disable live
 * via `modules.setEnabled` in WebUI, Desktop, or CLI.
 * Every factory is strictly lazy so disabled modules create no SQLite tables
 * or in-memory state, and re-enabling yields a clean instance.
 */
export function createDefaultOptInCatalog(deps: {
  readonly db: Database;
  readonly exposure: ExposureTracker;
  readonly getHostCeiling?: () => PermissionMode;
  readonly getExtraSecrets?: () => readonly string[];
  readonly onScheduleDue?: (schedule: ScheduleRecord) => Promise<void> | void;
}): OptInModuleEntry[] {
  const factories = [
    // Milestone 2 — Intelligence, Browser & Automation
    () => createMemoryModule(deps.db),
    () => createKnowledgeModule(deps.db),
    () => createSchedulesModule(deps.db, { onDue: deps.onScheduleDue }),
    () => createWatchersModule(deps.db),
    () => createTriggersModule(deps.db),
    () => createCiWatchModule(),
    () => createWorkflowsModule(deps.db),
    () => createBrowserModule(new BrowserController(deps.exposure)),
    () => createSkillsModule(deps.db),
    () => createTemplatesModule(deps.db),
    () => createHooksModule(),
    // Milestone 3 — Personal Ops & Channels
    () => createEmailModule(deps.db, deps.exposure),
    () => createCalendarModule(deps.db),
    () => createVoiceModule(),
    () => createPaymentsModule(deps.db),
    () => createHomeAssistantModule(),
    () => createBookmarksModule(deps.db),
    () => createCheckinsModule(deps.db),
    () => createOccasionsModule(deps.db),
    () => createChannelsModule(deps.db, deps.exposure),
    () => createOwnerProfileModule(deps.db),
    // Milestone 4 — Multi-Environment, Remote, Cluster & Extra Forges/Trackers
    () => createTailscaleModule(),
    () => createCloudflareModule(),
    () => createSshModule(deps.db),
    () => createPeerLinksModule(deps.db, deps.getHostCeiling),
    () => createClusterModule(deps.db),
    () => createRemoteAccessModule(deps.db),
    () => createGitLabForgeModule(),
    () => createForgejoModule(),
    () => createLinearTrackerModule(),
    () => createJiraTrackerModule(),
    () => createOnePasswordModule(),
    // Milestone 6 — Work Contracts, Power & Observability
    () => createContractsModule(deps.db),
    () => createPowerModule(),
    () => createObserveModule(deps.db, deps.getExtraSecrets),
  ];
  return factories.map((create) => ({
    manifest: create().manifest,
    create,
  }));
}
