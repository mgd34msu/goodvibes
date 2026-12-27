/** The thread that reads a long command or script to its end for what is never run. No conversation may stand still meanwhile. */
import { readToItsEnd, type LongCheck, type LongCheckAnswer } from './policy-gate-eval.ts';

declare const self: {
  onmessage: ((event: MessageEvent<LongCheck>) => void) | null;
  postMessage(answer: LongCheckAnswer): void;
};

self.onmessage = ({ data }) => self.postMessage(readToItsEnd(data));
