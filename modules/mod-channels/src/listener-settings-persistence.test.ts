import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { ChannelManager, type ChannelInboundMessage, type ChannelSecretStorePort } from './index.ts';

function createMemorySecretStore(initial: Record<string, string> = {}): ChannelSecretStorePort {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get: (k) => map.get(k),
    set: (k, v) => { map.set(k, v); },
    delete: (k) => map.delete(k),
  };
}

function asWebSocket(sock: unknown): WebSocket {
  return sock as WebSocket;
}

class FakeWebSocket {
  static readonly OPEN = 1;
  readyState = 1;
  readonly sent: string[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();

  constructor(readonly url: string) {
    queueMicrotask(() => {
      const ev = new Event('open');
      this.onopen?.(ev);
      for (const fn of this.listeners.get('open') ?? []) fn(ev);
    });
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set<(ev: unknown) => void>();
    set.add(fn);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  emitMessage(payload: unknown): void {
    const ev = new MessageEvent('message', { data: JSON.stringify(payload) });
    this.onmessage?.(ev);
    for (const fn of this.listeners.get('message') ?? []) fn(ev);
  }

  close(): void {
    this.readyState = 3;
    const ev = new CloseEvent('close', { code: 1000 });
    this.onclose?.(ev);
    for (const fn of this.listeners.get('close') ?? []) fn(ev);
  }
}

describe('mod-channels listener settings persistence across restart', () => {
  test('persists Telegram (allowedSenderIds + quarantineNonOwner), Slack (allowedSenderIds), and Discord (allowedSenderIds) across DB/manager restart and restoreEnabledListeners()', async () => {
    const db = new Database(':memory:');
    const secretStore = createMemorySecretStore({
      TELEGRAM_BOT_TOKEN: '123456789:test_bot_token_value_12345',
      SLACK_APP_TOKEN: ['xapp', '1', 'test', 'slack', 'token'].join('-'),
      DISCORD_BOT_TOKEN: ['discord', 'bot', 'token', 'unit', '1234'].join('.'),
    });

    const socketsByUrl = new Map<string, FakeWebSocket[]>();
    const makeWsFactory = () => (url: string): WebSocket => {
      const sock = new FakeWebSocket(url);
      const list = socketsByUrl.get(url) ?? [];
      list.push(sock);
      socketsByUrl.set(url, list);
      return asWebSocket(sock);
    };

    const telegramUpdates = [
      {
        update_id: 501,
        message: {
          chat: { id: 998877, type: 'private' },
          from: { id: 9999, is_bot: false },
          text: 'Unknown sender msg',
        },
      },
      {
        update_id: 502,
        message: {
          chat: { id: 998877, type: 'private' },
          from: { id: 4242, is_bot: false },
          text: 'Allowed owner msg',
        },
      },
    ];

    const mockFetch = (async (input: string | URL | Request): Promise<Response> => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.includes('slack.com/api/apps.connections.open')) {
        return Response.json({ ok: true, url: 'wss://wss-primary.slack.com/link/?ticket=abc' });
      }
      if (urlStr.includes('discord.com/api/v10/gateway/bot')) {
        return Response.json({ url: 'wss://gateway.discord.gg' });
      }
      if (urlStr.includes('api.telegram.org/bot')) {
        return Response.json({ ok: true, result: telegramUpdates });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const inboundAfterRestart: ChannelInboundMessage[] = [];
    const fromTelegram = Promise.withResolvers<ChannelInboundMessage>();

    const mgr1 = new ChannelManager(db, undefined, undefined, {
      secretStore,
      fetchImpl: mockFetch,
      dnsLookupFn: async () => [{ address: '93.184.216.34' }],
      webSocketFactory: makeWsFactory(),
    });

    const tg = mgr1.upsertProfile({ kind: 'telegram', label: 'TG Owner', target: '998877', enabled: true });
    const slack = mgr1.upsertProfile({ kind: 'slack', label: 'Slack Ops', target: 'C012345', enabled: true });
    const discord = mgr1.upsertProfile({ kind: 'discord', label: 'Discord Ops', target: '987654321012345', enabled: true });

    // Start each listener with explicit settings -> persisted to SQLite
    mgr1.startTelegramPolling(tg.id, {
      allowedSenderIds: ['4242'],
      quarantineNonOwner: true,
    });
    await mgr1.startSlackSocketMode(slack.id, undefined, { allowedSenderIds: ['U_OWNER'] });
    await mgr1.startDiscordGateway(discord.id, undefined, { allowedSenderIds: ['D_OWNER'] });

    // Verify listProfiles exposes persisted settings
    const profilesBeforeRestart = mgr1.listProfiles();
    expect(profilesBeforeRestart.find((p) => p.id === tg.id)).toMatchObject({
      allowedSenderIds: ['4242'],
      quarantineNonOwner: true,
    });
    expect(profilesBeforeRestart.find((p) => p.id === slack.id)).toMatchObject({
      allowedSenderIds: ['U_OWNER'],
    });
    expect(profilesBeforeRestart.find((p) => p.id === discord.id)).toMatchObject({
      allowedSenderIds: ['D_OWNER'],
    });

    // Subsequent start* omitting options MUST preserve stored values rather than wiping them
    mgr1.startTelegramPolling(tg.id);
    await mgr1.startSlackSocketMode(slack.id);
    await mgr1.startDiscordGateway(discord.id);
    expect(mgr1.getProfile(tg.id)?.allowedSenderIds).toEqual(['4242']);
    expect(mgr1.getProfile(tg.id)?.quarantineNonOwner).toBe(true);
    expect(mgr1.getProfile(slack.id)?.allowedSenderIds).toEqual(['U_OWNER']);
    expect(mgr1.getProfile(discord.id)?.allowedSenderIds).toEqual(['D_OWNER']);

    // Simulate full daemon/manager restart on the same SQLite DB
    mgr1.dispose();
    socketsByUrl.clear();

    const mgr2 = new ChannelManager(db, undefined, undefined, {
      secretStore,
      fetchImpl: mockFetch,
      dnsLookupFn: async () => [{ address: '93.184.216.34' }],
      webSocketFactory: makeWsFactory(),
      onInboundMessage: (m) => {
        inboundAfterRestart.push(m);
        if (m.channelId === tg.id) fromTelegram.resolve(m);
      },
    });

    try {
      const restored = await mgr2.restoreEnabledListeners();
      expect(restored.started).toContain(tg.id);
      expect(restored.started).toContain(slack.id);
      expect(restored.started).toContain(discord.id);

      // 1. Telegram polling honors restored allowedSenderIds + quarantineNonOwner
      // The restored listener asks by itself too, so it may be the one that gets them.
      await mgr2.pollTelegramUpdates(tg.id);
      expect(await fromTelegram.promise).toMatchObject({ sender: 'tg:4242', content: 'Allowed owner msg' });
      const quarantined = mgr2.listDelegatedReviews('pending');
      expect(quarantined).toHaveLength(1);
      expect(quarantined[0]?.sender).toBe('tg:9999');
      expect(quarantined[0]?.content).toBe('Unknown sender msg');

      // 2. Slack Socket Mode honors restored allowedSenderIds (drops unauthorized, ingests U_OWNER)
      const slackSock = socketsByUrl.get('wss://wss-primary.slack.com/link/?ticket=abc')?.[0];
      expect(slackSock).toBeDefined();
      slackSock!.emitMessage({
        envelope_id: 'env-1',
        type: 'events_api',
        payload: {
          event_id: 'ev-unauth',
          event: { type: 'message', channel: 'C012345', user: 'U_STRANGER', text: 'Should drop', ts: '1.1' },
        },
      });
      slackSock!.emitMessage({
        envelope_id: 'env-2',
        type: 'events_api',
        payload: {
          event_id: 'ev-auth',
          event: { type: 'message', channel: 'C012345', user: 'U_OWNER', text: 'Slack allowed', ts: '1.2' },
        },
      });
      expect(inboundAfterRestart.filter((m) => m.channelId === slack.id).map((m) => m.content)).toEqual(['Slack allowed']);

      // 3. Discord Gateway honors restored allowedSenderIds (drops unauthorized, ingests D_OWNER)
      const discordSock = [...socketsByUrl.entries()].find(([u]) => u.startsWith('wss://gateway.discord.gg'))?.[1]?.[0];
      expect(discordSock).toBeDefined();
      discordSock!.emitMessage({
        op: 0,
        t: 'MESSAGE_CREATE',
        s: 1,
        d: {
          id: 'dmsg_1',
          channel_id: '987654321012345',
          content: 'Discord stranger',
          author: { id: 'D_STRANGER', bot: false },
          type: 0,
        },
      });
      discordSock!.emitMessage({
        op: 0,
        t: 'MESSAGE_CREATE',
        s: 2,
        d: {
          id: 'dmsg_2',
          channel_id: '987654321012345',
          content: 'Discord allowed',
          author: { id: 'D_OWNER', bot: false },
          type: 0,
        },
      });
      expect(inboundAfterRestart.filter((m) => m.channelId === discord.id).map((m) => m.content)).toEqual(['Discord allowed']);
    } finally {
      mgr2.dispose();
      db.close();
    }
  });
});
