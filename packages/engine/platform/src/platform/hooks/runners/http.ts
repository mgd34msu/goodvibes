import { isIP } from 'node:net';
import { retainHookWork } from '../live-work.js';
import type { HookDefinition, HookResult, HookEvent } from '../types.js';
import { logger } from '../../utils/logger.js';
import { summarizeError } from '../../utils/error-display.js';
import { classifyHostTrustTier, emitSsrfDeny } from '../../tools/fetch/trust-tiers.js';
import { assertHttpScheme, resolveCheckedAddresses } from '../../tools/fetch/pinned-request.js';
import {
  classifyResolvedAddress,
  isCloudMetadataAddress,
  pinnedFetch,
  systemResolver,
  type ResolvedAddress,
  type ResolvedAddressRange,
} from '../../runtime/network/destination.js';
import { sanitizeUrlForLog } from '../../utils/fetch-with-timeout.js';
import { cancelResponseBody, readBoundedResponseText as readBoundedBodyText } from '../../utils/bounded-response.js';
import { createHookExecution, hookTimeoutSeconds, type HookExecutionOptions } from '../execution.js';
import { parseHookJsonResponse } from './command.js';

const MAX_HTTP_HOOK_RESPONSE_BYTES = 1024 * 1024;
const HTTP_HOOK_RESPONSE_TOO_LARGE_ERROR = 'http hook response exceeded maximum size';
const ALLOW_INTERNAL_HOOK_RANGES: ReadonlySet<ResolvedAddressRange> = new Set(['loopback', 'private', 'unique-local']);

async function resolveInternalAllowedHookAddresses(
  hostname: string,
  url: string,
): Promise<readonly ResolvedAddress[]> {
  if (isCloudMetadataAddress(hostname)) {
    const reason = `host "${hostname}" targets a cloud metadata address, SSRF risk`;
    emitSsrfDeny(hostname, url, reason);
    throw new Error(reason);
  }
  let answers: readonly ResolvedAddress[];
  const ipFamily = isIP(hostname);
  if (ipFamily !== 0) {
    answers = [{ address: hostname, family: ipFamily }];
  } else {
    try {
      answers = await systemResolver(hostname);
    } catch (error) {
      throw new Error(`host "${hostname}" did not resolve, so its address could not be checked (${summarizeError(error)})`);
    }
  }
  if (answers.length === 0) {
    throw new Error(`host "${hostname}" resolved to no address`);
  }
  for (const answer of answers) {
    const range = classifyResolvedAddress(answer.address);
    if (range === null) continue;
    if (isCloudMetadataAddress(answer.address) || !ALLOW_INTERNAL_HOOK_RANGES.has(range)) {
      const effectiveRange = isCloudMetadataAddress(answer.address) ? 'metadata' : range;
      const reason = `host "${hostname}" resolves to ${answer.address}, a ${effectiveRange} address, SSRF risk`;
      emitSsrfDeny(hostname, url, reason);
      throw new Error(reason);
    }
  }
  return answers;
}

async function readHookResponseText(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string }> {
  signal.throwIfAborted();
  const onAbort = (): void => {
    void cancelResponseBody(response);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const text = await readBoundedBodyText(response, maxBytes, 'http hook');
    signal.throwIfAborted();
    return { ok: true, text };
  } catch (err) {
    if (signal.aborted) {
      throw signal.reason ?? err;
    }
    if (err instanceof Error && err.message.includes(`exceeds ${maxBytes} bytes`)) {
      return { ok: false, error: HTTP_HOOK_RESPONSE_TOO_LARGE_ERROR };
    }
    throw err;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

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

  if (parsedUrl.username || parsedUrl.password) {
    return { ok: false, error: 'http hook blocked: URL must not include credentials' };
  }

  const hostname = parsedUrl.hostname.replace(/^\[|\]$/g, '');
  if (!hostname) {
    return { ok: false, error: 'http hook blocked: URL is missing a valid hostname' };
  }

  const strict = strictJson ?? options?.strictJson ?? false;
  const timeoutSeconds = hookTimeoutSeconds(hook, 'http');
  const execution = createHookExecution(options ?? {}, timeoutSeconds, 'http');

  try {
    execution.signal.throwIfAborted();

    // SSRF tier filter + DNS pinning: always resolve DNS, hard-block cloud metadata
    // and link-local unconditionally, and pin the resolved IP. When allowInternal is
    // true, only RFC1918/loopback/ULA are relaxed.
    let checkedAddresses: readonly ResolvedAddress[];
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
      execution.signal.throwIfAborted();
    } else {
      try {
        checkedAddresses = await resolveInternalAllowedHookAddresses(hostname, url);
      } catch (err) {
        return { ok: false, error: `http hook blocked: ${summarizeError(err)}` };
      }
      execution.signal.throwIfAborted();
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
    const response = await pinnedFetch(url, { ...init, signal: execution.signal }, checkedAddresses);

    execution.signal.throwIfAborted();

    if (response.status >= 300 && response.status < 400) {
      await cancelResponseBody(response);
      return { ok: false, error: `http hook received a ${response.status} redirect, which is not followed; set the hook url to the final address` };
    }
    if (!response.ok) {
      await cancelResponseBody(response);
      return {
        ok: false,
        error: `http hook received ${response.status} ${response.statusText}`,
      };
    }

    // Keep cancellation and the deadline alive through bounded body consumption.
    const bodyResult = await retainHookWork(readHookResponseText(response, MAX_HTTP_HOOK_RESPONSE_BYTES, execution.signal));
    execution.signal.throwIfAborted();
    if (!bodyResult.ok) {
      return { ok: false, error: bodyResult.error };
    }
    return parseHookJsonResponse(bodyResult.text, strict);
  } catch (err) {
    const message = summarizeError(err);
    logger.error('http hook error', { url: sanitizeUrlForLog(url), error: message });
    return { ok: false, error: message };
  } finally {
    execution.dispose();
  }
}
