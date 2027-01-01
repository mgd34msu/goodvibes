/**
 * GoodVibes on another computer, for something that can take hours over a slow line. No call has a time limit: it goes on
 * while the other side works on it. Once that has answered, a lost connection is made again until all is done or the
 * person stops it, and what was sent already is not sent again.
 */
import { open } from 'node:fs/promises';
import { isNotReached } from '@goodvibes/client-runtime';
import { callOtherService, RefusedThereError } from '@goodvibes/client-runtime/remote-service-call';
import { redactKnownValues } from '@goodvibes/redaction';
import { mayHaveArrived, NoAnswerError, requestsToOther, wasNeverSent } from '@goodvibes/sandbox';
import type { FileHere } from './handoff-folders.ts';

/** With base64 around it, it fits into what a service takes at once. */
const LARGEST_PIECE_BYTES = 1_500_000;
const FIRST_PIECE_BYTES = 256 * 1024;
const SMALLEST_PIECE_BYTES = 16 * 1024;
/** After a piece that took less a larger one follows, so that a fast line is not held up by many small calls. */
const QUICK_MS = 2_000;
/** After one that took longer a smaller one follows, so that a broken connection costs little. */
const SLOW_MS = 8_000;
/** How many files one call is about at the most. */
const FILES_AT_ONCE = 200;
const LONGEST_PAUSE_MS = 30_000;
/** What something in between says when it gets no answer there, or not right now. The numbers above 509 are Cloudflare's. */
const LATER: ReadonlySet<number> = new Set([408, 425, 429, 502, 503, 504, 520, 521, 522, 523, 524, 530]);

export interface PlaceOfComputer {
  readonly url: URL;
  /** The checked addresses of its host. */
  readonly addresses: readonly string[];
}

/** There is no connection at the moment. */
export class NoConnectionError extends Error {}

/** A file that was to be sent is not here any more. */
export class FileGoneError extends Error {}

export interface Sending {
  readonly sentBytes: number;
  readonly totalBytes: number;
}

interface Asked {
  /** Goes on until there is a connection again. Otherwise `NoConnectionError` tells that there is none. */
  readonly isPatient?: boolean | undefined;
}

const field = (value: unknown, name: string): unknown =>
  (value !== null && typeof value === 'object' && name in value ? (value as Record<string, unknown>)[name] : undefined);

function canComeBack(err: unknown): boolean {
  if (!(err instanceof RefusedThereError)) return err instanceof NoAnswerError || wasNeverSent(err) || isNotReached(err);
  return isNotReached(err) || (err.code === undefined && LATER.has(err.status ?? 0));
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal.addEventListener('abort', stop, { once: true });
  });
}

interface Unsent {
  readonly file: FileHere;
  received: number;
  isThere: boolean;
  /** Packing its pieces doesn't make them smaller. */
  isDense: boolean;
}

interface Piece {
  readonly one: Unsent;
  /** Missing when only the answer is wanted. */
  readonly dataBase64?: string | undefined;
  readonly isPacked?: boolean | undefined;
}

export class OtherComputer {
  private requests: ReturnType<typeof requestsToOther> | undefined;
  private wasReached = false;
  private isThere = true;
  private largestPiece = LARGEST_PIECE_BYTES;
  private pieceBytes = FIRST_PIECE_BYTES;

  constructor(
    /** Asked again after a lost connection: the computer can have another address by then. */
    private readonly find: (signal: AbortSignal) => Promise<PlaceOfComputer>,
    private readonly token: string,
    private readonly signal: AbortSignal,
    /** Hears when there is no connection, and when there is one again. */
    private readonly onConnection: (isThere: boolean) => void,
  ) {}

  /** Makes a call there that may be made again when its answer got lost. */
  call(method: string, params: unknown, asked: Asked = {}): Promise<unknown> {
    return this.goOn(async () => callOtherService(await this.line(), {
      method,
      params,
      token: this.token,
      signal: this.signal,
      mayHaveArrived,
      silenceMs: asked.isPatient === false ? 0 : undefined,
      onConnection: (isThere) => this.tell(isThere),
    }), asked);
  }

  private tell(isThere: boolean): void {
    if (isThere === this.isThere) return;
    this.isThere = isThere;
    this.onConnection(isThere);
  }

  /** Sends a text to an address of its own there, in one piece. */
  upload(path: string, body: string, headers: Readonly<Record<string, string>>): Promise<unknown> {
    return this.goOn(async () => {
      const response = await (await this.line())(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}`, ...headers },
        body,
        signal: this.signal,
      });
      const answer: unknown = await response.json().catch((err: unknown) => {
        if (response.ok) throw err;
      });
      if (response.ok) return answer;
      const [said, code] = [field(answer, 'message'), field(answer, 'code')];
      throw new RefusedThereError(
        `it answered HTTP ${response.status}`,
        response.status,
        typeof said === 'string' ? said : undefined,
        typeof code === 'string' ? code : undefined,
      );
    });
  }

  /**
   * Sends files as far as they aren't there. With `until`, it gives those that still have to go when that time has come or
   * there is no connection.
   */
  async send(files: readonly FileHere[], { until, onSending }: {
    readonly until?: number | undefined;
    readonly onSending?: ((sending: Sending) => void) | undefined;
  } = {}): Promise<readonly FileHere[]> {
    let left = files.map((file): Unsent => ({ file, received: 0, isThere: false, isDense: false }));
    const asked: Asked = { isPatient: until === undefined };
    const totalBytes = files.reduce((sum, { sizeBytes }) => sum + sizeBytes, 0);
    const tell = (): void => {
      left = left.filter((one) => !one.isThere);
      onSending?.({ sentBytes: totalBytes - left.reduce((sum, { file, received }) => sum + file.sizeBytes - received, 0), totalBytes });
    };
    try {
      for (let at = 0; at < files.length; at += FILES_AT_ONCE) {
        await this.sendPieces(left.slice(at, at + FILES_AT_ONCE).map((one) => ({ one })), asked);
      }
      tell();
      while (left.length > 0 && (until === undefined || performance.now() < until)) {
        await this.sendSome(left, asked);
        tell();
      }
    } catch (err) {
      if (until === undefined || !(err instanceof NoConnectionError)) throw err;
    }
    return left.filter((one) => !one.isThere).map(({ file }) => file);
  }

  private async sendSome(left: readonly Unsent[], asked: Asked): Promise<void> {
    const pieces: Piece[] = [];
    let bytes = 0;
    for (const one of left.slice(0, FILES_AT_ONCE)) {
      if (bytes >= this.pieceBytes) break;
      const piece = await readPart(one.file, one.received, this.pieceBytes - bytes);
      bytes += piece.length;
      const packed = one.isDense || piece.length === 0 ? piece : await Bun.zstdCompress(piece);
      one.isDense ||= packed.length > piece.length * 0.9;
      pieces.push({ one, dataBase64: (one.isDense ? piece : packed).toString('base64'), isPacked: !one.isDense });
    }
    const since = performance.now();
    try {
      await this.sendPieces(pieces, asked);
    } catch (err) {
      // Something in between takes less at once.
      if (!(err instanceof RefusedThereError) || err.status !== 413 || this.pieceBytes <= SMALLEST_PIECE_BYTES) throw err;
      this.largestPiece = this.pieceBytes = Math.max(SMALLEST_PIECE_BYTES, Math.floor(this.pieceBytes / 2));
      return;
    }
    const tookMs = performance.now() - since;
    if (tookMs < QUICK_MS) this.pieceBytes = Math.min(this.largestPiece, this.pieceBytes * 2);
    else if (tookMs > SLOW_MS) this.pieceBytes = Math.max(SMALLEST_PIECE_BYTES, Math.floor(this.pieceBytes / 2));
  }

  private async sendPieces(pieces: readonly Piece[], asked: Asked): Promise<void> {
    const answer = await this.call('session.handoff.files', {
      pieces: pieces.map(({ one: { file: { sha256, sizeBytes }, received }, dataBase64, isPacked }) => ({
        file: sha256, sizeBytes, offset: received, ...(dataBase64 === undefined ? {} : { dataBase64 }), ...(isPacked ? { isPacked } : {}),
      })),
    }, asked);
    const files = field(answer, 'files');
    if (!Array.isArray(files) || files.length !== pieces.length) throw new Error('The other computer gave an answer that makes no sense.');
    for (const [i, { one }] of pieces.entries()) {
      one.isThere = field(files[i], 'sha256') === one.file.sha256;
      one.received = Number(field(files[i], 'received')) || 0;
    }
  }

  private async line(): Promise<ReturnType<typeof requestsToOther>> {
    this.requests ??= requestsToOther({ name: 'The other computer', ...await this.find(this.signal), keepsConnection: true });
    return this.requests;
  }

  private async goOn(request: () => Promise<unknown>, { isPatient = true }: Asked = {}): Promise<unknown> {
    for (let tries = 0; ; tries += 1) {
      try {
        const answer = await request();
        this.wasReached = true;
        this.tell(true);
        return answer;
      } catch (err) {
        this.signal.throwIfAborted();
        const isLost = canComeBack(err);
        if (!isLost || !this.wasReached) {
          this.wasReached ||= err instanceof RefusedThereError;
          throw this.withoutToken(err);
        }
        this.requests = undefined;
        this.tell(false);
        if (!isPatient) throw new NoConnectionError();
        await pause(Math.min(LONGEST_PAUSE_MS, 500 * 2 ** Math.min(tries, 10)), this.signal);
      }
    }
  }

  private withoutToken(err: unknown): unknown {
    const clean = (text: string): string => redactKnownValues(text, [this.token]);
    if (!(err instanceof RefusedThereError)) return err instanceof Error && err.message.includes(this.token) ? new Error(clean(err.message)) : err;
    return new RefusedThereError(clean(err.message), err.status, err.said && clean(err.said), err.code);
  }
}

async function readPart({ path, sizeBytes }: FileHere, from: number, most: number): Promise<Buffer<ArrayBuffer>> {
  const length = Math.min(most, sizeBytes - from);
  const file = await open(path, 'r').catch((err: unknown) => {
    throw err instanceof Error && 'code' in err && err.code === 'ENOENT' ? new FileGoneError() : err;
  });
  try {
    const { buffer, bytesRead } = await file.read(Buffer.allocUnsafe(length), 0, length, from);
    if (bytesRead === 0 && length > 0) throw new Error('A file of the chat got shorter while it was sent.');
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

/** Why the other computer did not take the chat, for the person who sent it. */
export function whyNotTaken(err: unknown): string {
  if (!(err instanceof RefusedThereError)) {
    const why = err instanceof Error ? err.message : String(err);
    return isNotReached(err) || err instanceof NoAnswerError ? `${why.replace(/\.?$/, '.')} The chat stays here.` : why;
  }
  if (err.status === 401) return 'The other computer does not accept this token.';
  return err.said ?? `The other computer refused this: ${err.message}.`;
}
