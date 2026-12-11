import type { Database } from 'bun:sqlite';
import type { ExposureTracker } from '@goodvibes/policy-jev';
import { createBookmarksModule } from '@goodvibes/mod-bookmarks';
import { BrowserController, createBrowserModule } from '@goodvibes/mod-browser';
import { createCalendarModule } from '@goodvibes/mod-calendar';
import { createChannelsModule } from '@goodvibes/mod-channels';
import { createCheckinsModule } from '@goodvibes/mod-checkins';
import { createCiWatchModule } from '@goodvibes/mod-ci-watch';
import { createEmailModule } from '@goodvibes/mod-email';
import { createHomeAssistantModule } from '@goodvibes/mod-homeassistant';
import { createHooksModule } from '@goodvibes/mod-hooks';
import { createKnowledgeModule } from '@goodvibes/mod-knowledge';
import { createMemoryModule } from '@goodvibes/mod-memory';
import { createOccasionsModule } from '@goodvibes/mod-occasions';
import { createOwnerProfileModule } from '@goodvibes/mod-owner-profile';
import { createPaymentsModule } from '@goodvibes/mod-payments';
import { createSchedulesModule } from '@goodvibes/mod-schedules';
import { createSkillsModule } from '@goodvibes/mod-skills';
import { createTemplatesModule } from '@goodvibes/mod-templates';
import { createTriggersModule } from '@goodvibes/mod-triggers';
import { createVoiceModule } from '@goodvibes/mod-voice';
import { createWatchersModule } from '@goodvibes/mod-watchers';
import { createWorkflowsModule } from '@goodvibes/mod-workflows';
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
}): OptInModuleEntry[] {
  const factories = [
    // Milestone 2 — Intelligence, Browser & Automation
    () => createMemoryModule(deps.db),
    () => createKnowledgeModule(deps.db),
    () => createSchedulesModule(deps.db),
    () => createWatchersModule(),
    () => createTriggersModule(deps.db),
    () => createCiWatchModule(),
    () => createWorkflowsModule(),
    () => createBrowserModule(new BrowserController(deps.exposure)),
    () => createSkillsModule(),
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
  ];
  return factories.map((create) => ({
    manifest: create().manifest,
    create,
  }));
}
