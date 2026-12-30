/** What the programs have used over time, and what the user says their models cost. */
import { z } from 'zod';
import type { ModuleContext } from '@goodvibes/contracts';
import type { DaemonContext } from './daemon-context.ts';
import { OwnPriceSchema } from './usage-history.ts';

const DAY_MS = 24 * 60 * 60_000;
const MAX_DAYS = 400;
const MAX_DAYS_BY_HOUR = 8;

function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

const ActivityInput = z.object({
  timeZone: z.string().min(1).max(64).refine(isTimeZone, 'This time zone is not known here'),
  /** Go through the programs' records once more. */
  read: z.boolean().optional(),
  /** The mark of the answer the client has already. */
  known: z.string().max(64).optional(),
});

const HistoryInput = ActivityInput.extend({
  from: z.number().int().min(0),
  to: z.number().int().min(0),
  by: z.enum(['hour', 'day']),
}).refine(
  ({ from, to, by }) => from < to && to - from <= (by === 'hour' ? MAX_DAYS_BY_HOUR : MAX_DAYS) * DAY_MS,
  'This period is empty or too long',
);

const ModelName = z.string().trim().min(1).max(256);

export function registerUsageRpcs(ctx: ModuleContext, { usageHistory }: DaemonContext): void {
  ctx.registerRpc({
    method: 'usage.history',
    riskClass: 'read',
    description: 'Tokens and cost of every program over time, by day or hour, model, project and conversation',
    inputSchema: HistoryInput,
    handler: async ({ read, known, ...request }) => usageHistory.history(request, { read, known }),
  });

  ctx.registerRpc({
    method: 'usage.activity',
    riskClass: 'read',
    description: 'Tokens of every program on every day since the first record, the longest reply, and the thinking levels, skills and plugins used',
    inputSchema: ActivityInput,
    handler: async ({ timeZone, read, known }) => usageHistory.activity(timeZone, { read, known }),
  });

  ctx.registerRpc({
    method: 'usage.conversation',
    riskClass: 'read',
    description: 'What one conversation has used since it began',
    inputSchema: z.object({ sessionId: z.string().min(1).max(256) }),
    handler: async ({ sessionId }) => usageHistory.conversation(sessionId),
  });

  ctx.registerRpc({
    method: 'usage.prices',
    riskClass: 'read',
    description: 'The models in the usage history, their prices in the downloaded list and those the user has given',
    inputSchema: z.object({}).optional(),
    handler: async () => usageHistory.listPrices(),
  });

  ctx.registerRpc({
    method: 'usage.setPrice',
    riskClass: 'write',
    description: 'Say what a model costs, or that it costs the same as another one; without either, the downloaded list counts again',
    inputSchema: z.union([OwnPriceSchema, z.object({ model: ModelName }).strict()]),
    handler: async (price) => usageHistory.setPrice(price.model, 'rates' in price || 'sameAs' in price ? price : undefined),
  });

  ctx.registerRpc({
    method: 'usage.countModel',
    riskClass: 'write',
    description: 'Leave a model out of all figures of the usage history, or count it again',
    inputSchema: z.object({ model: ModelName, isCounted: z.boolean() }),
    handler: async ({ model, isCounted }) => ({ leftOutModels: usageHistory.countModel(model, isCounted) }),
  });
}
