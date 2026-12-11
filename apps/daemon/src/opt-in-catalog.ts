import type { Database } from 'bun:sqlite';
import type { ExposureTracker } from '@goodvibes/policy-jev';
import { BrowserController, createBrowserModule } from '@goodvibes/mod-browser';
import { createCiWatchModule } from '@goodvibes/mod-ci-watch';
import { createHooksModule } from '@goodvibes/mod-hooks';
import { createKnowledgeModule } from '@goodvibes/mod-knowledge';
import { createMemoryModule } from '@goodvibes/mod-memory';
import { createSchedulesModule } from '@goodvibes/mod-schedules';
import { createSkillsModule } from '@goodvibes/mod-skills';
import { createTemplatesModule } from '@goodvibes/mod-templates';
import { createTriggersModule } from '@goodvibes/mod-triggers';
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
  ];
  return factories.map((create) => ({
    manifest: create().manifest,
    create,
  }));
}
