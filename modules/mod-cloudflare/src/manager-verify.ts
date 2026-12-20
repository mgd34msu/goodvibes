import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafePublicHttpsUrl,
  assertSafeServiceBaseUrl,
  pinnedHttpRequestAnyAddress,
  readBoundedTextStrict,
  resolveSafePublicDestination,
} from '@goodvibes/sandbox';
import { CLOUDFLARE_OPERATIONAL_TOKEN_KEY } from './constants.ts';
import { cleanString, normalizeHostname } from './hostnames.ts';
import { describeDeployedResources } from './provisioned.ts';
import {
  extractVaultSecretKey,
  isOperationalTokenExpired,
  resolveApiToken,
  resolveTunnelToken,
  resolveWorkerClientToken,
  resolveWorkerOperatorToken,
} from './token-resolvers.ts';
import {
  CloudflareControlPlaneError,
  type CloudflareAccessJwtVerifyResult,
  type CloudflareControlPlaneStatus,
  type CloudflareTunnelConnectorStatus,
  type CloudflareVerifyInput,
  type CloudflareVerifyResult,
} from './types.ts';
import { buildTokenResolverContext, type CloudflareManagerRuntimeContext } from './manager-token-ops.ts';

export async function statusOperation(ctx: CloudflareManagerRuntimeContext): Promise<CloudflareControlPlaneStatus> {
  const config = ctx.state.readConfig();
  const provisioned = ctx.state.readProvisioned();
  const record = provisioned && provisioned.accountId === config.accountId ? provisioned : null;
  const tokenCtx = buildTokenResolverContext(ctx);
  const [apiToken, opSecret, workerToken, workerClientToken] = await Promise.all([
    resolveApiToken(tokenCtx, { accountId: config.accountId }),
    ctx.operationalTokens.readSecret(),
    resolveWorkerOperatorToken(tokenCtx),
    resolveWorkerClientToken(tokenCtx),
  ]);
  const connectorStatus = ctx.connector.status();
  const opRecord = ctx.operationalTokens.readRecord();
  const opMatchesAccount = !opRecord || !config.accountId || opRecord.accountId === config.accountId;
  const opExpired = isOperationalTokenExpired(opRecord, ctx.nowFn());

  const configured = {
    accountId: config.accountId.length > 0,
    apiToken: apiToken.value !== null,
    operationalToken: opSecret !== null && opMatchesAccount && !opExpired,
    zone: config.zoneId.length > 0 || config.zoneName.length > 0,
    workerName: Boolean(record?.worker),
    daemonBaseUrl: config.daemonBaseUrl.length > 0,
    daemonHostname: config.daemonHostname.length > 0,
    workerBaseUrl: config.workerBaseUrl.length > 0,
    workerHostname: config.workerHostname.length > 0,
    queueName: Boolean(record?.queues?.queueId),
    deadLetterQueueName: Boolean(record?.queues?.deadLetterQueueId),
    workerToken: workerToken.value !== null,
    workerClientToken: workerClientToken.value !== null,
    tunnel: Boolean(record?.tunnel?.id),
    access: Boolean(record?.access?.appId),
    kv: Boolean(record?.kv?.namespaceId),
    durableObjects: Boolean(record?.durableObjects),
    r2: Boolean(record?.r2?.bucketName),
    secretsStore: Boolean(record?.secretsStore?.storeId),
  };

  const warnings: string[] = [];
  if (
    opRecord
    && opMatchesAccount
    && opExpired
    && (opSecret !== null || extractVaultSecretKey(config.apiTokenRef) === CLOUDFLARE_OPERATIONAL_TOKEN_KEY)
  ) {
    warnings.push(
      `Cloudflare operational token (${opRecord.tokenId}) expired on ${opRecord.expiresOn}; mint a new operational token or configure a fallback API token.`,
    );
  }
  if (config.enabled && !configured.apiToken) {
    warnings.push('Cloudflare is enabled but no API token is configured.');
  }
  if (configured.tunnel && connectorStatus.state !== 'connected') {
    warnings.push(`Cloudflare Tunnel connector is ${connectorStatus.state}: ${connectorStatus.detail}`);
  }
  const statusActiveHost = normalizeHostname(record?.tunnel?.hostname || config.daemonHostname || '');
  const statusAccessHost = normalizeHostname(record?.access?.hostname || '');
  if (record?.access?.appId && statusActiveHost && statusAccessHost && statusAccessHost !== statusActiveHost) {
    warnings.push(
      `Cloudflare Access application (${record.access.appId}) protects ${statusAccessHost}, which does not match active daemon hostname ${statusActiveHost}.`,
    );
  }

  const ready =
    config.enabled
    && configured.accountId
    && configured.apiToken
    && (!configured.tunnel || connectorStatus.state === 'connected');

  return {
    enabled: config.enabled,
    ready,
    credentialTier: apiToken.tier,
    configured,
    config,
    warnings,
    deployed: describeDeployedResources(record),
    tunnelConnector: connectorStatus,
  };
}

export async function verifyAccessJwtOperation(
  ctx: CloudflareManagerRuntimeContext,
  jwt: string,
  options?: {
    readonly teamDomain?: string | undefined;
    readonly expectedAud?: string | undefined;
    readonly clockSkewSeconds?: number | undefined;
    readonly nowMs?: number | undefined;
  },
): Promise<CloudflareAccessJwtVerifyResult> {
  const config = ctx.state.readConfig();
  const teamDomain = cleanString(options?.teamDomain) || config.accessTeamDomain;
  const expectedAud = cleanString(options?.expectedAud) || config.accessAppAud;
  return ctx.jwtVerifier.verifyJwt(jwt, {
    teamDomain,
    expectedAud,
    clockSkewSeconds: options?.clockSkewSeconds,
    nowMs: options?.nowMs,
  });
}

export async function verifyOperation(
  ctx: CloudflareManagerRuntimeContext,
  input: CloudflareVerifyInput = {},
): Promise<CloudflareVerifyResult> {
  const config = ctx.state.readConfig();
  const connectorStatus = ctx.connector.status();

  let workerHealth: CloudflareVerifyResult['workerHealth'];
  const targetWorkerBaseUrl = cleanString(input.workerBaseUrl) || cleanString(config.workerBaseUrl);
  if (targetWorkerBaseUrl) {
    let tokenToSend: string | null = cleanString(input.workerClientToken) || null;
    let resp: Response | undefined;
    try {
      const normalizedBase = assertSafeServiceBaseUrl(targetWorkerBaseUrl, 'Cloudflare Worker base URL');
      const parsedBase = assertSafePublicHttpsUrl(normalizedBase);
      const healthUrl = new URL(`${parsedBase.origin}${parsedBase.pathname.replace(/\/+$/, '')}/batch/health`);
      const verifiedHealthUrl = assertSafePublicHttpsUrl(healthUrl.toString());

      if (!tokenToSend && cleanString(config.workerBaseUrl)) {
        try {
          const configuredOrigin = new URL(
            assertSafeServiceBaseUrl(config.workerBaseUrl, 'Configured Cloudflare Worker base URL'),
          ).origin;
          if (configuredOrigin === verifiedHealthUrl.origin) {
            tokenToSend = (await resolveWorkerClientToken(buildTokenResolverContext(ctx))).value;
          }
        } catch {
          // Invalid configured URL -> never send stored token
        }
      }

      const headers: Record<string, string> = { accept: 'application/json' };
      if (tokenToSend) {
        headers['authorization'] = `Bearer ${tokenToSend}`;
      }
      const signal = AbortSignal.timeout(10_000);
      const usePinnedRealSocket = ctx.fetchImpl === fetch;
      if (usePinnedRealSocket || ctx.dnsLookupFn) {
        const dest = await resolveSafePublicDestination(verifiedHealthUrl.toString(), ctx.dnsLookupFn, {
          requireHttps: true,
        });
        if (usePinnedRealSocket) {
          resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
            method: 'GET',
            headers,
            signal,
          });
        } else {
          resp = await ctx.fetchImpl(dest.url.toString(), {
            method: 'GET',
            redirect: 'manual',
            headers,
            signal,
          });
        }
      } else {
        resp = await ctx.fetchImpl(verifiedHealthUrl.toString(), {
          method: 'GET',
          redirect: 'manual',
          headers,
          signal,
        });
      }

      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        workerHealth = {
          ok: false,
          status: resp.status,
          error: `Cloudflare Worker health check refused HTTP ${resp.status} redirect`,
        };
      } else {
        await readBoundedTextStrict(resp, 64 * 1024, 'Cloudflare Worker health');
        workerHealth = resp.ok
          ? { ok: true, status: resp.status }
          : { ok: false, status: resp.status, error: `Cloudflare Worker health check failed: HTTP ${resp.status}` };
      }
    } catch (err) {
      if (resp) {
        await resp.body?.cancel().catch(() => {});
      }
      const extraSecrets = [
        ...(tokenToSend ? [tokenToSend] : []),
        ...(ctx.getExtraSecrets ? ctx.getExtraSecrets() : []),
      ];
      const safeMsg = redactLocalText(err instanceof Error ? err.message : String(err), extraSecrets);
      workerHealth = { ok: false, status: 0, error: safeMsg };
    }
  }

  let accessJwtResult: CloudflareVerifyResult['accessJwt'];
  if (cleanString(input.accessJwt)) {
    try {
      const res = await verifyAccessJwtOperation(ctx, cleanString(input.accessJwt), {
        teamDomain: input.accessTeamDomain,
        expectedAud: input.accessAud,
      });
      accessJwtResult = { ok: true, identity: res.identity };
    } catch (err) {
      accessJwtResult = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  const ok = (workerHealth ? workerHealth.ok : true)
    && (accessJwtResult ? accessJwtResult.ok : true)
    && (connectorStatus.state === 'connected' || connectorStatus.state === 'not-configured');

  return {
    ok,
    ...(workerHealth ? { workerHealth } : {}),
    ...(accessJwtResult ? { accessJwt: accessJwtResult } : {}),
    tunnelConnector: connectorStatus,
  };
}

export async function startConnectorOperation(
  ctx: CloudflareManagerRuntimeContext,
  input?: { readonly tunnelId?: string | undefined; readonly token?: string | undefined },
): Promise<CloudflareTunnelConnectorStatus> {
  if (ctx.isDisposed()) {
    throw new CloudflareControlPlaneError(
      'Cannot start cloudflared connector after CloudflareControlPlaneManager has been disposed.',
      'CLOUDFLARE_MANAGER_DISPOSED',
      409,
    );
  }
  const config = ctx.state.readConfig();
  const provisioned = ctx.state.readProvisioned();
  const sameAccountProvisioned =
    provisioned && (!config.accountId || provisioned.accountId === config.accountId) ? provisioned : null;
  const accessConfiguredOrAttempted = Boolean(
    sameAccountProvisioned?.access !== undefined
      || cleanString(config.accessAppId).length > 0
      || cleanString(config.accessServiceTokenId).length > 0
      || cleanString(config.accessTeamDomain).length > 0,
  );
  const accessAppReady = Boolean(
    cleanString(config.accessAppId).length > 0 || cleanString(sameAccountProvisioned?.access?.appId).length > 0,
  );
  const activeTunnelHost = normalizeHostname(sameAccountProvisioned?.tunnel?.hostname || '');
  const activeConfigHost = normalizeHostname(config.daemonHostname || '');
  const activeDaemonHostname = activeTunnelHost || activeConfigHost;
  const accessHostname = normalizeHostname(sameAccountProvisioned?.access?.hostname || '');
  const accessHostnameMismatch = Boolean(
    (activeDaemonHostname.length > 0 && sameAccountProvisioned?.access !== undefined && accessHostname !== activeDaemonHostname)
      || (activeTunnelHost.length > 0 && accessHostname.length > 0 && accessHostname !== activeTunnelHost)
      || (activeConfigHost.length > 0 && accessHostname.length > 0 && accessHostname !== activeConfigHost),
  );
  if (accessConfiguredOrAttempted && (!accessAppReady || accessHostnameMismatch)) {
    throw new CloudflareControlPlaneError(
      accessHostnameMismatch
        ? `Cannot start cloudflared connector: Zero Trust Access protects "${accessHostname || 'unknown'}" which does not match active daemon hostname "${activeDaemonHostname}".`
        : 'Cannot start cloudflared connector: Zero Trust Access is configured/requested but no Access application is active.',
      'CLOUDFLARE_ACCESS_NOT_READY',
      409,
    );
  }
  const tunnelId = cleanString(input?.tunnelId) || config.tunnelId;
  const token = cleanString(input?.token) || (await resolveTunnelToken(buildTokenResolverContext(ctx))).value || '';
  if (ctx.isDisposed()) {
    throw new CloudflareControlPlaneError(
      'Cannot start cloudflared connector after CloudflareControlPlaneManager has been disposed.',
      'CLOUDFLARE_MANAGER_DISPOSED',
      409,
    );
  }
  if (!tunnelId || !token) {
    throw new CloudflareControlPlaneError(
      'Cannot start cloudflared connector: tunnelId and vault tunnel token are required.',
      'CLOUDFLARE_TUNNEL_NOT_CONFIGURED',
      400,
    );
  }
  return ctx.connector.start({ tunnelId, token });
}
