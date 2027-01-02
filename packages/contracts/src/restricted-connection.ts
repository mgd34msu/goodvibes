/** What the apps show on a connection that may not do everything. */

/** Calls that fill a page of the apps, or do what a larger part of a page is there for. */
export const CALLS_OF_PAGES = [
  'agents.bringIn', 'approval.resolve', 'ci.watch.check', 'ci.watch.list', 'compaction.snapshots', 'contracts.list', 'daemon.status', 'drivers.usage', 'fleet.stop',
  'git.checkpoint.create', 'git.commit', 'kanban.cards.list', 'knowledge.list', 'mcp.servers.list', 'memory.list', 'models.refresh', 'modules.list',
  'observe.otlp.status',
  'plugins.listPanels', 'power.status', 'preview.list', 'providers.list', 'pty.create', 'pty.list', 'schedules.list',
  'secrets.list', 'settings.get', 'share.list', 'stepup.credentials.list', 'support.bundle', 'tailscale.status', 'templates.list', 'triggers.list',
  'usage.history', 'voice.providers', 'watchers.list', 'workflows.list', 'workflows.start',
] as const;
export type PageNeeds = (typeof CALLS_OF_PAGES)[number];

export interface LimitedRights {
  /** A device that was paired without full rights or a sign-in, or an admin of some projects, who answers for the agents there. */
  readonly kind: 'chats' | 'projects';
  /** Of `CALLS_OF_PAGES`. The apps show the pages and parts these are for. */
  readonly may: readonly string[];
}

/** @param rights None for a connection that may do everything. */
export const mayCall = (rights: LimitedRights | undefined, call: PageNeeds): boolean => rights === undefined || rights.may.includes(call);
