/**
 * Bounded HTTP response body reading and cancellation helpers.
 *
 * Prevents untrusted or misbehaving upstream HTTP responses from exhausting
 * memory via unbounded `.text()`, `.json()`, or `.arrayBuffer()` calls, and
 * cancels unread response bodies so sockets are cleanly released.
 */

export const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export interface BoundedResponseLike {
  readonly headers?: {
    get(name: string): string | null;
    has?(name: string): boolean;
  } | undefined;
  readonly body?: ReadableStream<Uint8Array> | null | undefined;
  arrayBuffer?: (() => Promise<ArrayBuffer>) | undefined;
  text?: (() => Promise<string>) | undefined;
  json?: (() => Promise<unknown>) | undefined;
}

export async function cancelResponseBody(response: BoundedResponseLike | null | undefined): Promise<void> {
  if (!response?.body || typeof response.body.cancel !== 'function') return;
  try {
    await response.body.cancel();
  } catch {
    // Ignore errors from already-locked, disturbed, or closed streams.
  }
}

function responseExceededError(maxBytes: number, label?: string): Error {
  const prefix = label ? `${label} response body` : 'Response body';
  return new Error(`${prefix} exceeds ${maxBytes} bytes`);
}

async function checkDeclaredContentLength(response: BoundedResponseLike, maxBytes: number, label?: string): Promise<void> {
  if (!response.headers || typeof response.headers.get !== 'function') return;
  if (typeof response.headers.has === 'function' && response.headers.has('transfer-encoding')) return;
  if (response.headers.get('transfer-encoding') !== null) return;
  const rawLength = response.headers.get('content-length')?.trim();
  if (!rawLength || !/^\d+$/.test(rawLength)) return;
  const parsedLength = Number(rawLength);
  if (!Number.isSafeInteger(parsedLength) || parsedLength > maxBytes) {
    await cancelResponseBody(response);
    throw responseExceededError(maxBytes, label);
  }
}

export async function readBoundedResponseBytes(
  response: BoundedResponseLike,
  maxBytes: number = DEFAULT_MAX_RESPONSE_BYTES,
  label?: string,
): Promise<Uint8Array> {
  await checkDeclaredContentLength(response, maxBytes, label);
  const reader = response.body && typeof response.body.getReader === 'function'
    ? response.body.getReader()
    : undefined;
  if (!reader) {
    if (typeof response.arrayBuffer === 'function') {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > maxBytes) {
        throw responseExceededError(maxBytes, label);
      }
      return bytes;
    }
    if (typeof response.text === 'function') {
      const bytes = new TextEncoder().encode(await response.text());
      if (bytes.byteLength > maxBytes) {
        throw responseExceededError(maxBytes, label);
      }
      return bytes;
    }
    return new Uint8Array(0);
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let completed = false;
  let cancelled = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        cancelled = true;
        await reader.cancel().catch(() => undefined);
        throw responseExceededError(maxBytes, label);
      }
      chunks.push(value);
    }
  } finally {
    if (!completed && !cancelled) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }

  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export async function readBoundedResponseText(
  response: BoundedResponseLike,
  maxBytes: number = DEFAULT_MAX_RESPONSE_BYTES,
  label?: string,
): Promise<string> {
  const bytes = await readBoundedResponseBytes(response, maxBytes, label);
  return new TextDecoder().decode(bytes);
}

export async function readBoundedResponseJson<T = unknown>(
  response: BoundedResponseLike,
  maxBytes: number = DEFAULT_MAX_RESPONSE_BYTES,
  label?: string,
): Promise<T> {
  if (
    !response.body
    && typeof response.arrayBuffer !== 'function'
    && typeof response.text !== 'function'
    && typeof response.json === 'function'
  ) {
    await checkDeclaredContentLength(response, maxBytes, label);
    const parsed = (await response.json()) as T;
    const serialized = JSON.stringify(parsed);
    if (serialized !== undefined && new TextEncoder().encode(serialized).byteLength > maxBytes) {
      throw responseExceededError(maxBytes, label);
    }
    return parsed;
  }
  const text = await readBoundedResponseText(response, maxBytes, label);
  return JSON.parse(text) as T;
}
