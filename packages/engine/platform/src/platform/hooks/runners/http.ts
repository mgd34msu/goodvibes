import { retainHookWork } from '../live-work.js';
import type { HookDefinition, HookResult, HookEvent } from '../types.js';
import { logger } from '../../utils/logger.js';
import { summarizeError } from '../../utils/error-display.js';
import { classifyHostTrustTier, emitSsrfDeny } from '../../tools/fetch/trust-tiers.js';
import { assertHttpScheme, resolveCheckedAddresses } from '../../tools/fetch/pinned-request.js';
import { pinnedFetch, type ResolvedAddress } from '../../runtime/network/destination.js';
import { instrumentedFetch, fetchWithTimeout } from '../../utils/fetch-with-timeout.js';
import { createHookExecution, hookTimeoutSeconds, type HookExecutionOptions } from '../execution.js';
import { parseHookJsonResponse } from './command.js';

/**
 * HTTP hook runner.
 * POSTs the event JSON to the configured URL and parses the response as HookResult.
 * Enforces http(s) scheme validation and, unless `allowInternal` is set, DNS resolution
 * checks plus address-pinned connections to prevent SSRF and DNS rebinding.
 */
export async function run(
  hook: HookDefinition,
  event: HookEvent,
  options?: HookExecutionOptions & { readonly strictJson?: boolean | undefined },
  strictJson?: boolean,
): Promise<HookResult> {
  const url = hook.url;
  if (!url) {
    return { ok: false, error: 'http hook missing "url" field' };
  }

  let parsedUrl: URL;
  try {
    assertHttpScheme(url);
    parsedUrl = new URL(url);
  } catch (err) {
    return { ok: false, error: `http hook blocked: ${summarizeError(err)}` };
  }

  const hostname = parsedUrl.hostname.replace(/^\[|\]$/g, '');
  if (!hostname) {
    return { ok: false, error: 'http hook blocked: URL is missing a valid hostname' };
  }

  const strict = strictJson ?? options?.strictJson ?? false;
  const timeoutSeconds = hookTimeoutSeconds(hook, 'http');
  const timeoutMs = timeoutSeconds * 1000;
  const execution = options === undefined ? undefined : createHookExecution(options, timeoutSeconds, 'http');

  try {
    execution?.signal.throwIfAborted();

    // SSRF tier filter + DNS pinning: block internal/private/loopback targets and
    // pin the resolved public IP unless the hook opts in with allowInternal: true.
    let checkedAddresses: readonly ResolvedAddress[] | undefined;
    if (!hook.allowInternal) {
      const trustResult = classifyHostTrustTier(hostname);
      // Automated hook egress has no interactive approval flow: loopback
      // targets stay refused here unless the hook opts in via allowInternal.
      if (trustResult.tier === 'blocked' || trustResult.tier === 'localhost') {
        emitSsrfDeny(hostname, url, trustResult.reason);
        return { ok: false, error: `http hook blocked: ${trustResult.reason}` };
      }
      try {
        checkedAddresses = await resolveCheckedAddresses(url, {
          trustTierConfig: {},
          localhostApproved: false,
        });
      } catch (err) {
        return { ok: false, error: `http hook blocked: ${summarizeError(err)}` };
      }
      execution?.signal.throwIfAborted();
    }

    const init: RequestInit = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...hook.headers,
      },
      body: JSON.stringify(event),
      // A redirect is never followed: the target was checked, its destination would not be.
      redirect: 'manual',
    };
    const pinnedAddresses = checkedAddresses;
    const fetchImpl: (targetUrl: string | URL | Request, targetInit?: RequestInit) => Promise<Response> = pinnedAddresses !== undefined
      ? (targetUrl, targetInit) => pinnedFetch(String(targetUrl), targetInit ?? init, pinnedAddresses)
      : instrumentedFetch;
    const response = execution
      ? await fetchImpl(url, { ...init, signal: execution.signal })
      : await fetchWithTimeout(url, init, timeoutMs, fetchImpl);

    // Keep cancellation and the deadline alive through body consumption. This
    // also settles error responses instead of leaving an unread owned body.
    const bodyText = retainHookWork(response.text());
    const ownedText = execution ? await bodyText : undefined;
    execution?.signal.throwIfAborted();

    if (response.status >= 300 && response.status < 400) {
      return { ok: false, error: `http hook received a ${response.status} redirect, which is not followed; set the hook url to the final address` };
    }
    if (!response.ok) {
      return {
        ok: false,
        error: `http hook received ${response.status} ${response.statusText}`,
      };
    }

    const text = ownedText ?? await bodyText;
    return parseHookJsonResponse(text, strict);
  } catch (err) {
    const message = summarizeError(err);
    logger.error('http hook error', { url, error: message });
    return { ok: false, error: message };
  } finally {
    execution?.dispose();
  }
}
