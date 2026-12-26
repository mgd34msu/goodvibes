import type { DeviceRemovedAnswer } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafePublicHttpsUrl,
  lookUpName,
  pinnedHttpRequestAnyAddress,
  resolveSafePublicDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import type { RelayIdentityStore } from './relay-crypto.ts';
import {
  encodeRelayPairingPayload,
  isLoopbackRelayHost,
  validateRelayUrl,
  type RelayPairingPayload,
} from './relay-protocol.ts';
import {
  RelayDaemonRegistration,
  type ClosePipesPresentingOptions,
  type DaemonLocalResponse,
  type RelayRegistrationState,
  type RelaySocket,
} from './relay-server.ts';
import { isRelayTunneledRequest, RELAY_CODE_HEADER, RELAY_VIA_HEADER } from './relay-tunnel.ts';
import {
  callNeedsStepUp,
  describeStepUpRefusal,
  STEP_UP_ASSERTION_HEADER,
  type StepUpMethodFacts,
  type StepUpService,
} from './step-up-service.ts';
import { unrefTimer } from '@goodvibes/contracts';

/**
 * Relay Reachability Controller, Status Words, IP-Pinned SSRF-Safe Reachability Probe,
 * and Daemon Step-Up Dispatch Wiring lifted from v3
 * `platform/relay/{reachability,status-words,daemon-wiring}.ts`.
 */

export type RelayReachabilityStatus = RelayRegistrationState | 'disabled' | 'failed';

export interface RelayRegistrationRefusal {
  readonly code: string;
  readonly message: string;
  readonly state: string;
  readonly next: readonly string[];
  readonly retryable: boolean;
}

/**
 * Plain-language sentence for any relay registration status (lifted from v3 `status-words.ts`).
 */
export function describeRelayStatus(
  status: string,
  relayUrl: string,
  refusal?: { readonly state: string } | null,
): string {
  const at = relayUrl ? ` at ${relayUrl}` : '';
  switch (status) {
    case 'disabled':
      return relayUrl
        ? `This computer can't be reached through the relay at ${relayUrl}: the relay is turned off.`
        : 'This computer can\'t be reached through a relay: it is turned off, and no relay address is entered.';
    case 'idle':
    case 'connecting':
      return `Connecting to the relay${at}: it is not answering yet.`;
    case 'reconnecting':
      return `The relay${at} is not answering yet; GoodVibes keeps trying.`;
    case 'registered':
      return `Connected with the relay${at}: your devices can reach this computer through it.`;
    case 'refused':
      return `The relay${at} refused this computer${refusal ? `: ${refusal.state}` : '.'}`;
    case 'failed':
      return refusal ? `There is no connection to the relay: ${refusal.state}` : `There is no connection to the relay${at}.`;
    default:
      return `The relay${at} is ${status}.`;
  }
}

export interface RelayProbeResult {
  readonly reachable: boolean;
  readonly probeUrl: string;
  readonly status?: number | undefined;
  readonly latencyMs: number;
  readonly error?: string | undefined;
}

/**
 * Probe a public relay URL's `/health` endpoint with canonical `@goodvibes/sandbox`
 * SSRF validation + fail-closed DNS pinning:
 * - Rejects embedded credentials, cloud metadata hosts, private/restricted IPs, and non-`wss:`/`https:` schemes
 * - Rejects 3xx redirects (`redirect` responses fail closed instead of following)
 * - Uses IP-pinned HTTPS socket (`pinnedHttpRequestAnyAddress`) to eliminate DNS rebinding TOCTOU
 */
export async function probeRelayReachability(
  rawRelayUrl: string,
  options?: {
    readonly timeoutMs?: number | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly requestFn?: typeof pinnedHttpRequestAnyAddress | undefined;
    readonly nowFn?: (() => number) | undefined;
    readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  },
): Promise<RelayProbeResult> {
  const now = options?.nowFn ?? (() => Date.now());
  const start = now();
  const extraSecrets = options?.getExtraSecrets?.();
  const redact = (value: string): string => redactLocalText(value, extraSecrets);
  let parsed: URL;
  try {
    parsed = validateRelayUrl(rawRelayUrl, { allowLoopback: false });
  } catch (err) {
    throw new Error(redact(err instanceof Error ? err.message : String(err)));
  }
  // Convert wss://.../ws -> https://.../health
  const probeTarget = new URL(parsed.toString());
  probeTarget.protocol = 'https:';
  probeTarget.pathname = `${probeTarget.pathname.replace(/\/ws\/?$/, '').replace(/\/+$/, '')}/health`;
  probeTarget.search = '';
  probeTarget.hash = '';

  let dest: Awaited<ReturnType<typeof resolveSafePublicDestination>>;
  try {
    dest = await resolveSafePublicDestination(probeTarget.toString(), options?.dnsLookupFn, {
      requireHttps: true,
    });
  } catch (err) {
    throw new Error(redact(err instanceof Error ? err.message : String(err)));
  }

  const safeProbeUrl = redact(dest.url.toString());
  const timeoutMs = Math.max(500, Math.min(options?.timeoutMs ?? 8_000, 30_000));
  const requester = options?.requestFn ?? pinnedHttpRequestAnyAddress;
  try {
    const resp = await requester(dest.url, dest.addresses, {
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': `GoodVibes-Relay-Probe/${GOODVIBES_VERSION}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Math.max(0, now() - start);
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => {});
      return {
        reachable: false,
        probeUrl: safeProbeUrl,
        status: resp.status,
        latencyMs,
        error: `Refused HTTP ${resp.status} redirect during relay reachability probe`,
      };
    }
    await resp.body?.cancel().catch(() => {});
    return {
      reachable: resp.ok,
      probeUrl: safeProbeUrl,
      status: resp.status,
      latencyMs,
      ...(resp.ok ? {} : { error: `Relay health probe returned HTTP ${resp.status}` }),
    };
  } catch (err) {
    return {
      reachable: false,
      probeUrl: safeProbeUrl,
      latencyMs: Math.max(0, now() - start),
      error: redact(err instanceof Error ? err.message : String(err)),
    };
  }
}

export interface RelayReachabilityConfig {
  readonly enabled: boolean;
  readonly url: string;
  readonly label?: string | undefined;
}

export interface RelayReachabilitySnapshot {
  readonly enabled: boolean;
  readonly status: RelayReachabilityStatus;
  readonly relayUrl: string;
  readonly rendezvousId: string | null;
  readonly activePipes: number;
  readonly lastRefusal: RelayRegistrationRefusal | null;
  readonly lastError: string | null;
  readonly words: string;
  readonly lastPongAt?: number | undefined;
}

export interface RelayReachabilityScheduler {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const DEFAULT_RECONNECT_BASE_DELAY_MS = 500;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 30_000;
const DEFAULT_KEEPALIVE_INTERVAL_MS = 25_000;
const DEFAULT_REGISTRATION_TIMEOUT_MS = 15_000;

const DEFAULT_RELAY_SCHEDULER: RelayReachabilityScheduler = {
  setTimeout(fn, ms) {
    const h = setTimeout(fn, ms);
    unrefTimer(h);
    return h;
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
  setInterval(fn, ms) {
    const h = setInterval(fn, ms);
    unrefTimer(h);
    return h;
  },
  clearInterval(handle) {
    clearInterval(handle as ReturnType<typeof setInterval>);
  },
};

export interface RelayReachabilityControllerOptions {
  readonly config: RelayReachabilityConfig | (() => RelayReachabilityConfig);
  readonly featureFlagEnabled: boolean | (() => boolean);
  readonly identityStore: RelayIdentityStore;
  readonly openSocket: (
    url: string,
    options?: { readonly pinnedAddresses?: readonly string[] | undefined },
  ) => Promise<RelaySocket>;
  readonly verifyRelayCode?: ((code: string) => boolean) | undefined;
  /** What is said when a code that isn't accepted is one of a device that was removed. */
  readonly answerToRemovedDevice?: ((code: string) => DeviceRemovedAnswer | undefined) | undefined;
  readonly dispatchLocalRequest: (req: {
    readonly method: string;
    readonly path: string;
    readonly headers: Record<string, string>;
    readonly body?: Uint8Array | undefined;
    readonly signal: AbortSignal;
  }) => Promise<DaemonLocalResponse>;
  readonly maxPipes?: number | undefined;
  readonly maxInFlightRequests?: number | undefined;
  readonly allowLoopback?: boolean | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly scheduler?: RelayReachabilityScheduler | undefined;
  readonly nowFn?: (() => number) | undefined;
  readonly reconnectBaseDelayMs?: number | undefined;
  readonly reconnectMaxDelayMs?: number | undefined;
  readonly keepaliveIntervalMs?: number | undefined;
  readonly registrationTimeoutMs?: number | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
}

/**
 * Double-gated daemon relay reachability controller lifted from v3 `platform/relay/reachability.ts`.
 * Both `config.enabled` AND `featureFlagEnabled` AND a valid `config.url` must be active;
 * any one off keeps the relay path completely inert.
 */
export class RelayReachabilityController {
  private registration: RelayDaemonRegistration | null = null;
  private registeredUrl: string | null = null;
  private startingUrl: string | null = null;
  private activeRendezvousId: string | null = null;
  private startFailure: RelayRegistrationRefusal | null = null;
  private startPromise: Promise<void> | null = null;
  private generation = 0;
  private disposed = false;
  private reconnectTimer: unknown = null;
  private keepaliveTimer: unknown = null;
  private registrationTimer: unknown = null;
  private awaitingPong = false;
  private reconnectAttempt = 0;
  private registeredAt: number | null = null;
  private readonly scheduler: RelayReachabilityScheduler;
  private readonly nowFn: () => number;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly keepaliveIntervalMs: number;
  private readonly registrationTimeoutMs: number;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly options: RelayReachabilityControllerOptions) {
    this.scheduler = options.scheduler ?? DEFAULT_RELAY_SCHEDULER;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.reconnectBaseDelayMs = Math.max(1, Math.trunc(options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS));
    this.reconnectMaxDelayMs = Math.max(
      this.reconnectBaseDelayMs,
      Math.trunc(options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS),
    );
    this.keepaliveIntervalMs = Math.max(1, Math.trunc(options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS));
    this.registrationTimeoutMs = Math.max(1, Math.trunc(options.registrationTimeoutMs ?? DEFAULT_REGISTRATION_TIMEOUT_MS));
  }

  private readConfig(): RelayReachabilityConfig {
    return typeof this.options.config === 'function' ? this.options.config() : this.options.config;
  }

  private readFlag(): boolean {
    return typeof this.options.featureFlagEnabled === 'function'
      ? this.options.featureFlagEnabled()
      : this.options.featureFlagEnabled;
  }

  isEnabled(): boolean {
    const cfg = this.readConfig();
    return Boolean(cfg.enabled && this.readFlag() && cfg.url.trim().length > 0);
  }

  get relayUrl(): string {
    return this.readConfig().url.trim();
  }

  get rendezvousId(): string | null {
    return this.activeRendezvousId;
  }

  get status(): RelayReachabilityStatus {
    if (!this.isEnabled()) return 'disabled';
    if (this.registration) return this.registration.getStatus().state;
    return this.startFailure ? 'failed' : 'idle';
  }

  get lastRefusal(): RelayRegistrationRefusal | null {
    if (!this.isEnabled()) return null;
    if (this.registration) {
      const err = this.registration.getStatus().lastError;
      if (err) {
        const redacted = redactLocalText(err, this.options.getExtraSecrets?.());
        return {
          code: 'relay-refused',
          message: redacted,
          state: redacted,
          next: ['Verify relay URL and daemon identity, or reconnect.'],
          retryable: this.registration.getStatus().state !== 'refused',
        };
      }
      return null;
    }
    return this.startFailure;
  }

  get statusWords(): string {
    return describeRelayStatus(this.status, this.relayUrl, this.lastRefusal);
  }

  get activePipes(): number {
    return this.registration ? this.registration.getStatus().activePipes : 0;
  }

  get lastError(): string | null {
    if (!this.isEnabled()) return null;
    if (this.registration) {
      const err = this.registration.getStatus().lastError;
      return err ? redactLocalText(err, this.options.getExtraSecrets?.()) : null;
    }
    return this.startFailure?.state ?? null;
  }

  get lastPongAt(): number | undefined {
    return this.registration?.getStatus().lastPongAt;
  }

  snapshot(): RelayReachabilitySnapshot {
    const status = this.status;
    const relayUrl = this.relayUrl;
    const lastRefusal = this.lastRefusal;
    const lastPongAt = this.lastPongAt;
    return {
      enabled: this.isEnabled(),
      status,
      relayUrl,
      rendezvousId: this.rendezvousId,
      activePipes: this.activePipes,
      lastRefusal,
      lastError: this.lastError,
      words: describeRelayStatus(status, relayUrl, lastRefusal),
      ...(lastPongAt !== undefined ? { lastPongAt } : {}),
    };
  }

  waitUntilState(target: RelayRegistrationState): Promise<RelayRegistrationState | RelayReachabilityStatus> {
    if (this.registration) {
      return this.registration.waitUntilState(target);
    }
    return Promise.resolve(this.status);
  }

  onStatusChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private notify(): void {
    for (const cb of [...this.listeners]) {
      try { cb(); } catch { /* observer never changes state */ }
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      this.scheduler.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearRegistrationTimer(): void {
    if (this.registrationTimer !== null) {
      this.scheduler.clearTimeout(this.registrationTimer);
      this.registrationTimer = null;
    }
  }

  private armRegistrationTimer(reg: RelayDaemonRegistration, myGen: number): void {
    this.clearRegistrationTimer();
    this.registrationTimer = this.scheduler.setTimeout(() => {
      this.registrationTimer = null;
      if (
        this.disposed
        || this.registration !== reg
        || myGen !== this.generation
        || !this.isEnabled()
        || reg.getStatus().state !== 'connecting'
      ) {
        return;
      }
      reg.dropConnection('Relay registration timed out');
    }, this.registrationTimeoutMs);
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer !== null) {
      this.scheduler.clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    this.awaitingPong = false;
  }

  private startKeepalive(reg: RelayDaemonRegistration, myGen: number): void {
    this.stopKeepalive();
    this.keepaliveTimer = this.scheduler.setInterval(() => {
      this.onKeepaliveTick(reg, myGen);
    }, this.keepaliveIntervalMs);
  }

  private onKeepaliveTick(reg: RelayDaemonRegistration, myGen: number): void {
    if (
      this.disposed
      || this.registration !== reg
      || myGen !== this.generation
      || !this.isEnabled()
      || reg.getStatus().state !== 'registered'
    ) {
      this.stopKeepalive();
      return;
    }
    if (this.awaitingPong) {
      this.stopKeepalive();
      reg.dropConnection('Relay keepalive pong timed out');
      return;
    }
    this.triggerPing(reg, myGen);
  }

  private triggerPing(reg: RelayDaemonRegistration, myGen: number): void {
    this.awaitingPong = true;
    void reg.sendPing().then(
      () => {
        if (this.registration === reg && myGen === this.generation) {
          this.awaitingPong = false;
        }
      },
      () => {
        if (
          !this.disposed
          && this.registration === reg
          && myGen === this.generation
          && reg.getStatus().state === 'registered'
        ) {
          this.stopKeepalive();
          reg.dropConnection('Relay keepalive ping failed');
        }
      },
    );
  }

  private scheduleReconnect(expectedGen: number): void {
    if (this.disposed || expectedGen !== this.generation || !this.isEnabled()) return;
    if (this.reconnectTimer !== null) return;
    if (this.registeredAt !== null && this.nowFn() - this.registeredAt >= this.keepaliveIntervalMs) {
      this.reconnectAttempt = 0;
    }
    this.registeredAt = null;
    const delayMs = Math.min(
      this.reconnectBaseDelayMs * (2 ** this.reconnectAttempt),
      this.reconnectMaxDelayMs,
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = this.scheduler.setTimeout(() => {
      this.reconnectTimer = null;
      void this.attemptReconnect(expectedGen);
    }, delayMs);
  }

  private async attemptReconnect(expectedGen: number): Promise<void> {
    if (this.disposed || expectedGen !== this.generation || !this.isEnabled()) return;
    if (this.startPromise) return;
    const currentState = this.registration?.getStatus().state;
    if (currentState === 'refused' || currentState === 'registered' || currentState === 'connecting') {
      return;
    }
    try {
      await this.start();
    } catch {
      // Failure state and next backoff retry are already scheduled by start()
    }
  }

  private handleRegistrationStateChange(
    reg: RelayDaemonRegistration,
    myGen: number,
    nextState: RelayRegistrationState,
  ): void {
    if (this.disposed || this.registration !== reg || myGen !== this.generation) return;
    if (nextState === 'connecting') {
      this.armRegistrationTimer(reg, myGen);
    } else if (nextState === 'registered') {
      this.clearRegistrationTimer();
      this.clearReconnectTimer();
      this.registeredAt = this.nowFn();
      this.startKeepalive(reg, myGen);
    } else if (nextState === 'reconnecting') {
      this.clearRegistrationTimer();
      this.stopKeepalive();
      this.scheduleReconnect(myGen);
    } else if (nextState === 'refused' || nextState === 'stopped') {
      this.clearRegistrationTimer();
      this.stopKeepalive();
      this.clearReconnectTimer();
    }
    this.notify();
  }

  private detachRegistration(): void {
    this.clearRegistrationTimer();
    this.stopKeepalive();
    const oldReg = this.registration;
    this.registration = null;
    this.registeredUrl = null;
    this.activeRendezvousId = null;
    oldReg?.stop();
  }

  async start(): Promise<void> {
    if (this.disposed || !this.isEnabled()) return;
    if (this.registration) {
      const regState = this.registration.getStatus().state;
      if (regState === 'registered' || regState === 'connecting' || regState === 'idle') {
        return;
      }
      this.detachRegistration();
    }
    if (this.startPromise) return this.startPromise;
    this.clearReconnectTimer();
    const myGen = ++this.generation;
    const cfg = this.readConfig();
    const targetUrl = cfg.url.trim();
    this.startingUrl = targetUrl;
    let runSettled = false;
    let run!: Promise<void>;
    run = (async (): Promise<void> => {
      let permanentError = false;
      let reg: RelayDaemonRegistration | null = null;
      const isStale = (): boolean =>
        myGen !== this.generation || this.disposed || !this.isEnabled() || this.relayUrl !== targetUrl;
      try {
        let parsed: URL;
        try {
          parsed = validateRelayUrl(targetUrl, { allowLoopback: this.options.allowLoopback });
        } catch (err) {
          permanentError = true;
          throw err;
        }
        let pinnedAddresses: readonly string[] | undefined;
        if (!(this.options.allowLoopback && isLoopbackRelayHost(parsed.hostname))) {
          const httpsUrl = new URL(parsed.toString());
          httpsUrl.protocol = 'https:';
          try {
            assertSafePublicHttpsUrl(httpsUrl.toString());
          } catch (err) {
            permanentError = true;
            throw err;
          }
          const dnsOutcome = { threw: false, recordCount: -1 };
          const baseLookup: DnsLookupFn = this.options.dnsLookupFn ?? lookUpName;
          const observedLookup: DnsLookupFn = async (host) => {
            try {
              const recs = await baseLookup(host);
              dnsOutcome.recordCount = recs.length;
              return recs;
            } catch (err) {
              dnsOutcome.threw = true;
              throw err;
            }
          };
          try {
            const dest = await resolveSafePublicDestination(httpsUrl.toString(), observedLookup, {
              requireHttps: true,
            });
            pinnedAddresses = dest.addresses;
          } catch (err) {
            // Only mark permanent when DNS returned >= 1 address and resolveSafePublicDestination
            // rejected a restricted/loopback/private/metadata IP. Transient DNS failures (EAI_AGAIN,
            // ENOTFOUND, ETIMEDOUT, or empty DNS records) remain retryable even when the hostname
            // itself contains tokens like "private" or "blocked".
            if (!dnsOutcome.threw && dnsOutcome.recordCount > 0) {
              permanentError = true;
            }
            throw err;
          }
          if (isStale()) return;
        }
        const identity = await this.options.identityStore.getOrCreate();
        if (isStale()) return;
        const socket = await this.options.openSocket(
          targetUrl,
          pinnedAddresses ? { pinnedAddresses } : undefined,
        );
        if (isStale()) {
          try { socket.close(1000, 'superseded'); } catch { /* ignore */ }
          return;
        }
        const createdReg = new RelayDaemonRegistration({
          identity,
          verifyRelayCode: this.options.verifyRelayCode,
          answerToRemovedDevice: this.options.answerToRemovedDevice,
          dispatchLocalRequest: this.options.dispatchLocalRequest,
          maxPipes: this.options.maxPipes,
          maxInFlightRequests: this.options.maxInFlightRequests,
          onStateChange: (nextState) => this.handleRegistrationStateChange(createdReg, myGen, nextState),
          getExtraSecrets: this.options.getExtraSecrets,
        });
        reg = createdReg;
        this.registration = createdReg;
        this.registeredUrl = targetUrl;
        this.activeRendezvousId = identity.rendezvousId;
        this.startFailure = null;
        createdReg.connectSocket(socket);
        this.notify();
      } catch (err) {
        if (this.startPromise === run) {
          this.startPromise = null;
          this.startingUrl = null;
        } else if (myGen === this.generation && this.startPromise === null) {
          this.startingUrl = null;
        }
        if (reg && this.registration === reg) {
          this.detachRegistration();
        }
        const msg = redactLocalText(err instanceof Error ? err.message : String(err), this.options.getExtraSecrets?.());
        if (!isStale()) {
          this.startFailure = {
            code: 'relay-start-failed',
            message: `The relay registration could not be started: ${msg}`,
            state: msg,
            next: ['Verify relay.url and network connectivity, or disable/re-enable relay access.'],
            retryable: !permanentError,
          };
          if (!permanentError) {
            this.scheduleReconnect(myGen);
          }
          this.notify();
        }
        throw new Error(msg);
      } finally {
        runSettled = true;
        if (this.startPromise === run) {
          this.startPromise = null;
          this.startingUrl = null;
        } else if (myGen === this.generation && this.startPromise === null) {
          this.startingUrl = null;
        }
      }
    })();
    if (!runSettled && myGen === this.generation) {
      this.startPromise = run;
    }
    try {
      await run;
    } finally {
      if (this.startPromise === run) {
        this.startPromise = null;
        this.startingUrl = null;
      }
    }
  }

  stop(): void {
    this.generation += 1;
    this.clearRegistrationTimer();
    this.clearReconnectTimer();
    this.stopKeepalive();
    this.reconnectAttempt = 0;
    this.registeredAt = null;
    this.startPromise = null;
    this.startingUrl = null;
    this.detachRegistration();
    this.startFailure = null;
    this.notify();
  }

  /**
   * Immediately verify liveness or trigger an immediate reconnect (e.g., on host wake from sleep/suspend).
   * Never reconnects a `'refused'` registration or a disabled/disposed controller.
   */
  async poke(): Promise<void> {
    if (this.disposed || !this.isEnabled()) return;
    if (this.startPromise) {
      await this.startPromise.catch(() => {});
      return;
    }
    const reg = this.registration;
    if (reg) {
      const regState = reg.getStatus().state;
      if (regState === 'refused') return;
      if (regState === 'registered') {
        this.startKeepalive(reg, this.generation);
        this.triggerPing(reg, this.generation);
        return;
      }
      if (regState === 'connecting' || regState === 'idle') return;
      // 'reconnecting' or 'stopped' -> reconnect immediately
      this.clearReconnectTimer();
      this.reconnectAttempt = 0;
      this.detachRegistration();
      await this.start().catch(() => {});
      return;
    }
    if (this.startFailure && !this.startFailure.retryable) return;
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    await this.start().catch(() => {});
  }

  /** Host wake-from-sleep hook; triggers immediate keepalive liveness check or reconnect. */
  onPowerWake(): Promise<void> {
    return this.poke();
  }

  async reconcile(): Promise<void> {
    if (this.disposed) return;
    if (!this.isEnabled()) {
      if (
        this.registration
        || this.startPromise
        || this.reconnectTimer !== null
        || this.registrationTimer !== null
        || this.startFailure !== null
      ) {
        this.stop();
      }
      return;
    }
    const desiredUrl = this.relayUrl;
    if (this.registration && this.registeredUrl === desiredUrl) {
      const regState = this.registration.getStatus().state;
      if (regState === 'registered' || regState === 'connecting' || regState === 'idle' || regState === 'refused') {
        return;
      }
      // 'reconnecting' or 'stopped' -> fall through to reconnect immediately
    }
    if (this.startPromise && this.startingUrl === desiredUrl) {
      await this.startPromise;
      return;
    }
    if (this.registration || this.startPromise || this.reconnectTimer !== null || this.registrationTimer !== null) this.stop();
    await this.start();
  }

  async mintPairing(code: string): Promise<{ readonly payload: RelayPairingPayload; readonly encoded: string } | null> {
    if (this.disposed || !this.isEnabled()) return null;
    const identity = await this.options.identityStore.getOrCreate();
    if (this.disposed || !this.isEnabled()) return null;
    const cfg = this.readConfig();
    const payload: RelayPairingPayload = {
      p: 1,
      u: cfg.url.trim(),
      r: identity.rendezvousId,
      k: identity.publicKeyBase64Url,
      c: code.trim(),
      ...(cfg.label?.trim() ? { l: cfg.label.trim() } : {}),
    };
    return {
      payload,
      encoded: encodeRelayPairingPayload(payload, { allowLoopback: this.options.allowLoopback }),
    };
  }

  closeConnectionsPresenting(
    predicate: (code: string | undefined) => boolean,
    reason = 'revoked',
    options?: ClosePipesPresentingOptions | undefined,
  ): number {
    return this.registration ? this.registration.closePipesPresenting(predicate, reason, options) : 0;
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.listeners.clear();
  }
}

export interface StepUpDispatchGate {
  relayEnabled(): boolean;
  requireStepUp(): boolean;
  rendezvousId(): string | null;
  relayCodeAdmits?(code: string | null): boolean;
  expectedOrigin(headers?: Readonly<Record<string, string | undefined>>): string | readonly string[];
  expectedRpId(headers?: Readonly<Record<string, string | undefined>>): string;
  requireUserVerification?(): boolean;
}

export interface RelayRequestFactsProvider {
  methodFacts(req: { readonly method: string; readonly path: string; readonly principalId: string }): StepUpMethodFacts | null;
  principalId(
    headers: Readonly<Record<string, string | undefined>>,
    canonicalHeaders?: Headers,
    requestContext?: Map<string, unknown>,
  ): string | null | Promise<string | null>;
  readonly authorize?: ((req: {
    readonly method: string;
    readonly path: string;
    readonly headers: Readonly<Record<string, string | undefined>>;
    readonly canonicalHeaders?: Headers | undefined;
    readonly requestContext?: Map<string, unknown> | undefined;
  }) => string | null | Promise<string | null>) | undefined;
  /**
   * Optional verifier restricting the unauthenticated `POST /api/pair/redeem` relay exemption
   * strictly to active pairing handoff relay codes (`pair_*`), rejecting paired-device relay codes.
   */
  readonly isPairingRelayCode?: ((relayCode: string) => boolean) | undefined;
}

export type RelayStepUpFacts = RelayRequestFactsProvider;

export const STEP_UP_CHALLENGE_MINT_PATH = '/api/stepup/challenge';
export const PAIR_REDEEM_PATH = '/api/pair/redeem';

const SECURITY_HEADER_NAMES: readonly string[] = [
  RELAY_VIA_HEADER,
  RELAY_CODE_HEADER,
  STEP_UP_ASSERTION_HEADER,
  'x-goodvibes-step-up-assertion',
  'authorization',
  'cookie',
  'origin',
  'host',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-goodvibes-device-token',
  'cf-access-jwt-assertion',
];

function lookupHeaderCaseInsensitive(
  headers: Readonly<Record<string, string | undefined>>,
  name: string,
): { readonly value: string | undefined; readonly duplicate: boolean } {
  const target = name.toLowerCase();
  let found = false;
  let value: string | undefined;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      if (found) {
        return { value: undefined, duplicate: true };
      }
      found = true;
      value = v;
    }
  }
  return { value, duplicate: false };
}

function findDuplicateSecurityHeader(
  headers: Readonly<Record<string, string | undefined>>,
): string | null {
  for (const name of SECURITY_HEADER_NAMES) {
    if (lookupHeaderCaseInsensitive(headers, name).duplicate) {
      return name;
    }
  }
  return null;
}

const TUNNEL_PATH_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/**
 * Canonicalize a tunneled request path with the exact WHATWG URL parser used by daemon HTTP dispatch,
 * eliminating `#fragment` / `..` dot-segment / missing-slash / control-char parser differentials.
 */
function canonicalizeTunnelPath(rawPath: string): {
  readonly ok: true;
  readonly pathname: string;
} | {
  readonly ok: false;
  readonly reason: string;
} {
  if (
    typeof rawPath !== 'string'
    || rawPath.length === 0
    || TUNNEL_PATH_CONTROL_CHAR_RE.test(rawPath)
    || rawPath.includes('\\')
  ) {
    return { ok: false, reason: 'Malformed or unsafe tunnel request path.' };
  }
  const normalized = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  try {
    const parsed = new URL(`http://daemon.local${normalized}`);
    if (parsed.origin !== 'http://daemon.local') {
      return { ok: false, reason: 'Malformed tunnel request path authority.' };
    }
    return { ok: true, pathname: parsed.pathname };
  } catch {
    return { ok: false, reason: 'Malformed tunnel request path.' };
  }
}

function isStepUpChallengeMintRequest(req: {
  readonly method: string;
  readonly pathname: string;
  readonly body?: Uint8Array | undefined;
}): boolean {
  const method = req.method.trim().toUpperCase();
  if (req.pathname === STEP_UP_CHALLENGE_MINT_PATH) return method === 'POST';
  if (req.pathname === '/api/rpc' && method === 'POST' && req.body && req.body.byteLength > 0) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(req.body)) as { method?: unknown };
      return parsed?.method === 'stepup.challenge.mint';
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Wrap a local daemon request dispatcher with relay gating, per-device relay code verification,
 * and fail-closed WebAuthn step-up enforcement for mutating relayed requests (lifted from v3 `daemon-wiring.ts`).
 */
export function wrapDispatchWithStepUp(
  dispatch: (req: {
    readonly method: string;
    readonly path: string;
    readonly headers: Record<string, string>;
    readonly canonicalHeaders?: Headers | undefined;
    readonly requestContext?: Map<string, unknown> | undefined;
    readonly body?: Uint8Array | undefined;
    readonly signal: AbortSignal;
  }) => Promise<DaemonLocalResponse>,
  gate: StepUpDispatchGate,
  stepUp: StepUpService,
  facts?: RelayRequestFactsProvider,
): (req: {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body?: Uint8Array | undefined;
  readonly signal: AbortSignal;
}) => Promise<DaemonLocalResponse> {
  return async (req) => {
    const viaRelay = isRelayTunneledRequest(req.headers);
    if (!viaRelay) return dispatch(req);

    if (req.signal?.aborted) {
      return {
        status: 499,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({
          code: 'REQUEST_ABORTED',
          error: 'Relayed request was aborted before dispatch.',
        })),
      };
    }

    if (!gate.relayEnabled()) {
      return {
        status: 503,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({
          code: 'RELAY_DISABLED',
          error: 'Relay access is turned off on this daemon.',
        })),
      };
    }

    if (!gate.relayCodeAdmits) {
      return {
        status: 401,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({
          code: 'RELAY_CODE_VERIFIER_MISSING',
          error: 'Relay code admission check is not configured; refusing relayed request.',
        })),
      };
    }

    const duplicateSecHeader = findDuplicateSecurityHeader(req.headers);
    if (duplicateSecHeader !== null) {
      return {
        status: 400,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({
          code: 'DUPLICATE_SECURITY_HEADER',
          error: `Duplicate case-variant security header "${duplicateSecHeader}" is not allowed.`,
        })),
      };
    }

    const codeLookup = lookupHeaderCaseInsensitive(req.headers, RELAY_CODE_HEADER);
    const code = codeLookup.value ?? null;
    if (!gate.relayCodeAdmits(code)) {
      return {
        status: 401,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({
          code: 'RELAY_CODE_REVOKED',
          error: 'Presented relay code is missing, unknown, or revoked.',
        })),
      };
    }

    // Share ONE canonical Headers object and per-request context across principalId, authorize,
    // post-step-up re-checks, and local dispatch so single-use gvcont_ continuations redeem ONCE
    // and async Cloudflare Access JWT verification works seamlessly over E2EE relay tunnels.
    const canonicalHeaders = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v !== undefined) canonicalHeaders.set(k, v);
    }
    const requestContext = new Map<string, unknown>();
    const dispatchWithContext = (): Promise<DaemonLocalResponse> =>
      dispatch({ ...req, canonicalHeaders, requestContext });

    // Canonicalize the tunnel path BEFORE principalId so route exemptions cannot be bypassed
    // by path smuggling (`//api/pair/redeem`, `/api/pair/../rpc`, control chars, backslashes).
    const canon = canonicalizeTunnelPath(req.path);
    if (!canon.ok) {
      return {
        status: 400,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({
          code: 'MALFORMED_PATH',
          error: canon.reason,
        })),
      };
    }
    const pathname = canon.pathname;
    const normalizedMethod = req.method.trim().toUpperCase();

    // Cold-device pairing exemption (canonicalize-first, exact route & method only):
    // Allow an unauthenticated relayed client presenting an admitted pairing handoff relay code
    // to redeem a one-time pairing code via exact `POST /api/pair/redeem` without a prior principal
    // or passkey step-up assertion.
    if (
      normalizedMethod === 'POST'
      && pathname === PAIR_REDEEM_PATH
      && typeof code === 'string'
      && code.trim().length > 0
      && (!facts?.isPairingRelayCode || facts.isPairingRelayCode(code) === true)
    ) {
      return dispatchWithContext();
    }

    const rawPrincipal = facts ? await facts.principalId(req.headers, canonicalHeaders, requestContext) : null;
    const principalId = rawPrincipal?.trim() || null;
    if (!principalId) {
      return {
        status: 401,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({
          code: 'UNAUTHENTICATED',
          error: 'Relayed request lacks an authenticated principal.',
        })),
      };
    }

    // Session-termination exemption:
    // Allow POST /api/logout so users can always terminate their own browser session without needing authorization or a passkey
    if (pathname === '/api/logout' && normalizedMethod === 'POST') {
      return dispatchWithContext();
    }

    let bindingPath = pathname;
    let rpcSessionId: string | undefined;
    let rpcBodyStepUpAssertion: string | undefined;
    if (pathname === '/api/rpc' && normalizedMethod === 'POST' && req.body && req.body.byteLength > 0) {
      try {
        const parsedBody = JSON.parse(new TextDecoder().decode(req.body)) as {
          method?: unknown;
          params?: unknown;
          stepUpAssertion?: unknown;
        };
        if (typeof parsedBody?.method === 'string' && parsedBody.method.trim().length > 0) {
          bindingPath = `/api/rpc/${parsedBody.method.trim()}`;
        }
        if (parsedBody?.params && typeof parsedBody.params === 'object' && !Array.isArray(parsedBody.params)) {
          const sid = (parsedBody.params as Record<string, unknown>)['sessionId'];
          if (typeof sid === 'string' && sid.trim().length > 0) {
            rpcSessionId = sid.trim();
          }
        }
        if (typeof parsedBody?.stepUpAssertion === 'string') {
          rpcBodyStepUpAssertion = parsedBody.stepUpAssertion;
        }
      } catch {
        // Leave bindingPath as canonical pathname; invalid JSON is rejected downstream
      }
    }

    const denyMessage = facts?.authorize
      ? await facts.authorize({
          method: normalizedMethod,
          path: bindingPath,
          headers: req.headers,
          canonicalHeaders,
          requestContext,
        })
      : null;
    if (denyMessage !== null && denyMessage !== undefined) {
      return {
        status: 403,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({
          error: { code: 'FORBIDDEN', message: denyMessage, status: 403 },
        })),
      };
    }

    // Bootstrap step-up exemption (after authorization):
    // Allow authorized relayed clients to mint a step-up challenge without step-up deadlock
    if (isStepUpChallengeMintRequest({ method: normalizedMethod, pathname, body: req.body })) {
      return dispatchWithContext();
    }

    const methodFacts = facts?.methodFacts({ method: normalizedMethod, path: bindingPath, principalId }) ?? null;
    let sessionId: string | undefined;
    const sessionMatch = /^\/api\/sessions\/([^/]+)/.exec(pathname);
    if (sessionMatch) {
      try {
        sessionId = decodeURIComponent(sessionMatch[1]!);
      } catch {
        return {
          status: 400,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({
            code: 'MALFORMED_PATH',
            error: 'Malformed percent-encoding in session path segment.',
          })),
        };
      }
    }
    const effectiveSessionId = sessionId ?? rpcSessionId;
    const rid = gate.rendezvousId() ?? undefined;
    const primaryAssertion = lookupHeaderCaseInsensitive(req.headers, STEP_UP_ASSERTION_HEADER).value?.trim() || undefined;
    const aliasAssertion = lookupHeaderCaseInsensitive(req.headers, 'x-goodvibes-step-up-assertion').value?.trim() || undefined;
    const bodyAssertion = rpcBodyStepUpAssertion?.trim() || undefined;
    const assertionHeader = primaryAssertion ?? aliasAssertion ?? bodyAssertion;

    const decision = await stepUp.evaluateStepUp({
      viaRelay: true,
      methodFacts,
      requireStepUp: gate.requireStepUp(),
      binding: {
        method: normalizedMethod,
        path: bindingPath,
        principalId,
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
        ...(rid ? { rendezvousId: rid } : {}),
      },
      expectedOrigin: gate.expectedOrigin(req.headers),
      expectedRpId: gate.expectedRpId(req.headers),
      assertionHeader,
      requireUserVerification: gate.requireUserVerification?.() ?? true,
    });

    if (!decision.allowed) {
      return {
        status: 428,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({
          code: 'STEP_UP_REQUIRED',
          refusalCode: decision.refusalCode,
          nextAction: decision.nextAction,
          next: decision.next,
          error: decision.reason,
        })),
      };
    }

    // Post-await liveness & authorization re-checks before dispatching the local request
    if (req.signal?.aborted) {
      return {
        status: 499,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({
          code: 'REQUEST_ABORTED',
          error: 'Relayed request was aborted during step-up verification.',
        })),
      };
    }

    if (!gate.relayEnabled()) {
      return {
        status: 503,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({
          code: 'RELAY_DISABLED',
          error: 'Relay access is turned off on this daemon.',
        })),
      };
    }

    if (!gate.relayCodeAdmits(code)) {
      return {
        status: 401,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({
          code: 'RELAY_CODE_REVOKED',
          error: 'Presented relay code is missing, unknown, or revoked.',
        })),
      };
    }

    if (decision.required) {
      const postRid = gate.rendezvousId() ?? undefined;
      if (postRid !== rid) {
        return {
          status: 428,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({
            code: 'STEP_UP_REQUIRED',
            refusalCode: 'binding-mismatch',
            ...describeStepUpRefusal('binding-mismatch'),
            error: 'The relay got a new key while the passkey was checked. Try again.',
          })),
        };
      }
    } else {
      const postMethodFacts = facts?.methodFacts({ method: normalizedMethod, path: bindingPath, principalId }) ?? methodFacts;
      if (gate.requireStepUp() && callNeedsStepUp(postMethodFacts, normalizedMethod)) {
        return {
          status: 428,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({
            code: 'STEP_UP_REQUIRED',
            refusalCode: 'missing-assertion',
            ...describeStepUpRefusal('missing-assertion'),
            error: 'Step-up authentication was enabled before dispatch; mint a step-up challenge and retry.',
          })),
        };
      }
    }

    const postRawPrincipal = facts ? await facts.principalId(req.headers, canonicalHeaders, requestContext) : null;
    const postPrincipalId = postRawPrincipal?.trim() || null;
    if (!postPrincipalId || postPrincipalId !== principalId) {
      return {
        status: 401,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({
          code: 'UNAUTHENTICATED',
          error: 'Relayed request principal was revoked or changed during step-up verification.',
        })),
      };
    }

    const postDenyMessage = facts?.authorize
      ? await facts.authorize({
          method: normalizedMethod,
          path: bindingPath,
          headers: req.headers,
          canonicalHeaders,
          requestContext,
        })
      : null;
    if (postDenyMessage !== null && postDenyMessage !== undefined) {
      return {
        status: 403,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({
          error: { code: 'FORBIDDEN', message: postDenyMessage, status: 403 },
        })),
      };
    }

    return dispatchWithContext();
  };
}
