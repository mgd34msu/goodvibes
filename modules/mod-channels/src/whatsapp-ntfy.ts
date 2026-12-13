import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  assertSafePublicHttpUrl,
  assertSafePublicHttpsUrl,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafePublicDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';

const MAX_NTFY_LINE_BUFFER_CHARS = 256 * 1024;

export const NTFY_SELF_TAG = 'goodvibes-outbound';

export interface WhatsAppInboundMessage {
  readonly id: string;
  readonly from: string;
  readonly phoneNumberId?: string | undefined;
  readonly senderName?: string | undefined;
  readonly text: string;
  readonly timestampMs: number;
}

/**
 * Verify Meta/WhatsApp Cloud API webhook `X-Hub-Signature-256` (`sha256=<hex>`) in constant time.
 */
export function verifyWhatsAppWebhookSignature(appSecret: string, rawBody: string, signatureHeader: string): boolean {
  if (!signatureHeader.startsWith('sha256=')) return false;
  const expected = `sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signatureHeader, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function verifyWhatsAppChallenge(params: {
  readonly mode?: string | undefined;
  readonly token?: string | undefined;
  readonly challenge?: string | undefined;
  readonly expectedVerifyToken: string;
}): string | null {
  if (params.mode !== 'subscribe' || !params.token || !params.challenge) return null;
  const a = Buffer.from(params.token, 'utf8');
  const b = Buffer.from(params.expectedVerifyToken, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return params.challenge;
}

export function parseWhatsAppWebhookMessages(payload: unknown): WhatsAppInboundMessage[] {
  if (!payload || typeof payload !== 'object') return [];
  const entries = (payload as { entry?: unknown[] }).entry;
  if (!Array.isArray(entries)) return [];
  const out: WhatsAppInboundMessage[] = [];
  for (const entry of entries) {
    const changes = (entry as { changes?: unknown[] }).changes;
    if (!Array.isArray(changes)) continue;
    for (const ch of changes) {
      const value = (ch as {
        value?: {
          metadata?: { phone_number_id?: string };
          contacts?: Array<{ wa_id?: string; profile?: { name?: string } }>;
          messages?: Array<{ id?: string; from?: string; timestamp?: string; type?: string; text?: { body?: string } }>;
        };
      }).value;
      if (!value?.messages) continue;
      const phoneNumberId = typeof value.metadata?.phone_number_id === 'string'
        ? value.metadata.phone_number_id.trim() || undefined
        : undefined;
      const contactMap = new Map<string, string>();
      for (const c of value.contacts ?? []) {
        if (c.wa_id && c.profile?.name) contactMap.set(c.wa_id, c.profile.name);
      }
      for (const m of value.messages) {
        if (m.type !== 'text' || !m.id || !m.from || !m.text?.body) continue;
        const name = contactMap.get(m.from);
        const parsedSec = m.timestamp ? Number.parseInt(m.timestamp, 10) : Number.NaN;
        const timestampMs = Number.isFinite(parsedSec) && parsedSec > 0 ? parsedSec * 1000 : Date.now();
        out.push({
          id: m.id,
          from: m.from,
          ...(phoneNumberId ? { phoneNumberId } : {}),
          ...(name ? { senderName: name } : {}),
          text: m.text.body,
          timestampMs,
        });
      }
    }
  }
  return out;
}

export async function sendWhatsAppMessage(params: {
  readonly phoneNumberId: string;
  readonly to: string;
  readonly text: string;
  readonly accessToken: string;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
}): Promise<{ readonly delivered: boolean; readonly messageId?: string | undefined }> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const phoneId = params.phoneNumberId.trim();
  if (!/^\d{1,32}$/.test(phoneId)) {
    throw new Error('Invalid WhatsApp phoneNumberId: expected 1-32 numeric digits');
  }
  const url = `https://graph.facebook.com/v20.0/${phoneId}/messages`;
  const headers = {
    authorization: `Bearer ${params.accessToken}`,
    'content-type': 'application/json',
  };
  const body = JSON.stringify({
    messaging_product: 'whatsapp',
    to: params.to.trim(),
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
      throw new Error(`WhatsApp redirect rejected (HTTP ${resp.status})`);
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
  if (!resp.ok) return { delivered: false };
  const data = (await readBoundedJsonStrict(resp, 64 * 1024, 'WhatsApp send')) as { messages?: Array<{ id?: string }> };
  const messageId = data.messages?.[0]?.id;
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
}): Promise<{ readonly delivered: boolean }> {
  const fetchImpl = params.fetchImpl ?? fetch;
  // Always enforce synchronous SSRF validation even with injected fetchImpl; add DNS check when live or dnsLookupFn supplied
  // Require https: whenever Bearer accessToken is supplied so credentials never traverse cleartext HTTP.
  const requireHttps = Boolean(params.accessToken);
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
  if (params.accessToken) headers['authorization'] = `Bearer ${params.accessToken}`;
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
      throw new Error(`ntfy publish redirect rejected (HTTP ${resp.status})`);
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
  await resp.body?.cancel().catch(() => {});
  return { delivered: resp.ok };
}

/**
 * Parse a single ntfy NDJSON line, skipping keepalive/open frames and self-echoed outbound messages.
 */
export function parseNtfyNdjsonLine(line: string): NtfyInboundEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let obj: { id?: string; event?: string; topic?: string; title?: string; message?: string; tags?: string[]; time?: number };
  try {
    obj = JSON.parse(trimmed) as typeof obj;
  } catch {
    return null;
  }
  if (obj.event !== 'message' || !obj.id || !obj.topic || typeof obj.message !== 'string') return null;
  const tags = Array.isArray(obj.tags) ? obj.tags.filter((t): t is string => typeof t === 'string') : [];
  // Filter self-echoed outbound notifications
  if (tags.includes(NTFY_SELF_TAG)) return null;
  return {
    id: obj.id,
    topic: obj.topic,
    ...(obj.title ? { title: obj.title } : {}),
    message: obj.message,
    tags,
    timeMs: typeof obj.time === 'number' ? obj.time * 1000 : Date.now(),
  };
}

/**
 * Long-lived ntfy NDJSON stream subscriber with upfront connection/SSRF error propagation,
 * clean AbortController teardown, and automatic reconnect on unexpected stream drop.
 */
export class NtfySubscriber {
  private abort: AbortController | null = null;
  private activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private stopped = false;
  private startGen = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly options: {
      readonly topicUrl: string;
      readonly accessToken?: string | undefined;
      readonly fetchImpl?: typeof fetch | undefined;
      readonly dnsLookupFn?: DnsLookupFn | undefined;
      readonly reconnectDelayMs?: number | undefined;
      readonly onMessage: (ev: NtfyInboundEvent) => void;
    },
  ) {}

  private async openStream(gen: number): Promise<Response | null> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const requireHttps = Boolean(this.options.accessToken);
    const parsedTopic = requireHttps ? assertSafePublicHttpsUrl(this.options.topicUrl) : assertSafePublicHttpUrl(this.options.topicUrl);
    if (!parsedTopic.pathname.endsWith('/json')) {
      parsedTopic.pathname = `${parsedTopic.pathname.replace(/\/$/, '')}/json`;
    }
    const streamUrl = parsedTopic.toString();
    const dest = fetchImpl === fetch || this.options.dnsLookupFn
      ? await resolveSafePublicDestination(streamUrl, this.options.dnsLookupFn, { requireHttps })
      : { url: parsedTopic, addresses: [] as readonly string[] };
    if (this.stopped || gen !== this.startGen) return null;
    const ac = new AbortController();
    this.abort = ac;
    const headers: Record<string, string> = {};
    if (this.options.accessToken) headers['authorization'] = `Bearer ${this.options.accessToken}`;
    let resp: Response;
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
    if (this.stopped || gen !== this.startGen) {
      await resp.body?.cancel().catch(() => {});
      return null;
    }
    if (!resp.ok || !resp.body) throw new Error(`ntfy stream failed: HTTP ${resp.status}`);
    return resp;
  }

  private async pumpStream(resp: Response): Promise<void> {
    if (!resp.body) return;
    const reader = resp.body.getReader();
    this.activeReader = reader;
    const decoder = new TextDecoder();
    let carry = '';
    try {
      while (!this.stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        carry += decoder.decode(value, { stream: true });
        if (carry.length > MAX_NTFY_LINE_BUFFER_CHARS) {
          throw new Error('ntfy stream line exceeded maximum 256 KiB buffer cap');
        }
        let nl = carry.indexOf('\n');
        while (nl !== -1) {
          const line = carry.slice(0, nl);
          carry = carry.slice(nl + 1);
          const ev = parseNtfyNdjsonLine(line);
          if (ev) this.options.onMessage(ev);
          nl = carry.indexOf('\n');
        }
      }
    } catch {
      // Stream closed or aborted
    } finally {
      if (this.activeReader === reader) this.activeReader = null;
      reader.releaseLock();
    }
    if (!this.stopped) {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const gen = this.startGen;
    const delay = Math.max(50, this.options.reconnectDelayMs ?? 3_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped || gen !== this.startGen) return;
      void this.openStream(gen)
        .then((resp) => {
          if (!resp || this.stopped || gen !== this.startGen) {
            void resp?.body?.cancel().catch(() => {});
            return;
          }
          return this.pumpStream(resp);
        })
        .catch(() => {
          if (!this.stopped && gen === this.startGen) this.scheduleReconnect();
        });
    }, delay);
    (this.reconnectTimer as unknown as { unref?: () => void }).unref?.();
  }

  /**
   * Connect to the ntfy stream and validate SSRF/HTTP status synchronously BEFORE returning.
   * Rejects immediately on SSRF, auth (401/403), or HTTP failure; then pumps NDJSON lines
   * and auto-reconnects on stream drop until `stop()` is called.
   */
  async start(): Promise<void> {
    this.stop();
    this.stopped = false;
    const gen = ++this.startGen;
    const resp = await this.openStream(gen);
    if (!resp || this.stopped || gen !== this.startGen) {
      await resp?.body?.cancel().catch(() => {});
      return;
    }
    void this.pumpStream(resp);
  }

  stop(): void {
    this.stopped = true;
    this.startGen += 1;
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
