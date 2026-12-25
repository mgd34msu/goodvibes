/** The accounts of the outside programs: listing, adding, changing, turning off and removing them. */
import { hostname } from 'node:os';
import { z } from 'zod';
import {
  AccountModelsSchema,
  DriverIdSchema,
  FIRST_ACCOUNT,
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

const AccountSchema = ProgramSchema.extend({ id: z.string().trim().min(1).max(128) });

const ChangeSchema = z.object({
  name: z.string().max(MAX_ACCOUNT_NAME_CHARS * 4).optional(),
  color: z.string().max(16).nullable().optional(),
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
  { programAccounts, harnessProviderService, assertDriverAllowedByManagedPolicy }: DaemonContext,
): void {
  ctx.registerRpc({
    method: 'drivers.accounts.list',
    riskClass: 'read',
    description: 'The accounts of the outside programs with what is set for each. Secrets are only said to be there.',
    inputSchema: z.object({
      /** Try references into a password manager once more. */
      readAgain: z.boolean().optional(),
    }).optional(),
    handler: async (p): Promise<ProgramAccountList> => {
      await programAccounts.readReferences(p?.readAgain === true);
      return { accounts: programAccounts.list(), machine: hostname(), shortening: programAccounts.shortening() };
    },
  });

  ctx.registerRpc({
    method: 'drivers.accounts.add',
    riskClass: 'admin',
    description: 'Add another account of an outside program',
    inputSchema: ProgramSchema.extend({ change: ChangeSchema }),
    handler: async ({ change, ...program }): Promise<ProgramAccountSettings> => {
      assertDriverAllowedByManagedPolicy(program.driverId);
      return programAccounts.add(program, change);
    },
  });

  ctx.registerRpc({
    method: 'drivers.accounts.change',
    riskClass: 'admin',
    description: 'Change some settings of an account of an outside program. They count from the next message on; turning it off stops its conversations.',
    inputSchema: AccountSchema.extend({ change: ChangeSchema }),
    handler: async ({ change, ...account }): Promise<ProgramAccountSettings> => {
      assertDriverAllowedByManagedPolicy(account.driverId);
      return programAccounts.change(account, change);
    },
  });

  ctx.registerRpc({
    method: 'drivers.accounts.remove',
    riskClass: 'admin',
    description: "Remove an account of an outside program with its stored secrets, and stop its conversations. The first account goes back to its defaults. The program's folder stays.",
    inputSchema: AccountSchema.extend({
      /** First sign the program out, so that no valid sign-in stays in its folder. */
      signOut: z.boolean().optional(),
    }),
    handler: async ({ signOut, ...account }): Promise<{ readonly removed: true }> => {
      const { driverId, acpAgentId, id } = account;
      if (signOut && id !== FIRST_ACCOUNT) {
        const { ok, detail } = await harnessProviderService.signOut(driverId, { acpAgentId, profileId: id });
        if (!ok) throw new Error(`The account was not removed, because the sign-out did not succeed. ${detail ?? ''}`.trim());
      }
      await programAccounts.remove(account);
      return { removed: true };
    },
  });
}
