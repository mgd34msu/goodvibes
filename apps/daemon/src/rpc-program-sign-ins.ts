/** Signing in to the outside programs. */
import { z } from 'zod';
import {
  DriverIdSchema,
  MAX_SIGN_IN_ANSWER_CHARS,
  MAX_SIGN_IN_FIELDS,
  type DriverId,
  type ModuleContext,
  type ProgramAccountStatus,
  type ProgramSignIn,
} from '@goodvibes/contracts';
import type { ProgramAccount } from '@goodvibes/driver-core';
import { redactLocalText } from '@goodvibes/redaction';
import { requestPrincipalStorage } from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import { toPrincipalKey } from './principal-isolation.ts';
import { programProfileId } from './turn-driver.ts';

const AccountSchema = z.object({
  driverId: DriverIdSchema,
  acpAgentId: z.string().trim().min(1).max(64).optional(),
  profileId: z.string().trim().min(1).max(128).optional(),
});

const SignInIdSchema = z.object({ id: z.string().min(1).max(128) });

const AnswerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), text: z.string().trim().min(1).max(MAX_SIGN_IN_ANSWER_CHARS) }),
  z.object({
    kind: z.literal('form'),
    values: z.record(z.string().max(256), z.string().max(MAX_SIGN_IN_ANSWER_CHARS))
      .refine((values) => Object.keys(values).length <= MAX_SIGN_IN_FIELDS, 'Too many fields'),
  }),
  z.object({ kind: z.literal('consent'), agrees: z.boolean() }),
]);

/** Links and codes go to the device that started the sign-in and to no other. */
function askingDevice(): string {
  const principal = requestPrincipalStorage.getStore();
  return principal ? toPrincipalKey(principal) : 'owner';
}

export function registerProgramSignInRpcs(ctx: ModuleContext, daemon: DaemonContext): void {
  const { sink, harnessProviderService, assertDriverAllowedByManagedPolicy } = daemon;

  const accountOf = (asked: { readonly driverId: DriverId } & ProgramAccount): ProgramAccount => {
    assertDriverAllowedByManagedPolicy(asked.driverId);
    return { acpAgentId: asked.acpAgentId, profileId: asked.profileId ?? programProfileId(sink, asked.driverId) };
  };

  const shown = (signIn: ProgramSignIn): ProgramSignIn =>
    signIn.error ? { ...signIn, error: redactLocalText(signIn.error, daemon.secretValuesProvider()) } : signIn;

  ctx.registerRpc({
    method: 'drivers.auth.status',
    riskClass: 'read',
    description: 'Whether an outside program is signed in, with which account, how it can be signed in, and the sign-in that runs for it',
    inputSchema: AccountSchema,
    handler: async (p): Promise<ProgramAccountStatus> => {
      const status = await harnessProviderService.accountStatus(p.driverId, accountOf(p), askingDevice());
      return status.signIn ? { ...status, signIn: shown(status.signIn) } : status;
    },
  });

  ctx.registerRpc({
    method: 'drivers.auth.start',
    riskClass: 'admin',
    description: "Start signing in to an outside program. The running conversations of its account end first.",
    inputSchema: AccountSchema.extend({
      method: z.string().min(1).max(128).optional(),
      /** The user is not at the machine GoodVibes runs on. */
      remote: z.boolean().optional(),
    }),
    handler: async (p): Promise<ProgramSignIn> => shown(await harnessProviderService.startSignIn(p.driverId, {
      ...accountOf(p),
      method: p.method,
      remote: p.remote,
      device: askingDevice(),
    })),
  });

  ctx.registerRpc({
    method: 'drivers.auth.flow',
    riskClass: 'admin',
    description: 'How far a sign-in to an outside program is, and what the user has to do now',
    inputSchema: SignInIdSchema,
    handler: async (p) => {
      const signIn = harnessProviderService.signIns.find(p.id, askingDevice());
      return { signIn: signIn ? shown(signIn) : null };
    },
  });

  ctx.registerRpc({
    method: 'drivers.auth.answer',
    riskClass: 'admin',
    description: "Hand on what the user pasted, filled in or agreed to in a sign-in to an outside program",
    inputSchema: SignInIdSchema.extend({ answer: AnswerSchema }),
    handler: async (p): Promise<ProgramSignIn> =>
      shown(await harnessProviderService.signIns.answer(p.id, p.answer, askingDevice())),
  });

  ctx.registerRpc({
    method: 'drivers.auth.cancel',
    riskClass: 'admin',
    description: 'Stop a sign-in to an outside program',
    inputSchema: SignInIdSchema,
    handler: async (p) => ({ cancelled: await harnessProviderService.signIns.cancel(p.id, askingDevice()) }),
  });

  ctx.registerRpc({
    method: 'drivers.auth.logout',
    riskClass: 'admin',
    description: 'Sign out of an outside program. The running conversations of its account end first.',
    inputSchema: AccountSchema,
    handler: async (p) => {
      const result = await harnessProviderService.signOut(p.driverId, accountOf(p));
      if (!result.ok) throw new Error(result.detail ?? 'The sign-out did not succeed.');
      return { signedOut: true };
    },
  });
}
