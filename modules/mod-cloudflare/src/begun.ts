import type { CloudflareApiClient } from './client.ts';
import { ACCESS_APP_NAME, DNS_RECORD_COMMENT } from './constants.ts';
import { normalizeHostname, shownHostname } from './hostnames.ts';
import { foundNextTime, mayBeDone } from './make.ts';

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
}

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
    return this.store.readBegun().filter((thing) => thing.accountId === this.accountId && thing.kind === kind);
  }

  private has(kind: BegunKind, name: string): boolean {
    return this.all(kind).some((thing) => thing.name === name);
  }

  /** Whether this one was made and got lost: its name is noted, and it wasn't there before. */
  isLost(kind: BegunKind, { id, name }: { readonly id: string; readonly name: string }): boolean {
    return this.all(kind).some((thing) => thing.name === name && !thing.others?.includes(id));
  }

  add(thing: Omit<BegunThing, 'accountId'>): void {
    if (this.has(thing.kind, thing.name)) return;
    this.store.writeBegun([...this.store.readBegun(), { accountId: this.accountId, ...thing }]);
  }

  /** What is there now, made this time or found, gets into the records. True if GoodVibes made it, also when that was earlier. */
  take(kind: BegunKind, name: string): boolean {
    if (!this.has(kind, name)) return false;
    this.ofThisTime.push({ kind, name });
    return true;
  }

  /** It isn't there, or no longer. Among the `others` of its name can be one that an earlier time lost: then the note stays for that one. */
  drop(kind: BegunKind, name: string, others: readonly string[] = []): void {
    if (others.some((id) => this.isLost(kind, { id, name }))) return;
    const things = this.store.readBegun();
    const left = things.filter((thing) => !(thing.accountId === this.accountId && thing.kind === kind && thing.name === name));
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
  begun?.add(thing);
  try {
    const made = await make();
    begun?.take(kind, name);
    return made;
  } catch (err) {
    if (!begun) throw err;
    if (!mayBeDone(err)) begun.drop(kind, name, others);
    throw foundNextTime(err);
  }
}

/** For a person. */
export function describeBegun({ kind, name }: BegunThing): string {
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

/** Deletes it at Cloudflare, if it is there. */
export async function removeBegun(client: CloudflareApiClient, { accountId, kind, name, zoneId, others }: BegunThing): Promise<void> {
  const named = <T extends { readonly name: string }>(rows: readonly T[]): readonly T[] => rows.filter((row) => row.name === name);
  switch (kind) {
    case 'dns-record':
      if (!zoneId) return;
      for (const { id, name: its, comment } of await client.listDnsRecords(zoneId, { type: 'CNAME', name })) {
        if (comment === DNS_RECORD_COMMENT && normalizeHostname(its) === normalizeHostname(name)) await client.deleteDnsRecord(zoneId, id);
      }
      return;
    case 'tunnel':
      for (const { id, deletedAt } of named(await client.listTunnels(accountId, { name, isDeleted: false }))) {
        if (!deletedAt) await client.deleteTunnel(accountId, id);
      }
      return;
    case 'access-app':
      for (const app of await client.listAccessApplications(accountId, { domain: name })) {
        if (app.name === ACCESS_APP_NAME && normalizeHostname(app.domain) === name) await client.deleteAccessApplication(accountId, app.id);
      }
      return;
    case 'service-token':
      for (const { id } of named(await client.listAccessServiceTokens(accountId))) await client.deleteAccessServiceToken(accountId, id);
      return;
    case 'key':
      for (const { id } of named(await client.readUserTokens())) if (!others?.includes(id)) await client.revokeUserToken(id);
      return;
    case 'queue':
      for (const { queueId, queueName } of await client.listQueues(accountId)) if (queueName === name) await client.deleteQueue(accountId, queueId);
      return;
    case 'kv':
      for (const { id, title } of await client.listKvNamespaces(accountId)) if (title === name) await client.deleteKvNamespace(accountId, id);
      return;
    case 'r2':
      for (const bucket of named(await client.listR2Buckets(accountId))) await client.deleteR2Bucket(accountId, bucket.name);
      return;
    case 'secrets-store':
      for (const { id } of named(await client.listSecretsStores(accountId))) await client.deleteSecretsStore(accountId, id);
  }
}
