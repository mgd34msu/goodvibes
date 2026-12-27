import { redactLocalText } from '@goodvibes/redaction';
import { type BegunKind, describeBegun, removeBegun } from './begun.ts';
import { withCatchAllRule, type CloudflareApiClient } from './client.ts';
import {
  ACCESS_APP_NAME,
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_API_TOKEN_KEY,
  CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  CLOUDFLARE_VAULT_SECRET_KEYS,
  CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY,
  CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY,
  WORKER_OPERATOR_TOKEN_SECRET,
} from './constants.ts';
import { cleanString, normalizeHostname, shownHostname } from './hostnames.ts';
import {
  buildTokenResolverContext,
  createClientForToken,
  createClientWithSecrets,
  type CloudflareManagerRuntimeContext,
} from './manager-token-ops.ts';
import { previewRecordId } from './preview-names.ts';
import { describeDeployedResources } from './provisioned.ts';
import { isOwnIngressRule } from './resources.ts';
import { collectExtraCloudflareSecrets, extractVaultSecretKey } from './token-resolvers.ts';
import {
  CloudflareControlPlaneError,
  type CloudflareDisableInput,
  type CloudflareDisableResult,
  type CloudflareProvisionStep,
  type CloudflareTunnelIngressRule,
} from './types.ts';

/**
 * Clean deprovisioning & teardown: stops connector, optionally removes Access/DNS/Tunnel/Operational Token & vault secrets.
 */
export async function disableOperation(
  ctx: CloudflareManagerRuntimeContext,
  input: CloudflareDisableInput = {},
): Promise<CloudflareDisableResult> {
  const steps: CloudflareProvisionStep[] = [];
  await ctx.connector.stop();
  steps.push({ name: 'tunnel-connector-stop', status: 'ok', message: 'Stopped cloudflared tunnel connector.' });

  const config = ctx.state.readConfig();
  const provisioned = ctx.state.readProvisioned();
  const accountId = cleanString(input.accountId) || provisioned?.accountId || config.accountId || ctx.state.readBegun()[0]?.accountId || '';
  const sameAccountProvisioned = provisioned && provisioned.accountId === accountId ? provisioned : null;
  const sameAccountConfig = config.accountId === accountId ? config : null;

  let client: CloudflareApiClient | undefined;
  let cachedDisableSecrets: readonly string[] | undefined;
  const ensureClient = async (): Promise<CloudflareApiClient> => {
    if (!client) {
      const created = await createClientWithSecrets(ctx, {
        ...input,
        accountId: accountId || undefined,
      });
      client = created.client;
      cachedDisableSecrets = created.baseSecrets;
    }
    return client;
  };
  const formatDisableErr = async (err: unknown): Promise<string> => {
    if (!cachedDisableSecrets) {
      try {
        cachedDisableSecrets = await collectExtraCloudflareSecrets(buildTokenResolverContext(ctx), [
          cleanString(input.apiToken),
          cleanString(input.bootstrapToken),
        ]);
      } catch {
        cachedDisableSecrets = [cleanString(input.apiToken), cleanString(input.bootstrapToken)].filter(Boolean);
      }
    }
    const extra = [
      ...cachedDisableSecrets,
      ...(cleanString(input.apiToken) ? [cleanString(input.apiToken)] : []),
      ...(cleanString(input.bootstrapToken) ? [cleanString(input.bootstrapToken)] : []),
      ...(ctx.getExtraSecrets ? ctx.getExtraSecrets() : []),
    ];
    return redactLocalText(err instanceof Error ? err.message : String(err), extra);
  };

  const ignoreNotFound = async (op: () => Promise<unknown>): Promise<'deleted' | 'already-missing'> => {
    try {
      await op();
      return 'deleted';
    } catch (err) {
      if (err instanceof CloudflareControlPlaneError && err.status === 404) {
        return 'already-missing';
      }
      throw err;
    }
  };

  let nextProvisioned = sameAccountProvisioned ? { ...sameAccountProvisioned } : provisioned;

  const targetTunnelId = sameAccountProvisioned?.tunnel?.id || sameAccountConfig?.tunnelId || '';
  const tunnelAdopted = Boolean(
    sameAccountProvisioned?.tunnel?.adopted || !sameAccountProvisioned?.tunnel?.id,
  );
  /** Hostnames of GoodVibes on which the tunnel also has rules of the user's own. Those stay, and what they need stays too. */
  const hostsWithUsersRules = new Set<string>();
  let usersRulesUnknown: string | undefined;
  if (input.deleteDns && sameAccountProvisioned?.dns?.length && accountId && targetTunnelId && (tunnelAdopted || !input.deleteTunnel)) {
    const hosts = new Set(sameAccountProvisioned.dns.map((entry) => normalizeHostname(entry.name)));
    try {
      const { ingress } = await (await ensureClient()).readTunnelConfiguration(accountId, targetTunnelId);
      for (const rule of ingress) {
        const host = normalizeHostname(rule.hostname);
        if (hosts.has(host) && !isOwnIngressRule(rule, hosts)) hostsWithUsersRules.add(host);
      }
    } catch (err) {
      if (!(err instanceof CloudflareControlPlaneError && err.status === 404)) usersRulesUnknown = await formatDisableErr(err);
    }
  }

  // Strict reverse creation order after stopping the connector:
  // 1. Delete public DNS CNAME records FIRST in reverse creation order (before stripping Zero Trust Access)
  let dnsStillPresent = Boolean(sameAccountProvisioned?.dns && sameAccountProvisioned.dns.length > 0);
  let dnsLeftForUsersRules = 0;
  if (input.deleteDns && sameAccountProvisioned?.dns && sameAccountProvisioned.dns.length > 0) {
    const remainingDns: NonNullable<typeof sameAccountProvisioned.dns>[number][] = [];
    for (const entry of [...sameAccountProvisioned.dns].reverse()) {
      if (!entry.id && !entry.preview) {
        remainingDns.unshift(entry);
        continue;
      }
      const hasUsersRules = hostsWithUsersRules.has(normalizeHostname(entry.name));
      if (!entry.adopted && (hasUsersRules || usersRulesUnknown !== undefined)) {
        remainingDns.unshift(entry);
        if (hasUsersRules) dnsLeftForUsersRules += 1;
        steps.push({
          name: 'delete-dns-record',
          status: 'warning',
          message: hasUsersRules
            ? `The DNS record ${entry.name} stays, because you use that name in your tunnel for something else, too.`
            : `The DNS record ${entry.name} stays, because it could not be read whether you use that name in your tunnel for something else: ${usersRulesUnknown}`,
          resourceId: entry.id,
        });
        continue;
      }
      if (entry.adopted) {
        remainingDns.unshift(entry);
        steps.push({
          name: 'delete-dns-record',
          status: 'warning',
          message: `The DNS record ${entry.name} stays, as GoodVibes did not make it.`,
          resourceId: entry.id,
        });
        continue;
      }
      try {
        const api = await ensureClient();
        const id = await previewRecordId(api, entry);
        const dnsRes = id ? await ignoreNotFound(() => api.deleteDnsRecord(entry.zoneId, id)) : 'already-missing';
        steps.push({
          name: 'delete-dns-record',
          status: 'ok',
          message:
            dnsRes === 'deleted'
              ? `Deleted DNS record ${entry.name}.`
              : `DNS record ${entry.name} was already removed (404).`,
          resourceId: entry.id,
        });
      } catch (err) {
        remainingDns.unshift(entry);
        steps.push({
          name: 'delete-dns-record',
          status: 'warning',
          message: `The DNS record ${entry.name} could not be deleted: ${await formatDisableErr(err)}`,
          resourceId: entry.id,
        });
      }
    }
    dnsStillPresent = remainingDns.length > dnsLeftForUsersRules;
    if (nextProvisioned) {
      if (remainingDns.length === 0) {
        const { dns: _removed, ...rest } = nextProvisioned;
        void _removed;
        nextProvisioned = rest;
      } else {
        nextProvisioned = { ...nextProvisioned, dns: remainingDns };
      }
    }
  }

  // 2. Remove Tunnel ingress / delete Zero Trust Tunnel STRICTLY BEFORE stripping Zero Trust Access
  //    so external or cached DNS and tunnel ingress NEVER remain live without edge Access protection.
  const accessAppId = sameAccountProvisioned?.access?.appId || sameAccountConfig?.accessAppId || '';
  const accessAppAdopted = Boolean(
    sameAccountProvisioned?.access?.appAdopted || !sameAccountProvisioned?.access?.appId,
  );
  const retiredAccessAppIds = (sameAccountProvisioned?.access?.retiredAppIds ?? []).filter(
    (id) => Boolean(id) && id !== accessAppId,
  );
  const accessServiceTokenId = sameAccountProvisioned?.access?.serviceTokenId || sameAccountConfig?.accessServiceTokenId || '';
  const accessServiceTokenAdopted = Boolean(
    sameAccountProvisioned?.access?.serviceTokenAdopted || !sameAccountProvisioned?.access?.serviceTokenId,
  );
  const retiredServiceTokenIds = (sameAccountProvisioned?.access?.retiredServiceTokenIds ?? []).filter(
    (id) => Boolean(id) && id !== accessServiceTokenId,
  );

  let tunnelDeleted = false;
  let deletedTunnelId: string | undefined;
  const retiredTunnelIds = (sameAccountProvisioned?.tunnel?.retiredTunnelIds ?? []).filter(
    (id) => Boolean(id) && id !== targetTunnelId,
  );
  const remainingRetiredTunnelIds: string[] = [];
  const deletedRetiredTunnelIds: string[] = [];
  let targetTunnelIngressStillLive = Boolean(targetTunnelId);
  let retiredTunnelsIngressStillLive = retiredTunnelIds.length > 0;
  const retiredAppsBlockedByTunnel = new Set<string>();

  const hostsToStrip = new Set<string>();
  const shownHostsToStrip = (): string => [...hostsToStrip].map(shownHostname).join(', ');
  const managedTunnelHost = normalizeHostname(
    sameAccountProvisioned?.tunnel?.hostname || sameAccountConfig?.daemonHostname || '',
  );
  const managedAccessHost = normalizeHostname(sameAccountProvisioned?.access?.hostname || '');
  if (managedTunnelHost) hostsToStrip.add(managedTunnelHost);
  if (managedAccessHost) hostsToStrip.add(managedAccessHost);
  for (const dnsEntry of sameAccountProvisioned?.dns ?? []) {
    const normalizedDnsHost = normalizeHostname(dnsEntry.name);
    if (normalizedDnsHost) hostsToStrip.add(normalizedDnsHost);
  }
  /** Takes GoodVibes' rules out of a tunnel. All others go back as they came, and are returned. */
  const removeOwnRules = async (
    api: CloudflareApiClient,
    tunnelId: string,
    onRemoved: (hosts: string) => void,
  ): Promise<readonly CloudflareTunnelIngressRule[]> => {
    const current = await api.readTunnelConfiguration(accountId, tunnelId);
    const others = current.ingress.filter((r) => !isOwnIngressRule(r, hostsToStrip));
    if (others.length !== current.ingress.length) {
      await api.updateTunnelConfiguration(accountId, tunnelId, { ...current, ingress: withCatchAllRule(others) }, others);
      onRemoved(shownHostsToStrip());
    }
    return others;
  };

  if (input.deleteTunnel && accountId && targetTunnelId) {
    const tunnelId = targetTunnelId;

    if (tunnelAdopted) {
      if (input.deleteAccess && retiredAccessAppIds.length > 0) {
        for (const retiredId of retiredAccessAppIds) {
          try {
            const api = await ensureClient();
            const retiredApp = await api.getAccessApplication(accountId, retiredId);
            const retiredHost = normalizeHostname(retiredApp.domain);
            if (retiredApp.name === ACCESS_APP_NAME && retiredHost) {
              hostsToStrip.add(retiredHost);
            } else {
              retiredAppsBlockedByTunnel.add(retiredId);
            }
          } catch (err) {
            if (!(err instanceof CloudflareControlPlaneError && err.status === 404)) {
              retiredAppsBlockedByTunnel.add(retiredId);
            }
          }
        }
      }
      if (hostsToStrip.size > 0) {
        try {
          const api = await ensureClient();
          const usersRules = await removeOwnRules(api, tunnelId, (hosts) => {
            steps.push({
              name: 'delete-tunnel-ingress',
              status: 'ok',
              message: `Removed GoodVibes ingress rule for ${hosts} from adopted shared Zero Trust Tunnel ${tunnelId}.`,
              resourceId: tunnelId,
            });
          });
          for (const r of usersRules) {
            const host = normalizeHostname(r.hostname);
            if (hostsToStrip.has(host)) hostsWithUsersRules.add(host);
          }
          targetTunnelIngressStillLive = hostsWithUsersRules.size > 0;
        } catch (err) {
          if (err instanceof CloudflareControlPlaneError && err.status === 404) {
            targetTunnelIngressStillLive = false;
          } else {
            targetTunnelIngressStillLive = true;
            steps.push({
              name: 'delete-tunnel-ingress',
              status: 'warning',
              message: `${shownHostsToStrip()} could not be taken out of your tunnel ${tunnelId}: ${await formatDisableErr(err)}`,
              resourceId: tunnelId,
            });
          }
        }
      } else {
        targetTunnelIngressStillLive = true;
      }
      steps.push({
        name: 'delete-tunnel',
        status: 'warning',
        message: `The tunnel ${tunnelId} stays, as GoodVibes did not make it.`,
        resourceId: tunnelId,
      });
    } else {
      // Best-effort strip of GoodVibes ingress rules on owned tunnel prior to deletion so even if
      // deleteTunnel fails (e.g. HTTP 400 active edge connection), the hostname is unrouted if possible.
      if (hostsToStrip.size > 0) {
        try {
          const api = await ensureClient();
          await removeOwnRules(api, tunnelId, (hosts) => {
            steps.push({
              name: 'delete-tunnel-ingress',
              status: 'ok',
              message: `Removed GoodVibes ingress rule for ${hosts} from Zero Trust Tunnel ${tunnelId} prior to deletion.`,
              resourceId: tunnelId,
            });
          });
        } catch (err) {
          if (!(err instanceof CloudflareControlPlaneError && err.status === 404)) {
            steps.push({
              name: 'delete-tunnel-ingress',
              status: 'warning',
              message: `${shownHostsToStrip()} could not be taken out of the tunnel ${tunnelId}: ${await formatDisableErr(err)}`,
              resourceId: tunnelId,
            });
          }
        }
      }
      try {
        const api = await ensureClient();
        const tunRes = await ignoreNotFound(() => api.deleteTunnel(accountId, tunnelId));
        tunnelDeleted = true;
        deletedTunnelId = tunnelId;
        targetTunnelIngressStillLive = false;
        steps.push({
          name: 'delete-tunnel',
          status: 'ok',
          message:
            tunRes === 'deleted'
              ? `Deleted Zero Trust Tunnel ${tunnelId}.`
              : `Zero Trust Tunnel ${tunnelId} was already removed (404).`,
          resourceId: tunnelId,
        });
        if (sameAccountProvisioned && nextProvisioned) {
          const { tunnel: _removed, ...rest } = nextProvisioned;
          void _removed;
          nextProvisioned = rest;
        }
      } catch (err) {
        targetTunnelIngressStillLive = true;
        steps.push({
          name: 'delete-tunnel',
          status: 'warning',
          message: `The tunnel ${tunnelId} could not be deleted: ${await formatDisableErr(err)}`,
          resourceId: tunnelId,
        });
      }
    }
  }

  if (input.deleteTunnel && accountId && retiredTunnelIds.length > 0) {
    for (const retiredTid of retiredTunnelIds) {
      // Best-effort strip of GoodVibes ingress rules on retired owned tunnel prior to deletion
      if (hostsToStrip.size > 0) {
        try {
          const api = await ensureClient();
          await removeOwnRules(api, retiredTid, (hosts) => {
            steps.push({
              name: 'delete-retired-tunnel-ingress',
              status: 'ok',
              message: `Removed GoodVibes ingress rule for ${hosts} from retired Zero Trust Tunnel ${retiredTid} prior to deletion.`,
              resourceId: retiredTid,
            });
          });
        } catch (err) {
          if (!(err instanceof CloudflareControlPlaneError && err.status === 404)) {
            steps.push({
              name: 'delete-retired-tunnel-ingress',
              status: 'warning',
              message: `${shownHostsToStrip()} could not be taken out of the earlier tunnel ${retiredTid}: ${await formatDisableErr(err)}`,
              resourceId: retiredTid,
            });
          }
        }
      }
      try {
        const api = await ensureClient();
        const tunRes = await ignoreNotFound(() => api.deleteTunnel(accountId, retiredTid));
        deletedRetiredTunnelIds.push(retiredTid);
        steps.push({
          name: 'delete-retired-tunnel',
          status: 'ok',
          message:
            tunRes === 'deleted'
              ? `Deleted retired Zero Trust Tunnel ${retiredTid}.`
              : `Retired Zero Trust Tunnel ${retiredTid} was already removed (404).`,
          resourceId: retiredTid,
        });
      } catch (err) {
        remainingRetiredTunnelIds.push(retiredTid);
        steps.push({
          name: 'delete-retired-tunnel',
          status: 'warning',
          message: `The earlier tunnel ${retiredTid} could not be deleted: ${await formatDisableErr(err)}`,
          resourceId: retiredTid,
        });
      }
    }
    retiredTunnelsIngressStillLive = remainingRetiredTunnelIds.length > 0;
    if (sameAccountProvisioned && nextProvisioned) {
      if (remainingRetiredTunnelIds.length === 0) {
        if (nextProvisioned.tunnel) {
          if (!nextProvisioned.tunnel.id) {
            const { tunnel: _removed, ...rest } = nextProvisioned;
            void _removed;
            nextProvisioned = rest;
          } else {
            const { retiredTunnelIds: _removedRetired, ...baseTunnel } = nextProvisioned.tunnel;
            void _removedRetired;
            nextProvisioned = { ...nextProvisioned, tunnel: baseTunnel };
          }
        }
      } else if (nextProvisioned.tunnel) {
        nextProvisioned = {
          ...nextProvisioned,
          tunnel: {
            ...nextProvisioned.tunnel,
            retiredTunnelIds: remainingRetiredTunnelIds,
          },
        };
      } else {
        nextProvisioned = {
          ...nextProvisioned,
          tunnel: {
            id: '',
            name: '',
            retiredTunnelIds: remainingRetiredTunnelIds,
          },
        };
      }
    }
  }

  // Fail closed: Access edge protection MUST NOT be stripped while either the active tunnel
  // or any tracked retired tunnel remains live.
  const tunnelIngressStillLive = targetTunnelIngressStillLive || retiredTunnelsIngressStillLive;

  // 3. Delete Zero Trust Access ONLY AFTER both DNS deletion AND Tunnel ingress removal / Tunnel deletion
  //    succeeded (fail closed if DNS or Tunnel ingress remains live, or if adopted/pre-existing).
  let accessAppDeleted = false;
  const remainingRetiredAccessAppIds: string[] = [];
  let accessServiceTokenDeleted = false;
  const remainingRetiredServiceTokenIds: string[] = [];

  const accessWithholdReason = (): string => {
    const reasons: string[] = [];
    if (dnsStillPresent) reasons.push('its DNS record is still there');
    if (tunnelIngressStillLive) {
      reasons.push(
        hostsWithUsersRules.size > 0
          ? `you use ${[...hostsWithUsersRules].join(', ')} in your tunnel for something else, too`
          : input.deleteTunnel
            ? 'the tunnel could not be deleted'
            : 'the tunnel stays',
      );
    }
    return reasons.join(' and ');
  };

  if (input.deleteAccess && accountId) {
    if (accessAppId) {
      if (accessAppAdopted) {
        steps.push({
          name: 'delete-access-app',
          status: 'warning',
          message: `The sign-in at Cloudflare (Access application ${accessAppId}) stays, as GoodVibes did not make it.`,
          resourceId: accessAppId,
        });
      } else if (dnsStillPresent || tunnelIngressStillLive) {
        steps.push({
          name: 'delete-access-app',
          status: 'warning',
          message: `The sign-in at Cloudflare (Access application ${accessAppId}) stays, so that GoodVibes is not open to everybody: ${accessWithholdReason()}.`,
          resourceId: accessAppId,
        });
      } else {
        try {
          const api = await ensureClient();
          const appRes = await ignoreNotFound(() => api.deleteAccessApplication(accountId, accessAppId));
          accessAppDeleted = true;
          steps.push({
            name: 'delete-access-app',
            status: 'ok',
            message:
              appRes === 'deleted'
                ? `Deleted Access application ${accessAppId}.`
                : `Access application ${accessAppId} was already removed (404).`,
            resourceId: accessAppId,
          });
        } catch (err) {
          steps.push({
            name: 'delete-access-app',
            status: 'warning',
            message: `The sign-in at Cloudflare (Access application ${accessAppId}) could not be deleted: ${await formatDisableErr(err)}`,
            resourceId: accessAppId,
          });
        }
      }
    }
    for (const retiredId of retiredAccessAppIds) {
      if (dnsStillPresent || tunnelIngressStillLive || retiredAppsBlockedByTunnel.has(retiredId)) {
        remainingRetiredAccessAppIds.push(retiredId);
        const reason =
          dnsStillPresent || tunnelIngressStillLive
            ? accessWithholdReason()
            : 'it is not sure that its name was taken out of your tunnel';
        steps.push({
          name: 'delete-retired-access-app',
          status: 'warning',
          message: `An earlier sign-in at Cloudflare (Access application ${retiredId}) stays, so that GoodVibes is not open to everybody: ${reason}.`,
          resourceId: retiredId,
        });
      } else {
        try {
          const api = await ensureClient();
          const appRes = await ignoreNotFound(() => api.deleteAccessApplication(accountId, retiredId));
          steps.push({
            name: 'delete-retired-access-app',
            status: 'ok',
            message:
              appRes === 'deleted'
                ? `Deleted retired Access application ${retiredId}.`
                : `Retired Access application ${retiredId} was already removed (404).`,
            resourceId: retiredId,
          });
        } catch (err) {
          remainingRetiredAccessAppIds.push(retiredId);
          steps.push({
            name: 'delete-retired-access-app',
            status: 'warning',
            message: `An earlier sign-in at Cloudflare (Access application ${retiredId}) could not be deleted: ${await formatDisableErr(err)}`,
            resourceId: retiredId,
          });
        }
      }
    }
    if (accessServiceTokenId) {
      if (accessServiceTokenAdopted) {
        steps.push({
          name: 'delete-access-service-token',
          status: 'warning',
          message: `The service token ${accessServiceTokenId} stays, as GoodVibes did not make it.`,
          resourceId: accessServiceTokenId,
        });
      } else {
        try {
          const api = await ensureClient();
          const stRes = await ignoreNotFound(() => api.deleteAccessServiceToken(accountId, accessServiceTokenId));
          accessServiceTokenDeleted = true;
          steps.push({
            name: 'delete-access-service-token',
            status: 'ok',
            message:
              stRes === 'deleted'
                ? `Deleted Access service token ${accessServiceTokenId}.`
                : `Access service token ${accessServiceTokenId} was already removed (404).`,
            resourceId: accessServiceTokenId,
          });
        } catch (err) {
          steps.push({
            name: 'delete-access-service-token',
            status: 'warning',
            message: `The service token ${accessServiceTokenId} could not be deleted: ${await formatDisableErr(err)}`,
            resourceId: accessServiceTokenId,
          });
        }
      }
    }
    for (const retiredStId of retiredServiceTokenIds) {
      try {
        const api = await ensureClient();
        const stRes = await ignoreNotFound(() => api.deleteAccessServiceToken(accountId, retiredStId));
        steps.push({
          name: 'delete-retired-access-service-token',
          status: 'ok',
          message:
            stRes === 'deleted'
              ? `Deleted retired Access service token ${retiredStId}.`
              : `Retired Access service token ${retiredStId} was already removed (404).`,
          resourceId: retiredStId,
        });
      } catch (err) {
        remainingRetiredServiceTokenIds.push(retiredStId);
        steps.push({
          name: 'delete-retired-access-service-token',
          status: 'warning',
          message: `The earlier service token ${retiredStId} could not be deleted: ${await formatDisableErr(err)}`,
          resourceId: retiredStId,
        });
      }
    }
    if (sameAccountProvisioned && nextProvisioned?.access) {
      const appGone = !accessAppId || accessAppDeleted;
      const retiredGone = remainingRetiredAccessAppIds.length === 0;
      const stGone = !accessServiceTokenId || accessServiceTokenDeleted;
      const retiredStGone = remainingRetiredServiceTokenIds.length === 0;
      if (appGone && retiredGone && stGone && retiredStGone) {
        const { access: _removed, ...rest } = nextProvisioned;
        void _removed;
        nextProvisioned = rest;
      } else {
        const {
          serviceTokenId: _removedSt,
          retiredAppIds: _removedRetired,
          retiredServiceTokenIds: _removedRetiredSt,
          ...baseAccess
        } = nextProvisioned.access;
        void _removedSt;
        void _removedRetired;
        void _removedRetiredSt;
        nextProvisioned = {
          ...nextProvisioned,
          access: {
            ...baseAccess,
            ...(appGone ? { appId: '' } : {}),
            ...(!stGone && nextProvisioned.access.serviceTokenId
              ? { serviceTokenId: nextProvisioned.access.serviceTokenId }
              : {}),
            ...(!retiredGone ? { retiredAppIds: remainingRetiredAccessAppIds } : {}),
            ...(!retiredStGone ? { retiredServiceTokenIds: remainingRetiredServiceTokenIds } : {}),
          },
        };
      }
    }
  }

  // 4. Delete data-plane resources in strict reverse creation order (matching rollbackProvisionedResources):
  //    Secrets Store -> R2 -> KV -> Queues (main queue BEFORE DLQ)
  let secretsStoreDeleted = false;
  const targetSecretsStoreId = sameAccountProvisioned?.secretsStore?.storeId || sameAccountConfig?.secretsStoreId || '';
  const secretsStoreAdopted = Boolean(
    sameAccountProvisioned?.secretsStore?.adopted || !sameAccountProvisioned?.secretsStore?.storeId,
  );
  if (input.deleteSecretsStore && accountId && targetSecretsStoreId) {
    const storeId = targetSecretsStoreId;
    if (secretsStoreAdopted) {
      steps.push({
        name: 'delete-secrets-store',
        status: 'warning',
        message: `The Secrets Store ${sameAccountProvisioned?.secretsStore?.storeName || storeId} stays, as GoodVibes did not make it.`,
        resourceId: storeId,
      });
    } else {
      try {
        const api = await ensureClient();
        const ssRes = await ignoreNotFound(() => api.deleteSecretsStore(accountId, storeId));
        secretsStoreDeleted = true;
        steps.push({
          name: 'delete-secrets-store',
          status: 'ok',
          message:
            ssRes === 'deleted'
              ? `Deleted Secrets Store ${storeId}.`
              : `Secrets Store ${storeId} was already removed (404).`,
          resourceId: storeId,
        });
        if (sameAccountProvisioned && nextProvisioned) {
          const { secretsStore: _removed, ...rest } = nextProvisioned;
          void _removed;
          nextProvisioned = rest;
        }
      } catch (err) {
        steps.push({
          name: 'delete-secrets-store',
          status: 'warning',
          message: `The Secrets Store ${storeId} could not be deleted: ${await formatDisableErr(err)}`,
          resourceId: storeId,
        });
      }
    }
  }

  if (input.deleteR2 && accountId && sameAccountProvisioned?.r2?.bucketName) {
    const bucketName = sameAccountProvisioned.r2.bucketName;
    if (sameAccountProvisioned.r2.adopted) {
      steps.push({
        name: 'delete-r2-bucket',
        status: 'warning',
        message: `The R2 bucket ${bucketName} stays, as GoodVibes did not make it.`,
        resourceId: bucketName,
      });
    } else {
      try {
        const api = await ensureClient();
        const r2Res = await ignoreNotFound(() => api.deleteR2Bucket(accountId, bucketName));
        steps.push({
          name: 'delete-r2-bucket',
          status: 'ok',
          message:
            r2Res === 'deleted'
              ? `Deleted R2 bucket ${bucketName}.`
              : `R2 bucket ${bucketName} was already removed (404).`,
          resourceId: bucketName,
        });
        if (sameAccountProvisioned && nextProvisioned) {
          const { r2: _removed, ...rest } = nextProvisioned;
          void _removed;
          nextProvisioned = rest;
        }
      } catch (err) {
        steps.push({
          name: 'delete-r2-bucket',
          status: 'warning',
          message: `The R2 bucket ${bucketName} could not be deleted: ${await formatDisableErr(err)}`,
          resourceId: bucketName,
        });
      }
    }
  }

  let kvDeleted = false;
  const targetKvId = sameAccountProvisioned?.kv?.namespaceId || sameAccountConfig?.kvNamespaceId || '';
  const kvAdopted = Boolean(
    sameAccountProvisioned?.kv?.adopted || !sameAccountProvisioned?.kv?.namespaceId,
  );
  if (input.deleteKv && accountId && targetKvId) {
    const nsId = targetKvId;
    if (kvAdopted) {
      steps.push({
        name: 'delete-kv-namespace',
        status: 'warning',
        message: `The KV namespace ${nsId} stays, as GoodVibes did not make it.`,
        resourceId: nsId,
      });
    } else {
      try {
        const api = await ensureClient();
        const kvRes = await ignoreNotFound(() => api.deleteKvNamespace(accountId, nsId));
        kvDeleted = true;
        steps.push({
          name: 'delete-kv-namespace',
          status: 'ok',
          message:
            kvRes === 'deleted'
              ? `Deleted KV namespace ${nsId}.`
              : `KV namespace ${nsId} was already removed (404).`,
          resourceId: nsId,
        });
        if (sameAccountProvisioned && nextProvisioned) {
          const { kv: _removed, ...rest } = nextProvisioned;
          void _removed;
          nextProvisioned = rest;
        }
      } catch (err) {
        steps.push({
          name: 'delete-kv-namespace',
          status: 'warning',
          message: `The KV namespace ${nsId} could not be deleted: ${await formatDisableErr(err)}`,
          resourceId: nsId,
        });
      }
    }
  }

  if (input.deleteQueues && accountId && sameAccountProvisioned?.queues) {
    const qInfo = sameAccountProvisioned.queues;
    let mainDeleted = !qInfo.queueId;
    let dlqDeleted = !qInfo.deadLetterQueueId;
    if (qInfo.queueId) {
      if (qInfo.queueAdopted) {
        steps.push({
          name: 'delete-queue',
          status: 'warning',
          message: `The queue ${qInfo.queueName} stays, as GoodVibes did not make it.`,
          resourceId: qInfo.queueId,
        });
      } else {
        try {
          const api = await ensureClient();
          const qRes = await ignoreNotFound(() => api.deleteQueue(accountId, qInfo.queueId));
          mainDeleted = true;
          steps.push({
            name: 'delete-queue',
            status: 'ok',
            message:
              qRes === 'deleted'
                ? `Deleted Queue ${qInfo.queueName}.`
                : `Queue ${qInfo.queueName} was already removed (404).`,
            resourceId: qInfo.queueId,
          });
        } catch (err) {
          steps.push({
            name: 'delete-queue',
            status: 'warning',
            message: `The queue ${qInfo.queueName} could not be deleted: ${await formatDisableErr(err)}`,
            resourceId: qInfo.queueId,
          });
        }
      }
    }
    if (qInfo.deadLetterQueueId) {
      if (qInfo.deadLetterQueueAdopted) {
        steps.push({
          name: 'delete-dead-letter-queue',
          status: 'warning',
          message: `The queue ${qInfo.deadLetterQueueName} stays, as GoodVibes did not make it.`,
          resourceId: qInfo.deadLetterQueueId,
        });
      } else {
        try {
          const api = await ensureClient();
          const dlqRes = await ignoreNotFound(() => api.deleteQueue(accountId, qInfo.deadLetterQueueId));
          dlqDeleted = true;
          steps.push({
            name: 'delete-dead-letter-queue',
            status: 'ok',
            message:
              dlqRes === 'deleted'
                ? `Deleted dead-letter Queue ${qInfo.deadLetterQueueName}.`
                : `Dead-letter Queue ${qInfo.deadLetterQueueName} was already removed (404).`,
            resourceId: qInfo.deadLetterQueueId,
          });
        } catch (err) {
          steps.push({
            name: 'delete-dead-letter-queue',
            status: 'warning',
            message: `The queue ${qInfo.deadLetterQueueName} could not be deleted: ${await formatDisableErr(err)}`,
            resourceId: qInfo.deadLetterQueueId,
          });
        }
      }
    }
    if (sameAccountProvisioned && nextProvisioned?.queues) {
      if (mainDeleted && dlqDeleted) {
        const { queues: _removed, ...rest } = nextProvisioned;
        void _removed;
        nextProvisioned = rest;
      } else {
        nextProvisioned = {
          ...nextProvisioned,
          queues: {
            ...nextProvisioned.queues,
            ...(mainDeleted ? { queueId: '' } : {}),
            ...(dlqDeleted ? { deadLetterQueueId: '' } : {}),
          },
        };
      }
    }
  }

  if (accountId && (input.disableCron || input.disableWorkerSubdomain)) {
    const workerName = cleanString(input.workerName) || sameAccountProvisioned?.worker?.name || sameAccountConfig?.workerName || '';
    const workerAdopted = Boolean(
      !sameAccountProvisioned?.worker?.name
        || sameAccountProvisioned.worker.adopted
        || sameAccountProvisioned.worker.name !== workerName,
    );
    if (workerAdopted && workerName) {
      steps.push({
        name: 'disable-worker',
        status: 'warning',
        message: `The Worker ${workerName} stays as it is, as GoodVibes did not make it.`,
        resourceId: workerName,
      });
    } else {
      if (input.disableCron && workerName) {
        try {
          const api = await ensureClient();
          await ignoreNotFound(() => api.updateWorkerSchedules(accountId, workerName, []));
          steps.push({ name: 'disable-worker-cron', status: 'ok', message: `Cleared cron schedules for ${workerName}.` });
        } catch (err) {
          steps.push({
            name: 'disable-worker-cron',
            status: 'warning',
            message: `The Worker ${workerName} still runs at its times: ${await formatDisableErr(err)}`,
          });
        }
      }
      if (input.disableWorkerSubdomain && workerName) {
        try {
          const api = await ensureClient();
          await ignoreNotFound(() => api.disableWorkerSubdomain(accountId, workerName));
          steps.push({ name: 'disable-worker-subdomain', status: 'ok', message: `Disabled workers.dev subdomain for ${workerName}.` });
        } catch (err) {
          steps.push({
            name: 'disable-worker-subdomain',
            status: 'warning',
            message: `The Worker ${workerName} can still be reached at workers.dev: ${await formatDisableErr(err)}`,
          });
        }
      }
      if (workerName) {
        try {
          const api = await ensureClient();
          await ignoreNotFound(() => api.deleteWorkerSecret(accountId, workerName, WORKER_OPERATOR_TOKEN_SECRET));
        } catch (err) {
          steps.push({
            name: 'delete-worker-secret',
            status: 'warning',
            message: `The key in the Worker ${workerName} could not be deleted: ${await formatDisableErr(err)}`,
          });
        }
      }
    }
  }

  // What a set-up that broke off had begun goes too, whatever leads here before its sign-in. The value of a key that was
  // only begun is lost, so that one is of no use to anybody.
  const begun = ctx.state.begunIn(accountId);
  const inUse = ctx.operationalTokens.readRecord()?.tokenId;
  const begunKinds: readonly (readonly [BegunKind, boolean | undefined])[] = [
    ['dns-record', input.deleteDns],
    ['tunnel', input.deleteTunnel],
    ['access-app', input.deleteAccess],
    ['service-token', input.deleteAccess],
    ['secrets-store', input.deleteSecretsStore],
    ['r2', input.deleteR2],
    ['kv', input.deleteKv],
    ['queue', input.deleteQueues],
    ['key', input.deleteTunnel || input.deleteAccess || input.revokeOperationalToken],
  ];
  for (const [kind, isDeleted] of begunKinds) {
    if (!isDeleted) continue;
    const leadsHere = dnsStillPresent || tunnelIngressStillLive || begun.all('dns-record').length > 0 || begun.all('tunnel').length > 0;
    for (const thing of begun.all(kind)) {
      const what = describeBegun(thing);
      if (kind === 'access-app' && leadsHere) {
        steps.push({ name: 'delete-begun', status: 'warning', message: `${what} stays, so that GoodVibes is not open to everybody: its DNS record or the tunnel is still there.` });
        continue;
      }
      try {
        const wasThere = await removeBegun(await ensureClient(), inUse ? { ...thing, others: [...thing.others ?? [], inUse] } : thing);
        begun.drop(kind, thing.name);
        const message = !wasThere
          ? `${what} is not at Cloudflare.`
          : thing.isUnclear
            ? `${what} was made after all and is deleted.`
            : `${what} was not finished and is deleted.`;
        steps.push({ name: 'delete-begun', status: 'ok', message });
      } catch (err) {
        steps.push({ name: 'delete-begun', status: 'warning', message: `${what} could not be deleted: ${await formatDisableErr(err)}` });
      }
    }
  }

  let opTokenRevoked = false;
  if (input.revokeOperationalToken) {
    const opRecord = ctx.operationalTokens.readRecord();
    if (opRecord && (!accountId || opRecord.accountId === accountId)) {
      try {
        const bootstrapToken = cleanString(input.bootstrapToken);
        let revClient: CloudflareApiClient;
        if (bootstrapToken) {
          const rev = await createClientForToken(ctx, bootstrapToken);
          revClient = rev.client;
          cachedDisableSecrets = rev.baseSecrets;
        } else {
          revClient = await ensureClient();
        }
        const revRes = await ignoreNotFound(() => revClient.revokeUserToken(opRecord.tokenId));
        ctx.operationalTokens.clearRecord();
        await ctx.operationalTokens.deleteSecret(CLOUDFLARE_OPERATIONAL_TOKEN_KEY);
        opTokenRevoked = true;
        steps.push({
          name: 'revoke-operational-token',
          status: 'ok',
          message:
            revRes === 'deleted'
              ? `Revoked operational token ${opRecord.tokenId}.`
              : `Operational token ${opRecord.tokenId} was already revoked (404).`,
          resourceId: opRecord.tokenId,
        });
      } catch (err) {
        steps.push({
          name: 'revoke-operational-token',
          status: 'warning',
          message: `GoodVibes' own key (${opRecord.tokenId}) could not be deleted at Cloudflare: ${await formatDisableErr(err)}`,
          resourceId: opRecord.tokenId,
        });
      }
    }
  }

  const clearedVaultKeys = new Set<string>();
  if (input.clearVaultSecrets) {
    if (!ctx.secretStore?.delete) {
      steps.push({
        name: 'clear-vault-secrets',
        status: 'warning',
        message: 'The saved keys for Cloudflare could not be deleted here.',
      });
    } else {
      const keysToClear = new Set<string>(CLOUDFLARE_VAULT_SECRET_KEYS);
      for (const ref of [
        config.apiTokenRef,
        config.tunnelTokenRef,
        config.accessServiceTokenRef,
        config.workerTokenRef,
        config.workerClientTokenRef,
      ]) {
        const customKey = extractVaultSecretKey(ref);
        if (customKey) keysToClear.add(customKey);
      }
      const failedKeys: string[] = [];
      for (const key of keysToClear) {
        try {
          await ctx.secretStore.delete(key);
          clearedVaultKeys.add(key);
        } catch {
          failedKeys.push(key);
        }
      }
      const preserveOpRecordForRetry =
        Boolean(input.revokeOperationalToken) && !opTokenRevoked && ctx.operationalTokens.readRecord() !== null;
      if (clearedVaultKeys.has(CLOUDFLARE_OPERATIONAL_TOKEN_KEY) && !preserveOpRecordForRetry) {
        ctx.operationalTokens.clearRecord();
      }
      steps.push({
        name: 'clear-vault-secrets',
        status: failedKeys.length === 0 ? 'ok' : 'warning',
        message:
          failedKeys.length === 0
            ? 'Cleared Cloudflare secrets from vault.'
            : `These saved keys for Cloudflare could not be deleted here: ${failedKeys.join(', ')}.`,
      });
    }
  }

  if (input.persistConfig !== false) {
    const apiTokenVaultKey = extractVaultSecretKey(config.apiTokenRef);
    const shouldClearRef = (ref: string, defaultKeys: readonly string[]): boolean => {
      const refKey = extractVaultSecretKey(ref);
      if (refKey) return clearedVaultKeys.has(refKey);
      if (cleanString(ref).length > 0) return false;
      return defaultKeys.every((k) => clearedVaultKeys.has(k));
    };
    const shouldClearApiTokenRef = shouldClearRef(config.apiTokenRef, [
      CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
      CLOUDFLARE_API_TOKEN_KEY,
    ]);
    const shouldClearTunnelTokenRef = shouldClearRef(config.tunnelTokenRef, [CLOUDFLARE_TUNNEL_TOKEN_KEY]);
    const shouldClearAccessTokenRef = shouldClearRef(config.accessServiceTokenRef, [CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY]);
    const shouldClearWorkerOpRef = shouldClearRef(config.workerTokenRef, [CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY]);
    const shouldClearWorkerClientRef = shouldClearRef(config.workerClientTokenRef, [CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY]);

    const accessFullyCleared = Boolean(
      input.deleteAccess
        && (!accessAppId || accessAppDeleted)
        && remainingRetiredAccessAppIds.length === 0
        && (!accessServiceTokenId || accessServiceTokenDeleted)
        && remainingRetiredServiceTokenIds.length === 0
        && (!sameAccountProvisioned || !nextProvisioned?.access),
    );

    ctx.state.runInTransaction(() => {
      if (tunnelDeleted && deletedTunnelId) {
        ctx.state.deleteTunnel(deletedTunnelId, accountId || undefined);
      }
      for (const retiredTid of deletedRetiredTunnelIds) {
        ctx.state.deleteTunnel(retiredTid, accountId || undefined);
      }
      ctx.state.updateConfig({
        enabled: false,
        ...(sameAccountConfig && tunnelDeleted ? { tunnelId: '', tunnelTokenRef: '' } : {}),
        ...(sameAccountConfig && kvDeleted ? { kvNamespaceId: '' } : {}),
        ...(sameAccountConfig && secretsStoreDeleted ? { secretsStoreId: '' } : {}),
        ...(sameAccountConfig && input.deleteAccess && accessAppDeleted ? { accessAppId: '', accessAppAud: '' } : {}),
        ...(sameAccountConfig && input.deleteAccess && accessServiceTokenDeleted ? { accessServiceTokenId: '', accessServiceTokenRef: '' } : {}),
        ...(sameAccountConfig && accessFullyCleared ? { accessTeamDomain: '' } : {}),
        ...(sameAccountConfig
        && input.revokeOperationalToken
        && opTokenRevoked
        && apiTokenVaultKey === CLOUDFLARE_OPERATIONAL_TOKEN_KEY
          ? { apiTokenRef: '' }
          : {}),
        ...(input.clearVaultSecrets
          ? {
              ...(shouldClearApiTokenRef ? { apiTokenRef: '' } : {}),
              ...(shouldClearTunnelTokenRef ? { tunnelTokenRef: '' } : {}),
              ...(shouldClearAccessTokenRef ? { accessServiceTokenRef: '' } : {}),
              ...(shouldClearWorkerOpRef ? { workerTokenRef: '' } : {}),
              ...(shouldClearWorkerClientRef ? { workerClientTokenRef: '' } : {}),
            }
          : {}),
      });
      if (sameAccountProvisioned !== null) {
        ctx.state.replaceProvisioned(nextProvisioned);
      }
    });
  }

  return {
    ok: true,
    steps,
    remainingDeployed: describeDeployedResources(nextProvisioned, ctx.state.readBegun()),
  };
}
