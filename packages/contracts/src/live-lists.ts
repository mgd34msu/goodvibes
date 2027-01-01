import { z } from 'zod';

/**
 * The lists of the modules whose changes the open screens are told of. They can come from this screen, another device,
 * the agent, the command line, or the module itself.
 */
export const CHANGING_LISTS = [
  'workflows',
  /** A run of a workflow began or ended, or one of its steps did. */
  'workflowRuns',
  /** Also the commands for triggers. */
  'triggers',
  'watchers',
  'schedules',
  'hooks',
  /** Also what was looked through, and what waits for a decision. */
  'memory',
  'knowledge',
  'skills',
  'templates',
  'bookmarks',
  'checkins',
  /** What `assistant.state` answers, and the list of the assistant. */
  'assistant',
  'owner',
  /** Cards, addresses and limits for shops. The purchases have an event of their own. */
  'payments',
  /** The user's machines in a group, which of them are linked, and whether this one can be reached. */
  'machines',
  /** Other computers with GoodVibes that chats can move to: one is linked, or a link is ended. */
  'linkedComputers',
  /** Those that are paired: one is added, gets another name, or is removed. */
  'devices',
  /** One is made or removed, or ends with its device. Also when they are asked for. */
  'passkeys',
  /** The one this computer is reached through: which it is, how that stands, and the codes for it. */
  'relay',
  /** The keys other programs reach GoodVibes with: one is made, gets another in its place, or is ended. */
  'accessKeys',
  /** The addresses of the user's own web server that GoodVibes may be opened at. */
  'allowedOrigins',
  /** Also the keys they have shown. The commands on them have an event of their own. */
  'sshHosts',
  /** The names of the stored keys and passwords. Another value under the same name is no change. */
  'savedKeys',
  /** Also how each one stands: it starts, ends, comes back, or is signed in to. */
  'mcpServers',
  /** Those of the providers, and why one of these could not be read. */
  'models',
  /** Also those that were chosen last. */
  'pinnedModels',
  /** Those the user has chosen for agents. */
  'agentModels',
  /** What someone staged, committed or took back in one of the apps, and the worktrees they made or removed there. */
  'git',
  /** The pages that agents have open in the browser, and whether the user has it or an agent asks them to. */
  'browser',
  /** The user's shells: one is opened, ends, or is closed. */
  'terminals',
  /** What a restart cut off, and what failed at every try: something is added, done again, or left as it is. */
  'undelivered',
  /** Whether the computer is kept awake and by what, how that is set, and when it slept. */
  'power',
  /** What speaks and hears: the speech servers of the user's own, how each one stands, and what was chosen for each part. */
  'speech',
  /** The modules: one was switched on or off, by whichever app. Whatever a screen shows of it is read again. */
  'modules',
  /** Whether the decision model that is set answers, and so how Medium and High act. */
  'decisionModel',
  /** What Diagnostics shows of the service: an error came that it was not ready for. */
  'diagnostics',
] as const;

export const ChangingListSchema = z.enum(CHANGING_LISTS);
export type ChangingList = z.infer<typeof ChangingListSchema>;
