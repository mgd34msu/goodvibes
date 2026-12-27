/** The account of each outside program: what is set for it, changing that, and turning the program off. */
import { hostname } from 'node:os';
import { z } from 'zod';
import {
  AccountModelsSchema,
  DriverIdSchema,
  MAX_ACCOUNT_NAME_CHARS,
  MAX_ACCOUNT_VALUE_CHARS,
  MAX_ACCOUNT_VARIABLES,
  type ModuleContext,
  type ProgramAccountList,
  type ProgramAccountSettings,
} from '@goodvibes/contracts';
import type { DaemonContext } from './daemon-context.ts';

const ProgramSchema = z.object({
  driverId: DriverIdSchema,
  acpAgentId: z.string().trim().min(1).max(64).optional(),
});

const ChangeSchema = z.object({
  name: z.string().max(MAX_ACCOUNT_NAME_CHARS * 4).optional(),
  isOn: z.boolean().optional(),
  project: z.object({ id: z.string().min(1).max(256), isOn: z.boolean().nullable() }).optional(),
  fields: z.record(z.string().max(64), z.string().max(MAX_ACCOUNT_VALUE_CHARS).nullable()).optional(),
  variables: z.array(z.object({
    name: z.string().max(256),
    value: z.string().max(MAX_ACCOUNT_VALUE_CHARS).nullable().optional(),
    isSecret: z.boolean().optional(),
  })).max(MAX_ACCOUNT_VARIABLES * 2).optional(),
  models: AccountModelsSchema.optional(),
});

export function registerProgramAccountRpcs(
  ctx: ModuleContext,
  { programAccounts, sink, assertDriverAllowedByManagedPolicy }: DaemonContext,
): void {
  ctx.registerRpc({
    method: 'drivers.accounts.list',
    riskClass: 'read',
    description: 'The outside programs with what is set for each. Secrets are only said to be there.',
    inputSchema: z.object({
      /** Try references into a password manager once more. */
      readAgain: z.boolean().optional(),
    }).optional(),
    handler: async (p): Promise<ProgramAccountList> => {
      await programAccounts.readReferences(p?.readAgain === true);
      return { accounts: programAccounts.list(), machine: sink.computerName() ?? hostname(), shortening: programAccounts.shortening() };
    },
  });

  ctx.registerRpc({
    method: 'drivers.accounts.change',
    riskClass: 'admin',
    description: 'Change some settings of an outside program. They count from the next message on; turning it off stops its conversations.',
    inputSchema: ProgramSchema.extend({ change: ChangeSchema }),
    handler: async ({ change, ...program }): Promise<ProgramAccountSettings> => {
      assertDriverAllowedByManagedPolicy(program.driverId);
      return programAccounts.change(program, change);
    },
  });

  ctx.registerRpc({
    method: 'drivers.accounts.reset',
    riskClass: 'admin',
    description: "Take back everything that was set for an outside program, with its stored secrets. The program's folder and its sign-in stay.",
    inputSchema: ProgramSchema,
    handler: async (program): Promise<{ readonly reset: true }> => {
      programAccounts.reset(program);
      return { reset: true };
    },
  });
}
