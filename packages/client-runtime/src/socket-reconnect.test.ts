import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, WsClientFrame } from '@goodvibes/contracts';
import type { ServerWebSocket } from 'bun';
import { GoodVibesClient } from './client.ts';

const SNAPSHOT = {
  cursor: 5, permissionMode: 'jev-decides', autonomyLevel: 'medium', defaultDriver: 'native', providerDrivers: {}, drivers: [],
  projects: [], sessions: [], approvals: [], fleet: [], previews: [],
};

// A phone runs a command each time it comes, and never when it doesn't.
describe('a socket that takes over from the event stream', () => {
  test('brings every event once, whichever way it came first', async () => {
    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let socket: ServerWebSocket<undefined> | undefined;
    let isSocketAllowed = false;
    const onStream = (event: string, data: object): void => stream?.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
    const command = (id: string) => ({ seq: 0, eventId: id, ts: 1, event: { type: 'phone.command', commandId: id } });
    const numbered = (seq: number) => ({ seq, eventId: `event-${seq}`, ts: 1, event: { type: 'contract.updated', contractId: `${seq}` } });
    const service = Bun.serve<undefined>({
      hostname: '127.0.0.1',
      port: 0,
      idleTimeout: 0,
      fetch(req, server) {
        const { pathname } = new URL(req.url);
        if (pathname === '/api/events') {
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
              onStream('snapshot', SNAPSHOT);
              isSocketAllowed = true;
            },
          }), { headers: { 'content-type': 'text/event-stream' } });
        }
        const isOpen = pathname === '/ws' && isSocketAllowed && server.upgrade(req, { data: undefined });
        return isOpen ? undefined : new Response('not here', { status: 404 });
      },
      websocket: {
        open(ws) {
          socket = ws;
          // On its way over the stream when the socket opened, and one sent right after to both
          onStream('event', command('at opening'));
          ws.send(JSON.stringify({ kind: 'event', envelope: command('at opening') }));
        },
        message(ws, raw) {
          const frame = JSON.parse(String(raw)) as WsClientFrame;
          if (frame.kind === 'subscribe') {
            expect(frame.sinceSeq).toBe(5);
            ws.send(JSON.stringify({ kind: 'event', envelope: numbered(6) }));
            ws.send(JSON.stringify({ kind: 'event', envelope: command('first by the socket') }));
          } else if (frame.kind === 'ping') {
            ws.send(JSON.stringify({ kind: 'pong', ts: frame.ts }));
          }
        },
      },
    });
    const got: string[] = [];
    let heard: (() => void) | undefined;
    const client = new GoodVibesClient({
      wsUrl: `ws://127.0.0.1:${service.port}/ws`,
      transport: 'auto',
      onEvent: (envelope: EventEnvelope) => { got.push(envelope.eventId); heard?.(); },
    });
    const until = (is: () => boolean): Promise<void> => new Promise((resolve) => {
      heard = () => { if (is()) resolve(); };
      heard();
    });
    try {
      client.subscribeState(() => heard?.());
      await client.connect();
      expect(client.getActiveTransport()).toBe('sse');
      await until(() => client.getActiveTransport() === 'ws');
      // Late over the stream: what the socket brought already, and what was sent before there was a socket
      onStream('event', numbered(6));
      onStream('event', command('first by the socket'));
      onStream('event', command('before the socket'));
      await until(() => got.includes('before the socket'));
      onStream('event', numbered(7));
      socket?.send(JSON.stringify({ kind: 'event', envelope: numbered(7) }));
      socket?.send(JSON.stringify({ kind: 'event', envelope: command('last') }));
      await until(() => got.includes('last'));
      expect(got.toSorted()).toEqual(['at opening', 'before the socket', 'event-6', 'event-7', 'first by the socket', 'last']);
      expect(client.getState().connection).toBe('connected');
    } finally {
      client.disconnect();
      await service.stop(true);
    }
  });
});
