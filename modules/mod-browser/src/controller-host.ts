import type { JudgmentPort } from '@goodvibes/judgment';
import type { DnsLookupFn, ResolvedDestination } from '@goodvibes/sandbox';
import type { CdpSessionClient } from './cdp-client.ts';
import type { ManagedChromiumManager } from './chromium-launcher.ts';
import type { DocumentRequests } from './document-requests.ts';
import type { FrameTreeNode } from './frames.ts';
import type { OpenedTabs } from './opened-tabs.ts';
import type { PageDownloads } from './page-downloads.ts';
import type { PageTrail } from './page-referrer.ts';
import type { CardDataHider, CardFieldGuard, SecretFillBatchResult, SecretFillTarget } from './secret-fill.ts';
import type { BrowserControlSnapshot, BrowserPageControlSnapshot } from './snapshot.ts';
import type { BrowserFetchLike, BrowserPageSession } from './url-guard.ts';

/** Where a control or a text sits: in a frame of the page's own process, in a frame with its own session, or both. */
export interface FrameAddress {
  readonly cdpSessionId?: string | undefined;
  readonly frameId?: string | undefined;
}

/** A frame of a page that has controls in it. */
export interface PlacedFrame {
  readonly address: FrameAddress;
  /** As the browser gives it, without the part after `#`. */
  readonly url: string;
  /** The frames around it, the nearest first and the page last. Missing when one of them isn't known. */
  readonly around?: readonly FrameAround[] | undefined;
}

export interface FrameAround {
  /** Its address, or where an empty page got its rights from. */
  readonly url: string;
  readonly frameId: string;
  readonly cdpSessionId?: string | undefined;
  /** The ID of the frame in it that this is around of. */
  readonly holds: string;
}

export interface PageReading {
  readonly stop?: AbortSignal | undefined;
  /** The page has answered, and the reading begins. */
  readonly onBegin?: (() => void) | undefined;
}

/** What a control was called when the reader was last told. */
export interface KnownName {
  readonly name: string;
  /** The reader was told that it had changed. From then on numbers in it may change, as in a countdown. */
  readonly hasChanged?: boolean | undefined;
}

/** A frame, worker or tab that Chromium attached to a page's session. */
export interface AttachedChildTarget {
  readonly targetId?: string | undefined;
  readonly type?: string | undefined;
  readonly url?: string | undefined;
  /** Its guards are in place and it runs. */
  readonly ready?: boolean | undefined;
}

export interface CdpTargetEntry {
  readonly targetId?: string | undefined;
  readonly cdpBaseUrl: string;
  readonly childTargetIds?: Set<string> | undefined;
  readonly childSessions?: ReadonlyMap<string, AttachedChildTarget> | undefined;
  readonly isBrowserSession?: boolean | undefined;
  readonly ownerToken: string;
}

export interface BrowserControllerHost {
  readonly controllerGuardTag: string;
  readonly pages: Map<string, BrowserPageSession>;
  readonly cdpClients: Map<string, CdpSessionClient>;
  readonly cdpTargetIds: Map<string, CdpTargetEntry>;
  readonly ownPrimaryTargetIds: Set<string>;
  readonly ownPrimaryTargetClaimCallbacks: Set<(targetId: string) => void>;
  readonly childTargetOwners: Map<string, Set<string>>;
  readonly cdpSupportsFrameTree: WeakSet<CdpSessionClient>;
  readonly pageCleanupCallbacks: Map<string, () => Promise<void>>;
  readonly pendingCloseCleanups: Set<Promise<void>>;
  readonly internalControlSelectors: Map<string, Map<string, string>>;
  /** For each page, the frame of every control that is not in the page's own documents. */
  readonly controlFrames: Map<string, Map<string, PlacedFrame>>;
  /** For each page, the ref of every control in the last snapshot with what it was called, and the highest number given so far. */
  readonly controlRefs: Map<string, { readonly last: number; readonly refs: ReadonlyMap<string, string>; readonly names: Map<string, KnownName> }>;
  /** For each page, what the decision model has said that the text fields in it are for. */
  readonly fieldKinds: Map<string, ReadonlyMap<string, string>>;
  /** For each page with the card in a frame, what that frame was marked with when the card was typed into it. */
  readonly cardMarks: Map<string, string>;
  /** For each page in the browser, how it was reached. */
  readonly pageTrails: Map<string, PageTrail>;
  /** The whole text of the pages that were read without a browser. */
  readonly pageTexts: Map<string, string>;
  /** For each page, the tabs it opened that have not been reported yet. */
  readonly openedTabs: Map<string, OpenedTabs>;
  /** For each page, the live connections (WebSockets) it may not have, by address, with the reason. */
  readonly blockedConnections: Map<string, ReadonlyMap<string, string>>;
  /** For each page in the browser, what it has asked a site for and has no answer to yet. */
  readonly documentRequests: Map<string, DocumentRequests>;
  /** For each page in the browser, its frames, by which the browser says where a download began. */
  readonly pageFrames: Map<string, ReadonlySet<string>>;
  readonly downloads: PageDownloads;
  readonly inFlightCdpOpens: Set<CdpSessionClient>;
  readonly rebindingBlockedHosts: Set<string>;
  /** Browsers of the person, by their address, in which a page's script has reached this computer or the private network. */
  readonly openedInward: Set<string>;
  readonly controlSnapshots: Map<string, BrowserPageControlSnapshot>;
  readonly secretFilledPages: Set<string>;
  readonly secretFilledSelectorsByPage: Map<string, Set<string>>;
  readonly secretContainmentEpochByPage: Map<string, number>;
  readonly armedSessionsByPage: Map<string, Set<string>>;
  readonly guard: CardFieldGuard;
  readonly chromiumManager: ManagedChromiumManager;
  readonly fetchImpl: BrowserFetchLike;
  readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  /** The Stop of the call that this does something on a page for. No step of it begins after the Stop, and none is waited for. */
  readonly stop?: AbortSignal | undefined;

  /** To be awaited right before anything is done on a page: see `BrowserViews.untilAgents`. */
  untilAgents(isAnswer?: boolean): Promise<boolean>;
  getClearGen(): number;
  incrementClearGen(): number;
  incrementSecretContainmentEpochSeq(): number;

  resolveLiveUrlWithUserinfoMarker(
    rawHref: string,
    pageId: string,
    sessionId?: string,
  ): Promise<{ readonly safe: URL; readonly cleanUrl: string; readonly markedUrl: string }>;
  recordBrowserExposure(sessionId: string, origin: string, text?: string): void;
  sanitizeUrlForTaint(url: URL, sessionId?: string): string;
  resolveInternalSelector(pageId: string, ctrl: BrowserControlSnapshot): string;
  resolvePossiblyRedactedSelector(pageId: string, selector: string): string;
  getAuthoritativeFrameInfo(
    cdp: CdpSessionClient,
    cdpSessionId?: string,
  ): Promise<{
    readonly frameId?: string | undefined;
    readonly url?: string | undefined;
    readonly securityOrigin?: string | undefined;
    readonly frameTree?: FrameTreeNode | undefined;
    readonly hasFrameTree: boolean;
  }>;
  evaluateInIsolatedWorld(
    cdp: CdpSessionClient,
    expression: string,
    options?: FrameAddress & {
      readonly knownFrameId?: string | undefined;
      /**
       * This is something a person would do, such as a click: Chromium then lets it open a new tab. It answers `ok`
       * when it opened a box, which holds back its own answer.
       */
      readonly action?: boolean | undefined;
      /** This changes something on the page, what has the focus there or what it shows, as an action always does. While the user has the browser it waits. */
      readonly isStep?: boolean | undefined;
      /** The page has to hear of it, as of something that is typed, so it waits while Chromium holds the page still. An action always does. */
      readonly isHeard?: boolean | undefined;
      /** The script gives a promise, and what comes of that is the answer. */
      readonly isAwaited?: boolean | undefined;
      /** This reads a page of any size, and takes as long as that takes once the page answers at all. */
      readonly reading?: PageReading | undefined;
    },
  ): Promise<{
    readonly evalRes: Record<string, unknown>;
    readonly frameUrl?: string | undefined;
    readonly frameId?: string | undefined;
    readonly isolated: boolean;
  }>;
  getLivePageUrl(pageId: string): Promise<string | undefined>;
  getOrInitSecretContainmentEpoch(pageId: string): number;
  bumpSecretContainmentEpoch(pageId: string): number;
  pruneClosedEpochTombstones(): void;
  assertPageLiveAndUncontained(
    pageId: string,
    cdp: CdpSessionClient,
    startEpoch: number,
    secretErrorMsg: string,
  ): BrowserPageSession;
  withSecretFillLock<T>(pageId: string, fn: () => Promise<T>): Promise<T>;
  effectiveCdpBaseUrl(): string | undefined;
  startBrowserIfNeeded(): Promise<void>;
  hasActiveSecretContainment(pageId: string): boolean;
  resolveSnapshotSessionId(pageId: string, pageSessionId?: string): string | undefined;
  scrubForPage(text: string, pageId: string, sessionId?: string): string;
  /** For many texts at once, or a long one. */
  hiderForPage(pageId: string, sessionId?: string): CardDataHider;
  resolveSafeDestination(rawUrl: string, stop?: AbortSignal): Promise<ResolvedDestination>;
  resolveSafeUrl(rawUrl: string): Promise<URL>;
  cdpServiceFetch(
    rawBaseUrl: string,
    path: string,
    init: { readonly method: 'GET' | 'PUT'; readonly timeoutMs: number },
  ): Promise<{ readonly resp: Response; readonly resolvedBase: string }>;
  registerChildTargetOwner(ownerToken: string, childTargetId: string): void;
  releaseSingleChildTargetOwner(ownerToken: string, childTargetId: string): boolean;
  releaseAllChildTargetOwners(
    ownerToken: string | undefined,
    childTargetIds: ReadonlySet<string> | undefined,
    excludePrimaryTargetId?: string,
  ): string[];
  storePage(page: BrowserPageSession): void;
  /** Closes a page, and tells `why` in a sentence when it is used after that. */
  closeBecause(pageId: string, why: string): void;
  /** The site of this page has not answered yet. `untilKnown` ends once it is known what became of it. */
  comesLate(pageId: string, untilKnown: Promise<void>): void;
  /** Something is new about a page that the windows onto it show beside it. */
  pageNoted(pageId: string): void;
  /** A page is closed. `openedBy` is the page that had opened its tab. */
  pageClosed(page: BrowserPageSession, openedBy: string | undefined): void;
  /** The user has the browser of this chat. */
  isTakenOver(chat: string): boolean;
  /** The browser is the service's own and runs without a window that a person could see. */
  hasOwnWindows(): boolean;
  /** How many pixels a picture has for each pixel of the page. More than one while the user looks at it on a sharp screen. */
  densityOf(pageId: string): number;
  recordUntrustedRead(
    page: BrowserPageSession,
    readerSessionId: string | undefined,
    rawUrl: string,
    taintText?: string,
  ): void;
  assertPageOwnedBySession(pageId: string, callerSessionId?: string): void;
  requireCdp(pageId: string): { page: BrowserPageSession; cdp: CdpSessionClient };
  snapshotControls(pageId: string, readerSessionId?: string): Promise<BrowserPageControlSnapshot>;
  fillSecretBatch(
    pageId: string,
    entries: readonly SecretFillTarget[],
    sessionIdOrOpts?: string | {
      readonly sessionId?: string | undefined;
      readonly secretFieldNames?: readonly string[] | undefined;
      readonly verifyPaymentFields?: boolean | undefined;
      readonly expectedOrigin?: string | undefined;
    },
  ): Promise<SecretFillBatchResult>;
}
