import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import * as tls from 'node:tls';
import { z } from 'zod';
import type { ModuleContext } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafePublicHttpsUrl,
  assertSafeServiceBaseUrl,
  isCloudMetadataHost,
  isRestrictedHost,
  pinnedHttpRequestAnyAddress,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';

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

export interface IrcSendFrameInput {
  readonly host: string;
  readonly port: number;
  readonly resolvedAddress: string;
  readonly channel: string;
  readonly nick: string;
  readonly password?: string | undefined;
  readonly frames: readonly string[];
  readonly timeoutMs: number;
}

export type IrcTransportFn = (input: IrcSendFrameInput) => Promise<ExtendedSendResult>;

export interface ExtendedSendContext {
  readonly kind: ExtendedChannelKind;
  readonly target: string;
  readonly text: string;
  readonly lookupSecretAsync: (key: string) => Promise<string | undefined>;
  readonly lookupVaultSecretAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  readonly lookupLegacySecretAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  readonly lookupEnvSecretAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  readonly addErrorSecret: (secret: string | undefined) => void;
  readonly fetchImpl: typeof fetch;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly ircTransport?: IrcTransportFn | undefined;
}

export interface ExtendedSendResult {
  readonly delivered: boolean;
  readonly error?: string | undefined;
  readonly protocolRejected?: boolean | undefined;
}

const MATRIX_ROOM_ID_RE = /^![A-Za-z0-9._~+-]+:[A-Za-z0-9.-]+(?::\d{1,5})?$/;
const MATTERMOST_CHANNEL_ID_RE = /^[a-z0-9]{16,64}$/i;
const IRC_CHANNEL_RE = /^[#&][A-Za-z0-9._-]{1,128}$/;
const IRC_NICK_RE = /^[A-Za-z_][A-Za-z0-9_[\]\\`^{}|-]{0,31}$/;
const IRC_CONTROL_RE = /[\r\n\0\x01-\x1f\x7f]/;
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const MAX_IRC_MESSAGE_BYTES = 400;

function assertNoIrcControlChars(value: string, label: string): string {
  if (IRC_CONTROL_RE.test(value)) {
    throw new Error(`IRC ${label} contains forbidden CRLF or control characters`);
  }
  return value;
}

function truncateUtf8ByBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let bytes = 0;
  let endIdx = 0;
  for (const cp of text) {
    const cpBytes = Buffer.byteLength(cp, 'utf8');
    if (bytes + cpBytes > maxBytes) break;
    bytes += cpBytes;
    endIdx += cp.length;
  }
  return text.slice(0, endIdx);
}

/**
 * Format a single IRC PRIVMSG protocol frame while failing closed on any CRLF/NUL/control injection
 * and truncating at a valid UTF-8 codepoint boundary within 400 bytes.
 */
export function formatIrcPrivmsgFrame(channel: string, message: string): string {
  const cleanChannel = assertNoIrcControlChars(channel.trim(), 'channel');
  if (!IRC_CHANNEL_RE.test(cleanChannel)) {
    throw new Error(`Invalid IRC channel name: expected #channel or &channel`);
  }
  assertNoIrcControlChars(message, 'message');
  if (message.trim().length === 0) {
    throw new Error('IRC message cannot be empty');
  }
  const bounded = truncateUtf8ByBytes(message, MAX_IRC_MESSAGE_BYTES);
  return `PRIVMSG ${cleanChannel} :${bounded}\r\n`;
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
  extraSecrets?: readonly string[],
): string {
  const trimmed = rawTarget.trim();
  if (!trimmed) throw new Error('Channel target cannot be empty');
  try {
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
  } catch (err) {
    throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), extraSecrets));
  }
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

const MAX_IRC_RX_BUFFER_BYTES = 64 * 1024;

export async function defaultIrcTlsTransport(
  input: IrcSendFrameInput,
  tlsOpts?: { readonly ca?: string | Buffer | undefined },
): Promise<ExtendedSendResult> {
  const registrationFrames: string[] = [];
  const postWelcomeFrames: string[] = [];
  for (const frame of input.frames) {
    if (/^(?:PASS|NICK|USER)\s/i.test(frame)) {
      registrationFrames.push(frame);
    } else {
      postWelcomeFrames.push(frame);
    }
  }

  return new Promise<ExtendedSendResult>((resolve) => {
    let settled = false;
    let welcomed = false;
    let sentPostWelcome = false;
    let rxBuffer = '';
    const finish = (res: ExtendedSendResult): void => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    const bareHost = input.host.replace(/^\[|\]$/g, '');
    const bareResolvedAddress = input.resolvedAddress.replace(/^\[|\]$/g, '');
    const socket = tls.connect({
      host: bareResolvedAddress,
      port: input.port,
      ...(isIP(bareHost) === 0 ? { servername: bareHost } : {}),
      ...(tlsOpts?.ca !== undefined ? { ca: tlsOpts.ca } : {}),
      rejectUnauthorized: true,
      timeout: input.timeoutMs,
    }, () => {
      for (const frame of registrationFrames) {
        socket.write(frame, 'utf8');
      }
    });

    const handleLine = (rawLine: string): void => {
      const line = rawLine.replace(/\r$/, '');
      if (!line) return;
      const pingMatch = /^PING\s+:?(.+)$/i.exec(line);
      if (pingMatch) {
        const token = pingMatch[1]!.replace(/[\r\n\0]/g, '');
        socket.write(`PONG :${token}\r\n`, 'utf8');
        return;
      }
      if (/^ERROR\b/i.test(line)) {
        if (!sentPostWelcome) {
          socket.destroy();
          finish({ delivered: false, protocolRejected: true, error: `IRC server error: ${line.slice(5).trim() || 'rejected'}` });
        }
        return;
      }
      const numMatch = /^(?::[^\s]+\s+)?(\d{3})\b(.*)$/.exec(line);
      if (!numMatch) return;
      const code = numMatch[1]!;
      const detail = numMatch[2]!.trim();
      if (code === '001' && !welcomed) {
        welcomed = true;
        sentPostWelcome = true;
        for (const frame of postWelcomeFrames) {
          socket.write(frame, 'utf8');
        }
        socket.end();
        return;
      }
      if (code.startsWith('4') || code.startsWith('5')) {
        socket.destroy();
        finish({
          delivered: false,
          protocolRejected: true,
          error: `IRC server rejected delivery (${code}${detail ? `: ${detail}` : ''})`,
        });
      }
    };

    socket.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      rxBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (Buffer.byteLength(rxBuffer, 'utf8') > MAX_IRC_RX_BUFFER_BYTES) {
        socket.destroy();
        finish({ delivered: false, protocolRejected: true, error: 'IRC server response exceeded buffer limit' });
        return;
      }
      let nlIdx = rxBuffer.indexOf('\n');
      while (nlIdx !== -1 && !settled) {
        const line = rxBuffer.slice(0, nlIdx);
        rxBuffer = rxBuffer.slice(nlIdx + 1);
        handleLine(line);
        nlIdx = rxBuffer.indexOf('\n');
      }
    });

    socket.on('end', () => {
      if (rxBuffer.length > 0 && !settled) {
        handleLine(rxBuffer);
        rxBuffer = '';
      }
      if (!settled) {
        if (welcomed && sentPostWelcome) {
          finish({ delivered: true });
        } else {
          finish({ delivered: false, error: 'IRC server closed connection before 001 welcome completed' });
        }
      }
    });

    socket.on('close', () => {
      if (!settled) {
        if (welcomed && sentPostWelcome) {
          finish({ delivered: true });
        } else {
          finish({ delivered: false, error: 'IRC TLS connection closed before delivery completed' });
        }
      }
    });

    socket.on('timeout', () => {
      socket.destroy();
      finish({ delivered: false, error: 'IRC TLS connection timed out' });
    });

    socket.on('error', (err) => {
      socket.destroy();
      finish({ delivered: false, error: err.message });
    });
  });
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
  ctx: ExtendedSendContext,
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

function assertServiceOriginPinned(
  targetBaseUrl: string,
  configuredOriginUrl: string | undefined,
  label: string,
  configHint: string,
): void {
  if (!configuredOriginUrl) {
    throw new Error(
      `Refusing to send ${label} token to unpinned origin: configure ${configHint} first`,
    );
  }
  const safeConfigured = assertSafeServiceBaseUrl(configuredOriginUrl, `${label} pinned origin`);
  const configuredParsed = new URL(safeConfigured);
  const targetParsed = new URL(targetBaseUrl);
  if (targetParsed.origin !== configuredParsed.origin) {
    throw new Error(
      `Refusing to send ${label} token to mismatched origin "${targetParsed.origin}" (pinned origin is "${configuredParsed.origin}")`,
    );
  }
}

async function executePinnedServiceRequest(opts: {
  readonly method: 'POST' | 'PUT';
  readonly baseUrl: string;
  readonly path: string;
  readonly label: string;
  readonly headers: Record<string, string>;
  readonly body: string;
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
  const signal = AbortSignal.timeout(15_000);
  const resp = opts.fetchImpl === fetch && dest.addresses.length > 0
    ? await pinnedHttpRequestAnyAddress(fullUrl, dest.addresses, {
        method: opts.method,
        headers: opts.headers,
        body: opts.body,
        signal,
      })
    : await opts.fetchImpl(fullUrl.toString(), {
        method: opts.method,
        redirect: 'error',
        headers: opts.headers,
        body: opts.body,
        signal,
      });
  if (resp.status >= 300 && resp.status < 400) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`${opts.label} redirect rejected (HTTP ${resp.status})`);
  }
  return resp;
}

export async function sendExtendedChannelMessage(ctx: ExtendedSendContext): Promise<ExtendedSendResult> {
  if (ctx.kind === 'matrix') {
    const { homeserverUrl, roomId } = parseMatrixTarget(ctx.target);
    const { token: accessToken, pinnedOriginUrl } = await resolveTieredTokenAndOrigin(
      ctx,
      'MATRIX_ACCESS_TOKEN',
      MATRIX_ORIGIN_SECRET_KEY,
      'MATRIX_HOMESERVER_URL',
    );
    ctx.addErrorSecret(accessToken);
    if (!accessToken) throw new Error('MATRIX_ACCESS_TOKEN is not configured');
    assertServiceOriginPinned(
      homeserverUrl,
      pinnedOriginUrl,
      'Matrix homeserver',
      'MATRIX_HOMESERVER_URL or channels.extended.configure({ matrixHomeserverUrl })',
    );
    const txnId = `gv_${randomUUID().replace(/-/g, '')}`;
    const resp = await executePinnedServiceRequest({
      method: 'PUT',
      baseUrl: homeserverUrl,
      path: `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${encodeURIComponent(txnId)}`,
      label: 'Matrix homeserver',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ msgtype: 'm.text', body: ctx.text }),
      fetchImpl: ctx.fetchImpl,
      dnsLookupFn: ctx.dnsLookupFn,
    });
    await resp.body?.cancel().catch(() => {});
    return resp.ok ? { delivered: true } : { delivered: false, error: `Matrix API HTTP ${resp.status}` };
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
    const dest = ctx.fetchImpl === fetch || ctx.dnsLookupFn
      ? await resolveSafePublicDestination(parsedUrl.toString(), ctx.dnsLookupFn, { requireHttps: true })
      : { url: parsedUrl, addresses: [] as readonly string[] };
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(attachBotToken && botToken ? { authorization: `Bearer ${botToken}` } : {}),
    };
    const body = JSON.stringify({ type: 'message', text: ctx.text });
    const signal = AbortSignal.timeout(15_000);
    const resp = ctx.fetchImpl === fetch && dest.addresses.length > 0
      ? await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
          method: 'POST',
          headers,
          body,
          signal,
        })
      : await ctx.fetchImpl(dest.url.toString(), {
          method: 'POST',
          redirect: 'error',
          headers,
          body,
          signal,
        });
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`Teams redirect rejected (HTTP ${resp.status})`);
    }
    await resp.body?.cancel().catch(() => {});
    return resp.ok ? { delivered: true } : { delivered: false, error: `Teams API HTTP ${resp.status}` };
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
      if (!token) throw new Error('MATTERMOST_TOKEN is not configured');
      assertServiceOriginPinned(
        parsed.baseUrl,
        pinnedOriginUrl,
        'Mattermost server',
        'MATTERMOST_SERVER_URL or channels.extended.configure({ mattermostServerUrl })',
      );
      const resp = await executePinnedServiceRequest({
        method: 'POST',
        baseUrl: parsed.baseUrl,
        path: '/api/v4/posts',
        label: 'Mattermost server',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ channel_id: parsed.channelId, message: ctx.text }),
        fetchImpl: ctx.fetchImpl,
        dnsLookupFn: ctx.dnsLookupFn,
      });
      await resp.body?.cancel().catch(() => {});
      return resp.ok ? { delivered: true } : { delivered: false, error: `Mattermost API HTTP ${resp.status}` };
    }
    const parsedUrl = assertSafePublicHttpsUrl(parsed.webhookUrl);
    const dest = ctx.fetchImpl === fetch || ctx.dnsLookupFn
      ? await resolveSafePublicDestination(parsedUrl.toString(), ctx.dnsLookupFn, { requireHttps: true })
      : { url: parsedUrl, addresses: [] as readonly string[] };
    const signal = AbortSignal.timeout(15_000);
    const resp = ctx.fetchImpl === fetch && dest.addresses.length > 0
      ? await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: ctx.text }),
          signal,
        })
      : await ctx.fetchImpl(dest.url.toString(), {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: ctx.text }),
          signal,
        });
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`Mattermost webhook redirect rejected (HTTP ${resp.status})`);
    }
    await resp.body?.cancel().catch(() => {});
    return resp.ok ? { delivered: true } : { delivered: false, error: `Mattermost webhook HTTP ${resp.status}` };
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
    if (!pinnedIrcOriginUrl) {
      throw new Error(
        'Refusing to send IRC_PASSWORD to unpinned IRC server: configure IRC_SERVER_URL or channels.extended.configure({ ircServerUrl }) first',
      );
    }
    const pinnedIrc = parsePinnedIrcServerOrigin(pinnedIrcOriginUrl);
    if (parsedIrc.host !== pinnedIrc.host || parsedIrc.port !== pinnedIrc.port) {
      throw new Error(
        `Refusing to send IRC_PASSWORD to mismatched IRC server "ircs://${parsedIrc.host}:${parsedIrc.port}" (pinned server is "${pinnedIrc.canonicalOrigin}")`,
      );
    }
  }
  const privmsgFrame = formatIrcPrivmsgFrame(parsedIrc.channel, ctx.text);
  const frames: string[] = [];
  if (password) frames.push(`PASS ${password}\r\n`);
  frames.push(`NICK ${parsedIrc.nick}\r\n`);
  frames.push(`USER ${parsedIrc.nick} 0 * :GoodVibes\r\n`);
  frames.push(`JOIN ${parsedIrc.channel}\r\n`);
  frames.push(privmsgFrame);
  frames.push('QUIT :done\r\n');

  const bareIrcHost = parsedIrc.host.replace(/^\[|\]$/g, '');
  const resolved = !ctx.ircTransport || ctx.dnsLookupFn
    ? await resolveSafePublicDestination(`https://${parsedIrc.host}:${parsedIrc.port}/`, ctx.dnsLookupFn, { requireHttps: true })
    : { url: new URL(`https://${parsedIrc.host}:${parsedIrc.port}/`), addresses: [bareIrcHost] as readonly string[] };
  const addresses = resolved.addresses.length > 0 ? resolved.addresses : [bareIrcHost];
  const transport = ctx.ircTransport ?? defaultIrcTlsTransport;
  let lastResult: ExtendedSendResult = { delivered: false, error: 'IRC TLS connection failed' };
  for (const resolvedAddress of addresses) {
    const res = await transport({
      host: parsedIrc.host,
      port: parsedIrc.port,
      resolvedAddress,
      channel: parsedIrc.channel,
      nick: parsedIrc.nick,
      ...(password ? { password } : {}),
      frames,
      timeoutMs: 15_000,
    });
    if (res.delivered || res.protocolRejected) {
      return { delivered: res.delivered, ...(res.error !== undefined ? { error: res.error } : {}) };
    }
    lastResult = res;
  }
  return { delivered: false, ...(lastResult.error !== undefined ? { error: lastResult.error } : {}) };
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

export interface ExtendedConfigExposureGuardDeps {
  readonly isSessionExposed?: ((sessionId: string) => boolean) | undefined;
  readonly hasAnyExposedSession?: (() => boolean) | undefined;
  readonly exposure?: { isExposed(sessionId: string): boolean; hasAnyExposed?: (() => boolean) | undefined } | undefined;
  readonly isVerifiedSession: (sessionId: string) => boolean;
}

export function createExtendedConfigExposureGuard(
  deps: ExtendedConfigExposureGuardDeps,
): (method: string, effectiveSessionId?: string) => void {
  return (method: string, effectiveSessionId?: string): void => {
    const normalized = effectiveSessionId?.trim() ?? '';
    const checkSessionExposed = (sid: string): boolean =>
      Boolean(deps.isSessionExposed?.(sid) || (sid ? deps.exposure?.isExposed(sid) : false));
    const checkAnyExposed = (): boolean =>
      Boolean(deps.hasAnyExposedSession?.() || deps.exposure?.hasAnyExposed?.());
    if (normalized) {
      if (checkSessionExposed(normalized)) {
        throw new Error(
          `Refused ${method}: session "${normalized}" has untrusted external exposure and cannot reconfigure channel credentials or origins.`,
        );
      }
      if (checkAnyExposed() && !deps.isVerifiedSession(normalized)) {
        throw new Error(
          `Refused ${method}: unverified sessionId "${normalized}" cannot bypass active untrusted exposure.`,
        );
      }
    } else if (deps.isSessionExposed?.('') || checkAnyExposed()) {
      throw new Error(
        `Refused ${method}: unattributed call while a session has untrusted external exposure; supply a verified clean sessionId.`,
      );
    }
  };
}

export interface RegisterExtendedChannelRpcDeps {
  readonly assertOwnerSession: (method: string, sessionId?: string) => string | undefined;
  readonly assertNotExposed?: ((method: string, sessionId?: string) => void) | undefined;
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
      const sid = deps.assertOwnerSession('channels.extended.configure', p.sessionId);
      deps.assertNotExposed?.('channels.extended.configure', sid);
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
