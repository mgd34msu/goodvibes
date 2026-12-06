import { cdpEndpointCandidates, cdpEndpointOrigin, cdpWebSocketHandshakeWorks, debuggerWebSocket, firstReachableCdpEndpoint, type ReachableCdpEndpoint } from './browser-cdp.js';
export { cdpEndpointCandidates } from './browser-cdp.js';
export type { ReachableCdpEndpoint } from './browser-cdp.js';
import { assertProvisionCurrent, ownProvisionLifetime, type BrowserProvisionLifetime } from './browser-failure-reading.js';
import { readBrowserLaunchCause } from './launch-reading.js';
import { mkdirSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { OwnedScope, StillRunningError } from '../utils/owned-work.js';
import { inheritedEnvWithoutCredentials } from '../tools/exec/credential-env.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import { findOriginalBrowserPage, observeBrowserPageConnection, type BrowserPageConnection } from './browser-page-connection.js';
import { captureBrowserPageConnection, BrowserPageConnectionError } from './browser-page-connection-data.js';
import { isDeepStrictEqual } from 'node:util';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { resolveSurfaceDirectory } from '../runtime/surface-root.js';
import { BrowserHostClient, refreshRemotePages, remoteContext, type BrowserHostOptions } from './browser-host-client.js';
import { createBrowserProvisionIo, DRIVER_VERSION, loadDriverModule } from './browser-provision-io.js';
import { ensureBrowserBinary } from './browser-provisioning.js';
import type {
  BrowserLaunchResult,
  BrowserPageInfo,
  BrowserProvisionIo,
  BrowserProvisionReport,
  BrowserSessionInfo,
  BrowserSessionOrigin,
} from './browser-types.js';

/**
 * Chromium flags that stop the profile from advertising itself as
 * remote-controlled. Sites that refuse to sign in inside an automated browser
 * key off exactly these signals; a persistent profile is useless if the user
 * cannot complete a login in it once.
 */
const STEALTH_ARGS: readonly string[] = [
  '--disable-blink-features=AutomationControlled',
  '--no-default-browser-check',
  '--no-first-run',
];

/** Default flags Playwright adds that mark the browser as automated. */
const SUPPRESSED_DEFAULT_ARGS: readonly string[] = ['--enable-automation'];

export interface BrowserLaunchOptions extends BrowserProvisionLifetime {
  readonly profileName?: string | undefined;
  readonly headless?: boolean | undefined;
  readonly viewport?: { readonly width: number; readonly height: number } | undefined;
}

export interface BrowserAttachOptions {
  /** A CDP endpoint of a browser the user already has running. */
  readonly cdpEndpoint: string;
}

/** Native attachment retained for one recovery owner, never a wire receipt. */
export interface RestoredBrowserPage {
  readonly sessionId: string;
  readonly pageId: string;
  readonly assertCurrent: () => void;
  readonly release: () => Promise<void>;
}

export class BrowserSessionError extends Error {
  constructor(message: string, readonly fix: string | null = null) {
    super(message);
    this.name = 'BrowserSessionError';
  }
}

interface TrackedPage {
  readonly pageId: string;
  readonly page: Page;
  readonly lifetime: AbortController;
}

interface TrackedSession {
  readonly sessionId: string;
  lifetime: AbortController;
  readonly origin: BrowserSessionOrigin;
  readonly context: BrowserContext;
  readonly browser: Browser | null;
  readonly profileDirectory: string | null;
  readonly cdpEndpoint: string | null;
  /** Original discovered browser WebSocket; never exposed in session status. */
  readonly connectionEndpoint: string | null;
  readonly executablePath: string | null;
  readonly source: BrowserProvisionReport['source'];
  readonly headless: boolean;
  readonly startedAt: string;
  readonly pages: Map<string, TrackedPage>;
  activePageId: string | null;
  pageCounter: number;
}

/**
 * Where saved browser profiles live under a home directory the caller owns.
 *
 * The surface root is the product's own segment under `~/.goodvibes/`, passed
 * in rather than hardcoded, so two surfaces sharing a machine never share a
 * profile directory.
 */
export function browserProfileRoot(homeDirectory: string, surfaceRoot: string): string {
  return resolveSurfaceDirectory(homeDirectory, surfaceRoot, 'browser', 'profiles');
}

/**
 * Where screenshots go: the platform's surface-scoped storage root, alongside
 * profiles. Not a visible folder in someone's project, a surface's own files
 * belong in that surface's own place, and session write provenance is what lets
 * it read them back.
 */
export function browserScreenshotRoot(homeDirectory: string, surfaceRoot: string): string {
  return resolveSurfaceDirectory(homeDirectory, surfaceRoot, 'browser', 'screenshots');
}

/**
 * Turns a caller-supplied profile name into the one path segment under
 * `profileRoot` it is allowed to land in, never anywhere else, and never a
 * real browser's own profile directory, which is a completely different part
 * of the filesystem this function never touches.
 *
 * Every character outside `[A-Za-z0-9._-]` is replaced, which already removes
 * every `/` and `\`, so no multi-segment path can survive. That alone still
 * leaves one escape: a name that sanitizes down to nothing but dots, `"."`
 * or `".."`, is a single segment with no separator in it, but `path.join`
 * still reads it as "this directory" or "the parent directory" rather than
 * as a literal folder name. Collapsing a dots-only result to `'default'`
 * closes that, so the returned path is always `profileRoot/<segment>`, never
 * `profileRoot` itself or anything above it.
 */
function profileDirectoryFor(profileRoot: string, profileName: string): string {
  const sanitized = profileName.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64) || 'default';
  const safe = /^\.+$/.test(sanitized) ? 'default' : sanitized;
  return join(profileRoot, safe);
}

/**
 * One launched browser is open at a time. A launch is handed the open one (or
 * joined to one starting) only when every option it stated, the profile and
 * headless, matches; otherwise it is refused with the way to switch.
 */
function assertLaunchReusable(
  options: BrowserLaunchOptions,
  profileRoot: string,
  openProfileDirectory: string | null,
  openHeadless: boolean,
  openSessionId: string | null,
): void {
  const requestedDirectory = options.profileName === undefined ? openProfileDirectory : profileDirectoryFor(profileRoot, options.profileName);
  const requestedHeadless = options.headless ?? openHeadless;
  if (requestedDirectory === openProfileDirectory && requestedHeadless === openHeadless) return;
  const mode = (headless: boolean): string => (headless ? 'headless' : 'with a window');
  const open = openSessionId === null ? 'A browser launch already in progress' : `Session ${openSessionId}`;
  throw new BrowserSessionError(
    `${open} uses profile ${openProfileDirectory} (${mode(openHeadless)}), and only one launched browser is open at a time, so it cannot serve a launch for profile ${requestedDirectory} (${mode(requestedHeadless)}).`,
    openSessionId === null
      ? 'Wait for that launch to finish, close it with action:"close" (its sessionId), and launch again.'
      : `Close it with action:"close" (sessionId ${openSessionId}) and launch again.`,
  );
}

interface DriverApi {
  readonly chromium: {
    readonly launchPersistentContext: (userDataDir: string, options: Record<string, unknown>) => Promise<BrowserContext>;
    readonly connectOverCDP: (endpoint: string, options?: Record<string, unknown>) => Promise<Browser>;
  };
}

/** Retire only our CDP client transport, never the user's browser/context. */
function detachBrowser(browser: Browser): void {
  const connection = browser as unknown as { readonly _connection?: { close?: () => void } };
  connection._connection?.close?.();
}

async function describeLaunchFailure(message: string, profileDirectory: string, options: BrowserProvisionLifetime): Promise<BrowserSessionError> {
  const cause = await readBrowserLaunchCause(message, options).catch(() => { assertProvisionCurrent(options); return 'unknown' as const; });
  if (cause === 'profile_in_use') {
    return new BrowserSessionError(
      `The browser profile at ${profileDirectory} is already open in another browser window.`,
      'Attach to the running browser with action:"attach", or launch with a different profileName.',
    );
  }
  if (cause === 'display_unavailable') {
    return new BrowserSessionError(
      'This machine has no graphical display, so a visible browser window cannot be opened.',
      'Call action:"launch" with headless:true, which needs no display.',
    );
  }
  if (cause === 'missing_library') {
    return new BrowserSessionError(
      `The browser could not start because a system library is missing: ${message.split('\n')[0]}`,
      'Install the browser system dependencies (Debian/Ubuntu: apt-get install libnss3 libatk-bridge2.0-0 libgtk-3-0 libasound2; Arch: pacman -S nss atk at-spi2-atk gtk3 alsa-lib).',
    );
  }
  return new BrowserSessionError(`The browser failed to start: ${message.split('\n')[0]}${describeBrowserOutput(readLaunchLog(message).output)}`, null);
}

/**
 * How long a browser may take to start and open its first page. A healthy
 * start takes about a second, a cold first start on a busy machine a few; a
 * start still unfinished after this is not coming, and without a deadline of
 * its own the driver's (three minutes) would hold the turn with no answer.
 */
const LAUNCH_DEADLINE_MS = 20_000;

/** What the driver's call log of a launch records: the process, whether it ended, and what the browser printed. */
interface LaunchLog {
  readonly pid: number | null;
  readonly exit: string | null;
  readonly output: readonly string[];
}

function readLaunchLog(message: string): LaunchLog {
  let pid: number | null = null;
  let exit: string | null = null;
  const output: string[] = [];
  // The driver colours its call log; the escapes are not part of what was logged.
  for (const line of message.replace(/\u001b\[[0-9;]*m/g, '').split('\n')) {
    const launched = /<launched> pid=(\d+)/.exec(line);
    if (launched) { pid = Number(launched[1]); continue; }
    const exited = /<process did exit: exitCode=([^,]*), signal=([^>]*)>/.exec(line);
    if (exited) { exit = `exit code ${exited[1]!}, signal ${exited[2]!}`; continue; }
    const printed = /\[pid=\d+\]\[(?:err|out)\] ?(.*)$/.exec(line);
    if (printed && printed[1]!.trim()) output.push(printed[1]!.trim());
  }
  return { pid, exit, output };
}

function describeBrowserOutput(output: readonly string[]): string {
  if (output.length === 0) return ' The browser printed nothing.';
  const last = output.slice(-5).map(line => (line.length > 300 ? `${line.slice(0, 300)}...` : line));
  return ` Last lines the browser printed: ${last.map(line => `"${line}"`).join(' | ')}`;
}

/**
 * A start that passed its deadline: what was waited for, what was seen, and
 * the browser process ended. The driver only asks a stuck browser to close and
 * waits longer before killing it, so the process group it started (the
 * browser leads its own) is ended here, now.
 */
function launchDeadlineFailure(message: string, executablePath: string): BrowserSessionError {
  const log = readLaunchLog(message);
  let observed: string;
  if (log.pid === null) observed = 'its process never started';
  else if (log.exit !== null) observed = `its process started (pid ${String(log.pid)}) and ended (${log.exit}) before it opened a page`;
  else {
    try { process.kill(process.platform === 'win32' ? log.pid : -log.pid, 'SIGKILL'); } catch { /* already gone */ }
    observed = `its process started (pid ${String(log.pid)}) and was still running, but it never finished connecting to the driver and opening its first page, so it was stopped`;
  }
  return new BrowserSessionError(
    `The browser did not finish starting within ${String(LAUNCH_DEADLINE_MS / 1000)} s: waited for ${executablePath} to start and open its first page; ${observed}.${describeBrowserOutput(log.output)}`,
    'Call action:"launch" again, since a first start on a busy machine can be slow. If it stops the same way, run action:"provision" with repair:true to reinstall the browser, and read the lines the browser printed for its own reason.',
  );
}

/** How long a launched browser has to close its context before its process group is killed. */
const CONTEXT_CLOSE_DEADLINE_MS = 5_000;

/**
 * The main process of a browser launched on `profileDirectory`, read from the
 * `SingletonLock` link Chromium writes at start (`<host>-<pid>`). Null where
 * there is none (another platform, a browser that wrote none).
 */
function launchedBrowserPid(profileDirectory: string): number | null {
  try {
    const match = /-(\d+)$/.exec(readlinkSync(join(profileDirectory, 'SingletonLock')));
    const pid = match ? Number(match[1]) : NaN;
    return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
  } catch { return null; }
}

export interface BrowserSessionManagerDeps {
  /** Directory that holds saved browser profiles. Owned by the composition root. */
  readonly profileRoot: string;
  /**
   * The product's storage root segment under `~/.goodvibes/`, used for the
   * managed driver directory. Required rather than defaulted: a driver this
   * process installs has to land in a directory a named surface owns.
   */
  readonly surfaceRoot: string;
  readonly io?: BrowserProvisionIo;
  /** Loads the Playwright driver. Injected so ownership rules are testable offline. */
  readonly loadDriver?: () => DriverApi | null;
  /** Finds which candidate endpoint has a browser behind it. */
  readonly probeEndpoint?: (candidates: readonly string[], signal?: AbortSignal) => Promise<ReachableCdpEndpoint | null>;
  /** Home directory owning the managed browser cache. Defaults to the profile root's owner. */
  readonly homeDirectory?: string;
  /** Where the node-hosted browser host lives, for a build that stages it itself. */
  readonly host?: BrowserHostOptions;
  /**
   * Whether the driver can complete the debugger WebSocket handshake in this
   * process. The Playwright driver cannot under Bun (its node:http client never
   * raises the upgrade event for a 101), so there every attach goes straight to
   * the Node host. Defaults to true under Node and for an injected driver.
   */
  readonly inProcessAttach?: boolean;
}

/**
 * Owns every live browser connection.
 *
 * The safety rule this class exists to enforce structurally: a browser the
 * agent did not start has no code path that ends it. `closeSession` refuses
 * attached sessions outright, and shutdown only closes what this manager
 * launched. Ownership is recorded at connect time, not decided later.
 */
export class BrowserSessionManager {
  readonly #creations = new OwnedScope('browser session creations');
  readonly #operations = new OwnedScope('browser session operations');
  readonly #retiring = new AbortController();
  #closing: Promise<void> | null = null;
  readonly #unpublishedContexts = new Set<BrowserContext>();
  readonly #unpublishedBrowsers = new Set<Browser>();
  readonly #unpublishedPages = new Set<Page>();
  readonly #pageClosures = new Map<Page, Promise<void>>();
  readonly #contextClosures = new Map<BrowserContext, Promise<void>>();
  /** The browser process each launched context runs in, so a close that hangs can end it. */
  readonly #launchedPids = new WeakMap<BrowserContext, number>();
  readonly #unpublishedHosts = new Set<BrowserHostClient>();
  readonly #hostRetirements = new Map<BrowserHostClient, Promise<void>>();
  private readonly sessions = new Map<string, TrackedSession>();
  /** Told when a session ends, by any path (close, release, the browser going away, shutdown). */
  readonly #sessionEndedListeners = new Set<(sessionId: string) => void>();
  /** Told when a page ends, by any path (closed by the agent or the person, or never published). */
  readonly #pageEndedListeners = new Set<(sessionId: string, pageId: string) => void>();
  /** Node-hosted driver processes, one per session that needed one. */
  private readonly hosts = new Map<string, BrowserHostClient>();
  /** Saved tool/journal references must never select another manager's first
   * browser after a restart. Local ordinals belong to this owner only. */
  readonly #incarnation = crypto.randomUUID();
  #sessionCounter = 0;
  private lastProvision: BrowserProvisionReport | null = null;
  /**
   * A launch already in progress, so a second `launch()` call made while the
   * first is still opening a browser waits on the SAME attempt instead of
   * starting a second browser process against the same profile directory.
   * This is what turned "the model called launch three times while the
   * first was still opening" into three windows. It records the profile
   * directory and headless value it asked for, so a caller is joined to it
   * only when what it stated matches.
   */
  private launchInFlight: {
    readonly result: Promise<BrowserLaunchResult>;
    readonly profileDirectory: string;
    readonly headless: boolean;
  } | null = null;
  /**
   * Consecutive launch failures, reset to 0 on any success. Capped at
   * `MAX_CONSECUTIVE_LAUNCH_FAILURES`, after that many failures in a row,
   * `launch()` refuses one call rather than opening another window that will
   * fail the same way. The refusal re-arms exactly one attempt, so the next
   * launch (after the cause is fixed) really tries, and a failure there is
   * refused again: retries alternate with refusals instead of looping, and
   * the cap is never a lockout that only a restart clears. Cancelled
   * launches are not failures and are not counted.
   */
  private consecutiveLaunchFailures = 0;
  private static readonly MAX_CONSECUTIVE_LAUNCH_FAILURES = 2;
  private readonly io: BrowserProvisionIo;
  private readonly profileRoot: string;
  private readonly homeDirectory: string;
  private readonly loadDriver: () => DriverApi | null;
  private readonly probeEndpoint: (candidates: readonly string[], signal?: AbortSignal) => Promise<ReachableCdpEndpoint | null>;
  private readonly hostOptions: BrowserHostOptions;
  private readonly inProcessAttach: boolean;

  constructor(deps: BrowserSessionManagerDeps) {
    this.profileRoot = deps.profileRoot;
    this.inProcessAttach = deps.inProcessAttach ?? (deps.loadDriver !== undefined || typeof process.versions.bun !== 'string');
    this.homeDirectory = deps.homeDirectory ?? deps.profileRoot;
    this.hostOptions = deps.host ?? {};
    this.io = deps.io ?? createBrowserProvisionIo({
      homeDirectory: this.homeDirectory,
      surfaceRoot: deps.surfaceRoot,
    });
    // The driver may live beside the executable or in this surface's own
    // storage under this home, which is why the loader is told both.
    this.loadDriver = deps.loadDriver
      ?? (() => loadDriverModule({ surfaceRoot: deps.surfaceRoot, homeDirectory: this.homeDirectory }) as DriverApi | null);
    this.probeEndpoint = deps.probeEndpoint ?? firstReachableCdpEndpoint;
  }

  #assertOpen(): void {
    if (this.#closing) throw new BrowserSessionError('The browser service is shutting down.', 'Reconnect before starting new browser work.');
  }

  private ownLifetime<T extends BrowserProvisionLifetime>(input: T): T {
    const original = Object.freeze({ ...input });
    return ownProvisionLifetime(Object.freeze({ ...original,
      signal: original.signal ? AbortSignal.any([original.signal, this.#retiring.signal]) : this.#retiring.signal,
      assertCurrent: (): void => { this.#assertOpen(); assertProvisionCurrent(original); this.#assertOpen(); },
    }));
  }

  /** Install-kind-aware remediation, from the same injected IO the policy uses. */
  private driverFix(): string {
    return this.io.driverFix?.() ?? 'Install the browser driver beside the executable, or install bun or npm so it can be installed automatically.';
  }

  provisionReport(): BrowserProvisionReport | null {
    return this.lastProvision;
  }

  async provision(options: BrowserProvisionLifetime & { readonly repair?: boolean | undefined; readonly allowDownload?: boolean | undefined } = {}): Promise<BrowserProvisionReport> {
    this.#assertOpen();
    return this.#creations.run('provision owned', () => this.provisionOwned(options));
  }

  private async provisionOwned(options: BrowserProvisionLifetime & { readonly repair?: boolean | undefined; readonly allowDownload?: boolean | undefined }): Promise<BrowserProvisionReport> {
    const captured = this.ownLifetime(options);
    const { allowDownload, ...lifetime } = captured;
    const report = await ensureBrowserBinary(this.io, {
      ...lifetime,
      forceReinstall: captured.repair === true,
      ...(allowDownload === undefined ? {} : { allowDownload }),
    });
    assertProvisionCurrent(captured);
    this.lastProvision = report;
    return report;
  }

  private driver(): DriverApi {
    const driver = this.loadDriver();
    if (!driver) {
      throw new BrowserSessionError(
        'The browser driver is not present and could not be installed automatically.',
        this.driverFix(),
      );
    }
    const resolution = this.io.resolveDriver();
    if (!resolution.available || resolution.version !== DRIVER_VERSION) {
      throw new BrowserSessionError(
        'This browser driver does not support the action cancellation required by this build.',
        'Install the supported browser driver for this build before opening a browser session.',
      );
    }
    return driver;
  }

  /**
   * Whether this manager's own record still reflects a live browser.
   *
   * `isClosed` is read defensively rather than assumed: a driver double that
   * does not implement it (every existing test fixture) is treated as alive
   * rather than dead, because the failure mode of wrongly calling a live
   * session dead is a second browser process fighting the first one over the
   * same profile directory, the exact bug this method exists to prevent.
   * Only an explicit `true` counts as dead.
   */
  private isSessionAlive(session: TrackedSession): boolean {
    const candidate = session.context as unknown as { readonly isClosed?: () => boolean };
    if (typeof candidate.isClosed !== 'function') return true;
    try {
      return candidate.isClosed() !== true;
    } catch {
      return true;
    }
  }

  /**
   * The live launched session to reuse, if any. A dead one found along the
   * way is dropped from the registry first, so a stale entry never blocks a
   * fresh launch from going ahead.
   */
  private liveLaunchedSession(): TrackedSession | null {
    for (const session of this.sessions.values()) {
      if (session.origin !== 'launched') continue;
      if (this.isSessionAlive(session)) return session;
      this.forgetSession(session);
    }
    return null;
  }

  /**
   * Opens a managed browser, or hands back the one already open.
   *
   * Three rules live here, in order:
   *   1. One live launched session at a time, a second call reuses it
   *      instead of opening another window on the same profile directory.
   *      A call that states a different profile or headless value is refused
   *      with the way to close the open one, never handed the wrong browser.
   *   2. A launch already in flight is awaited rather than duplicated, so
   *      concurrent calls cannot start two browser processes at once; the
   *      same match is required to join it.
   *   3. Failures are counted; after MAX_CONSECUTIVE_LAUNCH_FAILURES in a row
   *      launch refuses one call, and says so in plain words, instead of
   *      opening one more window that will fail the same way. The call after
   *      a refusal tries once more.
   */
  async launch(options: BrowserLaunchOptions = {}): Promise<BrowserLaunchResult> {
    this.#assertOpen();
    return this.#creations.run('launch owned', () => this.launchOwned(options));
  }

  private async launchOwned(options: BrowserLaunchOptions): Promise<BrowserLaunchResult> {
    options = this.ownLifetime(options);
    assertProvisionCurrent(options);
    const existing = this.liveLaunchedSession();
    if (existing) {
      assertLaunchReusable(options, this.profileRoot, existing.profileDirectory, existing.headless, existing.sessionId);
      return { ...this.describe(existing), reused: true };
    }

    if (this.launchInFlight) {
      const inFlight = this.launchInFlight;
      assertLaunchReusable(options, this.profileRoot, inFlight.profileDirectory, inFlight.headless, null);
      const result = await inFlight.result;
      assertProvisionCurrent(options);
      return result;
    }

    if (this.consecutiveLaunchFailures >= BrowserSessionManager.MAX_CONSECUTIVE_LAUNCH_FAILURES) {
      const failures = this.consecutiveLaunchFailures;
      this.consecutiveLaunchFailures = BrowserSessionManager.MAX_CONSECUTIVE_LAUNCH_FAILURES - 1;
      throw new BrowserSessionError(
        `The browser failed to launch ${String(failures)} times in a row, so this agent stopped retrying automatically and did not try this time.`,
        'Call action:"status" to see what went wrong and fix it; the next action:"launch" will try exactly once more.',
      );
    }

    // Publish single-flight ownership before a provision/driver callback can
    // reenter launch or shutdown. All admitted callers remain in the drain.
    const attempt = Promise.resolve().then(() => this.performLaunch(options))
      .then((info): BrowserLaunchResult => {
        this.consecutiveLaunchFailures = 0;
        return { ...info, reused: false };
      })
      .catch((error: unknown) => {
        // A cancelled turn or a shutdown says nothing about whether the browser can start.
        if (!options.signal?.aborted) this.consecutiveLaunchFailures += 1;
        throw error;
      })
      .finally(() => {
        if (this.launchInFlight?.result === attempt) this.launchInFlight = null;
      });
    this.launchInFlight = {
      result: attempt,
      profileDirectory: profileDirectoryFor(this.profileRoot, options.profileName ?? 'default'),
      headless: options.headless ?? !hasDisplay(),
    };
    return attempt;
  }

  private async performLaunch(options: BrowserLaunchOptions): Promise<BrowserSessionInfo> {
    const provision = await this.provision(options);
    assertProvisionCurrent(options);
    if (!provision.ok || !provision.executablePath) {
      throw new BrowserSessionError(provision.problem ?? 'No usable browser is available.', provision.fix);
    }
    const profileDirectory = profileDirectoryFor(this.profileRoot, options.profileName ?? 'default');
    mkdirSync(profileDirectory, { recursive: true });
    const headless = options.headless ?? !hasDisplay();
    const driver = this.driver();
    assertProvisionCurrent(options);
    let context: BrowserContext;
    try {
      context = await driver.chromium.launchPersistentContext(profileDirectory, {
        headless,
        executablePath: provision.executablePath,
        args: [...STEALTH_ARGS],
        ignoreDefaultArgs: [...SUPPRESSED_DEFAULT_ARGS],
        viewport: options.viewport ?? { width: 1280, height: 900 },
        timeout: LAUNCH_DEADLINE_MS,
        env: inheritedEnvWithoutCredentials(),
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') throw launchDeadlineFailure(error.message, provision.executablePath);
      throw await describeLaunchFailure(error instanceof Error ? error.message : String(error), profileDirectory, options);
    }
    this.#unpublishedContexts.add(context);
    const pid = launchedBrowserPid(profileDirectory);
    if (pid !== null) this.#launchedPids.set(context, pid);
    try {
      assertProvisionCurrent(options);
      const info = this.register({
        origin: 'launched',
        context,
        browser: null,
        profileDirectory,
        cdpEndpoint: null,
        executablePath: provision.executablePath,
        source: provision.source,
        headless,
      });
      this.#unpublishedContexts.delete(context);
      return info;
    } catch (error) {
      try { await this.closeContext(context); }
      catch (cleanup) { throw new AggregateError([error, cleanup], 'The new browser could not be retired cleanly'); }
      throw error;
    }
  }

  /**
   * Connects to a browser the user already has running. The returned session is
   * permanently marked attached, which is what makes closing it impossible.
   */
  async attach(options: BrowserAttachOptions): Promise<BrowserSessionInfo> {
    this.#assertOpen();
    const requestedEndpoint = options.cdpEndpoint;
    return this.#creations.run('attach owned', () => this.attachOwned(requestedEndpoint));
  }

  private async attachOwned(requestedEndpoint: string, original?: BrowserPageConnection, owner: BrowserProvisionLifetime = {}): Promise<BrowserSessionInfo> {
    const current = () => { this.#assertOpen(); assertProvisionCurrent(owner); this.#assertOpen(); };
    current();
    const driver = this.driver();
    current();
    const candidates = cdpEndpointCandidates(requestedEndpoint);
    const reachable = original ? { endpoint: requestedEndpoint, webSocketDebuggerUrl: original.endpoint }
      : await this.probeEndpoint(candidates, this.#retiring.signal);
    current();
    if (!reachable) {
      throw new BrowserSessionError(
        `No browser is listening at ${cdpEndpointOrigin(requestedEndpoint)} (tried ${candidates.map((candidate) => cdpEndpointOrigin(candidate)).join(', ')}).`,
        'Start the browser with a remote debugging port (chromium --remote-debugging-port=9222 --user-data-dir=<profile>) and pass that port, or use action:"launch" to have the agent start its own browser with a saved profile.',
      );
    }
    // Capture the browser WebSocket from this discovery before connecting.
    // Connecting via HTTP again would rediscover whatever later owns that
    // address/port, including during the Node-host fallback after a failure.
    const endpoint = reachable.endpoint;
    const webSocket = debuggerWebSocket(reachable.webSocketDebuggerUrl);
    if (!webSocket) throw new BrowserSessionError(
      'The debugger did not identify a usable browser WebSocket.',
      'Use the browser WebSocket from its /json/version response, or restart its remote debugging endpoint and attach again.',
    );
    let browser: Browser | null = null;
    let lastMessage = '';
    if (this.inProcessAttach) try {
      current();
      // The endpoint is already known to answer, so a long connect timeout only
      // delays an honest answer.
      browser = await driver.chromium.connectOverCDP(webSocket, { timeout: 8_000 });
      this.#unpublishedBrowsers.add(browser);
    } catch (error) {
      current();
      lastMessage = error instanceof Error ? error.message : String(error);
    }
    try { current(); }
    catch (error) {
      if (browser) this.retireBrowserClient(browser);
      throw error;
    }
    if (!browser) {
      // This runtime cannot complete a CDP WebSocket handshake (known under
      // Bun, or the attempt just failed), so the connection is made by a Node
      // process instead and driven over a pipe.
      // The result is the same session, with the same operations.
      const hosted = await this.attachThroughHost(webSocket, requestedEndpoint, original, owner).catch((error: unknown) => {
        if (original) throw error;
        const hostMessage = `host: ${error instanceof Error ? error.message : String(error)}`;
        lastMessage = lastMessage ? `${lastMessage} | ${hostMessage}` : hostMessage;
        return null;
      });
      if (hosted) {
        try { current(); return hosted; }
        catch (error) { await this.retireAttachment(hosted.sessionId); throw error; }
      }
      current();
    }
    if (!browser) {
      // The browser answered on HTTP, so the endpoint is right and the browser
      // is alive. Distinguish "this runtime cannot complete the debugger
      // handshake" from a genuine connection problem, because the two have
      // completely different answers and only one of them is the user's doing.
      const handshake = await cdpWebSocketHandshakeWorks(webSocket, owner.signal ?? this.#retiring.signal);
      current();
      // A connection error quotes the debugger URL it tried, whose path holds the browser's id: origin only.
      lastMessage = lastMessage.replace(/\b(?:wss?|https?):\/\/[^\s'"]+/g, (url) => cdpEndpointOrigin(url));
      throw new BrowserSessionError(
        handshake
          ? `The browser at ${cdpEndpointOrigin(endpoint)} is running and reachable, but this build cannot complete the debugger handshake: ${lastMessage.split('\n')[0]}`
          : `Could not connect to the browser at ${cdpEndpointOrigin(endpoint)}: ${lastMessage.split('\n')[0]}`,
        handshake
          ? 'Use action:"launch" with a profileName instead. The agent opens its own browser with a saved profile, and a sign-in done there persists across runs.'
          : 'Restart the browser with --remote-debugging-port and try again, or use action:"launch".',
      );
    }
    let publishedId: string | undefined;
    try {
      const contexts = browser.contexts();
      const selected = original ? await findOriginalBrowserPage(browser, original, current) : undefined;
      current();
      const context = selected?.context ?? contexts[0];
      if (!context) throw new BrowserSessionError(
        `The browser at ${cdpEndpointOrigin(requestedEndpoint)} exposed no browsing context to attach to.`,
        'Open a tab in that browser and attach again.',
      );
      const info = this.register({
        origin: 'attached',
        context,
        browser,
        profileDirectory: null,
        cdpEndpoint: requestedEndpoint,
        connectionEndpoint: webSocket,
        executablePath: null,
        source: null,
        headless: false,
        ...(selected ? { preferredPage: selected.page } : {}),
      });
      publishedId = info.sessionId;
      current();
      this.#unpublishedBrowsers.delete(browser);
      return info;
    } catch (error) {
      const published = publishedId === undefined ? undefined : this.sessions.get(publishedId);
      if (published) this.forgetSession(published);
      try { this.retireBrowserClient(browser); }
      catch (cleanup) { throw new AggregateError([error, cleanup], 'The attached browser client could not be retired cleanly'); }
      throw error;
    }
  }

  /**
   * Attaches by way of the Node-hosted driver.
   *
   * Used when the in-process client cannot complete the handshake. The session
   * it produces is an ordinary attached session: origin 'attached', so nothing
   * here can close the user's browser.
   */
  private async attachThroughHost(endpoint: string, requestedEndpoint: string, original?: BrowserPageConnection, owner: BrowserProvisionLifetime = {}): Promise<BrowserSessionInfo | null> {
    const current = () => { this.#assertOpen(); assertProvisionCurrent(owner); this.#assertOpen(); };
    current();
    const client = new BrowserHostClient(this.hostOptions);
    this.#unpublishedHosts.add(client);
    const abort = (): void => { void this.retireHost(client).catch(() => {}); };
    const signal = owner.signal ?? this.#retiring.signal;
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    let publishedId: string | undefined;
    try {
      current();
      await client.start();
      current();
      // The host may sit nowhere near the driver this process resolved, so it
      // is told where the driver is and which version this build requires.
      const driverDirectory = this.io.resolveDriver().packageDirectory;
      const attached = await client.call<{ pages: { pages: { pageId: string; url: string }[] } }>('attach', { endpoint,
        driverVersion: DRIVER_VERSION,
        ...(driverDirectory ? { driverDirectory } : {}),
        ...(original ? { original: { targetId: original.targetId, browserContextId: original.browserContextId } } : {}),
      }, { signal });
      current();
      const pages = attached.pages.pages;
      if (pages.length === 0) {
        if (original) throw new BrowserPageConnectionError();
        const created = await client.call<{ pageId: string }>('newPage');
        current();
        pages.push({ pageId: created.pageId, url: 'about:blank' });
      }
      const context = remoteContext(client, pages);
      const info = this.register({
          origin: 'attached',
          context,
          browser: null,
          profileDirectory: null,
          cdpEndpoint: requestedEndpoint,
          connectionEndpoint: endpoint,
          executablePath: null,
          source: null,
          headless: false,
      });
      publishedId = info.sessionId;
      this.hosts.set(info.sessionId, client);
      current();
      this.#unpublishedHosts.delete(client);
      return info;
    } catch (error) {
      const published = publishedId === undefined ? undefined : this.sessions.get(publishedId);
      if (published) this.forgetSession(published);
      if (publishedId !== undefined && this.hosts.get(publishedId) === client) this.hosts.delete(publishedId);
      try { await this.retireHost(client); this.#unpublishedHosts.delete(client); }
      catch (cleanup) { throw new AggregateError([error, cleanup], 'The browser helper could not be retired cleanly'); }
      throw error;
    } finally { signal.removeEventListener('abort', abort); }
  }

  /** Synchronous release keeps its real asynchronous retirement owned here. */
  private retireHost(client: BrowserHostClient): Promise<void> {
    const existing = this.#hostRetirements.get(client);
    if (existing) return existing;
    let resolve!: () => void, reject!: (error: unknown) => void;
    const retirement = new Promise<void>((done, failed) => { resolve = done; reject = failed; });
    this.#hostRetirements.set(client, retirement);
    const done = (): void => { this.#hostRetirements.delete(client); resolve(); };
    try { void client.close().then(done, reject); } catch (error) { reject(error); }
    // Failed retirements stay retained so root shutdown reports them.
    void retirement.catch(() => {});
    return retirement;
  }

  private register(input: {
    readonly origin: BrowserSessionOrigin;
    readonly context: BrowserContext;
    readonly browser: Browser | null;
    readonly profileDirectory: string | null;
    readonly cdpEndpoint: string | null;
    readonly connectionEndpoint?: string;
    readonly preferredPage?: Page;
    readonly executablePath: string | null;
    readonly source: BrowserProvisionReport['source'];
    readonly headless: boolean;
  }): BrowserSessionInfo {
    this.#assertOpen();
    if (this.#sessionCounter >= Number.MAX_SAFE_INTEGER) throw new BrowserSessionError('Browser session references are exhausted.');
    this.#sessionCounter += 1;
    const sessionId = `b${this.#incarnation}.${String(this.#sessionCounter)}`;
    const session: TrackedSession = {
      sessionId,
      lifetime: new AbortController(),
      origin: input.origin,
      context: input.context,
      browser: input.browser,
      profileDirectory: input.profileDirectory,
      cdpEndpoint: input.cdpEndpoint,
      connectionEndpoint: input.connectionEndpoint ?? null,
      executablePath: input.executablePath,
      source: input.source,
      headless: input.headless,
      startedAt: new Date().toISOString(),
      pages: new Map(),
      activePageId: null,
      pageCounter: 0,
    };
    this.sessions.set(sessionId, session);
    try {
      for (const page of input.context.pages()) this.trackPage(session, page);
      if (input.preferredPage) {
        const selected = [...session.pages.values()].find(tracked => tracked.page === input.preferredPage);
        if (!selected) throw new BrowserPageConnectionError();
        session.activePageId = selected.pageId;
      }
      input.context.on('page', (page: Page) => { this.trackPage(session, page); });
      // A browser the person closes must stop being the session calls default to.
      input.context.on('close', () => { this.retireClosedSession(session); });
      this.#assertOpen();
      return this.describe(session);
    } catch (error) {
      this.forgetSession(session);
      throw error;
    }
  }

  private trackPage(session: TrackedSession, page: Page): void {
    if (this.#closing || this.sessions.get(session.sessionId) !== session) return;
    for (const tracked of session.pages.values()) if (tracked.page === page) return;
    if (session.pageCounter >= Number.MAX_SAFE_INTEGER) throw new BrowserSessionError('Browser page references are exhausted.');
    session.pageCounter += 1;
    const pageId = `${session.sessionId}p${String(session.pageCounter)}`;
    const tracked = { pageId, page, lifetime: new AbortController() };
    session.pages.set(pageId, tracked);
    session.activePageId ??= pageId;
    try { page.on('close', () => { this.forgetPage(session, tracked); }); }
    catch (error) { this.forgetPage(session, tracked); throw error; }
  }

  /**
   * Be told whenever a session ends, whichever path ends it. This manager is
   * the one owner of that moment, so what others hold for a session (typed
   * card material, snapshots) is dropped from here. Returns the unsubscribe.
   */
  onSessionEnded(listener: (sessionId: string) => void): () => void {
    this.#sessionEndedListeners.add(listener);
    return () => { this.#sessionEndedListeners.delete(listener); };
  }

  /** Be told whenever a page ends, whichever path ends it. Returns the unsubscribe. */
  onPageEnded(listener: (sessionId: string, pageId: string) => void): () => void {
    this.#pageEndedListeners.add(listener);
    return () => { this.#pageEndedListeners.delete(listener); };
  }

  #tell(label: string, sessionId: string, call: () => void): void {
    try { call(); } catch (error) {
      logger.warn(`A browser ${label} listener failed`, { sessionId, error: summarizeError(error) });
    }
  }

  private forgetPage(session: TrackedSession, tracked: TrackedPage): void {
    if (session.pages.get(tracked.pageId) !== tracked) return;
    session.pages.delete(tracked.pageId);
    if (session.activePageId === tracked.pageId) session.activePageId = session.pages.keys().next().value ?? null;
    tracked.lifetime.abort(new BrowserSessionError('The original browser page was closed.'));
    for (const listener of this.#pageEndedListeners) this.#tell('page-ended', session.sessionId, () => listener(session.sessionId, tracked.pageId));
  }

  /** Drop a session whose browser went away underneath it, releasing an attached transport too. */
  private retireClosedSession(session: TrackedSession): void {
    if (this.#closing || this.sessions.get(session.sessionId) !== session) return;
    try {
      if (session.origin === 'attached') this.releaseTrackedSession(session);
      else this.forgetSession(session);
    } catch (error) {
      logger.warn('Browser session closed underneath the agent could not be released cleanly', { sessionId: session.sessionId, error: summarizeError(error) });
    }
  }

  /** Sessions whose browser is known to be closed are dropped before anything is listed or chosen. */
  private pruneClosedSessions(): void {
    for (const session of [...this.sessions.values()]) if (!this.isSessionAlive(session)) this.retireClosedSession(session);
  }

  private forgetSession(session: TrackedSession): void {
    this.unlistSession(session);
    this.announceSessionEnded(session);
  }

  /** Takes the session off the registry and ends its lifetime, so new operations on it are refused. */
  private unlistSession(session: TrackedSession): void {
    if (this.sessions.get(session.sessionId) === session) this.sessions.delete(session.sessionId);
    session.lifetime.abort(new BrowserSessionError('The original browser session was closed or released.'));
  }

  /** Runs the session-ended listeners, which drop everything kept for the session. */
  private announceSessionEnded(session: TrackedSession): void {
    for (const listener of this.#sessionEndedListeners) this.#tell('session-ended', session.sessionId, () => listener(session.sessionId));
  }

  private describe(session: TrackedSession): BrowserSessionInfo {
    return {
      sessionId: session.sessionId,
      origin: session.origin,
      profileDirectory: session.profileDirectory,
      // Origin only: a path, query or user name in the endpoint can carry a capability.
      cdpEndpoint: session.cdpEndpoint === null ? null : cdpEndpointOrigin(session.cdpEndpoint),
      executablePath: session.executablePath,
      source: session.source,
      headless: session.headless,
      startedAt: session.startedAt,
      pageCount: session.pages.size,
      activePageId: session.activePageId,
      closableByAgent: session.origin === 'launched',
    };
  }

  list(): readonly BrowserSessionInfo[] {
    this.pruneClosedSessions();
    return [...this.sessions.values()].map((session) => this.describe(session));
  }

  info(sessionId: string): BrowserSessionInfo {
    return this.describe(this.require(sessionId));
  }

  hasSessions(): boolean {
    return this.sessions.size > 0;
  }

  /** The session a call should act on when none is named. */
  defaultSessionId(): string | null {
    this.pruneClosedSessions();
    const first = this.sessions.keys().next();
    return first.done === true ? null : first.value;
  }

  private require(sessionId: string): TrackedSession {
    this.#assertOpen();
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new BrowserSessionError(
        `No browser session named ${sessionId}.`,
        'Call the browser tool with action:"launch" to start one, or action:"status" to list the live sessions.',
      );
    }
    return session;
  }

  requireContext(sessionId: string): BrowserContext {
    return this.require(sessionId).context;
  }

  /** Host-only reads keep the exact selected page owned until native I/O settles. */
  async withPage<T>(sessionId: string, pageId: string, read: (page: Page, assertCurrent: () => void, signal: AbortSignal) => Promise<T>): Promise<T> {
    const session = this.require(sessionId), tracked = session.pages.get(pageId);
    if (!tracked) throw new BrowserSessionError('The selected browser page is no longer available.', 'Read a live page before retrying.');
    return this.#operations.run('browser session operation', async () => {
      const current = (): void => {
        this.assertSessionCurrent(session);
        if (session.pages.get(pageId) !== tracked) throw new BrowserSessionError('The selected browser page was closed.', 'Read a live page before retrying.');
        tracked.lifetime.signal.throwIfAborted();
      };
      const signal = AbortSignal.any([this.#retiring.signal, session.lifetime.signal, tracked.lifetime.signal]);
      current(); const result = await read(tracked.page, current, signal); current(); return result;
    });
  }

  private assertSessionCurrent(session: TrackedSession): void {
    this.#assertOpen();
    if (this.sessions.get(session.sessionId) !== session) throw new BrowserSessionError(
      'The browser session was released or closed while this operation was pending.',
      'Select a live browser session before starting another operation.',
    );
  }

  /** Private host recovery input, not a public session view or attach grant.
   * A launched browser with no reconnectable connection reports no evidence.
   * The actual page lifetime and all pending protocol I/O remain owned here. */
  pageConnection(sessionId: string, pageId: string, input: BrowserProvisionLifetime = {}): Promise<BrowserPageConnection | null> {
    const owner = this.ownLifetime(input), session = this.require(sessionId);
    return this.withPage(sessionId, pageId, async (page, current) => {
      const active = () => { current(); assertProvisionCurrent(owner); this.assertSessionCurrent(session); };
      active();
      const endpoint = session.connectionEndpoint;
      if (!endpoint) return null;
      const result = await observeBrowserPageConnection(session.context, page, endpoint, active);
      active(); return result;
    });
  }

  /** Reconnect only the retained browser and native tab/documents. The host
   * must independently hold original continuation authority. Currentness here
   * retains this page/owner; effects still validate current terms and controls. */
  restorePage(value: BrowserPageConnection, input: BrowserProvisionLifetime): Promise<RestoredBrowserPage> {
    const original = captureBrowserPageConnection(value), owner = this.ownLifetime(input);
    return this.#creations.run('browser session operation', async () => {
      let sessionId: string | undefined;
      try {
        assertProvisionCurrent(owner);
        // Status may show the origin, never the private browser path/query.
        const info = await this.attachOwned(new URL(original.endpoint).origin, original, owner);
        sessionId = info.sessionId;
        assertProvisionCurrent(owner);
        const session = this.require(sessionId), pageId = info.activePageId;
        if (!pageId || session.connectionEndpoint !== original.endpoint) throw new BrowserPageConnectionError();
        const tracked = session.pages.get(pageId);
        if (!tracked) throw new BrowserPageConnectionError();
        const originalHost = this.hosts.get(sessionId);
        let retired = false, closing: Promise<void> | undefined;
        const current = () => {
          assertProvisionCurrent(owner); this.assertSessionCurrent(session);
          if (retired || session.pages.get(pageId) !== tracked) throw new BrowserPageConnectionError();
          tracked.lifetime.signal.throwIfAborted();
        };
        current();
        const observed = await this.pageConnection(sessionId, pageId, { signal: owner.signal, assertCurrent: current });
        current();
        if (!isDeepStrictEqual(observed, original)) throw new BrowserPageConnectionError();
        return Object.freeze({ sessionId, pageId, assertCurrent: current, release: () => {
          if (closing) return closing;
          let resolve!: () => void, reject!: (error: unknown) => void;
          closing = new Promise<void>((done, failed) => { resolve = done; reject = failed; });
          retired = true;
          void this.retireAttachment(session.sessionId, originalHost).then(resolve, reject);
          return closing;
        } });
      } catch {
        try { if (sessionId !== undefined) await this.retireAttachment(sessionId); }
        finally { throw new BrowserPageConnectionError(); }
      }
    });
  }

  async page(sessionId: string, pageId?: string): Promise<{ readonly pageId: string; readonly page: Page }> {
    const session = this.require(sessionId);
    return this.#operations.run('page owned', () => this.pageOwned(session, pageId));
  }

  private async pageOwned(session: TrackedSession, pageId?: string): Promise<Pick<TrackedPage, 'pageId' | 'page'>> {
    this.assertSessionCurrent(session);
    if (pageId) {
      const tracked = session.pages.get(pageId);
      if (!tracked) {
        throw new BrowserSessionError(
          `Session ${session.sessionId} has no page ${pageId}.`,
          'Call action:"tabs" to list the pages this session controls.',
        );
      }
      tracked.lifetime.signal.throwIfAborted();
      return { pageId: tracked.pageId, page: tracked.page };
    }
    if (session.activePageId) {
      const tracked = session.pages.get(session.activePageId);
      if (tracked) { tracked.lifetime.signal.throwIfAborted(); return { pageId: tracked.pageId, page: tracked.page }; }
    }
    return this.createPage(session, false);
  }

  async newPage(sessionId: string): Promise<{ readonly pageId: string; readonly page: Page }> {
    const session = this.require(sessionId);
    return this.#operations.run('create page', () => this.createPage(session, true));
  }

  private async createPage(session: TrackedSession, activate: boolean): Promise<Pick<TrackedPage, 'pageId' | 'page'>> {
    this.assertSessionCurrent(session);
    const page = await session.context.newPage();
    this.#unpublishedPages.add(page);
    try {
      this.assertSessionCurrent(session);
      this.trackPage(session, page);
      this.assertSessionCurrent(session);
      const registered = [...session.pages.values()].find((entry) => entry.page === page);
      if (!registered) throw new BrowserSessionError('The browser did not return a usable page.', null);
      registered.lifetime.signal.throwIfAborted();
      if (activate) session.activePageId = registered.pageId;
      this.#unpublishedPages.delete(page);
      return { pageId: registered.pageId, page: registered.page };
    } catch (error) {
      // This page was created by this exact pending operation. Never close
      // another existing tab or the attached context/browser to clean it up.
      try {
        await this.retirePage(page);
        for (const tracked of session.pages.values()) if (tracked.page === page) this.forgetPage(session, tracked);
      }
      catch (cleanup) { throw new AggregateError([error, cleanup], 'The unpublished browser page could not be retired cleanly'); }
      throw error;
    }
  }

  /** Close only the selected original tab; keep its actual native work owned. */
  async closePage(sessionId: string, pageId: string): Promise<void> {
    const session = this.require(sessionId);
    return this.#operations.run('browser session operation', async () => {
      this.assertSessionCurrent(session);
      const tracked = session.pages.get(pageId);
      if (!tracked) throw new BrowserSessionError(
        `Session ${sessionId} has no page ${pageId}.`,
        'Call action:"tabs" to list the pages this session controls.',
      );
      tracked.lifetime.abort(new BrowserSessionError('The original browser page is closing.'));
      await this.retirePage(tracked.page);
      this.forgetPage(session, tracked);
    });
  }

  private retirePage(page: Page): Promise<void> {
    const existing = this.#pageClosures.get(page);
    if (existing) return existing;
    let resolve!: () => void, reject!: (error: unknown) => void;
    const closing = new Promise<void>((done, failed) => { resolve = done; reject = failed; });
    this.#unpublishedPages.add(page);
    this.#pageClosures.set(page, closing);
    const done = (): void => { this.#pageClosures.delete(page); this.#unpublishedPages.delete(page); resolve(); };
    const failed = (error: unknown): void => { this.#pageClosures.delete(page); reject(error); };
    try { void Promise.resolve(page.close()).then(done, failed); } catch (error) { failed(error); }
    void closing.catch(() => {});
    return closing;
  }

  setActivePage(sessionId: string, pageId: string): void {
    const session = this.require(sessionId);
    const tracked = session.pages.get(pageId);
    if (!tracked) {
      throw new BrowserSessionError(
        `Session ${sessionId} has no page ${pageId}.`,
        'Call action:"tabs" to list the pages this session controls.',
      );
    }
    tracked.lifetime.signal.throwIfAborted();
    session.activePageId = pageId;
  }

  async pageList(sessionId: string): Promise<readonly BrowserPageInfo[]> {
    const session = this.require(sessionId);
    return this.#operations.run('page list owned', () => this.pageListOwned(session));
  }

  private async pageListOwned(session: TrackedSession): Promise<readonly BrowserPageInfo[]> {
    const infos: BrowserPageInfo[] = [];
    // A host-backed browser cannot push tab events; ask it which tabs exist.
    try { await refreshRemotePages(session.context); } catch (error) {
      logger.warn('Browser tabs could not be refreshed from the browser host', { sessionId: session.sessionId, error: summarizeError(error) });
    }
    this.assertSessionCurrent(session);
    for (const tracked of [...session.pages.values()]) {
      this.assertSessionCurrent(session);
      if (tracked.lifetime.signal.aborted) continue;
      let title = '';
      try {
        title = await tracked.page.title();
      } catch {
        title = '';
      }
      this.assertSessionCurrent(session);
      if (session.pages.get(tracked.pageId) !== tracked || tracked.lifetime.signal.aborted) continue;
      const url = tracked.page.url();
      this.assertSessionCurrent(session);
      infos.push({
        pageId: tracked.pageId,
        url,
        title,
        active: tracked.pageId === session.activePageId,
      });
    }
    this.assertSessionCurrent(session);
    return infos;
  }

  /**
   * Ends a browser this agent started. Attached browsers are refused: the agent
   * has no path to end a session a person is using. Closing a TAB inside an
   * attached browser is a separate, page-scoped action.
   */
  async closeSession(sessionId: string): Promise<BrowserSessionInfo> {
    const session = this.require(sessionId);
    if (session.origin === 'attached') {
      throw new BrowserSessionError(
        `Session ${sessionId} is an attached browser that this agent did not start, so it cannot be closed from here.`,
        'Use action:"release" to disconnect from it and leave the browser running, or close the browser yourself.',
      );
    }
    const info = this.describe(session);
    // Unlisted now, so nothing new starts on it while the close runs; its end
    // is announced only once the browser is gone, so the session's snapshots
    // and armed card material stay in force while its pages are still open.
    this.unlistSession(session);
    return this.#operations.run('browser session operation', async () => {
      try { await this.closeContext(session.context); } catch (error) {
        // The browser is still there: list it again, with a fresh lifetime, so
        // the close can be retried instead of the session vanishing.
        if (!this.#closing && !this.sessions.has(session.sessionId)) {
          session.lifetime = new AbortController();
          this.sessions.set(session.sessionId, session);
        } else {
          // No one owns the session any more: drop what was kept for it.
          this.announceSessionEnded(session);
        }
        throw error;
      }
      this.announceSessionEnded(session);
      return info;
    });
  }

  /**
   * Retain failures and coalesce actual native context closure across callers.
   * The close is bounded: a launched browser that has not closed within 5 s
   * has its process group killed (and 2 s more to go); one whose end still
   * cannot be confirmed fails the close with StillRunningError naming its pid,
   * and stays owned so shutdown reports it.
   */
  private closeContext(context: BrowserContext): Promise<void> {
    const existing = this.#contextClosures.get(context);
    if (existing) return existing;
    let resolve!: () => void, reject!: (error: unknown) => void;
    const closing = new Promise<void>((done, failed) => { resolve = done; reject = failed; });
    this.#unpublishedContexts.add(context);
    this.#contextClosures.set(context, closing);
    let closeError: { error: unknown } | undefined;
    const pid = this.#launchedPids.get(context);
    const scope = new OwnedScope('browser context close', { stopDeadlineMs: CONTEXT_CLOSE_DEADLINE_MS });
    const closed = scope.run('browser context close', () => Promise.resolve(context.close()))
      .then(() => {}, (error: unknown) => { closeError = { error }; });
    if (pid !== undefined) {
      // The polite stop is context.close(); the scope only escalates to SIGKILL of the browser's process group.
      scope.child('browser process', {
        pid,
        kill: signal => {
          if (signal === 'SIGTERM') return;
          try { process.kill(process.platform === 'win32' ? pid : -pid, signal); } catch { /* already gone */ }
        },
        exited: closed,
      });
    }
    void scope.close('the browser session is closing').then(report => {
      this.#contextClosures.delete(context);
      if (report.stillRunning.length > 0) {
        reject(new StillRunningError('The browser', report));
        return;
      }
      if (report.killed.length > 0) logger.warn('The browser did not close within its deadline; its process was killed', { pid });
      if (closeError && report.killed.length === 0) { reject(closeError.error); return; }
      this.#unpublishedContexts.delete(context);
      this.#launchedPids.delete(context);
      resolve();
    });
    void closing.catch(() => {});
    return closing;
  }

  /**
   * Disconnects from a session without ending the browser. For attached
   * browsers this is the ONLY exit: the CDP transport is dropped and the
   * user's browser keeps running with its tabs and login intact.
   */
  release(sessionId: string): BrowserSessionInfo {
    const session = this.require(sessionId);
    return this.releaseTrackedSession(session);
  }

  private releaseTrackedSession(session: TrackedSession): BrowserSessionInfo {
    const info = this.describe(session);
    this.forgetSession(session);
    const host = this.hosts.get(session.sessionId);
    if (host) {
      // Ends the helper process, never the browser it was talking to.
      void this.retireHost(host).catch(() => {});
      this.hosts.delete(session.sessionId);
    }
    const browser = session.browser;
    if (browser) {
      // Retire the transport before another admitted continuation can run.
      // A failed detach remains owned for shutdown retry/reporting.
      this.#unpublishedBrowsers.add(browser);
      this.retireBrowserClient(browser);
    }
    return info;
  }

  private async retireAttachment(sessionId: string, originalHost?: BrowserHostClient): Promise<void> {
    const session = this.sessions.get(sessionId), host = this.hosts.get(sessionId) ?? originalHost;
    if (session) this.releaseTrackedSession(session);
    else if (host) this.hosts.delete(sessionId);
    if (host) await this.retireHost(host);
  }

  /** Keep failed detachments retained, and never detach twice when shutdown
   * already interrupted a pending native restore through the same client. */
  private retireBrowserClient(browser: Browser): void {
    if (!this.#unpublishedBrowsers.has(browser)) return;
    detachBrowser(browser); this.#unpublishedBrowsers.delete(browser);
  }

  /** Closes only what this agent launched. Attached browsers are left running. */
  shutdown(): Promise<void> {
    if (this.#closing) return this.#closing;
    let resolve!: () => void, reject!: (error: unknown) => void;
    // Publish retirement before cancellation can reenter this owner.
    this.#closing = new Promise<void>((done, failed) => { resolve = done; reject = failed; });
    this.#retiring.abort(new BrowserSessionError('The browser service is shutting down.'));
    // Stop published and not-yet-published helpers before joining creation:
    // their pending CDP attach/RPC may otherwise keep creation waiting forever.
    const helpers = new Set([...this.hosts.values(), ...this.#unpublishedHosts, ...this.#hostRetirements.keys()]);
    void Promise.allSettled([...helpers].map(host => this.retireHost(host))).then(async results => {
      const errors: unknown[] = [];
      for (const result of results) if (result.status === 'rejected') errors.push(result.reason);
      // Restoring a page performs native protocol I/O inside creation. Its
      // pending read may require this disconnect to settle; joining creation
      // before retiring its CDP client would deadlock shutdown.
      for (const session of [...this.sessions.values()]) if (session.origin === 'attached' && session.browser) {
        try { this.releaseTrackedSession(session); } catch (error) { errors.push(error); }
      }
      for (const browser of this.#unpublishedBrowsers) {
        try { this.retireBrowserClient(browser); } catch (error) { errors.push(error); }
      }
      if (!errors.length) {
        await this.#creations.join();
        this.hosts.clear();
        this.#unpublishedHosts.clear();
      }
      // A failed helper retirement must be reported without skipping cleanup
      // of other browsers already owned by the manager. Its unresolved work
      // and helper remain retained; failure never becomes successful drainage.
      // Issue existing tab cleanup before disconnect, but do not join a close
      // RPC before the disconnect that may be needed to settle that RPC.
      // A failed first attempt stays in the set and is retried after admitted
      // work settles; only unresolved cleanup makes shutdown fail.
      const pageCleanups = [...this.#unpublishedPages].map(page => this.retirePage(page).catch(() => {}));
      for (const session of [...this.sessions.values()]) {
        this.forgetSession(session);
        try {
          if (session.origin === 'launched') await this.closeContext(session.context);
          else if (session.browser) detachBrowser(session.browser);
        } catch (error) { errors.push(error); }
      }
      for (const context of this.#unpublishedContexts) {
        try { await this.closeContext(context); } catch (error) { errors.push(error); }
      }
      for (const browser of this.#unpublishedBrowsers) {
        try { this.retireBrowserClient(browser); } catch (error) { errors.push(error); }
      }
      await Promise.all(pageCleanups);
      // Retiring the native connection/context interrupts its pending RPCs.
      // Joining first could wait forever for a read that needs that disconnect.
      if (!errors.length) await this.#operations.join();
      // A dependency may ignore disconnect and still yield an owned new tab.
      // Its creation callback cleans it; retry a failed cleanup before success.
      for (const page of this.#unpublishedPages) {
        try { await this.retirePage(page); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, 'Browser ownership did not retire cleanly');
    }).then(resolve, reject);
    void this.#closing.catch(() => {});
    return this.#closing;
  }
}

export function hasDisplay(): boolean {
  if (process.platform === 'win32' || process.platform === 'darwin') return true;
  return Boolean(process.env.DISPLAY?.trim() || process.env.WAYLAND_DISPLAY?.trim());
}
