import { randomBytes } from 'node:crypto';
import {
  isRpcPartsId,
  MAX_RPC_CALL_BYTES,
  MAX_RPC_PARTS,
  RPC_RESEND_WITHIN_MS,
  rpcPartsNamedIn,
  unrefTimer,
  type RpcParts,
} from '@goodvibes/contracts';

/** What the parts of all unfinished calls and answers may take together. */
export const MAX_HELD_BYTES = 3 * MAX_RPC_CALL_BYTES;

interface Held {
  readonly parts: (Uint8Array | undefined)[];
  bytes: number;
  usedAt: number;
}

export type RpcBody =
  | { readonly ok: true; readonly body: Uint8Array }
  | { readonly ok: false; readonly refusal: Response };

const refuse = (status: number, code: string, message: string, more: Record<string, unknown> = {}): Response =>
  Response.json({ ok: false, code, message, ...more }, { status });

/**
 * The parts of calls that don't fit into one request, and those of large answers over a relay, see `RPC_PARTS_PATH`,
 * until the client is done with them or gives up.
 */
class RpcPartsStore {
  /** The one used last stands last. */
  private readonly held = new Map<string, Held>();
  private heldBytes = 0;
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
    const call = this.held.get(id) ?? { parts: new Array<Uint8Array | undefined>(count).fill(undefined), bytes: 0, usedAt: 0 };
    if (call.parts.length !== count) return refuse(400, 'INVALID_PARAMS', 'The parts of a call must agree on how many there are');
    const more = part.byteLength - (call.parts[index]?.byteLength ?? 0);
    if (call.bytes + more > MAX_RPC_CALL_BYTES) return refuse(413, 'PAYLOAD_TOO_LARGE', 'RPC body exceeds limit');
    call.parts[index] = part;
    call.bytes += more;
    this.heldBytes += more;
    this.keep(id, call);
    return Response.json({ ok: true });
  }

  /** The call that the body of a request stands for: the body itself, or the parts it names. */
  read(body: Uint8Array): RpcBody {
    const named = body.byteLength > 200 ? null : rpcPartsNamedIn(new TextDecoder().decode(body));
    if (!named) return { ok: true, body };
    const held = this.held.get(named.id)?.parts;
    const parts = held?.length === named.count ? held : new Array<Uint8Array | undefined>(named.count).fill(undefined);
    const missing = [...parts.keys()].filter((index) => parts[index] === undefined);
    return missing.length === 0
      ? { ok: true, body: Buffer.concat(parts.filter((part) => part !== undefined)) }
      : { ok: false, refusal: refuse(409, 'PARTS_MISSING', 'Parts of this message did not arrive', { missing }) };
  }

  /** Keeps an answer for its client to get in parts. Null when it is small enough to go as it is, or too large to keep. */
  hold(answer: Uint8Array, partBytes: number): RpcParts | null {
    const count = Math.ceil(answer.byteLength / partBytes);
    if (count <= 2 || count > MAX_RPC_PARTS || answer.byteLength > MAX_HELD_BYTES) return null;
    const id = randomBytes(24).toString('base64url');
    const parts = Array.from({ length: count }, (_, index) => answer.subarray(index * partBytes, (index + 1) * partBytes));
    this.heldBytes += answer.byteLength;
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
    this.heldBytes -= this.held.get(id)?.bytes ?? 0;
    this.held.delete(id);
    return Response.json({ ok: true });
  }

  private keep(id: string, held: Held): void {
    held.usedAt = Date.now();
    this.held.delete(id);
    this.held.set(id, held);
    this.makeRoom();
    this.clearLater();
  }

  /** Lets go of what waited longest. If its client is still there, it hears what is missing and sends it again. */
  private makeRoom(): void {
    for (const id of [...this.held.keys()]) {
      if (this.heldBytes <= MAX_HELD_BYTES) return;
      this.forget(id);
    }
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
