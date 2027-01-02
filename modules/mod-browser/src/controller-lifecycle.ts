import { randomUUID } from 'node:crypto';
import { firstChars, unrefTimer } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import {
  BlockedAddressError,
  isRestrictedHost,
  onlyToTheInternet,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  requestUntilSilent,
  SILENCE_MS,
  withinLimit,
} from '@goodvibes/sandbox';
import { readWebPage } from '@goodvibes/tools-core';
import { CdpSessionClient, isMethodMissing } from './cdp-client.ts';
import { KEPT_TEXT_CHARS } from './controller-actions.ts';
import type { AttachedChildTarget, BrowserControllerHost } from './controller-host.ts';
import { DocumentRequests } from './document-requests.ts';
import { watchLiveConnections } from './live-connections.ts';
import { newDocumentScript } from './new-document-script.ts';
import { MAX_FOLLOWS_MS, OpenedTabs } from './opened-tabs.ts';
import { PageBoxOpenError } from './page-dialog.ts';
import { FileInsteadError } from './page-downloads.ts';
import { PageTrail } from './page-referrer.ts';
import { OWN_WINDOW } from './page-windows.ts';
import { pdfAsDownload } from './pdf-downloads.ts';
import { answeredEmpty, isEmptyAnswer, NothingToShowError, whyUnreached } from './unreached-page.ts';
import {
  evaluateCdpInterceptedRequest,
  MAX_REDIRECTS,
  type BrowserPageSession,
} from './url-guard.ts';

/** What is read of a page when it opens. */
interface PageDocument {
  readonly title?: string;
  /** The beginning of its text. */
  readonly text?: string;
  readonly textLength?: number;
  readonly href?: string;
  readonly loading?: boolean;
}

/** No page was opened in the browser. */
interface NotOpened {
  /** Why the browser could not load it, in a sentence. Missing when there is no browser, or it did not do its part. */
  readonly whyNot?: string | undefined;
}

class NotLoadedError extends Error {
  constructor(said: string, readonly why: string | undefined) {
    super(`CDP Page.navigate failed: ${said}`);
    this.name = 'NotLoadedError';
  }
}

/** What a site answers, or nothing when it says nothing for a minute. */
async function unlessSilent<T>(answer: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const isSilent = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), SILENCE_MS);
    unrefTimer(timer);
  });
  try {
    return await Promise.race([answer, isSilent]);
  } finally {
    clearTimeout(timer);
  }
}

/** For a page that is open while its site has not answered: closes it when a file or nothing comes, as no page is opened for that otherwise. */
async function closeUnlessShown(
  host: BrowserControllerHost, pageId: string, targetId: string | undefined, shown: Promise<Record<string, unknown>>, requests: DocumentRequests,
): Promise<void> {
  const { isDownload, errorText } = await shown;
  const end = { ...requests.endOf(), error: typeof errorText === 'string' ? errorText : undefined };
  if (isDownload === true) {
    if (targetId) await host.downloads.begunIn(targetId, performance.now() + MAX_FOLLOWS_MS);
    host.closeBecause(pageId, `There is a file at this address, not a page, so the page ${pageId} was closed.`);
  } else if (isEmptyAnswer(end)) host.closeBecause(pageId, `${answeredEmpty(end.status)}, so the page ${pageId} was closed.`);
}

/**
 * In GoodVibes' own browser everything goes through its proxy, which looks at the address of each request and at where that
 * leads. These kinds are looked at here as well. What scripts ask for is left to the proxy: the browser puts all that is sent
 * into what it tells here, and with a large file it would stand still for that, or lose the connection.
 *
 * A browser of the person's own doesn't go through that proxy. There Chrome itself keeps the scripts of a page from the
 * internet away from its computer and the private network, unless the person has allowed the site that. One that lets them
 * through all the same is found out by where an answer came from, and every request is looked at in it from then on.
 */
const CHECKED_HERE = ['Document', 'Stylesheet', 'Image', 'Media', 'Font', 'Script', 'Ping', 'CSPViolationReport', 'Other'];
/** The first version of Chrome that does this. */
const CHROME_KEEPS_PAGES_OUT_SINCE = 142;

/**
 * `openTabId` is a tab that a page has opened and that already shows `safeUrl`: it becomes a page instead of a new tab.
 * `trail` has what is known by then of how it was reached.
 */
export async function tryOpenViaCdpImpl(
  host: BrowserControllerHost,
  safeUrl: URL, sessionId?: string, openTabId?: string, stop?: AbortSignal, trail = new PageTrail()): Promise<BrowserPageSession | NotOpened> {
    const cdpBaseUrl = host.effectiveCdpBaseUrl();
    if (!cdpBaseUrl) return {};
    const openGen = host.getClearGen();
    const ownerToken = randomUUID();
    let cdp: CdpSessionClient | null = null;
    let targetId: string | undefined;
    let primarySessionId: string | undefined;
    let primaryBrowserContextId: string | undefined;
    let isBrowserSession = false;
    let resolvedCdpBase: string | undefined;
    let assignedPageId: string | null = null;
    let fatalSecurityError: Error | null = null;
    let blockedRequestReason: string | null = null;
    /** The chat that the page belongs to now. A page of none can become one of a chat later. */
    const chatNow = (): string | undefined => (assignedPageId === null ? undefined : host.pages.get(assignedPageId)?.sessionId) ?? sessionId;
    let unregisterPrimaryClaimCb: (() => void) | null = null;
    const claimPrimaryTarget = (id: string): void => {
      host.ownPrimaryTargetIds.add(id);
      for (const cb of [...host.ownPrimaryTargetClaimCallbacks]) {
        try { cb(id); } catch { /* ignore */ }
      }
    };
    const preExistingTargetIds = new Set<string>();
    const childTargetIds = new Set<string>();
    const childTargetsBySessionId = new Map<string, AttachedChildTarget>();
    const networkGuardScript = newDocumentScript(host.controllerGuardTag);
    const closeRemoteTargetsBestEffort = (): void => {
      unregisterPrimaryClaimCb?.();
      unregisterPrimaryClaimCb = null;
      if (targetId) {
        host.ownPrimaryTargetIds.delete(targetId);
      }
      const ownedChildrenToClose = host.releaseAllChildTargetOwners(ownerToken, childTargetIds, targetId);
      childTargetIds.clear();
      if (!resolvedCdpBase) return;
      for (const childId of ownedChildrenToClose) {
        void host.cdpServiceFetch(resolvedCdpBase, `/json/close/${encodeURIComponent(childId)}`, {
          method: 'GET',
          timeoutMs: 2_000,
        }).then((r) => r.resp.body?.cancel().catch(() => {})).catch(() => {});
      }
      if (targetId) {
        void host.cdpServiceFetch(resolvedCdpBase, `/json/close/${encodeURIComponent(targetId)}`, {
          method: 'GET',
          timeoutMs: 2_000,
        }).then((r) => r.resp.body?.cancel().catch(() => {})).catch(() => {});
      }
    };
    const validateSameOriginCdpWsUrl = (rawWsUrl: string, expectedOrigin: URL): string => {
      const wsParsed = new URL(rawWsUrl);
      if (wsParsed.protocol !== 'ws:' && wsParsed.protocol !== 'wss:') {
        throw new Error(`Blocked non-WebSocket CDP debugger URL scheme: ${wsParsed.protocol}`);
      }
      if (wsParsed.username || wsParsed.password) {
        throw new Error('Blocked CDP debugger URL containing embedded credentials');
      }
      if (
        wsParsed.hostname.toLowerCase() !== expectedOrigin.hostname.toLowerCase()
        || (wsParsed.port || (wsParsed.protocol === 'wss:' ? '443' : '80')) !== (expectedOrigin.port || (expectedOrigin.protocol === 'https:' ? '443' : '80'))
      ) {
        throw new Error(`Blocked cross-origin CDP debugger WebSocket host: ${wsParsed.host}`);
      }
      return wsParsed.toString();
    };
    const createCdpClient = (wsUrl: string): CdpSessionClient =>
      new CdpSessionClient(wsUrl, {
        onUnexpectedClose: () => {
          // If the DevTools WebSocket disconnects unexpectedly, Chromium drops all session-scoped
          // Fetch/Target/Network/script guards. Immediately close the page & terminate the remote tab.
          if (assignedPageId) {
            closePageImpl(host, assignedPageId);
          } else {
            closeRemoteTargetsBestEffort();
          }
        },
      });
    try {
      // 1. Prefer a BROWSER-LEVEL CDP session (`/devtools/browser/...`) so that
      //    `Target.setAutoAttach({ waitForDebuggerOnStart: true, flatten: true })` contains EVERY popup,
      //    `target="_blank"` tab (including `noopener`), OOPIF, and worker before any request fires.
      let browserWsUrl: string | undefined;
      const managedEndpoints = host.chromiumManager.getInternalEndpoints();
      const activePinningProxyPort = managedEndpoints?.cdpBaseUrl === cdpBaseUrl
        ? managedEndpoints.pinningProxyPort
        : undefined;
      let keepsPagesOut = false;
      if (managedEndpoints?.cdpBaseUrl === cdpBaseUrl && managedEndpoints.wsEndpoint) {
        resolvedCdpBase = cdpBaseUrl;
        const expectedOrigin = new URL(resolvedCdpBase);
        browserWsUrl = validateSameOriginCdpWsUrl(managedEndpoints.wsEndpoint, expectedOrigin);
      } else {
        try {
          const verFetch = await host.cdpServiceFetch(cdpBaseUrl, '/json/version', { method: 'GET', timeoutMs: 3_000 });
          resolvedCdpBase = verFetch.resolvedBase;
          const expectedOrigin = new URL(resolvedCdpBase);
          if (verFetch.resp.ok) {
            const verInfo = (await readBoundedJsonStrict(verFetch.resp, 64 * 1024, 'The browser')) as {
              webSocketDebuggerUrl?: string;
              Browser?: string;
            };
            const version = Number(/^(?:Headless)?Chrome\/(\d+)/.exec(String(verInfo.Browser))?.[1]);
            keepsPagesOut = version >= CHROME_KEEPS_PAGES_OUT_SINCE && !host.openedInward.has(cdpBaseUrl);
            if (verInfo.webSocketDebuggerUrl) {
              browserWsUrl = validateSameOriginCdpWsUrl(verInfo.webSocketDebuggerUrl, expectedOrigin);
            }
          } else {
            await verFetch.resp.body?.cancel().catch(() => {});
          }
        } catch (err) {
          if (
            err instanceof Error
            && (
              err.message.includes('Blocked cross-origin CDP')
              || err.message.includes('Blocked non-WebSocket CDP')
              || err.message.includes('Blocked CDP debugger URL')
              || err.message.includes('Unexpected redirect from CDP')
            )
          ) {
            throw err;
          }
          // Fall through to page-level /json/new for page-only CDP mocks
        }
      }

      if (browserWsUrl) {
        const candidateBrowserCdp = createCdpClient(browserWsUrl);
        host.inFlightCdpOpens.add(candidateBrowserCdp);
        try {
          await Promise.all([
            candidateBrowserCdp.connect(),
            host.downloads.follow(browserWsUrl, managedEndpoints?.cdpBaseUrl === cdpBaseUrl),
          ]);
          // Snapshot pre-existing targets BEFORE creating ours so external browser user tabs are never touched,
          // while ANY newly spawned non-primary tab (including rel="noopener" popups) is contained fail-closed.
          const existingTargetsRes = await candidateBrowserCdp.sendRoot('Target.getTargets', {}).catch(() => null);
          const existingInfos = Array.isArray(existingTargetsRes?.['targetInfos'])
            ? (existingTargetsRes['targetInfos'] as Array<{ targetId?: unknown }>)
            : [];
          for (const info of existingInfos) {
            if (typeof info?.targetId === 'string' && info.targetId) {
              preExistingTargetIds.add(info.targetId);
            }
          }
          const created = openTabId !== undefined
            ? { targetId: openTabId }
            : await candidateBrowserCdp.sendRoot('Target.createTarget', { url: 'about:blank', ...(host.hasOwnWindows() ? { newWindow: true, ...OWN_WINDOW } : {}) });
          const createdTargetId = typeof created['targetId'] === 'string' && created['targetId']
            ? created['targetId']
            : undefined;
          if (createdTargetId) {
            targetId = createdTargetId;
            preExistingTargetIds.delete(createdTargetId);
            // The page that opened a tab guards it until this page's own guards are on it (see below).
            if (openTabId === undefined) claimPrimaryTarget(createdTargetId);
            const targetInfoRes = await candidateBrowserCdp
              .sendRoot('Target.getTargetInfo', { targetId: createdTargetId })
              .catch(() => null);
            const primaryInfo = targetInfoRes?.['targetInfo'] as { browserContextId?: unknown } | undefined;
            if (typeof primaryInfo?.browserContextId === 'string' && primaryInfo.browserContextId) {
              primaryBrowserContextId = primaryInfo.browserContextId;
            }
            const attached = await candidateBrowserCdp.sendRoot('Target.attachToTarget', {
              targetId: createdTargetId,
              flatten: true,
            });
            const attachedSessionId = typeof attached['sessionId'] === 'string' && attached['sessionId']
              ? attached['sessionId']
              : undefined;
            if (attachedSessionId) {
              primarySessionId = attachedSessionId;
              candidateBrowserCdp.setDefaultSessionId(attachedSessionId);
              cdp = candidateBrowserCdp;
              isBrowserSession = true;
            } else {
              await candidateBrowserCdp.sendRoot('Target.closeTarget', { targetId: createdTargetId }).catch(() => {});
              host.ownPrimaryTargetIds.delete(createdTargetId);
              targetId = undefined;
              host.inFlightCdpOpens.delete(candidateBrowserCdp);
              candidateBrowserCdp.close();
            }
          } else {
            host.inFlightCdpOpens.delete(candidateBrowserCdp);
            candidateBrowserCdp.close();
          }
        } catch {
          if (targetId) {
            await candidateBrowserCdp.sendRoot('Target.closeTarget', { targetId }).catch(() => {});
            host.ownPrimaryTargetIds.delete(targetId);
            targetId = undefined;
          }
          host.inFlightCdpOpens.delete(candidateBrowserCdp);
          candidateBrowserCdp.close();
        }
      }

      // 2. Fallback to page-level `/json/new?about%3Ablank` only when the endpoint does not expose
      //    a usable `/devtools/browser/...` WebSocket (e.g. legacy page-only CDP mocks).
      if (!cdp) {
        if (openTabId !== undefined) return {};
        const cdpOpen = await host.cdpServiceFetch(cdpBaseUrl, '/json/new?about%3Ablank', { method: 'PUT', timeoutMs: 5_000 });
        resolvedCdpBase = cdpOpen.resolvedBase;
        const expectedOrigin = new URL(resolvedCdpBase);
        const targetResp = cdpOpen.resp;
        if (!targetResp.ok) {
          await targetResp.body?.cancel().catch(() => {});
          return {};
        }
        const target = (await readBoundedJsonStrict(targetResp, 64 * 1024, 'The browser')) as { id?: string; webSocketDebuggerUrl?: string };
        if (!target.webSocketDebuggerUrl) return {};
        targetId = target.id;
        if (targetId) host.ownPrimaryTargetIds.add(targetId);
        if (openGen !== host.getClearGen()) {
          throw new Error('Browser controller cleared while opening CDP page');
        }
        const pageWsUrl = validateSameOriginCdpWsUrl(target.webSocketDebuggerUrl, expectedOrigin);
        cdp = createCdpClient(pageWsUrl);
        host.inFlightCdpOpens.add(cdp);
      }

      if (openGen !== host.getClearGen()) {
        throw new Error('Browser controller cleared while opening CDP page');
      }
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      if (openGen !== host.getClearGen()) {
        throw new Error('Browser controller cleared while opening CDP page');
      }

      // Network-layer SSRF / cloud-metadata / DNS-rebinding / OOPIF / popup / WebSocket / WebTransport / WebRTC guard
      const activeCdp = cdp;
      trail.follow(activeCdp, primarySessionId);
      const remotePeerByNetworkId = new Map<string, { readonly ip: string; readonly port?: number | undefined }>();
      const pausedResponseByNetworkId = new Map<string, { readonly requestId: string; readonly cdpSessionId?: string | undefined }>();
      const ownedFrameIds = new Set<string>();
      const ownedOrigins = new Set<string>([safeUrl.origin]);
      if (targetId) {
        ownedFrameIds.add(targetId);
        host.downloads.belongs(targetId, sessionId ?? '');
      }
      const rememberOwnedFrameId = (fid: string | undefined, isSure = true): void => {
        if (!fid) return;
        host.downloads.belongs(fid, chatNow() ?? '', isSure);
        if (ownedFrameIds.size >= 512) {
          const oldest = ownedFrameIds.values().next().value;
          if (oldest !== undefined && oldest !== targetId) ownedFrameIds.delete(oldest);
        }
        ownedFrameIds.add(fid);
      };
      const rememberOwnedOrigin = (rawOriginOrUrl: string | undefined): void => {
        if (!rawOriginOrUrl) return;
        try {
          const origin = new URL(rawOriginOrUrl).origin;
          if (!origin || origin === 'null') return;
          if (ownedOrigins.size >= 128) {
            const oldest = ownedOrigins.values().next().value;
            if (oldest !== undefined) ownedOrigins.delete(oldest);
          }
          ownedOrigins.add(origin);
        } catch { /* ignore */ }
      };
      const isOwnedUrlOrigin = (rawChildUrl: string | undefined): boolean => {
        if (!rawChildUrl) return false;
        try {
          const origin = new URL(rawChildUrl).origin;
          return Boolean(origin && origin !== 'null' && ownedOrigins.has(origin));
        } catch {
          return false;
        }
      };
      const collectFrameTreeIds = (node: unknown): void => {
        if (!node || typeof node !== 'object') return;
        const tree = node as { frame?: { id?: unknown; url?: unknown }; childFrames?: unknown[] };
        if (tree.frame && typeof tree.frame.id === 'string' && tree.frame.id) {
          rememberOwnedFrameId(tree.frame.id);
        }
        if (tree.frame && typeof tree.frame.url === 'string' && tree.frame.url) {
          rememberOwnedOrigin(tree.frame.url);
        }
        if (Array.isArray(tree.childFrames)) {
          for (const child of tree.childFrames) collectFrameTreeIds(child);
        }
      };
      const initFrameTree = await activeCdp.send('Page.getFrameTree', {}, primarySessionId).catch(() => null);
      if (initFrameTree && typeof initFrameTree === 'object') {
        const ft = initFrameTree['frameTree'] as { frame?: unknown } | undefined;
        if (ft && typeof ft === 'object' && ft.frame && typeof ft.frame === 'object') {
          host.cdpSupportsFrameTree.add(activeCdp);
        }
        collectFrameTreeIds(initFrameTree['frameTree']);
      }
      activeCdp.onEvent('Page.frameAttached', (params, cdpSessionId) => {
        const isOwnedSession = (!isBrowserSession && !cdpSessionId)
          || cdpSessionId === primarySessionId
          || Boolean(cdpSessionId && childTargetsBySessionId.has(cdpSessionId));
        if (!isOwnedSession) return;
        const fid = typeof params['frameId'] === 'string' ? params['frameId'] : undefined;
        rememberOwnedFrameId(fid);
      });
      activeCdp.onEvent('Page.frameNavigated', (params, cdpSessionId) => {
        const isOwnedSession = (!isBrowserSession && !cdpSessionId)
          || cdpSessionId === primarySessionId
          || Boolean(cdpSessionId && childTargetsBySessionId.has(cdpSessionId));
        if (!isOwnedSession) return;
        const frame = params['frame'] as { id?: unknown; url?: unknown } | undefined;
        if (frame && typeof frame.id === 'string') rememberOwnedFrameId(frame.id);
        if (frame && typeof frame.url === 'string') rememberOwnedOrigin(frame.url);
      });
      activeCdp.onEvent('Page.frameDetached', (params, cdpSessionId) => {
        const isOwnedSession = (!isBrowserSession && !cdpSessionId)
          || cdpSessionId === primarySessionId
          || Boolean(cdpSessionId && childTargetsBySessionId.has(cdpSessionId));
        if (!isOwnedSession) return;
        const fid = typeof params['frameId'] === 'string' ? params['frameId'] : undefined;
        if (fid && fid !== targetId) ownedFrameIds.delete(fid);
      });

      let serviceWorkerDomainEnabled = false;
      const serviceWorkerVersionIds = new Set<string>();
      const serviceWorkerScopeUrls = new Set<string>();

      const rememberRemotePeer = (key: string, peer: { readonly ip: string; readonly port?: number | undefined }): void => {
        if (remotePeerByNetworkId.size >= 512) {
          const oldest = remotePeerByNetworkId.keys().next().value;
          if (oldest !== undefined) remotePeerByNetworkId.delete(oldest);
        }
        remotePeerByNetworkId.set(key, peer);
      };
      const rememberPausedResponse = (key: string, entry: { readonly requestId: string; readonly cdpSessionId?: string | undefined }): void => {
        if (pausedResponseByNetworkId.size >= 512) {
          const oldest = pausedResponseByNetworkId.keys().next().value;
          if (oldest !== undefined) pausedResponseByNetworkId.delete(oldest);
        }
        pausedResponseByNetworkId.set(key, entry);
      };
      const normalizeRemoteIp = (rawIp: string): string => {
        const trimmed = rawIp.trim();
        return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
      };
      const isManagedPinningProxyPeer = (rawRemoteIp: string, rawRemotePort?: unknown): boolean => {
        if (activePinningProxyPort === undefined) return false;
        if (normalizeRemoteIp(rawRemoteIp) !== '127.0.0.1') return false;
        return typeof rawRemotePort === 'number' && Number.isInteger(rawRemotePort) && rawRemotePort === activePinningProxyPort;
      };
      const recordRebindingHostIfRestricted = (
        rawUrl: string,
        rawRemoteIp: string,
        rawRemotePort?: unknown,
      ): boolean => {
        const remoteIp = normalizeRemoteIp(rawRemoteIp);
        if (!remoteIp) return false;
        // Exempt ONLY our own managed Chromium loopback IP-pinning proxy (which already enforced
        // resolveSafePublicDestination on the real upstream destination IP), while preserving full
        // DNS-rebinding enforcement for direct connections and any other loopback IP or port.
        if (isManagedPinningProxyPeer(remoteIp, rawRemotePort)) return false;
        if (!isRestrictedHost(remoteIp)) return false;
        try {
          const hostname = new URL(rawUrl).hostname.toLowerCase();
          if (hostname) host.rebindingBlockedHosts.add(hostname);
        } catch { /* ignore */ }
        return true;
      };
      const validateCdpUrl = async (rawUrl: string): ReturnType<typeof evaluateCdpInterceptedRequest> => {
        try {
          const hostname = new URL(rawUrl).hostname.toLowerCase();
          if (hostname && host.rebindingBlockedHosts.has(hostname)) {
            return { allowed: false, isRefused: true, reason: `Blocked DNS-rebinding host: ${hostname}` };
          }
        } catch { /* handled by evaluateCdpInterceptedRequest */ }
        return evaluateCdpInterceptedRequest(rawUrl, (u) => host.resolveSafeUrl(u));
      };

      const ensureServiceWorkerDomain = async (): Promise<void> => {
        if (serviceWorkerDomainEnabled || activeCdp.isClosed()) return;
        serviceWorkerDomainEnabled = true;
        await activeCdp.send('ServiceWorker.enable', {}).catch(() => {
          serviceWorkerDomainEnabled = false;
        });
      };

      activeCdp.onEvent('ServiceWorker.workerRegistrationUpdated', (params) => {
        const regs = Array.isArray(params['registrations']) ? params['registrations'] : [];
        for (const reg of regs) {
          if (!reg || typeof reg !== 'object') continue;
          const r = reg as { scopeURL?: unknown; isDeleted?: unknown };
          if (typeof r.scopeURL === 'string' && r.scopeURL) {
            if (r.isDeleted === true) serviceWorkerScopeUrls.delete(r.scopeURL);
            else if (serviceWorkerScopeUrls.size < 256) serviceWorkerScopeUrls.add(r.scopeURL);
          }
        }
      });
      activeCdp.onEvent('ServiceWorker.workerVersionUpdated', (params) => {
        const versions = Array.isArray(params['versions']) ? params['versions'] : [];
        for (const ver of versions) {
          if (!ver || typeof ver !== 'object') continue;
          const v = ver as { versionId?: unknown; runningStatus?: unknown };
          if (typeof v.versionId === 'string' && v.versionId) {
            if (v.runningStatus === 'stopped') serviceWorkerVersionIds.delete(v.versionId);
            else if (serviceWorkerVersionIds.size < 256) serviceWorkerVersionIds.add(v.versionId);
          }
        }
      });

      const stopAndUnregisterServiceWorkers = async (childUrl?: string): Promise<void> => {
        if (activeCdp.isClosed()) return;
        await ensureServiceWorkerDomain();
        const scopes = new Set<string>(serviceWorkerScopeUrls);
        const origins = new Set<string>();
        for (const s of serviceWorkerScopeUrls) {
          try {
            origins.add(new URL(s).origin);
          } catch { /* ignore */ }
        }
        if (childUrl) {
          try {
            const u = new URL(childUrl);
            scopes.add(new URL('./', u).toString());
            scopes.add(`${u.origin}/`);
            origins.add(u.origin);
          } catch { /* ignore */ }
        }
        origins.add(safeUrl.origin);
        for (const versionId of [...serviceWorkerVersionIds]) {
          await activeCdp.send('ServiceWorker.stopWorker', { versionId }).catch(() => {});
        }
        await activeCdp.send('ServiceWorker.stopAllWorkers', {}).catch(() => {});
        for (const scopeURL of scopes) {
          await activeCdp.send('ServiceWorker.unregister', { scopeURL }).catch(() => {});
        }
        for (const origin of origins) {
          await activeCdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'service_workers' }).catch(() => {});
        }
      };

      const WORKER_TEARDOWN_EXPR = `(() => {
        try {
          if (typeof self !== "undefined" && self.registration && typeof self.registration.unregister === "function") {
            void self.registration.unregister();
          }
        } catch {}
        try {
          if (typeof self !== "undefined" && typeof self.close === "function") {
            self.close();
          }
        } catch {}
      })()`;

      const terminateChildTarget = async (
        childSessionId: string | undefined,
        childTargetId: string | undefined,
        childType: string | undefined,
        childUrl?: string,
      ): Promise<void> => {
        if (activeCdp.isClosed()) return;
        if (childType === 'iframe') {
          // Closing a frame's target closes the whole page around it. Empty the frame instead; one that was still
          // waiting to start is never resumed.
          if (childTargetId) {
            await activeCdp.send('Page.navigate', { url: 'about:blank', frameId: childTargetId }, primarySessionId).catch(() => {});
          }
          return;
        }
        const isDocTarget = !childType || childType === 'page';
        if (childTargetId) {
          await activeCdp.sendRoot('Target.closeTarget', { targetId: childTargetId }).catch(() => {});
        }
        if (childSessionId) {
          if (isDocTarget) {
            await activeCdp.send('Page.stopLoading', {}, childSessionId).catch(() => {});
            await activeCdp.send('Page.navigate', { url: 'about:blank' }, childSessionId).catch(() => {});
          } else {
            await activeCdp.send(
              'Runtime.evaluate',
              {
                expression: WORKER_TEARDOWN_EXPR,
                awaitPromise: false,
                returnByValue: true,
              },
              childSessionId,
            ).catch(() => {});
            if (childType === 'service_worker') {
              await stopAndUnregisterServiceWorkers(childUrl);
            }
          }
        } else if (childType === 'service_worker') {
          await stopAndUnregisterServiceWorkers(childUrl);
        }
      };

      const abortOffendingTargetForRebinding = (cdpSessionId: string | undefined, remoteIp: string, respUrl: string): void => {
        const cleanIp = normalizeRemoteIp(remoteIp);
        const childMeta = cdpSessionId ? childTargetsBySessionId.get(cdpSessionId) : undefined;
        if (!activeCdp.isClosed()) {
          if (cdpSessionId && childMeta) {
            void terminateChildTarget(cdpSessionId, childMeta.targetId, childMeta.type, childMeta.url ?? respUrl);
          } else if (cdpSessionId) {
            void activeCdp.send('Page.stopLoading', {}, cdpSessionId).catch(() => {});
            void activeCdp.send('Page.navigate', { url: 'about:blank' }, cdpSessionId).catch(() => {});
            void activeCdp.send(
              'Runtime.evaluate',
              { expression: WORKER_TEARDOWN_EXPR, awaitPromise: false, returnByValue: true },
              cdpSessionId,
            ).catch(() => {});
            void stopAndUnregisterServiceWorkers(respUrl);
          }
          void activeCdp.send('Page.stopLoading', {}).catch(() => {});
          void activeCdp.send('Page.navigate', { url: 'about:blank' }).catch(() => {});
        }
        if (assignedPageId) {
          closePageImpl(host, assignedPageId);
        } else {
          if (!fatalSecurityError) {
            fatalSecurityError = URL.canParse(respUrl) ? onlyToTheInternet(new URL(respUrl).hostname, cleanIp) : onlyToTheInternet(cleanIp);
          }
          activeCdp.close();
          closeRemoteTargetsBestEffort();
        }
      };

      activeCdp.onEvent('Network.responseReceived', (params, cdpSessionId) => {
        const netReqId = typeof params['requestId'] === 'string' ? params['requestId'] : '';
        const respObj = params['response'] as { remoteIPAddress?: unknown; remotePort?: unknown; url?: unknown } | undefined;
        const remoteIp = typeof respObj?.remoteIPAddress === 'string' ? respObj.remoteIPAddress.trim() : '';
        const remotePort = typeof respObj?.remotePort === 'number' ? respObj.remotePort : undefined;
        const respUrl = typeof respObj?.url === 'string' ? respObj.url : '';
        const netKey = `${cdpSessionId ?? ''}\0${netReqId}`;
        if (netReqId && remoteIp) {
          rememberRemotePeer(netKey, { ip: remoteIp, ...(remotePort !== undefined ? { port: remotePort } : {}) });
        }
        if (remoteIp && recordRebindingHostIfRestricted(respUrl, remoteIp, remotePort)) {
          if (keepsPagesOut) host.openedInward.add(cdpBaseUrl);
          // Under Chromium CDP event ordering, Network.responseReceived often arrives AFTER
          // Fetch.requestPaused (Response stage) / Fetch.continueResponse. Fail any paused response
          // AND immediately abort/close the offending page/target + poison rebindingBlockedHosts!
          const paused = netReqId ? pausedResponseByNetworkId.get(netKey) : undefined;
          if (paused && !activeCdp.isClosed()) {
            pausedResponseByNetworkId.delete(netKey);
            void activeCdp.send('Fetch.failRequest', { requestId: paused.requestId, errorReason: 'BlockedByClient' }, paused.cdpSessionId).catch(() => {});
          }
          abortOffendingTargetForRebinding(cdpSessionId, remoteIp, respUrl);
        }
      });
      activeCdp.onEvent('Network.loadingFinished', (params, cdpSessionId) => {
        const netReqId = typeof params['requestId'] === 'string' ? params['requestId'] : '';
        if (netReqId) {
          const netKey = `${cdpSessionId ?? ''}\0${netReqId}`;
          remotePeerByNetworkId.delete(netKey);
          pausedResponseByNetworkId.delete(netKey);
        }
      });
      activeCdp.onEvent('Network.loadingFailed', (params, cdpSessionId) => {
        const netReqId = typeof params['requestId'] === 'string' ? params['requestId'] : '';
        if (netReqId) {
          const netKey = `${cdpSessionId ?? ''}\0${netReqId}`;
          remotePeerByNetworkId.delete(netKey);
          pausedResponseByNetworkId.delete(netKey);
        }
      });

      const abortOffendingWebSocket = (cdpSessionId?: string): void => {
        if (activeCdp.isClosed()) return;
        const childMeta = cdpSessionId ? childTargetsBySessionId.get(cdpSessionId) : undefined;
        if (cdpSessionId && childMeta) {
          void terminateChildTarget(cdpSessionId, childMeta.targetId, childMeta.type, childMeta.url);
          const isDocTarget = !childMeta.type || childMeta.type === 'page' || childMeta.type === 'iframe';
          if (!isDocTarget) {
            // Dedicated/shared/service workers lack the Page domain and dedicated workers may ignore Target.closeTarget;
            // abort the owning root page to guarantee immediate worker teardown.
            void activeCdp.send('Page.stopLoading', {}).catch(() => {});
            void activeCdp.send('Page.navigate', { url: 'about:blank' }).catch(() => {});
          }
          return;
        }
        if (cdpSessionId) {
          void activeCdp.send('Page.stopLoading', {}, cdpSessionId).catch(() => {});
          void activeCdp.send('Page.navigate', { url: 'about:blank' }, cdpSessionId).catch(() => {});
          void activeCdp.send(
            'Runtime.evaluate',
            {
              expression: WORKER_TEARDOWN_EXPR,
              awaitPromise: false,
              returnByValue: true,
            },
            cdpSessionId,
          ).catch(() => {});
          void stopAndUnregisterServiceWorkers();
          void activeCdp.send('Page.stopLoading', {}).catch(() => {});
          void activeCdp.send('Page.navigate', { url: 'about:blank' }).catch(() => {});
          return;
        }
        void activeCdp.send('Page.stopLoading', {}).catch(() => {});
        void activeCdp.send('Page.navigate', { url: 'about:blank' }).catch(() => {});
      };

      const documentRequests = new DocumentRequests(activeCdp, { cdpSessionId: primarySessionId, frameId: targetId });
      const blockedConnections = watchLiveConnections(activeCdp, {
        ownSessionId: primarySessionId,
        check: validateCdpUrl,
        stop: activePinningProxyPort === undefined ? abortOffendingWebSocket : undefined,
        onBlocked: () => { if (assignedPageId) host.pageNoted(assignedPageId); },
      });

      activeCdp.onEvent('Fetch.requestPaused', (params, cdpSessionId) => {
        if (activeCdp.isClosed()) return;
        const requestId = typeof params['requestId'] === 'string' ? params['requestId'] : '';
        const reqObj = params['request'] as { url?: unknown } | undefined;
        const reqUrl = typeof reqObj?.url === 'string' ? reqObj.url : '';
        if (!requestId) return;

        const isResponseStage = params['responseStatusCode'] !== undefined || params['responseErrorReason'] !== undefined;
        if (isResponseStage) {
          const networkId = typeof params['networkId'] === 'string' ? params['networkId'] : '';
          const netKey = `${cdpSessionId ?? ''}\0${networkId}`;
          const remotePeer = networkId ? remotePeerByNetworkId.get(netKey) : undefined;
          if (remotePeer && recordRebindingHostIfRestricted(reqUrl, remotePeer.ip, remotePeer.port)) {
            void activeCdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, cdpSessionId).catch(() => {});
            abortOffendingTargetForRebinding(cdpSessionId, remotePeer.ip, reqUrl);
            return;
          }
          if (networkId) {
            rememberPausedResponse(netKey, { requestId, cdpSessionId });
          }
          const respHeaders = Array.isArray(params['responseHeaders'])
            ? (params['responseHeaders'] as Array<{ name?: unknown; value?: unknown }>)
            : [];
          const locationHeader = respHeaders.find(
            (h) => typeof h?.name === 'string' && h.name.toLowerCase() === 'location' && typeof h.value === 'string',
          );
          const validateResponseStage = async (): Promise<boolean> => {
            const urlVerdict = await validateCdpUrl(reqUrl);
            if (!urlVerdict.allowed) return false;
            const latestRemotePeer = networkId ? remotePeerByNetworkId.get(netKey) : undefined;
            if (latestRemotePeer && recordRebindingHostIfRestricted(reqUrl, latestRemotePeer.ip, latestRemotePeer.port)) {
              return false;
            }
            if (locationHeader && typeof locationHeader.value === 'string' && locationHeader.value.trim()) {
              let redirectTarget: string;
              try {
                redirectTarget = new URL(locationHeader.value.trim(), reqUrl).toString();
              } catch {
                return false;
              }
              const redirVerdict = await validateCdpUrl(redirectTarget);
              if (!redirVerdict.allowed) return false;
            }
            return true;
          };
          void validateResponseStage()
            .then((allowed) => {
              if (networkId) pausedResponseByNetworkId.delete(netKey);
              if (activeCdp.isClosed()) return;
              if (allowed) {
                const goOn = (changed: object = {}): Promise<unknown> => activeCdp.send('Fetch.continueResponse', { requestId, ...changed }, cdpSessionId);
                const tab = cdpSessionId === undefined ? undefined : childTargetsBySessionId.get(cdpSessionId);
                const isWholePage = params['resourceType'] === 'Document' && typeof params['frameId'] === 'string'
                  && params['frameId'] === (tab?.type === 'page' ? tab.targetId : targetId);
                // The user sees it in the browser when they open it themselves.
                const chat = chatNow();
                const isAgents = chat !== undefined && !host.isTakenOver(chat);
                const pdf = isBrowserSession && isWholePage && isAgents ? pdfAsDownload(params) : undefined;
                return (pdf ? goOn(pdf).catch(() => goOn()) : goOn()).catch(() => {});
              }
              documentRequests.refused(requestId, cdpSessionId);
              blockedRequestReason ??= `Blocked CDP response for "${reqUrl}"`;
              return activeCdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, cdpSessionId).catch(() => {});
            })
            .catch(() => {
              if (networkId) pausedResponseByNetworkId.delete(netKey);
              if (activeCdp.isClosed()) return;
              documentRequests.refused(requestId, cdpSessionId);
              blockedRequestReason ??= `Blocked CDP response for "${reqUrl}"`;
              return activeCdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, cdpSessionId).catch(() => {});
            });
          return;
        }

        void validateCdpUrl(reqUrl)
          .then((verdict) => {
            if (activeCdp.isClosed()) return;
            if (verdict.allowed) {
              return activeCdp.send('Fetch.continueRequest', { requestId }, cdpSessionId).catch(() => {});
            }
            documentRequests.refused(requestId, cdpSessionId);
            blockedRequestReason ??= verdict.reason ?? `Blocked CDP request to "${reqUrl}"`;
            return activeCdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, cdpSessionId).catch(() => {});
          })
          .catch(() => {
            if (activeCdp.isClosed()) return;
            documentRequests.refused(requestId, cdpSessionId);
            blockedRequestReason ??= `Blocked CDP request to "${reqUrl}"`;
            return activeCdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, cdpSessionId).catch(() => {});
          });
      });

      const attachGuardToTargetSession = async (
        targetSessionId?: string,
        targetType?: string,
        isPrimary = false,
        waitingToStart = false,
      ): Promise<{ readonly confirmed?: Promise<unknown> | undefined }> => {
        if (activeCdp.isClosed()) return {};
        const isDocTarget = !targetType || targetType === 'page' || targetType === 'iframe';
        // Chromium carries out what is sent to a new tab in order, but for one without an opener it answers most of it
        // only after the tab was started. So the guards of a new tab are all sent first, ahead of the order to start.
        // Some answers come only once the site of the tab has answered.
        const isNewTab = waitingToStart && targetType === 'page';
        const guards: Array<Promise<unknown>> = [];
        const guard = async (sent: Promise<unknown>): Promise<void> => {
          guards.push(sent);
          if (!isNewTab) await sent;
        };
        // What a page sends is not needed here, and with a large file the browser would stand still to tell of it. Zero stands for all of it.
        await guard(activeCdp.send('Network.enable', { maxPostDataSize: 1 }, targetSessionId, isNewTab));
        if (isDocTarget) {
          if (!isPrimary && targetSessionId) {
            await guard(activeCdp.send('Page.enable', {}, targetSessionId, isNewTab));
            await guard(activeCdp.send('Runtime.enable', {}, targetSessionId, isNewTab));
          }
          // Only the browser as a whole tells of its downloads. Where nobody hears of them there are none.
          // A frame from another site has no such setting of its own.
          if (!isBrowserSession && targetType !== 'iframe') {
            await guard(activeCdp.send('Page.setDownloadBehavior', { behavior: 'deny' }, targetSessionId, isNewTab));
          }
          // What goes past the check on each address is switched off before anything of the site runs — fail closed!
          await guard(activeCdp.send(
            'Page.addScriptToEvaluateOnNewDocument',
            { source: networkGuardScript, runImmediately: true },
            targetSessionId,
            isNewTab,
          ));
          if (!isPrimary && targetSessionId) {
            // Child document targets (e.g. window.open('about:blank') popups / iframes) may already have
            // a live document before Page.addScriptToEvaluateOnNewDocument runs; evaluate immediately and fail closed.
            await guard(activeCdp.send(
              'Runtime.evaluate',
              { expression: networkGuardScript, awaitPromise: false, returnByValue: true },
              targetSessionId,
              isNewTab,
            ).then((evalRes) => {
              if (evalRes['exceptionDetails']) {
                throw new Error(`Failed to install network guard on child ${targetType ?? 'document'} target`);
              }
            }, (err: unknown) => {
              // A frame from another site waits to start before it has a document: there is nothing to guard yet, and
              // the script added above runs in its first document before anything of the site's own.
              if (waitingToStart && err instanceof Error && /default execution context/i.test(err.message)) return;
              throw err;
            }));
          }
        } else {
          // Workers / shared_workers lack the Page domain.
          // Install the network guard in the paused worker global scope BEFORE Runtime.runIfWaitingForDebugger;
          // fail closed (throw) if injection fails so the target is terminated instead of resumed unguarded.
          await activeCdp.send('Runtime.enable', {}, targetSessionId);
          const evalRes = await activeCdp.send(
            'Runtime.evaluate',
            { expression: networkGuardScript, awaitPromise: false, returnByValue: true },
            targetSessionId,
          );
          if (evalRes['exceptionDetails']) {
            throw new Error(`Failed to install network guard on ${targetType ?? 'worker'} target`);
          }
        }
        const addressCheck = activeCdp.send(
          'Fetch.enable',
          {
            patterns: (['Request', 'Response'] as const).flatMap((requestStage) => (
              activePinningProxyPort !== undefined || keepsPagesOut ? CHECKED_HERE : [undefined]
            ).map((resourceType) => ({ urlPattern: '*', requestStage, ...(resourceType ? { resourceType } : {}) }))),
          },
          targetSessionId,
        ).catch((err: unknown) => {
          // A worker that belongs to a page has no check of its own: what it asks for goes through the one of the page.
          if (targetType === 'worker' && isMethodMissing(err)) return;
          throw err;
        });
        await guard(addressCheck);
        // Do not swallow Target.setAutoAttach errors — fail closed so child frames/popups/workers cannot escape guards.
        await guard(activeCdp.send(
          'Target.setAutoAttach',
          { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
          targetSessionId,
          isNewTab,
        ));
        if (!isNewTab) return {};
        const confirmed = Promise.all(guards);
        confirmed.catch(() => {}); // Also awaited by the caller; this only keeps an early failure from going unhandled.
        await Promise.race([
          confirmed,
          new Promise<void>((resolve) => { unrefTimer(setTimeout(resolve, 200)); }),
        ]);
        await addressCheck; // The check on addresses is Chromium's own part and is always confirmed before the tab starts.
        return { confirmed };
      };

      const releaseChildTargetIdIfUnused = (tid: string | undefined): void => {
        if (!tid) return;
        for (const remaining of childTargetsBySessionId.values()) {
          if (remaining.targetId === tid) return;
        }
        if (childTargetIds.delete(tid)) {
          host.releaseSingleChildTargetOwner(ownerToken, tid);
        }
      };

      activeCdp.onEvent('Target.detachedFromTarget', (params) => {
        const detachedSessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
        const detachedTargetId = typeof params['targetId'] === 'string' ? params['targetId'] : undefined;
        const meta = detachedSessionId ? childTargetsBySessionId.get(detachedSessionId) : undefined;
        if (detachedSessionId) childTargetsBySessionId.delete(detachedSessionId);
        releaseChildTargetIdIfUnused(detachedTargetId ?? meta?.targetId);
        // The tab is closed, which a window of a payment service does by itself.
        if (primarySessionId !== undefined && detachedSessionId === primarySessionId && assignedPageId) closePageImpl(host, assignedPageId);
      });
      activeCdp.onEvent('Target.targetDestroyed', (params) => {
        const destroyedTargetId = typeof params['targetId'] === 'string' ? params['targetId'] : undefined;
        if (destroyedTargetId) {
          childTargetIds.delete(destroyedTargetId);
          host.childTargetOwners.delete(destroyedTargetId);
        }
      });

      const onOwnPrimaryTargetClaimed = (claimedTargetId: string): void => {
        if (!claimedTargetId || claimedTargetId === targetId) return;
        preExistingTargetIds.add(claimedTargetId);
        if (childTargetIds.delete(claimedTargetId)) {
          host.releaseSingleChildTargetOwner(ownerToken, claimedTargetId);
        }
        ownedFrameIds.delete(claimedTargetId);
        if (!isBrowserSession || activeCdp.isClosed()) return;
        for (const [sid, meta] of [...childTargetsBySessionId.entries()]) {
          if (meta.targetId === claimedTargetId) {
            childTargetsBySessionId.delete(sid);
            void (async () => {
              await activeCdp.send('Runtime.runIfWaitingForDebugger', {}, sid).catch(() => {});
              if (!activeCdp.isClosed()) {
                await activeCdp.sendRoot('Target.detachFromTarget', { sessionId: sid }).catch(() => {});
              }
            })();
          }
        }
      };
      host.ownPrimaryTargetClaimCallbacks.add(onOwnPrimaryTargetClaimed);
      unregisterPrimaryClaimCb = () => {
        host.ownPrimaryTargetClaimCallbacks.delete(onOwnPrimaryTargetClaimed);
      };

      // A tab that this page opens becomes a page of the same session as soon as it shows a site. Until then this
      // page's guards hold for it, and they let go only once the new page's own are in place.
      const followNewTab = (tabSessionId: string, tabTargetId: string, openerPageId: string, isOpenerKnown: boolean): void => {
        const tabs = host.openedTabs.get(openerPageId) ?? new OpenedTabs();
        host.openedTabs.set(openerPageId, tabs);
        const settle = tabs.begin();
        const tabTrail = new PageTrail(isOpenerKnown ? { pageId: openerPageId, sites: trail.origin().sites } : undefined);
        const offGone = activeCdp.onEvent('Target.detachedFromTarget', (params) => {
          if (params['sessionId'] !== tabSessionId) return;
          offGone();
          offNavigated();
          settle();
        });
        const offNavigated = activeCdp.onEvent('Page.frameNavigated', (params, cdpSessionId) => {
          if (cdpSessionId !== tabSessionId) return;
          const frame = params['frame'] as { parentId?: unknown; url?: unknown; unreachableUrl?: unknown } | undefined;
          const tabUrl = typeof frame?.url === 'string' ? frame.url : '';
          if (!frame || frame.parentId || !tabUrl || tabUrl.startsWith('about:')) return;
          offGone();
          offNavigated();
          tabTrail.note(tabUrl);
          void (async () => {
            let page: BrowserPageSession | null = null;
            try {
              const opened = await tryOpenViaCdpImpl(host, await host.resolveSafeUrl(tabUrl), chatNow(), tabTargetId, undefined, tabTrail);
              if ('pageId' in opened) page = opened;
            } catch { /* reported below */ }
            if (page) {
              settle({ page });
              return;
            }
            await terminateChildTarget(tabSessionId, tabTargetId, 'page', tabUrl);
            const failedUrl = typeof frame.unreachableUrl === 'string' && frame.unreachableUrl ? frame.unreachableUrl : tabUrl;
            const why = whyUnreached(failedUrl, documentRequests.endOf(tabTargetId), host.chromiumManager.whyUnreached(failedUrl));
            settle({
              failedUrl: host.scrubForPage(failedUrl, openerPageId, sessionId).slice(0, 300),
              ...(why === undefined ? {} : { why: host.scrubForPage(why, openerPageId, sessionId) }),
            });
          })();
        });
      };

      // A box in a new tab that is not a page of its own yet has nobody to answer it: close it, with no to a question.
      activeCdp.onEvent('Page.javascriptDialogOpening', (params, cdpSessionId) => {
        if (!cdpSessionId || childTargetsBySessionId.get(cdpSessionId)?.type !== 'page') return;
        const accept = params['type'] !== 'confirm' && params['type'] !== 'prompt';
        void activeCdp.send('Page.handleJavaScriptDialog', { accept }, cdpSessionId).catch(() => {});
      });

      activeCdp.onEvent('Target.attachedToTarget', (params, parentSessionId) => {
        if (activeCdp.isClosed()) return;
        const childSessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
        const waitingForDebugger = params['waitingForDebugger'] === true;
        const targetInfo = params['targetInfo'] as {
          targetId?: unknown;
          type?: unknown;
          url?: unknown;
          openerId?: unknown;
          openerFrameId?: unknown;
          parentFrameId?: unknown;
          browserContextId?: unknown;
        } | undefined;
        const childTargetId = typeof targetInfo?.targetId === 'string' ? targetInfo.targetId : undefined;
        const childType = typeof targetInfo?.type === 'string' ? targetInfo.type : undefined;
        const childUrl = typeof targetInfo?.url === 'string' ? targetInfo.url : '';
        const openerId = typeof targetInfo?.openerId === 'string' ? targetInfo.openerId : undefined;
        const openerFrameId = typeof targetInfo?.openerFrameId === 'string' ? targetInfo.openerFrameId : undefined;
        const parentFrameId = typeof targetInfo?.parentFrameId === 'string' ? targetInfo.parentFrameId : undefined;
        const childBrowserContextId = typeof targetInfo?.browserContextId === 'string' && targetInfo.browserContextId
          ? targetInfo.browserContextId
          : undefined;

        const releaseUnownedTarget = (): void => {
          if (!childSessionId || activeCdp.isClosed()) return;
          void (async () => {
            if (waitingForDebugger) {
              await activeCdp.send('Runtime.runIfWaitingForDebugger', {}, childSessionId).catch(() => {});
            }
            if (isBrowserSession && childSessionId !== primarySessionId && !activeCdp.isClosed()) {
              await activeCdp.sendRoot('Target.detachFromTarget', { sessionId: childSessionId }).catch(() => {});
            }
          })();
        };

        // Ignore our own primary managed page targets (handled directly by their own tryOpenViaCdp)
        // and any pre-existing unrelated tabs captured before this page opened.
        if (
          childSessionId === primarySessionId
          || (childTargetId && (
            childTargetId === targetId
            || host.ownPrimaryTargetIds.has(childTargetId)
            || preExistingTargetIds.has(childTargetId)
          ))
        ) {
          releaseUnownedTarget();
          return;
        }

        const isForeignBrowserContext = Boolean(
          primaryBrowserContextId && childBrowserContextId && childBrowserContextId !== primaryBrowserContextId,
        );
        if (isForeignBrowserContext) {
          releaseUnownedTarget();
          return;
        }
        const matchesOwnBrowserContext = Boolean(
          primaryBrowserContextId && childBrowserContextId && childBrowserContextId === primaryBrowserContextId,
        );
        const isForeignPrimaryOpener = Boolean(
          openerId
          && openerId !== targetId
          && !childTargetIds.has(openerId)
          && (host.ownPrimaryTargetIds.has(openerId) || preExistingTargetIds.has(openerId)),
        );
        if (isForeignPrimaryOpener) {
          releaseUnownedTarget();
          return;
        }

        const attachedFromOwnedSession = Boolean(
          parentSessionId
          && (parentSessionId === primarySessionId || childTargetsBySessionId.has(parentSessionId)),
        );
        const hasOwnedOpenerTarget = Boolean(
          openerId && (openerId === targetId || childTargetIds.has(openerId)),
        );
        const hasOwnedOpenerFrame = Boolean(
          openerFrameId && (openerFrameId === targetId || ownedFrameIds.has(openerFrameId)),
        );
        const hasOwnedParentFrame = Boolean(
          parentFrameId && (parentFrameId === targetId || ownedFrameIds.has(parentFrameId)),
        );

        // Fail closed on persistent Service Workers belonging to this page/origin/context: immediately terminate & unregister
        if (childType === 'service_worker') {
          const swOwned = !isBrowserSession
            || attachedFromOwnedSession
            || hasOwnedOpenerTarget
            || hasOwnedOpenerFrame
            || hasOwnedParentFrame
            || matchesOwnBrowserContext
            || isOwnedUrlOrigin(childUrl);
          if (!swOwned) {
            releaseUnownedTarget();
            return;
          }
          void (async () => {
            await terminateChildTarget(childSessionId || undefined, childTargetId, 'service_worker', childUrl);
            await stopAndUnregisterServiceWorkers(childUrl);
          })();
          return;
        }

        // H-1: Since Chrome 88, `<a target="_blank">` and `window.open(..., "noopener")` strip
        // `openerId` and `openerFrameId`. Never fail OPEN by detaching & resuming newly spawned
        // non-primary page targets unguarded — any new non-primary page in our browser context
        // (not in ownPrimaryTargetIds / preExistingTargetIds / foreign opener) MUST be guarded!
        let isOwnedByThisPage: boolean;
        if (isBrowserSession) {
          if (childType === 'page') {
            const isNewUnopenedPopup = !openerId && !openerFrameId;
            isOwnedByThisPage = attachedFromOwnedSession
              || hasOwnedOpenerTarget
              || hasOwnedOpenerFrame
              || isNewUnopenedPopup;
          } else if (childType === 'iframe') {
            isOwnedByThisPage = attachedFromOwnedSession || hasOwnedParentFrame || hasOwnedOpenerTarget || hasOwnedOpenerFrame;
          } else {
            isOwnedByThisPage = attachedFromOwnedSession
              || hasOwnedOpenerTarget
              || hasOwnedOpenerFrame
              || hasOwnedParentFrame
              || (childType === 'shared_worker' && (isOwnedUrlOrigin(childUrl) || matchesOwnBrowserContext));
          }
        } else {
          // Page-level CDP session: only targets spawned by this page attach here; foreign openers already excluded above.
          isOwnedByThisPage = true;
        }
        if (!isOwnedByThisPage) {
          releaseUnownedTarget();
          return;
        }

        if (childTargetId) {
          if (childTargetIds.size >= 256) {
            const oldest = childTargetIds.values().next().value;
            if (oldest !== undefined) {
              childTargetIds.delete(oldest);
              host.releaseSingleChildTargetOwner(ownerToken, oldest);
            }
          }
          childTargetIds.add(childTargetId);
          host.registerChildTargetOwner(ownerToken, childTargetId);
          if (!childType || childType === 'page' || childType === 'iframe') {
            // Each page hears of a tab without an opener, and only one of them has opened it.
            rememberOwnedFrameId(childTargetId, attachedFromOwnedSession || hasOwnedOpenerTarget || hasOwnedOpenerFrame || hasOwnedParentFrame);
          }
        }
        if (childUrl) rememberOwnedOrigin(childUrl);
        if (!childSessionId) return;
        childTargetsBySessionId.set(childSessionId, { targetId: childTargetId, type: childType, url: childUrl });
        if (childType === 'page' && childTargetId && isBrowserSession && assignedPageId && host.pages.has(assignedPageId)) {
          followNewTab(childSessionId, childTargetId, assignedPageId, attachedFromOwnedSession || hasOwnedOpenerTarget || hasOwnedOpenerFrame);
        }
        void (async () => {
          try {
            if (childTargetId && host.ownPrimaryTargetIds.has(childTargetId)) {
              releaseUnownedTarget();
              return;
            }
            if (childUrl && childUrl !== 'about:blank') {
              const verdict = await validateCdpUrl(childUrl);
              if (!verdict.allowed) {
                if (childTargetId && host.ownPrimaryTargetIds.has(childTargetId)) {
                  releaseUnownedTarget();
                  return;
                }
                blockedRequestReason ??= verdict.reason ?? `Blocked child target URL "${childUrl}"`;
                await terminateChildTarget(childSessionId, childTargetId, childType, childUrl);
                return;
              }
            }
            if (childTargetId && host.ownPrimaryTargetIds.has(childTargetId)) {
              releaseUnownedTarget();
              return;
            }
            const { confirmed } = await attachGuardToTargetSession(childSessionId, childType, false, waitingForDebugger);
            if (!activeCdp.isClosed()) {
              await activeCdp.send('Runtime.runIfWaitingForDebugger', {}, childSessionId).catch(() => {});
            }
            await confirmed;
            const attachedChild = childTargetsBySessionId.get(childSessionId);
            if (attachedChild) childTargetsBySessionId.set(childSessionId, { ...attachedChild, ready: true });
          } catch {
            if (childTargetId && host.ownPrimaryTargetIds.has(childTargetId)) {
              releaseUnownedTarget();
              return;
            }
            // Fail closed: if Fetch.enable or network guard cannot be attached on a child OOPIF/popup/worker target, terminate it.
            await terminateChildTarget(childSessionId, childTargetId, childType, childUrl);
          }
        })();
      });

      // Enable browser-level Target.setAutoAttach BEFORE navigation so EVERY popup / target="_blank" tab
      // (including rel="noopener") is paused and contained before firing requests.
      await attachGuardToTargetSession(primarySessionId, 'page', true);
      if (openTabId !== undefined) claimPrimaryTarget(openTabId);
      if (isBrowserSession) {
        await activeCdp.sendRoot('Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
        });
      }
      // Proactively stop and unregister any stale Service Workers in the profile before navigating
      await stopAndUnregisterServiceWorkers(safeUrl.toString()).catch(() => {});
      if (openGen !== host.getClearGen()) {
        throw new Error('Browser controller cleared while opening CDP page');
      }

      // Register bounded primary-session navigation listeners BEFORE Page.navigate so fast commits are never missed
      let navStarted = false;
      let nonBlankFrameCommitted = false;
      let navSettled = false;
      let resolveNavWait: (() => void) | null = null;
      let targetFrameId: string | undefined;
      const markNavSettled = (): void => {
        if (navSettled) return;
        navSettled = true;
        const fn = resolveNavWait;
        resolveNavWait = null;
        fn?.();
      };
      let documentParsed = false;
      let resolveParsedWait: (() => void) | null = null;
      const markDocumentParsed = (): void => {
        documentParsed = true;
        resolveParsedWait?.();
      };
      const offLoad = activeCdp.onEvent('Page.loadEventFired', (_params, cdpSessionId) => {
        if (cdpSessionId !== primarySessionId || !navStarted) return;
        markNavSettled();
        markDocumentParsed();
      });
      const offDom = activeCdp.onEvent('Page.domContentEventFired', (_params, cdpSessionId) => {
        if (cdpSessionId !== primarySessionId || !navStarted) return;
        markNavSettled();
        markDocumentParsed();
      });
      const offBox = activeCdp.onEvent('Page.javascriptDialogOpening', (_params, cdpSessionId) => {
        if (cdpSessionId === primarySessionId) markDocumentParsed(); // It loads no further until the box is answered.
      });
      const offFrame = activeCdp.onEvent('Page.frameNavigated', (params, cdpSessionId) => {
        if (cdpSessionId !== primarySessionId || !navStarted) return;
        const frame = params['frame'] as { id?: unknown; parentId?: unknown; url?: unknown } | undefined;
        if (!frame || frame.parentId) return;
        const frameUrl = typeof frame.url === 'string' ? frame.url : '';
        if (!frameUrl || frameUrl === 'about:blank') return;
        if (targetFrameId && typeof frame.id === 'string' && frame.id !== targetFrameId) return;
        nonBlankFrameCommitted = true;
        markNavSettled();
      });

      let parsedVal: PageDocument;
      let authoritativeHref: string | undefined;
      let comesLate: Promise<Record<string, unknown>> | undefined;
      try {
        navStarted = true;
        // Missing when the site hasn't answered yet. The page is there then, and the next step on it waits for the site again.
        const shown: Promise<Record<string, unknown>> = openTabId !== undefined
          ? Promise.resolve({ frameId: openTabId })
          : cdp.send('Page.navigate', { url: safeUrl.toString() }, undefined, true);
        const navRes = await withinLimit(unlessSilent(shown), stop);
        if (!navRes) comesLate = shown;
        const navError = typeof navRes?.['errorText'] === 'string' && navRes['errorText'].trim()
          ? navRes['errorText'].trim()
          : undefined;
        if (navRes?.['isDownload'] === true) {
          if (targetId) await host.downloads.begunIn(targetId, performance.now() + MAX_FOLLOWS_MS, stop);
          throw new FileInsteadError();
        }
        const heard = host.chromiumManager.whyUnreached(safeUrl.toString());
        if (navError) {
          const end = { ...documentRequests.endOf(), error: navError };
          if (!blockedRequestReason && isEmptyAnswer(end)) throw new NothingToShowError(end.status);
          throw new NotLoadedError(navError, whyUnreached(safeUrl.toString(), end, heard));
        }
        // Without HTTPS the way out of the browser answers in place of a site that it can't reach.
        if (openTabId === undefined && heard !== undefined && documentRequests.endOf()?.status === 502) throw new NotLoadedError('502', heard);
        targetFrameId = typeof navRes?.['frameId'] === 'string' ? navRes['frameId'] : undefined;
        rememberOwnedFrameId(targetFrameId);

        // A little more than is kept, so that a stored key across the end is found before it is cut.
        const beginning = KEPT_TEXT_CHARS + 1024;
        const readPageDoc = async (): Promise<PageDocument & { readonly frameUrl?: string | undefined }> => {
          documentParsed = false;
          const answer = await host.evaluateInIsolatedWorld(
            activeCdp,
            `(() => { const text = document.body ? document.body.innerText : ""; return JSON.stringify({ title: document.title || "", text: text.slice(0, ${beginning}), textLength: text.length, href: location.href, loading: document.readyState === "loading" }); })()`,
            { knownFrameId: targetFrameId, reading: { stop } },
          ).catch((err: unknown) => {
            if (err instanceof PageBoxOpenError) return null;
            throw err;
          });
          if (!answer) {
            // The page shows a box while it loads. Until that is answered only its address and title are known.
            const { targetInfo } = await activeCdp.sendRoot('Target.getTargetInfo', targetId ? { targetId } : {}) as {
              targetInfo?: { url?: string; title?: string };
            };
            return { title: targetInfo?.title ?? '', href: targetInfo?.url ?? safeUrl.toString(), frameUrl: targetInfo?.url };
          }
          const { evalRes, frameUrl } = answer;
          const valStr = ((evalRes['result'] as { value?: unknown } | undefined)?.value ?? '{}') as string;
          const doc = JSON.parse(valStr) as PageDocument;
          return { ...doc, ...(frameUrl !== undefined ? { frameUrl } : {}) };
        };

        const firstDoc = navRes ? await readPageDoc() : { href: safeUrl.toString(), frameUrl: undefined };
        parsedVal = firstDoc;
        authoritativeHref = firstDoc.frameUrl;
        const effectiveHref = authoritativeHref || parsedVal.href;
        const isUncommittedBlank = !effectiveHref || effectiveHref === 'about:blank';
        if (isUncommittedBlank && targetFrameId) {
          if (navSettled && !nonBlankFrameCommitted) {
            // Ignore premature initial about:blank load/domContent events and wait for the real navigation.
            navSettled = false;
          }
          if (!navSettled) {
            await withinLimit(new Promise<void>((resolve) => {
              if (navSettled) {
                resolve();
                return;
              }
              const timer = setTimeout(() => {
                resolveNavWait = null;
                resolve();
              }, 5_000);
              unrefTimer(timer);
              resolveNavWait = () => {
                clearTimeout(timer);
                resolve();
              };
            }), stop);
            const secondDoc = await readPageDoc();
            parsedVal = secondDoc;
            authoritativeHref = secondDoc.frameUrl;
          }
        }
        if (parsedVal.loading) {
          // The document has only begun to arrive: read its text once all of it is there.
          await withinLimit(new Promise<void>((resolve) => {
            if (documentParsed) {
              resolve();
              return;
            }
            const timer = setTimeout(resolve, 5_000);
            unrefTimer(timer);
            resolveParsedWait = () => {
              clearTimeout(timer);
              resolve();
            };
          }), stop);
          const wholeDoc = await readPageDoc();
          parsedVal = wholeDoc;
          authoritativeHref = wholeDoc.frameUrl;
        }
      } finally {
        offLoad();
        offDom();
        offBox();
        offFrame();
      }
      if (fatalSecurityError) {
        throw fatalSecurityError;
      }
      const finalHref = authoritativeHref || parsedVal.href || safeUrl.toString();
      const safeFinal = await withinLimit(host.resolveSafeUrl(finalHref), stop);
      if (fatalSecurityError) {
        throw fatalSecurityError;
      }
      if (openGen !== host.getClearGen()) {
        throw new Error('Browser controller cleared while opening CDP page');
      }
      if (activeCdp.isClosed()) {
        throw new Error('CDP session closed while opening page');
      }
      const pageId = `page_${randomUUID().slice(0, 10)}`;
      const safeUrlStr = host.scrubForPage(safeFinal.toString(), pageId, sessionId);
      const safeTitle = firstChars(host.scrubForPage(parsedVal.title || 'Untitled page', pageId, sessionId), 200);
      const safeText = firstChars(host.scrubForPage(parsedVal.text || '', pageId, sessionId), KEPT_TEXT_CHARS);
      if (sessionId) {
        host.recordBrowserExposure(sessionId, safeFinal.origin, [safeUrlStr, safeTitle, safeText].filter(Boolean).join('\n'));
      }
      const page: BrowserPageSession = {
        pageId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        url: safeUrlStr,
        title: safeTitle,
        textExcerpt: safeText,
        ...(parsedVal.textLength !== undefined ? { textLength: parsedVal.textLength } : {}),
        ...(parsedVal.loading ? { wasArriving: true } : {}),
        backend: 'cdp',
        updatedAt: Date.now(),
      };
      assignedPageId = pageId;
      host.inFlightCdpOpens.delete(cdp);
      host.cdpClients.set(pageId, cdp);
      host.cdpTargetIds.set(pageId, {
        targetId,
        cdpBaseUrl: resolvedCdpBase!,
        childTargetIds,
        childSessions: childTargetsBySessionId,
        isBrowserSession,
        ownerToken,
      });
      host.pageCleanupCallbacks.set(pageId, async () => {
        unregisterPrimaryClaimCb?.();
        unregisterPrimaryClaimCb = null;
        if (!activeCdp.isClosed() && activeCdp.hasOpenSocket()) {
          const latestPageUrl = host.pages.get(pageId)?.url ?? safeFinal.toString();
          await stopAndUnregisterServiceWorkers(latestPageUrl).catch(() => {});
        }
      });
      cdp = null;
      host.pageTrails.set(pageId, trail);
      host.blockedConnections.set(pageId, blockedConnections);
      host.documentRequests.set(pageId, documentRequests);
      host.pageFrames.set(pageId, ownedFrameIds);
      host.storePage(page);
      if (comesLate) host.comesLate(pageId, closeUnlessShown(host, pageId, targetId, comesLate, documentRequests));
      return page;
    } catch (err) {
      if (cdp) {
        const failedCdp = cdp;
        cdp = null;
        host.inFlightCdpOpens.delete(failedCdp);
        if (failedCdp.hasOpenSocket()) {
          const closeAttempt = targetId
            ? failedCdp.sendRoot('Target.closeTarget', { targetId }).catch(() => failedCdp.send('Page.close').catch(() => {}))
            : failedCdp.send('Page.close').catch(() => {});
          void closeAttempt.finally(() => {
            failedCdp.close();
          });
        } else {
          failedCdp.close();
        }
      }
      closeRemoteTargetsBestEffort();
      if (openGen !== host.getClearGen()) {
        throw new Error('Browser controller cleared while opening CDP page');
      }
      if (fatalSecurityError) {
        throw fatalSecurityError;
      }
      if (err instanceof Error) {
        const msg = err.message;
        const isSecurityOrBlockError =
          err instanceof BlockedAddressError
          || err instanceof FileInsteadError
          || err instanceof NothingToShowError
          || msg.includes('Blocked ')
          || msg.includes('Refused ')
          || msg.includes('ERR_BLOCKED_BY_CLIENT')
          || msg.includes('ERR_BLOCKED_BY_RESPONSE')
          || msg.includes('ERR_UNSAFE_REDIRECT')
          || msg.includes('ERR_DISALLOWED_URL_SCHEME')
          || msg.includes('ERR_ACCESS_DENIED')
          || msg.includes('Failed to install network guard')
          || msg.includes('Failed to create isolated V8 world')
          || msg.includes('Failed to query authoritative frame tree')
          || msg.includes('Browser controller cleared')
          || msg.includes('Unexpected redirect from CDP')
          || Boolean(blockedRequestReason && msg.includes('Page.navigate failed'));
        if (isSecurityOrBlockError) {
          throw err;
        }
      }
      return { whyNot: err instanceof NotLoadedError ? err.why : undefined };
    }
  }

export async function openPageImpl(
  host: BrowserControllerHost,
  url: string, sessionId?: string, stop?: AbortSignal): Promise<BrowserPageSession> {
    if (sessionId !== undefined && !sessionId.trim()) {
      throw new Error('Invalid sessionId: must be a non-empty string when provided.');
    }
    const openGen = host.getClearGen();
    const normalizedSessionId = sessionId !== undefined ? sessionId.trim() : undefined;
    let currentDest = await host.resolveSafeDestination(url, stop);
    if (openGen !== host.getClearGen()) {
      throw new Error('Browser controller cleared while opening page');
    }
    let currentUrl = currentDest.url;
    if (normalizedSessionId) {
      host.recordBrowserExposure(normalizedSessionId, currentUrl.origin, host.sanitizeUrlForTaint(currentUrl, normalizedSessionId));
    }

    // It goes on starting for the next page when nobody waits any more.
    await withinLimit(host.startBrowserIfNeeded(), stop);
    if (openGen !== host.getClearGen()) {
      throw new Error('Browser controller cleared while opening page');
    }
    await host.untilAgents();
    const cdpPage = await tryOpenViaCdpImpl(host, currentUrl, normalizedSessionId, undefined, stop);
    if ('pageId' in cdpPage) return cdpPage;
    stop?.throwIfAborted();
    if (openGen !== host.getClearGen()) {
      throw new Error('Browser controller cleared while opening page');
    }

    const visited = new Set<string>();
    let resp: Response | undefined;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (openGen !== host.getClearGen()) {
        throw new Error('Browser controller cleared while opening page');
      }
      const key = currentUrl.toString();
      if (visited.has(key)) throw new Error('Blocked redirect loop');
      visited.add(key);
      if (normalizedSessionId && hop > 0) {
        host.recordBrowserExposure(normalizedSessionId, currentUrl.origin, host.sanitizeUrlForTaint(currentUrl, normalizedSessionId));
      }
      const headers = { 'user-agent': `GoodVibes-Browser/${GOODVIBES_VERSION}` };
      const { url: at, addresses } = currentDest;
      resp = await requestUntilSilent(at.hostname, (signal) => (host.fetchImpl === fetch && addresses.length > 0
        ? pinnedHttpRequestAnyAddress(at, addresses, { method: 'GET', headers, signal })
        : host.fetchImpl(key, { redirect: 'manual', signal, headers })), stop);
      if (openGen !== host.getClearGen()) {
        await resp.body?.cancel().catch(() => {});
        throw new Error('Browser controller cleared while opening page');
      }
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get('location');
        if (!loc) break;
        await resp.body?.cancel().catch(() => {});
        if (hop === MAX_REDIRECTS) throw new Error(`Exceeded maximum redirect limit (${MAX_REDIRECTS})`);
        currentDest = await host.resolveSafeDestination(new URL(loc, currentUrl).toString(), stop);
        if (openGen !== host.getClearGen()) {
          throw new Error('Browser controller cleared while opening page');
        }
        currentUrl = currentDest.url;
        continue;
      }
      break;
    }

    if (!resp) throw new Error('Browser request failed');
    const sanitizedUrl = new URL(currentUrl.toString());
    sanitizedUrl.username = '';
    sanitizedUrl.password = '';
    const { title, text } = await readWebPage({ response: resp, url: sanitizedUrl.toString() }, stop ?? new AbortController().signal);

    const pageId = `page_${randomUUID().slice(0, 10)}`;
    const safeText = host.scrubForPage(text, pageId, normalizedSessionId);
    const page: BrowserPageSession = {
      pageId,
      ...(normalizedSessionId !== undefined ? { sessionId: normalizedSessionId } : {}),
      url: host.scrubForPage(sanitizedUrl.toString(), pageId, normalizedSessionId),
      title: firstChars(host.scrubForPage(title || 'Untitled page', pageId, normalizedSessionId), 200),
      textExcerpt: firstChars(safeText, KEPT_TEXT_CHARS),
      textLength: safeText.length,
      ...(cdpPage.whyNot === undefined ? {} : { whyNotInBrowser: cdpPage.whyNot }),
      backend: 'fetch',
      updatedAt: Date.now(),
    };
    if (openGen !== host.getClearGen()) {
      throw new Error('Browser controller cleared while opening page');
    }
    if (normalizedSessionId) {
      const bodyText = [page.url, page.title, page.textExcerpt].filter(Boolean).join('\n').trim();
      host.recordBrowserExposure(normalizedSessionId, currentUrl.origin, bodyText || currentUrl.origin);
    }
    host.storePage(page);
    host.pageTexts.set(pageId, safeText);
    return page;
  }

export function closePageImpl(
  host: BrowserControllerHost,
  pageId: string, callerSessionId?: string): boolean {
    if (callerSessionId !== undefined) {
      host.assertPageOwnedBySession(pageId, callerSessionId);
    }
    const page = host.pages.get(pageId);
    const wasContained = host.hasActiveSecretContainment(pageId);
    const armedSids = host.armedSessionsByPage.get(pageId);
    if (armedSids) {
      for (const sid of armedSids) host.guard.disarm(sid, pageId);
      host.armedSessionsByPage.delete(pageId);
    }
    if (page?.sessionId) {
      host.guard.disarm(page.sessionId, pageId);
    }
    host.guard.disarm('', pageId);
    host.secretFilledPages.delete(pageId);
    host.secretFilledSelectorsByPage.delete(pageId);
    // Never delete secretContainmentEpochByPage on close(pageId) so in-flight readers
    // (screenshot/evaluate/cookies/snapshotControls) can never observe (undefined ?? 0) === 0;
    // bump monotonically if secrets were contained and retain a bounded tombstone.
    if (wasContained) {
      host.bumpSecretContainmentEpoch(pageId);
    } else {
      host.pruneClosedEpochTombstones();
    }
    host.controlSnapshots.delete(pageId);
    host.internalControlSelectors.delete(pageId);
    host.controlFrames.delete(pageId);
    host.controlRefs.delete(pageId);
    host.fieldKinds.delete(pageId);
    host.cardMarks.delete(pageId);
    const openedBy = host.pageTrails.get(pageId)?.origin().openedBy;
    host.pageTrails.delete(pageId);
    host.pageTexts.delete(pageId);
    host.openedTabs.delete(pageId);
    host.blockedConnections.delete(pageId);
    host.documentRequests.get(pageId)?.clear();
    host.documentRequests.delete(pageId);
    host.pageFrames.delete(pageId);
    const cleanupCb = host.pageCleanupCallbacks.get(pageId);
    host.pageCleanupCallbacks.delete(pageId);
    const cdp = host.cdpClients.get(pageId);
    const targetInfo = host.cdpTargetIds.get(pageId);
    host.cdpTargetIds.delete(pageId);
    if (targetInfo?.targetId) {
      host.ownPrimaryTargetIds.delete(targetInfo.targetId);
    }
    const ownedChildrenToClose = host.releaseAllChildTargetOwners(
      targetInfo?.ownerToken,
      targetInfo?.childTargetIds,
      targetInfo?.targetId,
    );
    if (cdp) {
      host.cdpClients.delete(pageId);
      const closeHttpTargets = (): void => {
        if (targetInfo) {
          for (const cid of ownedChildrenToClose) {
            if (cid === targetInfo.targetId || host.ownPrimaryTargetIds.has(cid)) continue;
            void host.cdpServiceFetch(targetInfo.cdpBaseUrl, `/json/close/${encodeURIComponent(cid)}`, {
              method: 'GET',
              timeoutMs: 2_000,
            }).then((r) => r.resp.body?.cancel().catch(() => {})).catch(() => {});
          }
        }
        if (targetInfo?.targetId) {
          void host.cdpServiceFetch(targetInfo.cdpBaseUrl, `/json/close/${encodeURIComponent(targetInfo.targetId)}`, {
            method: 'GET',
            timeoutMs: 2_000,
          }).then((r) => r.resp.body?.cancel().catch(() => {})).catch(() => {});
        }
      };
      // Stop/unregister persistent Service Workers and close all exclusively owned child/primary targets via CDP
      // BEFORE closing the CDP WebSocket or firing HTTP `/json/close/` so unregistration is never aborted mid-flight.
      if (cdp.hasOpenSocket()) {
        const swCleanup = cleanupCb ? cleanupCb().catch(() => {}) : Promise.resolve();
        const closeChildren = swCleanup.then(async () => {
          const children = ownedChildrenToClose.filter(
            (cid) => cid !== targetInfo?.targetId && !host.ownPrimaryTargetIds.has(cid),
          );
          if (children.length > 0) {
            await Promise.allSettled(
              children.map((cid) => cdp.sendRoot('Target.closeTarget', { targetId: cid }).catch(() => {})),
            );
          }
        });
        const closeTab = closeChildren.then(() => (
          targetInfo?.targetId
            ? cdp.sendRoot('Target.closeTarget', { targetId: targetInfo.targetId }).catch(() => cdp.send('Page.close').catch(() => {}))
            : cdp.send('Page.close').catch(() => {})
        ));
        const cleanupPromise: Promise<void> = closeTab
          .then(() => undefined, () => undefined)
          .finally(() => {
            cdp.close();
            closeHttpTargets();
            host.pendingCloseCleanups.delete(cleanupPromise);
          });
        host.pendingCloseCleanups.add(cleanupPromise);
      } else {
        // Always run cleanupCb even when the CDP socket is already closed so ownPrimaryTargetClaimCallbacks
        // and page closures are unregistered immediately and never leaked.
        if (cleanupCb) {
          void cleanupCb().catch(() => {});
        }
        cdp.close();
        closeHttpTargets();
      }
    } else if (cleanupCb) {
      void cleanupCb().catch(() => {});
    }
    const wasOpen = host.pages.delete(pageId);
    if (page) host.pageClosed(page, openedBy);
    return wasOpen;
  }

  /** Close all open browser pages owned by `sessionId` and disarm any live guard material armed for `sessionId`. */
export function closePagesForSessionImpl(
  host: BrowserControllerHost,
  sessionId: string): number {
    let closed = 0;
    for (const [pageId, page] of [...host.pages.entries()]) {
      const armedSids = host.armedSessionsByPage.get(pageId);
      if (page.sessionId === sessionId) {
        if (closePageImpl(host, pageId)) closed += 1;
      } else if (armedSids?.has(sessionId)) {
        host.bumpSecretContainmentEpoch(pageId);
        host.guard.disarm(sessionId, pageId);
        armedSids.delete(sessionId);
        if (armedSids.size === 0) host.armedSessionsByPage.delete(pageId);
      }
    }
    return closed;
  }

export async function clearPagesImpl(
  host: BrowserControllerHost,): Promise<void> {
    host.incrementClearGen();
    for (const inFlight of [...host.inFlightCdpOpens]) {
      inFlight.close();
    }
    host.inFlightCdpOpens.clear();
    for (const id of [...host.pages.keys()]) {
      closePageImpl(host, id);
    }
    if (host.pendingCloseCleanups.size > 0) {
      await Promise.race([
        Promise.allSettled([...host.pendingCloseCleanups]),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 2_000);
          unrefTimer(t);
        }),
      ]);
      host.pendingCloseCleanups.clear();
    }
    for (const cdp of [...host.cdpClients.values()]) {
      cdp.close();
    }
    host.cdpClients.clear();
    host.cdpTargetIds.clear();
    host.ownPrimaryTargetIds.clear();
    host.ownPrimaryTargetClaimCallbacks.clear();
    host.childTargetOwners.clear();
    host.rebindingBlockedHosts.clear();
    host.pageCleanupCallbacks.clear();
    host.internalControlSelectors.clear();
    host.controlFrames.clear();
    host.controlRefs.clear();
    host.fieldKinds.clear();
    host.cardMarks.clear();
    host.pageTrails.clear();
    host.pageTexts.clear();
    host.openedTabs.clear();
    host.blockedConnections.clear();
    host.secretFilledPages.clear();
    host.secretFilledSelectorsByPage.clear();
    host.incrementSecretContainmentEpochSeq();
    host.secretContainmentEpochByPage.clear();
    host.controlSnapshots.clear();
    await host.chromiumManager.shutdown().catch(() => {});
  }
