/**
 * T3-parity in-app Google OAuth login & status management for Antigravity (`agy`).
 *
 * Mirrors T3 Code's `AntigravityAuth.ts` + `AntigravityDriver.ts:codeLogin`:
 * - Spawns `agy acp --gemini-dir <profileDir> --app-data-dir antigravity-acp --login`
 *   with `DISPLAY` and `WAYLAND_DISPLAY` stripped so `agy` prints the Google
 *   OAuth URL instead of trying to open a local browser.
 * - Strictly validates the emitted authorization URL (`https://accounts.google.com/o/oauth2/auth`,
 *   single `state`, `response_type=code`, `redirect_uri=https://antigravity.google/oauth-callback`).
 * - Accepts either the pasted authorization code or callback URL and writes it
 *   to stdin so `agy` completes the token exchange and stores the sign-in in
 *   the isolated profile directory.
 * - Never reads, parses, or logs OAuth token file contents.
 */
import { randomUUID } from 'node:crypto';
import { rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stopAcpChild } from '../acp/protocol.js';
import { spawnContained, type ContainedProcess } from '../runtime/sandbox/contained-spawn.js';
import { summarizeError } from '../utils/error-display.js';
import {
  buildAntigravityAcpArgs,
  buildAntigravityProfilePaths,
  prepareAntigravityProfile,
} from './antigravity-profile.js';
import { sanitizeAntigravityHostEnvironment } from './env.js';
import {
  ANTIGRAVITY_PAUSED_MESSAGE,
  HostedHarnessPausedError,
  isHarnessPaused,
} from './routing.js';
import type {
  HarnessAuthFlowPhase,
  HarnessAuthFlowSnapshot,
  HarnessAuthMethodSpec,
  HarnessAuthStatus,
} from './types.js';

export const ANTIGRAVITY_CODE_REDIRECT_URI = 'https://antigravity.google/oauth-callback';
const MAX_AUTHORIZATION_URL_LENGTH = 16_384;
const DEFAULT_AUTH_TIMEOUT_MS = 300_000;

export const ANTIGRAVITY_AUTH_METHODS: readonly HarnessAuthMethodSpec[] = [
  {
    id: 'oauth-personal',
    name: 'Google account (Antigravity subscription)',
    description: 'Sign in with your Google account using agy acp --login and paste the code.',
  },
] as const;

export interface ParsedAntigravityAuthorizationUrl {
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly state: string;
}

export type AntigravityAuthSpawnFn = (
  cmd: string[],
  opts: { readonly cwd: string; readonly env: Record<string, string> },
) => Bun.Subprocess | ContainedProcess;

export interface AntigravityAuthCheckOptions {
  readonly binaryPath?: string | undefined;
  readonly profileDir?: string | undefined;
  readonly profileId?: string | undefined;
  readonly userHome?: string | undefined;
  readonly now?: (() => number) | undefined;
}

export interface StartAntigravityAuthOptions {
  readonly binaryPath: string;
  readonly profileDir: string;
  readonly profileId?: string | undefined;
  readonly methodId?: string | undefined;
  readonly cwd?: string | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly userHome?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly timeoutMs?: number | undefined;
  readonly onAuthenticated?: (() => void | Promise<void>) | undefined;
  readonly onUpdate?: ((snapshot: HarnessAuthFlowSnapshot) => void) | undefined;
}

export interface AntigravityAuthFlowManagerDeps {
  readonly spawn?: AntigravityAuthSpawnFn | undefined;
  readonly now?: (() => number) | undefined;
}

/**
 * Strictly validate an Antigravity Google OAuth URL before surfacing it to the
 * operator (matching T3 Code's `parseAntigravityAuthorizationUrl`).
 */
export function parseAntigravityAuthorizationUrl(
  authorizationUrl: string,
  kind: 'code' | 'loopback' = 'code',
): ParsedAntigravityAuthorizationUrl | null {
  if (
    !authorizationUrl
    || authorizationUrl.length > MAX_AUTHORIZATION_URL_LENGTH
    || /\s/.test(authorizationUrl)
  ) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(authorizationUrl);
  } catch {
    return null;
  }
  const state = url.searchParams.get('state');
  const redirectUri = url.searchParams.get('redirect_uri');
  const expectedPath = kind === 'loopback' ? '/o/oauth2/v2/auth' : '/o/oauth2/auth';
  if (
    url.origin !== 'https://accounts.google.com'
    || url.pathname !== expectedPath
    || url.username !== ''
    || url.password !== ''
    || url.hash !== ''
    || url.searchParams.getAll('state').length !== 1
    || url.searchParams.getAll('redirect_uri').length !== 1
    || url.searchParams.getAll('response_type').length !== 1
    || url.searchParams.get('response_type') !== 'code'
    || state === null
    || state.length === 0
    || state.length > 512
    || /\s/.test(state)
    || redirectUri === null
  ) {
    return null;
  }
  if (kind === 'code') {
    if (redirectUri !== ANTIGRAVITY_CODE_REDIRECT_URI) return null;
    return { authorizationUrl, redirectUri, state };
  }
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/.test(redirectUri)) return null;
  let redirect: URL;
  try {
    redirect = new URL(redirectUri);
  } catch {
    return null;
  }
  if (Number(redirect.port) < 1_024) return null;
  return { authorizationUrl, redirectUri, state };
}

/**
 * Validate the pasted code or full callback URL for `agy acp --login`
 * (matching T3 Code's `antigravityLoginResponse`).
 */
export function validateAntigravityLoginResponse(
  pending: ParsedAntigravityAuthorizationUrl,
  response: string,
): string | null {
  const value = response.trim();
  if (!value) return null;
  if (/^[\w./~-]{1,2048}$/.test(value)) {
    return value;
  }
  if (value.length > MAX_AUTHORIZATION_URL_LENGTH || /\s/.test(value)) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (
    `${url.origin}${url.pathname}` !== pending.redirectUri
    || url.username !== ''
    || url.password !== ''
    || url.searchParams.getAll('state').length !== 1
    || url.searchParams.get('state') !== pending.state
    || url.searchParams.getAll('code').length !== 1
    || !url.searchParams.get('code')
  ) {
    return null;
  }
  return value;
}

async function isNonEmptyFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

/**
 * Check whether an Antigravity profile (or default `~/.gemini`) has a stored
 * Google sign-in token file without ever reading or inspecting its contents.
 */
export async function checkAntigravityAuthStatus(
  options: AntigravityAuthCheckOptions,
): Promise<HarnessAuthStatus> {
  const profileId = options.profileId?.trim() || 'default';
  if (isHarnessPaused('antigravity')) {
    return {
      harnessId: 'antigravity',
      profileId,
      loggedIn: false,
      available: false,
      authMethods: [],
      message: ANTIGRAVITY_PAUSED_MESSAGE,
    };
  }
  if (!options.binaryPath) {
    return {
      harnessId: 'antigravity',
      profileId,
      loggedIn: false,
      available: false,
      authMethods: ANTIGRAVITY_AUTH_METHODS,
      message: 'Antigravity CLI (agy) is not installed on this machine.',
    };
  }

  if (options.profileDir?.trim()) {
    const paths = buildAntigravityProfilePaths(options.profileDir, profileId);
    const hasToken = (await isNonEmptyFile(paths.tokenPath)) || (await isNonEmptyFile(paths.legacyTokenPath));
    return {
      harnessId: 'antigravity',
      profileId,
      loggedIn: hasToken,
      available: true,
      binaryPath: options.binaryPath,
      authMethods: ANTIGRAVITY_AUTH_METHODS,
      ...(hasToken
        ? {
            account: {
              subscriptionType: 'google',
              planLabel: 'Google account',
              tokenSource: 'oauth-personal',
            },
            message: 'Signed in with Google.',
          }
        : {
            message: 'Sign in with Google to use Antigravity.',
          }),
    };
  }

  const userHome = options.userHome ?? homedir();
  const globalCandidates = [
    join(userHome, '.gemini', 'antigravity-acp', 'antigravity-oauth-token'),
    join(userHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    join(userHome, '.gemini', 'antigravity-acp', 'acp_token.json'),
  ];
  for (const candidate of globalCandidates) {
    if (await isNonEmptyFile(candidate)) {
      return {
        harnessId: 'antigravity',
        profileId,
        loggedIn: true,
        available: true,
        binaryPath: options.binaryPath,
        authMethods: ANTIGRAVITY_AUTH_METHODS,
        account: {
          subscriptionType: 'google',
          planLabel: 'Google account',
          tokenSource: 'oauth-personal',
        },
        message: 'Signed in with Google.',
      };
    }
  }

  return {
    harnessId: 'antigravity',
    profileId,
    loggedIn: false,
    available: true,
    binaryPath: options.binaryPath,
    authMethods: ANTIGRAVITY_AUTH_METHODS,
    message: 'Antigravity is installed. Sign in with Google to verify account access.',
  };
}

/**
 * Remove stored OAuth token files for an isolated Antigravity profile
 * (including any copied `usage-home` token).
 */
export async function logoutAntigravityAuth(options: {
  readonly profileDir: string;
  readonly profileId?: string | undefined;
}): Promise<void> {
  if (isHarnessPaused('antigravity')) {
    throw new HostedHarnessPausedError('antigravity');
  }
  const paths = buildAntigravityProfilePaths(options.profileDir, options.profileId);
  await Promise.all([
    rm(paths.tokenPath, { force: true }).catch(() => {}),
    rm(paths.legacyTokenPath, { force: true }).catch(() => {}),
    rm(paths.usageTokenPath, { force: true }).catch(() => {}),
  ]);
}

function stripDisplayVars(env: Record<string, string>): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (upper === 'DISPLAY' || upper === 'WAYLAND_DISPLAY') continue;
    next[key] = value;
  }
  return next;
}

interface ActiveAntigravityFlow {
  readonly id: string;
  readonly profileId: string;
  readonly profileDir: string;
  readonly methodId: string;
  readonly expiresAt: string;
  phase: HarnessAuthFlowPhase;
  authorizationUrl: string | undefined;
  pendingAuth: ParsedAntigravityAuthorizationUrl | undefined;
  acceptsCode: boolean;
  codeSubmitted: boolean;
  message: string | undefined;
  child: Bun.Subprocess | ContainedProcess | null;
  stdinSink: import('bun').FileSink | null;
  timer: ReturnType<typeof setTimeout> | null;
  readers: ReadableStreamDefaultReader<Uint8Array>[];
  onUpdate: ((snapshot: HarnessAuthFlowSnapshot) => void) | undefined;
  onAuthenticated: (() => void | Promise<void>) | undefined;
}

/**
 * Manages interactive `agy acp --login` flows for Antigravity profiles.
 */
export class AntigravityAuthFlowManager {
  private readonly now: () => number;
  private activeFlow: ActiveAntigravityFlow | null = null;
  private lastSnapshot: HarnessAuthFlowSnapshot | null = null;

  constructor(private readonly deps: AntigravityAuthFlowManagerDeps = {}) {
    this.now = deps.now ?? Date.now;
  }

  getSnapshot(): HarnessAuthFlowSnapshot | null {
    if (this.activeFlow) {
      return this.snapshotOf(this.activeFlow);
    }
    return this.lastSnapshot;
  }

  async start(options: StartAntigravityAuthOptions): Promise<HarnessAuthFlowSnapshot> {
    if (isHarnessPaused('antigravity')) {
      throw new HostedHarnessPausedError('antigravity');
    }
    if (this.activeFlow) {
      await this.cancel(this.activeFlow.id);
    }

    const methodId = options.methodId?.trim() || 'oauth-personal';
    if (methodId !== 'oauth-personal') {
      throw new Error(`Unsupported Antigravity sign-in method "${methodId}".`);
    }

    const paths = await prepareAntigravityProfile({
      profileDir: options.profileDir,
      profileId: options.profileId,
      userHome: options.userHome,
      platform: options.platform,
    });

    // Loop while activeFlow exists so concurrent start() calls never slip in
    // during `await stopAcpChild()` and get overwritten/orphaned.
    while (this.activeFlow) {
      await this.cancel(this.activeFlow.id);
    }

    const timeoutMs = Math.max(5_000, options.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS);
    const profileId = options.profileId?.trim() || 'default';
    const flow: ActiveAntigravityFlow = {
      id: `agy-auth-${randomUUID().slice(0, 10)}`,
      profileId,
      profileDir: paths.geminiHome,
      methodId,
      expiresAt: new Date(this.now() + timeoutMs).toISOString(),
      phase: 'starting',
      authorizationUrl: undefined,
      pendingAuth: undefined,
      acceptsCode: false,
      codeSubmitted: false,
      message: 'Starting Antigravity Google sign-in…',
      child: null,
      stdinSink: null,
      timer: null,
      readers: [],
      onUpdate: options.onUpdate,
      onAuthenticated: options.onAuthenticated,
    };
    this.activeFlow = flow;
    this.publish(flow);

    const sanitizedEnv = sanitizeAntigravityHostEnvironment(options.baseEnv ?? process.env, {
      geminiDir: paths.geminiHome,
      platform: options.platform,
    });
    const env = stripDisplayVars(sanitizedEnv);
    const cwd = options.cwd ?? paths.geminiHome;
    const argv = [options.binaryPath, ...buildAntigravityAcpArgs(paths.geminiHome), '--login'];

    const spawnFn: AntigravityAuthSpawnFn = this.deps.spawn ?? ((cmd, spawnOpts) =>
      spawnContained({
        argv: cmd,
        cwd: spawnOpts.cwd,
        env: spawnOpts.env,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        origin: 'project',
        sandboxPolicy: 'host',
        containment: {
          boundary: 'host-allowed',
          network: 'on',
          writable: [paths.geminiHome],
          reason: 'Official Antigravity CLI Google OAuth sign-in (agy acp --login)',
        },
      }));

    try {
      const child = spawnFn(argv, { cwd, env });
      if (this.activeFlow !== flow) {
        this.terminateChild(child);
        return this.snapshotOf(flow);
      }
      flow.child = child;
      flow.stdinSink = (child.stdin as import('bun').FileSink | null | undefined) ?? null;

      flow.timer = setTimeout(() => {
        if (this.activeFlow !== flow) return;
        this.finishFlow(
          flow,
          'failed',
          flow.phase === 'starting'
            ? 'Antigravity did not respond in time. Check your installation and network connection, then retry.'
            : 'Google sign-in expired. Start sign-in again.',
        );
      }, timeoutMs);
      (flow.timer as unknown as { unref?: () => void }).unref?.();

      if (child.stdout && typeof child.stdout !== 'number') {
        void this.watchOutputStream(flow, child.stdout as unknown as ReadableStream<Uint8Array>);
      }
      if (child.stderr && typeof child.stderr !== 'number') {
        void this.watchOutputStream(flow, child.stderr as unknown as ReadableStream<Uint8Array>);
      }

      void child.exited.then(
        async (exitCode) => {
          if (this.activeFlow !== flow) return;
          if (exitCode === 0) {
            if (flow.onAuthenticated) {
              try {
                await flow.onAuthenticated();
              } catch {
                // Non-fatal post-auth refresh failure.
              }
            }
            if (this.activeFlow === flow) {
              this.finishFlow(flow, 'succeeded', 'Signed in with Google.');
            }
          } else {
            this.finishFlow(
              flow,
              'failed',
              `Antigravity sign-in exited with code ${exitCode}. Start sign-in again.`,
            );
          }
        },
        (err) => {
          if (this.activeFlow !== flow) return;
          this.finishFlow(flow, 'failed', `Antigravity sign-in stopped unexpectedly: ${summarizeError(err)}`);
        },
      );
    } catch (err) {
      this.finishFlow(flow, 'failed', `Could not start Antigravity sign-in: ${summarizeError(err)}`);
    }

    return this.snapshotOf(flow);
  }

  async submitCode(flowId: string, rawCode: string): Promise<HarnessAuthFlowSnapshot> {
    const flow = this.activeFlow;
    if (!flow || flow.id !== flowId) {
      throw new Error('No matching Antigravity sign-in flow is active.');
    }
    if (flow.phase !== 'waiting' || !flow.pendingAuth) {
      throw new Error('Antigravity sign-in is not waiting for a code.');
    }
    if (flow.codeSubmitted) {
      return this.snapshotOf(flow);
    }
    const validated = validateAntigravityLoginResponse(flow.pendingAuth, rawCode);
    if (!validated) {
      throw new Error('Paste the sign-in code shown on the Antigravity page, or its callback URL.');
    }
    if (!flow.stdinSink) {
      throw new Error('Antigravity sign-in process stdin is unavailable.');
    }

    flow.codeSubmitted = true;
    flow.acceptsCode = false;
    flow.phase = 'verifying';
    flow.message = 'Completing Google sign-in…';
    this.publish(flow);

    try {
      await Promise.resolve(flow.stdinSink.write(`${validated}\n`));
      if (typeof flow.stdinSink.flush === 'function') {
        await flow.stdinSink.flush();
      }
      if (typeof flow.stdinSink.end === 'function') {
        await flow.stdinSink.end();
      }
    } catch (err) {
      this.finishFlow(flow, 'failed', `Could not deliver sign-in code to Antigravity: ${summarizeError(err)}`);
    }

    return this.snapshotOf(flow);
  }

  async cancel(flowId?: string): Promise<boolean> {
    const flow = this.activeFlow;
    if (!flow || (flowId && flow.id !== flowId)) {
      return false;
    }
    const child = flow.child;
    flow.child = null;
    this.finishFlow(flow, 'cancelled', 'Google sign-in was cancelled.');
    if (child) {
      await stopAcpChild(child).catch(() => {});
    }
    return true;
  }

  async dispose(): Promise<void> {
    await this.cancel();
  }

  private async watchOutputStream(
    flow: ActiveAntigravityFlow,
    stream: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const reader = stream.getReader();
    flow.readers.push(reader);
    const decoder = new TextDecoder();
    let pending = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (this.activeFlow !== flow) break;
        if (!value) continue;
        pending += decoder.decode(value, { stream: true });
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        if (pending.length > MAX_AUTHORIZATION_URL_LENGTH + 256) {
          pending = '';
        }
        for (const rawLine of lines) {
          this.handleOutputLine(flow, rawLine);
        }
      }
      if (pending && this.activeFlow === flow) {
        this.handleOutputLine(flow, pending);
      }
    } catch {
      // Stream closed during shutdown/cancel.
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore release error.
      }
    }
  }

  private handleOutputLine(flow: ActiveAntigravityFlow, rawLine: string): void {
    if (this.activeFlow !== flow || flow.phase !== 'starting') return;
    const trimmed = rawLine.trim();
    const urlIdx = trimmed.indexOf('https://accounts.google.com/');
    if (urlIdx < 0) return;
    const candidate = trimmed.slice(urlIdx).split(/\s+/)[0] ?? '';
    const parsed = parseAntigravityAuthorizationUrl(candidate, 'code');
    if (!parsed) {
      this.finishFlow(flow, 'failed', 'Antigravity returned an invalid Google sign-in link.');
      return;
    }
    flow.pendingAuth = parsed;
    flow.authorizationUrl = parsed.authorizationUrl;
    flow.acceptsCode = true;
    flow.phase = 'waiting';
    flow.message = 'Open the Google sign-in link, then paste the code from the Antigravity page here.';
    this.publish(flow);
  }

  private finishFlow(
    flow: ActiveAntigravityFlow,
    phase: Extract<HarnessAuthFlowPhase, 'succeeded' | 'failed' | 'cancelled'>,
    message: string,
  ): void {
    if (this.activeFlow !== flow) return;
    this.activeFlow = null;
    if (flow.timer) {
      clearTimeout(flow.timer);
      flow.timer = null;
    }
    for (const reader of flow.readers.splice(0)) {
      void reader.cancel().catch(() => {});
    }
    flow.phase = phase;
    flow.authorizationUrl = undefined;
    flow.pendingAuth = undefined;
    flow.acceptsCode = false;
    flow.message = message;
    if (phase !== 'succeeded' && flow.child) {
      this.terminateChild(flow.child);
    }
    flow.child = null;
    flow.stdinSink = null;
    this.publish(flow);
  }

  private terminateChild(child: Bun.Subprocess | ContainedProcess): void {
    void stopAcpChild(child).catch(() => {});
  }

  private snapshotOf(flow: ActiveAntigravityFlow): HarnessAuthFlowSnapshot {
    return {
      flowId: flow.id,
      harnessId: 'antigravity',
      profileId: flow.profileId,
      methodId: flow.methodId,
      phase: flow.phase,
      ...(flow.authorizationUrl !== undefined ? { authorizationUrl: flow.authorizationUrl } : {}),
      acceptsCode: flow.acceptsCode,
      ...(flow.phase === 'starting' || flow.phase === 'waiting' || flow.phase === 'verifying'
        ? { expiresAt: flow.expiresAt }
        : {}),
      ...(flow.message !== undefined ? { message: flow.message } : {}),
    };
  }

  private publish(flow: ActiveAntigravityFlow): void {
    const snap = this.snapshotOf(flow);
    this.lastSnapshot = snap;
    try {
      flow.onUpdate?.(snap);
    } catch {
      // Isolate listener errors.
    }
  }
}
