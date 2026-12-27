import { randomBytes } from 'node:crypto';
import {
  isRpcPartsId,
  MAX_RPC_PARTS,
  RPC_RESEND_WITHIN_MS,
  rpcPartsNamedIn,
  unrefTimer,
  type RpcParts,
} from '@goodvibes/contracts';
import { hasRoom, hasRoomForText, LONGEST_TEXT, noRoomText, readJsonBytes, roomForGrowing } from '@goodvibes/sandbox';

/** When memory runs out, a call that nobody has gone on with for so long is let go of, so that another one has room. */
const QUIET_MS = 60_000;

interface Held {
  readonly parts: (Uint8Array | undefined)[];
  bytes: number;
  usedAt: number;
  /** Of a call that still comes in: whether there is memory for so much of it. An answer has none. */
  readonly hasRoom?: ((bytes: number) => boolean) | undefined;
}

export type ReadCall =
  | { readonly ok: true; readonly call: unknown }
  | { readonly ok: false; readonly refusal: Response };

const refuse = (status: number, code: string, message: string, more: Record<string, unknown> = {}): Response =>
  Response.json({ ok: false, code, message, ...more }, { status });

/** Reads the call that a body is. */
export async function readCall(body: readonly Uint8Array[]): Promise<ReadCall> {
  try {
    return { ok: true, call: await readJsonBytes(body) };
  } catch {
    return { ok: false, refusal: refuse(400, 'INVALID_JSON', 'Malformed JSON body') };
  }
}

/** The calls that came over a relay. They were read already, for the checks there. */
export const callOfRequest = new WeakMap<Request, unknown>();

/**
 * The parts of calls that don't fit into one request, and those of large answers over a relay, see `RPC_PARTS_PATH`,
 * until the client is done with them or gives up.
 */
class RpcPartsStore {
  /** The one used last stands last. */
  private readonly held = new Map<string, Held>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** Takes in one part of a call. */
  add(id: string, index: number, count: number, part: Uint8Array): Response {
    if (
      !isRpcPartsId(id)
      || !Number.isSafeInteger(count) || count > MAX_RPC_PARTS
      || !Number.isSafeInteger(index) || index < 0 || index >= count
    ) {
      return refuse(400, 'INVALID_PARAMS', 'A part needs an id, its number and how many there are');
    }
    const known = this.held.get(id);
    const call = known ?? { parts: new Array<Uint8Array | undefined>(count).fill(undefined), bytes: 0, usedAt: 0, hasRoom: roomForGrowing() };
    if (call.parts.length !== count) return refuse(400, 'INVALID_PARAMS', 'The parts of a call must agree on how many there are');
    const bytes = call.bytes + part.byteLength - (call.parts[index]?.byteLength ?? 0);
    // Only the last part is shorter than the others, so the first one that comes tells how much there will be
    const atLeast = index === count - 1 ? bytes : (count - 1) * part.byteLength;
    const fits = known ? call.hasRoom?.(bytes) : hasRoom(atLeast);
    if (fits === false && !this.makeRoom(id, known ? bytes : atLeast)) {
      this.forget(id);
      return refuse(413, 'PAYLOAD_TOO_LARGE', noRoomText(Math.max(bytes, atLeast)));
    }
    call.parts[index] = part;
    call.bytes = bytes;
    this.keep(id, call);
    return Response.json({ ok: true });
  }

  /** The call that the body of a request stands for: the body itself, or the parts it names. */
  async read(body: readonly Uint8Array[]): Promise<ReadCall> {
    const bytes = body.reduce((sum, { byteLength }) => sum + byteLength, 0);
    const named = bytes > 200 ? null : rpcPartsNamedIn(Buffer.concat(body).toString('utf8'));
    if (!named) return readCall(body);
    const held = this.held.get(named.id)?.parts;
    const parts = held?.length === named.count ? held : new Array<Uint8Array | undefined>(named.count).fill(undefined);
    const missing = [...parts.keys()].filter((index) => parts[index] === undefined);
    return missing.length === 0
      ? readCall(parts.filter((part) => part !== undefined))
      : { ok: false, refusal: refuse(409, 'PARTS_MISSING', 'Parts of this message did not arrive', { missing }) };
  }

  /** Keeps an answer for its client to get in parts. Null when it is small enough to go as it is. */
  hold(answer: Uint8Array, partBytes: number): RpcParts | null {
    const count = Math.ceil(answer.byteLength / partBytes);
    if (count <= 2 || count > MAX_RPC_PARTS) return null;
    const id = randomBytes(24).toString('base64url');
    const parts = Array.from({ length: count }, (_, index) => answer.subarray(index * partBytes, (index + 1) * partBytes));
    this.keep(id, { parts, bytes: answer.byteLength, usedAt: 0 });
    return { id, count };
  }

  /** One part of an answer. */
  get(id: string, index: number): Response {
    const held = this.held.get(id);
    const part = held?.parts[index];
    if (!held || !part) return refuse(404, 'PARTS_GONE', 'The rest of this answer is no longer there. Try again.');
    this.keep(id, held);
    return new Response(new Uint8Array(part), { headers: { 'content-type': 'application/octet-stream' } });
  }

  forget(id: string): Response {
    this.held.delete(id);
    return Response.json({ ok: true });
  }

  private keep(id: string, held: Held): void {
    held.usedAt = Date.now();
    this.held.delete(id);
    this.held.set(id, held);
    this.clearLater();
  }

  /**
   * Whether there is memory for a call of this size once quiet ones are let go of, those that waited longest first. Where
   * a client is still there, it hears what is missing and sends it again. An answer can't be had again, so it stays.
   */
  private makeRoom(forId: string, bytes: number): boolean {
    if (bytes >= LONGEST_TEXT) return false;
    const goes: string[] = [];
    let freed = 0;
    for (const [id, held] of this.held) {
      if (hasRoomForText(bytes, freed)) break;
      if (id === forId || !held.hasRoom || Date.now() - held.usedAt < QUIET_MS) continue;
      goes.push(id);
      freed += held.bytes;
    }
    if (!hasRoomForText(bytes, freed)) return false;
    for (const id of goes) this.forget(id);
    return true;
  }

  /** What nobody goes on with is cleared away once its client has given up. */
  private clearLater(): void {
    const [oldest] = this.held.values();
    if (this.timer !== undefined || !oldest) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      for (const [id, { usedAt }] of [...this.held]) {
        if (Date.now() - usedAt >= RPC_RESEND_WITHIN_MS) this.forget(id);
      }
      this.clearLater();
    }, Math.max(0, oldest.usedAt + RPC_RESEND_WITHIN_MS - Date.now()));
    unrefTimer(this.timer);
  }
}

export const rpcParts = new RpcPartsStore();
