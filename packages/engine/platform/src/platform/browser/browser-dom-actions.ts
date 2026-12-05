import type { Locator, Page } from 'playwright-core';
import { isYoloExecution } from '../gate/execution-context.js';
import { isPaymentCheckoutAction, ORDER_SUBMIT_REFUSAL_FIX, placesOrder } from '../security/order-submission.js';
import { containsIssuerCredential } from '../utils/redaction.js';
import { isAdmittedBrowserAction, retainAdmittedBrowserWork } from './browser-action-admission.js';
import { BrowserControlIdentityWork } from './browser-control-identity.js';
import {
  DEFAULT_ACTION_TIMEOUT_MS,
  DEFAULT_NAVIGATION_TIMEOUT_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  boundedBrowserCall,
  deadlineError,
  deadlineFor,
  isDeadlineError,
  pageRead,
  type BrowserActionLifetime,
  type BrowserEngineOptions,
  type BrowserTarget,
} from './browser-engine-contract.js';
import { fillSecretsIntoPage, type SecretFillKind } from './browser-secret-fill.js';
import { BrowserSessionError, type BrowserSessionManager } from './browser-sessions.js';
import { resolveRef, snapshotCredentialEvidence, snapshotHasPasswordInput, StaleElementError, type SnapshotStore } from './browser-snapshot.js';
import type { BrowserSnapshot, CardFieldGuard, UntrustedContentPort } from './browser-types.js';

export interface SelectedBrowserTarget {
  readonly sessionId: string;
  readonly pageId: string;
  readonly page: Page;
  readonly current: () => void;
  /** Aborts when the caller cancels or the page goes away. */
  readonly signal: AbortSignal;
}

export interface BrowserActionContext {
  readonly engine: object;
  readonly sessions: BrowserSessionManager;
  readonly snapshots: SnapshotStore;
  readonly untrusted: UntrustedContentPort;
  readonly cardGuard: CardFieldGuard | null;
  readonly options: BrowserEngineOptions;
  readonly credentialVerdicts: WeakMap<BrowserSnapshot, 'yes' | 'no'>;
  readonly scrub: (sessionId: string, pageId: string, text: string) => string;
  readonly recordPageIngest: (url: string, content?: string) => string;
  readonly requireOutwardEffectAllowed: (
    action: string,
    description: string,
    content?: Readonly<Record<string, string | undefined>>,
  ) => Promise<void>;
  readonly requireReadableAddress: (sessionId: string, pageId: string, url: string, mainUrl?: string) => Promise<void>;
  readonly frameReadable: (sessionId: string, pageId: string, mainUrl: string, url: string) => Promise<boolean>;
  readonly takeBlockedOrigins: (sessionId: string) => { readonly blockedRequests?: readonly string[] };
  readonly withTarget: <T>(
    target: BrowserTarget,
    perform: (selected: SelectedBrowserTarget) => Promise<T>,
    work?: BrowserControlIdentityWork,
  ) => Promise<T>;
}

/**
 * Whether pressing `key` can submit a form. Enter always can, whatever
 * modifiers come with it (Control+Enter sends a chat box); Space does when the
 * focused control is one that submits (a submit button). The key is read by its
 * final segment, so the spelling of the combination does not matter.
 */
function keyCanSubmit(key: string, controlSubmits: boolean): boolean {
  const final = (key.length > 1 && key.endsWith('+') ? '+' : key.split('+').pop() ?? key).toLowerCase();
  if (final === 'enter' || final === 'numpadenter' || final === 'return') return true;
  return controlSubmits && (final === 'space' || final === ' ');
}

/** A native click entered the actuator. Later cancellation/validation failures
 * cannot prove that the remote site received nothing. Keep this value-free so
 * payment callers cannot mistake a post-click source error for a safe retry.
 */
class BrowserClickOutcomeUnknownError extends Error {
  override readonly name = 'BrowserClickOutcomeUnknownError';
  constructor() { super('The browser click was attempted, but its result could not be confirmed. Inspect the page before trying again.'); }
}

/**
 * The values in the form this element belongs to, as the fields about to
 * leave the machine.
 *
 * Read live rather than remembered: the page may have filled, rewritten or
 * defaulted anything since the snapshot, and what matters is what will
 * actually be posted. Field names come from `name`/`id`, so a refusal can say
 * which input carried the overlap instead of pointing at an index.
 *
 * Password values are read but never returned. A password is high-entropy by
 * construction, so it contributes nothing to a derivation check, while
 * putting one into a `TaintFinding` excerpt would print it in a refusal
 * message, the check would have leaked what it was defending.
 *
 * Returns undefined when the values cannot be established: the element is
 * outside a form, the page is cross-origin-restricted, the evaluate times
 * out. That is the honest answer, and it drops this call to the coarse rule
 * rather than to a false "nothing overlaps".
 */
async function enclosingFormFields(
  locator: Locator,
): Promise<Readonly<Record<string, string | undefined>> | undefined> {
  try {
    const fields = await locator.evaluate((node: Element) => {
      const owner = (node as HTMLInputElement).form ?? node.closest('form');
      if (!owner) return null;
      const out: Record<string, string> = {};
      let index = 0;
      for (const control of Array.from(owner.elements)) {
        const input = control as HTMLInputElement;
        const type = (input.type ?? '').toLowerCase();
        if (type === 'password' || type === 'hidden' || type === 'file') continue;
        if (type === 'checkbox' || type === 'radio') {
          if (!input.checked) continue;
        }
        const value = typeof input.value === 'string' ? input.value : '';
        if (value.trim().length === 0) continue;
        index += 1;
        const name = input.name || input.id || `field ${String(index)}`;
        out[name] = value;
      }
      return out;
    });
    if (fields === null) return undefined;
    return Object.keys(fields).length === 0 ? undefined : fields;
  } catch {
    // A page that will not answer is not a page that has proved itself safe.
    return undefined;
  }
}

/**
 * The form's fields without the card material in it: the card the payment
 * flow typed from the owner's stored card (known to the card guard) and any
 * issuer credential. Like a password, card material is not something a page
 * could have planted, so it adds nothing to the derivation check, and it is
 * never sent to a reader.
 */
function withoutCardMaterial(
  ctx: BrowserActionContext,
  sessionId: string,
  pageId: string,
  fields: Readonly<Record<string, string | undefined>> | undefined,
): Readonly<Record<string, string | undefined>> | undefined {
  if (fields === undefined) return undefined;
  // Every field known and none left is a known answer (nothing else leaves), not an unknown one.
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value === undefined
    || (!containsIssuerCredential(value) && ctx.scrub(sessionId, pageId, value) === value)));
}

/**
 * The label of the control that Enter in this element's form would activate:
 * the form's default (first) submit control. Undefined outside a form, with
 * no submit control, or when the page will not answer.
 */
async function enclosingFormSubmitLabel(locator: Locator): Promise<string | undefined> {
  try {
    const label = await locator.evaluate((node: Element) => {
      const owner = (node as HTMLInputElement).form ?? node.closest('form');
      if (!owner) return null;
      const control = Array.from(owner.elements).find((candidate) => {
        const tag = candidate.tagName.toLowerCase();
        const type = (candidate.getAttribute('type') ?? '').toLowerCase();
        if (tag === 'input') return type === 'submit' || type === 'image';
        return tag === 'button' && (type === '' || type === 'submit');
      });
      if (!control) return null;
      const text = control.getAttribute('aria-label') || (control as HTMLElement).innerText
        || (control as HTMLInputElement).value || control.getAttribute('alt') || control.getAttribute('title') || '';
      return text.replace(/\s+/g, ' ').trim();
    });
    return label || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Refuses submitting a form by key or by typed submit when the form's
 * default submit control places an order, outside the payment flow.
 */
async function refuseOrderSubmitByKey(locator: Locator, work: BrowserControlIdentityWork, how: string): Promise<void> {
  const label = await work.wait(() => enclosingFormSubmitLabel(locator));
  if (label !== undefined && placesOrder({ name: label })) {
    throw new BrowserSessionError(`${how} would submit "${label}", which places an order, and an order placed with the browser tools skips your spending limits, so it was not done.`, ORDER_SUBMIT_REFUSAL_FIX);
  }
}

/**
 * Whether this action may proceed on a page that could be asking for
 * credentials. Decided from the snapshot the ref came from and the control's
 * own live document, both already read: no further walk of the page.
 *
 *   - an action the gate admitted (or yolo) goes ahead;
 *   - a native password input is refused as a fact;
 *   - anything else is one credential-page reading per snapshot, kept for
 *     every later action on the same snapshot.
 *
 * Returns the check to run once the control is re-identified and again
 * immediately before dispatch; it is given whether the control's own
 * document now holds a password input.
 */
async function credentialInteraction(
  ctx: BrowserActionContext,
  snapshot: BrowserSnapshot | null,
  sessionId: string,
  pageId: string,
  work: BrowserControlIdentityWork,
  current: () => void,
  action: string,
  ownership: BrowserActionLifetime | undefined,
  args: Readonly<Record<string, unknown>>,
): Promise<(passwordInDocument: boolean) => void> {
  if (isYoloExecution() || isAdmittedBrowserAction(ctx.engine, ownership, sessionId, pageId, action, args)) {
    return () => {
      current();
      if (!isYoloExecution() && !isAdmittedBrowserAction(ctx.engine, ownership, sessionId, pageId, action, args)) {
        throw new BrowserSessionError('The browser action is no longer admitted.', 'Obtain a current decision for this action.');
      }
    };
  }
  const passwordRefusal = (): BrowserSessionError => new BrowserSessionError(
    'This page contains a native password input, so automated credential interaction is refused.', 'Only the account owner can complete authentication.');
  if (!snapshot) throw new StaleElementError('No snapshot has been taken for this page.', 'Call action:"snapshot" first, then use a ref from that snapshot.');
  if (snapshotHasPasswordInput(snapshot)) throw passwordRefusal();
  const signInPage = (): BrowserSessionError => new BrowserSessionError(
    `This page looks like a sign-in page (${snapshot.url}), so the browser layer will not ${action} on it.`,
    `Give the owner this URL to open in their own browser and sign in there: ${snapshot.url}`,
  );
  let verdict: 'yes' | 'no' | 'unresolved' | undefined = ctx.credentialVerdicts.get(snapshot);
  if (verdict === undefined) {
    const evidence = snapshotCredentialEvidence(snapshot);
    const encoded = JSON.stringify(evidence);
    // Page labels carrying live card material or an issuer credential are
    // never sent to a reader; the action then waits for an owner decision.
    const guard = ctx.cardGuard;
    const unsafe = containsIssuerCredential(encoded) || (guard !== null && guard.redact(sessionId, pageId, encoded) !== encoded);
    try { verdict = unsafe ? 'unresolved' : await work.credentialPage(evidence); }
    catch (error) {
      // A reading that failed is no answer; cancellation and a retired owner still end the call.
      work.assertCurrent();
      if (error instanceof BrowserSessionError || error instanceof StaleElementError) throw error;
      verdict = 'unresolved';
    }
    current();
    if (verdict !== 'unresolved') ctx.credentialVerdicts.set(snapshot, verdict);
  }
  if (verdict === 'yes') throw signInPage();
  if (verdict !== 'no') {
    throw new BrowserSessionError(
      `Whether ${snapshot.url} is a sign-in page could not be read, so the browser layer will not ${action} on it without a decision.`,
      'Approve this browser action when asked, or turn decision models on so the page purpose can be read. Reading the page again does not change this.',
    );
  }
  return (passwordInDocument) => { current(); if (passwordInDocument) throw passwordRefusal(); };
}

/** Bind every ref consumer to one stored snapshot and one original source. */
export function createRefScope(
  ctx: BrowserActionContext,
  sessionId: string,
  pageId: string,
  page: Page,
  work: BrowserControlIdentityWork,
  ownership?: BrowserActionLifetime,
  action?: string,
  args?: Readonly<Record<string, unknown>>,
  observationOnly = false,
) {
  const snapshot = ctx.snapshots.get(sessionId, pageId), expected = ownership?.snapshotId;
  const current = () => {
    work.assertCurrent();
    const currentUrl = page.url();
    if (snapshot !== ctx.snapshots.get(sessionId, pageId) || !snapshot || currentUrl !== snapshot.url
      || (expected !== undefined && snapshot.snapshotId !== expected)) {
      throw new StaleElementError('The selected browser snapshot is no longer current.', 'Read the page again before acting.');
    }
  };
  if (action && args) retainAdmittedBrowserWork(work, ctx.engine, ownership, sessionId, pageId, action, args, current);
  return {
    snapshot,
    current,
    resolve: (ref: string) => resolveRef(page, snapshot, ref, work, current, () => {
      if (ctx.cardGuard?.hasLiveMaterial(sessionId, pageId)) throw new StaleElementError('Cannot read changed control identity while payment material is live.', 'Use an unchanged control or finish the authorized payment flow first.');
    }, { observationOnly }),
  };
}

export async function clickElementAction(
  ctx: BrowserActionContext,
  target: BrowserTarget,
  args: { readonly ref: string; readonly button?: 'left' | 'right' | 'middle' | undefined; readonly clickCount?: number | undefined; readonly timeoutMs?: number | undefined },
  ownership?: BrowserActionLifetime,
): Promise<Record<string, unknown>> {
  const paymentFlowSubmit = isPaymentCheckoutAction(ownership);
  args = { ...args }; target = { ...target }; ownership = ownership && { ...ownership };
  const work = new BrowserControlIdentityWork(ownership);
  let attempted = false;
  const deadlineMs = deadlineFor(args.timeoutMs, DEFAULT_ACTION_TIMEOUT_MS);
  try {
    return await ctx.withTarget(target, async ({ sessionId, pageId, page }) => {
      const scope = createRefScope(ctx, sessionId, pageId, page, work, ownership, 'click', args);
      const current = scope.current;
      current();
      const credentialCurrent = await credentialInteraction(ctx, scope.snapshot, sessionId, pageId, work, current, 'click', ownership, args); current();
      const { locator, element, revalidate, passwordInDocument } = await scope.resolve(args.ref);
      credentialCurrent(passwordInDocument); current();
      if (!paymentFlowSubmit && placesOrder(element)) {
        // An order placed here would bypass the owner's spending limits.
        throw new BrowserSessionError(`"${element.name}" places an order, and an order placed with the browser tools skips your spending limits, so it was not clicked.`, ORDER_SUBMIT_REFUSAL_FIX);
      }
      if (element.submits) {
        // Submitting sends data to whoever runs the site. Whether this element
        // submits was recorded when the page was snapshotted, so this is a fact
        // about the control rather than a guess about the click.
        //
        // The form's current values are what will actually be posted, so they are
        // the fields the derivation check should see. Read live; undefined when
        // the element is outside a form or the page will not answer, which drops
        // this call to the coarse rule rather than to a false clean bill.
        const formFields = withoutCardMaterial(ctx, sessionId, pageId, await work.wait(() => enclosingFormFields(locator)));
        await revalidate(); scope.current();
        await work.wait(() => ctx.requireOutwardEffectAllowed(
          'browser.submit',
          `submit the form on ${ctx.untrusted.originOf(page.url())} by activating ${element.role} "${element.name}"`,
          formFields,
        ));
      }
      current();
      await revalidate(); current();
      credentialCurrent(passwordInDocument); current();
      const urlBefore = page.url();
      const button = args.button ?? 'left';
      const clickCount = args.clickCount ?? 1;
      const startedMs = Date.now();
      // Wait for the control to become clickable with the driver's trial mode,
      // which runs the actionability checks and never sends input. A deadline
      // here is a fact that nothing reached the page. Once the real click is
      // entered, a deadline or failure cannot say whether the site received
      // it, so its outcome is unknown.
      try {
        await work.action(signal => locator.click({ signal, button, clickCount, timeout: deadlineMs, trial: true }));
      } catch (error) {
        if (isDeadlineError(error)) {
          throw deadlineError({ action: 'click', deadlineMs, next: 'The element never became clickable. Call action:"snapshot" to check it is present, visible, enabled and not covered.' });
        }
        // A driver failure of the trial (the control detached, was replaced or
        // would not take input) is the same fact: nothing reached the page.
        // This module's own refusals and cancellations keep their own class.
        if (error instanceof Error && error.name === 'Error') {
          throw new BrowserSessionError('The element would not accept a click, so nothing was sent to the page.', 'Call action:"snapshot" for current refs and check the control is present, visible and enabled.');
        }
        throw error;
      }
      current();
      const clickTimeout = Math.max(1_000, deadlineMs - (Date.now() - startedMs));
      try {
        await work.action(async signal => {
          if (ownership?.beforeDispatch) { await ownership.beforeDispatch(); current(); }
          attempted = true;
          return locator.click({ signal, button, clickCount, timeout: clickTimeout });
        });
        await work.wait(() => page.waitForLoadState('domcontentloaded', { timeout: DEFAULT_NAVIGATION_TIMEOUT_MS }).catch(() => undefined));
        ctx.snapshots.clear(sessionId, pageId);
        const navigated = page.url() !== urlBefore;
        // URL changes also include pushState and fragments with the same filled
        // DOM. Navigation is not proof that live payment material disappeared.
        return {
          sessionId,
          pageId,
          clicked: { ref: args.ref, role: element.role, name: element.name },
          urlBefore,
          url: page.url(),
          navigated,
          next: 'Refs are cleared after a click. Call action:"snapshot" for current refs.',
        };
      } catch (error) {
        if (attempted) throw new BrowserClickOutcomeUnknownError();
        throw error;
      }
    }, work);
  } catch (error) {
    if (attempted) throw new BrowserClickOutcomeUnknownError();
    throw error;
  }
}

/**
 * Types into a resolved element. There is no variant that types into "the
 * focused window": the text goes to this element in this page or the call
 * fails.
 */
export async function typeIntoElementAction(
  ctx: BrowserActionContext,
  target: BrowserTarget,
  args: {
    readonly ref: string;
    readonly text: string;
    readonly submit?: boolean | undefined;
    readonly replace?: boolean | undefined;
    readonly timeoutMs?: number | undefined;
  },
  ownership?: BrowserActionLifetime,
): Promise<Record<string, unknown>> {
  const paymentFlowSubmit = isPaymentCheckoutAction(ownership);
  args = { ...args }; target = { ...target }; ownership = ownership && { ...ownership };
  const work = new BrowserControlIdentityWork(ownership);
  return ctx.withTarget(target, async ({ sessionId, pageId, page }) => {
    const scope = createRefScope(ctx, sessionId, pageId, page, work, ownership, 'type', args);
    const current = scope.current;
    current();
    const credentialCurrent = await credentialInteraction(ctx, scope.snapshot, sessionId, pageId, work, current, 'type', ownership, args); current();
    const { locator, element, revalidate, passwordInDocument } = await scope.resolve(args.ref);
    credentialCurrent(passwordInDocument); current();
    if (!paymentFlowSubmit && placesOrder(element)) {
      // Typing focuses or clicks the control and presses keys on it, which
      // activates a control that places an order.
      throw new BrowserSessionError(`"${element.name}" places an order, and an order placed with the browser tools skips your spending limits, so nothing was typed into it.`, ORDER_SUBMIT_REFUSAL_FIX);
    }
    const timeout = deadlineFor(args.timeoutMs, DEFAULT_ACTION_TIMEOUT_MS);
    const act = (run: (signal: AbortSignal) => Promise<unknown>) => boundedBrowserCall({
      action: 'type', deadlineMs: timeout, next: 'Call action:"snapshot" to check the field is present and enabled.',
    }, () => work.action(run));
    // Typing a line break key by key presses Enter in the field, which
    // submits a form just as `submit` does, so it is checked the same way.
    const typesLineBreak = args.replace === false && /[\r\n]/.test(args.text);
    if (args.submit === true || typesLineBreak) {
      if (!paymentFlowSubmit) {
        await refuseOrderSubmitByKey(locator, work, args.submit === true ? 'Submitting after typing' : 'Typing a line break');
        await revalidate(); scope.current();
      }
      // The text about to be typed is named explicitly as well as read back off
      // the form, because the fill has not happened yet at this point: the
      // guard runs BEFORE anything is entered, so a body lifted from a page
      // cannot be typed into a field and then submitted while the check looks
      // at the pre-fill state.
      const formFields = withoutCardMaterial(ctx, sessionId, pageId, await work.wait(() => enclosingFormFields(locator)));
      await revalidate(); scope.current();
      await work.wait(() => ctx.requireOutwardEffectAllowed(
        'browser.submit',
        `submit the form on ${ctx.untrusted.originOf(page.url())} after typing ${args.submit === true ? '' : 'a line break '}into ${element.role} "${element.name}"`,
        { ...(formFields ?? {}), [element.name || 'typed text']: args.text },
      ));
    }
    current();
    await revalidate(); current();
    credentialCurrent(passwordInDocument); current();
    if (args.replace === false) {
      await act(signal => locator.click({ timeout, signal }));
      current();
      await revalidate(); current();
      credentialCurrent(passwordInDocument); current();
      await act(signal => locator.pressSequentially(args.text, { timeout, signal }));
    } else {
      await act(signal => locator.fill(args.text, { timeout, signal }));
    }
    let submitted = false;
    if (args.submit === true) {
      current();
      await revalidate(); current();
      credentialCurrent(passwordInDocument); current();
      await act(signal => locator.press('Enter', { timeout, signal }));
      await work.wait(() => page.waitForLoadState('domcontentloaded', { timeout: DEFAULT_NAVIGATION_TIMEOUT_MS }).catch(() => undefined));
      submitted = true;
    }
    if (submitted) ctx.snapshots.clear(sessionId, pageId);
    return {
      sessionId,
      pageId,
      typedInto: { ref: args.ref, role: element.role, name: element.name },
      submitted,
      url: page.url(),
    };
  }, work);
}

/**
 * Type several DAEMON-held values in one motion, every ref resolved against
 * the snapshot in place before any of them is typed. Values never come from
 * the model. The mechanics live in browser-secret-fill.ts.
 */
export async function fillSecretBatchAction(
  ctx: BrowserActionContext,
  target: BrowserTarget,
  args: { readonly fills: readonly { readonly ref: string; readonly value: string; readonly kind?: SecretFillKind | undefined }[]; readonly timeoutMs?: number | undefined },
  ownership?: BrowserActionLifetime,
): Promise<Record<string, unknown>> {
  args = { ...args, fills: args.fills.map(fill => ({ ...fill })) }; target = { ...target }; ownership = ownership && { ...ownership };
  const work = new BrowserControlIdentityWork(ownership);
  return ctx.withTarget(target, async ({ sessionId, pageId, page }) => {
    const scope = createRefScope(ctx, sessionId, pageId, page, work, ownership);
    const outcome = await fillSecretsIntoPage({
      page,
      snapshot: scope.snapshot,
      work,
      assertSnapshotCurrent: scope.current,
      fills: args.fills,
      guard: ctx.cardGuard,
      timeoutMs: deadlineFor(args.timeoutMs, DEFAULT_ACTION_TIMEOUT_MS),
    });
    if (!outcome.ok) ctx.snapshots.clear(sessionId, pageId);
    return {
      sessionId,
      pageId,
      url: page.url(),
      filled: outcome.filled,
      failedRef: outcome.failedRef,
    };
  }, work);
}

export async function selectOptionAction(
  ctx: BrowserActionContext,
  target: BrowserTarget,
  args: { readonly ref: string; readonly values: readonly string[]; readonly timeoutMs?: number | undefined },
  ownership?: BrowserActionLifetime,
): Promise<Record<string, unknown>> {
  const paymentFlowSubmit = isPaymentCheckoutAction(ownership);
  args = { ...args, values: [...args.values] }; target = { ...target }; ownership = ownership && { ...ownership };
  const work = new BrowserControlIdentityWork(ownership);
  return ctx.withTarget(target, async ({ sessionId, pageId, page }) => {
    const scope = createRefScope(ctx, sessionId, pageId, page, work, ownership, 'select', args);
    const credentialCurrent = await credentialInteraction(ctx, scope.snapshot, sessionId, pageId, work, scope.current, 'select', ownership, args); scope.current();
    const { locator, element, revalidate, assertCurrent, passwordInDocument } = await scope.resolve(args.ref);
    credentialCurrent(passwordInDocument);
    if (!paymentFlowSubmit && placesOrder(element)) {
      // A choice whose change handler takes the order is activated by selecting.
      throw new BrowserSessionError(`"${element.name}" places an order, and an order placed with the browser tools skips your spending limits, so nothing was selected in it.`, ORDER_SUBMIT_REFUSAL_FIX);
    }
    await revalidate(); assertCurrent();
    credentialCurrent(passwordInDocument); assertCurrent();
    const deadlineMs = deadlineFor(args.timeoutMs, DEFAULT_ACTION_TIMEOUT_MS);
    const selected = await boundedBrowserCall({ action: 'select', deadlineMs, next: 'Call action:"snapshot" to check the list and its options.' },
      () => work.action(signal => locator.selectOption([...args.values], { timeout: deadlineMs, signal })));
    return { sessionId, pageId, selectedIn: { ref: args.ref, role: element.role, name: element.name }, selected };
  }, work);
}

export async function pressKeyAction(
  ctx: BrowserActionContext,
  target: BrowserTarget,
  args: { readonly ref: string; readonly key: string; readonly timeoutMs?: number | undefined },
  ownership?: BrowserActionLifetime,
): Promise<Record<string, unknown>> {
  const paymentFlowSubmit = isPaymentCheckoutAction(ownership);
  args = { ...args }; target = { ...target }; ownership = ownership && { ...ownership };
  const work = new BrowserControlIdentityWork(ownership);
  return ctx.withTarget(target, async ({ sessionId, pageId, page }) => {
    const scope = createRefScope(ctx, sessionId, pageId, page, work, ownership, 'press', args);
    const credentialCurrent = await credentialInteraction(ctx, scope.snapshot, sessionId, pageId, work, scope.current, 'press', ownership, args); scope.current();
    const { locator, element, revalidate, assertCurrent, passwordInDocument } = await scope.resolve(args.ref);
    credentialCurrent(passwordInDocument);
    // Any key on a control that places an order can activate it: Enter or
    // Space on a button or link, whatever its markup, and a page's own key
    // handlers can act on others. Only the payment flow's own click places
    // an order, so every key on such a control is refused here.
    if (!paymentFlowSubmit && placesOrder(element)) {
      throw new BrowserSessionError(`"${element.name}" places an order, and an order placed with the browser tools skips your spending limits, so ${args.key} was not pressed.`, ORDER_SUBMIT_REFUSAL_FIX);
    }
    if (keyCanSubmit(args.key, element.submits)) {
      if (!paymentFlowSubmit) {
        await refuseOrderSubmitByKey(locator, work, `Pressing ${args.key}`);
        await revalidate(); scope.current();
      }
      const formFields = withoutCardMaterial(ctx, sessionId, pageId, await work.wait(() => enclosingFormFields(locator)));
      await revalidate(); scope.current();
      await work.wait(() => ctx.requireOutwardEffectAllowed(
        'browser.submit',
        `submit the form on ${ctx.untrusted.originOf(page.url())} by pressing ${args.key} in ${element.role} "${element.name}"`,
        formFields,
      ));
    }
    await revalidate(); assertCurrent();
    credentialCurrent(passwordInDocument); assertCurrent();
    const deadlineMs = deadlineFor(args.timeoutMs, DEFAULT_ACTION_TIMEOUT_MS);
    await boundedBrowserCall({ action: 'press', deadlineMs, next: 'Call action:"snapshot" to check the control is present and enabled.' },
      () => work.action(signal => locator.press(args.key, { timeout: deadlineMs, signal })));
    ctx.snapshots.clear(sessionId, pageId);
    return { sessionId, pageId, pressed: args.key, on: { ref: args.ref, role: element.role, name: element.name }, url: page.url() };
  }, work);
}

export async function scrollPageAction(
  ctx: BrowserActionContext,
  target: BrowserTarget,
  args: { readonly ref?: string | undefined; readonly direction?: 'up' | 'down' | undefined; readonly amount?: number | undefined; readonly timeoutMs?: number | undefined },
  ownership?: BrowserActionLifetime,
): Promise<Record<string, unknown>> {
  args = { ...args }; target = { ...target }; ownership = ownership && { ...ownership };
  const work = new BrowserControlIdentityWork(ownership);
  return ctx.withTarget(target, async ({ sessionId, pageId, page }) => {
    const scope = createRefScope(ctx, sessionId, pageId, page, work, ownership);
    if (args.ref) {
      const { locator, element, revalidate, assertCurrent } = await scope.resolve(args.ref);
      await revalidate(); assertCurrent();
      const deadlineMs = deadlineFor(args.timeoutMs, DEFAULT_ACTION_TIMEOUT_MS);
      await boundedBrowserCall({ action: 'scroll', deadlineMs, next: 'Call action:"snapshot" to check the element is still on the page.' },
        () => work.wait(() => locator.scrollIntoViewIfNeeded({ timeout: deadlineMs })));
      return { sessionId, pageId, scrolledTo: { ref: args.ref, role: element.role, name: element.name } };
    }
    const amount = args.amount ?? 600;
    const delta = args.direction === 'up' ? -amount : amount;
    await work.wait(() => page.mouse.wheel(0, delta));
    const position = await work.wait(() => pageRead(() => page.evaluate(() => ({ scrollY: window.scrollY, scrollHeight: document.body.scrollHeight }))));
    return { sessionId, pageId, scrolledBy: delta, ...position };
  }, work);
}

export async function waitForPageAction(
  ctx: BrowserActionContext,
  target: BrowserTarget,
  args: { readonly text?: string | undefined; readonly url?: string | undefined; readonly timeoutMs?: number | undefined },
): Promise<Record<string, unknown>> {
  target = { ...target }; args = { ...args };
  return ctx.withTarget(target, async ({ sessionId, pageId, page, current, signal }) => {
    const timeout = deadlineFor(args.timeoutMs, DEFAULT_WAIT_TIMEOUT_MS);
    const wait = (next: string, run: () => Promise<unknown>) => boundedBrowserCall({ action: 'wait_for', deadlineMs: timeout, signal, next }, run);
    if (args.text) {
      const text = args.text;
      await wait('The text did not appear. Call action:"read_text" or action:"snapshot" to see what the page shows instead.',
        () => page.getByText(text, { exact: false }).first().waitFor({ state: 'visible', timeout }));
      current();
      ctx.snapshots.clear(sessionId, pageId);
      return { sessionId, pageId, waitedFor: { text: args.text }, url: page.url(), found: true };
    }
    if (args.url) {
      const expected = args.url;
      await wait('The page did not reach that address. Call action:"snapshot" to see where it is.', () => page.waitForURL(expected, { timeout }));
      current();
      ctx.snapshots.clear(sessionId, pageId);
      return { sessionId, pageId, waitedFor: { url: args.url }, url: page.url(), found: true };
    }
    await wait('The page kept loading. Call action:"snapshot" to work with what is there.', () => page.waitForLoadState('networkidle', { timeout })); current();
    return { sessionId, pageId, waitedFor: { state: 'networkidle' }, url: page.url(), found: true };
  });
}
