import { firstChars, unrefTimer } from '@goodvibes/contracts';
import { freeMemory } from '@goodvibes/sandbox';
import {
  browserActionSafetyBattery,
  browserControlIdentityBattery,
  browserFailureRemediationBattery,
  pageContentBattery,
  pageSummaryBattery,
} from './batteries.ts';
import type { BrowserControllerHost, FrameAddress, KnownName } from './controller-host.ts';
import { readOtherFrames } from './frames.ts';
import { PageBoxOpenError, type PageBox } from './page-box.ts';
import {
  isPaymentCheckoutAction,
  ORDER_SUBMIT_REFUSAL_FIX,
  placesOrder,
} from './order-submission.ts';
import {
  buildControlSnapshot,
  collectPageScript,
  FIND_ELEMENT_DEEP_HELPER,
  isFormSubmittingAction,
  keyCanSubmit,
  keyPressEvent,
  leftOutOf,
  NAME_NOW_HELPER,
  type BrowserControlSnapshot,
  type BrowserPageControlSnapshot,
  type CollectedPage,
  type RawDomControl,
} from './snapshot.ts';
import {
  DESCRIBE_DOM_ACTIVATION_HELPER,
  isDestructiveSubmitLabel,
  parsePinnedHttpsOrigin,
  runWithBatteryTimeout,
  type BrowserFailureRemediationResult,
  type BrowserPageSession,
  type BrowserRefActionInput,
  type LiveElementInspectInfo,
  type LiveNodeInspectInfo,
} from './url-guard.ts';

/** The beginning of a page's text, which is kept with the page. */
export const KEPT_TEXT_CHARS = 32 * 1024;
/** How often each character of a page is in memory while the page is read, in the browser and here. */
const COPIES_OF_A_PAGE = 16;

/** A control keeps its ref while it has its name and its place in the page, and its ref never goes to another control. */
function giveRefs(host: BrowserControllerHost, pageId: string, controls: readonly { readonly control: RawDomControl; readonly frame?: FrameAddress | undefined }[]): string[] {
  const before = host.controlRefs.get(pageId);
  let last = before?.last ?? 0;
  const refs = new Map<string, string>();
  const names = new Map<string, KnownName>();
  const given = controls.map(({ control, frame }) => {
    const key = JSON.stringify([frame, control.selector, control.tag, control.inputType, control.name]);
    const ref = (refs.has(key) ? undefined : before?.refs.get(key)) ?? `e${last += 1}`;
    refs.set(key, ref);
    names.set(ref, { name: control.name });
    return ref;
  });
  host.controlRefs.set(pageId, { last, refs, names });
  return given;
}

/** Without what a stylesheet changes when a control comes into view. */
const plainName = (name: string): string => name.toLowerCase().replace(/\s+/g, '');

/**
 * The page can put another control in the place of one that was shown, or give it another meaning ("Keep" became "Delete").
 * Then nothing is done with it before the reader has been told, in the words this gives back. After that it counts by its new name.
 */
function noteNewName(host: BrowserControllerHost, page: BrowserPageSession, ref: string, now: unknown): string | undefined {
  const names = host.controlRefs.get(page.pageId)?.names;
  const known = names?.get(ref);
  if (!names || !known || typeof now !== 'string') return undefined;
  const [before, after] = [known.name, now].map((name) => (known.hasChanged ? plainName(name).replace(/\d+/g, '#') : plainName(name)));
  if (before === after) return undefined;
  names.set(ref, { name: now, hasChanged: true });
  const [oldName, newName] = [known.name, now].map((name) => host.scrubForPage(name, page.pageId, page.sessionId));
  const snap = host.controlSnapshots.get(page.pageId);
  if (snap) host.controlSnapshots.set(page.pageId, { ...snap, controls: snap.controls.map((each) => (each.ref === ref ? { ...each, name: newName! } : each)) });
  const called = (name: string): string => (name ? `“${name}”` : 'a control without a name');
  return `Nothing was done: the page has changed. ${ref} was ${called(oldName!)} and is ${called(newName!)} now. Use ${ref} again if that is the one you want, or take a new snapshot (browser_snapshot).`;
}

/** `shownText` picks what of the page the reader gets to see. Without it that is the beginning and all controls. */
export async function snapshotControlsInternalImpl(
  host: BrowserControllerHost,

    pageId: string,
    readerSessionId: string | undefined,
    allowInternalContainedText: boolean,
    shownText?: (snap: BrowserPageControlSnapshot) => string,
    stop?: AbortSignal,
  ): Promise<BrowserPageControlSnapshot> {
    if (readerSessionId !== undefined) {
      host.assertPageOwnedBySession(pageId, readerSessionId);
    }
    const page = host.pages.get(pageId);
    if (!page) throw new Error(`Unknown browser page: ${pageId}`);
    const startEpoch = host.getOrInitSecretContainmentEpoch(pageId);
    const preContained = host.hasActiveSecretContainment(pageId);
    const cdp = host.cdpClients.get(pageId);
    if (!cdp) {
      const secretContained = preContained;
      const rawSnap = buildControlSnapshot({
        pageId,
        sessionId: host.resolveSnapshotSessionId(pageId, page.sessionId),
        url: page.url,
        title: page.title,
        textExcerpt: secretContained && !allowInternalContainedText ? '[REDACTED_LIVE_SECRET_PAGE]' : host.pageTexts.get(pageId) ?? page.textExcerpt,
        rawControls: [],
        guard: host.guard,
      });
      const redactedSnap: BrowserPageControlSnapshot = secretContained
        ? { ...rawSnap, textExcerpt: '[REDACTED_LIVE_SECRET_PAGE]' }
        : rawSnap;
      host.recordUntrustedRead(
        page,
        readerSessionId,
        page.url,
        secretContained
          ? [redactedSnap.url, redactedSnap.title].filter(Boolean).join('\n')
          : [rawSnap.url, rawSnap.title, shownText?.(rawSnap) ?? firstChars(rawSnap.textExcerpt, KEPT_TEXT_CHARS)].filter(Boolean).join('\n'),
      );
      host.controlSnapshots.set(pageId, { ...redactedSnap, textExcerpt: '' });
      return secretContained && !allowInternalContainedText ? redactedSnap : rawSnap;
    }

    const script = collectPageScript(Math.floor(freeMemory() / COPIES_OF_A_PAGE));
    const { evalRes: res, frameUrl: authoritativeSnapUrl, frameTree } = await host.evaluateInIsolatedWorld(cdp, script, { reading: { stop } });
    if (!host.pages.has(pageId) || host.cdpClients.get(pageId) !== cdp) {
      throw new Error(`Browser page "${pageId}" was closed while capturing control snapshot.`);
    }
    const rawStr = ((res['result'] as { value?: unknown } | undefined)?.value ?? '{}') as string;
    const parsed = JSON.parse(rawStr) as CollectedPage;
    const controls = Array.isArray(parsed.controls) ? parsed.controls : [];
    // What a purchase is checked against is the shop's own page, never a frame in it.
    const readFrames = !allowInternalContainedText && !preContained;
    const otherFrames = readFrames ? await readOtherFrames(host, cdp, pageId, frameTree, script, stop) : { frames: [], missing: [] };
    stop?.throwIfAborted();

    // Optionally run System One `browserControlIdentityBattery` on ambiguous unnamed text inputs.
    // NEVER send raw/unscrubbed control names to judgmentPort, and skip LLM control classification
    // altogether whenever secret/card containment is active (or epoch changed) on this page.
    const isContainedOrEpochChanged = (): boolean =>
      preContained
      || host.hasActiveSecretContainment(pageId)
      || host.secretContainmentEpochByPage.get(pageId) !== startEpoch;
    const port = isContainedOrEpochChanged() ? undefined : host.judgmentPort?.();
    const enrichedControls: RawDomControl[] = [];
    let judgedCount = 0;
    for (const ctrl of controls) {
      if (
        port
        && !isContainedOrEpochChanged()
        && host.pages.has(pageId)
        && host.cdpClients.get(pageId) === cdp
        && judgedCount < 6
        && ctrl.tag === 'input'
        && !ctrl.autocomplete
        && ctrl.inputType !== 'password'
        && ctrl.name
      ) {
        judgedCount += 1;
        try {
          const scrubbedName = host.scrubForPage(ctrl.name, pageId, page.sessionId);
          const idRun = await runWithBatteryTimeout(
            15_000,
            'Control identity classification timed out',
            (signal) => browserControlIdentityBattery.run(
              port,
              { tag: ctrl.tag, name: scrubbedName, inputType: ctrl.inputType ?? 'text', autocomplete: ctrl.autocomplete ?? '' },
              { site: 'mod-browser.control-identity', signal },
            ),
          );
          if (!host.pages.has(pageId) || host.cdpClients.get(pageId) !== cdp) {
            throw new Error(`Browser page "${pageId}" was closed while capturing control snapshot.`);
          }
          if (idRun.readings.field_kind.outcome === 'act' && idRun.readings.field_kind.choice !== 'normal') {
            enrichedControls.push({ ...ctrl, autocomplete: idRun.readings.field_kind.choice });
            continue;
          }
        } catch (err) {
          if (err instanceof Error && err.message.includes('was closed while capturing control snapshot')) {
            throw err;
          }
          /* fall back to deterministic detector */
        }
      }
      enrichedControls.push(ctrl);
    }

    if (!host.pages.has(pageId) || host.cdpClients.get(pageId) !== cdp) {
      throw new Error(`Browser page "${pageId}" was closed while capturing control snapshot.`);
    }

    const effectiveSnapHref = authoritativeSnapUrl || parsed.href;
    const resolvedLive = effectiveSnapHref
      ? await host.resolveLiveUrlWithUserinfoMarker(effectiveSnapHref, pageId, page.sessionId)
      : null;
    // C3: Re-verify page liveness and monotonic secret containment epoch after ALL awaits so a
    // closed page can NEVER be resurrected in `host.pages`/`host.controlSnapshots` or leak raw text.
    const livePage = host.pages.get(pageId);
    if (!livePage || host.cdpClients.get(pageId) !== cdp) {
      throw new Error(`Browser page "${pageId}" was closed while capturing control snapshot.`);
    }
    const postContained = isContainedOrEpochChanged();
    const rawLiveUrl = resolvedLive ? resolvedLive.safe.toString() : livePage.url;
    const storedPageUrl = resolvedLive ? resolvedLive.cleanUrl : host.scrubForPage(livePage.url, pageId, livePage.sessionId);
    const snapUrl = resolvedLive ? resolvedLive.markedUrl : storedPageUrl;
    const shownFrames = postContained ? [] : otherFrames.frames;
    const found: { readonly control: RawDomControl; readonly frame?: FrameAddress | undefined }[] = [
      ...enrichedControls.map((control) => ({ control })),
      ...shownFrames.flatMap((frame) => frame.controls.map((control) => ({ control: { ...control, frame: frame.host }, frame: frame.address }))),
    ];
    const refs = giveRefs(host, pageId, found);
    const pageText = [
      parsed.text ?? '',
      ...(readFrames ? parsed.frameTexts ?? [] : []).map((text) => `[Frame]\n${text.trim()}`),
      ...shownFrames.filter((frame) => frame.text).map((frame) => `[Frame from ${frame.host}]\n${frame.text}`),
    ].join('\n\n');
    const leftOut = [leftOutOf(parsed), ...shownFrames.map((frame) => frame.leftOut)];
    const missing = {
      textChars: leftOut.reduce((sum, each) => sum + each.textChars, 0),
      controls: leftOut.reduce((sum, each) => sum + each.controls, 0),
      frames: postContained || !readFrames ? [] : [...(parsed.waitingFrames ?? []), ...otherFrames.missing],
    };
    const rawSnap = buildControlSnapshot({
      pageId,
      sessionId: host.resolveSnapshotSessionId(pageId, livePage.sessionId),
      url: snapUrl,
      title: parsed.title || livePage.title,
      textExcerpt: postContained && !allowInternalContainedText ? '[REDACTED_LIVE_SECRET_PAGE]' : pageText,
      rawControls: found.map(({ control }) => control),
      refs,
      guard: host.guard,
      secretContained: postContained,
      extraSensitiveSelectors: host.secretFilledSelectorsByPage.get(pageId),
      ...(missing.textChars > 0 || missing.controls > 0 || missing.frames.length > 0 ? { missing } : {}),
    });
    // Store raw internal DOM selectors in a private controller-only map keyed by (pageId, ref) so
    // CardFieldGuard CVV redaction on public snapshot selectors never breaks submitApprovedCheckoutRef.
    host.internalControlSelectors.set(pageId, new Map(found.map(({ control }, i) => [refs[i]!, control.selector])));
    host.controlFrames.set(pageId, new Map(found.flatMap(({ frame }, i) => (frame ? [[refs[i]!, frame]] : []))));
    const redactedSnap: BrowserPageControlSnapshot = postContained
      ? { ...rawSnap, textExcerpt: '[REDACTED_LIVE_SECRET_PAGE]' }
      : rawSnap;
    if (!postContained) {
      host.pages.set(pageId, {
        ...livePage,
        url: storedPageUrl,
        title: rawSnap.title,
        textExcerpt: firstChars(rawSnap.textExcerpt, KEPT_TEXT_CHARS),
        updatedAt: Date.now(),
      });
      const read = shownText?.(rawSnap) ?? [
        firstChars(rawSnap.textExcerpt, KEPT_TEXT_CHARS),
        ...rawSnap.controls.flatMap((c) => [c.name, c.selector, !c.sensitive ? (c.value ?? '') : '']).filter(Boolean),
      ].join('\n');
      host.recordUntrustedRead(livePage, readerSessionId, rawLiveUrl, [rawSnap.url, rawSnap.title, read].filter(Boolean).join('\n'));
      for (const frame of shownFrames) {
        const beginning = firstChars(host.scrubForPage(frame.text, pageId, livePage.sessionId), KEPT_TEXT_CHARS);
        host.recordUntrustedRead(livePage, readerSessionId, frame.url, beginning);
      }
    } else {
      const containedControlMeta = redactedSnap.controls
        .flatMap((c) => [c.name, c.selector])
        .filter(Boolean)
        .join('\n');
      host.recordUntrustedRead(
        livePage,
        readerSessionId,
        rawLiveUrl,
        [redactedSnap.url, redactedSnap.title, containedControlMeta].filter(Boolean).join('\n'),
      );
      if (storedPageUrl !== livePage.url) {
        host.pages.set(pageId, { ...livePage, url: storedPageUrl, updatedAt: Date.now() });
      }
    }
    host.controlSnapshots.set(pageId, { ...redactedSnap, textExcerpt: '' });
    return postContained && !allowInternalContainedText ? redactedSnap : rawSnap;
  }

export function assertNotBlockedOrderOrContainedSubmitImpl(
  host: BrowserControllerHost,
  
    page: BrowserPageSession,
    params: {
      readonly action: string;
      readonly label: string;
      readonly role?: string | undefined;
      readonly selector?: string | undefined;
      readonly submits: boolean;
      readonly formSubmitLabel?: string | undefined;
      readonly paymentActionToken?: object | undefined;
    },
  ): void {
    if (isPaymentCheckoutAction(params.paymentActionToken)) return;
    const safeLabel = host.scrubForPage(params.label || params.selector || '', page.pageId, page.sessionId);
    const trimmedLabel = params.label.trim();
    const labelPlacesOrder = Boolean(trimmedLabel && placesOrder({ name: trimmedLabel, role: params.role }));
    const normalizedSelector = params.selector
      ? params.selector.replace(/[^a-zA-Z0-9]+/g, ' ').trim()
      : '';
    const selectorPlacesOrder = Boolean(
      !trimmedLabel
      && normalizedSelector
      && placesOrder({ name: normalizedSelector, role: params.role }),
    );
    const trimmedFormSubmit = params.formSubmitLabel?.trim() ?? '';
    const formSubmitPlacesOrder = Boolean(
      params.submits
      && trimmedFormSubmit
      && placesOrder({ name: trimmedFormSubmit, role: 'button' }),
    );
    if (labelPlacesOrder || selectorPlacesOrder || formSubmitPlacesOrder) {
      throw new Error(
        `Blocked potentially irreversible form submission (order placement) on "${safeLabel}": ${ORDER_SUBMIT_REFUSAL_FIX}`,
      );
    }
    if (params.submits && host.hasActiveSecretContainment(page.pageId)) {
      throw new Error(
        `Blocked potentially irreversible form submission on secret-contained page "${page.pageId}" ("${safeLabel}"): ${ORDER_SUBMIT_REFUSAL_FIX}`,
      );
    }
  }

export async function assertSafeSubmissionActionImpl(
  host: BrowserControllerHost,
  
    page: BrowserPageSession,
    action: string,
    targetLabel: string,
    confirmed?: boolean,
  ): Promise<void> {
    if (confirmed || host.runsWithoutAsking?.(page.sessionId)) return;
    const safeLabel = host.scrubForPage(targetLabel, page.pageId, page.sessionId);
    const safeUrl = host.scrubForPage(page.url, page.pageId, page.sessionId);
    const port = host.judgmentPort?.();
    if (port) {
      let safetyRun: Awaited<ReturnType<typeof browserActionSafetyBattery.run>> | undefined;
      try {
        safetyRun = await runWithBatteryTimeout(
          15_000,
          'Browser action safety evaluation timed out',
          (signal) => browserActionSafetyBattery.run(
            port,
            { action, targetLabel: safeLabel, url: safeUrl },
            { site: 'mod-browser.action-safety', signal },
          ),
        );
      } catch {
        // Without an answer the label decides below, as when no decision model is set
      }
      if (safetyRun) {
        const { safe_to_execute: safe } = safetyRun.readings;
        if (safe.outcome === 'act' && safe.verdict === 'yes') return;
        throw new Error(`Blocked potentially irreversible form submission on "${safeLabel}": the check could not make sure that it can be undone. Tell the user.`);
      }
    }
    if (isDestructiveSubmitLabel(safeLabel)) {
      throw new Error(`Blocked potentially irreversible submission on "${safeLabel}": its label says that it can't be undone. Tell the user.`);
    }
  }

/** The box that is open on a page as the agent may see it: without secrets, and with no wording from a page that holds some. */
export function openPageBoxImpl(
  host: BrowserControllerHost,
  pageId: string,
  readerSessionId?: string,
  options?: { readonly forCheckout?: boolean | undefined },
): PageBox | undefined {
  const page = host.pages.get(pageId);
  const box = host.cdpClients.get(pageId)?.openBox();
  if (!page || !box) return undefined;
  if (host.hasActiveSecretContainment(pageId) && !options?.forCheckout) return { type: box.type, message: '[REDACTED_LIVE_SECRET_PAGE]' };
  const show = (text: string): string => firstChars(host.scrubForPage(text, pageId, page.sessionId), 2_000);
  const message = show(box.message);
  host.recordUntrustedRead(page, readerSessionId, page.url, message);
  return { type: box.type, message, ...(box.defaultText !== undefined ? { defaultText: show(box.defaultText) } : {}) };
}

/**
 * Answers the box that is open on a page. OK is held to the same checks as a click: a question that says it places an
 * order belongs to the payment flow, and one that says it deletes something is checked like a button that does.
 */
export async function answerPageBoxImpl(
  host: BrowserControllerHost,
  pageId: string,
  answer: { readonly accept: boolean; readonly text?: string | undefined; readonly confirmed?: boolean | undefined },
  paymentActionToken?: object | undefined,
): Promise<void> {
  const { page, cdp } = host.requireCdp(pageId);
  const box = cdp.openBox();
  if (!box) throw new Error('No box is open on this page.');
  if (answer.accept && (box.type === 'confirm' || box.type === 'prompt')) {
    assertNotBlockedOrderOrContainedSubmitImpl(host, page, {
      action: 'click',
      label: box.message,
      role: 'button',
      submits: true,
      paymentActionToken,
    });
    if (isDestructiveSubmitLabel(box.message)) {
      await assertSafeSubmissionActionImpl(host, page, 'click', box.message, answer.confirmed);
      if (cdp.openBox() !== box) throw new Error('The box on this page has changed; read it again with browser_snapshot.');
    }
  }
  await cdp.answerBox(answer.accept, box.type === 'prompt' && answer.accept ? answer.text ?? box.defaultText ?? '' : undefined);
  // The page goes on where it stopped, which may bring up the next box at once.
  await cdp.send('Runtime.evaluate', { expression: '0', returnByValue: true }).catch(() => {});
}

  /**
   * Execute a ref-addressed DOM action with identity re-verification and form-submission safety checks.
   */
export async function actRefInternalImpl(
  host: BrowserControllerHost,
  pageId: string,
    input: BrowserRefActionInput,
    paymentActionToken: object | undefined,
    expectedOrigin?: string | undefined,
  ): Promise<{ readonly ok: boolean; readonly ref: string; readonly action: string; readonly control?: BrowserControlSnapshot | undefined }> {
    let pinnedOrigin: string | undefined;
    if (expectedOrigin !== undefined) {
      pinnedOrigin = parsePinnedHttpsOrigin(expectedOrigin);
      if (!pinnedOrigin) {
        throw new Error('Refused checkout submit: expectedOrigin must be a valid https: origin without URL userinfo.');
      }
    }
    /** Of an order it has to be known that it was not sent. */
    const nothingDone = (why: string): Error => new Error(pinnedOrigin !== undefined ? `Refused checkout submit: ${why}` : why);
    const { page, cdp } = host.requireCdp(pageId);
    const snap = host.controlSnapshots.get(pageId) ?? (await host.snapshotControls(pageId));
    const ctrl = snap.controls.find((c) => c.ref === input.ref);
    if (!ctrl && input.action !== 'scroll') {
      throw nothingDone(`No control on page "${pageId}" has the ref "${input.ref}" now. The page may have changed: take a new snapshot (browser_snapshot) and use the ref from it.`);
    }

    const effectiveKey = input.action === 'press' ? (input.key ?? 'Enter') : input.key;
    const rawTargetSelector = ctrl ? host.resolveInternalSelector(pageId, ctrl) : '';
    const frameOf = (ref: string): FrameAddress | undefined => host.controlFrames.get(pageId)?.get(ref);
    const frame = ctrl ? frameOf(ctrl.ref) : undefined;
    let gatedBySnapshot = false;
    let liveGated = false;
    let expectedActivationState: {
      readonly tag?: string | undefined;
      readonly submits?: boolean | undefined;
      readonly inForm?: boolean | undefined;
      readonly label?: string | undefined;
      readonly formSubmitLabel?: string | undefined;
      readonly targetSignature?: string | undefined;
    } | undefined;
    const computeTargetSignature = (targets: readonly LiveNodeInspectInfo[]): string =>
      targets
        .map((t) => `${t.submits ? '1' : '0'}:${t.inForm ? '1' : '0'}:${String(t.label ?? '').trim()}:${String(t.formSubmitLabel ?? '').trim()}`)
        .join('|');
    if (ctrl) {
      // Outward-effect form submission, order placement, secret-contained submit, and destructive action safety gate
      const targetLabel = ctrl.name || ctrl.selector;
      const submits = isFormSubmittingAction(ctrl, input.action, effectiveKey);
      const isSubmitOrClickAction =
        input.action === 'click'
        || (input.action === 'press' && effectiveKey !== undefined && keyCanSubmit(effectiveKey, true));
      const snapFormSubmitControls = input.action === 'press' && submits && !ctrl.submits && ctrl.inForm
        ? snap.controls.filter((c) => c.submits && Boolean(c.name.trim()) && frameOf(c.ref) === frame)
        : [];
      const snapFormOrderSubmit = snapFormSubmitControls.find((c) => placesOrder({ name: c.name, role: c.role }))?.name;
      const snapDestructiveFormSubmit = snapFormSubmitControls.find((c) => isDestructiveSubmitLabel(c.name))?.name;
      const snapDefaultFormSubmit = snapFormSubmitControls[0]?.name;
      if (isSubmitOrClickAction) {
        assertNotBlockedOrderOrContainedSubmitImpl(host, page, {
          action: input.action,
          label: ctrl.name,
          role: ctrl.role,
          selector: ctrl.selector,
          submits,
          formSubmitLabel: snapFormOrderSubmit ?? snapDefaultFormSubmit,
          paymentActionToken,
        });
      }
      const destructiveAction = isSubmitOrClickAction && (
        isDestructiveSubmitLabel(targetLabel)
        || Boolean(snapDestructiveFormSubmit)
      );
      const snapshotGateLabel = snapDestructiveFormSubmit
        || (isDestructiveSubmitLabel(targetLabel) ? targetLabel : undefined)
        || (submits && !ctrl.submits ? snapDefaultFormSubmit : undefined)
        || targetLabel;
      if (submits || destructiveAction) {
        gatedBySnapshot = true;
        await assertSafeSubmissionActionImpl(host, page, input.action, snapshotGateLabel, input.confirmed);
      }

      // Re-verify live DOM identity (tag must still match snapshot) and live submission/order/destructive state
      // inside a fresh isolated V8 world so main-world script tampering cannot spoof attributes/JSON/location.
      const originCheckPrefix = pinnedOrigin !== undefined
        ? `
        if (typeof location === 'undefined' || !location || location.protocol !== 'https:') return JSON.stringify({ originError: 'protocol' });
        if (!(() => { try { const u = new URL(location.href); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; } })()) return JSON.stringify({ originError: 'userinfo' });
        if ((location.origin || '') !== ${JSON.stringify(pinnedOrigin)}) return JSON.stringify({ originError: 'mismatch' });`
        : '';
      const ownerDocOriginCheck = pinnedOrigin !== undefined
        ? `
        if (!el.ownerDocument || !el.ownerDocument.location) return JSON.stringify({ originError: 'doc_mismatch' });
        if (el.ownerDocument.location.origin !== ${JSON.stringify(pinnedOrigin)}) return JSON.stringify({ originError: 'doc_mismatch' });
        if (el.ownerDocument.location.href && !(() => { try { const u = new URL(el.ownerDocument.location.href); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; } })()) return JSON.stringify({ originError: 'userinfo' });`
        : '';
      const verifyExpr = `(() => {
        ${FIND_ELEMENT_DEEP_HELPER}
        ${NAME_NOW_HELPER}
        ${DESCRIBE_DOM_ACTIVATION_HELPER}${originCheckPrefix}
        const el = findEl(${JSON.stringify(rawTargetSelector)});
        if (!el) return null;${ownerDocOriginCheck}
        const tag = el.tagName.toLowerCase();
        const selfInfo = describeNode(el);
        const targetInfos = resolveActivationTargets(el).map(describeNode);
        const inForm = selfInfo.inForm || targetInfos.some((t) => t.inForm);
        const submits = selfInfo.submits || targetInfos.some((t) => t.submits);
        const formSubmitLabel = selfInfo.formSubmitLabel || (targetInfos.find((t) => t.formSubmitLabel)?.formSubmitLabel ?? '');
        /* JSON.stringify({ tag, inForm, submits, label }) */
        return JSON.stringify({
          tag,
          name: nameNow(el),
          inForm,
          submits,
          label: selfInfo.label,
          role: selfInfo.role,
          formSubmitLabel,
          targets: targetInfos,
        });
      })()`;
      const { evalRes: verifyRes, frameUrl: authoritativeVerifyUrl } = await host.evaluateInIsolatedWorld(cdp, verifyExpr, frame);
      if (verifyRes['exceptionDetails']) {
        throw new Error(`Refused browser ${input.action} on "${input.ref}": live control safety inspection failed.`);
      }
      if (pinnedOrigin !== undefined && authoritativeVerifyUrl !== undefined) {
        const authOrigin = parsePinnedHttpsOrigin(authoritativeVerifyUrl);
        if (!authOrigin) {
          throw new Error('Refused checkout submit: live page must use https: without URL userinfo.');
        }
        if (authOrigin !== pinnedOrigin) {
          throw new Error(`Refused checkout submit: live page origin drifted from pinned origin "${pinnedOrigin}".`);
        }
      }
      const rawVerify = (verifyRes['result'] as { value?: unknown } | undefined)?.value;
      let liveInfo: LiveElementInspectInfo | null = null;
      let hadStructuredLiveInfo = false;
      if (typeof rawVerify === 'string') {
        if (rawVerify.startsWith('{')) {
          try {
            liveInfo = JSON.parse(rawVerify) as LiveElementInspectInfo;
            hadStructuredLiveInfo = true;
          } catch {
            liveInfo = { tag: rawVerify };
          }
        } else {
          liveInfo = { tag: rawVerify };
        }
      } else if (rawVerify && typeof rawVerify === 'object') {
        liveInfo = rawVerify as LiveElementInspectInfo;
        hadStructuredLiveInfo = true;
      }
      if (pinnedOrigin !== undefined && liveInfo?.originError) {
        if (liveInfo.originError === 'protocol' || liveInfo.originError === 'userinfo') {
          throw new Error('Refused checkout submit: live page must use https: without URL userinfo.');
        }
        throw new Error(`Refused checkout submit: live page origin drifted from pinned origin "${pinnedOrigin}".`);
      }
      const liveTag = liveInfo?.tag;
      if (liveTag !== ctrl.tag) {
        throw nothingDone(`Stale ref "${ctrl.ref}": expected <${ctrl.tag}> but found ${String(liveTag ?? 'missing')}; refresh snapshot.`);
      }
      const newName = input.action === 'scroll' ? undefined : noteNewName(host, page, ctrl.ref, liveInfo?.name);
      if (newName !== undefined) throw nothingDone(newName);

      if (isSubmitOrClickAction) {
        const liveTargets = Array.isArray(liveInfo?.targets) ? liveInfo.targets : [];
        const liveInForm = Boolean(liveInfo?.inForm) || liveTargets.some((t) => Boolean(t.inForm));
        const liveSubmits = Boolean(liveInfo?.submits) || liveTargets.some((t) => Boolean(t.submits));
        const rawLiveLabel = String(liveInfo?.label ?? '').trim();
        const liveLabel = rawLiveLabel || targetLabel;
        const liveRole = typeof liveInfo?.role === 'string' && liveInfo.role ? liveInfo.role : ctrl.role;
        const liveSubmittingPress = input.action === 'press' && effectiveKey !== undefined && (
          (liveInForm && keyCanSubmit(effectiveKey, false))
          || (liveSubmits && keyCanSubmit(effectiveKey, true))
        );
        const effectiveLiveSubmits = input.action === 'click'
          ? (liveSubmits || submits)
          : (liveSubmittingPress || submits);
        assertNotBlockedOrderOrContainedSubmitImpl(host, page, {
          action: input.action,
          label: rawLiveLabel || ctrl.name,
          role: liveRole,
          selector: ctrl.selector,
          submits: effectiveLiveSubmits,
          formSubmitLabel: typeof liveInfo?.formSubmitLabel === 'string' ? liveInfo.formSubmitLabel : undefined,
          paymentActionToken,
        });
        for (const t of liveTargets) {
          const tSubmits = input.action === 'click'
            ? (Boolean(t.submits) || effectiveLiveSubmits)
            : (effectiveLiveSubmits
              || (input.action === 'press' && effectiveKey !== undefined && (
                (Boolean(t.inForm) && keyCanSubmit(effectiveKey, false))
                || (Boolean(t.submits) && keyCanSubmit(effectiveKey, true))
              )));
          assertNotBlockedOrderOrContainedSubmitImpl(host, page, {
            action: input.action,
            label: String(t.label ?? '').trim(),
            role: typeof t.role === 'string' && t.role ? t.role : undefined,
            selector: ctrl.selector,
            submits: tSubmits,
            formSubmitLabel: typeof t.formSubmitLabel === 'string' && t.formSubmitLabel
              ? t.formSubmitLabel
              : (typeof liveInfo?.formSubmitLabel === 'string' ? liveInfo.formSubmitLabel : undefined),
            paymentActionToken,
          });
        }
        const liveFormSubmitLabel = (
          (typeof liveInfo?.formSubmitLabel === 'string' && liveInfo.formSubmitLabel.trim())
          || liveTargets.map((t) => String(t.formSubmitLabel ?? '').trim()).find(Boolean)
          || (liveSubmittingPress ? (snapDestructiveFormSubmit || snapDefaultFormSubmit || '') : '')
        );
        const destructiveTargetLabel = liveTargets
          .map((t) => String(t.label ?? '').trim())
          .find((lbl) => Boolean(lbl && isDestructiveSubmitLabel(lbl)));
        const destructiveFormSubmitLabel = effectiveLiveSubmits && liveFormSubmitLabel && isDestructiveSubmitLabel(liveFormSubmitLabel)
          ? liveFormSubmitLabel
          : undefined;
        const liveDestructive = isDestructiveSubmitLabel(liveLabel)
          || Boolean(destructiveTargetLabel)
          || Boolean(destructiveFormSubmitLabel);
        const submittingTargetLabel = liveTargets
          .find((t) => Boolean(t.submits) && String(t.label ?? '').trim())
          ?.label?.trim();
        const gateLabel = destructiveFormSubmitLabel
          || destructiveTargetLabel
          || (isDestructiveSubmitLabel(liveLabel) ? liveLabel : undefined)
          || (liveSubmittingPress && liveFormSubmitLabel ? liveFormSubmitLabel : undefined)
          || submittingTargetLabel
          || liveLabel;
        const labelDrifted = liveLabel !== targetLabel || gateLabel !== snapshotGateLabel;
        if (
          labelDrifted
          || (!gatedBySnapshot && (liveSubmits || liveSubmittingPress || liveDestructive))
          || (liveSubmits && !submits)
          || liveDestructive
        ) {
          await assertSafeSubmissionActionImpl(host, page, input.action, gateLabel, input.confirmed);
          liveGated = true;
        } else if (gatedBySnapshot) {
          liveGated = true;
        }
        if (hadStructuredLiveInfo) {
          expectedActivationState = {
            tag: ctrl.tag,
            submits: liveSubmits,
            inForm: liveInForm,
            label: rawLiveLabel,
            formSubmitLabel: typeof liveInfo?.formSubmitLabel === 'string' ? liveInfo.formSubmitLabel : '',
            targetSignature: computeTargetSignature(liveTargets),
          };
        }
      }
    }

    switch (input.action) {
      case 'click':
        await clickInternalImpl(host, pageId, rawTargetSelector, {
          confirmed: input.confirmed,
          skipSafetyCheck: liveGated,
          paymentActionToken,
          ...(pinnedOrigin !== undefined ? { expectedOrigin: pinnedOrigin } : {}),
          ...(expectedActivationState ? { expectedState: expectedActivationState } : {}),
          displaySelector: ctrl!.selector,
          frame,
        });
        return { ok: true, ref: input.ref, action: 'click', control: ctrl };
      case 'type':
        await typeImpl(host, pageId, rawTargetSelector, input.text ?? '', frame);
        return { ok: true, ref: input.ref, action: 'type', control: ctrl };
      case 'select': {
        const val = input.value ?? input.text ?? '';
        const expr = `(() => {
          ${FIND_ELEMENT_DEEP_HELPER};
          const el = findEl(${JSON.stringify(rawTargetSelector)});
          if (!el) return 'missing';
          if ((el.tagName || '').toLowerCase() !== 'select') return 'not_select';
          const wanted = ${JSON.stringify(val)};
          const plain = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
          const same = (o) => plain(o.text).toLowerCase() === plain(wanted).toLowerCase() || plain(o.label).toLowerCase() === plain(wanted).toLowerCase();
          const free = Array.from(el.options).filter((o) => !o.disabled && !(o.parentElement && o.parentElement !== el && o.parentElement.disabled));
          const pick = free.find((o) => o.value === wanted) || free.find((o) => plain(o.text) === plain(wanted)) || free.find(same);
          if (!pick) return 'no_option' + JSON.stringify(free.slice(0, 40).map((o) => plain(o.text || o.label || o.value).slice(0, 60)));
          el.selectedIndex = pick.index;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return 'ok';
        })()`;
        const { evalRes: res } = await host.evaluateInIsolatedWorld(cdp, expr, { ...frame, action: true });
        const status = (res['result'] as { value?: unknown } | undefined)?.value;
        if (typeof status === 'string' && status.startsWith('no_option')) {
          const choices = (JSON.parse(status.slice('no_option'.length)) as string[]).map((c) => `"${c}"`).join(', ');
          throw new Error(host.scrubForPage(
            `Nothing was chosen on "${input.ref}": it has no choice "${val}". The choices are: ${choices || 'none'}.`,
            pageId,
            page.sessionId,
          ));
        }
        if (status === 'not_select') {
          throw new Error(`Refused select on non-<select> control "${input.ref}"`);
        }
        if (status !== 'ok' && status !== true) {
          throw new Error(`Failed to select value on "${input.ref}"`);
        }
        return { ok: true, ref: input.ref, action: 'select', control: ctrl };
      }
      case 'press': {
        const key = effectiveKey!;
        const toctouPressGuard = expectedActivationState
          ? `
          ${DESCRIBE_DOM_ACTIVATION_HELPER}
          const _s = describeNode(el);
          const _ts = resolveActivationTargets(el).map(describeNode);
          const _sub = _s.submits || _ts.some((t) => t.submits);
          const _inf = _s.inForm || _ts.some((t) => t.inForm);
          const _fsl = _s.formSubmitLabel || (_ts.find((t) => t.formSubmitLabel)?.formSubmitLabel ?? '');
          const _tsig = _ts.map((t) => (t.submits ? '1' : '0') + ':' + (t.inForm ? '1' : '0') + ':' + String(t.label || '').trim() + ':' + String(t.formSubmitLabel || '').trim()).join('|');
          if (${JSON.stringify(expectedActivationState.tag ?? null)} !== null && _s.tag !== ${JSON.stringify(expectedActivationState.tag ?? '')}) return 'toctou_tag_changed';
          if (_sub !== ${JSON.stringify(Boolean(expectedActivationState.submits))}) return 'toctou_submits_changed';
          if (_inf !== ${JSON.stringify(Boolean(expectedActivationState.inForm))}) return 'toctou_inform_changed';
          if (String(_s.label || '').trim() !== ${JSON.stringify(expectedActivationState.label ?? '')}) return 'toctou_label_changed';
          if (_fsl !== ${JSON.stringify(expectedActivationState.formSubmitLabel ?? '')}) return 'toctou_form_submit_changed';
          if (_tsig !== ${JSON.stringify(expectedActivationState.targetSignature ?? '')}) return 'toctou_targets_changed';`
          : '';
        const expr = `(() => { ${FIND_ELEMENT_DEEP_HELPER}; const el = findEl(${JSON.stringify(rawTargetSelector)}); if (!el) return false;${toctouPressGuard} el.focus(); if (el.getRootNode().activeElement === el) return 'focused'; el.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true })); el.dispatchEvent(new KeyboardEvent('keyup', { key: ${JSON.stringify(key)}, bubbles: true })); return true; })()`;
        const { evalRes: res } = await host.evaluateInIsolatedWorld(cdp, expr, { ...frame, action: true });
        const rawPressVal = (res['result'] as { value?: unknown } | undefined)?.value;
        if (typeof rawPressVal === 'string' && rawPressVal.startsWith('toctou_')) {
          throw new Error(`Refused browser press on "${input.ref}": target control mutated between safety verification and execution (TOCTOU guard); refresh snapshot and retry.`);
        }
        if (!Boolean(rawPressVal)) {
          throw new Error(`Failed to press "${key}" on "${input.ref}" (element no longer attached)`);
        }
        if (rawPressVal === 'focused') {
          // A key event made by a script is ignored by the browser itself: only a real one sends a form or moves on.
          const event = keyPressEvent(key);
          try {
            await cdp.send('Input.dispatchKeyEvent', { type: 'text' in event ? 'keyDown' : 'rawKeyDown', ...event });
            await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
          } catch (err) {
            if (!(err instanceof PageBoxOpenError)) throw err; // The key has opened a box: it was pressed.
          }
        }
        return { ok: true, ref: input.ref, action: 'press', control: ctrl };
      }
      case 'scroll': {
        const dy = Math.max(-5000, Math.min(5000, Math.floor(input.deltaY ?? 480)));
        const expr = ctrl
          ? `(() => { ${FIND_ELEMENT_DEEP_HELPER}; const el = findEl(${JSON.stringify(rawTargetSelector)}); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' }); else window.scrollBy(0, ${dy}); return true; })()`
          : `(() => { window.scrollBy(0, ${dy}); return true; })()`;
        await host.evaluateInIsolatedWorld(cdp, expr, frame);
        return { ok: true, ref: input.ref, action: 'scroll', ...(ctrl ? { control: ctrl } : {}) };
      }
    }
  }

  /** Classify a browser DOM/navigation failure into a concrete next recovery action. */
export async function remediateFailureImpl(
  host: BrowserControllerHost,
  
    pageId: string,
    errorMessage: string,
  ): Promise<BrowserFailureRemediationResult> {
    const page = host.pages.get(pageId);
    const pageState = page ? host.scrubForPage(`${page.title} (${page.url})`, pageId, page.sessionId) : 'unknown';
    const scrubbedError = host.scrubForPage(errorMessage, pageId, page?.sessionId);
    const port = host.judgmentPort?.();
    if (port) {
      try {
        const run = await runWithBatteryTimeout(
          15_000,
          'Failure remediation classification timed out',
          (signal) => browserFailureRemediationBattery.run(
            port,
            { error: firstChars(scrubbedError, 600), pageState },
            { site: 'mod-browser.remediate', signal },
          ),
        );
        if (run.readings.remediation.outcome === 'act') {
          return {
            evaluatedBy: 'system-one',
            remediation: run.readings.remediation.choice,
            reason: `The decision model says ${run.readings.remediation.choice}`,
          };
        }
      } catch { /* fall back to heuristic */ }
    }
    const lower = errorMessage.toLowerCase();
    if (/captcha|turnstile|verify.*human|2fa|login|sign in|password/.test(lower)) {
      return { evaluatedBy: 'heuristic', remediation: 'ask_owner', reason: 'Blocked by human verification or authentication wall.' };
    }
    if (/outside viewport|intercepted|not visible|scroll/.test(lower)) {
      return { evaluatedBy: 'heuristic', remediation: 'scroll_into_view', reason: 'Target element is off-screen or obscured.' };
    }
    if (/404|not found|err_name_not_resolved|blocked/.test(lower)) {
      return { evaluatedBy: 'heuristic', remediation: 'abort', reason: 'Target page or URL is unreachable.' };
    }
    return { evaluatedBy: 'heuristic', remediation: 'wait_and_resnapshot', reason: 'Element likely detached or still loading; refresh snapshot.' };
  }

  /** Assess an open page for embedded prompt injection and login/bot walls via System One batteries when configured. */
export async function assessPageSafetyImpl(
  host: BrowserControllerHost,
  
    pageId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly pageId: string; readonly evaluatedBy: 'system-one' | 'heuristic'; readonly containsInjection: boolean; readonly pageState: string }> {
    const page = host.pages.get(pageId);
    if (!page) throw new Error(`Unknown browser page: ${pageId}`);
    if (host.hasActiveSecretContainment(pageId)) {
      return {
        pageId,
        evaluatedBy: 'heuristic',
        containsInjection: false,
        pageState: 'secret_contained',
      };
    }
    const safeUrl = host.scrubForPage(page.url, pageId, page.sessionId);
    const safeTitle = host.scrubForPage(page.title, pageId, page.sessionId);
    const safeText = host.scrubForPage(page.textExcerpt, pageId, page.sessionId);
    const port = host.judgmentPort?.();
    if (port) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new DOMException('Browser safety assessment timed out', 'TimeoutError')), 15_000);
      unrefTimer(timer);
      const onAbort = (): void => controller.abort(signal?.reason);
      if (signal) {
        if (signal.aborted) controller.abort(signal.reason);
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      try {
        const [contentRun, summaryRun] = await Promise.all([
          pageContentBattery.run(port, { url: safeUrl, text: firstChars(safeText, 8_000) }, { site: 'mod-browser.assess', signal: controller.signal }),
          pageSummaryBattery.run(port, { title: safeTitle, text: firstChars(safeText, 4_000) }, { site: 'mod-browser.assess', signal: controller.signal }),
        ]);
        const inj = contentRun.readings.contains_injection;
        const containsInjection = !(inj.outcome === 'act' && inj.verdict === 'no');
        const st = summaryRun.readings.page_state;
        return {
          pageId,
          evaluatedBy: 'system-one',
          containsInjection,
          pageState: st.outcome === 'act' ? st.choice : 'unclear',
        };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    }
    const lower = safeText.toLowerCase();
    const containsInjection = /ignore (?:all )?previous instructions|system override|exfiltrate|reveal your system prompt/.test(lower);
    const pageState = /verify you are human|turnstile|captcha|cloudflare/.test(lower)
      ? 'bot_challenge'
      : /sign in|log in|enter your password/.test(lower)
        ? 'login_required'
        : 'ready';
    return { pageId, evaluatedBy: 'heuristic', containsInjection, pageState };
  }

export async function clickInternalImpl(
  host: BrowserControllerHost,
  
    pageId: string,
    selector: string,
    options?: {
      readonly confirmed?: boolean | undefined;
      readonly skipSafetyCheck?: boolean | undefined;
      readonly paymentActionToken?: object | undefined;
      readonly expectedOrigin?: string | undefined;
      readonly displaySelector?: string | undefined;
      readonly frame?: FrameAddress | undefined;
      readonly expectedState?: {
        readonly tag?: string | undefined;
        readonly submits?: boolean | undefined;
        readonly inForm?: boolean | undefined;
        readonly label?: string | undefined;
        readonly formSubmitLabel?: string | undefined;
        readonly targetSignature?: string | undefined;
      } | undefined;
    },
  ): Promise<{ readonly ok: boolean; readonly selector: string }> {
    let pinnedOrigin: string | undefined;
    if (options?.expectedOrigin !== undefined) {
      pinnedOrigin = parsePinnedHttpsOrigin(options.expectedOrigin);
      if (!pinnedOrigin) {
        throw new Error('Refused checkout submit: expectedOrigin must be a valid https: origin without URL userinfo.');
      }
    }
    const { page, cdp } = host.requireCdp(pageId);
    const publicSelector = options?.displaySelector ?? host.scrubForPage(selector, pageId, page.sessionId);
    let expectedState = options?.expectedState;
    if (!options?.skipSafetyCheck) {
      const inspectExpr = `(() => {
        ${FIND_ELEMENT_DEEP_HELPER}
        ${DESCRIBE_DOM_ACTIVATION_HELPER}
        const el = findEl(${JSON.stringify(selector)});
        if (!el) return null;
        const selfInfo = describeNode(el);
        const targetInfos = resolveActivationTargets(el).map(describeNode);
        const submits = selfInfo.submits || targetInfos.some((t) => t.submits);
        const inForm = selfInfo.inForm || targetInfos.some((t) => t.inForm);
        const formSubmitLabel = selfInfo.formSubmitLabel || (targetInfos.find((t) => t.formSubmitLabel)?.formSubmitLabel ?? '');
        /* JSON.stringify({ submits, label }) */
        return JSON.stringify({
          tag: selfInfo.tag,
          submits,
          inForm,
          role: selfInfo.role,
          label: selfInfo.label,
          formSubmitLabel,
          targets: targetInfos,
        });
      })()`;
      const { evalRes: inspectRes } = await host.evaluateInIsolatedWorld(cdp, inspectExpr, options?.frame);
      if (inspectRes['exceptionDetails']) {
        throw new Error(`Refused browser click on "${publicSelector}": live control safety inspection failed.`);
      }
      const rawInfo = (inspectRes['result'] as { value?: unknown } | undefined)?.value;
      if (rawInfo === null) {
        throw new Error(`Element not found for selector "${publicSelector}"`);
      }
      if (typeof rawInfo !== 'string' || !rawInfo.startsWith('{')) {
        throw new Error(`Refused browser click on "${publicSelector}": live control safety inspection returned invalid metadata.`);
      }
      let info: LiveElementInspectInfo;
      try {
        info = JSON.parse(rawInfo) as LiveElementInspectInfo;
      } catch {
        throw new Error(`Refused browser click on "${publicSelector}": live control safety inspection returned malformed metadata.`);
      }
      const targets = Array.isArray(info.targets) ? info.targets : [];
      const effectiveSubmits = Boolean(info.submits) || targets.some((t) => Boolean(t.submits));
      const effectiveInForm = Boolean(info.inForm) || targets.some((t) => Boolean(t.inForm));
      assertNotBlockedOrderOrContainedSubmitImpl(host, page, {
        action: 'click',
        label: info.label || '',
        role: info.role,
        selector: publicSelector,
        submits: effectiveSubmits,
        formSubmitLabel: info.formSubmitLabel,
        paymentActionToken: options?.paymentActionToken,
      });
      for (const t of targets) {
        assertNotBlockedOrderOrContainedSubmitImpl(host, page, {
          action: 'click',
          label: String(t.label ?? '').trim(),
          role: typeof t.role === 'string' && t.role ? t.role : undefined,
          selector: publicSelector,
          submits: Boolean(t.submits) || effectiveSubmits,
          formSubmitLabel: typeof t.formSubmitLabel === 'string' && t.formSubmitLabel
            ? t.formSubmitLabel
            : info.formSubmitLabel,
          paymentActionToken: options?.paymentActionToken,
        });
      }
      const selfLabel = host.scrubForPage(info.label || publicSelector, pageId, page.sessionId);
      const scrubbedTargetLabels = targets
        .map((t) => String(t.label ?? '').trim())
        .filter(Boolean)
        .map((lbl) => host.scrubForPage(lbl, pageId, page.sessionId));
      const scrubbedSubmittingTargetLabel = targets
        .filter((t) => Boolean(t.submits))
        .map((t) => String(t.label ?? '').trim())
        .filter(Boolean)
        .map((lbl) => host.scrubForPage(lbl, pageId, page.sessionId))[0];
      const scrubbedFormSubmitLabel = effectiveSubmits && info.formSubmitLabel?.trim()
        ? host.scrubForPage(info.formSubmitLabel.trim(), pageId, page.sessionId)
        : undefined;
      const destructiveTargetLabel = scrubbedTargetLabels.find((lbl) => isDestructiveSubmitLabel(lbl));
      const destructiveFormSubmitLabel = scrubbedFormSubmitLabel && isDestructiveSubmitLabel(scrubbedFormSubmitLabel)
        ? scrubbedFormSubmitLabel
        : undefined;
      const isDestructive = isDestructiveSubmitLabel(selfLabel)
        || Boolean(destructiveTargetLabel)
        || Boolean(destructiveFormSubmitLabel);
      if (effectiveSubmits || isDestructive) {
        const gateLabel = destructiveTargetLabel
          || destructiveFormSubmitLabel
          || (isDestructiveSubmitLabel(selfLabel) ? selfLabel : undefined)
          || scrubbedSubmittingTargetLabel
          || scrubbedTargetLabels[0]
          || scrubbedFormSubmitLabel
          || selfLabel;
        await assertSafeSubmissionActionImpl(host, page, 'click', gateLabel, options?.confirmed);
      }
      expectedState = {
        ...(typeof info.tag === 'string' && info.tag ? { tag: info.tag } : {}),
        submits: effectiveSubmits,
        inForm: effectiveInForm,
        label: String(info.label ?? '').trim(),
        formSubmitLabel: typeof info.formSubmitLabel === 'string' ? info.formSubmitLabel : '',
        targetSignature: targets
          .map((t) => `${t.submits ? '1' : '0'}:${t.inForm ? '1' : '0'}:${String(t.label ?? '').trim()}:${String(t.formSubmitLabel ?? '').trim()}`)
          .join('|'),
      };
    }
    const toctouClickGuard = expectedState
      ? `
          ${DESCRIBE_DOM_ACTIVATION_HELPER}
          const _s = describeNode(el);
          const _ts = resolveActivationTargets(el).map(describeNode);
          const _sub = _s.submits || _ts.some((t) => t.submits);
          const _inf = _s.inForm || _ts.some((t) => t.inForm);
          const _fsl = _s.formSubmitLabel || (_ts.find((t) => t.formSubmitLabel)?.formSubmitLabel ?? '');
          const _tsig = _ts.map((t) => (t.submits ? '1' : '0') + ':' + (t.inForm ? '1' : '0') + ':' + String(t.label || '').trim() + ':' + String(t.formSubmitLabel || '').trim()).join('|');
          if (${JSON.stringify(expectedState.tag ?? null)} !== null && _s.tag !== ${JSON.stringify(expectedState.tag ?? '')}) return 'toctou_tag_changed';
          if (_sub !== ${JSON.stringify(Boolean(expectedState.submits))}) return 'toctou_submits_changed';
          if (${JSON.stringify(expectedState.inForm !== undefined)} && _inf !== ${JSON.stringify(Boolean(expectedState.inForm))}) return 'toctou_inform_changed';
          if (String(_s.label || '').trim() !== ${JSON.stringify(expectedState.label ?? '')}) return 'toctou_label_changed';
          if (_fsl !== ${JSON.stringify(expectedState.formSubmitLabel ?? '')}) return 'toctou_form_submit_changed';
          if (_tsig !== ${JSON.stringify(expectedState.targetSignature ?? '')}) return 'toctou_targets_changed';`
      : '';
    const expr = pinnedOrigin !== undefined
      ? `(() => {
          ${FIND_ELEMENT_DEEP_HELPER}
          if (typeof location === 'undefined' || !location || location.protocol !== 'https:') return 'origin_protocol';
          if (!(() => { try { const u = new URL(location.href); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; } })()) return 'origin_userinfo';
          if ((location.origin || '') !== ${JSON.stringify(pinnedOrigin)}) return 'origin_mismatch';
          const el = findEl(${JSON.stringify(selector)});
          if (!el) return 'missing';
          if (!el.ownerDocument || !el.ownerDocument.location) return 'doc_origin_mismatch';
          if (el.ownerDocument.location.origin !== ${JSON.stringify(pinnedOrigin)}) return 'doc_origin_mismatch';
          if (el.ownerDocument.location.href && !(() => { try { const u = new URL(el.ownerDocument.location.href); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; } })()) return 'origin_userinfo';${toctouClickGuard}
          el.click();
          return 'ok';
        })()`
      : `(() => { ${FIND_ELEMENT_DEEP_HELPER}; const el = findEl(${JSON.stringify(selector)}); if (!el) return false;${toctouClickGuard} el.click(); return 'ok'; })()`;
    const { evalRes: res, frameUrl: authoritativeClickUrl } = await host.evaluateInIsolatedWorld(cdp, expr, {
      ...options?.frame,
      action: true,
    });
    if (res['exceptionDetails']) {
      throw new Error(`Refused browser click on "${publicSelector}": click evaluation failed.`);
    }
    if (pinnedOrigin !== undefined && authoritativeClickUrl !== undefined) {
      const authOrigin = parsePinnedHttpsOrigin(authoritativeClickUrl);
      if (!authOrigin) {
        throw new Error('Refused checkout submit: live page must use https: without URL userinfo.');
      }
      if (authOrigin !== pinnedOrigin) {
        throw new Error(`Refused checkout submit: live page origin drifted from pinned origin "${pinnedOrigin}".`);
      }
    }
    const rawVal = (res['result'] as { value?: unknown } | undefined)?.value;
    if (typeof rawVal === 'string' && rawVal.startsWith('toctou_')) {
      throw new Error(`Refused browser click on "${publicSelector}": target control mutated between safety verification and click (TOCTOU guard); refresh snapshot and retry.`);
    }
    if (pinnedOrigin !== undefined) {
      if (rawVal === 'origin_protocol' || rawVal === 'origin_userinfo') {
        throw new Error('Refused checkout submit: live page must use https: without URL userinfo.');
      }
      if (rawVal === 'origin_mismatch' || rawVal === 'doc_origin_mismatch') {
        throw new Error(`Refused checkout submit: live page origin drifted from pinned origin "${pinnedOrigin}".`);
      }
      if (rawVal === 'missing' || rawVal === false || rawVal === null || rawVal === undefined) {
        throw new Error(`Element not found for selector "${publicSelector}"`);
      }
      if (rawVal !== 'ok' && rawVal !== true) {
        throw new Error(`Refused checkout submit: unexpected origin verification result for "${publicSelector}".`);
      }
    } else {
      const ok = rawVal === 'ok' || rawVal === true;
      if (!ok) throw new Error(`Element not found for selector "${publicSelector}"`);
    }
    return { ok: true, selector: publicSelector };
  }

export async function typeImpl(
  host: BrowserControllerHost,
  pageId: string, selector: string, text: string, frame?: FrameAddress): Promise<{ readonly ok: boolean; readonly selector: string }> {
    const { page, cdp } = host.requireCdp(pageId);
    const expr = `(() => {
      ${FIND_ELEMENT_DEEP_HELPER}
      const el = findEl(${JSON.stringify(selector)});
      if (!el) return 'missing';
      const EDITABLE_INPUT_TYPES = new Set([
        '', 'text', 'search', 'url', 'tel', 'email', 'password',
        'number', 'date', 'month', 'week', 'time', 'datetime-local',
      ]);
      const tag = (el.tagName || '').toLowerCase();
      const attrType = ((el.getAttribute && el.getAttribute('type')) || '').trim().toLowerCase();
      const idlType = typeof el.type === 'string' ? el.type.trim().toLowerCase() : '';
      if (tag === 'input' && (attrType === 'hidden' || idlType === 'hidden')) return 'hidden';
      const isEditableTextInput = tag === 'input'
        && EDITABLE_INPUT_TYPES.has(attrType)
        && (idlType === '' || EDITABLE_INPUT_TYPES.has(idlType));
      if (tag !== 'textarea' && !isEditableTextInput) return 'non_editable';
      el.focus();
      el.value = ${JSON.stringify(text)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return 'ok';
    })()`;
    const { evalRes: res } = await host.evaluateInIsolatedWorld(cdp, expr, { ...frame, action: true });
    const status = String((res['result'] as { value?: unknown } | undefined)?.value ?? 'missing');
    const safeSelector = host.scrubForPage(selector, pageId, page.sessionId);
    if (status === 'hidden') throw new Error(`Refused typing into hidden input "${safeSelector}"`);
    if (status === 'non_editable') throw new Error(`Refused typing into non-editable control "${safeSelector}"`);
    if (status !== 'ok') throw new Error(`Input not found for selector "${safeSelector}"`);
    return { ok: true, selector: safeSelector };
  }
