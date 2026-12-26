import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  freeSpaceIn,
  freeText,
  isDiskFull,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  readBoundedTextStrict,
  resolveSafePublicDestination,
  sizeText,
  STUCK_AFTER_MS,
  whyDiskFull,
  whyNoRoom,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { RELEASE_PROGRAMS, unpackedSize, unpackedSizeIn, unpackReleaseArchive } from './archive-extract.ts';
import {
  compareVersions,
  formatReceiptTimestamp,
  normalizeVersion,
  parseSemver,
  updateDone,
  updateFailed,
  type BootReceipt,
} from './boot-rollback.ts';
import { reasonIn } from './checkout-update.ts';
import { dropInstallation, endInstallation, newWorkFolder, putInPlace, removeLeftovers, stageOf, type Installation } from './program-places.ts';
import { firstChars, unrefTimer } from '@goodvibes/contracts';
import { runCommand } from '@goodvibes/driver-core';

export { compareVersions };

export type ReleaseAssetFormat = 'tar.gz' | 'raw';

export interface ReleaseAssetManifest {
  readonly version: string;
  readonly assetUrl: string;
  readonly sha256: string;
  /** How many bytes it has, when the release page states it. */
  readonly size?: number | undefined;
  readonly assetName?: string | undefined;
  readonly format?: ReleaseAssetFormat | undefined;
}

export function defaultReleaseAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  return `goodvibes-v4-${platform}-${arch}.tar.gz`;
}

function legacyRawAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  return `goodvibes-${platform}-${arch}`;
}

function detectReleaseAssetFormat(
  assetUrl: string,
  assetName?: string,
  explicitFormat?: unknown,
): ReleaseAssetFormat {
  if (explicitFormat === 'tar.gz' || explicitFormat === 'raw') {
    return explicitFormat;
  }
  const candidates: string[] = [];
  if (assetName) {
    candidates.push(assetName.toLowerCase());
  }
  try {
    candidates.push(new URL(assetUrl).pathname.toLowerCase());
  } catch {
    candidates.push(assetUrl.toLowerCase());
  }
  for (const candidate of candidates) {
    if (candidate.endsWith('.tar.gz') || candidate.endsWith('.tgz')) return 'tar.gz';
  }
  return 'raw';
}

export type UpdateState =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'deferred-busy'
  | 'held-rejected'
  | 'downloading'
  | 'applying'
  | 'restarting'
  | 'handover-incomplete'
  | 'error';

export interface DaemonUpdateStatus {
  readonly enabled: boolean;
  readonly state: UpdateState;
  readonly currentVersion: string;
  readonly latestVersion?: string | undefined;
  readonly rejectedVersion?: string | null | undefined;
  readonly activeWork?: readonly string[] | undefined;
  readonly lastCheckedAt?: number | undefined;
  readonly lastError?: string | undefined;
  readonly lastReceipt?: BootReceipt | undefined;
  readonly paused: boolean;
}

export type UpdateCheckOutcome =
  | { readonly status: 'disabled' }
  | { readonly status: 'paused' }
  | { readonly status: 'up-to-date'; readonly latestVersion: string }
  | { readonly status: 'held-rejected'; readonly version: string }
  | { readonly status: 'deferred-busy'; readonly version: string; readonly activeWork: readonly string[] }
  | { readonly status: 'updated'; readonly fromVersion: string; readonly toVersion: string; readonly receipt: BootReceipt }
  | { readonly status: 'handover-incomplete'; readonly fromVersion: string; readonly toVersion: string; readonly reason: string }
  | { readonly status: 'error'; readonly error: string; readonly alerted: boolean };

export type UpdaterFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface DaemonAutoUpdaterOptions {
  readonly enabled?: boolean | undefined;
  readonly currentVersion: string;
  readonly binaryPath?: string | undefined;
  readonly assetName?: string | undefined;
  readonly releasesLatestUrl?: string | undefined;
  readonly releasesUrlNow?: (() => string | undefined) | undefined;
  readonly checkIntervalMs?: number | undefined;
  readonly firstCheckDelayMs?: number | undefined;
  readonly busyRetryMs?: number | undefined;
  readonly failureQuietWindowMs?: number | undefined;
  readonly maxMetadataBytes?: number | undefined;
  /** The free space on the disk of a folder, in bytes. */
  readonly freeSpaceIn?: ((folder: string) => number | undefined) | undefined;
  /** What the first start of the new version will take on that disk besides, in bytes. */
  readonly firstStartNeeds?: ((folder: string) => number) | undefined;
  /** Where that start writes. It can be on another disk than the programs. */
  readonly dataDir?: string | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly isIdle: () => boolean;
  readonly describeActiveWork?: (() => readonly string[]) | undefined;
  readonly getRejectedVersion?: (() => string | null) | undefined;
  readonly fetchImpl?: UpdaterFetchLike | undefined;
  readonly now?: (() => number) | undefined;
  readonly stopGracefully?: (() => Promise<void> | void) | undefined;
  readonly requestRestart?: (() => Promise<{ readonly ok: boolean; readonly reason?: string }> | { readonly ok: boolean; readonly reason?: string }) | undefined;
  readonly onInstalled?: ((fromVersion: string, toVersion: string) => void) | undefined;
  readonly onIncompleteHandover?: ((reason: string, stopStarted: boolean) => void) | undefined;
  readonly onReceipt?: ((receipt: BootReceipt) => void) | undefined;
  readonly onStateChange?: ((status: DaemonUpdateStatus) => void) | undefined;
  readonly beforeTargetSwap?: ((targetPath: string) => void) | undefined;
}

/** Where a user's own request looks when no other feed is set. Automatic updates need the setting. */
const DEFAULT_RELEASES_URL = 'https://api.github.com/repos/mgd34msu/goodvibes/releases/latest';
const IDLE_LOOK_MS = 1_000;
const DEFAULT_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_FIRST_CHECK_DELAY_MS = 30_000;
const DEFAULT_BUSY_RETRY_MS = 60_000;
const DEFAULT_FAILURE_QUIET_WINDOW_MS = 6 * 60 * 60 * 1000;
const DEFAULT_MAX_METADATA_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 5;
/** For a request to be answered. */
const ANSWER_WITHIN_MS = 30_000;
/** A download may take as long as it takes, but it ends when nothing more arrives. */
const NOTHING_ARRIVED_MS = 60_000;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const sizeOrNone = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;

function extractSha256ForAsset(checksumsText: string, assetName: string): string | null {
  for (const line of checksumsText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(trimmed);
    if (!match) continue;
    const digest = match[1]!.toLowerCase();
    const file = match[2]!.trim().replace(/^\.\//, '');
    if (file === assetName || file.endsWith(`/${assetName}`)) {
      return digest;
    }
  }
  return null;
}

/** The files of a release come and are exchanged one after the other, so for a moment they need not belong together. */
const BEING_PUBLISHED = 'If the release is being published right now, try again in a few minutes';
const BEING_REPLACED = 'It arrived damaged, or the files of the release are being replaced right now. Try again in a few minutes';

function assertValidSha256Hex(sha256: string, assetName: string): string {
  const normalized = sha256.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalized)) {
    throw new Error(`Invalid SHA-256 checksum format for "${assetName}"`);
  }
  return normalized;
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/**
 * Self-updating daemon loop with:
 * - SSRF-safe DNS-resolved URL validation, manual redirect validation (max 5 hops), and strict body byte caps;
 * - pre-download AND synchronous pre-swap idle checks (never disrupts active turns);
 * - SHA-256 verification before atomic live swap preserving `<binaryPath>.previous` + `.previous.version`;
 * - rejected-version hold so crash-looping releases are never reinstalled;
 * - bounded orderly stop + restart handover with incomplete-handover pause guard;
 * - quiet-window failure alerting + explicit recovery receipts (only emitted on true end-to-end recovery).
 */
export class DaemonAutoUpdater {
  private readonly explicitEnabled?: boolean | undefined;
  private readonly explicitAssetName: boolean;
  private readonly currentVersion: string;
  private readonly binaryPath?: string | undefined;
  private readonly assetName: string;
  private readonly releasesLatestUrl?: string | undefined;
  private readonly releasesUrlNow?: (() => string | undefined) | undefined;
  private readonly checkIntervalMs: number;
  private readonly firstCheckDelayMs: number;
  private readonly busyRetryMs: number;
  private readonly failureQuietWindowMs: number;
  private readonly maxMetadataBytes: number;
  private readonly freeSpaceIn: (folder: string) => number | undefined;
  private readonly firstStartNeeds: (folder: string) => number;
  private readonly dataDir?: string | undefined;
  private readonly dnsLookupFn?: DnsLookupFn | undefined;
  private readonly isIdle: () => boolean;
  private readonly describeActiveWork?: (() => readonly string[]) | undefined;
  private readonly getRejectedVersion?: (() => string | null) | undefined;
  private readonly fetchImpl: UpdaterFetchLike;
  private readonly now: () => number;
  private readonly stopGracefully?: (() => Promise<void> | void) | undefined;
  private readonly requestRestart?: (() => Promise<{ readonly ok: boolean; readonly reason?: string }> | { readonly ok: boolean; readonly reason?: string }) | undefined;
  private readonly onInstalled?: ((fromVersion: string, toVersion: string) => void) | undefined;
  private readonly onIncompleteHandover?: ((reason: string, stopStarted: boolean) => void) | undefined;
  private readonly onReceipt?: ((receipt: BootReceipt) => void) | undefined;
  private readonly onStateChange?: ((status: DaemonUpdateStatus) => void) | undefined;
  private readonly beforeTargetSwap?: ((targetPath: string) => void) | undefined;

  private state: UpdateState = 'idle';
  private latestVersion?: string | undefined;
  private activeWork?: readonly string[] | undefined;
  private lastCheckedAt?: number | undefined;
  private lastError?: string | undefined;
  private lastReceipt?: BootReceipt | undefined;
  private paused = false;
  private scheduleSuspended = false;
  private checkingPromise: Promise<UpdateCheckOutcome> | null = null;
  /** The user has asked for the update that runs: it waits for running replies instead of being put off. */
  private request: { readonly onState: (status: DaemonUpdateStatus) => void } | undefined;
  /** The last download that cannot be used here. */
  private unusable: { readonly sha256: string; readonly reason: string } | undefined;
  /** The room the last archive needs to be unpacked. */
  private unpacked: { readonly sha256: string; readonly bytes: number } | undefined;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private readonly stopAbortController = new AbortController();

  // Quiet-window failure deduplication state
  private lastAlertedError?: string | undefined;
  private lastAlertedAt?: number | undefined;

  constructor(options: DaemonAutoUpdaterOptions) {
    this.explicitEnabled = options.enabled;
    this.explicitAssetName = options.assetName !== undefined;
    this.currentVersion = options.currentVersion;
    this.binaryPath = options.binaryPath;
    this.assetName = options.assetName ?? defaultReleaseAssetName();
    this.releasesLatestUrl = options.releasesLatestUrl;
    this.releasesUrlNow = options.releasesUrlNow;
    this.checkIntervalMs = Math.max(1_000, options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS);
    this.firstCheckDelayMs = Math.max(0, options.firstCheckDelayMs ?? DEFAULT_FIRST_CHECK_DELAY_MS);
    this.busyRetryMs = Math.max(1_000, options.busyRetryMs ?? DEFAULT_BUSY_RETRY_MS);
    this.failureQuietWindowMs = Math.max(0, options.failureQuietWindowMs ?? DEFAULT_FAILURE_QUIET_WINDOW_MS);
    this.maxMetadataBytes = Math.max(1024, options.maxMetadataBytes ?? DEFAULT_MAX_METADATA_BYTES);
    this.freeSpaceIn = options.freeSpaceIn ?? freeSpaceIn;
    this.firstStartNeeds = options.firstStartNeeds ?? (() => 0);
    this.dataDir = options.dataDir;
    this.dnsLookupFn = options.dnsLookupFn;
    this.isIdle = options.isIdle;
    this.describeActiveWork = options.describeActiveWork;
    this.getRejectedVersion = options.getRejectedVersion;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? (() => Date.now());
    this.stopGracefully = options.stopGracefully;
    this.requestRestart = options.requestRestart;
    this.onInstalled = options.onInstalled;
    this.onIncompleteHandover = options.onIncompleteHandover;
    this.onReceipt = options.onReceipt;
    this.onStateChange = options.onStateChange;
    this.beforeTargetSwap = options.beforeTargetSwap;
  }

  private resolveFeedUrl(): string | undefined {
    return this.releasesUrlNow ? this.releasesUrlNow() : this.releasesLatestUrl;
  }

  isEnabled(): boolean {
    if (this.explicitEnabled !== undefined) return this.explicitEnabled;
    return Boolean(this.resolveFeedUrl() && this.binaryPath);
  }

  getStatus(): DaemonUpdateStatus {
    return {
      enabled: this.isEnabled(),
      state: this.state,
      currentVersion: this.currentVersion,
      ...(this.latestVersion !== undefined ? { latestVersion: this.latestVersion } : {}),
      rejectedVersion: this.getRejectedVersion?.() ?? null,
      ...(this.activeWork !== undefined ? { activeWork: this.activeWork } : {}),
      ...(this.lastCheckedAt !== undefined ? { lastCheckedAt: this.lastCheckedAt } : {}),
      ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
      ...(this.lastReceipt !== undefined ? { lastReceipt: this.lastReceipt } : {}),
      paused: this.paused,
    };
  }

  private setState(next: UpdateState): void {
    this.state = next;
    this.onStateChange?.(this.getStatus());
    this.request?.onState(this.getStatus());
  }

  private emitReceipt(receipt: BootReceipt): void {
    this.lastReceipt = receipt;
    this.onReceipt?.(receipt);
  }

  start(): void {
    this.scheduleSuspended = false;
    if (!this.isEnabled() || this.stopped || this.paused || this.timer) return;
    this.scheduleNext(this.firstCheckDelayMs);
  }

  /** Suspend scheduled checks (e.g. when `update.releasesUrl` is cleared at runtime) without permanently disabling `start()` or altering post-swap `paused`. */
  pause(): void {
    this.scheduleSuspended = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Permanently stop the updater during daemon shutdown. */
  stop(): void {
    this.stopped = true;
    if (!this.stopAbortController.signal.aborted) {
      this.stopAbortController.abort(new Error('Auto-updater stopped'));
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped || this.paused || this.scheduleSuspended || !this.isEnabled()) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.stopped || this.paused || this.scheduleSuspended || !this.isEnabled()) return;
      void this.checkNow()
        .then((outcome) => {
          if (this.stopped || this.paused || this.scheduleSuspended || !this.isEnabled()) return;
          const nextDelay = outcome.status === 'deferred-busy' ? this.busyRetryMs : this.checkIntervalMs;
          this.scheduleNext(nextDelay);
        })
        .catch(() => {
          if (!this.stopped && !this.paused && !this.scheduleSuspended && this.isEnabled()) {
            this.scheduleNext(this.checkIntervalMs);
          }
        });
    }, Math.max(10, delayMs));
    unrefTimer(this.timer);
  }

  private async resolvePublicHttpsUrl(url: string): Promise<{ readonly url: URL; readonly addresses: readonly string[] }> {
    const usePinnedRealSocket = this.fetchImpl === fetch;
    if (this.dnsLookupFn) {
      return resolveSafePublicDestination(url, this.dnsLookupFn, { requireHttps: true });
    }
    if (!usePinnedRealSocket) {
      return resolveSafePublicDestination(url, async () => [{ address: '93.184.216.34' }], { requireHttps: true });
    }
    return resolveSafePublicDestination(url, undefined, { requireHttps: true });
  }

  /** `patience` ends the request in place of the usual time for an answer. */
  private async fetchSafe(url: string, label: string, headers: Record<string, string>, patience?: AbortSignal): Promise<Response> {
    const usePinnedRealSocket = this.fetchImpl === fetch;
    let current = await this.resolvePublicHttpsUrl(url);
    const initialOrigin = current.url.origin;
    const visited = new Set<string>([current.url.toString()]);
    let activeHeaders = { ...headers };
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      if (this.stopped) {
        throw new Error('Auto-updater stopped');
      }
      const signal = AbortSignal.any([patience ?? AbortSignal.timeout(ANSWER_WITHIN_MS), this.stopAbortController.signal]);
      const res = usePinnedRealSocket && current.addresses.length > 0
        ? await pinnedHttpRequestAnyAddress(current.url, current.addresses, {
            method: 'GET',
            headers: activeHeaders,
            signal,
          })
        : await this.fetchImpl(current.url.toString(), {
            headers: activeHeaders,
            redirect: 'manual',
            signal,
          });
      if (!isRedirectStatus(res.status)) {
        return res;
      }
      const location = res.headers.get('location');
      await res.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error(`${label} returned redirect HTTP ${res.status} without Location header`);
      }
      if (hop === MAX_REDIRECT_HOPS) {
        throw new Error(`${label} exceeded maximum redirect hops (${MAX_REDIRECT_HOPS})`);
      }
      const nextRaw = new URL(location, current.url).toString();
      const validatedNext = await this.resolvePublicHttpsUrl(nextRaw);
      const nextStr = validatedNext.url.toString();
      if (visited.has(nextStr)) {
        throw new Error(`${label} redirect loop detected`);
      }
      if (validatedNext.url.origin !== initialOrigin) {
        const cleaned: Record<string, string> = {};
        for (const [k, v] of Object.entries(activeHeaders)) {
          const lower = k.toLowerCase();
          if (
            lower === 'host'
            || lower === 'authorization'
            || lower === 'proxy-authorization'
            || lower === 'cookie'
            || lower === 'x-api-key'
            || lower === 'x-goog-api-key'
            || lower === 'x-auth-token'
          ) {
            continue;
          }
          cleaned[k] = v;
        }
        activeHeaders = cleaned;
      }
      visited.add(nextStr);
      current = validatedNext;
    }
    throw new Error(`${label} redirect resolution failed`);
  }

  private async resolveLatestManifest(feedUrl: string): Promise<ReleaseAssetManifest> {
    const res = await this.fetchSafe(feedUrl, 'update.releasesUrl', {
      Accept: 'application/json',
      'User-Agent': `goodvibes-daemon/${this.currentVersion}`,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Release feed returned HTTP ${res.status}`);
    }
    const rawJson = await readBoundedJsonStrict(res, this.maxMetadataBytes, 'Release feed');
    if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
      throw new Error('Release feed must return a JSON object');
    }
    const data = rawJson as Record<string, unknown>;
    const rawVersion = typeof data['version'] === 'string'
      ? data['version']
      : typeof data['tag_name'] === 'string'
        ? data['tag_name']
        : '';
    if (!rawVersion) {
      throw new Error('Release feed missing version/tag_name');
    }
    const version = normalizeVersion(rawVersion);
    if (!parseSemver(version)) {
      throw new Error(`Release feed returned invalid semver version "${rawVersion}"`);
    }

    // Direct manifest format: { version, assetUrl, sha256, size?, assetName?, format? }
    if (typeof data['assetUrl'] === 'string' && typeof data['sha256'] === 'string') {
      const safeAssetUrl = (await this.resolvePublicHttpsUrl(data['assetUrl'])).url.toString();
      const manifestAssetName = typeof data['assetName'] === 'string' && data['assetName'].trim()
        ? data['assetName'].trim()
        : undefined;
      const format = detectReleaseAssetFormat(safeAssetUrl, manifestAssetName, data['format']);
      return {
        version,
        assetUrl: safeAssetUrl,
        sha256: assertValidSha256Hex(data['sha256'], manifestAssetName ?? this.assetName),
        size: sizeOrNone(data['size']),
        ...(manifestAssetName !== undefined ? { assetName: manifestAssetName } : {}),
        format,
      };
    }

    // GitHub releases API format: { tag_name, assets: [{ name, browser_download_url, size, sha256? }] }
    const assets = Array.isArray(data['assets']) ? (data['assets'] as Array<Record<string, unknown>>) : [];
    let matchedAssetName = this.assetName;
    let target = assets.find((a) => a['name'] === this.assetName);
    if (!target && !this.explicitAssetName) {
      const legacyName = legacyRawAssetName();
      const legacyTarget = assets.find((a) => a['name'] === legacyName);
      if (legacyTarget) {
        target = legacyTarget;
        matchedAssetName = legacyName;
      }
    }
    if (!target || typeof target['browser_download_url'] !== 'string') {
      throw new Error(`${version} has no file ${this.assetName}, which this computer needs. ${BEING_PUBLISHED}`);
    }
    const safeAssetUrl = (await this.resolvePublicHttpsUrl(target['browser_download_url'])).url.toString();
    let sha256 = typeof target['sha256'] === 'string' ? target['sha256'].trim().toLowerCase() : '';
    if (!sha256 && typeof target['digest'] === 'string' && target['digest'].startsWith('sha256:')) {
      sha256 = target['digest'].slice('sha256:'.length).trim().toLowerCase();
    }
    if (!sha256) {
      const sumsAsset =
        assets.find((a) => a['name'] === 'SHA256SUMS.txt')
        ?? assets.find((a) => a['name'] === 'SHA256SUMS')
        ?? assets.find((a) => a['name'] === 'checksums.txt');
      if (!sumsAsset || typeof sumsAsset['browser_download_url'] !== 'string') {
        throw new Error(`${version} has no checksum of ${matchedAssetName}. ${BEING_PUBLISHED}`);
      }
      const sumsRes = await this.fetchSafe(sumsAsset['browser_download_url'], 'update.checksumsUrl', {
        'User-Agent': `goodvibes-daemon/${this.currentVersion}`,
      });
      if (!sumsRes.ok) {
        await sumsRes.body?.cancel().catch(() => {});
        throw new Error(`the server answered with HTTP ${sumsRes.status} for the checksums of ${version}. ${BEING_PUBLISHED}`);
      }
      const sumsText = await readBoundedTextStrict(sumsRes, this.maxMetadataBytes, 'Checksum manifest');
      const parsedDigest = extractSha256ForAsset(sumsText, matchedAssetName);
      if (!parsedDigest) {
        throw new Error(`${version} has no checksum of ${matchedAssetName}. ${BEING_PUBLISHED}`);
      }
      sha256 = parsedDigest;
    }
    return {
      version,
      assetUrl: safeAssetUrl,
      sha256: assertValidSha256Hex(sha256, matchedAssetName),
      size: sizeOrNone(target['size']),
      assetName: matchedAssetName,
      format: detectReleaseAssetFormat(safeAssetUrl, matchedAssetName),
    };
  }

  async checkNow(): Promise<UpdateCheckOutcome> {
    if (this.stopped) return { status: 'disabled' };
    if (!this.isEnabled()) return { status: 'disabled' };
    if (this.paused) return { status: 'paused' };
    if (this.checkingPromise) return this.checkingPromise;
    this.checkingPromise = this.runCheckInternal(this.resolveFeedUrl()).finally(() => {
      this.checkingPromise = null;
    });
    return this.checkingPromise;
  }

  private feedForUser(): string {
    if (!this.binaryPath) throw new Error('GoodVibes can only update itself when it was installed from a release or runs from its Git checkout');
    return this.resolveFeedUrl() ?? this.releasesLatestUrl ?? DEFAULT_RELEASES_URL;
  }

  /** The newest release for this computer, also while automatic updates are off. */
  async newestVersion(): Promise<string> {
    const { version } = await this.resolveLatestManifest(this.feedForUser());
    this.latestVersion = version;
    return version;
  }

  /** The user's own request: it works while automatic updates are off, and waits for running replies. */
  async installNow(onState: (status: DaemonUpdateStatus) => void): Promise<UpdateCheckOutcome> {
    const feedUrl = this.feedForUser();
    while (this.checkingPromise) await this.checkingPromise.catch(() => {});
    if (this.stopped) return { status: 'disabled' };
    if (this.paused) return { status: 'paused' };
    this.request = { onState };
    this.checkingPromise = this.runCheckInternal(feedUrl).finally(() => {
      this.checkingPromise = null;
      this.request = undefined;
    });
    return this.checkingPromise;
  }

  canRestart(): boolean {
    return this.requestRestart !== undefined;
  }

  /** Whether the update has to be put off for running work; the user's own request waits for it here instead. */
  private async mustPutOff(): Promise<boolean> {
    while (!this.isIdle()) {
      this.activeWork = this.describeActiveWork?.() ?? ['active-turn'];
      this.setState('deferred-busy');
      if (!this.request || this.stopped) return true;
      await new Promise((resolve) => setTimeout(resolve, IDLE_LOOK_MS));
    }
    return false;
  }

  private recordRecoveryIfNeeded(): void {
    if (this.lastAlertedError !== undefined) {
      const ts = this.now();
      this.lastAlertedError = undefined;
      this.lastAlertedAt = undefined;
      this.lastError = undefined;
      try {
        this.emitReceipt({
          at: ts,
          kind: 'update-recovered',
          message: `Auto-updater recovered at ${formatReceiptTimestamp(ts)}`,
        });
      } catch (err) {
        console.warn(`[goodvibes-daemon] That updates work again could not be written down: ${messageOf(err)}`);
      }
    } else {
      this.lastError = undefined;
    }
  }

  /** Starts a new program once, before it takes the place of the old one. Throws when it cannot run here or is another version. */
  private async expectRunning(path: string, name: string, { version, sha256 }: ReleaseAssetManifest): Promise<void> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
    let why: string | undefined;
    try {
      const { exitCode, stdout, stderr, stopped } = await runCommand([path, '--version'], {
        env,
        signal: this.stopAbortController.signal,
        stuckAfterMs: STUCK_AFTER_MS,
      });
      const answer = stdout.trim();
      if (stopped || exitCode !== 0) {
        why = `does not run on this computer: ${stopped ? 'it does not answer' : reasonIn(stderr.replaceAll(`${path}: `, '')) ?? `it ended with ${exitCode}`}`;
      } else if (normalizeVersion(answer.split(/\s+/).at(-1) ?? '') !== version) {
        why = `is not ${version}: it says ${answer ? `"${firstChars(answer, 100)}"` : 'nothing'}`;
      }
    } catch (err) {
      why = `cannot be started on this computer: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (why === undefined) return;
    throw this.cannotUse(sha256, `the new ${name} ${why}. ${this.currentVersion} stays`);
  }

  /** The same download would not do another time either. */
  private cannotUse(sha256: string, reason: string): Error {
    if (!this.stopped) this.unusable = { sha256, reason };
    return new Error(reason);
  }

  private expectRoom(folder: string, bytes: number, version: string): void {
    const needed = bytes + this.firstStartNeeds(folder);
    const free = this.freeSpaceIn(folder);
    if (free === undefined || free >= needed) return;
    throw new Error(`there is not enough space on the disk: ${version} needs ${sizeText(needed)} in ${folder}, and ${freeText(free)} are free. ${this.currentVersion} stays`);
  }

  /** The room an archive on the server needs to be unpacked. Undefined when the server doesn't give the end of a file by itself. */
  private async unpackedOnServer(assetUrl: string, size: number): Promise<number | undefined> {
    try {
      const response = await this.fetchSafe(assetUrl, 'update.assetUrl', {
        'User-Agent': `goodvibes-daemon/${this.currentVersion}`,
        Range: `bytes=${size - 4}-${size - 1}`,
      });
      if (response.status !== 206 || response.headers.get('content-length') !== '4') {
        await response.body?.cancel();
        return undefined;
      }
      return unpackedSizeIn(Buffer.from(await response.arrayBuffer()), size);
    } catch {
      return undefined;
    }
  }

  /** Fetches the release into a new file. Throws when it is not what the release page says. */
  private async download({ assetUrl, assetName, format, sha256, size: stated, version }: ReleaseAssetManifest, path: string): Promise<void> {
    const silence = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waitForMore = (): void => {
      clearTimeout(timer);
      timer = setTimeout(
        () => silence.abort(new Error(`the download stopped: nothing more has arrived for ${NOTHING_ARRIVED_MS / 1_000} seconds`)),
        NOTHING_ARRIVED_MS,
      );
    };
    waitForMore();
    try {
      const response = await this.fetchSafe(assetUrl, 'update.assetUrl', { 'User-Agent': `goodvibes-daemon/${this.currentVersion}` }, silence.signal);
      if (!response.ok) throw new Error(`the server answered with HTTP ${response.status} for the download. ${BEING_PUBLISHED}`);
      const size = stated ?? sizeOrNone(Number(response.headers.get('content-length')));
      if (size !== undefined && size > 4 && this.unpacked?.sha256 !== sha256 && (format ?? detectReleaseAssetFormat(assetUrl, assetName)) !== 'raw') {
        const bytes = await this.unpackedOnServer(assetUrl, size);
        if (bytes !== undefined) this.unpacked = { sha256, bytes };
        waitForMore();
      }
      // The folder of the programs. The one this goes into is only there meanwhile.
      this.expectRoom(dirname(dirname(path)), (size ?? 0) + (this.unpacked?.sha256 === sha256 ? this.unpacked.bytes : 0), version);
      const hash = createHash('sha256');
      let arrived = 0;
      const file = await open(path, 'wx', 0o755);
      try {
        const reader = response.body?.getReader();
        for (let next = await reader?.read(); next && !next.done; next = await reader?.read()) {
          if (this.stopped) throw new Error('Auto-updater stopped');
          waitForMore();
          const { value } = next;
          arrived += value.byteLength;
          if (size !== undefined && arrived > size) throw new Error(`the download is bigger than the release says. ${BEING_REPLACED}`);
          hash.update(value);
          for (let written = 0; written < value.byteLength;) written += (await file.write(value, written)).bytesWritten;
        }
        await file.sync();
      } finally {
        await file.close();
      }
      const actual = hash.digest('hex');
      if (actual !== sha256) throw new Error(`the download does not match its SHA-256 checksum. ${BEING_REPLACED}`);
    } catch (err) {
      // Nothing more of it is wanted.
      silence.abort(err);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private async runCheckInternal(feedUrl: string | undefined): Promise<UpdateCheckOutcome> {
    if (!feedUrl || !this.binaryPath) {
      return { status: 'disabled' };
    }
    this.setState('checking');
    this.lastCheckedAt = this.now();

    let manifest: ReleaseAssetManifest;
    try {
      manifest = await this.resolveLatestManifest(feedUrl);
    } catch (err) {
      if (this.stopped) return { status: 'disabled' };
      return this.handleFailure(err instanceof Error ? err.message : String(err));
    }
    if (this.stopped) return { status: 'disabled' };

    this.latestVersion = manifest.version;

    if (compareVersions(manifest.version, this.currentVersion) <= 0) {
      this.recordRecoveryIfNeeded();
      this.activeWork = undefined;
      this.setState('up-to-date');
      return { status: 'up-to-date', latestVersion: manifest.version };
    }

    // Never re-install a release previously rejected by crash-loop rollback
    const rejected = this.getRejectedVersion?.() ?? null;
    if (rejected && normalizeVersion(rejected) === normalizeVersion(manifest.version)) {
      this.recordRecoveryIfNeeded();
      this.activeWork = undefined;
      this.setState('held-rejected');
      return { status: 'held-rejected', version: manifest.version };
    }

    // Downloading the same file every hour would not make it run. The user's own request tries it again.
    if (!this.request && this.unusable?.sha256 === manifest.sha256) return this.handleFailure(this.unusable.reason, manifest.version);

    // First idle gate: do not even download while the daemon has work in flight
    if (!this.request && !this.isIdle()) {
      this.activeWork = this.describeActiveWork?.() ?? ['active-turn'];
      this.setState('deferred-busy');
      return { status: 'deferred-busy', version: manifest.version, activeWork: this.activeWork };
    }

    this.setState('downloading');
    const binDir = dirname(this.binaryPath);
    const work = newWorkFolder();
    const workDir = join(binDir, work);
    const downloaded = join(workDir, 'download');
    let installation: Installation;
    try {
      mkdirSync(binDir, { recursive: true });
      removeLeftovers(binDir);
      mkdirSync(workDir, { mode: 0o700 });
      await this.download(manifest, downloaded);

      /** The outcome when the swap may not happen now. Nothing of the download stays then. */
      const mayNotSwap = async (): Promise<UpdateCheckOutcome | undefined> => {
        // The service may have been stopped, or a reply begun, in the meantime.
        const outcome: UpdateCheckOutcome | undefined = this.stopped
          ? { status: 'disabled' }
          : await this.mustPutOff()
            ? { status: 'deferred-busy', version: manifest.version, activeWork: this.activeWork ?? [] }
            : undefined;
        if (outcome) dropInstallation(binDir, work);
        return outcome;
      };
      // Extracting takes the processor from replies that run.
      const early = await mayNotSwap();
      if (early) return early;

      this.setState('applying');
      const stage = stageOf(binDir, work);
      const primaryBinName = basename(this.binaryPath);
      let programs: ReadonlyArray<{ readonly name: string; readonly stagedPath: string }>;
      if ((manifest.format ?? detectReleaseAssetFormat(manifest.assetUrl, manifest.assetName)) === 'raw') {
        chmodSync(downloaded, 0o755);
        mkdirSync(stage, { mode: 0o700 });
        renameSync(downloaded, join(stage, primaryBinName));
        programs = [{ name: primaryBinName, stagedPath: join(stage, primaryBinName) }];
      } else {
        // The checksum is right, so it is the release as it was published: it may be as big as it is, when there is room for it.
        this.unpacked = { sha256: manifest.sha256, bytes: unpackedSize(downloaded) };
        this.expectRoom(binDir, this.unpacked.bytes, manifest.version);
        ({ binaries: programs } = await unpackReleaseArchive(downloaded, stage).catch((err: NodeJS.ErrnoException) => {
          // The disk failed, not the archive.
          throw err.code?.startsWith('E') ? err : this.cannotUse(manifest.sha256, `the archive of ${manifest.version} cannot be used: ${messageOf(err)}. ${this.currentVersion} stays`);
        }));
        const requiredBinName = RELEASE_PROGRAMS.has(primaryBinName) ? primaryBinName : 'goodvibes-daemon';
        if (!programs.some(({ name }) => name === requiredBinName)) {
          throw this.cannotUse(manifest.sha256, `the archive of ${manifest.version} cannot be used: ${requiredBinName} is missing in it. ${this.currentVersion} stays`);
        }
      }
      for (const { name, stagedPath } of programs) await this.expectRunning(stagedPath, name, manifest);
      const late = await mayNotSwap();
      if (late) return late;
      this.setState('applying');
      // What is still to be written is little, but without it the new version could not start.
      for (const folder of [binDir, this.dataDir ?? binDir]) {
        this.expectRoom(folder, 0, manifest.version);
        const problem = whyNoRoom(folder);
        if (problem !== undefined) throw new Error(`${problem}. ${this.currentVersion} stays`);
      }
      installation = { from: this.currentVersion, to: manifest.version, at: this.now(), work };
      putInPlace(binDir, primaryBinName, installation, this.beforeTargetSwap);
      this.paused = true;
    } catch (err) {
      // While what it has written still takes up the room it did not find.
      const needed = (manifest.size ?? 0) + (this.unpacked?.sha256 === manifest.sha256 ? this.unpacked.bytes : 0);
      const reason = isDiskFull(err) ? `${whyDiskFull(err, binDir, needed || undefined)}. ${this.currentVersion} stays` : messageOf(err);
      // What could not be taken back is for the next start.
      dropInstallation(binDir, work);
      if (this.stopped) {
        return { status: 'disabled' };
      }
      return this.handleFailure(reason, manifest.version);
    }

    // Post-swap hooks are strictly best-effort: the live binary is already swapped on disk and
    // `this.paused` remains `true` for the rest of this process so `<binary>.previous` can never be overwritten.
    const receipt = updateDone(this.currentVersion, manifest.version, installation.at);
    try {
      this.onInstalled?.(this.currentVersion, manifest.version);
      this.emitReceipt(receipt);
      endInstallation(binDir, installation);
    } catch {
      // Best-effort: never abort restart handover after live swap. The next start writes down what is missing
    }
    this.recordRecoveryIfNeeded();
    this.activeWork = undefined;

    // Never tear down the live daemon when no restart handover mechanism is configured — leave the
    // swapped binary on disk and surface `handover-incomplete` so the running daemon stays responsive!
    if (!this.requestRestart) {
      const reason = 'Binary updated on disk, but no service restart handover is configured; restart the daemon to activate the new version';
      this.paused = true;
      this.lastError = reason;
      this.setState('handover-incomplete');
      this.onIncompleteHandover?.(reason, false);
      return {
        status: 'handover-incomplete',
        fromVersion: this.currentVersion,
        toVersion: manifest.version,
        reason,
      };
    }

    if (this.stopped) {
      return { status: 'disabled' };
    }

    this.setState('restarting');

    // An orderly end, however long the storing takes, and the start of the new version. Any error pauses
    // the updater, so that nothing is installed twice.
    try {
      await this.stopGracefully?.();
      const handover = await this.requestRestart();
      if (!handover.ok) {
        const reason = handover.reason ?? 'Service restart handover was not acknowledged';
        this.paused = true;
        this.lastError = reason;
        this.setState('handover-incomplete');
        this.onIncompleteHandover?.(reason, true);
        return {
          status: 'handover-incomplete',
          fromVersion: this.currentVersion,
          toVersion: manifest.version,
          reason,
        };
      }
    } catch (handoverErr) {
      const reason = handoverErr instanceof Error ? handoverErr.message : String(handoverErr);
      this.paused = true;
      this.lastError = reason;
      this.setState('handover-incomplete');
      this.onIncompleteHandover?.(reason, true);
      return {
        status: 'handover-incomplete',
        fromVersion: this.currentVersion,
        toVersion: manifest.version,
        reason,
      };
    }

    return {
      status: 'updated',
      fromVersion: this.currentVersion,
      toVersion: manifest.version,
      receipt,
    };
  }

  /** `version` is the one that could not be installed; without it none was found. */
  private handleFailure(message: string, version?: string): UpdateCheckOutcome {
    const ts = this.now();
    this.lastError = message;
    this.setState('error');
    const withinQuietWindow =
      this.lastAlertedAt !== undefined
      && this.lastAlertedError === message
      && ts - this.lastAlertedAt < this.failureQuietWindowMs;
    if (!withinQuietWindow) {
      this.lastAlertedError = message;
      this.lastAlertedAt = ts;
      try {
        this.emitReceipt(version === undefined
          ? { at: ts, kind: 'update-error', message: `Auto-update check failed at ${formatReceiptTimestamp(ts)}: ${message}` }
          : updateFailed(version, message, this.currentVersion, ts));
      } catch (err) {
        // A full disk, say, which may be why it has failed.
        console.warn(`[goodvibes-daemon] That the update failed could not be written down: ${messageOf(err)}`);
      }
      return { status: 'error', error: message, alerted: true };
    }
    return { status: 'error', error: message, alerted: false };
  }
}
