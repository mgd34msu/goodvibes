/**
 * Keys that GoodVibes used at Cloudflare until it got another one, and that could not be deleted then. Only the login that
 * a key was made with can delete it, and to every other one Cloudflare says that there is no such key. So its value is kept
 * here: as long as Cloudflare takes that, the key is still there.
 */
import { type EarlierKey, isEarlierKey } from './pending-resources.ts';
import type { CloudflareApiClient } from './client.ts';
import { CLOUDFLARE_EARLIER_KEY_PREFIX } from './constants.ts';
import { saidBy } from './idempotent-create.ts';
import { createClientForToken, type CloudflareManagerRuntimeContext } from './manager-token-ops.ts';
import { CloudflareControlPlaneError } from './types.ts';

/** What Cloudflare answers about a key it doesn't know, or that this login has no say in. */
const NOT_THEIRS = new Set([400, 401, 403, 404]);
const isRefusal = (err: unknown): boolean => err instanceof CloudflareControlPlaneError && NOT_THEIRS.has(err.status);

export const earlierKeys = ({ state }: CloudflareManagerRuntimeContext): readonly EarlierKey[] => state.readBegun().filter(isEarlierKey);

export const valueNameOf = (earlierId: string): string => `${CLOUDFLARE_EARLIER_KEY_PREFIX}${earlierId}`;

export async function isStillThere(ctx: CloudflareManagerRuntimeContext, value: string): Promise<boolean> {
  try {
    await (await createClientForToken(ctx, value)).client.verifyToken();
    return true;
  } catch (err) {
    return !isRefusal(err);
  }
}

/** Deletes one, or says why it stays. `value` is that of a key that was in use until now. */
export async function deleteEarlierKey(
  ctx: CloudflareManagerRuntimeContext,
  { accountId, earlierId, name }: EarlierKey,
  { client, value, errorText }: {
    readonly client: CloudflareApiClient;
    readonly value?: string | undefined;
    readonly errorText: (err: unknown) => string | Promise<string>;
  },
): Promise<{ readonly status: 'ok' | 'warning'; readonly message: string; readonly isDeleted: boolean }> {
  const valueName = valueNameOf(earlierId);
  const forget = async (): Promise<void> => {
    ctx.state.begunIn(accountId).dropEarlierKey(earlierId);
    await ctx.operationalTokens.deleteSecret(valueName);
  };
  try {
    await client.revokeUserToken(earlierId);
    await forget();
    return { status: 'ok', message: `The earlier key of GoodVibes "${name}" is deleted at Cloudflare.`, isDeleted: true };
  } catch (err) {
    const known = value ?? await ctx.operationalTokens.readSecret(valueName);
    if (known ? !await isStillThere(ctx, known) : isRefusal(err)) {
      await forget();
      return known
        ? { status: 'ok', message: `The earlier key of GoodVibes "${name}" was no longer at Cloudflare.`, isDeleted: false }
        : {
          status: 'warning',
          message: `The earlier key of GoodVibes "${name}" is not among those that can be deleted here. If it is still at Cloudflare, delete it there under My Profile, API Tokens.`,
          isDeleted: false,
        };
    }
    if (value) await ctx.operationalTokens.storeSecret(value, valueName);
    return {
      status: 'warning',
      message: isRefusal(err)
        ? `The earlier key of GoodVibes "${name}" still works at Cloudflare, and GoodVibes is not allowed to delete it. Delete it there under My Profile, API Tokens, with the login it was made with.`
        : `The earlier key of GoodVibes "${name}" could not be deleted at Cloudflare: ${saidBy(new Error(await errorText(err)))}. GoodVibes tries it again when it gets another key, or when you switch this off and delete everything.`,
      isDeleted: false,
    };
  }
}
