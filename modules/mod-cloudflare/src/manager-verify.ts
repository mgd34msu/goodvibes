import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafePublicHttpsUrl,
  assertSafeServiceBaseUrl,
  readBoundedTextStrict,
} from '@goodvibes/sandbox';
import { CLOUDFLARE_OPERATIONAL_TOKEN_KEY } from './constants.ts';
import { cleanString, normalizeHostname, shownHostname } from './hostnames.ts';
import { saidBy } from './idempotent-create.ts';
import { requestPublic } from './request.ts';
import { isOwnIngressRule } from './resources.ts';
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
  cloudflareIsOver,
  type CloudflareAccessJwtVerifyResult,
  type CloudflareControlPlaneStatus,
  type CloudflareTunnelConnectorStatus,
  type CloudflareVerifyInput,
  type CloudflareVerifyResult,
} from './types.ts';
import { buildTokenResolverContext, createClientWithSecrets, tunnelTarget, type CloudflareManagerRuntimeContext } from './manager-token-ops.ts';
import { wantedTunnelName } from './own-tunnel.ts';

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
      `GoodVibes' key for Cloudflare ran out on ${opRecord.expiresOn}. Make a new one.`,
    );
  }
  if (config.enabled && !configured.apiToken) {
    warnings.push('Cloudflare is switched on, but GoodVibes has no key for it.');
  }
  if (configured.tunnel && connectorStatus.state !== 'connected') {
    warnings.push(`The tunnel is not open. ${connectorStatus.detail}`);
  }
  if (!config.enabled && config.daemonHostname && connectorStatus.state === 'connected') {
    warnings.push(
      `GoodVibes answers nobody at ${shownHostname(config.daemonHostname)}, because it is switched off here, or Cloudflare no longer asks for a sign-in there. Set it up again.`,
    );
  }
  const statusActiveHost = normalizeHostname(record?.tunnel?.hostname || config.daemonHostname || '');
  const statusAccessHost = normalizeHostname(record?.access?.hostname || '');
  if (record?.access?.appId && statusActiveHost && statusAccessHost && statusAccessHost !== statusActiveHost) {
    warnings.push(
      `Cloudflare asks for a sign-in at ${shownHostname(statusAccessHost)}, but not at ${shownHostname(statusActiveHost)}, which leads to GoodVibes.`,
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
    ...(opRecord ? { operationalTokenName: opRecord.tokenName } : {}),
    // Without a tunnel yet it is the name that the next one gets.
    config: config.tunnelId ? config : { ...config, tunnelName: wantedTunnelName({ kept: config.tunnelName, hasTunnel: false, computer: ctx.computer }).name },
    tunnelTarget: tunnelTarget(ctx),
    warnings,
    deployed: ctx.state.deployedThings(config.accountId),
    tunnelConnector: connectorStatus,
  };
}

/** The team that the sign-ins are made by. Its name can be changed at Cloudflare, so the one found earlier only counts where Cloudflare doesn't tell. */
async function findAccessTeam(ctx: CloudflareManagerRuntimeContext): Promise<string> {
  const { accountId, accessTeamDomain, accessTeamFound } = ctx.state.readConfig();
  if (accessTeamDomain || !accountId) return accessTeamDomain || accessTeamFound;
  const team = await createClientWithSecrets(ctx, { accountId })
    .then(({ client }) => client.readAccessTeam(accountId))
    .catch(() => accessTeamFound);
  if (team !== accessTeamFound && !ctx.isDisposed() && ctx.state.readConfig().accountId === accountId) {
    ctx.state.updateConfig({ accessTeamFound: team });
  }
  return team;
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
  const teamDomain = cleanString(options?.teamDomain) || await findAccessTeam(ctx);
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
      const normalizedBase = assertSafeServiceBaseUrl(targetWorkerBaseUrl, 'the address of the Cloudflare Worker');
      const parsedBase = assertSafePublicHttpsUrl(normalizedBase);
      const healthUrl = new URL(`${parsedBase.origin}${parsedBase.pathname.replace(/\/+$/, '')}/batch/health`);
      const verifiedHealthUrl = assertSafePublicHttpsUrl(healthUrl.toString());

      if (!tokenToSend && cleanString(config.workerBaseUrl)) {
        try {
          const configuredOrigin = new URL(
            assertSafeServiceBaseUrl(config.workerBaseUrl, 'the address of the Cloudflare Worker'),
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
      resp = await requestPublic('The Worker', verifiedHealthUrl, { method: 'GET', headers }, ctx);
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        workerHealth = {
          ok: false,
          status: resp.status,
          error: `The Worker sends to another address (HTTP ${resp.status}) instead of answering.`,
        };
      } else {
        await readBoundedTextStrict(resp, 64 * 1024, 'The answer of the Worker');
        workerHealth = resp.ok
          ? { ok: true, status: resp.status }
          : { ok: false, status: resp.status, error: `The Worker answered with an error (HTTP ${resp.status}).` };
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

/** GoodVibes answers at its name again after it was switched off, unless the sign-in that stood in front of it is gone. */
export async function switchOnAgain(ctx: CloudflareManagerRuntimeContext): Promise<void> {
  const { enabled, accountId, daemonHostname, accessAppId } = ctx.state.readConfig();
  if (enabled || !daemonHostname) return;
  const provisioned = ctx.state.readProvisioned();
  const appId = (provisioned?.accountId === accountId && provisioned.access?.appId) || accessAppId;
  if (appId) {
    // What Cloudflare can't be asked about is as it was left.
    const isAsked = await createClientWithSecrets(ctx, { accountId })
      .then(({ client }) => client.isAskedAt(accountId, appId, daemonHostname))
      .catch(() => true);
    if (!isAsked || ctx.isDisposed()) return;
  }
  ctx.state.updateConfig({ enabled: true });
}

const sameAddress = (one: string, other: string): boolean => one.replace(/\/+$/, '') === other.replace(/\/+$/, '');

/**
 * GoodVibes can have another port than when its name was set up. The name is led there then, unless it leads to an address
 * that was chosen for it, here or at Cloudflare. Returns why it still leads to the earlier port.
 */
export async function leadToOwnPort(ctx: CloudflareManagerRuntimeContext): Promise<string | undefined> {
  const provisioned = ctx.state.readProvisioned();
  const tunnel = provisioned?.accountId === ctx.state.readConfig().accountId ? provisioned.tunnel : undefined;
  const here = tunnelTarget(ctx);
  if (!provisioned || !tunnel?.hostname || !tunnel.serviceUrl || here !== ctx.getLocalUrl?.() || sameAddress(tunnel.serviceUrl, here)) return undefined;
  if (ctx.isDisposed() || ctx.connector.status().tunnelId !== tunnel.id) return undefined;
  const hostname = normalizeHostname(tunnel.hostname);
  try {
    const { client } = await createClientWithSecrets(ctx, { accountId: provisioned.accountId });
    const { ingress } = await client.readTunnelConfiguration(provisioned.accountId, tunnel.id);
    const service = ingress.find((rule) => isOwnIngressRule(rule, new Set([hostname])))?.service ?? '';
    if (!sameAddress(service, here)) {
      if (!sameAddress(service, tunnel.serviceUrl)) return undefined;
      await client.setTunnelIngressRule(provisioned.accountId, tunnel.id, { hostname, service: here });
    }
  } catch (err) {
    return `${shownHostname(hostname)} still leads to ${tunnel.serviceUrl}, but GoodVibes is at ${here} now, and this could not be changed at Cloudflare: ${saidBy(err)}. Set it up again.`;
  }
  if (!ctx.isDisposed()) ctx.state.replaceProvisioned({ ...provisioned, tunnel: { ...tunnel, serviceUrl: here } });
  return undefined;
}

export async function startConnectorOperation(
  ctx: CloudflareManagerRuntimeContext,
  input?: { readonly tunnelId?: string | undefined; readonly token?: string | undefined },
): Promise<CloudflareTunnelConnectorStatus> {
  if (ctx.isDisposed()) throw cloudflareIsOver();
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
        ? `The tunnel was not opened: Cloudflare asks for a sign-in at ${shownHostname(accessHostname) || 'another name'}, but not at ${shownHostname(activeDaemonHostname)}, which leads to GoodVibes.`
        : 'The tunnel was not opened: Cloudflare asks for no sign-in yet. Set it up again.',
      'CLOUDFLARE_ACCESS_NOT_READY',
      409,
    );
  }
  const tunnelId = cleanString(input?.tunnelId) || config.tunnelId;
  const token = cleanString(input?.token) || (await resolveTunnelToken(buildTokenResolverContext(ctx))).value || '';
  if (ctx.isDisposed()) throw cloudflareIsOver();
  if (!tunnelId || !token) {
    throw new CloudflareControlPlaneError(
      'There is no tunnel yet, or its key is not saved here. Set up Cloudflare first.',
      'CLOUDFLARE_TUNNEL_NOT_CONFIGURED',
      400,
    );
  }
  return ctx.connector.start({ tunnelId, token });
}
