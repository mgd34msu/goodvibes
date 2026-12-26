import type { CloudflareApiClient } from './client.ts';
import { assertCloudflareSlug, cleanString, normalizeHostname } from './hostnames.ts';
import {
  CloudflareControlPlaneError,
  type CloudflareAccountRecord,
  type CloudflareDiscoverResult,
  type CloudflareZoneRecord,
} from './types.ts';

export async function tryDiscover<T>(
  label: string,
  warnings: string[],
  run: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await run();
  } catch (err) {
    warnings.push(`The ${label} could not be read from Cloudflare: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

export async function discoverAccounts(
  client: CloudflareApiClient,
  input: { readonly accountId?: string | undefined; readonly configuredAccountId: string; readonly warnings: string[] },
): Promise<{ readonly accounts: readonly CloudflareAccountRecord[]; readonly selectedAccount?: CloudflareAccountRecord | undefined }> {
  const rawRequestedId = cleanString(input.accountId) || cleanString(input.configuredAccountId);
  const requestedId = rawRequestedId ? assertCloudflareSlug(rawRequestedId, 'accountId') : '';
  const accounts = (await tryDiscover('accounts', input.warnings, () => client.listAccounts())) ?? [];

  if (requestedId) {
    const fromList = accounts.find((a) => a.id === requestedId);
    if (fromList) return { accounts, selectedAccount: fromList };
    const loaded = await tryDiscover(`account ${requestedId}`, input.warnings, () => client.getAccount(requestedId));
    if (loaded) return { accounts: [...accounts, loaded], selectedAccount: loaded };
    return { accounts, selectedAccount: { id: requestedId, name: requestedId } };
  }

  return {
    accounts,
    ...(accounts.length === 1 ? { selectedAccount: accounts[0] } : {}),
  };
}

export async function discoverZones(
  client: CloudflareApiClient,
  input: { readonly accountId?: string | undefined; readonly zoneName?: string | undefined; readonly warnings: string[] },
): Promise<readonly CloudflareZoneRecord[]> {
  const rawZoneName = cleanString(input.zoneName);
  const normalizedZoneName = rawZoneName ? normalizeHostname(rawZoneName) || rawZoneName : '';
  return (await tryDiscover('domains', input.warnings, () =>
    client.listZones({
      ...(input.accountId ? { accountId: input.accountId } : {}),
      ...(normalizedZoneName ? { name: normalizedZoneName } : {}),
    }),
  )) ?? [];
}

function requestedZone(input: {
  readonly zoneId?: string | undefined;
  readonly zoneName?: string | undefined;
  readonly configuredZoneId: string;
  readonly configuredZoneName: string;
}): { readonly zoneId: string; readonly zoneName: string } {
  const zoneId = cleanString(input.zoneId);
  if (zoneId) return { zoneId, zoneName: '' };
  const zoneName = cleanString(input.zoneName);
  if (zoneName) return { zoneId: '', zoneName };
  return { zoneId: cleanString(input.configuredZoneId), zoneName: cleanString(input.configuredZoneName) };
}

export async function selectDiscoveredZone(
  client: CloudflareApiClient,
  zones: readonly CloudflareZoneRecord[],
  input: {
    readonly accountId?: string | undefined;
    readonly zoneId?: string | undefined;
    readonly zoneName?: string | undefined;
    readonly configuredZoneId: string;
    readonly configuredZoneName: string;
    readonly warnings: string[];
  },
): Promise<CloudflareZoneRecord | undefined> {
  const { zoneId: rawZoneId, zoneName } = requestedZone(input);
  const zoneId = rawZoneId ? assertCloudflareSlug(rawZoneId, 'zoneId') : '';
  const ofThisAccount = (zone: CloudflareZoneRecord | undefined): CloudflareZoneRecord | undefined => {
    if (!zone?.accountId || !input.accountId || zone.accountId === input.accountId) return zone;
    input.warnings.push(`The domain ${zone.name || zone.id} belongs to another account at Cloudflare, so it was not chosen.`);
    return undefined;
  };
  if (zoneId) {
    return ofThisAccount(zones.find((z) => z.id === zoneId) ?? await tryDiscover(`domain ${zoneId}`, input.warnings, () => client.getZone(zoneId)));
  }
  if (zoneName) {
    const normalizedTarget = normalizeHostname(zoneName) || zoneName.toLowerCase();
    return ofThisAccount(zones.find((z) => normalizeHostname(z.name) === normalizedTarget));
  }
  return zones.length === 1 ? ofThisAccount(zones[0]) : undefined;
}

export async function resolveZone(
  client: CloudflareApiClient,
  input: {
    readonly accountId: string;
    readonly zoneId?: string | undefined;
    readonly zoneName?: string | undefined;
    readonly configuredZoneId: string;
    readonly configuredZoneName: string;
    readonly required: boolean;
  },
): Promise<CloudflareZoneRecord | undefined> {
  const { zoneId: rawZoneId, zoneName } = requestedZone(input);
  const zoneId = rawZoneId ? assertCloudflareSlug(rawZoneId, 'zoneId') : '';
  if (zoneId) {
    const fetched = await client.getZone(zoneId);
    if (fetched.accountId && fetched.accountId !== input.accountId) {
      throw new CloudflareControlPlaneError(
        `The domain ${fetched.name || fetched.id} belongs to another account at Cloudflare. Choose one of this account.`,
        'CLOUDFLARE_ZONE_ACCOUNT_MISMATCH',
        400,
      );
    }
    return fetched;
  }
  const normalizedZoneName = zoneName ? normalizeHostname(zoneName) || zoneName : '';
  const zones = await client.listZones({
    accountId: input.accountId,
    ...(normalizedZoneName ? { name: normalizedZoneName } : {}),
  });
  const matchingAccountZones = zones.filter((z) => !z.accountId || z.accountId === input.accountId);
  const selected = normalizedZoneName
    ? matchingAccountZones.find((z) => normalizeHostname(z.name) === normalizedZoneName.toLowerCase())
    : matchingAccountZones.length === 1
      ? matchingAccountZones[0]
      : undefined;
  if (!selected && zoneName && (input.required || cleanString(input.zoneName).length > 0)) {
    throw new CloudflareControlPlaneError(
      `This account at Cloudflare has no domain ${zoneName}.`,
      'CLOUDFLARE_ZONE_NOT_FOUND',
      404,
    );
  }
  if (!selected && input.required) {
    throw new CloudflareControlPlaneError(
      'Choose the domain at Cloudflare first.',
      'CLOUDFLARE_ZONE_REQUIRED',
      400,
    );
  }
  return selected;
}

export async function discoverAccountResources(
  client: CloudflareApiClient,
  input: {
    readonly accountId?: string | undefined;
    readonly configuredAccountId: string;
    readonly zoneId?: string | undefined;
    readonly zoneName?: string | undefined;
    readonly configuredZoneId: string;
    readonly configuredZoneName: string;
    readonly includeResources?: boolean | undefined;
  },
): Promise<CloudflareDiscoverResult> {
  const warnings: string[] = [];
  const { accounts, selectedAccount } = await discoverAccounts(client, {
    accountId: input.accountId,
    configuredAccountId: input.configuredAccountId,
    warnings,
  });
  const accountId = selectedAccount?.id ?? cleanString(input.accountId) ?? cleanString(input.configuredAccountId);
  const zones = await discoverZones(client, {
    ...(accountId ? { accountId } : {}),
    zoneName: input.zoneName,
    warnings,
  });
  const sameAccountConfig = !accountId || !input.configuredAccountId || accountId === input.configuredAccountId;
  const selectedZone = await selectDiscoveredZone(client, zones, {
    ...(accountId ? { accountId } : {}),
    zoneId: input.zoneId,
    zoneName: input.zoneName,
    configuredZoneId: sameAccountConfig ? input.configuredZoneId : '',
    configuredZoneName: sameAccountConfig ? input.configuredZoneName : '',
    warnings,
  });

  if (input.includeResources === false || !accountId) {
    return {
      accounts,
      ...(selectedAccount ? { selectedAccount } : {}),
      zones,
      ...(selectedZone ? { selectedZone } : {}),
      tunnels: [],
      dnsRecords: [],
      accessApps: [],
      workers: [],
      queues: [],
      kvNamespaces: [],
      r2Buckets: [],
      warnings,
    };
  }

  const listOf = async <T>(label: string, run: () => Promise<readonly T[]>): Promise<readonly T[]> => (await tryDiscover(label, warnings, run)) ?? [];
  const [tunnels, dnsRecords, accessApps, workers, queues, kvNamespaces, r2Buckets] = await Promise.all([
    listOf('tunnels', () => client.listTunnels(accountId, { isDeleted: false })),
    selectedZone ? listOf('DNS records', () => client.listDnsRecords(selectedZone.id)) : [],
    listOf('Access applications', () => client.listAccessApplications(accountId)),
    listOf('Workers', () => client.listWorkers(accountId)),
    listOf('Queues', () => client.listQueues(accountId)),
    listOf('KV namespaces', () => client.listKvNamespaces(accountId)),
    listOf('R2 buckets', () => client.listR2Buckets(accountId)),
  ]);

  return {
    accounts,
    ...(selectedAccount ? { selectedAccount } : {}),
    zones,
    ...(selectedZone ? { selectedZone } : {}),
    tunnels,
    dnsRecords,
    accessApps,
    workers,
    queues,
    kvNamespaces,
    r2Buckets,
    warnings,
  };
}
