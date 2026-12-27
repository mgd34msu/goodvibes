import { randomUUID } from 'node:crypto';
import { cantBeRead, firstChars, notEntered, SignInNeededError } from '@goodvibes/contracts';
import { CALL_LIMIT_MS, withCallLimit } from '@goodvibes/judgment';
import { browserCredentialPageBattery } from './batteries.ts';
import type { BrowserControllerHost } from './controller-host.ts';
import {
  discoverLocalBrowserProfiles,
  readLocalBrowserHistory,
  type BrowserHistoryItem,
  type BrowserHistoryProfile,
} from './history-readers.ts';
import { isFrameSeen, markCardFrame } from './frames.ts';
import {
  executeSecretFillBatch,
  type FieldProblem,
  type FrameOfField,
  type SecretFillBatchResult,
  type SecretFillTarget,
} from './secret-fill.ts';
import { FIND_ELEMENT_DEEP_HELPER, SEEN_HELPER } from './snapshot.ts';
import {
  isAllowedBrowserSecretKey,
  parsePinnedHttpsOrigin,
  UNRESOLVED_BROWSER_SECRET_REF_RE,
  validateExpectedSite,
  type BrowserPageSession,
} from './url-guard.ts';

type FrameFieldAnswer = FieldProblem | 'missing' | 'found' | 'typed' | 'rejected';

/** Card fields that take words. In all others it is the digits that count, however the field writes them. */
const TEXT_FIELDS: ReadonlySet<string> = new Set(['cardholderName', 'postalCode']);

/** How a value can be written, for fields that take it only in one way, such as a year with two digits. */
function formsOf(fieldName: string | undefined, value: string): readonly string[] {
  if (fieldName === 'expiry') return [value, value.replace('/', '')];
  if (fieldName === 'expYear') return [value, value.slice(-2)];
  return [value];
}

/**
 * `typeInto(el, forms, byDigits)` types as a person does, so that a field which puts in spaces or keeps its content itself
 * takes it, and looks whether it is there. A field that takes nothing that is typed gets it set.
 */
const TYPE_HELPER = `function typeInto(el, forms, byDigits) {
    const digits = (text) => String(text || '').replace(/\\D+/g, '');
    const tell = (type) => el.dispatchEvent(new Event(type, { bubbles: true }));
    if (el.tagName.toLowerCase() === 'select') {
      const valueOf = (option) => Number(digits(option.value) || digits(option.text) || NaN);
      const pick = Array.from(el.options).find((option) => !option.disabled && forms.some((form) => Number(digits(form)) === valueOf(option)));
      if (!pick) return false;
      el.selectedIndex = pick.index;
      tell('input');
      tell('change');
      return true;
    }
    const has = (form) => {
      if (!byDigits) return el.value.trim() !== '';
      const now = digits(el.value);
      const wanted = digits(form);
      // "12/29" can stand there as "12 / 2029".
      return now === wanted || (wanted.length === 4 && now === wanted.slice(0, 2) + '20' + wanted.slice(2));
    };
    const ways = [
      (form) => { el.select(); el.ownerDocument.execCommand('insertText', false, form); },
      (form) => { el.value = form; tell('input'); },
    ];
    for (const form of forms) {
      if (byDigits && el.maxLength > 0 && form.length > el.maxLength) continue;
      for (const write of ways) {
        el.focus();
        write(form);
        if (!has(form)) continue;
        tell('change');
        el.blur();
        return true;
      }
    }
    return false;
  }`;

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
      let pageOrigin = liveOrigin;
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
        pageOrigin = canonicalRequested;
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
            reason: `What is saved for "${entry.fieldName}" only says where it is kept, so nothing was typed.`,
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

      const buildSecretTargetCheckExpr = (selector: string, fieldName?: string, expectedOrigin = pageOrigin): string => {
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

      const cardMark = randomUUID();
      /**
       * Looks at a field in a frame, and with `forms` types one of them into it. What it is allowed to go into is checked in the
       * frame itself and in the same run: its address is the one that was looked at, and the field is there and can be seen.
       */
      const inFrame = async (frame: FrameOfField, fieldName: string | undefined, forms?: readonly string[]): Promise<FrameFieldAnswer> => {
        const placed = host.controlFrames.get(pageId)?.get(frame.ref);
        const selector = host.internalControlSelectors.get(pageId)?.get(frame.ref);
        const origin = placed && parsePinnedHttpsOrigin(placed.url);
        if (!placed || selector === undefined || !origin || placed.url !== frame.url) return 'moved';
        if (forms === undefined && !await isFrameSeen(cdp, placed)) return 'unseen';
        const expr = `(() => {
          if (String(location.href).split('#')[0] !== ${JSON.stringify(placed.url)}) return 'moved';
          const el = (() => {
            ${buildSecretTargetCheckExpr(selector, fieldName, origin)}
            return el;
          })();
          if (!el) return 'missing';
          ${SEEN_HELPER}
          if (!isSeen(el)) return 'unseen';
          ${forms === undefined ? 'return \'found\';' : `${markCardFrame(cardMark)} ${TYPE_HELPER} return typeInto(el, ${JSON.stringify(forms)}, ${JSON.stringify(!TEXT_FIELDS.has(fieldName ?? ''))}) ? 'typed' : 'rejected';`}
        })()`;
        const { evalRes, frameUrl } = await host.evaluateInIsolatedWorld(cdp, expr, { ...placed.address, isHeard: forms !== undefined });
        if (frameUrl !== undefined && frameUrl !== placed.url) return 'moved';
        return (evalRes['result'] as { value?: FrameFieldAnswer } | undefined)?.value ?? 'rejected';
      };
      /** What the frame says before anything is typed. A frame that is gone doesn't answer. */
      const lookInFrame = (frame: FrameOfField, fieldName: string | undefined): Promise<FrameFieldAnswer> => inFrame(frame, fieldName).catch(() => 'moved');
      const asProblem = (answer: FrameFieldAnswer): boolean | FieldProblem => (answer === 'moved' || answer === 'unseen' ? answer : answer === 'found' || answer === 'typed');

      let typedAny = false;
      try {
        const batchRes = await executeSecretFillBatch(
          {
            probeSelector: async (selector, fieldName, frame) => {
              if (!host.pages.has(pageId) || host.cdpClients.get(pageId) !== cdp || cdp.isClosed()) {
                return false;
              }
              if (frame) return asProblem(await lookInFrame(frame, fieldName));
              const resolvedSel = host.resolvePossiblyRedactedSelector(pageId, selector);
              const expr = `(() => {
              ${buildSecretTargetCheckExpr(resolvedSel, fieldName)}
              return true;
            })()`;
              const { evalRes: res, frameUrl } = await host.evaluateInIsolatedWorld(cdp, expr);
              if (frameUrl !== undefined && parsePinnedHttpsOrigin(frameUrl) !== pageOrigin) {
                return false;
              }
              return Boolean((res['result'] as { value?: unknown } | undefined)?.value);
            },
            typeIntoSelector: async (selector, value, fieldName, frame) => {
              if (!host.pages.has(pageId) || host.cdpClients.get(pageId) !== cdp || cdp.isClosed()) {
                return false;
              }
              if (requireArmedGuard && !host.guard.hasLiveMaterial(sid, pageId)) {
                return false;
              }
              const resolvedSel = frame
                ? host.internalControlSelectors.get(pageId)?.get(frame.ref) ?? selector
                : host.resolvePossiblyRedactedSelector(pageId, selector);
              // Re-verify Chromium's authoritative frame URL BEFORE typing into the isolated world
              const preFrame = await host.getAuthoritativeFrameInfo(cdp);
              if (preFrame.url !== undefined && parsePinnedHttpsOrigin(preFrame.url) !== pageOrigin) {
                return false;
              }
              const look = frame && await lookInFrame(frame, fieldName);
              if (look && look !== 'found') return asProblem(look);
              const hadTyped = typedAny;
              typedAny = true;
              const filledSelectors = host.secretFilledSelectorsByPage.get(pageId) ?? new Set<string>();
              filledSelectors.add(selector);
              filledSelectors.add(resolvedSel);
              host.secretFilledSelectorsByPage.set(pageId, filledSelectors);
              if (frame) {
                host.cardMarks.set(pageId, cardMark);
                const answer = await inFrame(frame, fieldName, formsOf(fieldName, value)).catch((): FrameFieldAnswer => 'rejected');
                // The frame was gone or changed at the last moment, before anything was typed.
                if (answer !== 'typed' && answer !== 'rejected') typedAny = hadTyped;
                // A frame that is just leaving takes nothing any more.
                return asProblem(answer === 'rejected' && await lookInFrame(frame, fieldName) === 'moved' ? 'moved' : answer);
              }
              if (fieldName === 'number') host.cardMarks.delete(pageId);
              const forms = formsOf(fieldName, value);
              const short = forms.at(-1)!;
              const expr = `(() => {
              ${buildSecretTargetCheckExpr(resolvedSel, fieldName)}
              if (el.tagName.toLowerCase() === 'select') {
                ${TYPE_HELPER}
                return typeInto(el, ${JSON.stringify(forms)}, true);
              }
              el.focus();
              el.value = ${JSON.stringify(value)};
              ${short === value ? '' : `if (el.maxLength > 0 && el.maxLength < ${value.length}) el.value = ${JSON.stringify(short)};`}
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            })()`;
              const { evalRes: res, frameUrl } = await host.evaluateInIsolatedWorld(cdp, expr, { isHeard: true });
              if (frameUrl !== undefined && parsePinnedHttpsOrigin(frameUrl) !== pageOrigin) {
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

/** What is saved under a name, also when a password manager keeps it. */
async function savedSecret(host: BrowserControllerHost, key: string): Promise<string> {
  let value: string | undefined;
  try {
    value = await host.secretResolverAsync?.(key);
  } catch (err) {
    throw host.whyNoSecret ? new SignInNeededError(host.whyNoSecret(key)) : err;
  }
  value ??= host.secretResolver?.(key);
  if (value && !UNRESOLVED_BROWSER_SECRET_REF_RE.test(value.trim())) return value;
  throw new SignInNeededError(host.whyNoSecret?.(key) ?? (value ? cantBeRead(key) : notEntered(key)));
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
      let credRun: Awaited<ReturnType<typeof browserCredentialPageBattery.run>> | undefined;
      try {
        credRun = await withCallLimit(port, CALL_LIMIT_MS, undefined, (signal) => browserCredentialPageBattery.run(
          port,
          { url: safeLiveUrl, title: safeLiveTitle, expectedSite },
          { site: 'mod-browser.credential-page', signal },
        ));
      } catch {
        // Without an answer the site the caller named decides, as when no decision model is set
      }
      if (credRun && !(credRun.readings.legitimate_surface.outcome === 'act' && credRun.readings.legitimate_surface.verdict === 'yes')) {
        throw new Error(`Refused browser.secretFill: the decision model could not make sure that "${safeLiveUrl}" is a real sign-in or payment page of "${expectedSite}".`);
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
    const res = await host.fillSecretBatch(
      pageId,
      [{ fieldName: trimmedKey, selector, value: await savedSecret(host, trimmedKey) }],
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
    const scrubbed = firstChars(host.scrubForPage(raw, pageId, currentPage.sessionId), 32 * 1024);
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
    const items = readLocalBrowserHistory(profile, options);
    // Reading browser history exposes the session to untrusted external webpage titles/URLs
    if (normalizedSessionId && items.length > 0) {
      const allHistory = items.map((it) => `${it.title} ${it.url}`).join('\n');
      host.recordBrowserExposure(normalizedSessionId, `browser-history:${profile.id}`, allHistory);
    }
    return { profile, items };
  }
