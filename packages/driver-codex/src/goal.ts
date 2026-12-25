/** The goal of a thread. Until it is reached Codex begins one turn after the other by itself. */
import type { CodexAppServer } from './app-server.ts';
import { record, type Fields } from './fields.ts';

/** How long Codex may take to begin the next turn; it does so within milliseconds. */
export const NEXT_TURN_WAIT_MS = 5_000;
const GOAL_TIMEOUT_MS = 10_000;

const isRunning = (goal: unknown): boolean => record(goal)?.['status'] === 'active';

export class CodexGoal {
  /** `undefined` while Codex has said nothing about a goal, as in most threads. */
  private known: boolean | undefined;

  constructor(private readonly server: CodexAppServer) {}

  get isActive(): boolean {
    return this.known === true;
  }

  note(method: string, params: Fields): void {
    if (method === 'thread/goal/updated') this.known = isRunning(params['goal']);
    else if (method === 'thread/goal/cleared') this.known = false;
  }

  /** Asks Codex when it has not said it. */
  async isActiveIn(threadId: string): Promise<boolean> {
    if (this.known === undefined) {
      const answer = await this.server.request('thread/goal/get', { threadId }, { timeoutMs: GOAL_TIMEOUT_MS }).catch(() => undefined);
      this.known ??= isRunning(record(answer)?.['goal']);
    }
    return this.isActive;
  }

  async pause(threadId: string): Promise<void> {
    await this.server.request('thread/goal/set', { threadId, status: 'paused' }, { timeoutMs: GOAL_TIMEOUT_MS })
      .then(() => { this.known = false; }, () => {});
  }
}
