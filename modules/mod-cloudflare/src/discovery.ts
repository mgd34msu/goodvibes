import { MAX_DISCOVERY_ITEMS } from './constants.ts';
import type { CloudflareApiClient } from './client.ts';
import { assertCloudflareSlug, cleanString, normalizeHostname } from './hostnames.ts';
import {
  CloudflareControlPlaneError,
  type CloudflareAccountRecord,
  type CloudflareDiscoverResult,
  type CloudflareZoneRecord,
} from './types.ts';

function capDiscoveryList<T>(items: readonly T[], label: string, warnings: string[]): readonly T[] {
  if (items.length > MAX_DISCOVERY_ITEMS) {
    warnings.push(`The Cloudflare ${label} list was cut off at ${MAX_DISCOVERY_ITEMS} items, so this result is partial.`);
    return items.slice(0, MAX_DISCOVERY_ITEMS);
  }
  return items;
}

export async function tryDiscover<T>(
  label: string,
  warnings: string[],
  run: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await run();
  } catch (err) {
    warnings.push(`Could not discover Cloudflare ${label}: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

export async function discoverAccounts(
  client: CloudflareApiClient,
  input: { readonly accountId?: string | undefined; readonly configuredAccountId: string; readonly warnings: string[] },
): Promise<{ readonly accounts: readonly CloudflareAccountRecord[]; readonly selectedAccount?: CloudflareAccountRecord | undefined }> {
  const rawRequestedId = cleanString(input.accountId) || cleanString(input.configuredAccountId);
  const requestedId = rawRequestedId ? assertCloudflareSlug(rawRequestedId, 'accountId') : '';
  const listed = (await tryDiscover('accounts', input.warnings, () => client.listAccounts())) ?? [];
  const accounts = capDiscoveryList(listed, 'accounts', input.warnings);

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
  const listed = (await tryDiscover('zones', input.warnings, () =>
    client.listZones({
      ...(input.accountId ? { accountId: input.accountId } : {}),
      ...(normalizedZoneName ? { name: normalizedZoneName } : {}),
    }),
  )) ?? [];
  return capDiscoveryList(listed, 'zones', input.warnings);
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
  if (zoneId) {
    const inList = zones.find((z) => z.id === zoneId);
    if (inList) {
      if (inList.accountId && input.accountId && inList.accountId !== input.accountId) {
        input.warnings.push(
          `Cloudflare zone "${inList.id}" belongs to account ${inList.accountId}, not ${input.accountId}; refusing to select foreign zone.`,
        );
        return undefined;
      }
      return inList;
    }
    const fetched = await tryDiscover(`zone ${zoneId}`, input.warnings, () => client.getZone(zoneId));
    if (fetched) {
      if (fetched.accountId && input.accountId && fetched.accountId !== input.accountId) {
        input.warnings.push(
          `Cloudflare zone "${fetched.id}" belongs to account ${fetched.accountId}, not ${input.accountId}; refusing to select foreign zone.`,
        );
        return undefined;
      }
      return fetched;
    }
    return undefined;
  }
  if (zoneName) {
    const normalizedTarget = normalizeHostname(zoneName) || zoneName.toLowerCase();
    const matched = zones.find((z) => normalizeHostname(z.name) === normalizedTarget);
    if (matched && matched.accountId && input.accountId && matched.accountId !== input.accountId) {
      input.warnings.push(
        `Cloudflare zone "${matched.id}" belongs to account ${matched.accountId}, not ${input.accountId}; refusing to select foreign zone.`,
      );
      return undefined;
    }
    return matched;
  }
  if (zones.length === 1) {
    const only = zones[0];
    if (only && only.accountId && input.accountId && only.accountId !== input.accountId) {
      input.warnings.push(
        `Cloudflare zone "${only.id}" belongs to account ${only.accountId}, not ${input.accountId}; refusing to select foreign zone.`,
      );
      return undefined;
    }
    return only;
  }
  return undefined;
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
        `Cloudflare zone "${fetched.id}" belongs to account ${fetched.accountId}, not ${input.accountId}.`,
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
      `Cloudflare zone "${zoneName}" was not found in account ${input.accountId}.`,
      'CLOUDFLARE_ZONE_NOT_FOUND',
      404,
    );
  }
  if (!selected && input.required) {
    throw new CloudflareControlPlaneError(
      'Cloudflare zone is required (specify zoneId or zoneName).',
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

  const [tunnels, dnsRecords, accessApps, workers, queues, kvNamespaces, r2Buckets] = await Promise.all([
    tryDiscover('tunnels', warnings, () => client.listTunnels(accountId, { isDeleted: false })).then((r) => capDiscoveryList(r ?? [], 'tunnels', warnings)),
    selectedZone
      ? tryDiscover('DNS records', warnings, () => client.listDnsRecords(selectedZone.id)).then((r) => capDiscoveryList(r ?? [], 'DNS records', warnings))
      : Promise.resolve([]),
    tryDiscover('Access applications', warnings, () => client.listAccessApplications(accountId)).then((r) => capDiscoveryList(r ?? [], 'Access applications', warnings)),
    tryDiscover('Workers', warnings, () => client.listWorkers(accountId)).then((r) => capDiscoveryList(r ?? [], 'Workers', warnings)),
    tryDiscover('Queues', warnings, () => client.listQueues(accountId)).then((r) => capDiscoveryList(r ?? [], 'Queues', warnings)),
    tryDiscover('KV namespaces', warnings, () => client.listKvNamespaces(accountId)).then((r) => capDiscoveryList(r ?? [], 'KV namespaces', warnings)),
    tryDiscover('R2 buckets', warnings, () => client.listR2Buckets(accountId)).then((r) => capDiscoveryList(r ?? [], 'R2 buckets', warnings)),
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
