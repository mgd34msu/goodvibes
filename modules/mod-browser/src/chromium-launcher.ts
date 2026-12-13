import { existsSync, mkdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { JudgmentPort } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  buildSanitizedEnv,
  readBoundedJsonStrict,
  runContained,
  spawnContainedProcess,
  stopChildGracefully,
  type ContainedProcessHandle,
} from '@goodvibes/sandbox';
import { browserLaunchCauseBattery, browserProvisionFailureBattery } from './batteries.ts';

export interface ManagedChromiumOptions {
  readonly executablePath?: string | undefined;
  readonly profileName?: string | undefined;
  readonly headless?: boolean | undefined;
  readonly debugPort?: number | undefined;
  readonly profilesRoot?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly extraSecrets?: (() => readonly string[]) | undefined;
}

export interface ManagedChromiumStatus {
  readonly running: boolean;
  readonly pid?: number | undefined;
  readonly executablePath?: string | undefined;
  readonly profileDir?: string | undefined;
  readonly cdpConnected: boolean;
  readonly browserVersion?: string | undefined;
  readonly startedAt?: number | undefined;
  readonly lastError?: string | undefined;
}

export interface ChromiumDiagnostic {
  readonly cause: string;
  readonly summary: string;
  readonly evaluatedBy: 'deterministic' | 'system-one';
}

const SAFE_PROFILE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;

const BROWSER_NON_SECRET_ENV_KEYS = [
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'XAUTHORITY',
  'XDG_SESSION_TYPE',
  'CHROME_DEVEL_SANDBOX',
  'FONTCONFIG_PATH',
  'LANG',
  'LC_ALL',
  'TZ',
] as const;

function buildBrowserChildEnv(sourceEnv: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  const preserved: Record<string, string> = {};
  for (const key of BROWSER_NON_SECRET_ENV_KEYS) {
    const value = sourceEnv[key];
    if (value !== undefined) preserved[key] = value;
  }
  return buildSanitizedEnv(sourceEnv, preserved);
}

const CANDIDATE_BINARIES: Readonly<Record<string, readonly string[]>> = {
  linux: [
    'chromium',
    'chromium-browser',
    'google-chrome',
    'google-chrome-stable',
    'brave-browser',
    'microsoft-edge',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ],
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    'chromium',
    'google-chrome',
  ],
  win32: [
    'chrome.exe',
    'msedge.exe',
  ],
};

export function discoverChromiumBinary(overridePath?: string): string | null {
  if (overridePath?.trim()) {
    const p = resolve(overridePath.trim());
    return existsSync(p) ? p : null;
  }
  const envBin = process.env['GOODVIBES_CHROMIUM_PATH'];
  if (envBin?.trim() && existsSync(envBin.trim())) {
    return envBin.trim();
  }
  const list = CANDIDATE_BINARIES[process.platform] ?? CANDIDATE_BINARIES['linux']!;
  for (const candidate of list) {
    if (candidate.startsWith('/')) {
      if (existsSync(candidate)) return candidate;
    } else {
      const found = Bun.which(candidate);
      if (found && existsSync(found)) return found;
    }
  }
  return null;
}

export function buildChromiumLaunchArgs(params: {
  readonly profileDir: string;
  readonly debugPort: number;
  readonly headless: boolean;
}): string[] {
  const args = [
    `--user-data-dir=${params.profileDir}`,
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${params.debugPort}`,
    '--disable-blink-features=AutomationControlled',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    '--metrics-recording-only',
    '--disable-default-apps',
  ];
  if (params.headless) {
    args.push('--headless=new', '--disable-gpu');
  }
  return args;
}

export async function diagnoseLaunchFailure(
  stderr: string,
  judgmentPort?: JudgmentPort,
  extraSecrets?: readonly string[],
): Promise<ChromiumDiagnostic> {
  const lower = stderr.toLowerCase();
  if (/singletonlock|processsingleton|profile.*in use/.test(lower)) {
    return {
      cause: 'profile_locked',
      summary: 'Chromium profile directory is locked by another running browser instance.',
      evaluatedBy: 'deterministic',
    };
  }
  if (/missing x server|\$display|cannot open display|ozone|no usable sandbox|setuid sandbox/.test(lower)) {
    return {
      cause: 'missing_display_or_sandbox',
      summary: 'Chromium could not initialize display or sandbox; try headless mode or verify display permissions.',
      evaluatedBy: 'deterministic',
    };
  }
  if (/cannot open shared object|dyld|libgbm|libnss3|libatk|enoent|exec format/.test(lower)) {
    return {
      cause: 'binary_corrupt_or_missing',
      summary: 'Chromium binary or required shared system libraries are missing.',
      evaluatedBy: 'deterministic',
    };
  }
  if (/eaddrinuse|failed to bind|remote-debugging-port/.test(lower)) {
    return {
      cause: 'port_bind_failed',
      summary: 'Failed to bind loopback DevTools remote debugging port.',
      evaluatedBy: 'deterministic',
    };
  }
  if (judgmentPort) {
    try {
      const run = await browserLaunchCauseBattery.run(
        judgmentPort,
        { stderr: redactLocalText(stderr, extraSecrets).slice(0, 2_000) },
        { site: 'mod-browser.launch-cause' },
      );
      if (run.readings.cause.outcome === 'act') {
        return {
          cause: run.readings.cause.choice,
          summary: `Classified launch failure: ${run.readings.cause.choice}`,
          evaluatedBy: 'system-one',
        };
      }
    } catch { /* fall through */ }
  }
  return { cause: 'other', summary: redactLocalText(stderr, extraSecrets).trim().slice(0, 240) || 'Unknown Chromium launch failure', evaluatedBy: 'deterministic' };
}

export async function diagnoseProvisionFailure(
  stderr: string,
  judgmentPort?: JudgmentPort,
  extraSecrets?: readonly string[],
): Promise<ChromiumDiagnostic> {
  const lower = stderr.toLowerCase();
  if (/shared librar|libnss3|libgbm|libatk|dyld|ld\.so/.test(lower)) {
    return { cause: 'missing_shared_libs', summary: 'Missing shared system libraries required by Chromium.', evaluatedBy: 'deterministic' };
  }
  if (/eacces|eperm|enospc|permission denied|read-only file system/.test(lower)) {
    return { cause: 'disk_or_permissions', summary: 'Insufficient disk space or directory permissions.', evaluatedBy: 'deterministic' };
  }
  if (/enotfound|econnrefused|etimedout|certificate|tls/.test(lower)) {
    return { cause: 'network_blocked', summary: 'Network or TLS error during Chromium provisioning.', evaluatedBy: 'deterministic' };
  }
  if (/exec format|unsupported architecture/.test(lower)) {
    return { cause: 'unsupported_arch', summary: 'Binary architecture does not match this host.', evaluatedBy: 'deterministic' };
  }
  if (judgmentPort) {
    try {
      const run = await browserProvisionFailureBattery.run(
        judgmentPort,
        { stderr: redactLocalText(stderr, extraSecrets).slice(0, 2_000) },
        { site: 'mod-browser.provision-failure' },
      );
      if (run.readings.cause.outcome === 'act') {
        return { cause: run.readings.cause.choice, summary: `Classified provisioning failure: ${run.readings.cause.choice}`, evaluatedBy: 'system-one' };
      }
    } catch { /* fall through */ }
  }
  return { cause: 'other', summary: redactLocalText(stderr, extraSecrets).trim().slice(0, 240) || 'Unknown provisioning failure', evaluatedBy: 'deterministic' };
}

/**
 * Manages a local Chromium child process with isolated v4 profiles under `~/.goodvibes/next/browser/profiles/`.
 * Spawns strictly via `@goodvibes/sandbox`'s `spawnContainedProcess(..., { sandboxPolicy: 'host' })`
 * (stripping dynamic-linker env) and tears down via `stopChildGracefully`.
 */
export class ManagedChromiumManager {
  private child: ContainedProcessHandle | null = null;
  private launchPromise: Promise<ManagedChromiumStatus> | null = null;
  private launchGen = 0;
  private statusState: ManagedChromiumStatus = { running: false, cdpConnected: false };
  private internalCdpBaseUrl: string | undefined = undefined;
  private internalWsEndpoint: string | undefined = undefined;
  private readonly defaultProfilesRoot: string;
  private readonly fetchImpl: typeof fetch;
  private readonly extraSecrets?: (() => readonly string[]) | undefined;

  constructor(options?: {
    readonly profilesRoot?: string | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
    readonly extraSecrets?: (() => readonly string[]) | undefined;
  }) {
    this.defaultProfilesRoot = options?.profilesRoot ?? join(homedir(), '.goodvibes', 'next', 'browser', 'profiles');
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.extraSecrets = options?.extraSecrets;
  }

  private resolveExtraSecrets(override?: (() => readonly string[]) | undefined): readonly string[] | undefined {
    const a = this.extraSecrets?.();
    const b = override?.();
    if (!a?.length) return b;
    if (!b?.length) return a;
    return [...new Set([...a, ...b])];
  }

  getStatus(): ManagedChromiumStatus {
    return this.statusState;
  }

  /** Internal-only CDP base URL for BrowserController; never exposed over public RPCs. */
  getInternalCdpBaseUrl(): string | undefined {
    return this.statusState.running ? this.internalCdpBaseUrl : undefined;
  }

  /** Internal-only CDP endpoints for internal callers; never exposed over public RPCs. */
  getInternalEndpoints(): { readonly cdpBaseUrl?: string | undefined; readonly wsEndpoint?: string | undefined } | null {
    if (!this.statusState.running) return null;
    return {
      ...(this.internalCdpBaseUrl ? { cdpBaseUrl: this.internalCdpBaseUrl } : {}),
      ...(this.internalWsEndpoint ? { wsEndpoint: this.internalWsEndpoint } : {}),
    };
  }

  async verifyBinary(executablePath: string, cwd = tmpdir()): Promise<{ readonly ok: boolean; readonly version?: string; readonly error?: string }> {
    mkdirSync(cwd, { recursive: true });
    const res = await runContained([executablePath, '--version'], { cwd, timeoutMs: 5_000 });
    if (res.exitCode !== 0) {
      return { ok: false, error: res.stderr.trim() || `Exit ${res.exitCode}` };
    }
    return { ok: true, version: res.stdout.trim().slice(0, 160) };
  }

  async launch(options?: ManagedChromiumOptions & { readonly judgmentPort?: JudgmentPort | undefined }): Promise<ManagedChromiumStatus> {
    if (this.child && this.statusState.running) {
      return this.statusState;
    }
    if (this.launchPromise) {
      return this.launchPromise;
    }
    const task = this.launchInner(options).finally(() => {
      if (this.launchPromise === task) {
        this.launchPromise = null;
      }
    });
    this.launchPromise = task;
    return task;
  }

  private async launchInner(options?: ManagedChromiumOptions & { readonly judgmentPort?: JudgmentPort | undefined }): Promise<ManagedChromiumStatus> {
    if (this.child && this.statusState.running) {
      return this.statusState;
    }
    const gen = ++this.launchGen;

    const bin = discoverChromiumBinary(options?.executablePath);
    if (!bin) {
      const err = 'No Chromium/Chrome executable found. Install Chromium or set GOODVIBES_CHROMIUM_PATH.';
      this.internalCdpBaseUrl = undefined;
      this.internalWsEndpoint = undefined;
      this.statusState = { running: false, cdpConnected: false, lastError: err };
      throw new Error(err);
    }

    const profileName = (options?.profileName ?? 'default').trim();
    if (!SAFE_PROFILE_NAME.test(profileName) || profileName.includes('..')) {
      throw new Error(`Invalid browser profile name: "${profileName}"`);
    }
    const profilesRoot = resolve(options?.profilesRoot ?? this.defaultProfilesRoot);
    const profileDir = resolve(profilesRoot, profileName);
    if (profileDir === profilesRoot || !profileDir.startsWith(`${profilesRoot}/`)) {
      throw new Error(`Browser profile path escaped profiles root: "${profileName}"`);
    }
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });

    const verified = await this.verifyBinary(bin, tmpdir());
    if (gen !== this.launchGen) {
      throw new Error('Managed Chromium launch cancelled by shutdown.');
    }
    if (!verified.ok) {
      const diag = await diagnoseProvisionFailure(
        verified.error ?? '',
        options?.judgmentPort,
        this.resolveExtraSecrets(options?.extraSecrets),
      );
      if (gen !== this.launchGen) {
        throw new Error('Managed Chromium launch cancelled by shutdown.');
      }
      const err = `Chromium binary verification failed (${diag.cause}): ${diag.summary}`;
      this.internalCdpBaseUrl = undefined;
      this.internalWsEndpoint = undefined;
      this.statusState = { running: false, cdpConnected: false, executablePath: bin, profileDir, lastError: err };
      throw new Error(err);
    }

    const debugPort = Math.max(1024, Math.min(65535, Math.floor(options?.debugPort ?? 9222)));
    const headless = options?.headless ?? true;
    const args = buildChromiumLaunchArgs({ profileDir, debugPort, headless });
    const cdpBaseUrl = assertSafeServiceBaseUrl(`http://127.0.0.1:${debugPort}`, 'Managed Chromium CDP URL');

    const child = spawnContainedProcess([bin, ...args], {
      cwd: tmpdir(),
      env: buildBrowserChildEnv(process.env),
      sandboxPolicy: 'host',
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'pipe',
    });
    if (gen !== this.launchGen) {
      await stopChildGracefully(child, { graceMs: 500, forcedExitMs: 3_000 });
      throw new Error('Managed Chromium launch cancelled by shutdown.');
    }
    this.child = child;

    let stderrBuf = '';
    if (child.stderr) {
      const reader = child.stderr.getReader();
      const dec = new TextDecoder();
      void (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && stderrBuf.length < 16_384) {
              stderrBuf += dec.decode(value, { stream: true });
            }
          }
        } catch { /* ignore */ }
      })();
    }

    let exitedEarly = false;
    void child.exited.then(() => {
      exitedEarly = true;
      if (this.child === child) {
        this.child = null;
        this.internalCdpBaseUrl = undefined;
        this.internalWsEndpoint = undefined;
        this.statusState = { ...this.statusState, running: false, cdpConnected: false };
      }
    });

    // Probe loopback /json/version until CDP responds or child exits
    const fetchFn = options?.fetchImpl ?? this.fetchImpl;
    let wsEndpoint: string | undefined;
    let browserVersion = verified.version;
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && !exitedEarly && gen === this.launchGen) {
      try {
        const res = await fetchFn(`${cdpBaseUrl}/json/version`, {
          redirect: 'error',
          signal: AbortSignal.timeout(800),
        });
        if (gen !== this.launchGen) break;
        if (res.ok) {
          const info = (await readBoundedJsonStrict(res, 64 * 1024, 'CDP /json/version')) as {
            webSocketDebuggerUrl?: string;
            Browser?: string;
          };
          if (info.webSocketDebuggerUrl) {
            wsEndpoint = info.webSocketDebuggerUrl;
            browserVersion = info.Browser ?? browserVersion;
            break;
          }
        }
      } catch {
        // Not listening yet
      }
      if (gen !== this.launchGen) break;
      await new Promise<void>((r) => {
        const t = setTimeout(r, 100);
        (t as unknown as { unref?: () => void }).unref?.();
      });
    }

    if (gen !== this.launchGen) {
      if (this.child === child) {
        this.child = null;
      }
      await stopChildGracefully(child, { graceMs: 500, forcedExitMs: 3_000 });
      throw new Error('Managed Chromium launch cancelled by shutdown.');
    }

    if (!wsEndpoint) {
      await this.shutdown();
      const diag = await diagnoseLaunchFailure(
        stderrBuf,
        options?.judgmentPort,
        this.resolveExtraSecrets(options?.extraSecrets),
      );
      const err = `Managed Chromium failed to expose CDP (${diag.cause}): ${diag.summary}`;
      this.internalCdpBaseUrl = undefined;
      this.internalWsEndpoint = undefined;
      this.statusState = { running: false, cdpConnected: false, executablePath: bin, profileDir, lastError: err };
      throw new Error(err);
    }

    if (gen !== this.launchGen) {
      if (this.child === child) {
        this.child = null;
      }
      await stopChildGracefully(child, { graceMs: 500, forcedExitMs: 3_000 });
      throw new Error('Managed Chromium launch cancelled by shutdown.');
    }

    this.internalCdpBaseUrl = cdpBaseUrl;
    this.internalWsEndpoint = wsEndpoint;
    this.statusState = {
      running: true,
      pid: child.pid,
      executablePath: bin,
      profileDir,
      cdpConnected: true,
      ...(browserVersion ? { browserVersion } : {}),
      startedAt: Date.now(),
    };
    return this.statusState;
  }

  async shutdown(): Promise<void> {
    this.launchGen += 1;
    const c = this.child;
    this.child = null;
    this.internalCdpBaseUrl = undefined;
    this.internalWsEndpoint = undefined;
    if (c) {
      await stopChildGracefully(c, { graceMs: 500, forcedExitMs: 3_000 });
    }
    this.statusState = { ...this.statusState, running: false, cdpConnected: false };
  }
}
