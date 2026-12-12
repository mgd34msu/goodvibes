import { createHmac, timingSafeEqual } from 'node:crypto';
import { assertSafePublicHttpUrlResolved, readBoundedJsonStrict } from '@goodvibes/sandbox';

const MAX_NTFY_LINE_BUFFER_CHARS = 256 * 1024;

export const NTFY_SELF_TAG = 'goodvibes-outbound';

export interface WhatsAppInboundMessage {
  readonly id: string;
  readonly from: string;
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
      const value = (ch as { value?: { contacts?: Array<{ wa_id?: string; profile?: { name?: string } }>; messages?: Array<{ id?: string; from?: string; timestamp?: string; type?: string; text?: { body?: string } }> } }).value;
      if (!value?.messages) continue;
      const contactMap = new Map<string, string>();
      for (const c of value.contacts ?? []) {
        if (c.wa_id && c.profile?.name) contactMap.set(c.wa_id, c.profile.name);
      }
      for (const m of value.messages) {
        if (m.type !== 'text' || !m.id || !m.from || !m.text?.body) continue;
        const name = contactMap.get(m.from);
        out.push({
          id: m.id,
          from: m.from,
          ...(name ? { senderName: name } : {}),
          text: m.text.body,
          timestampMs: m.timestamp ? Number.parseInt(m.timestamp, 10) * 1000 : Date.now(),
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
}): Promise<{ readonly delivered: boolean; readonly messageId?: string | undefined }> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const phoneId = encodeURIComponent(params.phoneNumberId.trim());
  const resp = await fetchImpl(`https://graph.facebook.com/v20.0/${phoneId}/messages`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${params.accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: params.to.trim(),
      type: 'text',
      text: { body: params.text },
    }),
    signal: AbortSignal.timeout(15_000),
  });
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
}): Promise<{ readonly delivered: boolean }> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const safeUrl = fetchImpl === fetch
    ? (await assertSafePublicHttpUrlResolved(params.topicUrl)).toString()
    : params.topicUrl;
  const headers: Record<string, string> = {
    'content-type': 'text/plain; charset=utf-8',
    'x-tags': NTFY_SELF_TAG,
  };
  if (params.title) headers['x-title'] = params.title.replace(/[\r\n]/g, ' ');
  if (params.priority !== undefined) headers['x-priority'] = String(Math.max(1, Math.min(5, Math.round(params.priority))));
  if (params.accessToken) headers['authorization'] = `Bearer ${params.accessToken}`;
  const resp = await fetchImpl(safeUrl, {
    method: 'POST',
    redirect: 'error',
    headers,
    body: params.message,
    signal: AbortSignal.timeout(15_000),
  });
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
 * Long-lived ntfy NDJSON stream subscriber with clean AbortController teardown.
 */
export class NtfySubscriber {
  private abort: AbortController | null = null;

  constructor(
    private readonly options: {
      readonly topicUrl: string;
      readonly accessToken?: string | undefined;
      readonly fetchImpl?: typeof fetch | undefined;
      readonly onMessage: (ev: NtfyInboundEvent) => void;
    },
  ) {}

  async start(): Promise<void> {
    this.stop();
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const base = this.options.topicUrl.replace(/\/$/, '');
    const streamUrl = `${base}/json`;
    const safeUrl = fetchImpl === fetch
      ? (await assertSafePublicHttpUrlResolved(streamUrl)).toString()
      : streamUrl;
    this.abort = new AbortController();
    const headers: Record<string, string> = {};
    if (this.options.accessToken) headers['authorization'] = `Bearer ${this.options.accessToken}`;
    const resp = await fetchImpl(safeUrl, { redirect: 'error', headers, signal: this.abort.signal });
    if (!resp.ok || !resp.body) throw new Error(`ntfy stream failed: HTTP ${resp.status}`);
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let carry = '';
    try {
      while (true) {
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
      // Aborted or stream closed cleanly
    } finally {
      reader.releaseLock();
    }
  }

  stop(): void {
    try { this.abort?.abort(); } catch { /* ignore */ }
    this.abort = null;
  }
}
