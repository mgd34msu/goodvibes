import { fetchWithTimeout, instrumentedFetch } from '../utils/fetch-with-timeout.js';
import { ProviderError } from '../types/errors.js';

/** Standard GitHub Copilot OAuth App client ID (public device-flow client). */
export const DEFAULT_COPILOT_OAUTH_CLIENT_ID = 'Iv1.b507a08c87ecfe98';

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

export function normalizeGitHubDomain(raw?: string): string {
  const cleaned = (raw ?? 'github.com')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .toLowerCase();
  if (!cleaned || !VALID_DOMAIN.test(cleaned)) {
    throw new ProviderError(`Invalid GitHub domain "${raw ?? ''}". Expected a hostname like github.com or company.ghe.com.`, {
      category: 'config',
      provider: 'github-copilot',
      operation: 'auth',
      phase: 'request',
    });
  }
  return cleaned;
}

/**
 * Start an interactive GitHub Copilot device-code OAuth login flow
 * (supports both github.com and GitHub Enterprise Server domains).
 */
export async function startCopilotDeviceFlow(
  options: CopilotDeviceFlowStartOptions = {},
): Promise<CopilotDeviceFlowChallenge> {
  const domain = normalizeGitHubDomain(options.domain);
  const clientId = options.clientId?.trim() || DEFAULT_COPILOT_OAUTH_CLIENT_ID;
  const doFetch = options.fetchImpl ?? instrumentedFetch;

  const res = await fetchWithTimeout(
    `https://${domain}/login/device/code`,
    {
      method: 'POST',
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
    const body = await res.text().catch(() => '');
    throw new ProviderError(`GitHub device-code request failed (${res.status}): ${body.slice(0, 200)}`, {
      statusCode: res.status,
      provider: 'github-copilot',
      operation: 'auth',
      phase: 'request',
    });
  }

  const data = (await res.json()) as Record<string, unknown>;
  const deviceCode = typeof data['device_code'] === 'string' ? data['device_code'] : '';
  const userCode = typeof data['user_code'] === 'string' ? data['user_code'] : '';
  const verificationUri = typeof data['verification_uri'] === 'string'
    ? data['verification_uri']
    : `https://${domain}/login/device`;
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
  const doFetch = options.fetchImpl ?? instrumentedFetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  let intervalMs = Math.max(1000, challenge.interval * 1000);
  const maxAttempts = options.maxAttempts ?? Math.max(1, Math.ceil(challenge.expiresIn / Math.max(1, challenge.interval)));

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    options.signal?.throwIfAborted();
    if (attempt > 0) await sleep(intervalMs);
    options.signal?.throwIfAborted();

    const res = await fetchWithTimeout(
      `https://${challenge.domain}/login/oauth/access_token`,
      {
        method: 'POST',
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
        ...(options.signal ? { signal: options.signal } : {}),
      },
      15_000,
      doFetch,
    );

    if (!res.ok) {
      throw new ProviderError(`GitHub device-token poll failed (${res.status}).`, {
        statusCode: res.status,
        provider: 'github-copilot',
        operation: 'auth',
        phase: 'response',
      });
    }

    const data = (await res.json()) as Record<string, unknown>;
    if (typeof data['access_token'] === 'string' && data['access_token'].length > 0) {
      return {
        accessToken: data['access_token'],
        tokenType: typeof data['token_type'] === 'string' ? data['token_type'] : 'bearer',
        scope: typeof data['scope'] === 'string' ? data['scope'] : 'read:user',
        domain: challenge.domain,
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
