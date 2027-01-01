import type { CloudflareApiClient } from './client.ts';
import { ACCESS_APP_NAME, DNS_RECORD_COMMENT } from './constants.ts';
import { normalizeHostname, shownHostname } from './hostnames.ts';
import { foundNextTime, mayBeDone } from './idempotent-create.ts';

export type BegunKind = 'dns-record' | 'tunnel' | 'access-app' | 'service-token' | 'key' | 'queue' | 'kv' | 'r2' | 'secrets-store';

export interface BegunThing {
  readonly accountId: string;
  readonly kind: BegunKind;
  /** What it is called at Cloudflare, for a sign-in the name on the internet that it guards. */
  readonly name: string;
  /** Where a DNS record is. */
  readonly zoneId?: string | undefined;
  /** The keys that had this name before, as two can have the same. They are not GoodVibes' to delete. */
  readonly others?: readonly string[] | undefined;
  /** Cloudflare gave no clear answer, so it can be there, or come up yet. */
  readonly isUnclear?: boolean | undefined;
  /** Of a key that GoodVibes used until it got another one, and that could not be deleted then. Two of these can have the same name. */
  readonly earlierId?: string | undefined;
}

export type EarlierKey = BegunThing & { readonly earlierId: string };

export const isEarlierKey = (thing: BegunThing): thing is EarlierKey => thing.earlierId !== undefined;

/**
 * What GoodVibes began to make in an account and has in none of its records yet. It is noted before Cloudflare is asked for
 * it, so when GoodVibes is stopped in the middle, or something could not be taken back, the next time finds it by its name
 * and knows it as its own.
 */
export class BegunThings {
  private readonly ofThisTime: { readonly kind: BegunKind; readonly name: string }[] = [];

  constructor(
    private readonly accountId: string,
    private readonly store: { readBegun(): readonly BegunThing[]; writeBegun(things: readonly BegunThing[]): void },
  ) {}

  all(kind: BegunKind): readonly BegunThing[] {
    return this.store.readBegun().filter((thing) => thing.accountId === this.accountId && thing.kind === kind && !isEarlierKey(thing));
  }

  /** Keys of an earlier time that are still at Cloudflare. */
  earlierKeys(): readonly EarlierKey[] {
    return this.store.readBegun().filter(isEarlierKey).filter(({ accountId }) => accountId === this.accountId);
  }

  addEarlierKey(earlierId: string, name: string): void {
    if (this.earlierKeys().some((key) => key.earlierId === earlierId)) return;
    this.store.writeBegun([...this.store.readBegun(), { accountId: this.accountId, kind: 'key', name, earlierId }]);
  }

  dropEarlierKey(earlierId: string): void {
    this.store.writeBegun(this.store.readBegun().filter((thing) => thing.earlierId !== earlierId));
  }

  unclear(kind: BegunKind): readonly BegunThing[] {
    return this.all(kind).filter(({ isUnclear }) => isUnclear);
  }

  private has(kind: BegunKind, name: string): boolean {
    return this.all(kind).some((thing) => thing.name === name);
  }

  /** Whether this one was made and got lost: its name is noted, and it wasn't there before. */
  isLost(kind: BegunKind, { id, name }: { readonly id: string; readonly name: string }): boolean {
    return this.all(kind).some((thing) => thing.name === name && !thing.others?.includes(id));
  }

  /** False if an earlier time has noted it already. */
  add(thing: Omit<BegunThing, 'accountId'>): boolean {
    if (this.has(thing.kind, thing.name)) return false;
    this.store.writeBegun([...this.store.readBegun(), { accountId: this.accountId, ...thing }]);
    return true;
  }

  private isIt(kind: BegunKind, name: string): (thing: BegunThing) => boolean {
    return (thing) => thing.accountId === this.accountId && thing.kind === kind && thing.name === name && !isEarlierKey(thing);
  }

  private mark(kind: BegunKind, name: string, isUnclear: boolean): void {
    const things = this.store.readBegun();
    const isIt = this.isIt(kind, name);
    if (!things.some((thing) => isIt(thing) && Boolean(thing.isUnclear) !== isUnclear)) return;
    this.store.writeBegun(things.map((thing) => {
      if (!isIt(thing)) return thing;
      const { isUnclear: _before, ...rest } = thing;
      void _before;
      return isUnclear ? { ...rest, isUnclear } : rest;
    }));
  }

  /** It could not be made. The note stays when it isn't sure that it is not there: from this time, or from an earlier one. */
  fail(kind: BegunKind, name: string, err: unknown, { isNew, others }: { readonly isNew: boolean; readonly others?: readonly string[] | undefined }): void {
    if (mayBeDone(err)) this.mark(kind, name, true);
    else if (isNew) this.drop(kind, name, others);
  }

  /** What is there now, made this time or found, gets into the records. True if GoodVibes made it, also when that was earlier. */
  take(kind: BegunKind, name: string): boolean {
    if (!this.has(kind, name)) return false;
    this.mark(kind, name, false);
    this.ofThisTime.push({ kind, name });
    return true;
  }

  /** It isn't there, or no longer. Among the `others` of its name can be one that an earlier time lost: then the note stays for that one. */
  drop(kind: BegunKind, name: string, others: readonly string[] = []): void {
    if (others.some((id) => this.isLost(kind, { id, name }))) return;
    const things = this.store.readBegun();
    const isIt = this.isIt(kind, name);
    const left = things.filter((thing) => !isIt(thing));
    if (left.length < things.length) this.store.writeBegun(left);
  }

  /** What was taken stands in the records now. */
  settle(): void {
    for (const { kind, name } of this.ofThisTime.splice(0)) this.drop(kind, name);
  }
}

/** Makes something and keeps the note on it, unless it is sure that it wasn't made. */
export async function noting<T>(
  begun: BegunThings | undefined, thing: Omit<BegunThing, 'accountId'>, make: () => Promise<T>,
): Promise<T> {
  const { kind, name, others } = thing;
  const isNew = begun?.add(thing) === true;
  try {
    const made = await make();
    begun?.take(kind, name);
    return made;
  } catch (err) {
    if (!begun) throw err;
    begun.fail(kind, name, err, { isNew, others });
    throw foundNextTime(err);
  }
}

/**
 * Cloudflare can still have been at something when the next time looked for it at first. So that one looks once more when it
 * is done, for what two can have the same name of, and what isn't there then counts as not made.
 */
export async function cameUpSince<T extends { readonly id: string; readonly name: string }>(
  begun: BegunThings,
  unclear: readonly BegunThing[],
  { seen, list }: { readonly seen: readonly { readonly id: string; readonly name: string }[]; readonly list: () => Promise<readonly T[]> },
): Promise<readonly T[]> {
  if (unclear.length === 0) return [];
  const now = await list().catch(() => undefined);
  if (!now) return [];
  const isNoted = ({ name, others }: BegunThing, row: T): boolean => row.name === name && !others?.includes(row.id);
  for (const thing of unclear) {
    if (!now.some((row) => isNoted(thing, row))) begun.drop(thing.kind, thing.name);
  }
  return now.filter((row) => !seen.some(({ id }) => id === row.id) && unclear.some((thing) => isNoted(thing, row)));
}

/** For a person. */
export function describeBegun({ kind, name, earlierId }: BegunThing): string {
  if (earlierId !== undefined) return `An earlier key of GoodVibes, ${name}`;
  switch (kind) {
    case 'dns-record': return `The DNS record ${shownHostname(name)}`;
    case 'tunnel': return `The tunnel ${name}`;
    case 'access-app': return `The sign-in for ${shownHostname(name)} (Access application)`;
    case 'service-token': return `The service token ${name}`;
    case 'key': return `The key ${name}`;
    case 'queue': return `The queue ${name}`;
    case 'kv': return `The KV namespace ${name}`;
    case 'r2': return `The R2 bucket ${name}`;
    case 'secrets-store': return `The Secrets Store ${name}`;
  }
}

/** Deletes it at Cloudflare. False if it isn't there. */
export async function removeBegun(client: CloudflareApiClient, { accountId, kind, name, zoneId, others }: BegunThing): Promise<boolean> {
  const each = async (ids: readonly string[], remove: (id: string) => Promise<unknown>): Promise<boolean> => {
    for (const id of ids) await remove(id);
    return ids.length > 0;
  };
  const named = (rows: readonly { readonly id: string; readonly name: string }[]): readonly string[] =>
    rows.filter((row) => row.name === name).map(({ id }) => id);
  switch (kind) {
    case 'dns-record': {
      if (!zoneId) return false;
      const own = (await client.listDnsRecords(zoneId, { type: 'CNAME', name }))
        .filter((record) => record.comment === DNS_RECORD_COMMENT && normalizeHostname(record.name) === normalizeHostname(name));
      return each(own.map(({ id }) => id), (id) => client.deleteDnsRecord(zoneId, id));
    }
    case 'tunnel':
      return each(named((await client.listTunnels(accountId, { name, isDeleted: false })).filter(({ deletedAt }) => !deletedAt)), (id) => client.deleteTunnel(accountId, id));
    case 'access-app': {
      const own = (await client.listAccessApplications(accountId, { domain: name }))
        .filter((app) => app.name === ACCESS_APP_NAME && normalizeHostname(app.domain) === name);
      return each(own.map(({ id }) => id), (id) => client.deleteAccessApplication(accountId, id));
    }
    case 'service-token':
      return each(named(await client.listAccessServiceTokens(accountId)), (id) => client.deleteAccessServiceToken(accountId, id));
    case 'key':
      return each(named(await client.readUserTokens()).filter((id) => !others?.includes(id)), (id) => client.revokeUserToken(id));
    case 'queue': {
      const own = (await client.listQueues(accountId)).filter(({ queueName }) => queueName === name);
      return each(own.map(({ queueId }) => queueId), (id) => client.deleteQueue(accountId, id));
    }
    case 'kv': {
      const own = (await client.listKvNamespaces(accountId)).filter(({ title }) => title === name);
      return each(own.map(({ id }) => id), (id) => client.deleteKvNamespace(accountId, id));
    }
    case 'r2': {
      const own = (await client.listR2Buckets(accountId)).filter((bucket) => bucket.name === name);
      return each(own.map((bucket) => bucket.name), (bucketName) => client.deleteR2Bucket(accountId, bucketName));
    }
    case 'secrets-store':
      return each(named(await client.listSecretsStores(accountId)), (id) => client.deleteSecretsStore(accountId, id));
  }
}
