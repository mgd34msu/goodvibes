/**
 * What GoodVibes starts in a terminal of an OpenCode on another computer: a program that listens there, for that
 * computer only, and passes each request on to GoodVibes through the terminal. OpenCode keeps what a terminal
 * shows and hands it to whoever opens it, so both ends agree on a key first and only write what nobody else can read.
 */
import type * as Crypto from 'node:crypto';
import { piecesOfBody } from '@goodvibes/sandbox';

/** What a frame is, beside the two that `openTalk` uses itself. */
export const FRAME = {
  /** To the program: the secret to ask for and the port wished for. From it: the port it has. */
  setup: 2,
  /** Begins a request, or the answer to it. */
  head: 3,
  data: 4,
  end: 5,
  /** The request was given up, or the answer broke off. */
  stop: 6,
} as const;

/** The most a frame of a request or an answer carries. */
export const PIECE_BYTES = 16 * 1024;

export interface TalkSetup {
  readonly crypto: typeof Crypto;
  readonly isFar: boolean;
  readonly write: (line: string) => void;
  /** Both have the key: from now on something can be sent. */
  readonly onBegun: () => void;
  readonly onFrame: (type: number, id: number, payload: Buffer) => void;
  /** The other end has not been heard for a minute. */
  readonly onSilent: () => void;
}

export interface Talk {
  readonly greet: () => void;
  /** Takes what the terminal hands over. Throws when some of it is missing. */
  readonly read: (text: string) => void;
  /** Resolves when it is on its way, which waits while much of what was sent before is not read yet. */
  readonly send: (type: number, id: number, payload?: string | Uint8Array) => Promise<void>;
  readonly close: () => void;
}

/** One end of the talk. It is also a part of the program's text, so it uses nothing from outside itself. */
export function openTalk({ crypto, isFar, write, onBegun, onFrame, onSilent }: TalkSetup): Talk {
  const ACK = 0;
  const BEAT = 1;
  const UNREAD_BYTES = 256 * 1024;
  const BEAT_MS = 10_000;
  const MISSED_BEATS = 6;
  const TAG_BYTES = 16;
  const own = crypto.createECDH('prime256v1');
  const greeting = `goodvibes:${own.generateKeys('base64')}\n`;
  const waiting: { readonly type: number; readonly id: number; readonly payload: Uint8Array; readonly done: () => void }[] = [];
  let keys: { readonly writes: Buffer; readonly reads: Buffer } | undefined;
  let written = 0;
  let read = 0;
  let unread = 0;
  let unsaid = 0;
  let missed = 0;
  let line = '';

  // Counted, so that a frame that is lost, doubled or changed is noticed with the next one.
  const nonce = (count: number): Buffer => {
    const bytes = Buffer.alloc(12);
    bytes.writeUIntBE(count, 6, 6);
    return bytes;
  };
  const put = (type: number, id: number, payload: Uint8Array): void => {
    if (!keys) throw new Error('nothing can be sent yet');
    const cipher = crypto.createCipheriv('aes-256-gcm', keys.writes, nonce(written++));
    const head = Buffer.alloc(5);
    head.writeUInt8(type, 0);
    head.writeUInt32BE(id, 1);
    write(`${Buffer.concat([cipher.update(head), cipher.update(payload), cipher.final(), cipher.getAuthTag()]).toString('base64')}\n`);
  };
  const putWaiting = (): void => {
    while (unread < UNREAD_BYTES) {
      const next = waiting.shift();
      if (!next) return;
      unread += next.payload.length;
      put(next.type, next.id, next.payload);
      next.done();
    }
  };
  const begin = (theirs: string): void => {
    const both = Buffer.from(crypto.hkdfSync('sha256', own.computeSecret(theirs, 'base64'), '', 'goodvibes', 64));
    const [far, near] = [both.subarray(0, 32), both.subarray(32)];
    keys = isFar ? { writes: far, reads: near } : { writes: near, reads: far };
    onBegun();
  };
  const take = (said: string): void => {
    if (!keys) {
      // Before it a shell can have said something of its own.
      const theirs = /^goodvibes:([\w+/=]+)$/.exec(said)?.[1];
      if (theirs) begin(theirs);
      return;
    }
    const bytes = Buffer.from(said, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', keys.reads, nonce(read++), { authTagLength: TAG_BYTES });
    decipher.setAuthTag(bytes.subarray(-TAG_BYTES));
    const frame = Buffer.concat([decipher.update(bytes.subarray(0, -TAG_BYTES)), decipher.final()]);
    const type = frame.readUInt8(0);
    const id = frame.readUInt32BE(1);
    if (type === ACK) {
      unread -= id;
      putWaiting();
      return;
    }
    if (type === BEAT) return;
    const payload = frame.subarray(5);
    unsaid += payload.length;
    if (unsaid >= UNREAD_BYTES / 4) {
      put(ACK, unsaid, Buffer.alloc(0));
      unsaid = 0;
    }
    onFrame(type, id, payload);
  };
  const beat = setInterval(() => {
    missed += 1;
    if (missed > MISSED_BEATS) onSilent();
    else if (keys) put(BEAT, 0, Buffer.alloc(0));
  }, BEAT_MS);
  if (!isFar) beat.unref();

  return {
    greet: () => { write(greeting); },
    read: (text) => {
      missed = 0;
      const [first = '', ...more] = text.split('\n');
      line += first;
      for (const next of more) {
        const said = line.trim();
        line = next;
        if (said) take(said);
      }
    },
    send: (type, id, payload = '') => new Promise((resolve) => {
      waiting.push({ type, id, payload: typeof payload === 'string' ? Buffer.from(payload) : payload, done: resolve });
      putWaiting();
    }),
    close: () => { clearInterval(beat); },
  };
}

/** Runs in OpenCode's own Bun over there. */
export const FAR_PROGRAM = `
const crypto = process.getBuiltinModule('node:crypto');
const { stdin, stdout } = process;
stdin.setRawMode(true);
const openTalk = ${openTalk.toString()};
const piecesOfBody = ${piecesOfBody.toString()};
const requests = new Map();
let last = 0;
let secret;

const listen = (port, triesLeft) => {
  try {
    const { port: got } = Bun.serve({ hostname: '127.0.0.1', port, idleTimeout: 0, development: false, maxRequestBodySize: Number.MAX_SAFE_INTEGER, fetch: take });
    talk.send(${FRAME.setup}, 0, JSON.stringify({ port: got }));
  } catch {
    // The one before it may still have the port.
    if (triesLeft > 0) setTimeout(listen, 100, port, triesLeft - 1);
    else listen(0, 5);
  }
};

const isKnown = (given) => {
  const said = Buffer.from(given ?? '');
  return said.length === secret.length && crypto.timingSafeEqual(said, secret);
};

const passOn = async (id, body) => {
  if (body) for await (const chunk of piecesOfBody(body)) {
    for (let at = 0; at < chunk.length; at += ${PIECE_BYTES}) await talk.send(${FRAME.data}, id, chunk.subarray(at, at + ${PIECE_BYTES}));
  }
  await talk.send(${FRAME.end}, id);
};

const take = (request) => {
  if (!isKnown(request.headers.get('authorization'))) return new Response(null, { status: 401 });
  const id = ++last;
  const stop = () => { if (requests.delete(id)) void talk.send(${FRAME.stop}, id); };
  const { promise, resolve } = Promise.withResolvers();
  const body = new ReadableStream({
    start: (out) => { requests.set(id, { out, begin: (head) => resolve(new Response(body, head)) }); },
    cancel: stop,
  });
  request.signal.addEventListener('abort', stop);
  void talk.send(${FRAME.head}, id, JSON.stringify({ path: new URL(request.url).pathname, method: request.method, headers: [...request.headers] }));
  passOn(id, request.body).catch(stop);
  return promise;
};

const talk = openTalk({
  crypto,
  isFar: true,
  write: (line) => { stdout.write(line); },
  onBegun: () => {},
  onSilent: () => process.exit(),
  onFrame: (type, id, payload) => {
    if (type === ${FRAME.setup}) {
      const asked = JSON.parse(payload.toString());
      secret = Buffer.from(asked.secret);
      listen(asked.port, 20);
      return;
    }
    const request = requests.get(id);
    if (!request) return;
    if (type === ${FRAME.head}) request.begin(JSON.parse(payload.toString()));
    if (type === ${FRAME.data}) request.out.enqueue(payload);
    if (type === ${FRAME.end} || type === ${FRAME.stop}) requests.delete(id);
    if (type === ${FRAME.end}) request.out.close();
    if (type === ${FRAME.stop}) request.out.error(new Error('GoodVibes has ended the answer.'));
  },
});
stdin.on('data', (chunk) => {
  try { talk.read(chunk.toString('latin1')); } catch { process.exit(); }
});
stdin.on('end', () => process.exit());
talk.greet();
`;

/**
 * Starts it with the program OpenCode itself runs as, which is the shell's parent. It is the same command for
 * every computer; what it is to do stands in the environment, which OpenCode neither shows nor writes down.
 */
export const FAR_COMMAND = {
  command: '/bin/sh',
  args: ['-c', 'program=/proc/$PPID/exe; [ -e "$program" ] || program=$(ps -o comm= -p "$PPID"); exec "$program" -e \'eval(process.env.GOODVIBES_PROGRAM)\''],
  // No settings of a project count there.
  cwd: '/',
  env: { BUN_BE_BUN: '1', GOODVIBES_PROGRAM: FAR_PROGRAM },
} as const;
