import { orAborted } from './sign-in-flow.ts';

/** How long an answer nobody waited for any more is good for whoever looks next. */
const LATE_ANSWER_KEPT_MS = 10_000;

interface Running<T> {
  readonly answer: Promise<T>;
  readonly stop: AbortController;
  waiting: number;
}

/**
 * A question to a program, asked once at a time however many want the answer. The program has as long as it
 * needs; who cannot wait that long goes on without the answer and joins the same question later.
 */
export class SharedQuestion<T> {
  private running: Running<T> | undefined;
  private late: { readonly answer: T; readonly at: number } | undefined;

  constructor(private readonly ask: (signal: AbortSignal) => Promise<T>) {}

  /** Undefined when there is no answer after `waitMs`. */
  async within(waitMs: number): Promise<{ readonly answer: T } | undefined> {
    const { late } = this;
    this.late = undefined;
    if (late && performance.now() - late.at < LATE_ANSWER_KEPT_MS) return late;
    const running = this.running ?? this.begin();
    running.waiting += 1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLong = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), waitMs); });
    try {
      return await Promise.race([running.answer.then((answer) => ({ answer })), tooLong]);
    } finally {
      clearTimeout(timer);
      running.waiting -= 1;
    }
  }

  /** Waits for the answer until `signal` ends that. With the last who waits like this the question ends too. */
  async answered(signal: AbortSignal | undefined): Promise<T> {
    const running = this.running ?? this.begin();
    running.waiting += 1;
    try {
      return await orAborted(running.answer, signal);
    } finally {
      running.waiting -= 1;
      if (running.waiting === 0 && this.running === running) this.stop();
    }
  }

  /** What is asked is of no use any more, and the program ends. */
  stop(): void {
    this.late = undefined;
    const { running } = this;
    this.running = undefined;
    running?.stop.abort();
  }

  private begin(): Running<T> {
    const stop = new AbortController();
    const running: Running<T> = { answer: this.ask(stop.signal), stop, waiting: 0 };
    this.running = running;
    const end = (): void => { if (this.running === running) this.running = undefined; };
    running.answer.then((answer) => {
      if (this.running === running && running.waiting === 0) this.late = { answer, at: performance.now() };
      end();
    }, end);
    return running;
  }
}

/** Questions of which only one with the same name is on its way at a time. Each ends with the last who waits for it. */
export class SharedQuestions<T> {
  private readonly asked = new Map<string, SharedQuestion<T>>();

  /** The one with this name that is on its way. */
  underWay(name: string): SharedQuestion<T> | undefined {
    return this.asked.get(name);
  }

  /** Asks anew. Who comes from now on waits for this one. */
  ask(name: string, ask: (signal: AbortSignal) => Promise<T>): SharedQuestion<T> {
    const question = new SharedQuestion<T>(async (signal) => {
      const isOver = (): void => { if (this.asked.get(name) === question) this.asked.delete(name); };
      signal.addEventListener('abort', isOver, { once: true });
      try {
        return await ask(signal);
      } finally {
        isOver();
      }
    });
    this.asked.set(name, question);
    return question;
  }
}
