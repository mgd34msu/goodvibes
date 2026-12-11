import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  assertSafeServiceBaseUrlResolved,
  readBoundedBytesStrict,
  readBoundedJsonStrict,
  readBoundedTextStrict,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import {
  compareVersions,
  formatReceiptTimestamp,
  normalizeVersion,
  writePreviousVersionSidecar,
  type BootReceipt,
} from './boot-rollback.ts';

export { compareVersions };

export interface ReleaseAssetManifest {
  readonly version: string;
  readonly assetUrl: string;
  readonly sha256: string;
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
  readonly handoverStopDeadlineMs?: number | undefined;
  readonly maxMetadataBytes?: number | undefined;
  readonly maxAssetBytes?: number | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly isIdle: () => boolean;
  readonly describeActiveWork?: (() => readonly string[]) | undefined;
  readonly getRejectedVersion?: (() => string | null) | undefined;
  readonly fetchImpl?: UpdaterFetchLike | undefined;
  readonly now?: (() => number) | undefined;
  readonly stopGracefully?: (() => Promise<void> | void) | undefined;
  readonly requestRestart?: (() => Promise<{ readonly ok: boolean; readonly reason?: string }> | { readonly ok: boolean; readonly reason?: string }) | undefined;
  readonly onInstalled?: ((fromVersion: string, toVersion: string) => void) | undefined;
  readonly onIncompleteHandover?: ((reason: string) => void) | undefined;
  readonly onReceipt?: ((receipt: BootReceipt) => void) | undefined;
  readonly onStateChange?: ((status: DaemonUpdateStatus) => void) | undefined;
}

const DEFAULT_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_FIRST_CHECK_DELAY_MS = 30_000;
const DEFAULT_BUSY_RETRY_MS = 60_000;
const DEFAULT_FAILURE_QUIET_WINDOW_MS = 6 * 60 * 60 * 1000;
const DEFAULT_HANDOVER_STOP_DEADLINE_MS = 60_000;
const DEFAULT_MAX_METADATA_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_ASSET_BYTES = 256 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 5;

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
  private readonly currentVersion: string;
  private readonly binaryPath?: string | undefined;
  private readonly assetName: string;
  private readonly releasesLatestUrl?: string | undefined;
  private readonly releasesUrlNow?: (() => string | undefined) | undefined;
  private readonly checkIntervalMs: number;
  private readonly firstCheckDelayMs: number;
  private readonly busyRetryMs: number;
  private readonly failureQuietWindowMs: number;
  private readonly handoverStopDeadlineMs: number;
  private readonly maxMetadataBytes: number;
  private readonly maxAssetBytes: number;
  private readonly dnsLookupFn?: DnsLookupFn | undefined;
  private readonly isIdle: () => boolean;
  private readonly describeActiveWork?: (() => readonly string[]) | undefined;
  private readonly getRejectedVersion?: (() => string | null) | undefined;
  private readonly fetchImpl: UpdaterFetchLike;
  private readonly now: () => number;
  private readonly stopGracefully?: (() => Promise<void> | void) | undefined;
  private readonly requestRestart?: (() => Promise<{ readonly ok: boolean; readonly reason?: string }> | { readonly ok: boolean; readonly reason?: string }) | undefined;
  private readonly onInstalled?: ((fromVersion: string, toVersion: string) => void) | undefined;
  private readonly onIncompleteHandover?: ((reason: string) => void) | undefined;
  private readonly onReceipt?: ((receipt: BootReceipt) => void) | undefined;
  private readonly onStateChange?: ((status: DaemonUpdateStatus) => void) | undefined;

  private state: UpdateState = 'idle';
  private latestVersion?: string | undefined;
  private activeWork?: readonly string[] | undefined;
  private lastCheckedAt?: number | undefined;
  private lastError?: string | undefined;
  private lastReceipt?: BootReceipt | undefined;
  private paused = false;
  private checkingPromise: Promise<UpdateCheckOutcome> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  // Quiet-window failure deduplication state
  private lastAlertedError?: string | undefined;
  private lastAlertedAt?: number | undefined;

  constructor(options: DaemonAutoUpdaterOptions) {
    this.explicitEnabled = options.enabled;
    this.currentVersion = options.currentVersion;
    this.binaryPath = options.binaryPath;
    this.assetName = options.assetName ?? `goodvibes-${process.platform}-${process.arch}`;
    this.releasesLatestUrl = options.releasesLatestUrl;
    this.releasesUrlNow = options.releasesUrlNow;
    this.checkIntervalMs = Math.max(1_000, options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS);
    this.firstCheckDelayMs = Math.max(0, options.firstCheckDelayMs ?? DEFAULT_FIRST_CHECK_DELAY_MS);
    this.busyRetryMs = Math.max(1_000, options.busyRetryMs ?? DEFAULT_BUSY_RETRY_MS);
    this.failureQuietWindowMs = Math.max(0, options.failureQuietWindowMs ?? DEFAULT_FAILURE_QUIET_WINDOW_MS);
    this.handoverStopDeadlineMs = Math.max(10, options.handoverStopDeadlineMs ?? DEFAULT_HANDOVER_STOP_DEADLINE_MS);
    this.maxMetadataBytes = Math.max(1024, options.maxMetadataBytes ?? DEFAULT_MAX_METADATA_BYTES);
    this.maxAssetBytes = Math.max(1024, options.maxAssetBytes ?? DEFAULT_MAX_ASSET_BYTES);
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
  }

  private resolveFeedUrl(): string | undefined {
    return this.releasesUrlNow?.() ?? this.releasesLatestUrl;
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
  }

  private emitReceipt(receipt: BootReceipt): void {
    this.lastReceipt = receipt;
    this.onReceipt?.(receipt);
  }

  start(): void {
    if (!this.isEnabled() || this.stopped || this.timer) return;
    this.scheduleNext(this.firstCheckDelayMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped || this.paused || !this.isEnabled()) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.checkNow()
        .then((outcome) => {
          if (this.stopped || this.paused) return;
          const nextDelay = outcome.status === 'deferred-busy' ? this.busyRetryMs : this.checkIntervalMs;
          this.scheduleNext(nextDelay);
        })
        .catch(() => {
          if (!this.stopped && !this.paused) {
            this.scheduleNext(this.checkIntervalMs);
          }
        });
    }, Math.max(10, delayMs));
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  private async fetchSafe(url: string, label: string, headers: Record<string, string>): Promise<Response> {
    let currentUrl = await assertSafeServiceBaseUrlResolved(url, label, {
      allowQuery: true,
      preserveTrailingSlash: true,
      dnsLookupFn: this.dnsLookupFn,
    });
    const visited = new Set<string>([currentUrl]);
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      const res = await this.fetchImpl(currentUrl, {
        headers,
        redirect: 'manual',
      });
      if (!isRedirectStatus(res.status)) {
        return res;
      }
      const location = res.headers.get('location');
      if (!location) {
        throw new Error(`${label} returned redirect HTTP ${res.status} without Location header`);
      }
      if (hop === MAX_REDIRECT_HOPS) {
        throw new Error(`${label} exceeded maximum redirect hops (${MAX_REDIRECT_HOPS})`);
      }
      const nextRaw = new URL(location, currentUrl).toString();
      const validatedNext = await assertSafeServiceBaseUrlResolved(nextRaw, `${label} redirect`, {
        allowQuery: true,
        preserveTrailingSlash: true,
        dnsLookupFn: this.dnsLookupFn,
      });
      if (visited.has(validatedNext)) {
        throw new Error(`${label} redirect loop detected`);
      }
      visited.add(validatedNext);
      currentUrl = validatedNext;
    }
    throw new Error(`${label} redirect resolution failed`);
  }

  private async resolveLatestManifest(feedUrl: string): Promise<ReleaseAssetManifest> {
    const res = await this.fetchSafe(feedUrl, 'update.releasesUrl', {
      Accept: 'application/json',
      'User-Agent': `goodvibes-daemon/${this.currentVersion}`,
    });
    if (!res.ok) {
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

    // Direct manifest format: { version, assetUrl, sha256 }
    if (typeof data['assetUrl'] === 'string' && typeof data['sha256'] === 'string') {
      const safeAssetUrl = await assertSafeServiceBaseUrlResolved(data['assetUrl'], 'update.assetUrl', {
        allowQuery: true,
        preserveTrailingSlash: true,
        dnsLookupFn: this.dnsLookupFn,
      });
      return {
        version,
        assetUrl: safeAssetUrl,
        sha256: assertValidSha256Hex(data['sha256'], this.assetName),
      };
    }

    // GitHub releases API format: { tag_name, assets: [{ name, browser_download_url, sha256? }] }
    const assets = Array.isArray(data['assets']) ? (data['assets'] as Array<Record<string, unknown>>) : [];
    const target = assets.find((a) => a['name'] === this.assetName);
    if (!target || typeof target['browser_download_url'] !== 'string') {
      throw new Error(`Release ${version} missing asset "${this.assetName}"`);
    }
    const safeAssetUrl = await assertSafeServiceBaseUrlResolved(target['browser_download_url'], 'update.assetUrl', {
      allowQuery: true,
      preserveTrailingSlash: true,
      dnsLookupFn: this.dnsLookupFn,
    });
    let sha256 = typeof target['sha256'] === 'string' ? target['sha256'].trim().toLowerCase() : '';
    if (!sha256 && typeof target['digest'] === 'string' && target['digest'].startsWith('sha256:')) {
      sha256 = target['digest'].slice('sha256:'.length).trim().toLowerCase();
    }
    if (!sha256) {
      const sumsAsset = assets.find((a) => a['name'] === 'SHA256SUMS' || a['name'] === 'checksums.txt');
      if (!sumsAsset || typeof sumsAsset['browser_download_url'] !== 'string') {
        throw new Error(`Release ${version} missing SHA-256 checksum for "${this.assetName}"`);
      }
      const sumsRes = await this.fetchSafe(sumsAsset['browser_download_url'], 'update.checksumsUrl', {
        'User-Agent': `goodvibes-daemon/${this.currentVersion}`,
      });
      if (!sumsRes.ok) {
        throw new Error(`Checksum manifest returned HTTP ${sumsRes.status}`);
      }
      const sumsText = await readBoundedTextStrict(sumsRes, this.maxMetadataBytes, 'Checksum manifest');
      const parsedDigest = extractSha256ForAsset(sumsText, this.assetName);
      if (!parsedDigest) {
        throw new Error(`SHA-256 checksum not found for "${this.assetName}" in checksum manifest`);
      }
      sha256 = parsedDigest;
    }
    return {
      version,
      assetUrl: safeAssetUrl,
      sha256: assertValidSha256Hex(sha256, this.assetName),
    };
  }

  async checkNow(): Promise<UpdateCheckOutcome> {
    if (!this.isEnabled()) return { status: 'disabled' };
    if (this.paused) return { status: 'paused' };
    if (this.checkingPromise) return this.checkingPromise;
    this.checkingPromise = this.runCheckInternal().finally(() => {
      this.checkingPromise = null;
    });
    return this.checkingPromise;
  }

  private recordRecoveryIfNeeded(): void {
    if (this.lastAlertedError !== undefined) {
      const ts = this.now();
      this.lastAlertedError = undefined;
      this.lastAlertedAt = undefined;
      this.lastError = undefined;
      this.emitReceipt({
        at: ts,
        kind: 'update-recovered',
        message: `Auto-updater recovered at ${formatReceiptTimestamp(ts)}`,
      });
    } else {
      this.lastError = undefined;
    }
  }

  private async runBoundedStopGracefully(): Promise<void> {
    if (!this.stopGracefully) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        Promise.resolve().then(() => this.stopGracefully!()),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Orderly shutdown exceeded ${this.handoverStopDeadlineMs}ms deadline`));
          }, this.handoverStopDeadlineMs);
          (timer as unknown as { unref?: () => void }).unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async runCheckInternal(): Promise<UpdateCheckOutcome> {
    const feedUrl = this.resolveFeedUrl();
    if (!feedUrl || !this.binaryPath) {
      return { status: 'disabled' };
    }
    this.setState('checking');
    this.lastCheckedAt = this.now();

    let manifest: ReleaseAssetManifest;
    try {
      manifest = await this.resolveLatestManifest(feedUrl);
    } catch (err) {
      return this.handleFailure(err instanceof Error ? err.message : String(err));
    }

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

    // First idle gate: do not even download while the daemon has work in flight
    if (!this.isIdle()) {
      this.activeWork = this.describeActiveWork?.() ?? ['active-turn'];
      this.setState('deferred-busy');
      return { status: 'deferred-busy', version: manifest.version, activeWork: this.activeWork };
    }

    // Download & verify SHA-256 into staging file (SSRF + redirect + bounded bytes enforced)
    this.setState('downloading');
    const stagedPath = `${this.binaryPath}.staged.${process.pid}.${this.now()}`;
    try {
      const assetRes = await this.fetchSafe(manifest.assetUrl, 'update.assetUrl', {
        'User-Agent': `goodvibes-daemon/${this.currentVersion}`,
      });
      if (!assetRes.ok) {
        throw new Error(`Update download failed with HTTP ${assetRes.status}`);
      }
      const bytes = await readBoundedBytesStrict(assetRes, this.maxAssetBytes, 'Update binary');
      const actualHash = createHash('sha256').update(bytes).digest('hex');
      if (actualHash !== manifest.sha256) {
        throw new Error(`SHA-256 verification failed: expected ${manifest.sha256}, got ${actualHash}`);
      }

      // Second synchronous idle gate immediately before live binary swap
      if (!this.isIdle()) {
        this.activeWork = this.describeActiveWork?.() ?? ['active-turn'];
        this.setState('deferred-busy');
        return { status: 'deferred-busy', version: manifest.version, activeWork: this.activeWork };
      }

      this.setState('applying');
      mkdirSync(dirname(this.binaryPath), { recursive: true });
      writeFileSync(stagedPath, bytes, { mode: 0o755 });
      chmodSync(stagedPath, 0o755);

      const previousPath = `${this.binaryPath}.previous`;
      const hadLive = existsSync(this.binaryPath);
      if (hadLive) {
        if (process.platform === 'win32') {
          rmSync(previousPath, { force: true });
        }
        renameSync(this.binaryPath, previousPath);
      }
      try {
        renameSync(stagedPath, this.binaryPath);
      } catch (swapErr) {
        if (hadLive && existsSync(previousPath) && !existsSync(this.binaryPath)) {
          try { renameSync(previousPath, this.binaryPath); } catch { /* ignore */ }
        }
        throw swapErr;
      }
      if (hadLive) {
        writePreviousVersionSidecar(this.binaryPath, this.currentVersion);
      }
      this.onInstalled?.(this.currentVersion, manifest.version);
    } catch (err) {
      rmSync(stagedPath, { force: true });
      return this.handleFailure(err instanceof Error ? err.message : String(err));
    }

    const ts = this.now();
    const receipt: BootReceipt = {
      at: ts,
      kind: 'update',
      message: `Updated daemon from ${this.currentVersion} to ${manifest.version} at ${formatReceiptTimestamp(ts)}`,
    };
    this.emitReceipt(receipt);
    this.activeWork = undefined;
    this.setState('restarting');

    // Run bounded orderly shutdown + service restart handover; any error pauses updater to prevent duplicate installs
    try {
      await this.runBoundedStopGracefully();
      if (this.requestRestart) {
        const handover = await this.requestRestart();
        if (!handover.ok) {
          const reason = handover.reason ?? 'Service restart handover was not acknowledged';
          this.paused = true;
          this.lastError = reason;
          this.setState('handover-incomplete');
          this.onIncompleteHandover?.(reason);
          return {
            status: 'handover-incomplete',
            fromVersion: this.currentVersion,
            toVersion: manifest.version,
            reason,
          };
        }
      }
    } catch (handoverErr) {
      const reason = handoverErr instanceof Error ? handoverErr.message : String(handoverErr);
      this.paused = true;
      this.lastError = reason;
      this.setState('handover-incomplete');
      this.onIncompleteHandover?.(reason);
      return {
        status: 'handover-incomplete',
        fromVersion: this.currentVersion,
        toVersion: manifest.version,
        reason,
      };
    }

    this.recordRecoveryIfNeeded();
    return {
      status: 'updated',
      fromVersion: this.currentVersion,
      toVersion: manifest.version,
      receipt,
    };
  }

  private handleFailure(message: string): UpdateCheckOutcome {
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
      this.emitReceipt({
        at: ts,
        kind: 'update-error',
        message: `Auto-update check failed at ${formatReceiptTimestamp(ts)}: ${message}`,
      });
      return { status: 'error', error: message, alerted: true };
    }
    return { status: 'error', error: message, alerted: false };
  }
}
