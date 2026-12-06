import { isIP } from 'node:net';
import { fetchWithTimeout } from '../utils/fetch-with-timeout.js';
import { cancelResponseBody, DEFAULT_MAX_RESPONSE_BYTES, readBoundedResponseJson, readBoundedResponseText } from '../utils/bounded-response.js';
import { classifyHostTrustTier } from '../tools/fetch/trust-tiers.js';
import { resolveCheckedAddresses } from '../tools/fetch/pinned-request.js';
import { pinnedFetch, type ResolvedAddress } from '../runtime/network/destination.js';
import { ProviderError } from '../types/errors.js';

/** Standard GitHub Copilot OAuth App client ID (public device-flow client, not a secret). */
export const DEFAULT_COPILOT_OAUTH_CLIENT_ID = 'Iv1.b507a08c87ecfe98'; // gitleaks:allow

export interface CopilotDeviceFlowStartOptions {
  /** GitHub host domain; defaults to 'github.com'. Set e.g. 'company.ghe.com' for GitHub Enterprise. */
  readonly domain?: string | undefined;
  readonly clientId?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface CopilotDeviceFlowChallenge {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly expiresIn: number;
  readonly interval: number;
  readonly domain: string;
  readonly clientId: string;
}

export interface CopilotDeviceFlowPollOptions {
  readonly fetchImpl?: typeof fetch | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Optional sleeper seam for tests; defaults to setTimeout wait. */
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  /** Maximum poll attempts before timing out. */
  readonly maxAttempts?: number | undefined;
}

export interface CopilotDeviceTokenResult {
  readonly accessToken: string;
  readonly tokenType: string;
  readonly scope: string;
  readonly domain: string;
}

const VALID_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const VALID_PUBLIC_TLD = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const DISALLOWED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.arpa',
  '.lan',
  '.intranet',
] as const;

export function normalizeGitHubDomain(raw?: string): string {
  const stripped = (raw ?? 'github.com')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/(?<!\.)\.+$/, '')
    .toLowerCase();
  const bare = stripped.startsWith('[') && stripped.endsWith(']') ? stripped.slice(1, -1) : stripped;
  const invalid = (detail?: string): never => {
    throw new ProviderError(
      `Invalid GitHub domain "${raw ?? ''}"${detail ? `: ${detail}` : ''}. Expected a public hostname like github.com or company.ghe.com.`,
      {
        category: 'config',
        provider: 'github-copilot',
        operation: 'auth',
        phase: 'request',
      },
    );
  };
  if (!stripped || stripped.includes(':') || stripped.includes('[') || stripped.includes(']') || isIP(bare) !== 0) {
    return invalid('IP addresses and ports are not allowed');
  }
  if (
    stripped === 'localhost'
    || DISALLOWED_HOST_SUFFIXES.some((suffix) => stripped.endsWith(suffix))
  ) {
    return invalid('local and internal hostnames are not allowed');
  }
  if (!VALID_DOMAIN.test(stripped)) {
    return invalid();
  }
  const tld = stripped.slice(stripped.lastIndexOf('.') + 1);
  if (!VALID_PUBLIC_TLD.test(tld)) {
    return invalid('hostname must end with a valid top-level domain');
  }
  const trust = classifyHostTrustTier(stripped);
  if (trust.tier === 'blocked' || trust.tier === 'localhost') {
    return invalid(trust.reason);
  }
  return stripped;
}

async function buildCopilotAuthFetch(
  url: string,
  domain: string,
  fetchImpl: typeof fetch | undefined,
): Promise<(targetUrl: string | URL | Request, targetInit?: RequestInit) => Promise<Response>> {
  if (fetchImpl) return fetchImpl;
  let checkedAddresses: readonly ResolvedAddress[];
  try {
    checkedAddresses = await resolveCheckedAddresses(url, {
      trustTierConfig: {},
      localhostApproved: false,
    });
  } catch (error) {
    throw new ProviderError(
      `GitHub Copilot auth request blocked for "${domain}": ${error instanceof Error ? error.message : String(error)}`,
      {
        category: 'config',
        provider: 'github-copilot',
        operation: 'auth',
        phase: 'request',
      },
    );
  }
  return (targetUrl, targetInit) => pinnedFetch(String(targetUrl), targetInit ?? {}, checkedAddresses);
}

/**
 * Start an interactive GitHub Copilot device-code OAuth login flow
 * (supports both github.com and GitHub Enterprise Server domains).
 */
export async function startCopilotDeviceFlow(
  options: CopilotDeviceFlowStartOptions = {},
): Promise<CopilotDeviceFlowChallenge> {
  options.signal?.throwIfAborted();
  const domain = normalizeGitHubDomain(options.domain);
  const clientId = options.clientId?.trim() || DEFAULT_COPILOT_OAUTH_CLIENT_ID;
  const deviceCodeUrl = `https://${domain}/login/device/code`;
  const doFetch = await buildCopilotAuthFetch(deviceCodeUrl, domain, options.fetchImpl);

  const res = await fetchWithTimeout(
    deviceCodeUrl,
    {
      method: 'POST',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'GoodVibes-Copilot-Auth/1.0',
      },
      body: JSON.stringify({
        client_id: clientId,
        scope: 'read:user',
      }),
      ...(options.signal ? { signal: options.signal } : {}),
    },
    15_000,
    doFetch,
  );

  if (!res.ok) {
    const body = await readBoundedResponseText(res, 64 * 1024, 'GitHub device-code').catch(async () => {
      await cancelResponseBody(res);
      return '';
    });
    throw new ProviderError(`GitHub device-code request failed (${res.status}): ${body.slice(0, 200)}`, {
      statusCode: res.status,
      provider: 'github-copilot',
      operation: 'auth',
      phase: 'request',
    });
  }

  const data = await readBoundedResponseJson<Record<string, unknown>>(res, DEFAULT_MAX_RESPONSE_BYTES, 'GitHub device-code');
  const deviceCode = typeof data['device_code'] === 'string' ? data['device_code'] : '';
  const userCode = typeof data['user_code'] === 'string' ? data['user_code'] : '';
  const verificationUri = typeof data['verification_uri'] === 'string'
    ? data['verification_uri']
    : `https://${domain}/login/device`;
  let verifiedOrigin = false;
  try {
    verifiedOrigin = new URL(verificationUri).origin === `https://${domain}`;
  } catch {
    verifiedOrigin = false;
  }
  if (!verifiedOrigin) {
    throw new ProviderError(
      `GitHub device-code response returned verification_uri "${verificationUri}" whose origin does not match https://${domain}.`,
      {
        statusCode: 502,
        provider: 'github-copilot',
        operation: 'auth',
        phase: 'response',
      },
    );
  }
  const expiresIn = typeof data['expires_in'] === 'number' && data['expires_in'] > 0 ? data['expires_in'] : 900;
  const interval = typeof data['interval'] === 'number' && data['interval'] > 0 ? data['interval'] : 5;

  if (!deviceCode || !userCode) {
    throw new ProviderError('GitHub device-code response did not include device_code and user_code.', {
      statusCode: 502,
      provider: 'github-copilot',
      operation: 'auth',
      phase: 'response',
    });
  }

  return { deviceCode, userCode, verificationUri, expiresIn, interval, domain, clientId };
}

/**
 * Poll GitHub's device-flow token endpoint until the owner completes sign-in,
 * denies access, or the device code expires.
 */
export async function pollCopilotDeviceToken(
  challenge: CopilotDeviceFlowChallenge,
  options: CopilotDeviceFlowPollOptions = {},
): Promise<CopilotDeviceTokenResult> {
  const signal = options.signal;
  signal?.throwIfAborted();
  const domain = normalizeGitHubDomain(challenge.domain);
  const tokenUrl = `https://${domain}/login/oauth/access_token`;
  const doFetch = await buildCopilotAuthFetch(tokenUrl, domain, options.fetchImpl);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('GitHub Copilot device login aborted.'));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('GitHub Copilot device login aborted.'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  }));
  let intervalMs = Math.max(1000, challenge.interval * 1000);
  const maxAttempts = options.maxAttempts ?? Math.max(1, Math.ceil(challenge.expiresIn / Math.max(1, challenge.interval)));

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    signal?.throwIfAborted();
    if (attempt > 0) await sleep(intervalMs);
    signal?.throwIfAborted();

    const res = await fetchWithTimeout(
      tokenUrl,
      {
        method: 'POST',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': 'GoodVibes-Copilot-Auth/1.0',
        },
        body: JSON.stringify({
          client_id: challenge.clientId,
          device_code: challenge.deviceCode,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        }),
        ...(signal ? { signal } : {}),
      },
      15_000,
      doFetch,
    );

    if (!res.ok) {
      await cancelResponseBody(res);
      throw new ProviderError(`GitHub device-token poll failed (${res.status}).`, {
        statusCode: res.status,
        provider: 'github-copilot',
        operation: 'auth',
        phase: 'response',
      });
    }

    const data = await readBoundedResponseJson<Record<string, unknown>>(res, DEFAULT_MAX_RESPONSE_BYTES, 'GitHub device-token');
    if (typeof data['access_token'] === 'string' && data['access_token'].length > 0) {
      return {
        accessToken: data['access_token'],
        tokenType: typeof data['token_type'] === 'string' ? data['token_type'] : 'bearer',
        scope: typeof data['scope'] === 'string' ? data['scope'] : 'read:user',
        domain,
      };
    }

    const errorCode = typeof data['error'] === 'string' ? data['error'] : '';
    if (errorCode === 'authorization_pending') continue;
    if (errorCode === 'slow_down') {
      intervalMs += 5_000;
      continue;
    }
    if (errorCode === 'access_denied') {
      throw new ProviderError('GitHub Copilot sign-in was cancelled or denied by the user.', {
        statusCode: 403,
        provider: 'github-copilot',
        operation: 'auth',
        phase: 'response',
      });
    }
    if (errorCode === 'expired_token') {
      throw new ProviderError('GitHub Copilot device code expired before sign-in completed. Start login again.', {
        statusCode: 408,
        provider: 'github-copilot',
        operation: 'auth',
        phase: 'response',
      });
    }
    throw new ProviderError(`GitHub Copilot device login failed: ${errorCode || 'unknown_error'}`, {
      statusCode: 400,
      provider: 'github-copilot',
      operation: 'auth',
      phase: 'response',
    });
  }

  throw new ProviderError('Timed out waiting for GitHub Copilot device sign-in.', {
    statusCode: 408,
    provider: 'github-copilot',
    operation: 'auth',
    phase: 'response',
  });
}
