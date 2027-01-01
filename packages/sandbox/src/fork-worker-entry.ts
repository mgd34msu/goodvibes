/** The thread that waits for what programs start on macOS: some processes run for less than a millisecond, and GoodVibes itself may be busy then. */
import { dlopen, FFIType } from 'bun:ffi';
import { BEGUN, ForkWatch, SENT, type Beginning } from './mac-fork-watch.ts';

/** After `begin`, each does what `ForkWatch` does under its name; `look` is its `noteLook`. */
export type ForkMessage =
  | { readonly kind: 'begin'; readonly beginning: Beginning }
  | { readonly kind: 'follow'; readonly id: string; readonly pid: number; readonly own: bigint }
  | { readonly kind: 'look'; readonly pid: number; readonly own: bigint }
  | { readonly kind: 'forget'; readonly id: string }
  | { readonly kind: 'running'; readonly ending: readonly string[] }
  | { readonly kind: 'end' };

/** To `running`. */
export type ForkAnswer = ReturnType<ForkWatch['running']>;

declare const self: {
  /** The first is the memory that `SENT` and `BEGUN` are about. */
  onmessage: ((event: MessageEvent<Int32Array | ForkMessage>) => void) | null;
  postMessage(answer: ForkAnswer): void;
};

/** `QOS_CLASS_USER_INTERACTIVE` */
const FIRST = 0x21;

/** This thread does next to nothing, but that has to happen at once, also while a build keeps every processor busy. */
function goFirst(): void {
  try {
    dlopen('/usr/lib/libSystem.B.dylib', { pthread_set_qos_class_self_np: { args: [FFIType.u32, FFIType.i32], returns: FFIType.i32 } })
      .symbols.pthread_set_qos_class_self_np(FIRST, 0);
  } catch {
    // Then it takes its turn.
  }
}

let counts: Int32Array | undefined;
let watch: ForkWatch | undefined;
let received = 0;
let onMessage: (() => void) | undefined;

function heed(message: ForkMessage): void {
  switch (message.kind) {
    case 'begin':
      watch = new ForkWatch(message.beginning);
      if (counts) {
        Atomics.add(counts, BEGUN, 1);
        Atomics.notify(counts, BEGUN);
      }
      break;
    case 'follow': watch?.follow(message.id, message); break;
    case 'look': watch?.noteLook(message); break;
    case 'forget': watch?.forget(message.id); break;
    case 'running': self.postMessage(watch?.running(message.ending) ?? []); break;
    case 'end':
      watch?.end();
      watch = undefined;
      break;
  }
}

async function run(shared: Int32Array): Promise<never> {
  counts = shared;
  goFirst();
  for (;;) {
    // Messages only come while nothing is waited for. Each is counted before it is sent and before this thread is woken.
    while (!watch || received < Atomics.load(shared, SENT)) await new Promise<void>((resolve) => { onMessage = resolve; });
    watch.wait();
  }
}

self.onmessage = ({ data }) => {
  if (data instanceof Int32Array) return void run(data);
  received += 1;
  heed(data);
  onMessage?.();
};
