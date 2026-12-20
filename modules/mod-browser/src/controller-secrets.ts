import { redactLocalText } from '@goodvibes/redaction';
import { browserCredentialPageBattery } from './batteries.ts';
import type { BrowserControllerHost } from './controller-host.ts';
import {
  discoverLocalBrowserProfiles,
  readLocalBrowserHistory,
  type BrowserHistoryItem,
  type BrowserHistoryProfile,
} from './history-readers.ts';
import {
  executeSecretFillBatch,
  type SecretFillBatchResult,
  type SecretFillTarget,
} from './secret-fill.ts';
import { FIND_ELEMENT_DEEP_HELPER } from './snapshot.ts';
import {
  isAllowedBrowserSecretKey,
  parsePinnedHttpsOrigin,
  runWithBatteryTimeout,
  UNRESOLVED_BROWSER_SECRET_REF_RE,
  validateExpectedSite,
  type BrowserPageSession,
} from './url-guard.ts';

export async function fillSecretBatchImpl(
  host: BrowserControllerHost,
  
    pageId: string,
    entries: readonly SecretFillTarget[],
    sessionIdOrOpts?: string | {
      readonly sessionId?: string | undefined;
      readonly secretFieldNames?: readonly string[] | undefined;
      readonly verifyPaymentFields?: boolean | undefined;
      readonly requireCredentialInput?: boolean | undefined;
      readonly expectedOrigin?: string | undefined;
    },
  ): Promise<SecretFillBatchResult> {
    const sessionId = typeof sessionIdOrOpts === 'string' ? sessionIdOrOpts : sessionIdOrOpts?.sessionId;
    if (sessionId !== undefined) {
      host.assertPageOwnedBySession(pageId, sessionId);
    }
    host.requireCdp(pageId);
    // C2: Serialize concurrent fillSecretBatch calls per pageId so one failing batch can NEVER
    // roll back another concurrent batch's active secret containment or disarm CardFieldGuard.
    return host.withSecretFillLock(pageId, async () => {
      const page = host.pages.get(pageId);
      const cdp = host.cdpClients.get(pageId);
      if (!page || !cdp || cdp.isClosed()) {
        return { ok: false, filled: [], typedAny: false, reason: `Refused secret fill: browser page "${pageId}" is closed.` };
      }
      if (sessionId !== undefined) {
        host.assertPageOwnedBySession(pageId, sessionId);
      }
      const liveUrl = await host.getLivePageUrl(pageId);
      if (liveUrl === undefined || !host.pages.has(pageId) || host.cdpClients.get(pageId) !== cdp || cdp.isClosed()) {
        return { ok: false, filled: [], typedAny: false, reason: `Refused secret fill: browser page "${pageId}" is closed.` };
      }
      let liveParsed: URL;
      try {
        liveParsed = new URL(liveUrl);
      } catch {
        return { ok: false, filled: [], typedAny: false, reason: 'Refused secret fill: checkout/credential page must use https: without URL userinfo.' };
      }
      if (
        liveParsed.protocol !== 'https:'
        || liveParsed.username
        || liveParsed.password
        || !liveParsed.origin
        || liveParsed.origin === 'null'
      ) {
        return { ok: false, filled: [], typedAny: false, reason: 'Refused secret fill: checkout/credential page must use https: without URL userinfo.' };
      }
      const liveOrigin = liveParsed.origin;
      const requestedOrigin = typeof sessionIdOrOpts === 'object' ? sessionIdOrOpts?.expectedOrigin : undefined;
      let expectedOrigin = liveOrigin;
      if (requestedOrigin !== undefined) {
        const canonicalRequested = (() => {
          try {
            const parsed = new URL(requestedOrigin.trim());
            if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return '';
            return parsed.origin && parsed.origin !== 'null' ? parsed.origin : '';
          } catch {
            return '';
          }
        })();
        if (!canonicalRequested || liveOrigin !== canonicalRequested) {
          return {
            ok: false,
            filled: [],
            typedAny: false,
            reason: 'Refused secret fill: live page origin drifted from expected origin.',
          };
        }
        expectedOrigin = canonicalRequested;
      }

      const secretFieldNames = typeof sessionIdOrOpts === 'object' && sessionIdOrOpts?.secretFieldNames
        ? new Set(sessionIdOrOpts.secretFieldNames)
        : null;
      const verifyPaymentFields = typeof sessionIdOrOpts === 'object' && Boolean(sessionIdOrOpts?.verifyPaymentFields);
      const requireCredentialInput = typeof sessionIdOrOpts === 'object' && Boolean(sessionIdOrOpts?.requireCredentialInput);
      for (const entry of entries) {
        if (UNRESOLVED_BROWSER_SECRET_REF_RE.test(entry.value.trim())) {
          return {
            ok: false,
            filled: [],
            typedAny: false,
            failedField: entry.fieldName,
            reason: `Refused secret fill: value for "${entry.fieldName}" contains an unresolved secret reference.`,
          };
        }
      }

      // Re-verify page/CDP liveness immediately before arming containment so a closed page is never re-armed.
      if (!host.pages.has(pageId) || host.cdpClients.get(pageId) !== cdp || cdp.isClosed()) {
        return { ok: false, filled: [], typedAny: false, reason: `Refused secret fill: browser page "${pageId}" is closed.` };
      }
      const sid = sessionId ?? page.sessionId ?? '';
      const wasSecretFilled = host.secretFilledPages.has(pageId);
      const wasSessionArmed = Boolean(host.armedSessionsByPage.get(pageId)?.has(sid));
      const wasGuardArmed = host.guard.hasLiveMaterial(sid, pageId);
      const valuesToArm = secretFieldNames
        ? entries.filter((e) => secretFieldNames.has(e.fieldName)).map((e) => e.value)
        : entries.map((e) => e.value);
      const rollbackContainment = (): void => {
        if (!wasSecretFilled || !host.pages.has(pageId)) {
          host.secretFilledPages.delete(pageId);
        }
        if (valuesToArm.length > 0 && (!wasGuardArmed || !host.pages.has(pageId))) {
          host.guard.disarm(sid, pageId);
        }
        if (valuesToArm.length > 0 && (!wasSessionArmed || !host.pages.has(pageId))) {
          const existingSet = host.armedSessionsByPage.get(pageId);
          if (existingSet) {
            existingSet.delete(sid);
            if (existingSet.size === 0) host.armedSessionsByPage.delete(pageId);
          }
        }
      };
      host.secretFilledPages.add(pageId);
      host.bumpSecretContainmentEpoch(pageId);
      if (valuesToArm.length > 0) {
        const set = host.armedSessionsByPage.get(pageId) ?? new Set<string>();
        set.add(sid);
        host.armedSessionsByPage.set(pageId, set);
        host.guard.arm(sid, pageId, valuesToArm);
      }
      const requireArmedGuard = valuesToArm.some((v) => v.trim().length >= 3);
      if (requireArmedGuard && !host.guard.hasLiveMaterial(sid, pageId)) {
        rollbackContainment();
        return { ok: false, filled: [], typedAny: false, reason: 'Refused secret fill: secret redaction guard is not active for this page.' };
      }

      const buildSecretTargetCheckExpr = (selector: string, fieldName?: string): string => {
        const isExplicitExpiryField = fieldName === 'expiry' || fieldName === 'expMonth' || fieldName === 'expYear';
        const allowSelectField = fieldName === 'expMonth' || fieldName === 'expYear';
        const hasExplicitFieldName = Boolean(fieldName);
        const isExplicitNonExpiryCardField = Boolean(
          fieldName && ['number', 'securityCode', 'cardholderName', 'postalCode'].includes(fieldName),
        );
        return `
        ${FIND_ELEMENT_DEEP_HELPER}
        if (typeof location === 'undefined' || !location || location.protocol !== 'https:') return false;
        if (!(() => { try { const u = new URL(String(location.href || '')); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; } })()) return false;
        if (String(location.origin || '') !== ${JSON.stringify(expectedOrigin)}) return false;
        const el = findEl(${JSON.stringify(selector)});
        if (!el) return false;
        if (!el.ownerDocument || !el.ownerDocument.location) return false;
        if (el.ownerDocument.location.origin !== ${JSON.stringify(expectedOrigin)}) return false;
        if (el.ownerDocument.location.href && !(() => { try { const u = new URL(el.ownerDocument.location.href); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; } })()) return false;
        const tag = el.tagName.toLowerCase();
        const type = (el.getAttribute('type') || '').trim().toLowerCase();
        if (tag === 'input' && type === 'hidden') return false;
        const role = (el.getAttribute('role') || '').trim().toLowerCase();
        const splitCamel = (s) => String(s || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').toLowerCase();
        const ac = splitCamel(el.getAttribute('autocomplete') || '');
        const meta = splitCamel(el.id + ' ' + (el.getAttribute('name') || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('placeholder') || ''));
        const allowedBaseTypes = ['', 'text', 'password', 'tel', 'number'];
        const unsafeMetaRe = /(?:^|[^a-z0-9])(search|query|comment|message|notes?|feedback|review|chat|memo|bio|subject|body)(?:$|[^a-z0-9])/i;
        if (${JSON.stringify(verifyPaymentFields)}) {
          if (tag !== 'input' && tag !== 'select') return false;
          if (role === 'searchbox') return false;
          if (tag === 'select') {
            const isSelectAllowed = ${JSON.stringify(allowSelectField)}
              || (!${JSON.stringify(hasExplicitFieldName)} && /cc-exp|expir(?:y|ation)|exp[-_\\s]?(?:month|year|mm|yy)|\\b(?:exp|month|year)\\b/i.test(ac + ' ' + meta));
            if (!isSelectAllowed) return false;
          }
          if (tag === 'input') {
            const isExpiryMeta = ${JSON.stringify(isExplicitExpiryField)}
              || (!${JSON.stringify(isExplicitNonExpiryCardField)} && /cc-exp|card_expiry|expir(?:y|ation)|exp[-_\\s]?(?:date|month|year)|mm\\s*\\/\\s*yy/.test(ac + ' ' + meta));
            const allowedTypes = isExpiryMeta ? [...allowedBaseTypes, 'month'] : allowedBaseTypes;
            if (!allowedTypes.includes(type)) return false;
          }
          if (unsafeMetaRe.test(meta)) return false;
        }
        if (${JSON.stringify(requireCredentialInput)}) {
          if (tag !== 'input') return false;
          if (role === 'searchbox') return false;
          if (!allowedBaseTypes.includes(type)) return false;
          if (unsafeMetaRe.test(meta)) return false;
          const isCred = type === 'password' || /(?:^|[^a-z0-9])(?:password|one[-_\\s]?time[-_\\s]?code|otp|token|secret|passcode)(?:$|[^a-z0-9])/i.test(ac + ' ' + meta);
          if (!isCred) return false;
        }
      `;
      };

      let typedAny = false;
      try {
        const batchRes = await executeSecretFillBatch(
          {
            probeSelector: async (selector, fieldName) => {
              if (!host.pages.has(pageId) || host.cdpClients.get(pageId) !== cdp || cdp.isClosed()) {
                return false;
              }
              const resolvedSel = host.resolvePossiblyRedactedSelector(pageId, selector);
              const expr = `(() => {
              ${buildSecretTargetCheckExpr(resolvedSel, fieldName)}
              return true;
            })()`;
              const { evalRes: res, frameUrl } = await host.evaluateInIsolatedWorld(cdp, expr);
              if (frameUrl !== undefined && parsePinnedHttpsOrigin(frameUrl) !== expectedOrigin) {
                return false;
              }
              return Boolean((res['result'] as { value?: unknown } | undefined)?.value);
            },
            typeIntoSelector: async (selector, value, fieldName) => {
              if (!host.pages.has(pageId) || host.cdpClients.get(pageId) !== cdp || cdp.isClosed()) {
                return false;
              }
              if (requireArmedGuard && !host.guard.hasLiveMaterial(sid, pageId)) {
                return false;
              }
              const resolvedSel = host.resolvePossiblyRedactedSelector(pageId, selector);
              // Re-verify Chromium's authoritative frame URL BEFORE typing into the isolated world
              const preFrame = await host.getAuthoritativeFrameInfo(cdp);
              if (preFrame.url !== undefined && parsePinnedHttpsOrigin(preFrame.url) !== expectedOrigin) {
                return false;
              }
              typedAny = true;
              const filledSelectors = host.secretFilledSelectorsByPage.get(pageId) ?? new Set<string>();
              filledSelectors.add(selector);
              filledSelectors.add(resolvedSel);
              host.secretFilledSelectorsByPage.set(pageId, filledSelectors);
              const expr = `(() => {
              ${buildSecretTargetCheckExpr(resolvedSel, fieldName)}
              el.focus();
              el.value = ${JSON.stringify(value)};
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            })()`;
              const { evalRes: res, frameUrl } = await host.evaluateInIsolatedWorld(cdp, expr);
              if (frameUrl !== undefined && parsePinnedHttpsOrigin(frameUrl) !== expectedOrigin) {
                return false;
              }
              return Boolean((res['result'] as { value?: unknown } | undefined)?.value);
            },
          },
          entries,
        );
        const actuallyTypedAny = typedAny || batchRes.filled.length > 0;
        if (!actuallyTypedAny) {
          rollbackContainment();
        }
        return { ...batchRes, typedAny: actuallyTypedAny };
      } catch (err) {
        if (!typedAny) {
          rollbackContainment();
        }
        throw err;
      }
    });
  }

  /**
   * Inject an encrypted secret directly into a verified password/credential DOM input without ever
   * echoing plaintext to the model or logs. Enforces strict secret-key allow/denylist,
   * `browserCredentialPageBattery` legitimacy verification, and password/credential target input verification.
   */
export async function secretFillImpl(
  host: BrowserControllerHost,
  
    pageId: string,
    selector: string,
    secretKey: string,
    options: { readonly expectedSite: string },
  ): Promise<{ readonly ok: boolean; readonly selector: string; readonly secretKey: string }> {
    const trimmedKey = secretKey.trim();
    if (!isAllowedBrowserSecretKey(trimmedKey)) {
      throw new Error(`Refused browser.secretFill for restricted internal/infrastructure secret "${trimmedKey}" — internal vault credentials, relay keys, MCP tokens, and cloud/provider API keys cannot be filled via generic browser.secretFill.`);
    }
    const { page } = host.requireCdp(pageId);
    if (!options || typeof options.expectedSite !== 'string') {
      throw new Error('Refused browser.secretFill: expectedSite is required and must be a canonical multi-label hostname.');
    }
    const expectedSite = validateExpectedSite(options.expectedSite);
    const liveUrl = await host.getLivePageUrl(pageId);
    if (liveUrl === undefined || !host.pages.has(pageId)) {
      throw new Error(`Refused browser.secretFill: browser page "${pageId}" is closed.`);
    }
    let liveParsed: URL;
    try {
      liveParsed = new URL(liveUrl);
    } catch {
      throw new Error('Refused browser.secretFill: checkout/credential page must use https: without URL userinfo.');
    }
    if (
      liveParsed.protocol !== 'https:'
      || liveParsed.username
      || liveParsed.password
      || !liveParsed.origin
      || liveParsed.origin === 'null'
    ) {
      throw new Error('Refused browser.secretFill: checkout/credential page must use https: without URL userinfo.');
    }
    const currentHost = liveParsed.hostname.toLowerCase();
    const currentOrigin = liveParsed.origin;
    if (!currentHost || (currentHost !== expectedSite && !currentHost.endsWith(`.${expectedSite}`))) {
      throw new Error(`Refused browser.secretFill: current page host "${currentHost}" does not match expected site "${expectedSite}".`);
    }
    let verifiedUrl = liveUrl;
    const port = host.judgmentPort?.();
    if (port) {
      const livePage = host.pages.get(pageId) ?? page;
      const safeLiveUrl = host.scrubForPage(liveUrl, pageId, livePage.sessionId);
      const safeLiveTitle = host.scrubForPage(livePage.title, pageId, livePage.sessionId);
      let credRun: Awaited<ReturnType<typeof browserCredentialPageBattery.run>>;
      try {
        credRun = await runWithBatteryTimeout(
          15_000,
          'Credential page verification timed out',
          (signal) => browserCredentialPageBattery.run(
            port,
            { url: safeLiveUrl, title: safeLiveTitle, expectedSite },
            { site: 'mod-browser.credential-page', signal },
          ),
        );
      } catch {
        throw new Error(`Refused browser.secretFill: page "${safeLiveUrl}" failed credential-surface legitimacy verification.`);
      }
      if (!(credRun.readings.legitimate_surface.outcome === 'act' && credRun.readings.legitimate_surface.verdict === 'yes')) {
        throw new Error(`Refused browser.secretFill: page "${safeLiveUrl}" failed credential-surface legitimacy verification.`);
      }
      const postUrl = await host.getLivePageUrl(pageId);
      if (postUrl === undefined || !host.pages.has(pageId)) {
        throw new Error(`Refused browser.secretFill: browser page "${pageId}" is closed.`);
      }
      let postParsed: URL;
      try {
        postParsed = new URL(postUrl);
      } catch {
        throw new Error('Refused browser.secretFill: checkout/credential page must use https: without URL userinfo.');
      }
      if (
        postParsed.protocol !== 'https:'
        || postParsed.username
        || postParsed.password
        || !postParsed.origin
        || postParsed.origin === 'null'
      ) {
        throw new Error('Refused browser.secretFill: checkout/credential page must use https: without URL userinfo.');
      }
      const postHost = postParsed.hostname.toLowerCase();
      const postOrigin = postParsed.origin;
      if (
        !postHost
        || !postOrigin
        || postOrigin === 'null'
        || postHost !== currentHost
        || (currentOrigin && postOrigin !== currentOrigin)
        || (postHost !== expectedSite && !postHost.endsWith(`.${expectedSite}`))
      ) {
        throw new Error(
          `Refused browser.secretFill: page host "${postHost || 'unknown'}" drifted from "${currentHost || expectedSite}" after credential verification.`,
        );
      }
      verifiedUrl = postUrl;
    }
    let verifiedParsed: URL;
    try {
      verifiedParsed = new URL(verifiedUrl);
    } catch {
      throw new Error('Refused browser.secretFill: checkout/credential page must use https: without URL userinfo.');
    }
    if (
      verifiedParsed.protocol !== 'https:'
      || verifiedParsed.username
      || verifiedParsed.password
      || !verifiedParsed.origin
      || verifiedParsed.origin === 'null'
    ) {
      throw new Error('Refused browser.secretFill: checkout/credential page must use https: without URL userinfo.');
    }
    const expectedOrigin = verifiedParsed.origin;
    let secretVal = host.secretResolverAsync
      ? await host.secretResolverAsync(trimmedKey)
      : host.secretResolver?.(trimmedKey);
    if (secretVal === undefined && host.secretResolverAsync && host.secretResolver) {
      secretVal = host.secretResolver(trimmedKey);
    }
    if (!secretVal) throw new Error(`Secret "${trimmedKey}" is not configured`);
    if (UNRESOLVED_BROWSER_SECRET_REF_RE.test(secretVal.trim())) {
      throw new Error(`Refused browser.secretFill: secret "${trimmedKey}" resolved to an unresolved secret reference.`);
    }
    const res = await host.fillSecretBatch(
      pageId,
      [{ fieldName: trimmedKey, selector, value: secretVal }],
      { requireCredentialInput: true, expectedOrigin },
    );
    if (!res.ok) throw new Error(res.reason ?? `Failed to fill secret "${trimmedKey}" (target must be a password/credential input)`);
    return { ok: true, selector, secretKey: trimmedKey };
  }

export async function screenshotImpl(
  host: BrowserControllerHost,
  pageId: string, readerSessionId?: string): Promise<{ readonly mimeType: string; readonly dataBase64: string }> {
    if (readerSessionId !== undefined) {
      host.assertPageOwnedBySession(pageId, readerSessionId);
    }
    const secretErrorMsg = `Refused screenshot on page "${pageId}" because live secret or payment card material is armed on this page.`;
    if (host.hasActiveSecretContainment(pageId)) {
      throw new Error(secretErrorMsg);
    }
    const { cdp } = host.requireCdp(pageId);
    const startEpoch = host.getOrInitSecretContainmentEpoch(pageId);
    const res = await cdp.send('Page.captureScreenshot', { format: 'png' });
    host.assertPageLiveAndUncontained(pageId, cdp, startEpoch, secretErrorMsg);
    const data = typeof res['data'] === 'string' ? res['data'] : '';
    if (!data) throw new Error('CDP screenshot returned empty image');
    await host.getLivePageUrl(pageId);
    const currentPage = host.assertPageLiveAndUncontained(pageId, cdp, startEpoch, secretErrorMsg);
    const origin = (() => {
      try {
        return new URL(currentPage.url).origin;
      } catch {
        return currentPage.url;
      }
    })();
    const safeUrl = host.scrubForPage(currentPage.url, pageId, currentPage.sessionId);
    const safeTitle = host.scrubForPage(currentPage.title, pageId, currentPage.sessionId);
    host.recordUntrustedRead(currentPage, readerSessionId, currentPage.url, [origin, safeUrl, safeTitle].filter(Boolean).join('\n'));
    return { mimeType: 'image/png', dataBase64: data };
  }

export async function evaluateImpl(
  host: BrowserControllerHost,
  pageId: string, expression: string, readerSessionId?: string): Promise<{ readonly value: string }> {
    if (readerSessionId !== undefined) {
      host.assertPageOwnedBySession(pageId, readerSessionId);
    }
    const secretErrorMsg = `Refused DOM evaluation on page "${pageId}" because live secret or payment card material is armed on this page.`;
    if (host.hasActiveSecretContainment(pageId)) {
      throw new Error(secretErrorMsg);
    }
    const { cdp } = host.requireCdp(pageId);
    const startEpoch = host.getOrInitSecretContainmentEpoch(pageId);
    const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true });
    host.assertPageLiveAndUncontained(pageId, cdp, startEpoch, secretErrorMsg);
    const val = (res['result'] as { value?: unknown } | undefined)?.value;
    const raw = typeof val === 'string' ? val : JSON.stringify(val ?? null);
    await host.getLivePageUrl(pageId);
    const currentPage = host.assertPageLiveAndUncontained(pageId, cdp, startEpoch, secretErrorMsg);
    const scrubbed = host.scrubForPage(raw, pageId, currentPage.sessionId).slice(0, 32 * 1024);
    host.recordUntrustedRead(currentPage, readerSessionId, currentPage.url, scrubbed);
    return { value: scrubbed };
  }

export async function cookiesImpl(
  host: BrowserControllerHost,
  pageId: string, readerSessionId?: string): Promise<{ readonly cookies: Array<{ readonly name: string; readonly domain: string; readonly path: string; readonly secure: boolean }> }> {
    if (readerSessionId !== undefined) {
      host.assertPageOwnedBySession(pageId, readerSessionId);
    }
    const secretErrorMsg = 'Refused browser.cookies while secret containment is active on this page.';
    if (host.hasActiveSecretContainment(pageId)) {
      throw new Error(secretErrorMsg);
    }
    const { cdp } = host.requireCdp(pageId);
    const startEpoch = host.getOrInitSecretContainmentEpoch(pageId);
    const res = await cdp.send('Network.getCookies');
    host.assertPageLiveAndUncontained(pageId, cdp, startEpoch, secretErrorMsg);
    await host.getLivePageUrl(pageId);
    const currentPage = host.assertPageLiveAndUncontained(pageId, cdp, startEpoch, secretErrorMsg);
    const rawList = Array.isArray(res['cookies']) ? res['cookies'] : [];
    const cookies = rawList
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
      .map((c) => ({
        name: host.scrubForPage(String(c['name'] ?? ''), pageId, currentPage.sessionId),
        domain: host.scrubForPage(String(c['domain'] ?? ''), pageId, currentPage.sessionId),
        path: host.scrubForPage(String(c['path'] ?? '/'), pageId, currentPage.sessionId),
        secure: Boolean(c['secure']),
      }));
    const cookieSummary = cookies.length > 0
      ? cookies.map((c) => `${c.name}; domain=${c.domain}; path=${c.path}`).join('\n').slice(0, 32 * 1024)
      : currentPage.url;
    host.recordUntrustedRead(currentPage, readerSessionId, currentPage.url, cookieSummary);
    return { cookies };
  }

export function snapshotImpl(
  host: BrowserControllerHost,
  pageId: string, readerSessionId?: string): BrowserPageSession {
    if (readerSessionId !== undefined) {
      host.assertPageOwnedBySession(pageId, readerSessionId);
    }
    const page = host.pages.get(pageId);
    if (!page) throw new Error(`Unknown browser page: ${pageId}`);
    const safeUrl = host.scrubForPage(page.url, pageId, page.sessionId);
    const safeTitle = host.scrubForPage(page.title, pageId, page.sessionId);
    if (host.hasActiveSecretContainment(pageId)) {
      host.recordUntrustedRead(page, readerSessionId, page.url, [safeUrl, safeTitle].filter(Boolean).join('\n'));
      return {
        ...page,
        url: safeUrl,
        title: safeTitle,
        textExcerpt: '[REDACTED_LIVE_SECRET_PAGE]',
      };
    }
    const safeText = host.scrubForPage(page.textExcerpt, pageId, page.sessionId);
    host.recordUntrustedRead(page, readerSessionId, page.url, [safeUrl, safeTitle, safeText].filter(Boolean).join('\n'));
    return {
      ...page,
      url: safeUrl,
      title: safeTitle,
      textExcerpt: safeText,
    };
  }

export function discoverHistoryProfilesImpl(homeDir?: string, platform?: NodeJS.Platform): BrowserHistoryProfile[] {
    return discoverLocalBrowserProfiles(homeDir, platform);
  }

export function readHistoryImpl(
  host: BrowserControllerHost,
  
    profileId: string,
    options?: {
      readonly limit?: number | undefined;
      readonly sinceMs?: number | undefined;
      readonly domain?: string | undefined;
      readonly sessionId?: string | undefined;
      readonly homeDir?: string | undefined;
      readonly platform?: NodeJS.Platform | undefined;
    },
  ): { readonly profile: BrowserHistoryProfile; readonly items: readonly BrowserHistoryItem[] } {
    const normalizedSessionId = options?.sessionId?.trim() || undefined;
    const profiles = discoverLocalBrowserProfiles(options?.homeDir, options?.platform);
    const profile = profiles.find((p) => p.id === profileId);
    if (!profile) throw new Error(`Unknown browser history profile: "${profileId}"`);
    const extraSecrets = host.secretValuesProvider?.();
    const rawItems = readLocalBrowserHistory(profile, { ...options, extraSecrets });
    const items = rawItems.map((it) => ({
      ...it,
      url: host.guard.redact(redactLocalText(it.url, extraSecrets), normalizedSessionId),
      title: host.guard.redact(redactLocalText(it.title, extraSecrets), normalizedSessionId),
    }));
    // Reading browser history exposes the session to untrusted external webpage titles/URLs
    if (normalizedSessionId && items.length > 0) {
      const allHistory = items.map((it) => `${it.title} ${it.url}`).join('\n');
      host.recordBrowserExposure(normalizedSessionId, `browser-history:${profile.id}`, allHistory);
    }
    return { profile, items };
  }
