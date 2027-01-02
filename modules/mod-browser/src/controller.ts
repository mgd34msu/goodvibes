import { randomUUID } from 'node:crypto';
import { findBrowserProfiles, type BrowserProfile } from '@goodvibes/browser-history';
import { firstChars, notEntered, SignInNeededError } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import type { ExposureTracker } from '@goodvibes/policy';
import {
  assertSafeServiceBaseUrl,
  doInSteps,
  freeMemory,
  pinnedHttpRequestAnyAddress,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  SILENCE_MS,
  withinLimit,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';
import { BrowserViews, UserHasBrowserError, type StepCalls } from './browser-views.ts';
import { ANSWER_LIMIT_MS, isMethodMissing, type CdpSessionClient } from './cdp-client.ts';
import {
  ManagedChromiumManager,
  type ManagedChromiumOptions,
  type ManagedChromiumStatus,
} from './chromium-launcher.ts';
import {
  actRefInternalImpl,
  answerPageBoxImpl,
  clickInternalImpl,
  openPageBoxImpl,
  snapshotControlsInternalImpl,
  typeImpl,
  type OrderPress,
} from './controller-actions.ts';
import { bankStepImpl, type BankCheckPages, type BankStep, type BankStepResult } from './bank-step.ts';
import { readCheckoutFrames, type CheckoutFrames } from './checkout-frames.ts';
import type { BrowserControllerHost, CdpTargetEntry, FrameAddress, PageReading, PlacedFrame } from './controller-host.ts';
import type { DocumentRequests } from './document-requests.ts';
import { FilesForPages } from './page-uploads.ts';
import { findFrameNode, framesWithCardFields, type FrameTreeNode } from './frames.ts';
import { describeBlockedConnections } from './live-connections.ts';
import { HELD_CHECK_MS, isHeld, PageHeldError, unlessHeld } from './page-hold-guard.ts';
import { MAX_FOLLOWS_MS, NOT_ANSWERED, type ActionReport, type OpenedTabs, type OpenedTabsReport } from './opened-tabs.ts';
import { PageBoxOpenError, type PageBox } from './page-dialog.ts';
import { PageDownloads, type DownloadFolders } from './page-downloads.ts';
import type { PageOrigin, PageTrail } from './page-referrer.ts';
import { scrollImpl } from './page-scroll.ts';
import { describePage, HIDDEN_TEXT, type PageInWords, type PageView } from './page-view.ts';
import { PageWindows, untilDrawn } from './page-windows.ts';
import { named, type PageOfStep, type StepOnPage } from './step-words.ts';
import {
  clearPagesImpl,
  closePageImpl,
  closePagesForSessionImpl,
  openPageImpl,
} from './controller-lifecycle.ts';
import {
  cookiesImpl,
  evaluateImpl,
  fillSecretBatchImpl,
  readHistoryImpl,
  screenshotImpl,
  snapshotImpl,
  type HistoryAnswer,
  type HistoryRequest,
} from './controller-secrets.ts';
import { buttonKind, checkoutAsks, hasField, isNamedButton, markPaymentCheckoutAction, type CheckoutAsk } from './order-submission.ts';
import {
  DefaultCardFieldGuard,
  type CardDataHider,
  type CardFieldGuard,
  type SecretFillBatchResult,
  type SecretFillTarget,
} from './secret-fill.ts';
import type { SavedTexts } from './saved-credentials.ts';
import { whyUnreached } from './unreached-page.ts';
import type { BrowserControlSnapshot, BrowserPageControlSnapshot } from './snapshot.ts';
import type {
  BrowserFetchLike,
  BrowserPageSession,
  BrowserRefActionInput,
  BrowserTaintLedgerPort,
} from './url-guard.ts';
import {
  assertSafeBrowserUrl,
  PageUnreachedError,
  parsePinnedHttpsOrigin,
  UNREACHED_PAGE,
} from './url-guard.ts';

/** So many pages stay open however little memory is free. */
const PAGES_ALWAYS_OPEN = 50;
/** What a page can take in the browser. With less than that free, a page more closes the one that was not used for the longest time. */
const PAGE_MEMORY_BYTES = 512 * 1024 * 1024;

export class BrowserController {
  private static readonly MAX_EPOCH_TOMBSTONES = 2_048;
  private readonly controllerGuardTag = `__gv_net_guard_${randomUUID().replace(/-/g, '')}`;
  private readonly pages = new Map<string, BrowserPageSession>();
  /** The pages that GoodVibes itself has closed, with the reason in a sentence. */
  private readonly closedPages = new Map<string, { readonly sessionId?: string | undefined; readonly why: string }>();
  /** The pages whose site hadn't answered when they were opened, until it is known what became of them. */
  private readonly latePages = new Map<string, Promise<void>>();
  private readonly cdpClients = new Map<string, CdpSessionClient>();
  private readonly cdpTargetIds = new Map<string, CdpTargetEntry>();
  private readonly ownPrimaryTargetIds = new Set<string>();
  private readonly ownPrimaryTargetClaimCallbacks = new Set<(targetId: string) => void>();
  private readonly childTargetOwners = new Map<string, Set<string>>();
  private readonly cdpSupportsFrameTree = new WeakSet<CdpSessionClient>();
  private readonly pageCleanupCallbacks = new Map<string, () => Promise<void>>();
  private readonly pendingCloseCleanups = new Set<Promise<void>>();
  private readonly internalControlSelectors = new Map<string, Map<string, string>>();
  private readonly controlFrames: BrowserControllerHost['controlFrames'] = new Map();
  private readonly controlRefs: BrowserControllerHost['controlRefs'] = new Map();
  private readonly fieldKinds: BrowserControllerHost['fieldKinds'] = new Map();
  private readonly cardMarks = new Map<string, string>();
  private readonly pageTrails = new Map<string, PageTrail>();
  private readonly pageTexts = new Map<string, string>();
  private readonly openedTabs = new Map<string, OpenedTabs>();
  private readonly blockedConnections: BrowserControllerHost['blockedConnections'] = new Map();
  private readonly documentRequests = new Map<string, DocumentRequests>();
  private readonly pageFrames = new Map<string, ReadonlySet<string>>();
  /** The pages that the user has opened: whether that was for no chat, and the chats whose agents know of it. */
  private readonly usersPages = new Map<string, { readonly isOfNone: boolean; readonly told: Set<string> }>();
  /** By the purchases that the buyer's bank checks. */
  private readonly bankChecks = new Map<string, BankCheckPages>();
  private readonly inFlightCdpOpens = new Set<CdpSessionClient>();
  private readonly rebindingBlockedHosts = new Set<string>();
  private readonly openedInward = new Set<string>();
  private clearGen = 0;
  private secretContainmentEpochSeq = 0;
  private readonly controlSnapshots = new Map<string, BrowserPageControlSnapshot>();
  private readonly secretFilledPages = new Set<string>();
  private readonly secretFilledSelectorsByPage = new Map<string, Set<string>>();
  private readonly secretContainmentEpochByPage = new Map<string, number>();
  private readonly secretFillChainsByPage = new Map<string, Promise<void>>();
  private readonly armedSessionsByPage = new Map<string, Set<string>>();
  private readonly guard: CardFieldGuard;
  private readonly chromiumManager: ManagedChromiumManager;
  private configuredCdpBaseUrl?: string | undefined;
  private readonly savedTexts?: SavedTexts | undefined;
  private readonly taintLedger?: BrowserTaintLedgerPort | undefined;
  private readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
  private readonly dnsLookupFn?: DnsLookupFn | undefined;
  private readonly startBrowserWhenNeeded: boolean;
  private readonly historyFolder?: string | undefined;
  private browserStartFailure: { readonly reason: string; readonly at: number } | null = null;
  /** What the user sees of the pages, and does in them. */
  readonly views: BrowserViews;
  readonly downloads: PageDownloads;

  constructor(
    private readonly exposure?: ExposureTracker,
    private readonly fetchImpl: BrowserFetchLike = fetch,
    options?: {
      readonly cdpBaseUrl?: string | undefined;
      readonly savedTexts?: SavedTexts | undefined;
      readonly taintLedger?: BrowserTaintLedgerPort | undefined;
      readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
      readonly cardFieldGuard?: CardFieldGuard | undefined;
      readonly chromiumManager?: ManagedChromiumManager | undefined;
      readonly dnsLookupFn?: DnsLookupFn | undefined;
      readonly isNeverRun?: ((command: string) => boolean) | undefined;
      /** Start the managed Chromium, with a profile of its own, when a page is opened and no browser is there yet. */
      readonly startBrowserWhenNeeded?: boolean | undefined;
      /** For what of a browser's history has to be copied to be read. */
      readonly historyFolder?: string | undefined;
      /** For the files that the user gives to a page. Whatever is in it goes. */
      readonly filesFolder?: string | undefined;
      /** For the files that pages download. */
      readonly downloadFolders?: DownloadFolders | undefined;
    },
  ) {
    const host = (): BrowserControllerHost => this.getHost();
    this.downloads = new PageDownloads(options?.downloadFolders, {
      chatOf: (frameId) => {
        const [pageId] = [...this.cdpTargetIds].find(([, { targetId }]) => targetId === frameId) ?? [];
        return pageId === undefined ? undefined : this.pages.get(pageId)?.sessionId ?? '';
      },
      isUsers: (chat) => this.views.isTakenOver(chat),
      onBegun: (chat, frameId, address, name) => {
        for (const requests of this.documentRequests.values()) requests.isFile(frameId);
        // What a page has made itself comes from its own site, which is known already.
        if (chat && /^https?:/i.test(address)) this.recordBrowserExposure(chat, new URL(address).origin, `${name}\n${this.sanitizeUrlForTaint(new URL(address), chat)}`);
      },
      onChanged: (chat, isOnlyFurther) => this.views.downloadsChanged(chat, isOnlyFurther),
    });
    this.views = new BrowserViews(host, new PageWindows(host), new FilesForPages(options?.filesFolder), (pageId) => this.close(pageId));
    this.startBrowserWhenNeeded = Boolean(options?.startBrowserWhenNeeded);
    this.historyFolder = options?.historyFolder;
    const rawCdp = options?.cdpBaseUrl ?? process.env['GOODVIBES_BROWSER_CDP_URL'];
    this.configuredCdpBaseUrl = rawCdp?.trim() ? assertSafeServiceBaseUrl(rawCdp, 'GOODVIBES_BROWSER_CDP_URL') : undefined;
    this.savedTexts = options?.savedTexts;
    this.taintLedger = options?.taintLedger;
    this.judgmentPort = options?.judgmentPort;
    this.dnsLookupFn = options?.dnsLookupFn;
    this.guard = options?.cardFieldGuard ?? new DefaultCardFieldGuard();
    this.chromiumManager = options?.chromiumManager ?? new ManagedChromiumManager({
      fetchImpl: this.fetchImpl as typeof fetch,
      ...(this.dnsLookupFn ? { dnsLookupFn: this.dnsLookupFn } : {}),
      ...(options?.isNeverRun ? { isNeverRun: options.isNeverRun } : {}),
    });
  }

  /** Expose the shared CardFieldGuard object identity for structural verification by `mod-payments`. */
  cardFieldGuard(): CardFieldGuard {
    return this.guard;
  }

  /** Return the current URL for an open browser page (structural port for `mod-payments`). */
  getPageUrl(pageId: string): string | undefined {
    const page = this.pages.get(pageId);
    if (!page) return undefined;
    return this.scrubForPage(page.url, pageId, page.sessionId);
  }

  /** What is known of a page and of a control on it, for the words of a step. Nothing is asked of the page. */
  pageOfStep({ pageId, ref, selector, action }: Pick<StepOnPage, 'pageId' | 'ref' | 'selector' | 'action'>): PageOfStep | undefined {
    const address = this.getPageUrl(pageId);
    if (address === undefined) return undefined;
    const controls = this.controlSnapshots.get(pageId)?.controls ?? [];
    const control = controls.find((each) => (ref === undefined ? each.selector === selector && each.frame === undefined : each.ref === ref));
    return {
      address: address.replace(/[?#].*$/s, ''),
      control,
      sendsWith: control?.form === undefined ? undefined
        : controls.find((each) => each.submits && each.name && each.form === control.form && each.frame === control.frame)?.name,
      box: action === 'answer' ? this.openBox(pageId) : undefined,
    };
  }

  private async resolveLiveUrlWithUserinfoMarker(
    rawHref: string,
    pageId: string,
    sessionId?: string,
  ): Promise<{ readonly safe: URL; readonly cleanUrl: string; readonly markedUrl: string }> {
    const cdp = rawHref.startsWith(UNREACHED_PAGE) ? this.cdpClients.get(pageId) : undefined;
    if (cdp) {
      const unreached = (await this.getAuthoritativeFrameInfo(cdp)).frameTree?.frame?.unreachableUrl;
      if (typeof unreached === 'string' && unreached) {
        const why = whyUnreached(unreached, this.documentRequests.get(pageId)?.endOf(), this.chromiumManager.whyUnreached(unreached));
        throw new PageUnreachedError(firstChars(this.scrubForPage(unreached, pageId, sessionId), 300), why && this.scrubForPage(why, pageId, sessionId));
      }
    }
    let rawHasUserinfo = false;
    let urlForValidation = rawHref;
    try {
      const rawParsed = new URL(rawHref);
      rawHasUserinfo = Boolean(rawParsed.username || rawParsed.password);
      if (rawHasUserinfo) {
        rawParsed.username = '';
        rawParsed.password = '';
        urlForValidation = rawParsed.toString();
      }
    } catch {
      // Handled by resolveSafeUrl below
    }
    const safe = await this.resolveSafeUrl(urlForValidation);
    const cleanUrl = this.scrubForPage(safe.toString(), pageId, sessionId);
    let markedUrl = cleanUrl;
    if (rawHasUserinfo) {
      // Preserve a credential-free userinfo marker so fillCard / checkout verification
      // fail closed on URLs carrying embedded userinfo without leaking real credentials.
      try {
        const marked = new URL(cleanUrl);
        marked.username = 'redacted';
        markedUrl = marked.toString();
      } catch {
        const marked = new URL(safe.toString());
        marked.username = 'redacted';
        markedUrl = marked.toString();
      }
    }
    return { safe, cleanUrl, markedUrl };
  }

  /** Lists the page as read and keeps its text, or its address when there is no text. */
  private recordBrowserExposure(sessionId: string, origin: string, text?: string): void {
    this.exposure?.record(sessionId, 'browser', origin);
    const nonEmptyText = text && text.trim().length > 0 ? text : origin;
    this.taintLedger?.recordRead(sessionId, 'browser', origin, nonEmptyText);
  }

  private sanitizeUrlForTaint(url: URL, sessionId?: string): string {
    const clean = new URL(url.toString());
    clean.username = '';
    clean.password = '';
    return this.guard.redact(clean.toString(), sessionId);
  }

  private resolveInternalSelector(pageId: string, ctrl: BrowserControlSnapshot): string {
    return this.internalControlSelectors.get(pageId)?.get(ctrl.ref) ?? ctrl.selector;
  }

  private resolvePossiblyRedactedSelector(pageId: string, selector: string): string {
    if (!selector.includes('[REDACTED_CVV]') && !selector.includes('[REDACTED_CARD_FIELD]')) {
      return selector;
    }
    const snap = this.controlSnapshots.get(pageId);
    const rawMap = this.internalControlSelectors.get(pageId);
    if (!snap || !rawMap) return selector;
    const match = snap.controls.find((c) => c.selector === selector && c.frame === undefined);
    if (!match) return selector;
    return rawMap.get(match.ref) ?? selector;
  }

  /**
   * Query Chromium's authoritative browser/frame tree URL (`Page.getFrameTree`, with `Target.getTargetInfo` fallback
   * ONLY for endpoints that do not implement `Page.getFrameTree`).
   * Immune to main-world JavaScript tampering (`window.String`, `location`, `JSON.stringify`, etc.)
   * and fails CLOSED on transient `Page.getFrameTree` errors instead of downgrading to main-world evaluation.
   */
  private async getAuthoritativeFrameInfo(
    cdp: CdpSessionClient,
    cdpSessionId?: string,
    childFrameId?: string,
  ): Promise<{
    readonly frameId?: string | undefined;
    readonly url?: string | undefined;
    readonly securityOrigin?: string | undefined;
    readonly frameTree?: FrameTreeNode | undefined;
    readonly hasFrameTree: boolean;
  }> {
    let frameTreeSupported = this.cdpSupportsFrameTree.has(cdp);
    try {
      const treeRes = await cdp.sendToFrame('Page.getFrameTree', {}, cdpSessionId);
      const frameTree = treeRes['frameTree'] as FrameTreeNode | undefined;
      const frame = (childFrameId === undefined ? frameTree : findFrameNode(frameTree, childFrameId))?.frame;
      if (childFrameId !== undefined && frameTree && !frame) {
        throw new Error('this frame is no longer on the page; refresh snapshot.');
      }
      if (frame && typeof frame === 'object') {
        this.cdpSupportsFrameTree.add(cdp);
        const frameId = typeof frame.id === 'string' && frame.id ? frame.id : undefined;
        const url = typeof frame.url === 'string' ? frame.url : undefined;
        const securityOrigin = typeof frame.securityOrigin === 'string' && frame.securityOrigin ? frame.securityOrigin : undefined;
        return {
          ...(frameId ? { frameId } : {}),
          ...(url !== undefined ? { url } : {}),
          ...(securityOrigin ? { securityOrigin } : {}),
          frameTree,
          hasFrameTree: true,
        };
      }
      if (frameTreeSupported) {
        throw new Error('Failed to query authoritative frame tree: Page.getFrameTree returned no frame metadata.');
      }
    } catch (err) {
      if (err instanceof PageBoxOpenError) throw err;
      if (frameTreeSupported || !isMethodMissing(err)) {
        throw new Error(
          `Failed to query authoritative frame tree (Page.getFrameTree): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    try {
      const targetRes = await cdp.send('Target.getTargetInfo', {}, cdpSessionId);
      const info = targetRes['targetInfo'] as { url?: unknown } | undefined;
      if (info && typeof info.url === 'string' && info.url) {
        return { url: info.url, hasFrameTree: false };
      }
    } catch { /* ignore when synthetic CDP mock does not implement Target.getTargetInfo */ }
    return { hasFrameTree: false };
  }

  /**
   * Execute trusted DOM inspection/probing/typing/clicking in a fresh Chromium isolated V8 world
   * (`Page.createIsolatedWorld` -> `Runtime.evaluate({ contextId })`) so page scripts in the main
   * world can NEVER spoof `String`, `JSON`, `URL`, `Element.prototype`, or `ownerDocument`.
   */
  private async evaluateInIsolatedWorld(
    cdp: CdpSessionClient,
    expression: string,
    options?: FrameAddress & {
      readonly knownFrameId?: string | undefined;
      readonly action?: boolean | undefined;
      readonly isStep?: boolean | undefined;
      readonly isHeard?: boolean | undefined;
      readonly isAwaited?: boolean | undefined;
      readonly reading?: PageReading | undefined;
    },
    stop?: AbortSignal,
  ): Promise<{
    readonly evalRes: Record<string, unknown>;
    readonly frameUrl?: string | undefined;
    readonly frameId?: string | undefined;
    readonly isolated: boolean;
  }> {
    if (options?.action || options?.isStep || options?.reading) {
      const [pageId] = [...this.cdpClients].find(([, each]) => each === cdp) ?? [];
      if (pageId !== undefined) await this.views.isAtWork(pageId);
    }
    const frameInfo = await this.getAuthoritativeFrameInfo(cdp, options?.cdpSessionId, options?.frameId);
    const frameId = frameInfo.frameId ?? options?.knownFrameId;
    const requireIsolation = frameInfo.hasFrameTree || this.cdpSupportsFrameTree.has(cdp);
    let contextId: number | undefined;
    if (requireIsolation && !frameId) {
      throw new Error('Failed to create isolated V8 world for trusted DOM evaluation (missing frameId).');
    }
    if (frameId) {
      let worldRes: Record<string, unknown> | undefined;
      try {
        worldRes = await cdp.sendToFrame(
          'Page.createIsolatedWorld',
          { frameId, worldName: '__gv_trusted_dom' },
          options?.cdpSessionId,
        );
      } catch (err) {
        if (err instanceof PageBoxOpenError) throw err;
        if (requireIsolation || !isMethodMissing(err)) {
          throw new Error(
            `Failed to create isolated V8 world for trusted DOM evaluation: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      const rawCtxId = worldRes?.['executionContextId'];
      if (typeof rawCtxId === 'number' && Number.isFinite(rawCtxId)) {
        contextId = rawCtxId;
      } else if (requireIsolation) {
        throw new Error('Failed to create isolated V8 world for trusted DOM evaluation (missing executionContextId).');
      }
    }
    const reading = contextId !== undefined ? options?.reading : undefined;
    reading?.onBegin?.();
    const isHeard = Boolean(options?.action || options?.isHeard);
    const evaluate = (): Promise<Record<string, unknown>> => cdp.sendToFrame(
      'Runtime.evaluate',
      {
        expression: isHeard ? unlessHeld(expression) : expression,
        returnByValue: true,
        ...(options?.action ? { userGesture: true } : {}),
        ...(options?.isAwaited ? { awaitPromise: true } : {}),
        ...(contextId !== undefined ? { contextId } : {}),
      },
      options?.cdpSessionId,
      reading,
    ).catch((err: unknown) => {
      // The action itself opened a box: it is done, and only its answer waits for the box.
      if (options?.action && err instanceof PageBoxOpenError && err.interrupted) return { result: { value: 'ok' } };
      throw err;
    });
    /** True when the user had the browser meanwhile, and the page can be another one by now. */
    const isOther = async (): Promise<boolean> => Boolean(options?.action || options?.isStep) && this.views.untilAgents();
    stop?.throwIfAborted();
    if (await isOther()) return this.evaluateInIsolatedWorld(cdp, expression, options, stop);
    let evalRes = await evaluate();
    for (const from = Date.now(); isHeard && isHeld(evalRes); evalRes = await evaluate()) {
      if (Date.now() - from >= ANSWER_LIMIT_MS) throw new PageHeldError();
      await new Promise<void>((resolve) => { setTimeout(resolve, HELD_CHECK_MS); });
      stop?.throwIfAborted();
      if (await isOther()) return this.evaluateInIsolatedWorld(cdp, expression, options, stop);
    }
    return {
      evalRes,
      ...(frameInfo.url !== undefined ? { frameUrl: frameInfo.url } : {}),
      ...(frameId ? { frameId } : {}),
      isolated: contextId !== undefined,
    };
  }

  /**
   * Query the LIVE page URL authoritatively from Chromium's frame tree (`Page.getFrameTree`, never
   * trusting main-world `window.location` when browser frame info is available), re-validate against
   * `assertSafeBrowserUrl`, update `this.pages`, and record exposure on origin change.
   */
  async getLivePageUrl(pageId: string): Promise<string | undefined> {
    const page = this.pages.get(pageId);
    if (!page) return undefined;
    const cdp = this.cdpClients.get(pageId);
    if (!cdp) return this.scrubForPage(page.url, pageId, page.sessionId);

    const frameInfo = await this.getAuthoritativeFrameInfo(cdp);
    let rawHref = frameInfo.url ?? '';
    if (!frameInfo.hasFrameTree && !rawHref) {
      const res = await cdp.send('Runtime.evaluate', { expression: 'String(location.href || "")', returnByValue: true });
      rawHref = typeof (res['result'] as { value?: unknown } | undefined)?.value === 'string'
        ? String((res['result'] as { value?: unknown }).value)
        : '';
    }
    const midPage = this.pages.get(pageId);
    if (!midPage || this.cdpClients.get(pageId) !== cdp) return undefined;
    if (!rawHref) return this.scrubForPage(midPage.url, pageId, midPage.sessionId);
    const { safe, cleanUrl, markedUrl } = await this.resolveLiveUrlWithUserinfoMarker(rawHref, pageId, midPage.sessionId);
    const livePage = this.pages.get(pageId);
    if (!livePage || this.cdpClients.get(pageId) !== cdp) return undefined;
    if (cleanUrl !== livePage.url) {
      if (livePage.sessionId) {
        this.recordBrowserExposure(livePage.sessionId, safe.origin, cleanUrl);
      }
      this.pages.set(pageId, { ...livePage, url: cleanUrl, updatedAt: Date.now() });
    }
    return markedUrl;
  }

  private getOrInitSecretContainmentEpoch(pageId: string): number {
    const existing = this.secretContainmentEpochByPage.get(pageId);
    if (existing !== undefined) return existing;
    const next = ++this.secretContainmentEpochSeq;
    this.secretContainmentEpochByPage.set(pageId, next);
    return next;
  }

  private bumpSecretContainmentEpoch(pageId: string): number {
    const next = ++this.secretContainmentEpochSeq;
    this.secretContainmentEpochByPage.delete(pageId);
    this.secretContainmentEpochByPage.set(pageId, next);
    this.pruneClosedEpochTombstones();
    return next;
  }

  private pruneClosedEpochTombstones(): void {
    if (this.secretContainmentEpochByPage.size <= BrowserController.MAX_EPOCH_TOMBSTONES) return;
    for (const key of this.secretContainmentEpochByPage.keys()) {
      if (this.secretContainmentEpochByPage.size <= BrowserController.MAX_EPOCH_TOMBSTONES) break;
      if (!this.pages.has(key)) {
        this.secretContainmentEpochByPage.delete(key);
      }
    }
  }

  private assertPageLiveAndUncontained(
    pageId: string,
    cdp: CdpSessionClient,
    startEpoch: number,
    secretErrorMsg: string,
  ): BrowserPageSession {
    if (
      this.hasActiveSecretContainment(pageId)
      || this.secretContainmentEpochByPage.get(pageId) !== startEpoch
    ) {
      throw new Error(secretErrorMsg);
    }
    const currentPage = this.pages.get(pageId);
    if (!currentPage || this.cdpClients.get(pageId) !== cdp) {
      throw new Error(`Browser page "${pageId}" was closed while operation was in flight.`);
    }
    return currentPage;
  }

  private async withSecretFillLock<T>(pageId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.secretFillChainsByPage.get(pageId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next, () => next);
    this.secretFillChainsByPage.set(pageId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.secretFillChainsByPage.get(pageId) === tail) {
        this.secretFillChainsByPage.delete(pageId);
      }
    }
  }

  private effectiveCdpBaseUrl(): string | undefined {
    const managedCdpBaseUrl = this.chromiumManager.getInternalCdpBaseUrl();
    if (managedCdpBaseUrl) return managedCdpBaseUrl;
    return this.configuredCdpBaseUrl;
  }

  isSecretContained(pageId: string): boolean {
    return this.hasActiveSecretContainment(pageId);
  }

  private hasActiveSecretContainment(pageId: string): boolean {
    if (this.secretFilledPages.has(pageId)) return true;
    const page = this.pages.get(pageId);
    if (page?.sessionId && this.guard.hasLiveMaterial(page.sessionId, pageId)) return true;
    const armedSids = this.armedSessionsByPage.get(pageId);
    if (armedSids) {
      for (const sid of armedSids) {
        if (this.guard.hasLiveMaterial(sid, pageId)) return true;
      }
    }
    return this.guard.hasLiveMaterial('', pageId);
  }

  private resolveSnapshotSessionId(pageId: string, pageSessionId?: string): string | undefined {
    const armedSids = this.armedSessionsByPage.get(pageId);
    if (armedSids && armedSids.size > 0 && (!pageSessionId || !armedSids.has(pageSessionId) || armedSids.size > 1)) {
      // Returning undefined instructs CardFieldGuard.redact to scrub across all armed sessions
      return undefined;
    }
    return pageSessionId;
  }

  /** Hides the stored keys and card data that GoodVibes itself filled into the page, and nothing else. */
  private scrubForPage(text: string, pageId: string, sessionId?: string): string {
    return this.hiderForPage(pageId, sessionId).hide(text);
  }

  /** The same for many texts or a long one, with what is known now. */
  private hiderForPage(pageId: string, sessionId?: string): CardDataHider {
    const others = [...this.armedSessionsByPage.get(pageId) ?? []].filter((sid) => sid !== sessionId);
    const hiders = [sessionId, ...others].map((sid) => this.guard.hider(sid, pageId));
    return {
      hide: (text) => hiders.reduce((out, each) => each.hide(out), text),
      *hideInSteps(text) {
        let out = text;
        for (const each of hiders) out = yield* each.hideInSteps(out);
        return out;
      },
    };
  }

  async launchManagedChromium(options?: ManagedChromiumOptions): Promise<ManagedChromiumStatus> {
    return this.chromiumManager.launch({
      ...options,
      judgmentPort: this.judgmentPort?.(),
    });
  }

  /**
   * Starts the managed Chromium when a page needs a browser and none is running or configured. A failed start is
   * remembered for a minute, so that opening several pages does not wait for the same failure each time.
   */
  private async startBrowserIfNeeded(): Promise<void> {
    if (!this.startBrowserWhenNeeded || this.effectiveCdpBaseUrl()) return;
    if (this.browserStartFailure && Date.now() - this.browserStartFailure.at < 60_000) return;
    const gen = this.clearGen;
    try {
      await this.chromiumManager.launch().catch((err: unknown) => {
        // A browser of the user's own keeps the usual profile locked: use a second one.
        if (err instanceof Error && err.message.includes('profile_locked')) return this.chromiumManager.launch({ profileName: 'spare' });
        throw err;
      });
      this.browserStartFailure = null;
    } catch (err) {
      if (gen !== this.clearGen) return;
      const reason = err instanceof Error ? err.message : String(err);
      this.browserStartFailure = { reason, at: Date.now() };
    }
  }

  /** Why a page was read without a browser, and what helps. */
  whyNoBrowser(pageId: string): string {
    const { whyNotInBrowser } = this.pages.get(pageId) ?? {};
    if (whyNotInBrowser !== undefined) return `The browser could not load it: ${whyNotInBrowser}`;
    if (this.browserStartFailure) return `The browser could not be started: ${this.browserStartFailure.reason}`;
    if (this.configuredCdpBaseUrl) return 'The browser at GOODVIBES_BROWSER_CDP_URL did not open this page.';
    if (this.effectiveCdpBaseUrl()) return 'A browser is running now: open the page again to use it.';
    return 'No browser was running when it was opened.';
  }

  /** Ends the browser that a killed GoodVibes left behind. */
  endLeftBrowsers(): Promise<void> {
    return this.chromiumManager.endLeft();
  }

  getManagedChromiumStatus(): ManagedChromiumStatus {
    return this.chromiumManager.getStatus();
  }

  async shutdownManagedChromium(): Promise<void> {
    await this.chromiumManager.shutdown();
  }

  private async resolveSafeDestination(rawUrl: string, stop?: AbortSignal): Promise<ResolvedDestination> {
    const parsed = assertSafeBrowserUrl(rawUrl);
    if (this.fetchImpl === fetch || this.dnsLookupFn !== undefined) {
      return resolveSafePublicDestination(parsed.toString(), this.dnsLookupFn, { signal: stop });
    }
    return { url: parsed, addresses: [] };
  }

  private async resolveSafeUrl(rawUrl: string): Promise<URL> {
    const dest = await this.resolveSafeDestination(rawUrl);
    return dest.url;
  }

  private async cdpServiceFetch(
    rawBaseUrl: string,
    path: string,
    init: { readonly method: 'GET' | 'PUT'; readonly timeoutMs: number },
  ): Promise<{ readonly resp: Response; readonly resolvedBase: string }> {
    const signal = AbortSignal.timeout(init.timeoutMs);
    const dest = await resolveSafeServiceDestination(rawBaseUrl, 'GOODVIBES_BROWSER_CDP_URL', {
      ...(this.dnsLookupFn ? { dnsLookupFn: this.dnsLookupFn } : {}),
      ...(this.fetchImpl !== fetch && !this.dnsLookupFn ? { allowUnresolvedDns: true } : {}),
      signal,
    });
    const resolvedBase = `${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}`;
    const targetUrl = new URL(`${resolvedBase}${path}`);
    if (this.fetchImpl === fetch && dest.addresses.length > 0) {
      const resp = await pinnedHttpRequestAnyAddress(targetUrl, dest.addresses, {
        method: init.method,
        signal,
      });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`Unexpected redirect from CDP endpoint (HTTP ${resp.status})`);
      }
      return { resp, resolvedBase };
    }
    const resp = await this.fetchImpl(targetUrl.toString(), {
      method: init.method,
      redirect: 'error',
      signal,
    });
    return { resp, resolvedBase };
  }

  private registerChildTargetOwner(ownerToken: string, childTargetId: string): void {
    let owners = this.childTargetOwners.get(childTargetId);
    if (!owners) {
      owners = new Set<string>();
      this.childTargetOwners.set(childTargetId, owners);
    }
    owners.add(ownerToken);
  }

  private releaseSingleChildTargetOwner(ownerToken: string, childTargetId: string): boolean {
    const owners = this.childTargetOwners.get(childTargetId);
    if (!owners) return true;
    owners.delete(ownerToken);
    if (owners.size === 0) {
      this.childTargetOwners.delete(childTargetId);
      return true;
    }
    return false;
  }

  private releaseAllChildTargetOwners(
    ownerToken: string | undefined,
    childTargetIds: ReadonlySet<string> | undefined,
    excludePrimaryTargetId?: string,
  ): string[] {
    if (!childTargetIds || childTargetIds.size === 0) return [];
    const releasable: string[] = [];
    for (const cid of childTargetIds) {
      const isLastOwner = ownerToken ? this.releaseSingleChildTargetOwner(ownerToken, cid) : true;
      if (isLastOwner && cid !== excludePrimaryTargetId && !this.ownPrimaryTargetIds.has(cid)) {
        releasable.push(cid);
      }
    }
    return releasable;
  }

  private getHost(stop?: AbortSignal): BrowserControllerHost {
    const step = async <T>(run: () => Promise<T>): Promise<T> => {
      stop?.throwIfAborted();
      return withinLimit(run(), stop);
    };
    return {
      stop,
      untilAgents: (isAnswer) => this.views.untilAgents(isAnswer),
      controllerGuardTag: this.controllerGuardTag,
      pages: this.pages,
      cdpClients: this.cdpClients,
      cdpTargetIds: this.cdpTargetIds,
      ownPrimaryTargetIds: this.ownPrimaryTargetIds,
      ownPrimaryTargetClaimCallbacks: this.ownPrimaryTargetClaimCallbacks,
      childTargetOwners: this.childTargetOwners,
      cdpSupportsFrameTree: this.cdpSupportsFrameTree,
      pageCleanupCallbacks: this.pageCleanupCallbacks,
      pendingCloseCleanups: this.pendingCloseCleanups,
      internalControlSelectors: this.internalControlSelectors,
      controlFrames: this.controlFrames,
      controlRefs: this.controlRefs,
      fieldKinds: this.fieldKinds,
      cardMarks: this.cardMarks,
      pageTrails: this.pageTrails,
      pageTexts: this.pageTexts,
      openedTabs: this.openedTabs,
      blockedConnections: this.blockedConnections,
      documentRequests: this.documentRequests,
      pageFrames: this.pageFrames,
      downloads: this.downloads,
      inFlightCdpOpens: this.inFlightCdpOpens,
      rebindingBlockedHosts: this.rebindingBlockedHosts,
      openedInward: this.openedInward,
      controlSnapshots: this.controlSnapshots,
      secretFilledPages: this.secretFilledPages,
      secretFilledSelectorsByPage: this.secretFilledSelectorsByPage,
      secretContainmentEpochByPage: this.secretContainmentEpochByPage,
      armedSessionsByPage: this.armedSessionsByPage,
      guard: this.guard,
      chromiumManager: this.chromiumManager,
      fetchImpl: this.fetchImpl,
      judgmentPort: this.judgmentPort,
      dnsLookupFn: this.dnsLookupFn,
      getClearGen: () => this.clearGen,
      incrementClearGen: () => {
        this.clearGen += 1;
        return this.clearGen;
      },
      incrementSecretContainmentEpochSeq: () => {
        this.secretContainmentEpochSeq += 1;
        return this.secretContainmentEpochSeq;
      },
      resolveLiveUrlWithUserinfoMarker: (rawHref, pageId, sessionId) =>
        this.resolveLiveUrlWithUserinfoMarker(rawHref, pageId, sessionId),
      recordBrowserExposure: (sessionId, origin, text) => this.recordBrowserExposure(sessionId, origin, text),
      sanitizeUrlForTaint: (url, sessionId) => this.sanitizeUrlForTaint(url, sessionId),
      resolveInternalSelector: (pageId, ctrl) => this.resolveInternalSelector(pageId, ctrl),
      resolvePossiblyRedactedSelector: (pageId, selector) => this.resolvePossiblyRedactedSelector(pageId, selector),
      getAuthoritativeFrameInfo: (cdp, cdpSessionId) => this.getAuthoritativeFrameInfo(cdp, cdpSessionId),
      evaluateInIsolatedWorld: (cdp, expression, options) => step(() => this.evaluateInIsolatedWorld(cdp, expression, options, stop)),
      getLivePageUrl: (pageId) => this.getLivePageUrl(pageId),
      getOrInitSecretContainmentEpoch: (pageId) => this.getOrInitSecretContainmentEpoch(pageId),
      bumpSecretContainmentEpoch: (pageId) => this.bumpSecretContainmentEpoch(pageId),
      pruneClosedEpochTombstones: () => this.pruneClosedEpochTombstones(),
      assertPageLiveAndUncontained: (pageId, cdp, startEpoch, secretErrorMsg) =>
        this.assertPageLiveAndUncontained(pageId, cdp, startEpoch, secretErrorMsg),
      withSecretFillLock: (pageId, fn) => this.withSecretFillLock(pageId, fn),
      effectiveCdpBaseUrl: () => this.effectiveCdpBaseUrl(),
      startBrowserIfNeeded: () => this.startBrowserIfNeeded(),
      hasActiveSecretContainment: (pageId) => this.hasActiveSecretContainment(pageId),
      resolveSnapshotSessionId: (pageId, pageSessionId) => this.resolveSnapshotSessionId(pageId, pageSessionId),
      scrubForPage: (text, pageId, sessionId) => this.scrubForPage(text, pageId, sessionId),
      hiderForPage: (pageId, sessionId) => this.hiderForPage(pageId, sessionId),
      resolveSafeDestination: (rawUrl, stop) => this.resolveSafeDestination(rawUrl, stop),
      resolveSafeUrl: (rawUrl) => this.resolveSafeUrl(rawUrl),
      cdpServiceFetch: (rawBaseUrl, path, init) => this.cdpServiceFetch(rawBaseUrl, path, init),
      registerChildTargetOwner: (ownerToken, childTargetId) => this.registerChildTargetOwner(ownerToken, childTargetId),
      releaseSingleChildTargetOwner: (ownerToken, childTargetId) =>
        this.releaseSingleChildTargetOwner(ownerToken, childTargetId),
      releaseAllChildTargetOwners: (ownerToken, childTargetIds, excludePrimaryTargetId) =>
        this.releaseAllChildTargetOwners(ownerToken, childTargetIds, excludePrimaryTargetId),
      storePage: (page) => this.storePage(page),
      closeBecause: (pageId, why) => this.closeBecause(pageId, why),
      comesLate: (pageId, untilKnown) => {
        this.latePages.set(pageId, untilKnown.catch(() => undefined).finally(() => this.latePages.delete(pageId)));
      },
      pageNoted: (pageId) => this.views.noted(pageId),
      pageClosed: (page, openedBy) => {
        this.usersPages.delete(page.pageId);
        this.views.closed(page, openedBy);
      },
      isTakenOver: (chat) => this.views.isTakenOver(chat),
      hasOwnWindows: () => this.hasOwnWindows(),
      densityOf: (pageId) => this.views.densityOf(pageId),
      recordUntrustedRead: (page, readerSessionId, rawUrl, taintText) =>
        this.recordUntrustedRead(page, readerSessionId, rawUrl, taintText),
      assertPageOwnedBySession: (pageId, callerSessionId) => this.assertPageOwnedBySession(pageId, callerSessionId),
      requireCdp: (pageId) => this.requireCdp(pageId),
      snapshotControls: (pageId, readerSessionId) => step(() => this.snapshotControls(pageId, readerSessionId)),
      fillSecretBatch: (pageId, targets, options) => this.fillSecretBatch(pageId, targets, options),
    };
  }

  private storePage(page: BrowserPageSession): void {
    if (this.pages.size >= PAGES_ALWAYS_OPEN && freeMemory() < PAGE_MEMORY_BYTES) {
      const kept = new Set([...[...this.bankChecks.values()].flatMap(({ pages }) => pages), ...this.views.inUse()]);
      const [longestUnused] = [...this.pages.values()]
        .filter(({ pageId }) => !kept.has(pageId) && !this.hasActiveSecretContainment(pageId))
        .sort((a, b) => a.updatedAt - b.updatedAt);
      if (longestUnused) {
        const { pageId, url } = longestUnused;
        this.closeBecause(pageId, `The page ${pageId} was closed because this computer was short of memory. Open it again: ${url}`);
      }
    }
    this.getOrInitSecretContainmentEpoch(page.pageId);
    this.pages.set(page.pageId, page);
    this.views.opened(page);
  }

  private closeBecause(pageId: string, why: string): void {
    const page = this.pages.get(pageId);
    if (!page) return;
    this.close(pageId);
    this.closedPages.set(pageId, { sessionId: page.sessionId, why });
  }

  /** Why GoodVibes itself has closed a page of this chat. */
  whyClosed(pageId: string, callerSessionId?: string): string | undefined {
    const closed = this.closedPages.get(pageId);
    return closed && (closed.sessionId ?? callerSessionId) === callerSessionId ? closed.why : undefined;
  }

  private hasOwnWindows(): boolean {
    return this.chromiumManager.runsWithoutWindow === true;
  }

  async open(url: string, sessionId?: string, stop?: AbortSignal): Promise<BrowserPageSession> {
    return openPageImpl(this.getHost(), url, sessionId, stop);
  }

  /** As `open`, for the user, who can have it open beside a chat or for none. */
  async openForUser(url: string, sessionId?: string, stop?: AbortSignal): Promise<BrowserPageSession> {
    const page = await this.open(url, sessionId, stop);
    if (this.pages.has(page.pageId)) this.usersPages.set(page.pageId, { isOfNone: sessionId === undefined, told: new Set() });
    return page;
  }

  /** No chat has used the page yet. */
  isOfNoChat(pageId: string): boolean {
    const page = this.pages.get(pageId);
    return page !== undefined && !page.sessionId;
  }

  /**
   * The open pages that an agent of a chat can use, a line for each: those of the chat, and those of none. With `isOnlyNews`
   * only what the user has opened and it wasn't told of yet.
   */
  describeOpenPages(sessionId = '', isOnlyNews = false): string {
    return [...this.pages.values()].flatMap((page) => {
      const { pageId, sessionId: of } = page;
      const users = this.usersPages.get(pageId);
      if ((of && of !== sessionId) || (isOnlyNews && users?.told.has(sessionId) !== false)) return [];
      users?.told.add(sessionId);
      const now = this.views.nowAt(page);
      const title = named(this.scrubForPage(now.title, pageId, of));
      const url = this.scrubForPage(now.url, pageId, of);
      this.recordUntrustedRead(page, sessionId, now.url, `${title}\n${url}`);
      return [`\n- ${pageId}: ${title}, ${url}${users ? ' (opened by the user)' : ''}`];
    }).join('');
  }

  private recordUntrustedRead(
    page: BrowserPageSession,
    readerSessionId: string | undefined,
    rawUrl: string,
    taintText?: string,
  ): void {
    const sids = new Set<string>();
    if (page.sessionId) sids.add(page.sessionId);
    if (readerSessionId) sids.add(readerSessionId);
    if (sids.size === 0) return;
    const origin = (() => {
      try {
        return new URL(rawUrl).origin;
      } catch {
        return rawUrl;
      }
    })();
    for (const sid of sids) {
      this.recordBrowserExposure(sid, origin, taintText);
    }
  }

  /** Throws when a chat may not use a page. One that belongs to none, as the user has opened it, becomes a page of the first chat that uses it. */
  assertPageOwnedBySession(pageId: string, callerSessionId?: string): void {
    const page = this.pages.get(pageId);
    if (!page) {
      const why = this.whyClosed(pageId, callerSessionId);
      if (why !== undefined) throw new Error(why);
      const others = this.describeOpenPages(callerSessionId);
      throw new Error(`No page ${pageId} is open: it was closed, or GoodVibes has started again since, which closes all pages. Open the address again if you still need it.${others && ` These pages are open:${others}`}`);
    }
    if (callerSessionId === undefined) return;
    this.usersPages.get(pageId)?.told.add(callerSessionId);
    if (page.sessionId === callerSessionId || this.checksAt(pageId).some(({ chat }) => chat === callerSessionId)) return;
    if (page.sessionId) throw new Error(`The page ${pageId} was opened in another chat, or is used there.`);
    if (this.views.isTakenOver('')) throw new Error(`The user has the browser with the page ${pageId} now, so nothing was done. Try it again once they have handed it back.`);
    this.moveTo(page, callerSessionId);
  }

  /** From now on the page belongs to another chat, or to none. */
  private moveTo({ sessionId: before = '', ...page }: BrowserPageSession, chat: string | undefined): void {
    this.pages.set(page.pageId, { ...page, ...(chat === undefined ? {} : { sessionId: chat }) });
    for (const frameId of this.pageFrames.get(page.pageId) ?? []) this.downloads.belongs(frameId, chat ?? '');
    this.views.moved(page.pageId, before);
  }

  /** Capture a ref-indexed interactive control tree (`e1`, `e2`, ...), scrubbed via `CardFieldGuard`. */
  async snapshotControls(pageId: string, readerSessionId?: string): Promise<BrowserPageControlSnapshot> {
    return this.snapshotControlsInternal(pageId, readerSessionId, false);
  }

  /** Reads the page as it is now, and puts the part of it that `view` asks for into words. */
  async showPage(pageId: string, view: PageView, readerSessionId?: string, stop?: AbortSignal): Promise<{ readonly snap: BrowserPageControlSnapshot; readonly output: string; readonly detail: string }> {
    let shown: PageInWords | undefined;
    const snap = await withinLimit(snapshotControlsInternalImpl(this.getHost(), pageId, readerSessionId, false, function* (whole) {
      shown = yield* describePage(whole, view);
      return shown.output;
    }, stop), stop);
    // A secret may have been filled in since.
    if (this.isSecretContained(pageId)) return { snap, ...await doInSteps(describePage({ ...snap, textExcerpt: HIDDEN_TEXT }, view), stop) };
    return { snap, ...(shown ?? await doInSteps(describePage(snap, view), stop)) };
  }

  /**
   * Non-RPC in-process capability for `mod-payments` (`BrowserCheckoutDriver`):
   * enforces session ownership and returns scrubbed checkout text on secret-contained pages
   * strictly for internal approved-terms and order-confirmation verification.
   */
  async observeCheckoutSnapshot(pageId: string, sessionId: string): Promise<BrowserPageControlSnapshot & { readonly asks: readonly CheckoutAsk[]; readonly hasField: boolean }> {
    this.assertPageOwnedBySession(pageId, sessionId);
    const snap = await this.snapshotControlsInternal(pageId, sessionId, true);
    return { ...snap, asks: checkoutAsks(snap.controls), hasField: hasField(snap.controls) };
  }

  /**
   * For `mod-payments` only, like `observeCheckoutSnapshot`: the frame that a control of the last snapshot lies in, with the
   * addresses of the frames around it, the page itself last. They are missing when one of them isn't known.
   */
  frameOfControl(pageId: string, ref: string): { readonly url: string; readonly around?: readonly string[] | undefined } | undefined {
    const placed = this.controlFrames.get(pageId)?.get(ref);
    return placed && BrowserController.addressesOf(placed);
  }

  /** For `mod-payments` only: from where a page was reached. */
  originOfPage(pageId: string, sessionId: string): PageOrigin {
    this.assertPageOwnedBySession(pageId, sessionId);
    return this.pageTrails.get(pageId)?.origin() ?? { sites: [] };
  }

  /** For `mod-payments` only: the frames of a page with a field for a card in them that can be seen. */
  async framesWithCardFields(pageId: string, sessionId: string): Promise<readonly { readonly url: string; readonly around?: readonly string[] | undefined }[]> {
    this.assertPageOwnedBySession(pageId, sessionId);
    return (await framesWithCardFields(this.getHost(), pageId)).map(BrowserController.addressesOf);
  }

  private static addressesOf({ url, around }: PlacedFrame): { readonly url: string; readonly around?: readonly string[] | undefined } {
    return { url, around: around?.map((each) => each.url) };
  }

  private async snapshotControlsInternal(
    pageId: string,
    readerSessionId: string | undefined,
    allowInternalContainedText: boolean,
  ): Promise<BrowserPageControlSnapshot> {
    return snapshotControlsInternalImpl(this.getHost(), pageId, readerSessionId, allowInternalContainedText);
  }

  /** For `mod-payments` only: the frames of a page with their texts, and the one that the card was typed into. */
  async checkoutFrames(pageId: string, sessionId: string): Promise<CheckoutFrames> {
    this.assertPageOwnedBySession(pageId, sessionId);
    return readCheckoutFrames(this.getHost(), pageId, sessionId);
  }

  /** An error that begins with "Refused checkout submit:" says that nothing was pressed. With any other one that isn't known. */
  async submitApprovedCheckoutRef(
    pageId: string,
    ref: string,
    sessionId?: string,
    options?: {
      readonly expectedOrigin?: string | undefined;
      /** Set for a button in a frame, as `checkoutFrames` gives that. The origin is the one of the frame then. */
      readonly frame?: { readonly url: string; readonly holdsCard: boolean } | undefined;
    },
  ): Promise<{
    readonly ok: boolean;
    readonly ref: string;
    readonly action: string;
    readonly control?: BrowserControlSnapshot | undefined;
    readonly kind?: ReturnType<typeof buttonKind>;
  }> {
    if (sessionId !== undefined) {
      this.assertPageOwnedBySession(pageId, sessionId);
    }
    let pinnedOrigin: string | undefined;
    if (options?.expectedOrigin !== undefined) {
      pinnedOrigin = parsePinnedHttpsOrigin(options.expectedOrigin);
      if (!pinnedOrigin) {
        throw new Error('Refused checkout submit: expectedOrigin must be a valid https: origin without URL userinfo.');
      }
    }
    const paymentActionToken = {};
    markPaymentCheckoutAction(paymentActionToken);
    const frame = options?.frame;
    const mark = frame?.holdsCard ? this.cardMarks.get(pageId) : undefined;
    if (frame && (this.controlFrames.get(pageId)?.get(ref)?.url !== frame.url || (frame.holdsCard && mark === undefined))) {
      throw new Error('Refused checkout submit: the frame with the button shows another page by now than the one that was looked at. Nothing was pressed. Look at the page again with browser_snapshot.');
    }
    const press: OrderPress = { frame: frame && { url: frame.url, mark }, mayBePressed: false };
    const controls = this.controlSnapshots.get(pageId)?.controls ?? [];
    const control = controls.find((each) => each.ref === ref);
    const kind = control && buttonKind(control);
    // A shop can keep a hidden button for each way to pay, or a second one for phones. The order goes out with the one that shows.
    if (!frame && control?.place === 'hidden') {
      const seen = controls.filter((each) => each.place !== 'hidden' && each.frame === undefined && isNamedButton(each) && buttonKind(each) === 'order');
      if (seen.length > 0) {
        throw new Error(`Refused checkout submit: ${ref} can't be seen on the page, so it was not pressed. The page shows ${seen.map((each) => `${each.ref} "${each.name}"`).join(', ')} for the order. Name that one.`);
      }
    }
    try {
      return { ...await actRefInternalImpl(this.getHost(), pageId, { ref, action: 'click' }, paymentActionToken, pinnedOrigin, press), ...(kind ? { kind } : {}) };
    } catch (err) {
      if (err instanceof PageHeldError || err instanceof UserHasBrowserError) press.mayBePressed = false;
      // The press itself can take the frame or the window away, and with it the answer to the press.
      if (press.mayBePressed && (frame || !this.pages.has(pageId))) return { ok: true, ref, action: 'click', ...(kind ? { kind } : {}) };
      const why = err instanceof Error ? err.message : String(err);
      throw press.mayBePressed || pinnedOrigin === undefined || /^Refused checkout submit:/i.test(why) ? err : new Error(`Refused checkout submit: ${why}`);
    }
  }

  /**
   * The box a shop shows in answer to the order button. For `mod-payments` only, like `observeCheckoutSnapshot`:
   * the wording is scrubbed, and shown although the page holds card data.
   */
  checkoutBox(pageId: string, sessionId: string): PageBox | undefined {
    this.assertPageOwnedBySession(pageId, sessionId);
    return openPageBoxImpl(this.getHost(), pageId, sessionId, { forCheckout: true });
  }

  /** Answers that box as part of the purchase the user approved. */
  async answerCheckoutBox(pageId: string, sessionId: string, accept: boolean): Promise<void> {
    this.assertPageOwnedBySession(pageId, sessionId);
    const paymentActionToken = {};
    markPaymentCheckoutAction(paymentActionToken);
    await answerPageBoxImpl(this.getHost(), pageId, { accept }, paymentActionToken);
  }

  /**
   * For `mod-payments` only: while the buyer's bank checks a purchase, its pages stay open whatever else is opened, and what
   * is typed or pressed on the page of the bank goes through `bankStep`. The user answers the bank in `chat`, so that one can
   * use the page as well when an agent of it buys. Without `check` that is over.
   */
  noteBankCheck(purchaseId: string, check?: BankCheckPages): void {
    if (check) this.bankChecks.set(purchaseId, check);
    else this.bankChecks.delete(purchaseId);
    this.views.banksAt(new Set([...this.bankChecks.values()].flatMap(({ pages }) => pages)));
  }

  private checksAt(pageId: string): readonly BankCheckPages[] {
    return [...this.bankChecks.values()].filter(({ askedOn }) => askedOn === pageId);
  }

  /** For `mod-payments` only: does what the bank asks for. Whether it may is looked at there. */
  async bankStep(pageId: string, sessionId: string, step: BankStep): Promise<BankStepResult> {
    this.assertPageOwnedBySession(pageId, sessionId);
    return bankStepImpl(this.getHost(), pageId, step);
  }

  private assertNotAtBank(pageId: string): void {
    if (this.checksAt(pageId).length === 0) return;
    throw new Error('The user\'s bank is checking a payment on this page, so nothing was done on it. Type and press there with payments_window_bank_check.');
  }

  /** Execute a ref-addressed DOM action with identity re-verification and form-submission safety checks. */
  async actRef(
    pageId: string,
    input: BrowserRefActionInput,
    stop?: AbortSignal,
  ): Promise<{ readonly ok: boolean; readonly ref?: string | undefined; readonly action: string; readonly control?: BrowserControlSnapshot | undefined } & ActionReport> {
    const { ref, action } = input;
    if (action === 'scroll') return this.withReport(pageId, stop, () => scrollImpl(this.getHost(stop), pageId, input));
    if (ref === undefined) throw new Error('Nothing was done: give the ref of the control, as browser_snapshot shows it. Only the page can be scrolled without one.');
    this.assertNotAtBank(pageId);
    return this.withReport(pageId, stop, () => actRefInternalImpl(this.getHost(stop), pageId, { ...input, ref, action }, undefined));
  }

  /**
   * Does something on a page, and adds what it brought up: new tabs and a box that waits for an answer. When it leads to
   * another page or to a file, it waits for a few seconds until that is there.
   */
  private async withReport<T extends object>(pageId: string, stop: AbortSignal | undefined, act: () => Promise<T>): Promise<T & ActionReport> {
    const chat = this.pages.get(pageId)?.sessionId ?? '';
    const requests = this.documentRequests.get(pageId);
    const since = performance.now();
    const result = await act();
    const until = performance.now() + MAX_FOLLOWS_MS;
    if (!this.openBox(pageId)) await requests?.orNext(untilDrawn(this.getHost(), pageId), since);
    const tabs = await this.takeOpenedTabs(pageId, stop);
    let isAnswered = true;
    try {
      isAnswered = await requests?.settled({ since, until, stop }) ?? true;
      await this.downloads.settled(chat, { since, until, stop });
    } catch { /* It was stopped. What comes still is told with the next step. */ }
    const notes: readonly string[] = [
      ...('notes' in result && Array.isArray(result.notes) ? result.notes : []),
      ...(isAnswered ? [] : [NOT_ANSWERED]),
      ...(this.pages.has(pageId) ? [] : [this.whyClosed(pageId, chat || undefined) ?? 'The page is closed now.']),
    ];
    const box = this.openBox(pageId);
    return { ...result, ...tabs, ...(box ? { box } : {}), ...(notes.length > 0 ? { notes } : {}) };
  }

  /** The message or question box that is open on a page. Until it is answered nothing else on the page works. */
  openBox(pageId: string, readerSessionId?: string): PageBox | undefined {
    return openPageBoxImpl(this.getHost(), pageId, readerSessionId);
  }

  async answerBox(
    pageId: string,
    answer: { readonly accept: boolean; readonly text?: string | undefined },
    stop?: AbortSignal,
  ): Promise<ActionReport> {
    this.assertNotAtBank(pageId);
    return this.withReport(pageId, stop, async () => {
      await answerPageBoxImpl(this.getHost(stop), pageId, answer);
      return {};
    });
  }

  /**
   * To be awaited before a step on a page. When that has asked for another one in its place, it can only be read and used
   * again once the site has answered. False when that says nothing for a minute, and the next step can wait for it again.
   */
  async untilAnswered(pageId: string, { signal, onProgress }: StepCalls): Promise<boolean> {
    const requests = this.documentRequests.get(pageId);
    let isAnswered = true;
    if (requests?.isHeldBack) {
      onProgress?.('Waits for the site to answer', Date.now());
      isAnswered = await requests.settled({ until: performance.now() + SILENCE_MS, stop: signal }, true);
      onProgress?.('');
    }
    if (isAnswered) await withinLimit(this.latePages.get(pageId) ?? Promise.resolve(), signal);
    return isAnswered;
  }

  /** The page shows nothing yet, or no more, as the site has not answered with the next one. */
  isUnanswered(pageId: string): boolean {
    return this.documentRequests.get(pageId)?.isHeldBack ?? false;
  }

  /** The tabs this page opened since the last call. Each is a page of the same session, with the same checks. */
  async takeOpenedTabs(pageId: string, stop?: AbortSignal): Promise<OpenedTabsReport> {
    return this.openedTabs.get(pageId)?.take((id) => this.pages.has(id), stop) ?? {};
  }

  /** What the agent is told of the page besides its content, as sentences. */
  notesOf(pageId: string, readerSessionId?: string): readonly string[] {
    return describeBlockedConnections(this.getHost(), pageId, readerSessionId);
  }

  private requireCdp(pageId: string): { page: BrowserPageSession; cdp: CdpSessionClient } {
    const page = this.pages.get(pageId);
    if (!page) throw new Error(`Unknown browser page: ${pageId}`);
    const cdp = this.cdpClients.get(pageId);
    if (!cdp) {
      throw new Error(`Page ${pageId} was read without a browser, so nothing on it can be clicked or typed into. ${this.whyNoBrowser(pageId)}`);
    }
    return { page, cdp };
  }

  async click(
    pageId: string,
    selector: string,
    stop?: AbortSignal,
  ): Promise<{ readonly ok: boolean; readonly selector: string } & ActionReport> {
    this.assertNotAtBank(pageId);
    return this.withReport(pageId, stop, () => clickInternalImpl(this.getHost(stop), pageId, selector));
  }

  async type(pageId: string, selector: string, text: string, stop?: AbortSignal): Promise<{ readonly ok: boolean; readonly selector: string } & ActionReport> {
    this.assertNotAtBank(pageId);
    return this.withReport(pageId, stop, () => typeImpl(this.getHost(stop), pageId, selector, text));
  }

  async fillSecretBatch(
    pageId: string,
    entries: readonly SecretFillTarget[],
    sessionIdOrOpts?: string | {
      readonly sessionId?: string | undefined;
      readonly secretFieldNames?: readonly string[] | undefined;
      readonly verifyPaymentFields?: boolean | undefined;
      readonly expectedOrigin?: string | undefined;
    },
  ): Promise<SecretFillBatchResult> {
    return fillSecretBatchImpl(this.getHost(), pageId, entries, sessionIdOrOpts);
  }

  /** The names of what the user has saved, for `typed`. */
  savedNames(): readonly string[] {
    return this.savedTexts?.names() ?? [];
  }

  /** What is to be typed: the text itself, or what the user has saved under a name. */
  async typed({ text, saved }: { readonly text?: string | undefined; readonly saved?: string | undefined }, stop?: AbortSignal): Promise<string | undefined> {
    if (saved === undefined) return text;
    if (!this.savedTexts) throw new SignInNeededError(notEntered(saved));
    return withinLimit(this.savedTexts.find(saved), stop);
  }

  async screenshot(pageId: string, readerSessionId?: string): Promise<{ readonly mimeType: string; readonly dataBase64: string }> {
    return screenshotImpl(this.getHost(), pageId, readerSessionId);
  }

  async evaluate(pageId: string, expression: string, readerSessionId?: string, stop?: AbortSignal): Promise<{ readonly value: unknown }> {
    this.assertNotAtBank(pageId);
    return evaluateImpl(this.getHost(), pageId, expression, readerSessionId, stop);
  }

  async cookies(pageId: string, readerSessionId?: string): Promise<{ readonly cookies: Array<{ readonly name: string; readonly domain: string; readonly path: string; readonly secure: boolean }> }> {
    return cookiesImpl(this.getHost(), pageId, readerSessionId);
  }

  snapshot(pageId: string, readerSessionId?: string): BrowserPageSession {
    return snapshotImpl(this.getHost(), pageId, readerSessionId);
  }

  discoverHistoryProfiles(homeDir?: string, platform?: NodeJS.Platform): BrowserProfile[] {
    return findBrowserProfiles(homeDir, platform);
  }

  async readHistory(profileId: string, request?: HistoryRequest): Promise<HistoryAnswer> {
    return readHistoryImpl(this.getHost(), this.historyFolder, profileId, request);
  }

  /** The open pages, without their texts. */
  list(sessionId?: string): Omit<BrowserPageSession, 'textExcerpt'>[] {
    const normalizedSessionId = sessionId?.trim() || undefined;
    const pages = normalizedSessionId !== undefined
      ? [...this.pages.values()].filter((p) => p.sessionId === normalizedSessionId)
      : [...this.pages.values()];
    return pages.map((p) => {
      const safeUrl = this.scrubForPage(p.url, p.pageId, p.sessionId);
      const safeTitle = this.scrubForPage(p.title, p.pageId, p.sessionId);
      if (normalizedSessionId) {
        this.recordUntrustedRead(p, normalizedSessionId, p.url, `${safeTitle}\n${safeUrl}`);
      }
      const { textExcerpt: _text, ...page } = p;
      return { ...page, url: safeUrl, title: safeTitle };
    });
  }

  close(pageId: string, callerSessionId?: string): boolean {
    return closePageImpl(this.getHost(), pageId, callerSessionId);
  }

  closePagesForSession(sessionId: string): number {
    for (const [pageId, page] of this.closedPages) if (page.sessionId === sessionId) this.closedPages.delete(pageId);
    this.views.forgetChat(sessionId);
    // What the user has opened for no chat stays open when the chat that has used it goes.
    for (const [pageId, { isOfNone }] of this.usersPages) {
      const page = this.pages.get(pageId);
      if (isOfNone && page?.sessionId === sessionId) this.moveTo(page, undefined);
    }
    const closed = closePagesForSessionImpl(this.getHost(), sessionId);
    this.downloads.forget(sessionId);
    return closed;
  }

  async clear(): Promise<void> {
    this.closedPages.clear();
    this.views.forgetChats();
    const cleared = clearPagesImpl(this.getHost());
    this.views.clear();
    this.downloads.clear();
    return cleared;
  }
}
