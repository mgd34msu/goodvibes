import {
  ANSWER_LATER_STATUS,
  MAX_RPC_BODY_BYTES,
  RPC_ANSWER_PART_HEADER,
  RPC_PARTS_PATH,
  rpcPartsNamedIn,
  type RpcParts,
} from '@goodvibes/contracts/chunked-rpc';
import { RELAY_PIPE_BYTES_PER_SECOND } from '@goodvibes/relay-protocol';
import { NotReachedError } from './connection-errors.ts';
import { GoodVibesRpcError, newIdempotencyKey, parseStructuredRpcError } from './rpc-error.ts';

/** One request to the service over the line in use, the relay or plain HTTP. */
export type SendRequest = (path: string, init: RequestInit) => Promise<Response>;

export interface PostedCall {
  readonly method: string;
  readonly params?: unknown;
  readonly token?: string | undefined;
  readonly callId?: string | undefined;
  /** The event stream over which the service can say that the call has ended. When it takes long the answer is `ANSWER_LATER_STATUS`. */
  readonly stream?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly stepUpAssertion?: string | undefined;
  /** Whether the call may be made again when its answer got lost. */
  readonly repeatable: boolean;
  /** Ends the waiting for the answer, which has no limit otherwise. */
  readonly signal?: AbortSignal | undefined;
  /** Something of the request has left, or something of its answer is here. */
  readonly onMoved?: (() => void) | undefined;
}

export interface PostedAnswer {
  readonly ok: boolean;
  readonly status: number;
  readonly text: string;
}

/** The result that an answer holds. Throws when it is a refusal. */
export function resultIn({ ok, status, text }: PostedAnswer): unknown {
  let body: Record<string, unknown> | null = null;
  if (text.trim()) {
    try {
      const parsed = JSON.parse(text) as unknown;
      body = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      body = null;
    }
  }
  if (!ok || body?.['ok'] === false) throw parseStructuredRpcError(body, status, text);
  if (!body) throw new GoodVibesRpcError(`Invalid non-JSON RPC response (${status})`, { status });
  return body['result'];
}

/** What a slow line carries in a millisecond. */
const SLOW_LINE_CHARS_PER_MS = 10;
/** How long a request may take to leave, a picture for example, before the time for its answer starts. */
export const sendingTimeMs = (chars: number): number => Math.floor(chars / SLOW_LINE_CHARS_PER_MS);
/** How long the service may take to answer for one part, which it only stores or reads, on top of the time for sending it. */
const PART_ANSWER_MS = 30_000;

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
  readonly callId: string | undefined;
  readonly text: string;
  readonly parts: readonly Uint8Array<ArrayBuffer>[];
  /** The parts that the service has not confirmed. */
  readonly missing: Set<number>;
  /** The call itself has been made, so that it can't be told any more whether its work was done. */
  called: boolean;
}

interface Download extends RpcParts {
  readonly callId: string | undefined;
  readonly text: string;
  readonly answer: PostedAnswer;
  readonly parts: (Uint8Array | undefined)[];
}

/** By the params of the call, so that the same call made again, on a new line or with a passkey, goes on where it was. */
const uploads = new WeakMap<object, Upload>();
const downloads = new WeakMap<object, Download>();
/** How many times as long as usual a part of the call may take: twice as long as before each time that one didn't make it. */
const partTimes = new WeakMap<object, number>();

const keyOf = (params: unknown): object | null => (typeof params === 'object' ? params : null);

/** The id of a call that parts were sent of and that was not made yet, which it keeps when it is made with the same params. */
export function begunCallId(params: unknown): string | undefined {
  const key = keyOf(params);
  const upload = key && uploads.get(key);
  return upload?.called === false ? upload.callId : undefined;
}

/** Whether this call can go on where it was: only parts of it were sent so far, or its answer is there to be fetched. */
export function canGoOn(params: unknown, callId: string): boolean {
  const key = keyOf(params);
  return begunCallId(params) === callId || (key !== null && downloads.get(key)?.callId === callId);
}

export function fitsOneRequest(body: string): boolean {
  // A character takes up to three bytes
  return body.length * 3 <= MAX_RPC_BODY_BYTES
    || (body.length <= MAX_RPC_BODY_BYTES && new TextEncoder().encode(body).byteLength <= MAX_RPC_BODY_BYTES);
}

function uploadOf(text: string, { params, callId }: PostedCall, partBytes: number): Upload {
  const key = keyOf(params);
  const known = key && uploads.get(key);
  if (known && known.text === text) return known;
  const bytes = new TextEncoder().encode(text);
  const parts = Array.from(
    { length: Math.ceil(bytes.byteLength / partBytes) },
    (_, part) => bytes.subarray(part * partBytes, (part + 1) * partBytes),
  );
  const upload: Upload = { id: newIdempotencyKey(), callId, text, parts, missing: new Set(parts.keys()), called: false };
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

async function readText(res: Response, onMoved: (() => void) | undefined): Promise<string> {
  onMoved?.();
  if (!onMoved || !res.body) return res.text();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (let piece = await reader.read(); !piece.done; piece = await reader.read()) {
    onMoved();
    text += decoder.decode(piece.value, { stream: true });
  }
  return text + decoder.decode();
}

/**
 * Makes a call with `POST /api/rpc`. When it doesn't fit into one request it goes in parts, and over a relay so does a
 * large answer: made again with the same params after its line broke, the call goes on where it was. `relay` is the
 * connection when there is one.
 */
export async function postRpc(
  send: SendRequest,
  call: PostedCall,
  relay: { readonly isConnected: boolean } | null = null,
): Promise<PostedAnswer> {
  const { method, params, callId, stream, stepUpAssertion, onMoved } = call;
  /** Waits for a request or its answer. A relay that is still there has a reason of its own when that fails. */
  const over = async <T>(work: Promise<T>): Promise<T> => {
    try {
      return await work;
    } catch (err) {
      throw call.signal?.aborted || relay?.isConnected ? err : new NotReachedError(err);
    }
  };
  const sendRequest: SendRequest = (path, init) => over(send(path, init));
  const readAnswer = async (res: Response, onPiece?: () => void): Promise<PostedAnswer> => (
    { ok: res.ok, status: res.status, text: await over(readText(res, onPiece)) }
  );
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
  const partsOnTheWay = line.atOnce * line.partBytes;
  /** A request for one part. One that comes to no end on a line that seems to work is made again. */
  const sendPart = async <T>(path: string, init: RequestInit, read: (res: Response) => Promise<T>): Promise<T> => {
    const times = (key && partTimes.get(key)) ?? 1;
    const late = AbortSignal.timeout((PART_ANSWER_MS + sendingTimeMs(partsOnTheWay)) * times);
    try {
      const result = await read(await sendRequest(path, {
        headers: lineHeaders,
        ...init,
        signal: call.signal ? AbortSignal.any([call.signal, late]) : late,
      }));
      onMoved?.();
      return result;
    } catch (err) {
      if (key && late.aborted) partTimes.set(key, times * 2);
      throw err;
    }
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
  /** Tells the service that it needs to keep these parts no longer. */
  const letGo = (id: string): void => {
    void sendRequest(`${RPC_PARTS_PATH}?id=${id}`, { method: 'DELETE', headers: lineHeaders }).catch(() => {});
  };
  const endUpload = (): void => {
    const upload = key ? uploads.get(key) : undefined;
    if (!key || !upload) return;
    uploads.delete(key);
    letGo(upload.id);
  };

  const sendMissing = (upload: Upload): Promise<PostedAnswer | null> => moveParts(upload.missing, (part) => line.take(() => sendPart(
    `${RPC_PARTS_PATH}?id=${upload.id}&part=${part}&of=${upload.parts.length}`,
    { method: 'POST', body: upload.parts[part] ?? null },
    async (res) => {
      if (!res.ok) return readAnswer(res);
      upload.missing.delete(part);
      return null;
    },
  )));
  const getMissing = async (download: Download): Promise<PostedAnswer> => {
    const missing = [...download.parts.keys()].filter((part) => download.parts[part] === undefined);
    const refusal = await moveParts(missing, (part) => line.take(() => sendPart(
      `${RPC_PARTS_PATH}?id=${download.id}&part=${part}`,
      { method: 'GET' },
      async (res) => {
        if (!res.ok) return readAnswer(res);
        download.parts[part] = new Uint8Array(await over(res.arrayBuffer()));
        return null;
      },
    )));
    if (key) downloads.delete(key);
    if (refusal) return refusal;
    letGo(download.id);
    return { ...download.answer, text: joinedText(download.parts) };
  };

  const named = { method, ...(params !== undefined ? { params } : {}), ...(callId !== undefined ? { callId } : {}) };
  const text = JSON.stringify(named);
  const begun = key && downloads.get(key);
  if (begun && begun.text === text) {
    const answer = await getMissing(begun);
    if (answer.status !== 404) {
      endUpload();
      return answer;
    }
    if (!call.repeatable) throw new Error('The answer got lost');
  }

  const makeCall = async (body: string): Promise<PostedAnswer> => {
    const res = await sendRequest(stream ? `/api/rpc?stream=${stream}` : '/api/rpc', {
      method: 'POST',
      headers: callHeaders,
      body,
      ...(call.signal ? { signal: call.signal } : {}),
    });
    const answer = await readAnswer(res, res.status === ANSWER_LATER_STATUS ? undefined : onMoved);
    const parts = relay ? rpcPartsNamedIn(answer.text) : null;
    if (!parts) return answer;
    const download: Download = { ...parts, callId, text, answer, parts: new Array<Uint8Array | undefined>(parts.count).fill(undefined) };
    if (key) downloads.set(key, download);
    return getMissing(download);
  };

  const body = stepUpAssertion ? JSON.stringify({ ...named, stepUpAssertion }) : text;
  if (fitsOneRequest(body)) return makeCall(body);

  const upload = uploadOf(text, call, line.partBytes);
  for (;;) {
    upload.called = false;
    const refusal = await sendMissing(upload);
    if (refusal) return refusal;
    upload.called = true;
    const answer = await makeCall(JSON.stringify({ parts: { id: upload.id, count: upload.parts.length } }));
    const missing = missingPartsIn(answer);
    if (missing.length === 0) {
      // Asked for a passkey, nothing was done yet, and the call is made once more with it
      if (answer.status === 428) upload.called = false;
      else endUpload();
      return answer;
    }
    for (const part of missing) upload.missing.add(part);
  }
}
