/** Which sessions the user has paused, killed or interrupted: stored, so that a restart does not start them again. */
import type { EventSink } from '@goodvibes/kernel';

type SettingsStore = Pick<EventSink, 'getSetting' | 'setSetting' | 'isClosed'>;

export class PausedSessions extends Set<string> {
  private static readonly KEY = 'fleet.pausedSessions';

  constructor(private readonly store: SettingsStore) {
    super();
    for (const sessionId of store.getSetting<readonly string[]>(PausedSessions.KEY, [])) super.add(sessionId);
  }

  override add(sessionId: string): this {
    if (!this.has(sessionId)) {
      super.add(sessionId);
      this.save();
    }
    return this;
  }

  override delete(sessionId: string): boolean {
    const wasPaused = super.delete(sessionId);
    if (wasPaused) this.save();
    return wasPaused;
  }

  private save(): void {
    if (!this.store.isClosed()) this.store.setSetting(PausedSessions.KEY, [...this]);
  }
}

export class TerminatedSessions {
  private static readonly KEY = 'fleet.terminatedSessions';
  private readonly states: Map<string, 'killed' | 'interrupted'>;

  constructor(private readonly store: SettingsStore) {
    this.states = new Map(Object.entries(store.getSetting<Record<string, 'killed' | 'interrupted'>>(TerminatedSessions.KEY, {})));
  }

  has(sessionId: string): boolean {
    return this.states.has(sessionId);
  }

  get(sessionId: string): 'killed' | 'interrupted' | undefined {
    return this.states.get(sessionId);
  }

  set(sessionId: string, state: 'killed' | 'interrupted'): void {
    if (this.states.get(sessionId) === state) return;
    this.states.set(sessionId, state);
    this.save();
  }

  delete(sessionId: string): void {
    if (this.states.delete(sessionId)) this.save();
  }

  private save(): void {
    if (!this.store.isClosed()) this.store.setSetting(TerminatedSessions.KEY, Object.fromEntries(this.states));
  }
}
