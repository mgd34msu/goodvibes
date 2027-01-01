import type {
  EventDomain,
  EventEnvelope,
  WsChunkFrame,
  WsClientFrame,
  WsServerFrame,
} from '@goodvibes/contracts';
import { cutAnew, jsonOf, JsonReader } from '@goodvibes/contracts/large-json';
import type { LargerMessages } from '@goodvibes/relay-protocol';
import type { DeviceRemovedError } from './device-removed.ts';
import { isLoopbackHostName } from './host-address.ts';
import { inSteps } from './incremental-work.ts';
import { WS_READY_STATE_OPEN } from './mobile-adapter.ts';
import { NotReachedError } from './connection-errors.ts';
import type { ClientRelayOptions, RelayTunnelConnection } from './relay-client.ts';
import type { ClientRoute, MultiRouteSelector, ResumeRaceTimer } from './routes.ts';
import type { ShareSignInOptions } from './share-sign-in.ts';
import type { ClientRuntimeState } from './state-reducer.ts';
import { expandWireIds } from './wire-compact.ts';

const WEBSOCKET_CHUNK_CHARS = 64 * 1024;
/** See the constant of this name in the contracts. */
export const WEBSOCKET_MAX_MESSAGE_CHARS = 500 * 1024 * 1024;
const WEBSOCKET_MAX_CHUNKS = Math.ceil(WEBSOCKET_MAX_MESSAGE_CHARS / WEBSOCKET_CHUNK_CHARS);

function parseWsChunkFrame(value: unknown): WsChunkFrame | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  if (rec['type'] !== 'chunk') return null;
  const id = rec['id'];
  const index = rec['index'];
  const final = rec['final'];
  const data = rec['data'];
  if (typeof id !== 'string' || id.length === 0 || id.length > 256) return null;
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > WEBSOCKET_MAX_CHUNKS) return null;
  if (typeof final !== 'boolean') return null;
  if (typeof data !== 'string' || data.length > WEBSOCKET_CHUNK_CHARS) return null;
  return { type: 'chunk', id, index, final, data };
}

export type ClientTransportMode = 'ws' | 'sse' | 'auto';
export type ActiveClientTransport = 'ws' | 'sse' | 'relay';

export interface ClientAccess {
  readonly wsUrl: string;
  readonly token: string;
}

export interface GoodVibesClientOptions extends ShareSignInOptions {
  readonly wsUrl?: string | undefined;
  readonly httpBaseUrl?: string | undefined;
  readonly routes?: readonly ClientRoute[] | undefined;
  readonly routeSelector?: MultiRouteSelector | undefined;
  readonly environmentId?: string | undefined;
  readonly relay?: ClientRelayOptions | undefined;
  readonly resumeReplacementAfterMs?: number | undefined;
  readonly directHeadStartMs?: number | undefined;
  readonly routeRaceTimer?: ResumeRaceTimer | undefined;
  readonly onEvent?: ((envelope: EventEnvelope) => void) | undefined;
  /**
   * Called right before something new is taken in: an event, an answer, another state of the connection. Not for the
   * pieces of a reply or of what a terminal writes.
   */
  readonly onBeforeNews?: (() => void) | undefined;
  readonly token?: string | undefined;
  /** Where the daemon is now and its key: both can be others after it restarted. Asked before every new try to connect. */
  readonly renewAccess?: (() => Promise<ClientAccess | null>) | undefined;
  readonly transport?: ClientTransportMode | undefined;
  readonly compact?: boolean | undefined;
  readonly sessionId?: string | undefined;
  readonly domains?: readonly EventDomain[] | undefined;
  readonly reconnect?: boolean | undefined;
  readonly maxReconnectDelayMs?: number | undefined;
  /** How long a browser waits for the ticket for its socket, which is then tried without one. 0 for no limit. */
  readonly preAuthTimeoutMs?: number | undefined;
  /**
   * How many characters of a session to load at once, newest messages first; `loadOlderMessages` loads the ones before.
   * Unset, and on the daemon's own computer, a session comes whole.
   */
  readonly sessionPartChars?: number | undefined;
  /**
   * Whether the files in messages are shown. With `true` or `false` messages come without the contents of large ones, and
   * with `true` those are then loaded. Unset, messages come whole.
   */
  readonly showsFiles?: boolean | undefined;
  /** A reply that came piece by piece doesn't come once more at its end. Listeners get with the event what is here of its text. */
  readonly textsOnce?: boolean | undefined;
  readonly heartbeatIntervalMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  /** For event streams in place of `fetchImpl`, where several pages share one connection for them. */
  readonly eventStreams?: EventStreams | undefined;
  readonly webSocketImpl?: typeof WebSocket | undefined;
}

export interface EventStreams {
  readonly open: (url: string, init: RequestInit) => Promise<Response>;
  /** Calls `move` when an open stream is to be opened once more, because the connection is another one now. Returns what ends that. */
  readonly onMove: (move: () => void) => () => void;
}

/** With what the client adds by itself. */
export interface ClientWireOptions extends GoodVibesClientOptions {
  /** The name under which it gets its events with `textsOnce`, so that loading a session can say which ones those are, and a call where it is to be told of its end. */
  readonly stream?: string | undefined;
}

export interface GoodVibesResumeOptions {
  readonly resumeReplacementAfterMs?: number | undefined;
  readonly existingProbeTimeoutMs?: number | undefined;
  readonly timer?: ResumeRaceTimer | undefined;
  readonly signal?: AbortSignal | undefined;
}

export type StateListener = (state: ClientRuntimeState) => void;
export type EventListener = (envelope: EventEnvelope) => void;

export interface PendingRpc {
  readonly resolve: (val: unknown) => void;
  readonly reject: (err: Error) => void;
}

/** A message that comes in chunks. */
interface PendingMessage {
  readonly message: JsonReader;
  chunks: number;
  chars: number;
}

/** Those of one connection, by the ids in their chunks: chunks of several can come mixed. */
export type PendingMessages = Map<string, PendingMessage>;
/** The service begins fewer at once. */
const MOST_PENDING_MESSAGES = 16;

function arePubKeysEqual(a: Uint8Array | string | undefined, b: Uint8Array | string | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  if (typeof a === 'string' && typeof b === 'string') return a === b;
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.byteLength !== b.byteLength) return false;
    for (let i = 0; i < a.byteLength; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
  return false;
}

export function areRoutesEquivalent(a: ClientRoute | null, b: ClientRoute | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind || a.url !== b.url || a.httpBaseUrl !== b.httpBaseUrl) return false;
  const ar = a.relay;
  const br = b.relay;
  if (ar === br) return true;
  if (!ar || !br) return false;
  return ar.rendezvousId === br.rendezvousId
    && ar.relayCode === br.relayCode
    && ar.cipherSuite === br.cipherSuite
    && ar.keyAgreement === br.keyAgreement
    && arePubKeysEqual(ar.daemonStaticPub, br.daemonStaticPub)
    && ar.handshakeTimeoutMs === br.handshakeTimeoutMs;
}

/** A message whose JSON comes in `pieces`, as chunks. Whether it is too long is for the service to say, which answers the call. */
function* chunksOf(pieces: Iterable<string>): Generator<string> {
  const id = `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  let index = 0;
  for (const { data, final } of cutAnew(pieces, () => WEBSOCKET_CHUNK_CHARS)) {
    yield JSON.stringify({ type: 'chunk', id, index, final, data });
    index += 1;
  }
}

/**
 * Sends what goes to the service over one socket. A message with a very long text goes in steps, beside the other work of
 * the program, and what is sent after it waits for it: nothing may come between its chunks.
 */
export class SocketSender {
  private readonly waiting: { readonly frame: WsClientFrame; readonly parts: Iterable<string> }[] = [];
  private isSending = false;

  /** `onFailed` is told of a frame that could not be sent, unless that is thrown here. */
  constructor(readonly ws: WebSocket, private readonly onFailed: (frame: WsClientFrame, err: unknown) => void) {}

  send(frame: WsClientFrame): void {
    const json = jsonOf(frame);
    const isLong = typeof json !== 'string';
    const parts = isLong ? chunksOf(json) : partsOf(json);
    if (isLong || this.isSending) {
      this.waiting.push({ frame, parts });
      if (!this.isSending) void this.sendInSteps();
      return;
    }
    for (const part of parts) this.ws.send(part);
  }

  private async sendInSteps(): Promise<void> {
    this.isSending = true;
    for (let next = this.waiting.shift(); next; next = this.waiting.shift()) {
      try {
        await inSteps(next.parts, (part) => {
          if (this.ws.readyState !== WS_READY_STATE_OPEN) throw new NotReachedError();
          this.ws.send(part);
        });
      } catch (err) {
        this.onFailed(next.frame, err);
      }
    }
    this.isSending = false;
  }
}

/** A message that isn't long, whole or in chunks. */
const partsOf = (json: string): readonly string[] => (json.length <= WEBSOCKET_CHUNK_CHARS ? [json] : [...chunksOf([json])]);

/** The message that `raw` is, or the one that it completes. A whole one can come between the chunks of others. */
export function reassembleIncomingWsMessage(pending: PendingMessages, raw: string): unknown {
  if (raw.length > WEBSOCKET_MAX_MESSAGE_CHARS) return undefined;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsedJson || typeof parsedJson !== 'object' || (parsedJson as { type?: unknown }).type !== 'chunk') return parsedJson;
  const chunk = parseWsChunkFrame(parsedJson);
  if (!chunk) return undefined;
  const { id, index, final, data } = chunk;
  const known = pending.get(id) ?? { message: new JsonReader(), chunks: 0, chars: 0 };
  pending.delete(id);
  if (
    index !== known.chunks
    || known.chars + data.length > WEBSOCKET_MAX_MESSAGE_CHARS
    || (!final && data.length === 0)
    || known.chunks >= WEBSOCKET_MAX_CHUNKS + 16
    || pending.size >= MOST_PENDING_MESSAGES
  ) return undefined;
  try {
    known.message.add(data);
    known.chunks += 1;
    known.chars += data.length;
    if (final) return known.message.end();
    pending.set(id, known);
  } catch {
    // Not JSON: nothing is left of it.
  }
  return undefined;
}

/** The number of the event in a frame of the service; 0 when it is none, or has none. */
export function eventSeqIn(frame: unknown): number {
  const { kind, envelope } = frame as { readonly kind?: unknown; readonly envelope?: { readonly seq?: unknown } | null };
  return kind === 'event' && typeof envelope?.seq === 'number' ? envelope.seq : 0;
}

export function decodeIncomingWirePayload<T>(compactOption: boolean | undefined, rawPayload: T): T {
  return compactOption === false ? rawPayload : expandWireIds(rawPayload);
}

/** The address of a socket, which tells the service what this client can do. */
export function withWireParams(
  { compact, showsFiles, textsOnce, stream }: Pick<ClientWireOptions, 'compact' | 'showsFiles' | 'textsOnce' | 'stream'>,
  rawUrl: string,
): string {
  const wanted = {
    ...(compact ? { compact: '1' } : {}),
    ...(showsFiles !== undefined ? { files: 'later' } : {}),
    ...(textsOnce ? { texts: 'once' } : {}),
    ...(stream ? { stream } : {}),
  };
  let url = rawUrl;
  for (const [name, value] of Object.entries(wanted)) {
    if (URL.canParse(url)) {
      const parsed = new URL(url);
      if (!parsed.searchParams.has(name)) parsed.searchParams.set(name, value);
      url = parsed.toString();
    } else if (!new RegExp(`(?:^|[?&])${name}=`).test(url)) {
      url = `${url}${url.includes('?') ? '&' : '?'}${name}=${value}`;
    }
  }
  return url;
}

export function buildRelativeSsePath(
  options: Pick<ClientWireOptions, 'sessionId' | 'domains' | 'compact' | 'showsFiles' | 'textsOnce' | 'stream'>,
  cursor: number,
): string {
  const params = new URLSearchParams();
  if (options.sessionId) params.set('sessionId', options.sessionId);
  if (options.domains && options.domains.length > 0) {
    params.set('domains', options.domains.join(','));
  }
  if (cursor > 0) {
    params.set('sinceSeq', String(cursor));
  }
  if (options.compact) {
    params.set('compact', '1');
  }
  // Clients up to 4.4.0 don't have this one, and can't take a long event
  params.set('files', options.showsFiles === undefined ? 'whole' : 'later');
  if (options.textsOnce) params.set('texts', 'once');
  if (options.stream) params.set('stream', options.stream);
  return `/api/events?${params.toString()}`;
}

/**
 * What was sent on it before the newer connection opened has come as soon as something comes that was sent later: an event after
 * `afterSeq`, or the second of the signs of life that the service gives every 20 seconds.
 */
export interface OldStream {
  readonly abort: AbortController;
  readonly afterSeq: number;
  signsOfLife: number;
}

export interface ClientTransportContext {
  readonly options: ClientWireOptions;
  readonly environmentId: string;
  readonly pendingRpc: Map<string, PendingRpc>;
  readonly pendingPongWaiters: Set<(alive: boolean) => void>;
  state: ClientRuntimeState;
  routeSelector: MultiRouteSelector;
  relayOptions: ClientRelayOptions | undefined;
  disposed: boolean;
  activeRoute: ClientRoute | null;
  ws: WebSocket | null;
  relayTunnel: RelayTunnelConnection | null;
  relayCloseUnsub: (() => void) | null;
  sseAbort: AbortController | null;
  activeRaceAbort: ((reason?: string) => void) | null;
  activeTransport: ActiveClientTransport;
  connectGen: number;
  closed: boolean;
  hasOpenedWsOnce: boolean;
  /** Whether the last socket did not open. */
  hasSocketFailed: boolean;
  reconnectAttempt: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  relayCheckTimer: ReturnType<typeof setTimeout> | null;
  /** When something came over the socket, a piece of a large message too. */
  lastHeardAt: number;
  /** When the service was last asked for its state or for what comes after it. */
  askedAt: number;
  /** What came over the newest socket of messages that take several pieces. */
  larger: (() => LargerMessages) | null;
  snapshotResyncInFlight: boolean;
  openResolve: (() => void) | null;
  openReject: ((err: Error) => void) | null;
  /** The calls that are under way over a relay. */
  readonly relayCalls: Set<Promise<unknown>>;
  /** Relay lines that a socket took over from. They stay open for what began on them. */
  readonly leftTunnels: Set<RelayTunnelConnection>;
  /**
   * Events without a number that came over one of two connections, for as long as `both` bring the events and until the
   * other one brings them too. Those with a number and the pieces of an answer are recognised without it.
   */
  readonly cameOnce: { both: boolean; readonly eventIds: Set<string> };
  /** The event stream that a socket or a newer stream took over from, while something without a number may still be on its way there. */
  oldStream: OldStream | null;
  setState(next: ClientRuntimeState): void;
  isRouteAllowedForCredentials(route: ClientRoute | null): boolean;
  getTokenForRoute(route: ClientRoute | null): string | undefined;
  applyAccess(access: ClientAccess): void;
  /** The service says that it removed this device, on the connection with this number. */
  endAsRemoved(removal: DeviceRemovedError, connectGen: number): void;
  /** The service refuses the calls of this page for its address, and says this; undefined when it answered one. */
  noteAddress(refusal: string | undefined, connectGen: number): void;
  resolveCurrentWsUrl(): string;
  resolveCurrentHttpBaseUrl(): string;
  hasMultiRouteOrRelay(): boolean;
  handleFrame(frame: WsServerFrame): void;
  sendFrame(frame: WsClientFrame): void;
  triggerSnapshotResync(): void;
  /** Goes on behind an event that can't be taken in, and has what is shown loaded anew. 0 for one without a number. */
  skipEvent(seq: number): void;
  scheduleMultiRouteReconnect(): void;
  /** Looks for a socket to take over from an event stream, until that ends. */
  seekSocket(stream: AbortSignal): void;
}

export function stopHeartbeat(ctx: ClientTransportContext): void {
  if (ctx.heartbeatTimer) {
    clearInterval(ctx.heartbeatTimer);
    ctx.heartbeatTimer = null;
  }
  if (ctx.relayCheckTimer) {
    clearTimeout(ctx.relayCheckTimer);
    ctx.relayCheckTimer = null;
  }
}

export function endOldStream(ctx: ClientTransportContext): void {
  const old = ctx.oldStream;
  if (!old) return;
  ctx.oldStream = null;
  ctx.cameOnce.both = false;
  old.abort.abort();
}

export function detachRelayTunnel(ctx: ClientTransportContext, reason: string): void {
  if (ctx.relayCloseUnsub) {
    ctx.relayCloseUnsub();
    ctx.relayCloseUnsub = null;
  }
  if (ctx.relayTunnel) {
    stopHeartbeat(ctx);
    const prev = ctx.relayTunnel;
    ctx.relayTunnel = null;
    try { prev.close(reason); } catch { /* ignore */ }
  }
}

/** On this computer a try costs nothing, and the service is there again soon after it was restarted. */
const isOnlyHere = (ctx: ClientTransportContext): boolean =>
  ctx.routeSelector.getRoutes(ctx.environmentId).every(({ kind, url }) =>
    kind !== 'relay' && URL.canParse(url) && isLoopbackHostName(new URL(url).hostname));

export function computeReconnectDelayMs(ctx: ClientTransportContext): number {
  const maxDelay = ctx.options.maxReconnectDelayMs ?? (isOnlyHere(ctx) ? 1_000 : 10_000);
  const base = Math.min(maxDelay, 250 * 2 ** Math.min(ctx.reconnectAttempt, 6));
  const jitter = Math.floor(Math.random() * Math.max(25, Math.floor(base * 0.25)));
  return Math.min(maxDelay, base + jitter);
}
