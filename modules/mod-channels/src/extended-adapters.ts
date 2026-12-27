import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  assertAddresses, givenForOther, hasToLookLike, isAtServerOf, KEEPS_NO_KEYS, SignInNeededError, type ModuleContext, type SecretChanges,
} from '@goodvibes/contracts';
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
import { lookedUp, movedText, noneSaved, refusalOf, serviceName } from './refusals.ts';

export const EXTENDED_CHANNEL_KINDS = ['matrix', 'teams', 'mattermost', 'irc'] as const;
export type ExtendedChannelKind = (typeof EXTENDED_CHANNEL_KINDS)[number];

export const MATRIX_ORIGIN_SECRET_KEY = 'channels.target.origin:matrix';
export const MATTERMOST_ORIGIN_SECRET_KEY = 'channels.target.origin:mattermost';
export const TEAMS_ORIGIN_SECRET_KEY = 'channels.target.origin:teams';
export const IRC_ORIGIN_SECRET_KEY = 'channels.target.origin:irc';

/**
 * Under which names a token that goes to a server of one's own is saved, and that server. By hand the server is entered
 * under the first name, and the form of the app saves it under the last.
 */
const SAVED_AS = {
  matrix: { token: 'MATRIX_ACCESS_TOKEN', servers: ['MATRIX_HOMESERVER_URL', MATRIX_ORIGIN_SECRET_KEY] },
  teams: { token: 'TEAMS_BOT_TOKEN', servers: ['TEAMS_SERVICE_URL', TEAMS_ORIGIN_SECRET_KEY] },
  mattermost: { token: 'MATTERMOST_TOKEN', servers: ['MATTERMOST_SERVER_URL', MATTERMOST_ORIGIN_SECRET_KEY] },
  irc: { token: 'IRC_PASSWORD', servers: ['IRC_SERVER_URL', IRC_ORIGIN_SECRET_KEY] },
  ntfy: { token: 'NTFY_ACCESS_TOKEN', servers: ['NTFY_SERVER_URL'] },
} as const satisfies Readonly<Record<ExtendedChannelKind | 'ntfy', { readonly token: string; readonly servers: readonly string[] }>>;
type KindWithServer = keyof typeof SAVED_AS;
const KINDS_WITH_SERVER = Object.keys(SAVED_AS) as KindWithServer[];

export function isExtendedChannelKind(kind: string): kind is ExtendedChannelKind {
  return (EXTENDED_CHANNEL_KINDS as readonly string[]).includes(kind);
}

export interface ExtendedChannelSecretStorePort {
  get(key: string): string | undefined;
  setAll(changes: SecretChanges): void;
}

/** What is saved in GoodVibes, with what is kept elsewhere read from there. */
export interface SavedSecrets {
  readonly lookupVaultSecretAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  /** The server that a token was saved for. `serverKey` names it where it can't be read. */
  readonly savedForAsync?: ((key: string, serverKey: string) => Promise<string | undefined>) | undefined;
}

export interface ExtendedChannel extends SavedSecrets {
  readonly kind: ExtendedChannelKind;
  readonly target: string;
  readonly lookupSecretAsync: (key: string) => Promise<string | undefined>;
  readonly lookupLegacySecretAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  readonly lookupEnvSecretAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  readonly addErrorSecret: (secret: string | undefined) => void;
  readonly fetchImpl: typeof fetch;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly ircTransport?: IrcTransportFn | undefined;
  /** Sends JSON to a public address, over https only. */
  readonly post: (url: string, headers: Readonly<Record<string, string>>, body: string, stop: AbortSignal | undefined) => Promise<Response>;
}

/** With the server it was made on, or from version 12 of the rooms on a hash alone. */
const MATRIX_ROOM_ID_RE = /^!(?:[A-Za-z0-9._~+-]+:[A-Za-z0-9.-]+(?::\d{1,5})?|[\w-]{43})$/;
const MATTERMOST_CHANNEL_ID_RE = /^[a-z0-9]{16,64}$/i;
/** Everything but a space and a comma, which end a name in the commands to the server. */
const IRC_CHANNEL_RE = /^[#&][^\s,]{1,199}$/u;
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
    throw new Error(`The IRC ${label} has a line break or a control character in it.`);
  }
  return value;
}

const withoutPassword = (what: string): string => `The address of ${what} has a name or password in it. Leave them out, and enter the password beside it.`;
const notReachedFromHere = (host: string): string => `GoodVibes does not go to ${host || 'an address without a server'}: it is on this computer or in its own network.`;
const notUnencrypted = (host: string): string => `${host} is on the internet, so its address has to begin with https://.`;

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
    throw new Error('The IRC server is written as ircs:// and its name, such as ircs://irc.libera.chat. Without encryption (irc://) GoodVibes does not connect.');
  }
  let parsed: URL;
  try {
    parsed = new URL(`https://${trimmed.slice('ircs://'.length)}`);
  } catch {
    throw new Error('That is no address of an IRC server. Write it like ircs://irc.libera.chat.');
  }
  if (parsed.username || parsed.password) {
    throw new Error(withoutPassword('the IRC server'));
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new Error('Write only the server here, such as ircs://irc.libera.chat, without a channel.');
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || isRestrictedHost(host) || isCloudMetadataHost(host)) {
    throw new Error(notReachedFromHere(host));
  }
  const port = parsed.port ? Number(parsed.port) : 6697;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${parsed.port} is no port. Ports go from 1 to 65535.`);
  }
  return { host, port, canonicalOrigin: `ircs://${host}:${port}` };
}

export function parseIrcTarget(rawTarget: string): ParsedIrcTarget {
  assertNoIrcControlChars(rawTarget, 'target');
  const trimmed = rawTarget.trim();
  if (!/^ircs:\/\//i.test(trimmed)) {
    throw new Error('The IRC channel is written as ircs://, the server and the channel, such as ircs://irc.libera.chat/#mychannel. Without encryption (irc://) GoodVibes does not connect.');
  }
  let parsed: URL;
  try {
    // Parse with https:// scheme surrogate so standard URL host/port/pathname/query parsing applies consistently.
    // A # begins the name of a channel here and nothing else.
    parsed = new URL(`https://${trimmed.slice('ircs://'.length).replaceAll('#', '%23')}`);
  } catch {
    throw new Error('That is no address of an IRC channel. Write it like ircs://irc.libera.chat/#mychannel.');
  }
  if (parsed.username || parsed.password) {
    throw new Error(withoutPassword('the IRC channel'));
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || isRestrictedHost(host) || isCloudMetadataHost(host)) {
    throw new Error(notReachedFromHere(host));
  }
  const port = parsed.port ? Number(parsed.port) : 6697;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${parsed.port} is no port. Ports go from 1 to 65535.`);
  }
  let rawChannel: string;
  try {
    rawChannel = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  } catch {
    throw new Error('The name of the IRC channel can\'t be read. A % in it is written as %25.');
  }
  assertNoIrcControlChars(rawChannel, 'channel');
  const channel = rawChannel.startsWith('#') || rawChannel.startsWith('&') ? rawChannel : `#${rawChannel}`;
  if (!IRC_CHANNEL_RE.test(channel)) {
    throw new Error('Write the IRC channel behind the server, such as ircs://irc.libera.chat/#mychannel. Its name has no spaces or commas.');
  }
  const rawNick = parsed.searchParams.get('nick') ?? 'goodvibes';
  assertNoIrcControlChars(rawNick, 'nick');
  if (!IRC_NICK_RE.test(rawNick)) {
    throw new Error(`"${rawNick}" can't be a name on IRC.`);
  }
  return { host, port, channel, nick: rawNick };
}

export function parseMatrixTarget(rawTarget: string): { readonly homeserverUrl: string; readonly roomId: string } {
  const trimmed = rawTarget.trim();
  const sepIdx = trimmed.indexOf('|');
  if (sepIdx === -1) {
    throw new Error('A Matrix channel is written as the server, a | and the ID of the room, such as https://matrix.example.org|!room:matrix.example.org.');
  }
  const rawBase = trimmed.slice(0, sepIdx).trim();
  const roomId = trimmed.slice(sepIdx + 1).trim();
  if (/[\r\n\0]/.test(rawBase) || /[\r\n\0]/.test(roomId)) {
    throw new Error('The Matrix channel has a line break in it.');
  }
  const safeBase = assertSafeServiceBaseUrl(rawBase, 'the address of the Matrix homeserver');
  const parsed = new URL(safeBase);
  if (parsed.protocol === 'http:') {
    const isIpLiteral = /^[\d.]+$/.test(parsed.hostname) || parsed.hostname.includes(':');
    if (isIpLiteral && (!isRestrictedHost(parsed.hostname) || isCloudMetadataHost(parsed.hostname))) {
      throw new Error(notUnencrypted(parsed.hostname));
    }
  }
  if (!MATRIX_ROOM_ID_RE.test(roomId)) {
    throw new Error('The ID of a Matrix room begins with ! and stands in the settings of the room. It looks like !room:matrix.example.org, or in newer rooms like ! and 43 letters, digits and signs. All of it belongs here.');
  }
  return { homeserverUrl: `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}`, roomId };
}

export function parseMattermostTarget(
  rawTarget: string,
): { readonly mode: 'api'; readonly baseUrl: string; readonly channelId: string } | { readonly mode: 'webhook'; readonly webhookUrl: string } {
  const trimmed = rawTarget.trim();
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error('The Mattermost channel has a line break in it.');
  }
  const sepIdx = trimmed.indexOf('|');
  if (sepIdx !== -1) {
    const rawBase = trimmed.slice(0, sepIdx).trim();
    const channelId = trimmed.slice(sepIdx + 1).trim();
    const safeBase = assertSafeServiceBaseUrl(rawBase, 'the address of the Mattermost server');
    const parsed = new URL(safeBase);
    if (parsed.protocol === 'http:') {
      const isIpLiteral = /^[\d.]+$/.test(parsed.hostname) || parsed.hostname.includes(':');
      if (isIpLiteral && (!isRestrictedHost(parsed.hostname) || isCloudMetadataHost(parsed.hostname))) {
        throw new Error(notUnencrypted(parsed.hostname));
      }
    }
    if (!MATTERMOST_CHANNEL_ID_RE.test(channelId)) {
      throw new Error('The ID of a Mattermost channel has 16 to 64 letters and digits. It stands in the information about the channel.');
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
  if (!trimmed) throw new Error('Say which channel it is.');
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

async function firstOf(lookup: ((key: string) => Promise<string | undefined>) | undefined, keys: readonly string[]): Promise<string | undefined> {
  for (const key of keys) {
    const value = (await lookup?.(key))?.trim();
    if (value) return value;
  }
  return undefined;
}

function ircServerOf(address: string): string | undefined {
  try {
    return parsePinnedIrcServerOrigin(address).canonicalOrigin;
  } catch {
    return undefined;
  }
}

/** Without a server of one's own, a token for Teams is for Microsoft, which answers at several. */
const isAtMicrosoft = (server: string): boolean => URL.canParse(server) && isAllowedTeamsBotFrameworkHost(new URL(server).hostname);

function isSameServer(kind: KindWithServer, server: string, isFor: string): boolean {
  if (kind === 'irc') return ircServerOf(server) !== undefined && ircServerOf(server) === ircServerOf(isFor);
  return isAtServerOf(server, isFor) || (kind === 'teams' && isAtMicrosoft(server) && isAtMicrosoft(isFor));
}

interface OwnToken {
  readonly token: string | undefined;
  /** The server that is entered now. */
  readonly server: string | undefined;
  /** The one the token was entered for. Undefined where that isn't known. */
  readonly isFor?: string | undefined;
  /** Why the token isn't sent to `server`: that one was entered later, without a token for it. */
  readonly problem?: string | undefined;
}

/** `isSaved` in GoodVibes, or else set where GoodVibes was started. */
export function ownToken(kind: KindWithServer, isSaved: boolean, { token, server, isFor }: Omit<OwnToken, 'problem'>): OwnToken {
  const problem = isFor && server && !isSameServer(kind, server, isFor) ? givenForOther(SAVED_AS[kind].token, isFor, server, isSaved) : undefined;
  return { token, server, isFor, problem };
}

async function savedToken(kind: KindWithServer, { lookupVaultSecretAsync, savedForAsync }: SavedSecrets): Promise<OwnToken | undefined> {
  const { token: tokenKey, servers } = SAVED_AS[kind];
  const token = await firstOf(lookupVaultSecretAsync, [tokenKey]);
  if (!token) return undefined;
  return ownToken(kind, true, { token, server: await firstOf(lookupVaultSecretAsync, servers), isFor: await savedForAsync?.(tokenKey, servers[0]) });
}

/** Refuses what stands there as the server and can't be one, as GoodVibes up to 4.4 saved it. */
async function enteredToken(ctx: ExtendedChannel): Promise<OwnToken> {
  const own = await findToken(ctx);
  if (own.token) assertAddresses({ [SAVED_AS[ctx.kind].servers[0]]: own.server });
  return own;
}

async function findToken(ctx: ExtendedChannel): Promise<OwnToken> {
  const { kind, lookupVaultSecretAsync, lookupLegacySecretAsync, lookupEnvSecretAsync } = ctx;
  const { token: tokenKey, servers } = SAVED_AS[kind];
  if (!lookupVaultSecretAsync && !lookupLegacySecretAsync) {
    return { token: await firstOf(ctx.lookupSecretAsync, [tokenKey]), server: await firstOf(ctx.lookupSecretAsync, servers) };
  }
  const saved = await savedToken(kind, ctx);
  if (saved) return saved;
  const legacyToken = await firstOf(lookupLegacySecretAsync, [tokenKey]);
  const token = legacyToken ?? await firstOf(lookupEnvSecretAsync, [tokenKey]);
  if (!token) return { token: undefined, server: undefined };
  const server = await firstOf(lookupVaultSecretAsync, servers) ?? await firstOf(lookupLegacySecretAsync, servers);
  if (legacyToken) return { token, server };
  const serverBesideIt = await firstOf(lookupEnvSecretAsync, servers);
  return ownToken(kind, false, { token, server: server ?? serverBesideIt, isFor: serverBesideIt });
}

/** `name` is the one it is saved under. */
export const noTokenSaved = (service: string, name: string): Error => new Error(noneSaved(`token for ${service}`, name));

const serverMissing = (what: string): Error =>
  new Error(`The ${what} is only sent to its own server, and no server is saved for it. Enter the server where you entered the ${what}.`);

const otherServer = (what: string, own: string, target: string): Error =>
  new Error(`The ${what} belongs to ${own}, so it was not sent to ${target}. Change the address of this channel or the server that is saved for it.`);

function assertServiceOriginPinned(
  targetBaseUrl: string,
  configuredOriginUrl: string | undefined,
  label: string,
  what: string,
): void {
  if (!configuredOriginUrl) throw serverMissing(what);
  const safeConfigured = assertSafeServiceBaseUrl(configuredOriginUrl, `the address of the ${label}`);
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
  const address = `the address of the ${opts.label}`;
  const dest = opts.fetchImpl === fetch || opts.dnsLookupFn
    ? await lookedUp(resolveSafeServiceDestination(opts.baseUrl, address, {
        ...(opts.dnsLookupFn ? { dnsLookupFn: opts.dnsLookupFn } : {}),
        signal: opts.stop,
      }), opts.stop)
    : { url: new URL(assertSafeServiceBaseUrl(opts.baseUrl, address)), addresses: [] as readonly string[] };
  if (dest.url.protocol === 'http:') {
    const isPrivateTarget = dest.addresses.length > 0
      ? dest.addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))
      : isRestrictedHost(dest.url.hostname) && !isCloudMetadataHost(dest.url.hostname);
    if (!isPrivateTarget) {
      throw new Error(notUnencrypted(dest.url.hostname));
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
    const { token: accessToken, server, problem } = await enteredToken(ctx);
    ctx.addErrorSecret(accessToken);
    if (!accessToken) throw noTokenSaved('Matrix', SAVED_AS.matrix.token);
    if (problem !== undefined) throw new Error(problem);
    assertServiceOriginPinned(homeserverUrl, server, 'Matrix homeserver', 'Matrix token');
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
    const { token: botToken, server, isFor, problem } = await enteredToken(ctx);
    ctx.addErrorSecret(botToken);
    let attachBotToken = false;
    if (botToken) {
      if (server) {
        attachBotToken = parsedUrl.origin === assertSafePublicHttpsUrl(server).origin;
        if (attachBotToken && problem !== undefined) throw new Error(problem);
      } else {
        // One that was entered for a server of one's own doesn't go to Microsoft once that server is removed.
        attachBotToken = isAllowedTeamsBotFrameworkHost(parsedUrl.hostname) && (!isFor || isAtMicrosoft(isFor));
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
      const { token, server, problem } = await enteredToken(ctx);
      ctx.addErrorSecret(token);
      if (!token) throw noTokenSaved('Mattermost', SAVED_AS.mattermost.token);
      if (problem !== undefined) throw new Error(problem);
      assertServiceOriginPinned(parsed.baseUrl, server, 'Mattermost server', 'Mattermost token');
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
  const { token: password, server, problem } = await enteredToken(ctx);
  ctx.addErrorSecret(password);
  if (password !== undefined) {
    assertNoIrcControlChars(password, 'password');
    if (!server) throw serverMissing('IRC password');
    if (problem !== undefined) throw new Error(problem);
    const pinnedIrc = parsePinnedIrcServerOrigin(server);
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
        ? await lookedUp(resolveSafePublicDestination(`https://${parsedIrc.host}:${parsedIrc.port}/`, ctx.dnsLookupFn, { requireHttps: true, signal: stop }), stop)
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
  readonly ntfyAccessToken?: string | undefined;
  readonly ntfyServerUrl?: string | undefined;
  readonly whatsappAccessToken?: string | undefined;
  readonly whatsappAppSecret?: string | undefined;
  readonly whatsappVerifyToken?: string | undefined;
}

/** `addressKey` is the name it has when it is entered by hand. */
function assertWebAddress(typed: string, addressKey: string): void {
  if (!/^https?:/i.test(typed) || !URL.canParse(typed)) throw new SignInNeededError(hasToLookLike(addressKey));
}

function validatePinnedServiceOrigin(rawUrl: string, label: string, addressKey: string): string {
  assertWebAddress(rawUrl, addressKey);
  const safe = assertSafeServiceBaseUrl(rawUrl, `the address of the ${label}`);
  const parsed = new URL(safe);
  if (parsed.protocol === 'http:') {
    const isIpLiteral = /^[\d.]+$/.test(parsed.hostname) || parsed.hostname.includes(':');
    if (isIpLiteral && (!isRestrictedHost(parsed.hostname) || isCloudMetadataHost(parsed.hostname))) {
      throw new Error(notUnencrypted(parsed.hostname));
    }
  }
  return parsed.origin;
}

export function configureExtendedChannelCredentials(
  secretStore: ExtendedChannelSecretStorePort,
  input: ConfigureExtendedChannelsInput,
): { readonly updatedKeys: readonly string[] } {
  const toSave = new Map<string, string>();
  const take = (key: string, what: string, typed: string | undefined, read: (clean: string) => string = (clean) => clean): void => {
    if (typed === undefined) return;
    if (/[\r\n\0]/.test(typed)) throw new Error(`The ${what} has a line break in it.`);
    const clean = typed.trim();
    if (!clean) throw new Error(`The ${what} is empty.`);
    toSave.set(key, read(clean));
  };
  take('MATRIX_ACCESS_TOKEN', 'token for Matrix', input.matrixAccessToken);
  take(MATRIX_ORIGIN_SECRET_KEY, 'Matrix server', input.matrixHomeserverUrl, (url) => validatePinnedServiceOrigin(url, 'Matrix homeserver', 'MATRIX_HOMESERVER_URL'));
  take('TEAMS_BOT_TOKEN', 'token for Teams', input.teamsBotToken);
  take(TEAMS_ORIGIN_SECRET_KEY, 'Teams server', input.teamsServiceUrl, (url) => {
    assertWebAddress(url, 'TEAMS_SERVICE_URL');
    return assertSafePublicHttpsUrl(url).origin;
  });
  take('TEAMS_WEBHOOK_SECRET', 'secret for Teams', input.teamsWebhookSecret);
  take('MATTERMOST_TOKEN', 'token for Mattermost', input.mattermostToken);
  take(MATTERMOST_ORIGIN_SECRET_KEY, 'Mattermost server', input.mattermostServerUrl, (url) => validatePinnedServiceOrigin(url, 'Mattermost server', 'MATTERMOST_SERVER_URL'));
  take('MATTERMOST_WEBHOOK_SECRET', 'secret for Mattermost', input.mattermostWebhookSecret);
  take('IRC_PASSWORD', 'password for IRC', input.ircPassword, (password) => assertNoIrcControlChars(password, 'password'));
  take(IRC_ORIGIN_SECRET_KEY, 'IRC server', input.ircServerUrl, (url) => parsePinnedIrcServerOrigin(url).canonicalOrigin);
  take('NTFY_ACCESS_TOKEN', 'token for ntfy', input.ntfyAccessToken);
  take('NTFY_SERVER_URL', 'ntfy server', input.ntfyServerUrl, (url) => validatePinnedServiceOrigin(url, 'ntfy server', 'NTFY_SERVER_URL'));
  take('WHATSAPP_ACCESS_TOKEN', 'token for WhatsApp', input.whatsappAccessToken);
  take('WHATSAPP_APP_SECRET', 'app secret for WhatsApp', input.whatsappAppSecret);
  take('WHATSAPP_VERIFY_TOKEN', 'verify token for WhatsApp', input.whatsappVerifyToken);
  // One that was entered by hand would go on counting instead of the new one.
  const former = KINDS_WITH_SERVER.flatMap((kind) => {
    const { servers } = SAVED_AS[kind];
    return servers.slice(0, -1).filter(() => toSave.has(servers.at(-1)!)).map((key) => [key, null] as const);
  });
  // All at once, so that a new token never stands beside the former server.
  secretStore.setAll(Object.fromEntries([...former, ...toSave]));
  return { updatedKeys: [...toSave.keys()] };
}

export interface RegisterExtendedChannelRpcDeps {
  readonly savedSecrets?: (() => SavedSecrets) | undefined;
  readonly assertOwnerSession: (sessionId?: string) => string | undefined;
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
    description: 'Save the sign-in and the server for Matrix, Teams, Mattermost, IRC or ntfy, or the keys for WhatsApp',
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
      ntfyAccessToken: z.string().min(1).max(4_096).optional(),
      ntfyServerUrl: z.string().min(1).max(2_048).optional(),
      whatsappAccessToken: z.string().min(1).max(4_096).optional(),
      whatsappAppSecret: z.string().min(1).max(4_096).optional(),
      whatsappVerifyToken: z.string().min(1).max(4_096).optional(),
      sessionId: z.string().trim().min(1).max(256).optional(),
    }),
    handler: async (p) => {
      deps.assertOwnerSession(p.sessionId);
      if (!deps.secretStore) {
        throw new Error(KEEPS_NO_KEYS);
      }
      const { updatedKeys } = configureExtendedChannelCredentials(deps.secretStore, p);
      const changed = KINDS_WITH_SERVER.filter((kind) => [SAVED_AS[kind].token, ...SAVED_AS[kind].servers].some((key) => updatedKeys.includes(key)));
      const problems = await Promise.all(changed.map(async (kind) => {
        // It is saved. What can't be read now is said when a message is sent.
        const saved = await savedToken(kind, deps.savedSecrets?.() ?? {}).catch(() => undefined);
        return saved?.problem ?? [];
      }));
      return { updatedKeys, problems: problems.flat() };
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
      deps.assertOwnerSession();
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
      deps.assertOwnerSession();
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
