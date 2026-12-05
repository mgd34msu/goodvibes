import type { Page } from 'playwright-core';
import type { ToolExecuteOptions } from '../types/tools.js';
import { retainAdmittedBrowserAction } from './browser-action-admission.js';
import type { BrowserCheckoutRecovery } from './browser-checkout-recovery-data.js';
import { BrowserControlIdentityWork } from './browser-control-identity.js';
import {
  clickElementAction,
  fillSecretBatchAction,
  pressKeyAction,
  scrollPageAction,
  selectOptionAction,
  typeIntoElementAction,
  waitForPageAction,
  type BrowserActionContext,
  type SelectedBrowserTarget,
} from './browser-dom-actions.js';
import {
  DEFAULT_NAVIGATION_TIMEOUT_MS,
  boundedBrowserCall,
  deadlineFor,
  launchNote,
  normalizeUrl,
  UntrustedEffectError,
  type BrowserActionLifetime,
  type BrowserEngineOptions,
  type BrowserExtractField,
  type BrowserTarget,
} from './browser-engine-contract.js';
import type { BrowserProvisionLifetime } from './browser-failure-reading.js';
import { BrowserNetworkGuard } from './browser-network-guard.js';
import type { BrowserPageConnection } from './browser-page-connection-data.js';
import {
  captureCheckoutRecoveryAction,
  extractPageDataAction,
  observeCheckoutTermsAction,
  readCheckoutLandingTextAction,
  readMarketplaceListingAction,
  readPageTextAction,
  restoreCheckoutRecoveryAction,
  takePageScreenshotAction,
  takePageSnapshotAction,
  type RestoredCheckoutPage,
} from './browser-page-reading.js';
import { describeProvisionWork } from './browser-provisioning.js';
import type { SecretFillKind } from './browser-secret-fill.js';
import {
  BrowserSessionError,
  BrowserSessionManager,
  hasDisplay,
  type BrowserAttachOptions,
  type BrowserLaunchOptions,
} from './browser-sessions.js';
import { SnapshotStore, StaleElementError, type BrowserControlAdmission } from './browser-snapshot.js';
import type {
  BrowserPageInfo,
  BrowserProvisionReport,
  BrowserSnapshot,
  CardFieldGuard,
  OwnerApproval,
  UntrustedContentPort,
} from './browser-types.js';
import type { MarketplaceListingFacts } from './marketplace-listing-reader.js';

export { UntrustedEffectError, BrowserSessionError, StaleElementError };
export type { BrowserActionLifetime, BrowserEngineOptions, BrowserExtractField, BrowserTarget, RestoredCheckoutPage };

/**
 * The browser capability itself: provisioning, sessions, and every page
 * operation, with no Agent-surface types in sight.
 */
export class BrowserEngine {
  private readonly snapshots = new SnapshotStore();

  private readonly untrusted: UntrustedContentPort;
  private readonly cardGuard: CardFieldGuard | null;
  private approval: OwnerApproval | null;
  /** The provision report whose setup receipt was last handed to a caller. */
  private receiptDelivered: BrowserProvisionReport | null = null;
  /** Credential-page verdicts, one per snapshot: the page is read for its purpose at most once per snapshot. */
  private readonly credentialVerdicts = new WeakMap<BrowserSnapshot, 'yes' | 'no'>();
  private readonly networkGuard: BrowserNetworkGuard;
  private readonly actionContext: BrowserActionContext;

  constructor(
    private readonly sessions: BrowserSessionManager,
    private readonly options: BrowserEngineOptions,
  ) {
    this.untrusted = options.untrusted;
    this.cardGuard = options.cardFieldGuard ?? null;
    this.approval = options.approval ?? null;
    this.networkGuard = new BrowserNetworkGuard({
      untrusted: this.untrusted,
      options: this.options,
      requireOutwardEffectAllowed: (action, description, content) => this.requireOutwardEffectAllowed(action, description, content),
    });
    const engine = this;
    this.actionContext = {
      engine: this,
      sessions: this.sessions,
      snapshots: this.snapshots,
      untrusted: this.untrusted,
      get cardGuard() { return engine.cardGuard; },
      options: this.options,
      credentialVerdicts: this.credentialVerdicts,
      scrub: (sessionId, pageId, text) => this.scrub(sessionId, pageId, text),
      recordPageIngest: (url, content) => this.recordPageIngest(url, content),
      requireOutwardEffectAllowed: (action, description, content) => this.requireOutwardEffectAllowed(action, description, content),
      requireReadableAddress: (sessionId, pageId, url, mainUrl) => this.networkGuard.requireReadableAddress(sessionId, pageId, url, mainUrl),
      frameReadable: (sessionId, pageId, mainUrl, url) => this.networkGuard.frameReadable(sessionId, pageId, mainUrl, url),
      takeBlockedOrigins: (sessionId) => this.networkGuard.takeBlockedOrigins(sessionId),
      withTarget: (target, perform, work) => this.withTarget(target, perform, work),
    };
    // The session manager owns when a session or page ends, by every path (a
    // close or release here, the person closing the browser or a tab, a crash,
    // shutdown); what this engine holds for it, typed card material included,
    // goes then.
    sessions.onSessionEnded((sessionId) => this.forgetSessionState(sessionId));
    sessions.onPageEnded((sessionId, pageId) => this.forgetPageState(sessionId, pageId));
  }

  /** Whether this engine can be used to pay for something (see fill-card.ts). */
  cardFieldGuardInstalled(): boolean {
    return this.cardGuard !== null;
  }

  cardFieldGuard(): CardFieldGuard | null {
    return this.cardGuard;
  }

  /**
   * Strip live card material out of anything a page produced. Applied to every
   * value, name, body text, extracted field and ledger entry leaving this
   * class, unconditionally, see `CardFieldGuard` in browser-types.ts.
   */
  private scrub(sessionId: string, pageId: string, text: string): string {
    return this.cardGuard === null ? text : this.cardGuard.redact(sessionId, pageId, text);
  }

  /** A session's tabs as they leave the engine: each title is page-written text and goes through the guard. */
  private async guardedPageList(sessionId: string): Promise<readonly BrowserPageInfo[]> {
    return (await this.sessions.pageList(sessionId)).map((page) => ({ ...page, title: this.scrub(sessionId, page.pageId, page.title) }));
  }

  /**
   * Records that the owner asked for a specific outward action.
   *
   * Approval arrives mid-session, in the normal case: the agent reports what it
   * found on a page and the owner says to go ahead. Only the product's trust
   * contract can mint one of these, and only from a surface that carries
   * command authority, so nothing a page says can reach this.
   */
  setOwnerApproval(approval: OwnerApproval | null): void {
    this.approval = approval;
  }

  /**
   * Records that page content entered the conversation, with where it came
   * from AND what it said.
   */
  private recordPageIngest(url: string, content?: string): string {
    const origin = this.untrusted.originOf(url);
    this.untrusted.recordIngest({
      origin,
      at: new Date().toISOString(),
      ...(content === undefined ? {} : { content }),
    });
    return origin;
  }

  /**
   * Refuses an outward action when this turn has read page content.
   */
  private async requireOutwardEffectAllowed(
    action: string,
    description: string,
    content?: Readonly<Record<string, string | undefined>>,
  ): Promise<void> {
    const approval = this.approval;
    const hadApproval = approval !== null;
    try {
      const decision = await this.untrusted.evaluateOutwardEffect({
        action,
        description,
        approval,
        ...(content === undefined ? {} : { content }),
      });
      if (this.approval !== approval) throw new UntrustedEffectError('The outward approval changed while checking it.', 'Retry the original action.');
      if (decision.allowed) return;
      throw new UntrustedEffectError(decision.reason ?? 'This action is not available here.', decision.fix ?? 'Ask the owner.');
    } finally {
      // `armSubmitApproval` (routes/browser-composition.ts) documents itself as
      // covering exactly ONE outward submit. A TTL alone does not enforce that,
      // an approval that sits unconsumed authorises every submit until it
      // expires, so it is spent here, on the first submit check it was live
      // for, whatever that check decided.
      if (hadApproval && action === 'browser.submit' && this.approval === approval) this.approval = null;
    }
  }

  sessionManager(): BrowserSessionManager {
    return this.sessions;
  }

  async provision(options: BrowserProvisionLifetime & { readonly repair?: boolean | undefined; readonly allowDownload?: boolean | undefined } = {}): Promise<BrowserProvisionReport> {
    return this.sessions.provision(options);
  }

  async status(): Promise<Record<string, unknown>> {
    // A report that says something is wrong is read again: the person may have
    // installed the driver or browser since, and a stale problem/fix is worse
    // than no answer. A passing report is kept, it costs nothing to trust.
    const cached = this.sessions.provisionReport();
    const report = cached?.ok ? cached : await this.sessions.provision({ allowDownload: false });
    return {
      browserAvailable: report.ok,
      binarySource: report.source,
      executablePath: report.executablePath,
      driverVersion: report.driverVersion,
      browsersPath: report.browsersPath,
      displayAvailable: hasDisplay(),
      defaultMode: hasDisplay() ? 'visible window' : 'headless (no display on this machine)',
      sessions: this.sessions.list(),
      ...(report.ok ? {} : { problem: report.problem, fix: report.fix }),
      provisionSteps: report.steps,
    };
  }

  async launch(options: BrowserLaunchOptions): Promise<Record<string, unknown>> {
    const session = await this.sessions.launch(options);
    return {
      session,
      // Setup that actually ran is reported, never swallowed: a first call that
      // spent two minutes installing a driver and a browser has to say so.
      ...this.setupReceipt(),
      note: launchNote(session),
    };
  }

  /** The one-act setup receipt for a call that may have provisioned something. */
  private setupReceipt(): { readonly setup?: string } {
    const report = this.sessions.provisionReport();
    // Told once: the report stays on the manager, and repeating "first browser
    // call" on every later navigation would describe work that is long done.
    if (report === this.receiptDelivered) return {};
    this.receiptDelivered = report;
    const setup = describeProvisionWork(report);
    return setup ? { setup } : {};
  }

  async attach(options: BrowserAttachOptions): Promise<Record<string, unknown>> {
    const session = await this.sessions.attach(options);
    const pages = await this.guardedPageList(session.sessionId);
    return {
      session,
      pages,
      note: 'Attached to a browser this agent did not start. It will keep running; the agent cannot close it.',
    };
  }

  release(sessionId: string): Record<string, unknown> {
    const session = this.sessions.release(sessionId);
    return { released: session, note: 'Disconnected. The browser is still running.' };
  }

  async close(sessionId: string): Promise<Record<string, unknown>> {
    const session = await this.sessions.closeSession(sessionId);
    return { closed: session };
  }

  /**
   * Drops what this engine holds for a session that ended: snapshots and armed
   * card material. Material bound to a page that outlives the session it was
   * typed in would be material with no page left to be redacted out of.
   */
  private forgetSessionState(sessionId: string): void {
    this.snapshots.clearSession(sessionId);
    this.cardGuard?.disarmSession?.(sessionId);
    this.networkGuard.forgetSessionState(sessionId);
  }

  /** Drops what this engine holds for one page that ended. */
  private forgetPageState(sessionId: string, pageId: string): void {
    this.snapshots.clear(sessionId, pageId);
    this.cardGuard?.disarm(sessionId, pageId);
    this.networkGuard.forgetPageState(sessionId, pageId);
  }

  private resolveSessionId(target: BrowserTarget): string {
    const sessionId = target.sessionId ?? this.sessions.defaultSessionId();
    if (!sessionId) {
      throw new BrowserSessionError(
        'No browser session is open.',
        'Call action:"launch" to start one, or action:"attach" to connect to a browser you already have running.',
      );
    }
    return sessionId;
  }

  private async target(target: BrowserTarget): Promise<{ readonly sessionId: string; readonly pageId: string; readonly page: Page }> {
    const sessionId = this.resolveSessionId(target);
    const { pageId, page } = await this.sessions.page(sessionId, target.pageId);
    return { sessionId, pageId, page };
  }

  /** Retain the exact selected page through native reads and result publication.
   * The session manager drains the callback after closing/disconnecting the
   * browser, so a late native result cannot outlive successful shutdown. */
  private async withTarget<T>(
    target: BrowserTarget,
    perform: (selected: SelectedBrowserTarget) => Promise<T>,
    work?: BrowserControlIdentityWork,
  ): Promise<T> {
    target = { ...target };
    const selected = work ? await work.wait(() => this.target(target)) : await this.target(target);
    return this.sessions.withPage(selected.sessionId, selected.pageId, async (page, current, pageSignal) => {
      if (page !== selected.page) throw new BrowserSessionError('The original browser page was replaced.', 'Select a live page before retrying.');
      const signal = target.signal ? AbortSignal.any([pageSignal, target.signal]) : pageSignal;
      current(); work?.bindPage(current, signal);
      await this.networkGuard.watchMainFrame(selected.sessionId, selected.pageId, page); current();
      this.networkGuard.observeMainFrame(selected.sessionId, selected.pageId, page.url());
      const result = await perform({ ...selected, current, signal });
      this.networkGuard.observeMainFrame(selected.sessionId, selected.pageId, page.url());
      current(); work?.assertCurrent(); return result;
    });
  }

  /**
   * Opens a browser only if nothing is open yet, so the first call a model
   * makes is a useful one instead of an error telling it to call launch first.
   */
  private async ensureSession(target: BrowserTarget, launchOptions: BrowserLaunchOptions = {}): Promise<string> {
    if (target.sessionId) return target.sessionId;
    const existing = this.sessions.defaultSessionId();
    if (existing) return existing;
    // An implicitly opened session honors the same launch arguments an
    // explicit launch would, so headless:true on the first call is respected
    // instead of silently opening a window on someone's screen.
    const session = await this.sessions.launch(launchOptions);
    return session.sessionId;
  }

  async navigate(
    target: BrowserTarget,
    args: {
      readonly url: string;
      readonly waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | undefined;
      readonly timeoutMs?: number | undefined;
      readonly launch?: BrowserLaunchOptions | undefined;
    },
  ): Promise<Record<string, unknown>> {
    target = { ...target }; args = { ...args };
    const url = normalizeUrl(args.url);
    const deadlineMs = deadlineFor(args.timeoutMs, DEFAULT_NAVIGATION_TIMEOUT_MS);
    const approvedOrigin = await this.networkGuard.requireNavigationAllowed(url);
    const sessionId = await this.ensureSession(target, args.launch ?? {});
    return this.withTarget({ sessionId, pageId: target.pageId, signal: target.signal }, async ({ pageId, page, current, signal }) => {
      // A new document starts with only what this navigation was allowed to open.
      this.networkGuard.clearLocalReach(sessionId, pageId);
      if (approvedOrigin !== null) this.networkGuard.rememberLocalReach(sessionId, pageId, approvedOrigin, approvedOrigin);
      const response = await boundedBrowserCall({
        action: 'navigate', deadlineMs, signal,
        next: 'Call action:"snapshot" to see what has loaded so far, or navigate again.',
      }, () => page.goto(url, { waitUntil: args.waitUntil ?? 'domcontentloaded', timeout: deadlineMs }));
      current();
      this.snapshots.clear(sessionId, pageId);
      // A redirect can land somewhere the requested address was not: the
      // address the page ended on is held to the same rule before its title
      // or anything else from it is returned.
      await this.networkGuard.requireReadableAddress(sessionId, pageId, page.url()); current();
      const title = this.scrub(sessionId, pageId, await page.title().catch(() => '')); current();
      return {
        sessionId,
        pageId,
        url: page.url(),
        title,
        httpStatus: response?.status() ?? null,
        ...this.networkGuard.takeBlockedOrigins(sessionId),
        ...this.setupReceipt(),
        next: 'Call action:"snapshot" to get element refs for this page.',
      };
    });
  }

  snapshot(target: BrowserTarget, args: { readonly limit?: number | undefined } = {}, controls?: BrowserControlAdmission): Promise<Record<string, unknown>> {
    return takePageSnapshotAction(this.actionContext, target, args, controls);
  }

  /** Synchronous page/ref ownership for retained structured setup readers. */
  assertSnapshotCurrent(sessionId: string | undefined, pageId: string | undefined, snapshotId: string | undefined): void {
    if (!sessionId || !pageId || !snapshotId || this.snapshots.get(sessionId, pageId)?.snapshotId !== snapshotId) {
      throw new StaleElementError('The offered browser snapshot is no longer current.', 'Read the page again.');
    }
  }

  readMarketplaceListing(target: BrowserTarget, ownership?: BrowserActionLifetime): Promise<MarketplaceListingFacts> {
    return readMarketplaceListingAction(this.actionContext, target, ownership);
  }

  observeCheckoutTerms(target: BrowserTarget, ownership: BrowserActionLifetime, submitTarget?: string): Promise<{
    readonly state: object; readonly assertCurrent: () => Promise<void>; readonly signal: AbortSignal;
  }> {
    return observeCheckoutTermsAction(this.actionContext, target, ownership, submitTarget);
  }

  /** Composition-only recovery observation; never choose a default page or
   * launch/attach another browser to satisfy an original checkout reference. */
  capturePageConnection(target: BrowserTarget, owner: BrowserProvisionLifetime): Promise<BrowserPageConnection | null> {
    const { sessionId, pageId } = target;
    if (!sessionId || !pageId) throw new BrowserSessionError('The original checkout page must be selected explicitly.');
    return this.sessions.pageConnection(sessionId, pageId, owner);
  }

  captureCheckoutRecovery(target: BrowserTarget, refs: readonly string[], owner: BrowserProvisionLifetime): Promise<BrowserCheckoutRecovery | null> {
    return captureCheckoutRecoveryAction(this.actionContext, target, refs, owner);
  }

  restoreCheckoutRecovery(value: BrowserCheckoutRecovery, owner: BrowserProvisionLifetime): Promise<RestoredCheckoutPage> {
    return restoreCheckoutRecoveryAction(this.actionContext, value, owner);
  }

  /** Keep the shared tool decision bound to this serving browser and original input. */
  retainAdmittedToolAction(args: Record<string, unknown>, options: ToolExecuteOptions, current: () => void): BrowserActionLifetime | undefined {
    const sessionId = typeof args.sessionId === 'string' && args.sessionId.trim() ? args.sessionId.trim() : this.sessions.defaultSessionId();
    if (!sessionId) return undefined;
    const pageId = typeof args.pageId === 'string' && args.pageId.trim() ? args.pageId.trim() : this.sessions.info(sessionId).activePageId;
    return pageId ? retainAdmittedBrowserAction(this, args, options, current, sessionId, pageId) : undefined;
  }

  click(
    target: BrowserTarget,
    args: { readonly ref: string; readonly button?: 'left' | 'right' | 'middle' | undefined; readonly clickCount?: number | undefined; readonly timeoutMs?: number | undefined },
    ownership?: BrowserActionLifetime,
  ): Promise<Record<string, unknown>> {
    return clickElementAction(this.actionContext, target, args, ownership);
  }

  type(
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
    return typeIntoElementAction(this.actionContext, target, args, ownership);
  }

  fillSecretBatch(
    target: BrowserTarget,
    args: { readonly fills: readonly { readonly ref: string; readonly value: string; readonly kind?: SecretFillKind | undefined }[]; readonly timeoutMs?: number | undefined },
    ownership?: BrowserActionLifetime,
  ): Promise<Record<string, unknown>> {
    return fillSecretBatchAction(this.actionContext, target, args, ownership);
  }

  select(
    target: BrowserTarget,
    args: { readonly ref: string; readonly values: readonly string[]; readonly timeoutMs?: number | undefined },
    ownership?: BrowserActionLifetime,
  ): Promise<Record<string, unknown>> {
    return selectOptionAction(this.actionContext, target, args, ownership);
  }

  press(
    target: BrowserTarget,
    args: { readonly ref: string; readonly key: string; readonly timeoutMs?: number | undefined },
    ownership?: BrowserActionLifetime,
  ): Promise<Record<string, unknown>> {
    return pressKeyAction(this.actionContext, target, args, ownership);
  }

  scroll(
    target: BrowserTarget,
    args: { readonly ref?: string | undefined; readonly direction?: 'up' | 'down' | undefined; readonly amount?: number | undefined; readonly timeoutMs?: number | undefined },
    ownership?: BrowserActionLifetime,
  ): Promise<Record<string, unknown>> {
    return scrollPageAction(this.actionContext, target, args, ownership);
  }

  waitFor(
    target: BrowserTarget,
    args: { readonly text?: string | undefined; readonly url?: string | undefined; readonly timeoutMs?: number | undefined },
  ): Promise<Record<string, unknown>> {
    return waitForPageAction(this.actionContext, target, args);
  }

  readCheckoutLandingText(target: BrowserTarget, args: { readonly maxChars?: number | undefined } = {}): Promise<{ readonly title: string; readonly content: string }> {
    return readCheckoutLandingTextAction(this.actionContext, target, args);
  }

  readText(target: BrowserTarget, args: { readonly maxChars?: number | undefined; readonly timeoutMs?: number | undefined } = {}): Promise<Record<string, unknown>> {
    return readPageTextAction(this.actionContext, target, args);
  }

  screenshot(
    target: BrowserTarget,
    args: { readonly fullPage?: boolean | undefined; readonly path?: string | undefined; readonly timeoutMs?: number | undefined } = {},
  ): Promise<Record<string, unknown>> {
    return takePageScreenshotAction(this.actionContext, target, args);
  }

  async tabs(target: BrowserTarget): Promise<Record<string, unknown>> {
    const sessionId = this.resolveSessionId(target);
    const pages = await this.guardedPageList(sessionId);
    return { sessionId, pages };
  }

  async newTab(
    target: BrowserTarget,
    args: { readonly url?: string | undefined; readonly launch?: BrowserLaunchOptions | undefined; readonly timeoutMs?: number | undefined } = {},
  ): Promise<Record<string, unknown>> {
    target = { ...target }; args = { ...args };
    const startUrl = args.url ? normalizeUrl(args.url) : undefined;
    const approvedOrigin = startUrl ? await this.networkGuard.requireNavigationAllowed(startUrl) : null;
    const sessionId = await this.ensureSession(target, args.launch ?? {});
    const { pageId, page } = await this.sessions.newPage(sessionId);
    return this.sessions.withPage(sessionId, pageId, async (original, current, pageSignal) => {
      if (original !== page) throw new BrowserSessionError('The original new browser tab was replaced.', 'Select a live tab before retrying.');
      current();
      await this.networkGuard.watchMainFrame(sessionId, pageId, page); current();
      if (approvedOrigin !== null) this.networkGuard.rememberLocalReach(sessionId, pageId, approvedOrigin, approvedOrigin);
      if (startUrl) {
        const signal = target.signal ? AbortSignal.any([pageSignal, target.signal]) : pageSignal;
        const deadlineMs = deadlineFor(args.timeoutMs, DEFAULT_NAVIGATION_TIMEOUT_MS);
        await boundedBrowserCall({ action: 'new_tab', deadlineMs, signal, next: `The tab is open as ${pageId}; call action:"snapshot" on it to see what loaded.` },
          () => page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: deadlineMs }));
        current();
        await this.networkGuard.requireReadableAddress(sessionId, pageId, page.url());
      }
      current();
      const pages = await this.guardedPageList(sessionId); current();
      return { sessionId, pageId, url: page.url(), pages };
    });
  }

  switchTab(target: BrowserTarget, args: { readonly pageId: string }): Record<string, unknown> {
    const sessionId = this.resolveSessionId(target);
    this.sessions.setActivePage(sessionId, args.pageId);
    return { sessionId, activePageId: args.pageId };
  }

  async closeTab(target: BrowserTarget, args: { readonly pageId: string }): Promise<Record<string, unknown>> {
    const sessionId = this.resolveSessionId(target);
    await this.sessions.closePage(sessionId, args.pageId);
    return { sessionId, closedPageId: args.pageId, pages: await this.guardedPageList(sessionId) };
  }

  async goBack(target: BrowserTarget, args: { readonly timeoutMs?: number | undefined } = {}): Promise<Record<string, unknown>> {
    target = { ...target };
    const deadlineMs = deadlineFor(args.timeoutMs, DEFAULT_NAVIGATION_TIMEOUT_MS);
    return this.withTarget(target, async ({ sessionId, pageId, page, current, signal }) => {
      const response = await boundedBrowserCall({ action: 'back', deadlineMs, signal, next: 'Call action:"snapshot" to see where the page is.' },
        () => page.goBack({ timeout: deadlineMs }));
      current();
      this.snapshots.clear(sessionId, pageId);
      return { sessionId, pageId, url: page.url(), moved: response !== null };
    });
  }

  async goForward(target: BrowserTarget, args: { readonly timeoutMs?: number | undefined } = {}): Promise<Record<string, unknown>> {
    target = { ...target };
    const deadlineMs = deadlineFor(args.timeoutMs, DEFAULT_NAVIGATION_TIMEOUT_MS);
    return this.withTarget(target, async ({ sessionId, pageId, page, current, signal }) => {
      const response = await boundedBrowserCall({ action: 'forward', deadlineMs, signal, next: 'Call action:"snapshot" to see where the page is.' },
        () => page.goForward({ timeout: deadlineMs }));
      current();
      this.snapshots.clear(sessionId, pageId);
      return { sessionId, pageId, url: page.url(), moved: response !== null };
    });
  }

  extract(
    target: BrowserTarget,
    args: {
      readonly ref?: string | undefined;
      readonly selector?: string | undefined;
      readonly fields?: readonly BrowserExtractField[] | undefined;
      readonly all?: boolean | undefined;
      readonly limit?: number | undefined;
    },
    ownership?: BrowserActionLifetime,
  ): Promise<Record<string, unknown>> {
    return extractPageDataAction(this.actionContext, target, args, ownership);
  }

  async shutdown(): Promise<void> {
    await this.sessions.shutdown();
  }
}
