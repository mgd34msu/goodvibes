/** The thread that reads what is long about a command. No conversation may stand still meanwhile. */
import type { Answers, Asked } from './never-run-thread.ts';
import { readToItsEnd } from './policy-gate-eval.ts';
import { walkForAnother } from './shell-ast/command-walk.ts';
import { Memory } from './shell-ast/remembered.ts';

declare const self: {
  onmessage: ((event: MessageEvent<Asked>) => void) | null;
  postMessage(answer: Answers[keyof Answers]): void;
};

const memory = new Memory();

self.onmessage = ({ data }) => self.postMessage(data.kind === 'walk' ? walkForAnother(data.about, memory) : readToItsEnd(data.about, memory));
