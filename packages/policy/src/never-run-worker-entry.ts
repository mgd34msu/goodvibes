/** The thread that reads what is long about a command. No conversation may stand still meanwhile. */
import type { Answers, Asked } from './never-run-thread.ts';
import { readForAny, readToItsEnd } from './policy-gate-eval.ts';
import { walkForAnother } from './shell-ast/command-walk.ts';
import { withOwnParenMemos } from './shell-ast/delimiter-memo.ts';
import { Memory } from './shell-ast/judgment-cache.ts';

declare const self: {
  onmessage: ((event: MessageEvent<Asked>) => void) | null;
  postMessage(answer: Answers[keyof Answers]): void;
};

/** What a long script needed can be hundreds of megabytes. When nothing else is asked for so long, the thread gives them back. */
const TIDIES_AFTER_MS = 1_000;

let memory = new Memory();
let tidying: ReturnType<typeof setTimeout> | undefined;

self.onmessage = ({ data }) => {
  clearTimeout(tidying);
  if (data.isFirst) memory = memory.forNext();
  // How much of a text was gone through counts for one question, not for all that ever come here.
  self.postMessage(withOwnParenMemos(() => {
    if (data.kind === 'walk') return walkForAnother(data.about, memory);
    return data.kind === 'values' ? readToItsEnd(data.about, memory) : readForAny(data.about, memory);
  }));
  tidying = setTimeout(() => Bun.gc(true), TIDIES_AFTER_MS);
};
