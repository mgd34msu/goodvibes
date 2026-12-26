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
  'hooks',
  /** Also what was looked through, and what waits for a decision. */
  'memory',
  'knowledge',
  'skills',
  'templates',
  'bookmarks',
  'checkins',
  'owner',
  /** Cards, addresses and limits for shops. The purchases have an event of their own. */
  'payments',
  /** The user's machines in a group, which of them are linked, and whether this one can be reached. */
  'machines',
  /** Those that are paired: one is added, gets another name, or is removed. */
  'devices',
  /** Those of the providers, and why one of these could not be read. */
  'models',
] as const;

export const ChangingListSchema = z.enum(CHANGING_LISTS);
export type ChangingList = z.infer<typeof ChangingListSchema>;
