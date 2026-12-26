import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { ModuleContext } from '@goodvibes/contracts';
import {
  assertSafePublicHttpsUrl,
  assertSafeServiceBaseUrl,
  isCloudMetadataHost,
  isRestrictedHost,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  requestUntilSilent,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { notAmong, sinceThere } from './arrived.ts';
import { ircLines, sayOnIrc, type IrcSent, type IrcTransportFn } from './irc.ts';
import type { Route, Sent } from './outgoing.ts';
import { movedText, refusalOf, serviceName } from './refusals.ts';

export const EXTENDED_CHANNEL_KINDS = ['matrix', 'teams', 'mattermost', 'irc'] as const;
export type ExtendedChannelKind = (typeof EXTENDED_CHANNEL_KINDS)[number];

export const MATRIX_ORIGIN_SECRET_KEY = 'channels.target.origin:matrix';
export const MATTERMOST_ORIGIN_SECRET_KEY = 'channels.target.origin:mattermost';
export const TEAMS_ORIGIN_SECRET_KEY = 'channels.target.origin:teams';
export const IRC_ORIGIN_SECRET_KEY = 'channels.target.origin:irc';

export function isExtendedChannelKind(kind: string): kind is ExtendedChannelKind {
  return (EXTENDED_CHANNEL_KINDS as readonly string[]).includes(kind);
}

export interface ExtendedChannelSecretStorePort {
  get(key: string): string | undefined;
  set(key: string, value: string, scope?: 'daemon-needed' | 'surface-local'): void;
}

export interface ExtendedChannel {
  readonly kind: ExtendedChannelKind;
  readonly target: string;
  readonly lookupSecretAsync: (key: string) => Promise<string | undefined>;
  readonly lookupVaultSecretAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  readonly lookupLegacySecretAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  readonly lookupEnvSecretAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  readonly addErrorSecret: (secret: string | undefined) => void;
  readonly fetchImpl: typeof fetch;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly ircTransport?: IrcTransportFn | undefined;
  /** Sends JSON to a public address, over https only. */
  readonly post: (url: string, headers: Readonly<Record<string, string>>, body: string, stop: AbortSignal | undefined) => Promise<Response>;
}

const MATRIX_ROOM_ID_RE = /^![A-Za-z0-9._~+-]+:[A-Za-z0-9.-]+(?::\d{1,5})?$/;
const MATTERMOST_CHANNEL_ID_RE = /^[a-z0-9]{16,64}$/i;
const IRC_CHANNEL_RE = /^[#&][A-Za-z0-9._-]{1,128}$/;
const IRC_NICK_RE = /^[A-Za-z_][A-Za-z0-9_[\]\\`^{}|-]{0,31}$/;
const IRC_CONTROL_RE = /[\r\n\0\x01-\x1f\x7f]/;
const HEX_64_RE = /^[0-9a-f]{64}$/i;
/** The most that a post holds there, and what a longer one of a webhook is split into. */
const MATTERMOST_CHARS = 16_383;
/** An event may have 65,536 bytes with everything the server adds. */
const MATRIX_BYTES = 60_000;
/** Teams takes 28 KB with everything around the text. */
const TEAMS_BYTES = 25_000;
/** Homeservers keep the number of a message for longer. */
const MATRIX_ONCE_FOR_MS = 30 * 60_000;
/** How many of the newest messages are looked through, and more than they can have. */
const NEWEST = 100;
const PAGE_BYTES = 16 * 1024 * 1024;
/** Under it stands the number of a message in what is sent with it. */
const MATRIX_ID = 'goodvibes.id';
const MATTERMOST_ID = 'goodvibes_id';

const MatrixPageSchema = z.object({
  chunk: z.array(z.object({ origin_server_ts: z.number(), content: z.record(z.string(), z.unknown()).optional() })),
  end: z.string().optional(),
});
const MattermostPageSchema = z.object({
  posts: z.record(z.string(), z.object({ create_at: z.number(), props: z.record(z.string(), z.unknown()).nullish() })),
});

const jsonBytes = (text: string): number => Buffer.byteLength(JSON.stringify(text));

function assertNoIrcControlChars(value: string, label: string): string {
  if (IRC_CONTROL_RE.test(value)) {
    throw new Error(`IRC ${label} contains forbidden CRLF or control characters`);
  }
  return value;
}

export interface ParsedIrcTarget {
  readonly host: string;
  readonly port: number;
  readonly channel: string;
  readonly nick: string;
}

export interface ParsedPinnedIrcOrigin {
  readonly host: string;
  readonly port: number;
  readonly canonicalOrigin: string;
}

export function parsePinnedIrcServerOrigin(rawUrl: string): ParsedPinnedIrcOrigin {
  assertNoIrcControlChars(rawUrl, 'server URL');
  const trimmed = rawUrl.trim();
  if (!/^ircs:\/\//i.test(trimmed)) {
    throw new Error('IRC pinned server URL must use TLS ircs://<host>[:port] (cleartext irc:// is refused)');
  }
  let parsed: URL;
  try {
    parsed = new URL(`https://${trimmed.slice('ircs://'.length)}`);
  } catch {
    throw new Error('Invalid IRC pinned server URL: expected ircs://<host>[:port]');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Refused IRC server URL with embedded credentials; store IRC_PASSWORD in the encrypted vault');
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new Error('Invalid IRC pinned server URL: specify only ircs://<host>[:port] without path, query, or fragment');
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || isRestrictedHost(host) || isCloudMetadataHost(host)) {
    throw new Error(`Blocked restricted IRC server host: ${host || '(empty)'}`);
  }
  const port = parsed.port ? Number(parsed.port) : 6697;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid IRC TLS port: ${parsed.port}`);
  }
  return { host, port, canonicalOrigin: `ircs://${host}:${port}` };
}

export function parseIrcTarget(rawTarget: string): ParsedIrcTarget {
  assertNoIrcControlChars(rawTarget, 'target');
  const trimmed = rawTarget.trim();
  if (!/^ircs:\/\//i.test(trimmed)) {
    throw new Error('IRC channel target must use TLS ircs://<host>[:port]/<channel> (cleartext irc:// is refused)');
  }
  let parsed: URL;
  try {
    // Parse with https:// scheme surrogate so standard URL host/port/pathname/query parsing applies consistently
    parsed = new URL(`https://${trimmed.slice('ircs://'.length)}`);
  } catch {
    throw new Error('Invalid IRC target URL: expected ircs://<host>[:port]/<channel>');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Refused IRC URL with embedded credentials; store IRC_PASSWORD in the encrypted vault');
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || isRestrictedHost(host) || isCloudMetadataHost(host)) {
    throw new Error(`Blocked restricted IRC host: ${host || '(empty)'}`);
  }
  const port = parsed.port ? Number(parsed.port) : 6697;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid IRC TLS port: ${parsed.port}`);
  }
  let rawChannel: string;
  try {
    rawChannel = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  } catch {
    throw new Error('Invalid percent-encoding in IRC channel target');
  }
  assertNoIrcControlChars(rawChannel, 'channel');
  const channel = rawChannel.startsWith('#') || rawChannel.startsWith('&') ? rawChannel : `#${rawChannel}`;
  if (!IRC_CHANNEL_RE.test(channel)) {
    throw new Error('Invalid IRC channel in target: expected #<channel> with [A-Za-z0-9._-]');
  }
  const rawNick = parsed.searchParams.get('nick') ?? 'goodvibes';
  assertNoIrcControlChars(rawNick, 'nick');
  if (!IRC_NICK_RE.test(rawNick)) {
    throw new Error('Invalid IRC nick in target');
  }
  return { host, port, channel, nick: rawNick };
}

export function parseMatrixTarget(rawTarget: string): { readonly homeserverUrl: string; readonly roomId: string } {
  const trimmed = rawTarget.trim();
  const sepIdx = trimmed.indexOf('|');
  if (sepIdx === -1) {
    throw new Error('Matrix channel target must be "<homeserverHttpsUrl>|<roomId>" (e.g. "https://matrix.example.org|!room:matrix.example.org")');
  }
  const rawBase = trimmed.slice(0, sepIdx).trim();
  const roomId = trimmed.slice(sepIdx + 1).trim();
  if (/[\r\n\0]/.test(rawBase) || /[\r\n\0]/.test(roomId)) {
    throw new Error('Matrix channel target contains invalid control characters');
  }
  const safeBase = assertSafeServiceBaseUrl(rawBase, 'Matrix homeserver');
  const parsed = new URL(safeBase);
  if (parsed.protocol === 'http:') {
    const isIpLiteral = /^[\d.]+$/.test(parsed.hostname) || parsed.hostname.includes(':');
    if (isIpLiteral && (!isRestrictedHost(parsed.hostname) || isCloudMetadataHost(parsed.hostname))) {
      throw new Error(`Refusing Matrix cleartext http:// to public host "${parsed.hostname}"; use https://`);
    }
  }
  if (!MATRIX_ROOM_ID_RE.test(roomId)) {
    throw new Error('Invalid Matrix roomId: expected "!roomId:server.name"');
  }
  return { homeserverUrl: `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}`, roomId };
}

export function parseMattermostTarget(
  rawTarget: string,
): { readonly mode: 'api'; readonly baseUrl: string; readonly channelId: string } | { readonly mode: 'webhook'; readonly webhookUrl: string } {
  const trimmed = rawTarget.trim();
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error('Mattermost channel target contains invalid control characters');
  }
  const sepIdx = trimmed.indexOf('|');
  if (sepIdx !== -1) {
    const rawBase = trimmed.slice(0, sepIdx).trim();
    const channelId = trimmed.slice(sepIdx + 1).trim();
    const safeBase = assertSafeServiceBaseUrl(rawBase, 'Mattermost server');
    const parsed = new URL(safeBase);
    if (parsed.protocol === 'http:') {
      const isIpLiteral = /^[\d.]+$/.test(parsed.hostname) || parsed.hostname.includes(':');
      if (isIpLiteral && (!isRestrictedHost(parsed.hostname) || isCloudMetadataHost(parsed.hostname))) {
        throw new Error(`Refusing Mattermost cleartext http:// to public host "${parsed.hostname}"; use https://`);
      }
    }
    if (!MATTERMOST_CHANNEL_ID_RE.test(channelId)) {
      throw new Error('Invalid Mattermost channelId: expected 16-64 alphanumeric characters');
    }
    return { mode: 'api', baseUrl: `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}`, channelId };
  }
  const parsed = assertSafePublicHttpsUrl(trimmed);
  return { mode: 'webhook', webhookUrl: parsed.toString() };
}

export function validateExtendedChannelTarget(
  kind: ExtendedChannelKind,
  rawTarget: string,
): string {
  const trimmed = rawTarget.trim();
  if (!trimmed) throw new Error('Channel target cannot be empty');
  if (kind === 'matrix') {
    const parsed = parseMatrixTarget(trimmed);
    return `${parsed.homeserverUrl}|${parsed.roomId}`;
  }
  if (kind === 'teams') {
    const parsed = assertSafePublicHttpsUrl(trimmed);
    return parsed.toString();
  }
  if (kind === 'mattermost') {
    const parsed = parseMattermostTarget(trimmed);
    return parsed.mode === 'api' ? `${parsed.baseUrl}|${parsed.channelId}` : parsed.webhookUrl;
  }
  const parsed = parseIrcTarget(trimmed);
  const nickQs = parsed.nick !== 'goodvibes' ? `?nick=${encodeURIComponent(parsed.nick)}` : '';
  return `ircs://${parsed.host}:${parsed.port}/${encodeURIComponent(parsed.channel)}${nickQs}`;
}

/**
 * Verify Microsoft Teams outgoing webhook HMAC-SHA256 `Authorization: HMAC <base64>` header.
 */
export function verifyTeamsWebhookSignature(
  secret: string,
  rawBody: string,
  authorizationHeader: string,
): boolean {
  const cleanSecret = secret.trim();
  const cleanHeader = authorizationHeader.trim();
  if (!cleanSecret || !cleanHeader) return false;
  if (!/^HMAC\s+/i.test(cleanHeader)) return false;
  const providedB64 = cleanHeader.replace(/^HMAC\s+/i, '').trim();
  if (!providedB64 || !/^[A-Za-z0-9+/]+=*$/.test(providedB64)) return false;
  let secretKey: Buffer;
  try {
    const decoded = Buffer.from(cleanSecret, 'base64');
    // Teams secrets are typically base64; fall back to UTF-8 bytes if not canonical base64
    secretKey = decoded.length > 0 && decoded.toString('base64') === cleanSecret
      ? decoded
      : Buffer.from(cleanSecret, 'utf8');
  } catch {
    secretKey = Buffer.from(cleanSecret, 'utf8');
  }
  const expectedBuf = createHmac('sha256', secretKey).update(rawBody, 'utf8').digest();
  const providedBuf = Buffer.from(providedB64, 'base64');
  if (expectedBuf.length !== providedBuf.length) return false;
  return timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * Verify Mattermost webhook signature (either HMAC-SHA256 `sha256=<hex>` or constant-time token comparison).
 */
export function verifyMattermostWebhookSignature(input: {
  readonly secret: string;
  readonly rawBody?: string | undefined;
  readonly signatureHeader?: string | undefined;
  readonly token?: string | undefined;
}): boolean {
  const cleanSecret = input.secret.trim();
  if (!cleanSecret) return false;
  if (input.signatureHeader !== undefined && input.signatureHeader.trim() !== '') {
    if (typeof input.rawBody !== 'string') return false;
    const cleanHeader = input.signatureHeader.trim();
    const providedHex = cleanHeader.toLowerCase().startsWith('sha256=')
      ? cleanHeader.slice('sha256='.length).trim()
      : cleanHeader;
    if (!HEX_64_RE.test(providedHex)) return false;
    const expectedHex = createHmac('sha256', cleanSecret)
      .update(input.rawBody, 'utf8')
      .digest('hex');
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    const providedBuf = Buffer.from(providedHex, 'hex');
    if (expectedBuf.length !== providedBuf.length) return false;
    return timingSafeEqual(expectedBuf, providedBuf);
  }
  if (input.token !== undefined && input.token.trim() !== '') {
    const expectedDigest = createHash('sha256').update(cleanSecret, 'utf8').digest();
    const providedDigest = createHash('sha256').update(input.token.trim(), 'utf8').digest();
    return timingSafeEqual(expectedDigest, providedDigest);
  }
  return false;
}

function isAllowedTeamsBotFrameworkHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === 'botframework.com'
    || lower.endsWith('.botframework.com')
    || lower === 'smba.trafficmanager.net'
  );
}

async function resolveTieredTokenAndOrigin(
  ctx: ExtendedChannel,
  tokenKey: string,
  originSecretKey: string,
  originEnvKey: string,
): Promise<{ readonly token: string | undefined; readonly pinnedOriginUrl: string | undefined; readonly fromVault: boolean }> {
  if (ctx.lookupVaultSecretAsync || ctx.lookupLegacySecretAsync) {
    const vaultToken = (await ctx.lookupVaultSecretAsync?.(tokenKey))?.trim();
    if (vaultToken) {
      const vaultOrigin = (await ctx.lookupVaultSecretAsync?.(originEnvKey))?.trim()
        || (await ctx.lookupVaultSecretAsync?.(originSecretKey))?.trim()
        || undefined;
      return { token: vaultToken, pinnedOriginUrl: vaultOrigin, fromVault: true };
    }
    if (ctx.lookupLegacySecretAsync) {
      const legacyToken = (await ctx.lookupLegacySecretAsync(tokenKey))?.trim();
      if (legacyToken) {
        const vaultOrigin = (await ctx.lookupVaultSecretAsync?.(originEnvKey))?.trim()
          || (await ctx.lookupVaultSecretAsync?.(originSecretKey))?.trim()
          || undefined;
        const legacyOrigin = (await ctx.lookupLegacySecretAsync(originEnvKey))?.trim()
          || (await ctx.lookupLegacySecretAsync(originSecretKey))?.trim()
          || undefined;
        return { token: legacyToken, pinnedOriginUrl: vaultOrigin ?? legacyOrigin, fromVault: false };
      }
    }
    const envToken = (await ctx.lookupEnvSecretAsync?.(tokenKey))?.trim();
    if (envToken) {
      const vaultOrigin = (await ctx.lookupVaultSecretAsync?.(originEnvKey))?.trim()
        || (await ctx.lookupVaultSecretAsync?.(originSecretKey))?.trim()
        || undefined;
      const legacyOrigin = (await ctx.lookupLegacySecretAsync?.(originEnvKey))?.trim()
        || (await ctx.lookupLegacySecretAsync?.(originSecretKey))?.trim()
        || undefined;
      const envOrigin = (await ctx.lookupEnvSecretAsync?.(originEnvKey))?.trim() || undefined;
      return { token: envToken, pinnedOriginUrl: vaultOrigin ?? legacyOrigin ?? envOrigin, fromVault: false };
    }
    return { token: undefined, pinnedOriginUrl: undefined, fromVault: false };
  }
  const token = (await ctx.lookupSecretAsync(tokenKey))?.trim() || undefined;
  const pinnedOriginUrl = (await ctx.lookupSecretAsync(originEnvKey))?.trim()
    || (await ctx.lookupSecretAsync(originSecretKey))?.trim()
    || undefined;
  return { token, pinnedOriginUrl, fromVault: false };
}

const serverMissing = (what: string, key: string): Error =>
  new Error(
    `The ${what} is only sent to its own server, and no server is saved for it. Save the server's address in the web app under Places, Channels, Extended Channels, or as the secret ${key}.`,
  );

const otherServer = (what: string, own: string, target: string): Error =>
  new Error(`The ${what} belongs to ${own}, so it was not sent to ${target}. Change the address of this channel or the server that is saved for it.`);

function assertServiceOriginPinned(
  targetBaseUrl: string,
  configuredOriginUrl: string | undefined,
  label: string,
  what: string,
  key: string,
): void {
  if (!configuredOriginUrl) throw serverMissing(what, key);
  const safeConfigured = assertSafeServiceBaseUrl(configuredOriginUrl, `${label} pinned origin`);
  const configuredParsed = new URL(safeConfigured);
  const targetParsed = new URL(targetBaseUrl);
  if (targetParsed.origin !== configuredParsed.origin) throw otherServer(what, configuredParsed.origin, targetParsed.origin);
}

async function executePinnedServiceRequest(opts: {
  readonly method: 'GET' | 'POST' | 'PUT';
  readonly baseUrl: string;
  readonly path: string;
  readonly label: string;
  /** As the user knows it. */
  readonly service: string;
  readonly headers: Record<string, string>;
  readonly body?: string | undefined;
  readonly stop?: AbortSignal | undefined;
  readonly fetchImpl: typeof fetch;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
}): Promise<Response> {
  const dest = opts.fetchImpl === fetch || opts.dnsLookupFn
    ? await resolveSafeServiceDestination(opts.baseUrl, opts.label, {
        ...(opts.dnsLookupFn ? { dnsLookupFn: opts.dnsLookupFn } : {}),
      })
    : { url: new URL(assertSafeServiceBaseUrl(opts.baseUrl, opts.label)), addresses: [] as readonly string[] };
  if (dest.url.protocol === 'http:') {
    const isPrivateTarget = dest.addresses.length > 0
      ? dest.addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))
      : isRestrictedHost(dest.url.hostname) && !isCloudMetadataHost(dest.url.hostname);
    if (!isPrivateTarget) {
      throw new Error(`Refusing ${opts.label} token over cleartext http:// to public host "${dest.url.hostname}"; use https://`);
    }
  }
  const fullUrl = new URL(`${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}${opts.path}`);
  const init = { method: opts.method, headers: opts.headers, ...(opts.body === undefined ? {} : { body: opts.body }) };
  const resp = await requestUntilSilent(opts.service, (signal) => (opts.fetchImpl === fetch && dest.addresses.length > 0
    ? pinnedHttpRequestAnyAddress(fullUrl, dest.addresses, { ...init, signal })
    : opts.fetchImpl(fullUrl.toString(), { ...init, redirect: 'error', signal })), opts.stop);
  if (resp.status >= 300 && resp.status < 400) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(movedText(`The ${opts.label}`, resp.status));
  }
  return resp;
}

async function sentOf(service: string, resp: Response): Promise<Sent> {
  if (!resp.ok) return { refusal: await refusalOf(service, resp) };
  await resp.body?.cancel().catch(() => {});
  return {};
}

export async function extendedRoute(ctx: ExtendedChannel): Promise<Route> {
  const service = serviceName(ctx.kind);
  if (ctx.kind === 'matrix') {
    const { homeserverUrl, roomId } = parseMatrixTarget(ctx.target);
    const { token: accessToken, pinnedOriginUrl } = await resolveTieredTokenAndOrigin(
      ctx,
      'MATRIX_ACCESS_TOKEN',
      MATRIX_ORIGIN_SECRET_KEY,
      'MATRIX_HOMESERVER_URL',
    );
    ctx.addErrorSecret(accessToken);
    if (!accessToken) throw new Error('MATRIX_ACCESS_TOKEN is missing');
    assertServiceOriginPinned(homeserverUrl, pinnedOriginUrl, 'Matrix homeserver', 'Matrix token', 'MATRIX_HOMESERVER_URL');
    const ask = (method: 'GET' | 'PUT', path: string, body?: string, stop?: AbortSignal): Promise<Response> => executePinnedServiceRequest({
      method,
      baseUrl: homeserverUrl,
      path: `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}${path}`,
      label: 'Matrix homeserver',
      service,
      headers: { authorization: `Bearer ${accessToken}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body,
      stop,
      fetchImpl: ctx.fetchImpl,
      dnsLookupFn: ctx.dnsLookupFn,
    });
    return {
      service,
      limit: MATRIX_BYTES,
      sizeOf: jsonBytes,
      onceForMs: MATRIX_ONCE_FOR_MS,
      send: async (body, id, stop) =>
        sentOf(service, await ask('PUT', `/send/m.room.message/${id}`, JSON.stringify({ msgtype: 'm.text', body, [MATRIX_ID]: id }), stop)),
      isThere: async (_body, id, since) => {
        const resp = await ask('GET', `/messages?dir=b&limit=${NEWEST}`);
        const page = MatrixPageSchema.safeParse(await readBoundedJsonStrict(resp, PAGE_BYTES, service)).data;
        if (!page) return undefined;
        return page.chunk.some(({ content }) => content?.[MATRIX_ID] === id)
          || notAmong(page.chunk.map((event) => event.origin_server_ts), page.end !== undefined, sinceThere(resp, since));
      },
    };
  }

  if (ctx.kind === 'teams') {
    const parsedUrl = assertSafePublicHttpsUrl(ctx.target);
    const { token: botToken, pinnedOriginUrl } = await resolveTieredTokenAndOrigin(
      ctx,
      'TEAMS_BOT_TOKEN',
      TEAMS_ORIGIN_SECRET_KEY,
      'TEAMS_SERVICE_URL',
    );
    ctx.addErrorSecret(botToken);
    let attachBotToken = false;
    if (botToken) {
      if (pinnedOriginUrl) {
        const pinnedParsed = assertSafePublicHttpsUrl(pinnedOriginUrl);
        attachBotToken = parsedUrl.origin === pinnedParsed.origin;
      } else {
        attachBotToken = isAllowedTeamsBotFrameworkHost(parsedUrl.hostname);
      }
    }
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(attachBotToken && botToken ? { authorization: `Bearer ${botToken}` } : {}),
    };
    return {
      service,
      limit: TEAMS_BYTES,
      sizeOf: jsonBytes,
      send: async (text, _id, stop) => sentOf(service, await ctx.post(parsedUrl.toString(), headers, JSON.stringify({ type: 'message', text }), stop)),
    };
  }

  if (ctx.kind === 'mattermost') {
    const parsed = parseMattermostTarget(ctx.target);
    if (parsed.mode === 'api') {
      const { token, pinnedOriginUrl } = await resolveTieredTokenAndOrigin(
        ctx,
        'MATTERMOST_TOKEN',
        MATTERMOST_ORIGIN_SECRET_KEY,
        'MATTERMOST_SERVER_URL',
      );
      ctx.addErrorSecret(token);
      if (!token) throw new Error('MATTERMOST_TOKEN is missing');
      assertServiceOriginPinned(parsed.baseUrl, pinnedOriginUrl, 'Mattermost server', 'Mattermost token', 'MATTERMOST_SERVER_URL');
      const ask = (method: 'GET' | 'POST', path: string, body?: string, stop?: AbortSignal): Promise<Response> => executePinnedServiceRequest({
        method,
        baseUrl: parsed.baseUrl,
        path,
        label: 'Mattermost server',
        service,
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body,
        stop,
        fetchImpl: ctx.fetchImpl,
        dnsLookupFn: ctx.dnsLookupFn,
      });
      return {
        service,
        limit: MATTERMOST_CHARS,
        send: async (message, id, stop) => sentOf(service, await ask('POST', '/api/v4/posts', JSON.stringify({
          // While Mattermost still works on a post, it makes no second one with the same number.
          channel_id: parsed.channelId, message, pending_post_id: id, props: { [MATTERMOST_ID]: id },
        }), stop)),
        isThere: async (_message, id, since) => {
          const resp = await ask('GET', `/api/v4/channels/${parsed.channelId}/posts?per_page=${NEWEST}`);
          const page = MattermostPageSchema.safeParse(await readBoundedJsonStrict(resp, PAGE_BYTES, service)).data;
          if (!page) return undefined;
          const posts = Object.values(page.posts);
          return posts.some(({ props }) => props?.[MATTERMOST_ID] === id)
            || notAmong(posts.map((post) => post.create_at), posts.length >= NEWEST, sinceThere(resp, since));
        },
      };
    }
    return {
      service,
      limit: MATTERMOST_CHARS,
      send: async (text, _id, stop) =>
        sentOf(service, await ctx.post(parsed.webhookUrl, { 'content-type': 'application/json' }, JSON.stringify({ text }), stop)),
    };
  }

  // IRC over TLS with strict CRLF injection rejection, host/port credential pinning & SSRF/DNS pinning across all resolved addresses
  const parsedIrc = parseIrcTarget(ctx.target);
  const { token: password, pinnedOriginUrl: pinnedIrcOriginUrl } = await resolveTieredTokenAndOrigin(
    ctx,
    'IRC_PASSWORD',
    IRC_ORIGIN_SECRET_KEY,
    'IRC_SERVER_URL',
  );
  ctx.addErrorSecret(password);
  if (password !== undefined) {
    assertNoIrcControlChars(password, 'password');
    if (!pinnedIrcOriginUrl) throw serverMissing('IRC password', 'IRC_SERVER_URL');
    const pinnedIrc = parsePinnedIrcServerOrigin(pinnedIrcOriginUrl);
    if (parsedIrc.host !== pinnedIrc.host || parsedIrc.port !== pinnedIrc.port) {
      throw otherServer('IRC password', pinnedIrc.canonicalOrigin, `ircs://${parsedIrc.host}:${parsedIrc.port}`);
    }
  }
  const bareIrcHost = parsedIrc.host.replace(/^\[|\]$/g, '');
  const transport = ctx.ircTransport ?? sayOnIrc;
  return {
    service,
    send: async (text, _id, stop, end) => {
      const resolved = !ctx.ircTransport || ctx.dnsLookupFn
        ? await resolveSafePublicDestination(`https://${parsedIrc.host}:${parsedIrc.port}/`, ctx.dnsLookupFn, { requireHttps: true })
        : { addresses: [bareIrcHost] as readonly string[] };
      const lines = ircLines(text, parsedIrc.channel, parsedIrc.nick);
      if (lines.length === 0) throw new Error('There is nothing to say in this message');
      let sent: IrcSent = { taken: 0 };
      for (const resolvedAddress of resolved.addresses.length > 0 ? resolved.addresses : [bareIrcHost]) {
        sent = await transport({
          host: parsedIrc.host,
          port: parsedIrc.port,
          resolvedAddress,
          channel: parsedIrc.channel,
          nick: parsedIrc.nick,
          password,
          lines: lines.map((line) => line.text),
          stops: [stop, end],
        });
        const wasNotReached = sent.noAnswer !== undefined && !sent.isEndUnknown && sent.taken === 0;
        if (!wasNotReached || stop?.aborted || end.aborted) break;
      }
      const { taken, ...how } = sent;
      return { ...how, left: lines[taken - 1]?.after };
    },
  };
}

export interface ConfigureExtendedChannelsInput {
  readonly matrixAccessToken?: string | undefined;
  readonly matrixHomeserverUrl?: string | undefined;
  readonly teamsBotToken?: string | undefined;
  readonly teamsServiceUrl?: string | undefined;
  readonly teamsWebhookSecret?: string | undefined;
  readonly mattermostToken?: string | undefined;
  readonly mattermostServerUrl?: string | undefined;
  readonly mattermostWebhookSecret?: string | undefined;
  readonly ircPassword?: string | undefined;
  readonly ircServerUrl?: string | undefined;
}

function validatePinnedServiceOrigin(rawUrl: string, label: string): string {
  const safe = assertSafeServiceBaseUrl(rawUrl, label);
  const parsed = new URL(safe);
  if (parsed.protocol === 'http:') {
    const isIpLiteral = /^[\d.]+$/.test(parsed.hostname) || parsed.hostname.includes(':');
    if (isIpLiteral && (!isRestrictedHost(parsed.hostname) || isCloudMetadataHost(parsed.hostname))) {
      throw new Error(`Refusing ${label} cleartext http:// to public host "${parsed.hostname}"; use https://`);
    }
  }
  return parsed.origin;
}

export function configureExtendedChannelCredentials(
  secretStore: ExtendedChannelSecretStorePort,
  input: ConfigureExtendedChannelsInput,
): { readonly updatedKeys: readonly string[] } {
  const updatedKeys: string[] = [];
  const checkClean = (val: string, key: string): string => {
    if (/[\r\n\0]/.test(val)) throw new Error(`${key} contains invalid control characters`);
    const trimmed = val.trim();
    if (!trimmed) throw new Error(`${key} cannot be empty`);
    return trimmed;
  };
  if (input.matrixAccessToken !== undefined) {
    secretStore.set('MATRIX_ACCESS_TOKEN', checkClean(input.matrixAccessToken, 'MATRIX_ACCESS_TOKEN'), 'daemon-needed');
    updatedKeys.push('MATRIX_ACCESS_TOKEN');
  }
  if (input.matrixHomeserverUrl !== undefined) {
    const safeOrigin = validatePinnedServiceOrigin(checkClean(input.matrixHomeserverUrl, 'MATRIX_HOMESERVER_URL'), 'Matrix homeserver');
    secretStore.set('channels.target.origin:matrix', safeOrigin, 'daemon-needed');
    updatedKeys.push('channels.target.origin:matrix');
  }
  if (input.teamsBotToken !== undefined) {
    secretStore.set('TEAMS_BOT_TOKEN', checkClean(input.teamsBotToken, 'TEAMS_BOT_TOKEN'), 'daemon-needed');
    updatedKeys.push('TEAMS_BOT_TOKEN');
  }
  if (input.teamsServiceUrl !== undefined) {
    const safeOrigin = assertSafePublicHttpsUrl(checkClean(input.teamsServiceUrl, 'TEAMS_SERVICE_URL')).origin;
    secretStore.set('channels.target.origin:teams', safeOrigin, 'daemon-needed');
    updatedKeys.push('channels.target.origin:teams');
  }
  if (input.teamsWebhookSecret !== undefined) {
    secretStore.set('TEAMS_WEBHOOK_SECRET', checkClean(input.teamsWebhookSecret, 'TEAMS_WEBHOOK_SECRET'), 'daemon-needed');
    updatedKeys.push('TEAMS_WEBHOOK_SECRET');
  }
  if (input.mattermostToken !== undefined) {
    secretStore.set('MATTERMOST_TOKEN', checkClean(input.mattermostToken, 'MATTERMOST_TOKEN'), 'daemon-needed');
    updatedKeys.push('MATTERMOST_TOKEN');
  }
  if (input.mattermostServerUrl !== undefined) {
    const safeOrigin = validatePinnedServiceOrigin(checkClean(input.mattermostServerUrl, 'MATTERMOST_SERVER_URL'), 'Mattermost server');
    secretStore.set('channels.target.origin:mattermost', safeOrigin, 'daemon-needed');
    updatedKeys.push('channels.target.origin:mattermost');
  }
  if (input.mattermostWebhookSecret !== undefined) {
    secretStore.set('MATTERMOST_WEBHOOK_SECRET', checkClean(input.mattermostWebhookSecret, 'MATTERMOST_WEBHOOK_SECRET'), 'daemon-needed');
    updatedKeys.push('MATTERMOST_WEBHOOK_SECRET');
  }
  if (input.ircPassword !== undefined) {
    const cleanPass = assertNoIrcControlChars(checkClean(input.ircPassword, 'IRC_PASSWORD'), 'password');
    secretStore.set('IRC_PASSWORD', cleanPass, 'daemon-needed');
    updatedKeys.push('IRC_PASSWORD');
  }
  if (input.ircServerUrl !== undefined) {
    const pinned = parsePinnedIrcServerOrigin(checkClean(input.ircServerUrl, 'IRC_SERVER_URL'));
    secretStore.set(IRC_ORIGIN_SECRET_KEY, pinned.canonicalOrigin, 'daemon-needed');
    updatedKeys.push(IRC_ORIGIN_SECRET_KEY);
  }
  return { updatedKeys };
}

export interface RegisterExtendedChannelRpcDeps {
  readonly assertOwnerSession: (method: string, sessionId?: string) => string | undefined;
  readonly secretStore?: ExtendedChannelSecretStorePort | undefined;
  readonly lookupSecretAsync: (key: string) => Promise<string | undefined>;
}

export function registerExtendedChannelRpcs(
  ctx: ModuleContext,
  deps: RegisterExtendedChannelRpcDeps,
): void {
  ctx.registerRpc({
    method: 'channels.extended.configure',
    riskClass: 'admin',
    description: 'Persist credentials and pinned server origins for Matrix, Teams, Mattermost, or IRC channels into the encrypted vault',
    inputSchema: z.object({
      matrixAccessToken: z.string().min(1).max(4_096).optional(),
      matrixHomeserverUrl: z.string().min(1).max(2_048).optional(),
      teamsBotToken: z.string().min(1).max(4_096).optional(),
      teamsServiceUrl: z.string().min(1).max(2_048).optional(),
      teamsWebhookSecret: z.string().min(1).max(4_096).optional(),
      mattermostToken: z.string().min(1).max(4_096).optional(),
      mattermostServerUrl: z.string().min(1).max(2_048).optional(),
      mattermostWebhookSecret: z.string().min(1).max(4_096).optional(),
      ircPassword: z.string().min(1).max(4_096).optional(),
      ircServerUrl: z.string().min(1).max(2_048).optional(),
      sessionId: z.string().trim().min(1).max(256).optional(),
    }),
    handler: async (p) => {
      deps.assertOwnerSession('channels.extended.configure', p.sessionId);
      if (!deps.secretStore) {
        throw new Error('Vault secretStore is required to persist extended channel credentials');
      }
      return configureExtendedChannelCredentials(deps.secretStore, p);
    },
  });

  ctx.registerRpc({
    method: 'channels.teams.verifyWebhook',
    riskClass: 'admin',
    description: 'Verify Microsoft Teams Authorization: HMAC webhook signature using TEAMS_WEBHOOK_SECRET',
    inputSchema: z.object({
      rawBody: z.string(),
      authorizationHeader: z.string().min(1),
    }),
    handler: async (p) => {
      deps.assertOwnerSession('channels.teams.verifyWebhook');
      const secret = await deps.lookupSecretAsync('TEAMS_WEBHOOK_SECRET');
      if (!secret) return { valid: false };
      return { valid: verifyTeamsWebhookSignature(secret, p.rawBody, p.authorizationHeader) };
    },
  });

  ctx.registerRpc({
    method: 'channels.mattermost.verifyWebhook',
    riskClass: 'admin',
    description: 'Verify Mattermost webhook HMAC-SHA256 signature or shared-secret token using MATTERMOST_WEBHOOK_SECRET',
    inputSchema: z.object({
      rawBody: z.string().optional(),
      signatureHeader: z.string().optional(),
      token: z.string().optional(),
    }),
    handler: async (p) => {
      deps.assertOwnerSession('channels.mattermost.verifyWebhook');
      const secret = await deps.lookupSecretAsync('MATTERMOST_WEBHOOK_SECRET');
      if (!secret) return { valid: false };
      return {
        valid: verifyMattermostWebhookSignature({
          secret,
          rawBody: p.rawBody,
          signatureHeader: p.signatureHeader,
          token: p.token,
        }),
      };
    },
  });
}
