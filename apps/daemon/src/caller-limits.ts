/** Who makes a call, as that goes along to the machine that does it. There they may do what they may do here. */
import { GuestAccessRoleSchema, PermissionModeSchema, UserWorkspaceRoleSchema } from '@goodvibes/contracts';
import { z } from 'zod';
import { requestPrincipalStorage } from './auth-principals.ts';
import { isRestrictedDevicePrincipal } from './principal-isolation.ts';

const id = z.string().min(1);

export const LimitedCallerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('device'), deviceId: id, scopes: z.array(z.string()), peerCeiling: PermissionModeSchema.optional(), sessionId: id.optional() }),
  z.object({ kind: z.literal('guest'), shareId: id, role: GuestAccessRoleSchema, sessionId: id, roomId: id.optional(), workspaceId: id.optional() }),
  z.object({
    kind: z.literal('user'),
    userId: id,
    role: UserWorkspaceRoleSchema,
    workspaceIds: z.array(z.string()).optional(),
    authSource: z.enum(['oidc', 'cloudflare-jwt']),
    sessionId: id.optional(),
  }),
]);
export type LimitedCaller = z.infer<typeof LimitedCallerSchema>;

/** Undefined for those with all rights, and for GoodVibes itself. */
export function limitedCaller(): LimitedCaller | undefined {
  const caller = requestPrincipalStorage.getStore();
  return isRestrictedDevicePrincipal(caller) ? LimitedCallerSchema.parse(caller) : undefined;
}

export const asCaller = <T>(caller: LimitedCaller | undefined, work: () => T): T => (caller ? requestPrincipalStorage.run(caller, work) : work());
