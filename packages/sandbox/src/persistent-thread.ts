/** A thread that stays for the next question. */
import { endThread, keepGoingFor, startThread } from './thread-lifecycle.ts';
import { unrefTimer } from './spawn.ts';

/** Asks one thread after another question and gets the answers in the same order. The first question starts the thread. */
export class KeptThread<Question, Answer> {
  private worker: Worker | undefined;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private asked: Pick<ReturnType<typeof Promise.withResolvers<Answer>>, 'resolve' | 'reject'>[] = [];

  /** After `idleMs` without a question the thread and its memory are given back. Without the number it stays. */
  constructor(private readonly file: () => string | URL, private readonly idleMs?: number | undefined) {}

  /** Fails when the thread fails. The next question starts a new one. */
  ask(question: Question): Promise<Answer> {
    clearTimeout(this.idle);
    this.worker ??= this.start();
    // Only an answer is worth waiting for before the program ends.
    keepGoingFor(this.worker, true);
    this.worker.postMessage(question);
    const answer = Promise.withResolvers<Answer>();
    this.asked.push(answer);
    return answer.promise;
  }

  private start(): Worker {
    const worker = startThread(this.file());
    worker.onmessage = ({ data }: MessageEvent<Answer>) => {
      if (this.worker !== worker) return;
      this.asked.shift()?.resolve(data);
      if (this.asked.length > 0) return;
      keepGoingFor(worker, false);
      if (this.idleMs === undefined) return;
      this.idle = setTimeout(() => this.end(worker), this.idleMs);
      unrefTimer(this.idle);
    };
    worker.onerror = ({ message }) => this.end(worker, new Error(message));
    return worker;
  }

  private end(worker: Worker, problem?: Error): void {
    if (this.worker !== worker) return;
    clearTimeout(this.idle);
    this.worker = undefined;
    void endThread(worker);
    const unanswered = this.asked;
    this.asked = [];
    for (const { reject } of unanswered) reject(problem);
  }
}
