import type { WsServerFrame } from '@goodvibes/contracts';
import { isAnsweredNow } from './address-refused.ts';
import { adoptConnectedWebSocket, dialWsRoute, subscribeFrame, type SessionsUntil } from './client-transport.ts';
import { WS_READY_STATE_OPEN } from './mobile-adapter.ts';
import type { ClientRoute } from './routes.ts';
import { unrefTimer } from './runtime-helpers.ts';
import {
  decodeIncomingWirePayload,
  reassembleIncomingWsMessage,
  type ClientTransportContext,
  type PendingMessages,
} from './ws-framing.ts';

/** The pauses between two tries double. A network that lets no socket through is asked once a minute in the end. */
const FIRST_PAUSE_MS = 250;
const LONGEST_PAUSE_MS = 60_000;

/** The person adds the address on the computer and looks at this page again. */
const ADDRESS_PAUSE_MS = 3_000;

/**
 * Looks for a socket while the events come over an event stream, directly or through a relay: after a restart of the
 * service the stream is often the first to get through. The search ends with that stream, and each stream has its own.
 */
export async function seekSocket(ctx: ClientTransportContext, stream: AbortSignal): Promise<void> {
  if (ctx.options.transport === 'sse' || ctx.options.reconnect === false) return;
  const sessionsUntil: SessionsUntil = new Map();
  for (let pauseMs = FIRST_PAUSE_MS; ; pauseMs = Math.min(LONGEST_PAUSE_MS, pauseMs * 2)) {
    await pause(pauseMs, stream);
    // No more than two connections bring the events at once
    if (ctx.oldStream && !stream.aborted) continue;
    // Until the address of the page is added no socket opens there either
    while (ctx.state.addressRefusal !== undefined && !stream.aborted) {
      if (await isAnsweredNow(ctx, stream)) ctx.noteAddress(undefined, ctx.connectGen);
      else await pause(ADDRESS_PAUSE_MS, stream);
    }
    for (const route of socketRoutes(ctx)) {
      if (stream.aborted) return;
      // From before it opens: the service sends a socket what has no number as soon as it is open, asked for or not
      ctx.cameOnce.eventIds.clear();
      ctx.cameOnce.both = true;
      const ws = await dialWsRoute(ctx, route, stream, sessionsUntil).catch(() => null);
      if (ws && await takeOver(ctx, ws, route, stream)) return;
      if (!ctx.oldStream) ctx.cameOnce.both = false;
    }
    if (stream.aborted) return;
  }
}

function pause(ms: number, stream: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const goOn = (): void => {
      clearTimeout(timer);
      stream.removeEventListener('abort', goOn);
      resolve();
    };
    const timer = setTimeout(goOn, ms);
    unrefTimer(timer);
    stream.addEventListener('abort', goOn, { once: true });
    if (stream.aborted) goOn();
  });
}

/** Where a socket can be had: the route in use first. A relay has none. */
function socketRoutes(ctx: ClientTransportContext): readonly ClientRoute[] {
  const direct = ctx.routeSelector
    .listOrderedCandidates({ environmentId: ctx.environmentId, includeInCooldown: true })
    .filter((route) => route.kind !== 'relay');
  return [...direct.filter((route) => route === ctx.activeRoute), ...direct.filter((route) => route !== ctx.activeRoute)];
}

/**
 * Lets an open socket bring the events too, beginning after the last one that is here, and makes it the connection as
 * soon as the service answers what it was asked after that: from there on the socket has everything. What comes twice is
 * left out where the events are taken in. False when the socket or the stream ends before.
 */
function takeOver(ctx: ClientTransportContext, ws: WebSocket, route: ClientRoute, stream: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const pending: PendingMessages = new Map();
    let settled = false;
    const finish = (taken: boolean): void => {
      settled = true;
      stream.removeEventListener('abort', giveUp);
      resolve(taken);
    };
    const giveUp = (): void => {
      if (settled) return;
      finish(false);
      try { ws.close(); } catch { /* ignore */ }
    };
    const take = (frame: WsServerFrame): void => {
      if (frame.kind === 'event' && frame.envelope.seq > 0 && frame.envelope.seq <= ctx.state.cursor) return;
      // With a gap or a snapshot the service starts over: what the stream brings belongs to before
      const isNext = frame.kind === 'pong' || frame.kind === 'gap' || frame.kind === 'snapshot';
      if (frame.kind === 'error' || (isNext && ws.readyState !== WS_READY_STATE_OPEN)) {
        giveUp();
        return;
      }
      if (isNext) {
        finish(true);
        adoptConnectedWebSocket(ctx, ws, route, { goesOn: frame.kind === 'pong' });
      }
      ctx.handleFrame(frame);
    };
    ws.addEventListener('message', (ev) => {
      if (settled || typeof ev.data !== 'string') return;
      try {
        const frame = reassembleIncomingWsMessage(pending, ev.data);
        if (!frame || typeof frame !== 'object') return;
        take(decodeIncomingWirePayload(ctx.options.compact, frame) as WsServerFrame);
      } catch {
        // A frame that can't be read is left out, as on every connection
      }
    });
    ws.addEventListener('close', giveUp);
    stream.addEventListener('abort', giveUp, { once: true });
    if (stream.aborted) {
      giveUp();
      return;
    }
    try {
      ws.send(JSON.stringify(subscribeFrame(ctx)));
      ws.send(JSON.stringify({ kind: 'ping', ts: Date.now() }));
    } catch {
      giveUp();
    }
  });
}
