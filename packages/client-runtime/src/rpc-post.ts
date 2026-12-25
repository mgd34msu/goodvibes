import {
  MAX_RPC_BODY_BYTES,
  RPC_ANSWER_PART_HEADER,
  RPC_PARTS_PATH,
  RPC_RESEND_WITHIN_MS,
  rpcPartsNamedIn,
  type RpcParts,
} from '@goodvibes/contracts/rpc-parts';
import { RELAY_PIPE_BYTES_PER_SECOND } from '@goodvibes/relay-protocol';
import { newIdempotencyKey } from './rpc-error.ts';

/** One request to the service over the line in use, the relay or plain HTTP. */
export type SendRequest = (path: string, init: RequestInit) => Promise<Response>;

export interface PostedCall {
  readonly method: string;
  readonly params?: unknown;
  readonly token?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly stepUpAssertion?: string | undefined;
  /** Whether the call may be made again when its answer got lost. */
  readonly repeatable: boolean;
  /** How long the answer may take, once the request has left. 0 or less for no limit. */
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
}

export interface PostedAnswer {
  readonly ok: boolean;
  readonly status: number;
  readonly text: string;
}

/** What a slow line carries in a millisecond. */
const SLOW_LINE_CHARS_PER_MS = 10;
/** How long a request may take to leave, a picture for example, before the time for its answer starts. */
export const sendingTimeMs = (chars: number): number => Math.floor(chars / SLOW_LINE_CHARS_PER_MS);

/** How the parts go. A broken line costs those that were on their way; with more of them everything else has to wait. */
interface Line {
  readonly partBytes: number;
  readonly atOnce: number;
  /** Sends one part when it is its turn. */
  readonly take: <T>(send: () => Promise<T>) => Promise<T>;
}

const HTTP_LINE: Line = { partBytes: 512 * 1024, atOnce: 2, take: (send) => send() };

/** With what goes around it, it fills one frame of the relay. A larger one would be cut up and written out once more. */
const RELAY_PART_BYTES = 184 * 1024;
const RELAY_FRAME_BYTES = 256 * 1024;
const RELAY_PARTS_AT_ONCE = 6;
/** A relay closes a connection that carries more in one second. The rest is for everything else. */
const RELAY_PARTS_PER_SECOND = Math.floor((RELAY_PIPE_BYTES_PER_SECOND * 0.75) / RELAY_FRAME_BYTES);

/** The parts of all calls that go over one relay connection. */
class RelayLine implements Line {
  readonly partBytes = RELAY_PART_BYTES;
  readonly atOnce = RELAY_PARTS_AT_ONCE;
  private onTheWay = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly startedAt: number[] = [];

  async take<T>(send: () => Promise<T>): Promise<T> {
    if (this.onTheWay < this.atOnce) this.onTheWay += 1;
    else await new Promise<void>((go) => { this.waiting.push(go); });
    try {
      await this.keepPace();
      return await send();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.onTheWay -= 1;
    }
  }

  private async keepPace(): Promise<void> {
    const now = performance.now();
    const oneSecondOfParts = this.startedAt.length < RELAY_PARTS_PER_SECOND ? undefined : this.startedAt.shift();
    const startAt = Math.max(now, (oneSecondOfParts ?? -Infinity) + 1000);
    this.startedAt.push(startAt);
    if (startAt > now) await new Promise<void>((go) => { setTimeout(go, startAt - now); });
  }
}

const relayLines = new WeakMap<object, RelayLine>();

function relayLineOf(relay: object): RelayLine {
  const line = relayLines.get(relay) ?? new RelayLine();
  relayLines.set(relay, line);
  return line;
}

interface Upload {
  readonly id: string;
  readonly text: string;
  readonly parts: readonly Uint8Array<ArrayBuffer>[];
  /** The parts that the service has not confirmed. */
  readonly missing: Set<number>;
  /** The call itself has been made, so that it can't be told any more whether its work was done. */
  called: boolean;
}

interface Download extends RpcParts {
  readonly text: string;
  readonly answer: PostedAnswer;
  readonly parts: (Uint8Array | undefined)[];
}

/** By the params of the call, so that the same call made again, on a new line or with a passkey, goes on where it was. */
const uploads = new WeakMap<object, Upload>();
const downloads = new WeakMap<object, Download>();

const keyOf = (params: unknown): object | null => (typeof params === 'object' ? params : null);

/** Whether this call can go on where it was: only parts of it were sent so far, or its answer is there to be fetched. */
export function canGoOn(params: unknown): boolean {
  const key = keyOf(params);
  return key !== null && (uploads.get(key)?.called === false || downloads.has(key));
}

function fitsOneRequest(body: string): boolean {
  // A character takes up to three bytes
  return body.length * 3 <= MAX_RPC_BODY_BYTES
    || (body.length <= MAX_RPC_BODY_BYTES && new TextEncoder().encode(body).byteLength <= MAX_RPC_BODY_BYTES);
}

function uploadOf(text: string, params: unknown, partBytes: number): Upload {
  const key = keyOf(params);
  const known = key && uploads.get(key);
  if (known && known.text === text) return known;
  const bytes = new TextEncoder().encode(text);
  const parts = Array.from(
    { length: Math.ceil(bytes.byteLength / partBytes) },
    (_, part) => bytes.subarray(part * partBytes, (part + 1) * partBytes),
  );
  const upload: Upload = { id: newIdempotencyKey(), text, parts, missing: new Set(parts.keys()), called: false };
  if (key) uploads.set(key, upload);
  return upload;
}

function joinedText(parts: readonly (Uint8Array | undefined)[]): string {
  const decoder = new TextDecoder();
  return parts.map((part) => decoder.decode(part, { stream: true })).join('') + decoder.decode();
}

function missingPartsIn(answer: PostedAnswer): readonly number[] {
  if (answer.status !== 409) return [];
  try {
    const { code, missing } = JSON.parse(answer.text) as { readonly code?: unknown; readonly missing?: unknown };
    return code === 'PARTS_MISSING' && Array.isArray(missing) ? missing.filter((part) => typeof part === 'number') : [];
  } catch {
    return [];
  }
}

const readAnswer = async (res: Response): Promise<PostedAnswer> => ({ ok: res.ok, status: res.status, text: await res.text() });

/**
 * Makes a call with `POST /api/rpc`. When it doesn't fit into one request it goes in parts, and over a relay so does a
 * large answer: made again with the same params after its line broke, the call goes on where it was. `relay` is the
 * connection when there is one.
 */
export async function postRpc(sendRequest: SendRequest, call: PostedCall, relay: object | null = null): Promise<PostedAnswer> {
  const { method, params, stepUpAssertion } = call;
  const key = keyOf(params);
  const line = relay ? relayLineOf(relay) : HTTP_LINE;
  const lineHeaders: Record<string, string> = call.token ? { Authorization: `Bearer ${call.token}` } : {};
  const callHeaders: Record<string, string> = {
    ...lineHeaders,
    'Content-Type': 'application/json',
    ...(relay ? { [RPC_ANSWER_PART_HEADER]: String(line.partBytes) } : {}),
    ...(call.idempotencyKey ? { 'X-Idempotency-Key': call.idempotencyKey } : {}),
    ...(stepUpAssertion ? { 'x-goodvibes-stepup-assertion': stepUpAssertion } : {}),
  };
  const send = async (path: string, init: RequestInit, bytesOnTheWay: number): Promise<Response> => {
    const signals = [
      ...(call.signal ? [call.signal] : []),
      ...(call.timeoutMs > 0 ? [AbortSignal.timeout(call.timeoutMs + sendingTimeMs(bytesOnTheWay))] : []),
    ];
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    return sendRequest(path, { headers: lineHeaders, ...init, ...(signal ? { signal } : {}) });
  };

  /** Moves the parts asked for, several at once. Tells the answer of the service when it refuses one. */
  const moveParts = async (asked: Iterable<number>, move: (part: number) => Promise<PostedAnswer | null>): Promise<PostedAnswer | null> => {
    const waiting = [...asked];
    const refusals: PostedAnswer[] = [];
    const moveOneByOne = async (): Promise<void> => {
      for (let part = waiting.shift(); part !== undefined && refusals.length === 0; part = waiting.shift()) {
        const refusal = await move(part);
        if (refusal) refusals.push(refusal);
      }
    };
    try {
      await Promise.all(Array.from({ length: line.atOnce }, moveOneByOne));
    } finally {
      waiting.length = 0;
    }
    return refusals[0] ?? null;
  };
  const partsOnTheWay = line.atOnce * line.partBytes;
  /** Tells the service that it needs to keep these parts no longer. */
  const letGo = (id: string): void => {
    void send(`${RPC_PARTS_PATH}?id=${id}`, { method: 'DELETE' }, 0).catch(() => {});
  };
  const endUpload = (): void => {
    const upload = key ? uploads.get(key) : undefined;
    if (!key || !upload) return;
    uploads.delete(key);
    letGo(upload.id);
  };

  const sendMissing = (upload: Upload): Promise<PostedAnswer | null> => moveParts(upload.missing, async (part) => {
    const path = `${RPC_PARTS_PATH}?id=${upload.id}&part=${part}&of=${upload.parts.length}`;
    const res = await line.take(() => send(path, { method: 'POST', body: upload.parts[part] ?? null }, partsOnTheWay));
    if (!res.ok) return readAnswer(res);
    upload.missing.delete(part);
    return null;
  });
  const getMissing = async (download: Download): Promise<PostedAnswer> => {
    const missing = [...download.parts.keys()].filter((part) => download.parts[part] === undefined);
    const refusal = await moveParts(missing, async (part) => {
      const res = await line.take(() => send(`${RPC_PARTS_PATH}?id=${download.id}&part=${part}`, { method: 'GET' }, partsOnTheWay));
      if (!res.ok) return readAnswer(res);
      download.parts[part] = new Uint8Array(await res.arrayBuffer());
      return null;
    });
    if (key) downloads.delete(key);
    if (refusal) return refusal;
    letGo(download.id);
    return { ...download.answer, text: joinedText(download.parts) };
  };

  const text = JSON.stringify({ method, ...(params !== undefined ? { params } : {}) });
  const begun = key && downloads.get(key);
  if (begun && begun.text === text) {
    const answer = await getMissing(begun);
    if (answer.status !== 404 || !call.repeatable) {
      endUpload();
      return answer;
    }
  }

  const makeCall = async (body: string): Promise<PostedAnswer> => {
    const answer = await readAnswer(await send('/api/rpc', { method: 'POST', headers: callHeaders, body }, body.length));
    const parts = relay ? rpcPartsNamedIn(answer.text) : null;
    if (!parts) return answer;
    const download: Download = { ...parts, text, answer, parts: new Array<Uint8Array | undefined>(parts.count).fill(undefined) };
    if (key) downloads.set(key, download);
    return getMissing(download);
  };

  const body = stepUpAssertion ? JSON.stringify({ method, ...(params !== undefined ? { params } : {}), stepUpAssertion }) : text;
  if (fitsOneRequest(body)) return makeCall(body);

  const upload = uploadOf(text, params, line.partBytes);
  const giveUpAt = Date.now() + RPC_RESEND_WITHIN_MS;
  for (;;) {
    upload.called = false;
    const refusal = await sendMissing(upload);
    if (refusal) return refusal;
    upload.called = true;
    const answer = await makeCall(JSON.stringify({ parts: { id: upload.id, count: upload.parts.length } }));
    const missing = Date.now() < giveUpAt ? missingPartsIn(answer) : [];
    if (missing.length === 0) {
      // Asked for a passkey, the call is made once more with it
      if (answer.status !== 428) endUpload();
      return answer;
    }
    for (const part of missing) upload.missing.add(part);
  }
}
