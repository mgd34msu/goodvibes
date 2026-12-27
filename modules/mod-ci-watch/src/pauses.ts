import type { Database } from 'bun:sqlite';
import { AskedTooOftenError } from '@goodvibes/contracts';

/** Why a forge is not asked now, without a full stop, and until when. */
export interface CiPause {
  readonly why: string;
  readonly until: number;
}

interface Pause extends CiPause {
  readonly since: number;
  /** How long it was made here, as the forge did not say. */
  readonly ownMs: number | undefined;
  readonly isForToken: boolean;
}

interface PauseRow extends CiPause {
  readonly asker: string;
  readonly since: number;
  readonly own_ms: number | null;
  readonly is_for_token: number;
}

const FIRST_OWN_MS = 60_000;
const LONGEST_OWN_MS = 60 * 60_000;

/**
 * A forge that was asked too often says until when it won't answer. Nothing is asked until then with the same token
 * there (the asker), also after a restart. Where it doesn't say, the pause is a minute, and doubles up to an hour.
 */
export class CiPauses {
  private readonly pauses = new Map<string, Pause>();

  constructor(private readonly db: Database | undefined) {
    db?.query('DELETE FROM mod_ci_watch_pauses WHERE until <= ?').run(Date.now());
    const rows = db?.query<PauseRow, []>('SELECT * FROM mod_ci_watch_pauses').all() ?? [];
    for (const { asker, why, since, until, own_ms, is_for_token } of rows) {
      this.pauses.set(asker, { why, since, until, ownMs: own_ms ?? undefined, isForToken: is_for_token !== 0 });
    }
  }

  /** The one that holds now. A clock that was set back doesn't make it longer. */
  of(asker: string, now = Date.now()): CiPause | undefined {
    return this.running(asker, now);
  }

  private running(asker: string, now: number): Pause | undefined {
    const pause = this.pauses.get(asker);
    return pause && pause.since <= now && now < pause.until ? pause : undefined;
  }

  /** Asks unless there is a pause. `isAnswer` tells whether the forge has answered, which ends the doubling. */
  async ask<T>(asker: string, question: () => Promise<T>, isAnswer: (answer: T) => boolean): Promise<T> {
    const askedAt = Date.now();
    const paused = this.running(asker, askedAt);
    if (paused) throw new AskedTooOftenError(paused.why, paused.until - askedAt, paused.isForToken);
    try {
      const answer = await question();
      const last = this.pauses.get(asker);
      if (last && last.since < askedAt && isAnswer(answer)) this.end(asker);
      return answer;
    } catch (err) {
      if (err instanceof AskedTooOftenError) this.begin(asker, err);
      throw err;
    }
  }

  private begin(asker: string, { why, waitMs, isForToken }: AskedTooOftenError): void {
    const since = Date.now();
    const running = this.running(asker, since);
    // Others were asked at the same time and are refused as well.
    if (running && (waitMs === undefined || since + waitMs <= running.until)) return;
    const before = this.pauses.get(asker)?.ownMs;
    const ownMs = before === undefined ? FIRST_OWN_MS : Math.min(before * 2, LONGEST_OWN_MS);
    const until = since + (waitMs ?? ownMs);
    this.pauses.set(asker, { why, since, until, ownMs: waitMs === undefined ? ownMs : undefined, isForToken });
    this.db?.query('INSERT OR REPLACE INTO mod_ci_watch_pauses (asker, why, since, until, own_ms, is_for_token) VALUES (?, ?, ?, ?, ?, ?)')
      .run(asker, why, since, until, waitMs === undefined ? ownMs : null, isForToken ? 1 : 0);
  }

  private end(asker: string): void {
    this.pauses.delete(asker);
    this.db?.query('DELETE FROM mod_ci_watch_pauses WHERE asker = ?').run(asker);
  }
}
