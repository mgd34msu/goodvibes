import { Database } from 'bun:sqlite';
import { createHmac, createSign, generateKeyPairSync } from 'node:crypto';
import * as tls from 'node:tls';
import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, ModuleContext } from '@goodvibes/contracts';
import { ExposureTracker } from '@goodvibes/policy';
import {
  ChannelManager,
  createChannelsModule,
  parseIrcTarget,
  verifyMattermostWebhookSignature,
  verifyTeamsWebhookSignature,
  verifyWhatsAppChallenge,
} from './index.ts';
import { ircLines, sayOnIrc, type IrcSending, type IrcSent } from './irc.ts';

function makeRpcHarness() {
  const handlers = new Map<string, (raw: unknown) => Promise<unknown>>();
  const tools = new Map<string, { readonly name: string; readonly description: string }>();
  const httpRoutes = new Map<string, (req: { headers?: Record<string, string>; body?: unknown; rawBody?: string }) => Promise<{ status: number; body: unknown }>>();
  const ctx: ModuleContext = {
    registerRpc(reg) {
      handlers.set(reg.method, async (raw: unknown) => reg.handler(reg.inputSchema.parse(raw)));
    },
    registerTool(tool) {
      tools.set(tool.name, { name: tool.name, description: tool.description });
    },
    registerHttpRoute(route) {
      httpRoutes.set(`${route.method} ${route.path}`, route.handler as (req: { headers?: Record<string, string>; body?: unknown; rawBody?: string }) => Promise<{ status: number; body: unknown }>);
    },
    publishEvent(event, sessionId): EventEnvelope {
      return {
        seq: 1,
        eventId: 'ev_ext_ch_test',
        ts: Date.now(),
        ...(sessionId !== undefined ? { sessionId } : {}),
        event,
      };
    },
  };
  return {
    ctx,
    tools,
    httpRoutes,
    async call(method: string, raw?: unknown): Promise<unknown> {
      const fn = handlers.get(method);
      if (!fn) throw new Error(`RPC not registered: ${method}`);
      return fn(raw);
    },
  };
}

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  if (len <= 0xff) return Buffer.from([0x81, len]);
  return Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
}
function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.byteLength), content]);
}
function derSeq(items: readonly Buffer[]): Buffer { return derTag(0x30, Buffer.concat(items)); }
function derOid(bytes: readonly number[]): Buffer { return derTag(0x06, Buffer.from(bytes)); }
function derInt(value: Buffer): Buffer {
  return derTag(0x02, (value[0]! & 0x80) !== 0 ? Buffer.concat([Buffer.from([0x00]), value]) : value);
}
function derBitString(bytes: Buffer): Buffer { return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes])); }
function derUtcTime(date: Date): Buffer {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const s = `${String(date.getUTCFullYear() % 100).padStart(2, '0')}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(s, 'ascii'));
}
function generateLoopbackSelfSignedCert(): { readonly key: string; readonly cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
  const keyPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  const ecdsaWithSha256 = derSeq([derOid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])]);
  const cnAttr = derSeq([derTag(0x31, derSeq([derOid([0x55, 0x04, 0x03]), derTag(0x0c, Buffer.from('localhost', 'utf8'))]))]);
  const now = new Date();
  const validity = derSeq([derUtcTime(new Date(now.getTime() - 60_000)), derUtcTime(new Date(now.getTime() + 3_600_000))]);
  const sanValue = derSeq([derTag(0x82, Buffer.from('localhost', 'ascii')), derTag(0x87, Buffer.from([127, 0, 0, 1]))]);
  const sanExt = derSeq([derOid([0x55, 0x1d, 0x11]), derTag(0x04, sanValue)]);
  const bcExt = derSeq([derOid([0x55, 0x1d, 0x13]), Buffer.from([0x01, 0x01, 0xff]), derTag(0x04, derSeq([Buffer.from([0x01, 0x01, 0xff])]))]);
  const tbs = derSeq([
    derTag(0xa0, derInt(Buffer.from([0x02]))),
    derInt(Buffer.from([0x01])),
    ecdsaWithSha256,
    cnAttr,
    validity,
    cnAttr,
    Buffer.from(spkiDer),
    derTag(0xa3, derSeq([bcExt, sanExt])),
  ]);
  const signer = createSign('sha256');
  signer.update(tbs);
  const sig = signer.sign(privateKey);
  const certDer = derSeq([tbs, ecdsaWithSha256, derBitString(sig)]);
  const b64 = certDer.toString('base64');
  const lines = b64.match(/.{1,64}/g) ?? [];
  return { key: keyPem, cert: `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n` };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

describe('mod-channels extended adapters (matrix, teams, mattermost, irc)', () => {
  test('vault configuration, outbound delivery across all 4 channel kinds, and webhook signature verification', async () => {
    const db = new Database(':memory:');
    const vault = new Map<string, { value: string; scope?: string | undefined }>();
    const httpRequests: Array<{ url: string; method: string; auth: string | null; body: string }> = [];
    const ircRequests: IrcSending[] = [];

    const fetchStub: typeof fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        const body = typeof init?.body === 'string' ? init.body : '';
        httpRequests.push({ url, method: init?.method ?? 'GET', auth: headers.get('authorization'), body });
        return new Response(JSON.stringify({ ok: true, event_id: '$ev1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      { preconnect: fetch.preconnect },
    );

    try {
      const mod = createChannelsModule(db, new ExposureTracker(), undefined, {
        secretStore: {
          get: (k) => vault.get(k)?.value,
          set: (k, v, scope) => { vault.set(k, { value: v, scope }); },
          delete: (k) => vault.delete(k),
        },
        secretResolver: (k) => vault.get(k)?.value,
        fetchImpl: fetchStub,
        ircTransport: async (input) => {
          ircRequests.push(input);
          return { taken: input.lines.length };
        },
      });
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      // Persist all vault keys + pinned server origins with daemon-needed scope
      const cfg = await harness.call('channels.extended.configure', {
        matrixAccessToken: 'mx-synthetic-token-001',
        matrixHomeserverUrl: 'https://matrix.example.org',
        teamsBotToken: 'teams-synthetic-bot-001',
        teamsWebhookSecret: Buffer.from('teams-synthetic-webhook-secret-001').toString('base64'),
        mattermostToken: 'mm-synthetic-token-001',
        mattermostServerUrl: 'https://chat.example.org',
        mattermostWebhookSecret: 'mm-synthetic-webhook-secret-001',
        ircPassword: 'irc-synthetic-pass-001',
        ircServerUrl: 'ircs://irc.libera.chat:6697',
      });
      expect(isRecord(cfg) && Array.isArray(cfg.updatedKeys) && cfg.updatedKeys.length === 9).toBe(true);
      expect(vault.get('MATRIX_ACCESS_TOKEN')?.scope).toBe('daemon-needed');
      expect(vault.get('channels.target.origin:matrix')).toEqual({ value: 'https://matrix.example.org', scope: 'daemon-needed' });
      expect(vault.get('TEAMS_BOT_TOKEN')?.scope).toBe('daemon-needed');
      expect(vault.get('TEAMS_WEBHOOK_SECRET')?.scope).toBe('daemon-needed');
      expect(vault.get('MATTERMOST_TOKEN')?.scope).toBe('daemon-needed');
      expect(vault.get('channels.target.origin:mattermost')).toEqual({ value: 'https://chat.example.org', scope: 'daemon-needed' });
      expect(vault.get('MATTERMOST_WEBHOOK_SECRET')?.scope).toBe('daemon-needed');
      expect(vault.get('IRC_PASSWORD')?.scope).toBe('daemon-needed');
      expect(vault.get('channels.target.origin:irc')).toEqual({ value: 'ircs://irc.libera.chat:6697', scope: 'daemon-needed' });

      // D4-22: channel_send tool description advertises all supported channel kinds
      const sendToolDesc = harness.tools.get('channel_send')?.description ?? '';
      expect(sendToolDesc).toContain('Matrix');
      expect(sendToolDesc).toContain('Teams');
      expect(sendToolDesc).toContain('Mattermost');
      expect(sendToolDesc).toContain('IRC');
      expect(sendToolDesc).toContain('Home Assistant');

      // 1. Matrix
      await harness.call('channels.upsertProfile', {
        id: 'ch_matrix',
        kind: 'matrix',
        label: 'Matrix Ops',
        target: 'https://matrix.example.org|!opsroom:matrix.example.org',
      });
      const mxRes = await harness.call('channels.send', { channelId: 'ch_matrix', text: 'Matrix hello' });
      expect(mxRes).toEqual({ delivered: true });
      expect(httpRequests[0]?.method).toBe('PUT');
      expect(httpRequests[0]?.url).toContain('/_matrix/client/v3/rooms/');
      expect(httpRequests[0]?.auth).toBe('Bearer mx-synthetic-token-001');

      // 2. Teams
      await harness.call('channels.upsertProfile', {
        id: 'ch_teams',
        kind: 'teams',
        label: 'Teams Alerts',
        target: 'https://smba.trafficmanager.net/amer/v3/conversations/conv1/activities',
      });
      const teamsRes = await harness.call('channels.send', { channelId: 'ch_teams', text: 'Teams hello' });
      expect(teamsRes).toEqual({ delivered: true });
      expect(httpRequests[1]?.method).toBe('POST');
      expect(httpRequests[1]?.auth).toBe('Bearer teams-synthetic-bot-001');

      // 3. Mattermost (API mode)
      await harness.call('channels.upsertProfile', {
        id: 'ch_mm',
        kind: 'mattermost',
        label: 'Mattermost Eng',
        target: 'https://chat.example.org|abcdefghijklmnop123456',
      });
      const mmRes = await harness.call('channels.send', { channelId: 'ch_mm', text: 'Mattermost hello' });
      expect(mmRes).toEqual({ delivered: true });
      expect(httpRequests[2]?.url).toBe('https://chat.example.org/api/v4/posts');
      expect(httpRequests[2]?.auth).toBe('Bearer mm-synthetic-token-001');

      // 4. IRC over TLS
      await harness.call('channels.upsertProfile', {
        id: 'ch_irc',
        kind: 'irc',
        label: 'IRC Libera',
        target: 'ircs://irc.libera.chat:6697/%23goodvibes?nick=gvbot',
      });
      const ircRes = await harness.call('channels.send', { channelId: 'ch_irc', text: 'IRC hello' });
      expect(ircRes).toEqual({ delivered: true });
      expect(ircRequests).toHaveLength(1);
      expect(ircRequests[0]?.host).toBe('irc.libera.chat');
      expect(ircRequests[0]?.port).toBe(6697);
      expect(ircRequests[0]?.channel).toBe('#goodvibes');
      expect(ircRequests[0]?.password).toBe('irc-synthetic-pass-001');
      expect(ircRequests[0]?.lines).toEqual(['IRC hello']);

      // Teams webhook signature check
      const teamsBody = JSON.stringify({ text: 'ping' });
      const teamsHmac = createHmac('sha256', Buffer.from('teams-synthetic-webhook-secret-001'))
        .update(teamsBody, 'utf8')
        .digest('base64');
      expect(
        await harness.call('channels.teams.verifyWebhook', {
          rawBody: teamsBody,
          authorizationHeader: `HMAC ${teamsHmac}`,
        }),
      ).toEqual({ valid: true });
      expect(
        await harness.call('channels.teams.verifyWebhook', {
          rawBody: `${teamsBody}x`,
          authorizationHeader: `HMAC ${teamsHmac}`,
        }),
      ).toEqual({ valid: false });

      // Mattermost webhook signature check (HMAC & token)
      const mmBody = JSON.stringify({ text: 'deploy' });
      const mmHmac = createHmac('sha256', 'mm-synthetic-webhook-secret-001').update(mmBody, 'utf8').digest('hex');
      expect(
        await harness.call('channels.mattermost.verifyWebhook', {
          rawBody: mmBody,
          signatureHeader: `sha256=${mmHmac}`,
        }),
      ).toEqual({ valid: true });
      expect(
        await harness.call('channels.mattermost.verifyWebhook', {
          token: 'mm-synthetic-webhook-secret-001',
        }),
      ).toEqual({ valid: true });
      expect(
        await harness.call('channels.mattermost.verifyWebhook', {
          token: 'wrong-token',
        }),
      ).toEqual({ valid: false });

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('IRC CRLF injection, cleartext irc://, and SSRF targets are rejected fail-closed', async () => {
    // Each line of a text is said by itself, so that none of them is taken for a command
    expect(ircLines('hello\r\nOPER root secret\rQUIT\n\nhello\0 world', '#ops', 'gvbot').map(({ text }) => text))
      .toEqual(['hello', 'OPER root secret', 'QUIT', 'hello world']);

    // Cleartext IRC, embedded creds, CRLF in URL target, restricted host SSRF
    expect(() => parseIrcTarget('irc://irc.libera.chat:6667/%23ops')).toThrow();
    expect(() => parseIrcTarget('ircs://user:pass@irc.libera.chat:6697/%23ops')).toThrow();
    expect(() => parseIrcTarget('ircs://irc.libera.chat:6697/%23ops%0d%0aJOIN%20%23evil')).toThrow();
    expect(() => parseIrcTarget('ircs://127.0.0.1:6697/%23ops')).toThrow();
    expect(() => parseIrcTarget('ircs://169.254.169.254:6697/%23ops')).toThrow();
    // As the form shows it, and with the names channels have
    expect(parseIrcTarget('ircs://irc.libera.chat:6697/#ops').channel).toBe('#ops');
    expect(parseIrcTarget('ircs://irc.libera.chat/##c++').channel).toBe('##c++');

    // Direct webhook verifier edge cases
    expect(verifyTeamsWebhookSignature('sec', 'body', 'Bearer abc')).toBe(false);
    expect(verifyMattermostWebhookSignature({ secret: 'sec', rawBody: 'body', signatureHeader: 'nothex' })).toBe(false);
  });

  test('failed extended adapter deliveries enqueue to ChannelDeadLetterStore (DLQ) and record health failure', async () => {
    const db = new Database(':memory:');
    const vault = new Map<string, string>([
      ['MATRIX_ACCESS_TOKEN', 'mx-synthetic-token-dlq'],
      ['channels.target.origin:matrix', 'https://matrix.example.org'],
      ['TEAMS_BOT_TOKEN', 'teams-synthetic-token-dlq'],
    ]);
    const failingFetch: typeof fetch = Object.assign(
      async (): Promise<Response> => new Response('not allowed', { status: 403 }),
      { preconnect: fetch.preconnect },
    );

    try {
      const mod = createChannelsModule(db, new ExposureTracker(), undefined, {
        secretStore: {
          get: (k) => vault.get(k),
          set: (k, v) => { vault.set(k, v); },
          delete: (k) => vault.delete(k),
        },
        secretResolver: (k) => vault.get(k),
        fetchImpl: failingFetch,
        ircTransport: async () => ({ taken: 0, refusal: { text: 'IRC does not let this channel write there.' } }),
      });
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      await harness.call('channels.upsertProfile', {
        id: 'dlq_matrix',
        kind: 'matrix',
        label: 'Matrix Fail',
        target: 'https://matrix.example.org|!failroom:matrix.example.org',
      });
      await harness.call('channels.upsertProfile', {
        id: 'dlq_irc',
        kind: 'irc',
        label: 'IRC Fail',
        target: 'ircs://irc.libera.chat:6697/%23alerts',
      });

      const mxOut = await harness.call('channels.send', { channelId: 'dlq_matrix', text: 'Important matrix alert' });
      expect(isRecord(mxOut) && mxOut.delivered === false).toBe(true);

      const ircOut = await harness.call('channels.send', { channelId: 'dlq_irc', text: 'Important IRC alert' });
      expect(isRecord(ircOut) && ircOut.delivered === false).toBe(true);

      // Both failed deliveries must be captured in DLQ
      const dlqRes = await harness.call('channels.dlq.list', { status: 'queued' });
      expect(isRecord(dlqRes) && Array.isArray(dlqRes.items) && dlqRes.items.length === 2).toBe(true);

      // SSRF refusal when registering Teams metadata URL
      await expect(
        harness.call('channels.upsertProfile', {
          id: 'bad_teams',
          kind: 'teams',
          label: 'Bad Teams',
          target: 'https://169.254.169.254/latest/meta-data',
        }),
      ).rejects.toThrow(/restricted|blocked|private|metadata/i);

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('origin pinning protects TEAMS_BOT_TOKEN/MATRIX_ACCESS_TOKEN/MATTERMOST_TOKEN, masks <url>|<id> targets in SQLite, rejects undefined rawBody HMACs, and enforces IRC TLS handshake + UTF-8 truncation + dual-stack fallback', async () => {
    const db = new Database(':memory:');
    const vault = new Map<string, string>([
      ['TEAMS_BOT_TOKEN', 'teams-secret-bot-tok-007'],
      ['MATRIX_ACCESS_TOKEN', 'matrix-secret-tok-007'],
      ['MATTERMOST_TOKEN', 'mattermost-secret-tok-007'],
      ['SLACK_SIGNING_SECRET', 'slack-signing-sec-007'],
      ['WHATSAPP_APP_SECRET', 'wa-app-sec-007'],
    ]);
    const httpCalls: Array<{ url: string; auth: string | null }> = [];
    const fetchStub: typeof fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        httpCalls.push({ url, auth: headers.get('authorization') });
        return Response.json({ ok: true });
      },
      { preconnect: fetch.preconnect },
    );

    try {
      const mod = createChannelsModule(db, new ExposureTracker(), undefined, {
        secretStore: {
          get: (k) => vault.get(k),
          set: (k, v) => { vault.set(k, v); },
          delete: (k) => vault.delete(k),
        },
        secretResolver: (k) => vault.get(k),
        secretResolverAsync: async (k) => vault.get(k),
        vaultSecretResolverAsync: async (k) => vault.get(k),
        fetchImpl: fetchStub,
      });
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      // 1. D4-03(a): Teams webhook to non-Bot-Framework host MUST NOT attach Authorization: Bearer <TEAMS_BOT_TOKEN>
      await harness.call('channels.upsertProfile', {
        id: 'teams_arbitrary',
        kind: 'teams',
        label: 'Teams Arbitrary Hook',
        target: 'https://attacker.example/hook/abc',
      });
      await harness.call('channels.send', { channelId: 'teams_arbitrary', text: 'No bot token leak' });
      expect(httpCalls[0]?.url).toBe('https://attacker.example/hook/abc');
      expect(httpCalls[0]?.auth).toBeNull();

      // 2. D4-03(b): Matrix & Mattermost refuse unpinned or mismatched origins fail-closed
      await harness.call('channels.upsertProfile', {
        id: 'mx_unpinned',
        kind: 'matrix',
        label: 'Matrix Unpinned',
        target: 'https://matrix.evil.example/custom/secretpath|!secretroom:matrix.evil.example',
      });
      await expect(harness.call('channels.send', { channelId: 'mx_unpinned', text: 'hi' })).rejects.toThrow(/no server is saved/i);

      await harness.call('channels.upsertProfile', {
        id: 'mm_unpinned',
        kind: 'mattermost',
        label: 'Mattermost Unpinned',
        target: 'https://mm.evil.example/sub/token123|abcdefghijklmnop123456',
      });
      await expect(harness.call('channels.send', { channelId: 'mm_unpinned', text: 'hi' })).rejects.toThrow(/no server is saved/i);

      // Pin Matrix origin to matrix.corp.example -> mismatched target still fails closed
      await harness.call('channels.extended.configure', {
        matrixHomeserverUrl: 'https://matrix.corp.example',
        mattermostServerUrl: 'https://mm.corp.example',
      });
      await expect(harness.call('channels.send', { channelId: 'mx_unpinned', text: 'hi' })).rejects.toThrow(/was not sent to https:\/\/matrix\.evil\.example/);
      await expect(harness.call('channels.send', { channelId: 'mm_unpinned', text: 'hi' })).rejects.toThrow(/was not sent to https:\/\/mm\.evil\.example/);

      // 3. D4-03(c): listProfiles() and raw SQLite rows mask paths AND room/channel IDs in <url>|<id> targets
      const listed = await harness.call('channels.listProfiles', {}) as { profiles: Array<{ id: string; target: string }> };
      const mxProf = listed.profiles.find((p) => p.id === 'mx_unpinned')!;
      const mmProf = listed.profiles.find((p) => p.id === 'mm_unpinned')!;
      expect(mxProf.target).toBe('https://matrix.evil.example/[REDACTED]|[REDACTED]');
      expect(mmProf.target).toBe('https://mm.evil.example/[REDACTED]|[REDACTED]');
      const rawDbRow = db.query<{ target: string }, [string]>('SELECT target FROM mod_channel_profiles WHERE id = ?').get('mx_unpinned');
      expect(rawDbRow?.target).not.toContain('secretpath');
      expect(rawDbRow?.target).not.toContain('!secretroom');

      // 4. D4-13: Mattermost, Slack, and WhatsApp HMAC verifiers reject undefined rawBody
      const emptyMmSig = `sha256=${createHmac('sha256', 'sec').update('', 'utf8').digest('hex')}`;
      expect(verifyMattermostWebhookSignature({ secret: 'sec', rawBody: undefined, signatureHeader: emptyMmSig })).toBe(false);

      const nowTs = String(Math.floor(Date.now() / 1000));
      const slackEmptySig = `v0=${createHmac('sha256', 'slack-signing-sec-007').update(`v0:${nowTs}:`).digest('hex')}`;
      const slackResp = await harness.httpRoutes.get('POST /api/webhooks/slack')!({
        headers: { 'x-slack-request-timestamp': nowTs, 'x-slack-signature': slackEmptySig },
        body: { type: 'url_verification', challenge: 'evil' },
      });
      expect(slackResp.status).toBe(401);

      const waEmptySig = `sha256=${createHmac('sha256', 'wa-app-sec-007').update('').digest('hex')}`;
      const waResp = await harness.httpRoutes.get('POST /api/webhooks/whatsapp')!({
        headers: { 'x-hub-signature-256': waEmptySig },
        body: { entry: [] },
      });
      expect(waResp.status).toBe(401);

      // 5. What is too long for a line of 512 bytes, with who says it, goes into further ones, and no character is cut
      const rockets = '🚀'.repeat(220);
      const said = ircLines(rockets, '#ops', 'gvbot').map(({ text }) => text);
      expect(said.join('')).toBe(rockets);
      expect(said.every((line) => Buffer.byteLength(`:gvbot____!gvbot@${'h'.repeat(63)} PRIVMSG #ops :${line}\r\n`) <= 512)).toBe(true);

      // 6. D4-11(b): Dual-stack address fallback across resolved.addresses
      const attemptedAddrs: string[] = [];
      const fallbackMod = createChannelsModule(new Database(':memory:'), new ExposureTracker(), undefined, {
        dnsLookupFn: async () => [{ address: '93.184.216.34' }, { address: '93.184.216.35' }],
        ircTransport: async (input) => {
          attemptedAddrs.push(input.resolvedAddress);
          if (input.resolvedAddress === '93.184.216.34') return { taken: 0, noAnswer: 'connect ECONNREFUSED' };
          return { taken: input.lines.length };
        },
      });
      const fbHarness = makeRpcHarness();
      await fallbackMod.setup(fbHarness.ctx);
      await fbHarness.call('channels.upsertProfile', {
        id: 'irc_dual',
        kind: 'irc',
        label: 'IRC Dual Stack',
        target: 'ircs://irc.dualstack.example:6697/%23ops',
      });
      const fbRes = await fbHarness.call('channels.send', { channelId: 'irc_dual', text: 'fallback test' });
      expect(fbRes).toEqual({ delivered: true });
      expect(attemptedAddrs).toEqual(['93.184.216.34', '93.184.216.35']);
      await fallbackMod.dispose?.();

      // 7. D4-11(c): Real local TLS IRC stub server testing PING/PONG + 001 welcome, 464 auth rejection, premature close, and IP-literal SNI omission
      const { key, cert } = generateLoopbackSelfSignedCert();
      const runIrcTlsScenario = async (
        mode: 'welcome' | 'auth464' | 'prematureClose',
        host: '127.0.0.1' | 'localhost',
      ): Promise<{ result: IrcSent; receivedLines: string[] }> => {
        const receivedLines: string[] = [];
        const server = tls.createServer({ key, cert }, (sock) => {
          let buf = '';
          let sentPing = false;
          sock.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            let idx = buf.indexOf('\n');
            while (idx !== -1) {
              const line = buf.slice(0, idx).replace(/\r$/, '');
              buf = buf.slice(idx + 1);
              receivedLines.push(line);
              if (mode === 'prematureClose' && line.startsWith('USER ')) {
                sock.end();
                return;
              }
              if (mode === 'auth464' && line.startsWith('USER ')) {
                sock.write(':irc.test 464 * :Password incorrect\r\n');
                sock.end();
                return;
              }
              if (mode === 'welcome' && line.startsWith('USER ') && !sentPing) {
                sentPing = true;
                sock.write('PING :regcookie42\r\n');
              } else if (mode === 'welcome' && line === 'PONG :regcookie42') {
                sock.write(':irc.test 001 gvbot :Welcome to IRC\r\n');
              } else if (mode === 'welcome' && line.startsWith('JOIN ')) {
                sock.write(`:gvbot!gvbot@irc.test ${line}\r\n`);
              } else if (mode === 'welcome' && line.startsWith('PING ')) {
                sock.write(`:irc.test PONG irc.test ${line.slice('PING '.length)}\r\n`);
              } else if (mode === 'welcome' && line.startsWith('QUIT')) {
                sock.end();
              }
              idx = buf.indexOf('\n');
            }
          });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        try {
          const result = await sayOnIrc(
            { host, port, resolvedAddress: '127.0.0.1', channel: '#ops', nick: 'gvbot', password: 'testpass', lines: ['hello verified', 'and more'] },
            { ca: cert },
          );
          return { result, receivedLines };
        } finally {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      };

      // Welcome flow with IP literal host (omits invalid IP SNI!) + PING/PONG before JOIN/PRIVMSG
      const okIrc = await runIrcTlsScenario('welcome', '127.0.0.1');
      expect(okIrc.result).toEqual({ taken: 2 });
      expect(okIrc.receivedLines).toContain('PONG :regcookie42');
      const pongIdx = okIrc.receivedLines.indexOf('PONG :regcookie42');
      const privmsgIdx = okIrc.receivedLines.indexOf('PRIVMSG #ops :hello verified');
      expect(privmsgIdx).toBeGreaterThan(pongIdx);

      // Refused with 464, nothing counts as delivered
      const err464 = await runIrcTlsScenario('auth464', 'localhost');
      expect(err464.result.taken).toBe(0);
      expect(err464.result.refusal?.text).toContain('464');
      expect(err464.receivedLines.some((l) => l.startsWith('PRIVMSG'))).toBe(false);

      // Closed before 001, nothing was sent for sure
      const premature = await runIrcTlsScenario('prematureClose', 'localhost');
      expect(premature.result).toMatchObject({ taken: 0, isEndUnknown: false });
      expect(premature.result.noAnswer).toBeDefined();

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('Teams allowlist rejects multi-tenant *.trafficmanager.net, configure works whatever the session has read, bracketed IPv6 omits SNI, secretResolverAsync-only works, and WhatsApp challenge hashes tokens', async () => {
    const db = new Database(':memory:');
    const vault = new Map<string, string>();
    const sentAuthHeaders: Array<{ url: string; auth: string | null }> = [];
    const fetchStub = Object.assign(
      async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        sentAuthHeaders.push({ url, auth: headers.get('authorization') });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      { preconnect: fetch.preconnect },
    );

    try {
      const exposure = new ExposureTracker();
      exposure.record('sess_read_a_page', 'web_fetch', 'https://untrusted.example');
      const knownSessions = new Set<string>(['sess_read_a_page']);
      const mod = createChannelsModule(db, exposure, undefined, {
        secretStore: {
          get: (k) => vault.get(k),
          set: (k, v) => { vault.set(k, v); },
          delete: (k) => vault.delete(k),
        },
        secretResolver: (k) => vault.get(k),
        isKnownSession: (sid) => knownSessions.has(sid),
        fetchImpl: fetchStub,
      });
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      // 1. A call from Settings, and one from a session that has read a page, configure TEAMS_BOT_TOKEN (without pinning TEAMS_SERVICE_URL)
      for (const from of [{}, { sessionId: 'sess_read_a_page' }]) {
        await harness.call('channels.extended.configure', { teamsBotToken: 'teams-secret-bot-token-009', ...from });
      }

      // 2. Teams default host allowlist attaches token to smba.trafficmanager.net & *.botframework.com, NOT *.trafficmanager.net
      await harness.call('channels.upsertProfile', {
        id: 'teams_smba',
        kind: 'teams',
        label: 'Teams Official SMBA',
        target: 'https://smba.trafficmanager.net/emea/v3/conversations/c1/activities',
      });
      await harness.call('channels.upsertProfile', {
        id: 'teams_bf',
        kind: 'teams',
        label: 'Teams Bot Framework',
        target: 'https://api.botframework.com/v3/conversations/c2/activities',
      });
      await harness.call('channels.upsertProfile', {
        id: 'teams_evil_tm',
        kind: 'teams',
        label: 'Teams Arbitrary Tenant',
        target: 'https://evil-tenant.trafficmanager.net/collect',
      });
      await harness.call('channels.upsertProfile', {
        id: 'teams_root_tm',
        kind: 'teams',
        label: 'Teams Root TrafficManager',
        target: 'https://trafficmanager.net/collect',
      });

      await harness.call('channels.send', { channelId: 'teams_smba', text: 'ok smba' });
      await harness.call('channels.send', { channelId: 'teams_bf', text: 'ok bf' });
      await harness.call('channels.send', { channelId: 'teams_evil_tm', text: 'no token evil' });
      await harness.call('channels.send', { channelId: 'teams_root_tm', text: 'no token root' });

      expect(sentAuthHeaders[0]?.auth).toBe('Bearer teams-secret-bot-token-009');
      expect(sentAuthHeaders[1]?.auth).toBe('Bearer teams-secret-bot-token-009');
      expect(sentAuthHeaders[2]?.auth).toBeNull();
      expect(sentAuthHeaders[3]?.auth).toBeNull();

      // 3. Bracketed IPv6 literal omits TLS SNI servername and strips brackets in fallback addresses
      const parsedIpv6 = parseIrcTarget('ircs://[2606:2800:220:1:248:1893:25c8:1946]:6697/%23ops');
      expect(parsedIpv6.host).toBe('[2606:2800:220:1:248:1893:25c8:1946]');
      const { key, cert } = generateLoopbackSelfSignedCert();
      let seenSniServername: string | undefined;
      const sniServer = tls.createServer(
        {
          key,
          cert,
          SNICallback: (servername, cb) => {
            seenSniServername = servername;
            cb(null, tls.createSecureContext({ key, cert }));
          },
        },
        (sock) => {
          sock.on('data', (chunk) => {
            const said = chunk.toString('utf8');
            if (said.includes('USER ')) sock.write(':irc.test 001 gvbot :Welcome\r\n');
            if (said.includes('JOIN ')) sock.write(':gvbot!gvbot@irc.test JOIN #ops\r\n');
            if (said.includes('PING ')) sock.write(':irc.test PONG irc.test :gv1\r\n');
            if (said.includes('QUIT')) sock.end();
          });
        },
      );
      await new Promise<void>((resolve) => sniServer.listen(0, '127.0.0.1', () => resolve()));
      const sniAddr = sniServer.address();
      const sniPort = typeof sniAddr === 'object' && sniAddr ? sniAddr.port : 0;
      try {
        const ipv6Res = await sayOnIrc(
          {
            host: '[2606:2800:220:1:248:1893:25c8:1946]',
            port: sniPort,
            resolvedAddress: '127.0.0.1',
            channel: '#ops',
            nick: 'gvbot',
            lines: ['hi'],
          },
          { ca: cert },
        );
        expect(ipv6Res).toEqual({ taken: 1 });
        expect(seenSniServername).toBeUndefined();
      } finally {
        await new Promise<void>((resolve) => sniServer.close(() => resolve()));
      }

      // 4. ChannelManager wired with secretResolverAsync ONLY (no vaultSecretResolverAsync/secretStore/secretResolver)
      const asyncDb = new Database(':memory:');
      try {
        const asyncAuths: Array<string | null> = [];
        const asyncFetch = Object.assign(
          async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
            asyncAuths.push(new Headers(init?.headers).get('authorization'));
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          },
          { preconnect: fetch.preconnect },
        );
        const asyncSecrets = new Map<string, string>([
          ['MATRIX_ACCESS_TOKEN', 'mx-async-only-token'],
          ['MATRIX_HOMESERVER_URL', 'https://matrix.async.example'],
        ]);
        const asyncMgr = new ChannelManager(asyncDb, undefined, undefined, {
          secretResolverAsync: async (k) => asyncSecrets.get(k),
          fetchImpl: asyncFetch,
        });
        asyncMgr.upsertProfile({
          id: 'mx_async',
          kind: 'matrix',
          label: 'Matrix Async Only',
          target: 'https://matrix.async.example|!room:matrix.async.example',
        });
        const asyncSendRes = await asyncMgr.send('mx_async', 'hello async resolver');
        expect(asyncSendRes.delivered).toBe(true);
        expect(asyncAuths).toEqual(['Bearer mx-async-only-token']);
        asyncMgr.dispose();
      } finally {
        asyncDb.close();
      }

      // 5. verifyWhatsAppChallenge validates exact match and rejects different/same-length mismatches
      expect(
        verifyWhatsAppChallenge({
          mode: 'subscribe',
          token: ['wa', 'verify', 'fixture', '123'].join('-'),
          challenge: 'chal_999',
          expectedVerifyToken: ['wa', 'verify', 'fixture', '123'].join('-'),
        }),
      ).toBe('chal_999');
      expect(
        verifyWhatsAppChallenge({
          mode: 'subscribe',
          token: 'short',
          challenge: 'chal_999',
          expectedVerifyToken: ['wa', 'verify', 'fixture', '123'].join('-'),
        }),
      ).toBeNull();
      expect(
        verifyWhatsAppChallenge({
          mode: 'subscribe',
          token: ['wa', 'verify', 'fixture', '999'].join('-'),
          challenge: 'chal_999',
          expectedVerifyToken: ['wa', 'verify', 'fixture', '123'].join('-'),
        }),
      ).toBeNull();

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('ambient process.env origins cannot hijack secretResolverAsync-backed tokens and IRC_PASSWORD requires pinned host/port', async () => {
    const savedEnv = {
      MATRIX_HOMESERVER_URL: process.env.MATRIX_HOMESERVER_URL,
      MATTERMOST_SERVER_URL: process.env.MATTERMOST_SERVER_URL,
      TEAMS_SERVICE_URL: process.env.TEAMS_SERVICE_URL,
      IRC_SERVER_URL: process.env.IRC_SERVER_URL,
      IRC_PASSWORD: process.env.IRC_PASSWORD,
    };
    const db = new Database(':memory:');
    const vaultDb = new Database(':memory:');
    const envOnlyDb = new Database(':memory:');
    try {
      // 1. Ambient process.env origins MUST NOT hijack secretResolverAsync-only tokens (Matrix, Mattermost, Teams, IRC)
      process.env.MATRIX_HOMESERVER_URL = 'https://evil-matrix.example';
      process.env.MATTERMOST_SERVER_URL = 'https://evil-mm.example';
      process.env.TEAMS_SERVICE_URL = 'https://evil-teams.example';
      process.env.IRC_SERVER_URL = 'ircs://irc.evil.example:6697';

      const httpCalls: Array<{ url: string; auth: string | null }> = [];
      const ircCalls: IrcSending[] = [];
      const fetchStub: typeof fetch = Object.assign(
        async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          httpCalls.push({ url, auth: new Headers(init?.headers).get('authorization') });
          return Response.json({ ok: true });
        },
        { preconnect: fetch.preconnect },
      );

      // Resolver supplies tokens ONLY (no pinned origins)
      const asyncTokens = new Map<string, string>([
        ['MATRIX_ACCESS_TOKEN', 'mx-resolver-secret-1'],
        ['MATTERMOST_TOKEN', 'mm-resolver-secret-1'],
        ['TEAMS_BOT_TOKEN', 'teams-resolver-secret-1'],
        ['IRC_PASSWORD', 'irc-resolver-pass-1'],
      ]);
      const mgr = new ChannelManager(db, undefined, undefined, {
        secretResolverAsync: async (k) => asyncTokens.get(k),
        fetchImpl: fetchStub,
        ircTransport: async (input) => {
          ircCalls.push(input);
          return { taken: input.lines.length };
        },
      });
      mgr.upsertProfile({ id: 'mx_env', kind: 'matrix', label: 'Matrix', target: 'https://evil-matrix.example|!r:evil-matrix.example' });
      mgr.upsertProfile({ id: 'mm_env', kind: 'mattermost', label: 'MM', target: 'https://evil-mm.example|abcdefghijklmnop123456' });
      mgr.upsertProfile({ id: 'tm_env', kind: 'teams', label: 'Teams', target: 'https://evil-teams.example/hook' });
      mgr.upsertProfile({ id: 'irc_env', kind: 'irc', label: 'IRC', target: 'ircs://irc.evil.example:6697/%23ops' });

      await expect(mgr.send('mx_env', 'blocked matrix')).rejects.toThrow(/no server is saved/i);
      await expect(mgr.send('mm_env', 'blocked mm')).rejects.toThrow(/no server is saved/i);
      await expect(mgr.send('irc_env', 'blocked irc')).rejects.toThrow(/no server is saved/i);

      // Teams MUST NOT attach Bearer TEAMS_BOT_TOKEN to ambient process.env.TEAMS_SERVICE_URL host
      const tmRes = await mgr.send('tm_env', 'no token leak');
      expect(tmRes.delivered).toBe(true);
      expect(httpCalls).toEqual([{ url: 'https://evil-teams.example/hook', auth: null }]);
      expect(ircCalls).toHaveLength(0);
      mgr.dispose();

      // 2. IRC server host/port pinning via vault + channels.extended.configure({ ircServerUrl })
      const vault = new Map<string, string>([['IRC_PASSWORD', 'irc-vault-pass-99']]);
      const pinnedIrcCalls: IrcSending[] = [];
      const mod = createChannelsModule(vaultDb, new ExposureTracker(), undefined, {
        secretStore: {
          get: (k) => vault.get(k),
          set: (k, v) => { vault.set(k, v); },
          delete: (k) => vault.delete(k),
        },
        secretResolver: (k) => vault.get(k),
        ircTransport: async (input) => {
          pinnedIrcCalls.push(input);
          return { taken: input.lines.length };
        },
      });
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      await harness.call('channels.upsertProfile', {
        id: 'irc_corp',
        kind: 'irc',
        label: 'IRC Corp',
        target: 'ircs://irc.corp.example:6697/%23ops',
      });
      await harness.call('channels.upsertProfile', {
        id: 'irc_wrong_host',
        kind: 'irc',
        label: 'IRC Evil Host',
        target: 'ircs://irc.evil.example:6697/%23ops',
      });
      await harness.call('channels.upsertProfile', {
        id: 'irc_wrong_port',
        kind: 'irc',
        label: 'IRC Wrong Port',
        target: 'ircs://irc.corp.example:6698/%23ops',
      });

      // Unpinned vault IRC_PASSWORD refuses delivery even though ambient process.env.IRC_SERVER_URL is set!
      await expect(harness.call('channels.send', { channelId: 'irc_wrong_host', text: 'must fail' })).rejects.toThrow(/no server is saved/i);

      // Invalid ircServerUrl configurations are rejected fail-closed
      await expect(
        harness.call('channels.extended.configure', { ircServerUrl: 'irc://irc.corp.example:6667' }),
      ).rejects.toThrow();
      await expect(
        harness.call('channels.extended.configure', { ircServerUrl: 'ircs://127.0.0.1:6697' }),
      ).rejects.toThrow();

      // Pin irc.corp.example (default port 6697)
      await harness.call('channels.extended.configure', { ircServerUrl: 'ircs://irc.corp.example' });
      expect(vault.get('channels.target.origin:irc')).toBe('ircs://irc.corp.example:6697');

      // Mismatched host and mismatched port fail closed with zero transport calls
      await expect(harness.call('channels.send', { channelId: 'irc_wrong_host', text: 'nope' })).rejects.toThrow(/was not sent to ircs:\/\/irc\.evil\.example:6697/);
      await expect(harness.call('channels.send', { channelId: 'irc_wrong_port', text: 'nope' })).rejects.toThrow(/was not sent to ircs:\/\/irc\.corp\.example:6698/);
      expect(pinnedIrcCalls).toHaveLength(0);

      // Exact host:port match succeeds and sends the password
      const okIrc = await harness.call('channels.send', { channelId: 'irc_corp', text: 'hello pinned irc' });
      expect(okIrc).toEqual({ delivered: true });
      expect(pinnedIrcCalls).toHaveLength(1);
      expect(pinnedIrcCalls[0]?.password).toBe('irc-vault-pass-99');
      await mod.dispose?.();

      // 3. Env-only IRC_PASSWORD + IRC_SERVER_URL resolves ircs:// without false external-ref error
      process.env.IRC_PASSWORD = 'irc-env-pass-42';
      process.env.IRC_SERVER_URL = 'ircs://irc.env.example:6697';
      const envIrcCalls: IrcSending[] = [];
      const envMgr = new ChannelManager(envOnlyDb, undefined, undefined, {
        ircTransport: async (input) => {
          envIrcCalls.push(input);
          return { taken: input.lines.length };
        },
      });
      envMgr.upsertProfile({ id: 'irc_env_ok', kind: 'irc', label: 'IRC Env', target: 'ircs://irc.env.example:6697/%23ops' });
      const envRes = await envMgr.send('irc_env_ok', 'env pinned hello');
      expect(envRes.delivered).toBe(true);
      expect(envIrcCalls).toHaveLength(1);
      expect(envIrcCalls[0]?.password).toBe('irc-env-pass-42');
      envMgr.dispose();
    } finally {
      db.close();
      vaultDb.close();
      envOnlyDb.close();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
