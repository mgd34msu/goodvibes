/**
 * The pairs of keys that browsers were asked with whether they take notifications. A browser takes them from whoever has
 * that pair: this machine's own, or the one of another machine of the group that the device was paired with.
 */
import { z } from 'zod';
import type { RelaySecretStorePort } from './relay-crypto.ts';

export const GROUP_VAPID_PAIRS_KEY = 'push.vapid.group';

export const VapidPairSchema = z.object({
  publicKeyBase64Url: z.string().min(1),
  publicKeyPem: z.string().min(1),
  privateKeyPem: z.string().min(1),
});
export type VapidPair = Readonly<z.infer<typeof VapidPairSchema>>;

const KeptSchema = z.record(z.string(), VapidPairSchema);

export class VapidPairs {
  private ofOthers: Readonly<Record<string, VapidPair>> | undefined;

  constructor(private readonly secrets: RelaySecretStorePort | undefined, private readonly own: () => VapidPair) {}

  /** The pair with this public key, or this machine's own without one. Undefined when it isn't here. */
  madeWith(publicKey: string | null): VapidPair | undefined {
    const own = this.own();
    return publicKey === null || publicKey === own.publicKeyBase64Url ? own : this.others()[publicKey];
  }

  /** Keeps the pair of another machine, and gives what is noted with an address that was made with it: nothing for the own one. */
  keep(pair: VapidPair): string | null {
    const publicKey = pair.publicKeyBase64Url;
    if (publicKey === this.own().publicKeyBase64Url) return null;
    const known = this.others();
    if (known[publicKey]?.privateKeyPem !== pair.privateKeyPem) {
      const all = { ...known, [publicKey]: pair };
      this.secrets?.set(GROUP_VAPID_PAIRS_KEY, JSON.stringify(all));
      this.ofOthers = all;
    }
    return publicKey;
  }

  private others(): Readonly<Record<string, VapidPair>> {
    if (this.ofOthers) return this.ofOthers;
    const kept = this.secrets?.get(GROUP_VAPID_PAIRS_KEY);
    return (this.ofOthers = kept === undefined ? {} : KeptSchema.parse(JSON.parse(kept)));
  }
}
