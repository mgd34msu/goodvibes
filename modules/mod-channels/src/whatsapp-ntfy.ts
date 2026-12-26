import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  assertSafePublicHttpUrl,
  assertSafePublicHttpsUrl,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafePublicDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { unrefTimer } from '@goodvibes/contracts';
import { movedText, refusalOf } from './refusals.ts';

const MAX_NTFY_LINE_BUFFER_CHARS = 256 * 1024;
const UNRESOLVED_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;

function isUnresolvedSecretValue(value: string): boolean {
  return /[\r\n\0]/.test(value) || UNRESOLVED_SECRET_REF_RE.test(value);
}

export const NTFY_SELF_TAG = 'goodvibes-outbound';
export const WHATSAPP_WEBHOOK_MAX_AGE_MS = 5 * 60_000;
export const WHATSAPP_WEBHOOK_MAX_FUTURE_SKEW_MS = 5 * 60_000;
const NTFY_RECONNECT_MAX_MS = 60_000;

class NtfyFatalAuthError extends Error {
  readonly fatalAuth = true;
  constructor(message: string) {
    super(message);
    this.name = 'NtfyFatalAuthError';
  }
}

export interface WhatsAppInboundMessage {
  readonly id: string;
  readonly from: string;
  readonly phoneNumberId?: string | undefined;
  readonly senderName?: string | undefined;
  readonly text: string;
  readonly timestampMs: number;
  readonly timestampValid?: boolean | undefined;
}

/**
 * Verify Meta/WhatsApp Cloud API webhook `X-Hub-Signature-256` (`sha256=<hex>`) in constant time.
 */
export function verifyWhatsAppWebhookSignature(appSecret: string, rawBody: string, signatureHeader: string): boolean {
  const secret = appSecret.trim();
  if (!secret || isUnresolvedSecretValue(secret)) return false;
  const signature = signatureHeader.trim();
  if (!signature.startsWith('sha256=')) return false;
  const expected = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function verifyWhatsAppChallenge(params: {
  readonly mode?: string | undefined;
  readonly token?: string | undefined;
  readonly challenge?: string | undefined;
  readonly expectedVerifyToken: string;
}): string | null {
  const expected = params.expectedVerifyToken.trim();
  if (!expected || isUnresolvedSecretValue(expected)) return null;
  const token = params.token?.trim();
  if (params.mode !== 'subscribe' || !token || !params.challenge) return null;
  const a = createHash('sha256').update(token, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  if (!timingSafeEqual(a, b)) return null;
  return params.challenge;
}

export function parseWhatsAppWebhookMessages(payload: unknown): WhatsAppInboundMessage[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
  const entries = (payload as { entry?: unknown[] }).entry;
  if (!Array.isArray(entries)) return [];
  const out: WhatsAppInboundMessage[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const changes = (entry as { changes?: unknown[] }).changes;
    if (!Array.isArray(changes)) continue;
    for (const ch of changes) {
      if (!ch || typeof ch !== 'object' || Array.isArray(ch)) continue;
      const value = (ch as {
        value?: {
          metadata?: { phone_number_id?: unknown } | null;
          contacts?: unknown;
          messages?: unknown;
        } | null;
      }).value;
      if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.messages)) continue;
      const phoneNumberId = value.metadata && typeof value.metadata === 'object' && typeof value.metadata.phone_number_id === 'string'
        ? value.metadata.phone_number_id.trim() || undefined
        : undefined;
      const contactMap = new Map<string, string>();
      if (Array.isArray(value.contacts)) {
        for (const c of value.contacts) {
          if (!c || typeof c !== 'object' || Array.isArray(c)) continue;
          const contact = c as { wa_id?: unknown; profile?: { name?: unknown } | null };
          if (
            typeof contact.wa_id === 'string'
            && contact.wa_id
            && contact.profile
            && typeof contact.profile === 'object'
            && typeof contact.profile.name === 'string'
            && contact.profile.name
          ) {
            contactMap.set(contact.wa_id, contact.profile.name);
          }
        }
      }
      for (const mRaw of value.messages) {
        if (!mRaw || typeof mRaw !== 'object' || Array.isArray(mRaw)) continue;
        const m = mRaw as { id?: unknown; from?: unknown; timestamp?: unknown; type?: unknown; text?: { body?: unknown } | null };
        if (
          m.type !== 'text'
          || typeof m.id !== 'string' || !m.id
          || typeof m.from !== 'string' || !m.from
          || !m.text || typeof m.text !== 'object'
          || typeof m.text.body !== 'string' || !m.text.body
        ) continue;
        const name = contactMap.get(m.from);
        // Fail closed when timestamp is omitted or malformed: replay protection requires an explicit valid timestamp.
        const parsedSec = typeof m.timestamp === 'string' && /^\d{1,12}$/.test(m.timestamp.trim())
          ? Number.parseInt(m.timestamp.trim(), 10)
          : Number.NaN;
        const validExplicitTimestamp = Number.isFinite(parsedSec) && parsedSec > 0;
        const timestampMs = validExplicitTimestamp ? parsedSec * 1000 : Number.NaN;
        out.push({
          id: m.id,
          from: m.from,
          ...(phoneNumberId ? { phoneNumberId } : {}),
          ...(name ? { senderName: name } : {}),
          text: m.text.body,
          timestampMs,
          timestampValid: validExplicitTimestamp,
        });
      }
    }
  }
  return out;
}

/**
 * Normalize a WhatsApp phone number to canonical digits (stripping leading `+`,
 * whitespace, hyphens, and parentheses) so inbound webhook matching, profile
 * registration, and outbound Cloud API sends agree on phone formatting.
 */
export function normalizeWhatsAppPhone(raw: string): string {
  return raw.trim().replace(/^\+/, '').replace(/[\s()-]+/g, '');
}

export async function sendWhatsAppMessage(params: {
  readonly phoneNumberId: string;
  readonly to: string;
  readonly text: string;
  readonly accessToken: string;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
}): Promise<{ readonly delivered: boolean; readonly messageId?: string | undefined; readonly error?: string | undefined }> {
  const accessToken = params.accessToken.trim();
  if (!accessToken || isUnresolvedSecretValue(accessToken)) {
    throw new Error('WhatsApp accessToken is missing, malformed, or contains an unresolved secret reference');
  }
  const fetchImpl = params.fetchImpl ?? fetch;
  const phoneId = params.phoneNumberId.trim();
  if (!/^\d{1,32}$/.test(phoneId)) {
    throw new Error('Invalid WhatsApp phoneNumberId: expected 1-32 numeric digits');
  }
  const recipient = params.to.trim();
  const normalizedRecipient = normalizeWhatsAppPhone(recipient);
  if (!recipient || recipient === '*' || !/^\d{5,20}$/.test(normalizedRecipient)) {
    throw new Error('Invalid WhatsApp recipient target: wildcard "*" is inbound-only; expected a numeric phone number');
  }
  const canonicalTo = recipient.startsWith('+') ? `+${normalizedRecipient}` : normalizedRecipient;
  const url = `https://graph.facebook.com/v20.0/${phoneId}/messages`;
  const headers = {
    authorization: `Bearer ${accessToken}`,
    'content-type': 'application/json',
  };
  const body = JSON.stringify({
    messaging_product: 'whatsapp',
    to: canonicalTo,
    type: 'text',
    text: { body: params.text },
  });
  const signal = AbortSignal.timeout(15_000);
  let resp: Response;
  if (fetchImpl === fetch) {
    const dest = await resolveSafePublicDestination(url, params.dnsLookupFn, { requireHttps: true });
    resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, { method: 'POST', headers, body, signal });
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(movedText('WhatsApp', resp.status));
    }
  } else {
    resp = await fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      headers,
      body,
      signal,
    });
  }
  if (!resp.ok) return { delivered: false, error: (await refusalOf('WhatsApp', resp)).text };
  const rawData = await readBoundedJsonStrict(resp, 64 * 1024, 'WhatsApp send');
  const data = (rawData && typeof rawData === 'object' && !Array.isArray(rawData))
    ? (rawData as { messages?: unknown })
    : {};
  const firstMsg = Array.isArray(data.messages) ? data.messages[0] : undefined;
  const messageId = (firstMsg && typeof firstMsg === 'object' && typeof (firstMsg as { id?: unknown }).id === 'string')
    ? (firstMsg as { id: string }).id
    : undefined;
  return { delivered: true, ...(messageId ? { messageId } : {}) };
}

export interface NtfyInboundEvent {
  readonly id: string;
  readonly topic: string;
  readonly title?: string | undefined;
  readonly message: string;
  readonly tags: readonly string[];
  readonly timeMs: number;
}

export async function publishNtfy(params: {
  readonly topicUrl: string;
  readonly message: string;
  readonly title?: string | undefined;
  readonly priority?: number | undefined;
  readonly accessToken?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
}): Promise<{ readonly delivered: boolean; readonly error?: string | undefined }> {
  const accessToken = params.accessToken?.trim();
  if (accessToken && isUnresolvedSecretValue(accessToken)) {
    throw new Error('ntfy accessToken is malformed or contains an unresolved secret reference');
  }
  const fetchImpl = params.fetchImpl ?? fetch;
  // Always enforce synchronous SSRF validation even with injected fetchImpl; add DNS check when live or dnsLookupFn supplied
  // Require https: whenever Bearer accessToken is supplied so credentials never traverse cleartext HTTP.
  const requireHttps = Boolean(accessToken);
  const parsed = requireHttps ? assertSafePublicHttpsUrl(params.topicUrl) : assertSafePublicHttpUrl(params.topicUrl);
  const dest = fetchImpl === fetch || params.dnsLookupFn
    ? await resolveSafePublicDestination(parsed.toString(), params.dnsLookupFn, { requireHttps })
    : { url: parsed, addresses: [] as readonly string[] };
  const headers: Record<string, string> = {
    'content-type': 'text/plain; charset=utf-8',
    'x-tags': NTFY_SELF_TAG,
  };
  if (params.title) headers['x-title'] = params.title.replace(/[\r\n]/g, ' ');
  if (params.priority !== undefined) headers['x-priority'] = String(Math.max(1, Math.min(5, Math.round(params.priority))));
  if (accessToken) headers['authorization'] = `Bearer ${accessToken}`;
  const signal = AbortSignal.timeout(15_000);
  let resp: Response;
  if (fetchImpl === fetch && dest.addresses.length > 0) {
    resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
      method: 'POST',
      headers,
      body: params.message,
      signal,
    });
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(movedText('ntfy', resp.status));
    }
  } else {
    resp = await fetchImpl(dest.url.toString(), {
      method: 'POST',
      redirect: 'error',
      headers,
      body: params.message,
      signal,
    });
  }
  if (!resp.ok) return { delivered: false, error: (await refusalOf('ntfy', resp)).text };
  await resp.body?.cancel().catch(() => {});
  return { delivered: true };
}

/**
 * Parse a single ntfy NDJSON line, skipping keepalive/open frames and self-echoed outbound messages.
 */
export function parseNtfyNdjsonLine(line: string): NtfyInboundEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as { id?: unknown; event?: unknown; topic?: unknown; title?: unknown; message?: unknown; tags?: unknown; time?: unknown };
  if (
    obj.event !== 'message'
    || typeof obj.id !== 'string' || !obj.id
    || typeof obj.topic !== 'string' || !obj.topic
    || typeof obj.message !== 'string'
  ) return null;
  const tags = Array.isArray(obj.tags) ? obj.tags.filter((t): t is string => typeof t === 'string') : [];
  // Filter self-echoed outbound notifications
  if (tags.includes(NTFY_SELF_TAG)) return null;
  return {
    id: obj.id,
    topic: obj.topic,
    ...(typeof obj.title === 'string' && obj.title ? { title: obj.title } : {}),
    message: obj.message,
    tags,
    timeMs: typeof obj.time === 'number' && Number.isFinite(obj.time) ? obj.time * 1000 : Date.now(),
  };
}

/**
 * Long-lived ntfy NDJSON stream subscriber with upfront connection/SSRF error propagation,
 * clean AbortController teardown, and automatic reconnect on unexpected stream drop.
 */
export class NtfySubscriber {
  private abort: AbortController | null = null;
  private activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private startGen = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;

  constructor(
    private readonly options: {
      readonly topicUrl: string;
      readonly accessToken?: string | undefined;
      readonly fetchImpl?: typeof fetch | undefined;
      readonly dnsLookupFn?: DnsLookupFn | undefined;
      readonly reconnectDelayMs?: number | undefined;
      readonly connectTimeoutMs?: number | undefined;
      readonly idleTimeoutMs?: number | undefined;
      /** From when on ntfy sends what it has kept, in seconds, each time the stream begins; without it only what is new. */
      readonly since?: (() => number | undefined) | undefined;
      /** The stream has begun, at this time of the ntfy server in seconds. */
      readonly onOpen?: ((time: number) => void) | undefined;
      /** The server no longer lets it in, and it has given up. */
      readonly onRefused?: (() => void) | undefined;
      readonly onMessage: (ev: NtfyInboundEvent) => void;
    },
  ) {}

  isMadeWith(token: string | undefined): boolean {
    return this.options.accessToken === token;
  }

  private async openStream(gen: number): Promise<Response | null> {
    const accessToken = this.options.accessToken?.trim();
    if (accessToken && isUnresolvedSecretValue(accessToken)) {
      throw new Error('ntfy accessToken is malformed or contains an unresolved secret reference');
    }
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const requireHttps = Boolean(accessToken);
    const parsedTopic = requireHttps ? assertSafePublicHttpsUrl(this.options.topicUrl) : assertSafePublicHttpUrl(this.options.topicUrl);
    if (!parsedTopic.pathname.endsWith('/json')) {
      parsedTopic.pathname = `${parsedTopic.pathname.replace(/\/$/, '')}/json`;
    }
    const since = this.options.since?.();
    if (since !== undefined) parsedTopic.searchParams.set('since', String(since));
    const streamUrl = parsedTopic.toString();
    const dest = fetchImpl === fetch || this.options.dnsLookupFn
      ? await resolveSafePublicDestination(streamUrl, this.options.dnsLookupFn, { requireHttps })
      : { url: parsedTopic, addresses: [] as readonly string[] };
    if (this.stopped || gen !== this.startGen) return null;
    const ac = new AbortController();
    this.abort = ac;
    const connectTimeoutMs =
      typeof this.options.connectTimeoutMs === 'number'
      && Number.isFinite(this.options.connectTimeoutMs)
      && this.options.connectTimeoutMs > 0
        ? this.options.connectTimeoutMs
        : 15_000;
    let timedOut = false;
    const connectTimer = setTimeout(() => {
      timedOut = true;
      try { ac.abort(new Error(`ntfy stream connect/header timeout after ${connectTimeoutMs}ms`)); } catch { /* ignore */ }
    }, connectTimeoutMs);
    unrefTimer(connectTimer);
    const headers: Record<string, string> = {};
    if (accessToken) headers['authorization'] = `Bearer ${accessToken}`;
    let resp: Response;
    try {
      if (fetchImpl === fetch && dest.addresses.length > 0) {
        resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
          method: 'GET',
          headers,
          signal: ac.signal,
        });
        if (resp.status >= 300 && resp.status < 400) {
          await resp.body?.cancel().catch(() => {});
          throw new Error(`ntfy stream redirect rejected (HTTP ${resp.status})`);
        }
      } else {
        resp = await fetchImpl(dest.url.toString(), { redirect: 'error', headers, signal: ac.signal });
      }
    } catch (err) {
      if (timedOut) {
        throw new Error(`ntfy stream connect/header timeout after ${connectTimeoutMs}ms`);
      }
      throw err;
    } finally {
      clearTimeout(connectTimer);
    }
    if (this.stopped || gen !== this.startGen) {
      await resp.body?.cancel().catch(() => {});
      return null;
    }
    if (!resp.ok || !resp.body) {
      await resp.body?.cancel().catch(() => {});
      if (resp.status === 401 || resp.status === 403) {
        throw new NtfyFatalAuthError(`ntfy stream auth rejected: HTTP ${resp.status}`);
      }
      throw new Error(`ntfy stream failed: HTTP ${resp.status}`);
    }
    return resp;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private resetIdleTimer(gen: number): void {
    this.clearIdleTimer();
    const rawIdle = this.options.idleTimeoutMs ?? 90_000;
    const idleMs = Number.isFinite(rawIdle) && rawIdle > 0
      ? Math.min(3_600_000, Math.max(50, Math.floor(rawIdle)))
      : 90_000;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.stopped || gen !== this.startGen) return;
      try { this.abort?.abort(new Error(`ntfy stream idle timeout after ${idleMs}ms`)); } catch { /* ignore */ }
      const reader = this.activeReader;
      if (reader) void reader.cancel().catch(() => {});
    }, idleMs);
    unrefTimer(this.idleTimer);
  }

  /** Reset reconnect backoff only once a valid JSON NDJSON frame (open/keepalive/message) arrives. */
  private noteFrame(line: string): void {
    try {
      const obj = JSON.parse(line) as { readonly event?: unknown; readonly time?: unknown } | null;
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
      this.reconnectAttempts = 0;
      if (obj.event === 'open' && typeof obj.time === 'number') this.options.onOpen?.(obj.time);
    } catch { /* ignore invalid JSON */ }
  }

  private async pumpStream(resp: Response, gen: number): Promise<void> {
    if (!resp.body) return;
    if (this.stopped || gen !== this.startGen) {
      await resp.body.cancel().catch(() => {});
      return;
    }
    const reader = resp.body.getReader();
    this.activeReader = reader;
    const decoder = new TextDecoder();
    let carry = '';
    let reachedEof = false;
    try {
      this.resetIdleTimer(gen);
      while (!this.stopped && gen === this.startGen) {
        const { done, value } = await reader.read();
        if (done) {
          reachedEof = true;
          carry += decoder.decode();
          if (carry.length > MAX_NTFY_LINE_BUFFER_CHARS) {
            if (gen === this.startGen) {
              try { this.abort?.abort(); } catch { /* ignore */ }
            }
            throw new Error('ntfy stream line exceeded maximum 256 KiB buffer cap');
          }
          if (!this.stopped && gen === this.startGen) {
            const trimmedTail = carry.trim();
            if (trimmedTail) {
              this.noteFrame(trimmedTail);
              const ev = parseNtfyNdjsonLine(carry);
              if (ev) this.options.onMessage(ev);
            }
          }
          carry = '';
          break;
        }
        if (this.stopped || gen !== this.startGen) break;
        this.resetIdleTimer(gen);
        carry += decoder.decode(value, { stream: true });
        // Split complete newline-delimited frames BEFORE enforcing the single-line 256 KiB cap,
        // so a burst chunk containing many valid short lines is not falsely rejected.
        let nl = carry.indexOf('\n');
        while (nl !== -1) {
          if (this.stopped || gen !== this.startGen) break;
          if (nl > MAX_NTFY_LINE_BUFFER_CHARS) {
            if (gen === this.startGen) {
              try { this.abort?.abort(); } catch { /* ignore */ }
            }
            throw new Error('ntfy stream line exceeded maximum 256 KiB buffer cap');
          }
          const line = carry.slice(0, nl);
          carry = carry.slice(nl + 1);
          const trimmedLine = line.trim();
          if (trimmedLine) this.noteFrame(trimmedLine);
          const ev = parseNtfyNdjsonLine(line);
          if (ev) this.options.onMessage(ev);
          if (this.stopped || gen !== this.startGen) break;
          nl = carry.indexOf('\n');
        }
        if (carry.length > MAX_NTFY_LINE_BUFFER_CHARS) {
          if (gen === this.startGen) {
            try { this.abort?.abort(); } catch { /* ignore */ }
          }
          throw new Error('ntfy stream line exceeded maximum 256 KiB buffer cap');
        }
      }
    } catch {
      // Stream closed, aborted, timed out, or exceeded buffer cap
    } finally {
      this.clearIdleTimer();
      if (!reachedEof) {
        await reader.cancel().catch(() => {});
      }
      if (this.activeReader === reader) this.activeReader = null;
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
    if (!this.stopped && gen === this.startGen) {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const gen = this.startGen;
    const baseDelay = Math.max(50, this.options.reconnectDelayMs ?? 3_000);
    const maxDelay = Math.max(baseDelay, NTFY_RECONNECT_MAX_MS);
    const expDelay = Math.min(maxDelay, baseDelay * (2 ** Math.min(this.reconnectAttempts, 6)));
    const delay = Math.max(50, Math.round(expDelay * (0.5 + Math.random() * 0.5)));
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped || gen !== this.startGen) return;
      void this.openStream(gen)
        .then((resp) => {
          if (!resp || this.stopped || gen !== this.startGen) {
            void resp?.body?.cancel().catch(() => {});
            return;
          }
          return this.pumpStream(resp, gen);
        })
        .catch((err) => {
          if (err instanceof NtfyFatalAuthError) {
            this.stopped = true;
            this.options.onRefused?.();
            return;
          }
          if (!this.stopped && gen === this.startGen) this.scheduleReconnect();
        });
    }, delay);
    unrefTimer(this.reconnectTimer);
  }

  /**
   * Connect to the ntfy stream and validate SSRF/HTTP status synchronously BEFORE returning.
   * Rejects immediately on SSRF, auth (401/403), or HTTP failure; then pumps NDJSON lines
   * and auto-reconnects on stream drop until `stop()` is called.
   */
  async start(): Promise<void> {
    this.stop();
    this.stopped = false;
    this.reconnectAttempts = 0;
    const gen = ++this.startGen;
    let resp: Response | null;
    try {
      resp = await this.openStream(gen);
    } catch (err) {
      if (this.stopped || gen !== this.startGen) return;
      throw err;
    }
    if (!resp || this.stopped || gen !== this.startGen) {
      await resp?.body?.cancel().catch(() => {});
      return;
    }
    void this.pumpStream(resp, gen);
  }

  stop(): void {
    this.stopped = true;
    this.startGen += 1;
    this.reconnectAttempts = 0;
    this.clearIdleTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    try { this.abort?.abort(); } catch { /* ignore */ }
    this.abort = null;
    const reader = this.activeReader;
    this.activeReader = null;
    if (reader) {
      void reader.cancel().catch(() => {});
    }
  }
}
