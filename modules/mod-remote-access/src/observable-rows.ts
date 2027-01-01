import type { Database } from 'bun:sqlite';

/**
 * Tells when a list has changed whose rows are only added and ended, never deleted. They can also end in one step with
 * their device, so it looks at the rows themselves. One for a new device belongs to its pairing code until that is used.
 */
export class ToldRows {
  onListChanged: (() => void) | undefined;
  private told: string;

  constructor(private readonly db: Database, private readonly table: 'mod_relay_codes' | 'mod_stepup_credentials') {
    this.told = this.standing();
  }

  private standing(): string {
    const { made = 0, ended = 0, unused = 0 } = this.db.query<{ made: number; ended: number; unused: number }, []>(
      `SELECT COUNT(*) AS made, COUNT(revoked_at) AS ended, COUNT(CASE WHEN device_id LIKE 'pair%' THEN 1 END) AS unused FROM ${this.table}`,
    ).get() ?? {};
    return `${made}/${ended}/${unused}`;
  }

  /** To be called after everything that may have changed them. */
  look(): void {
    const now = this.standing();
    if (now === this.told) return;
    this.told = now;
    this.onListChanged?.();
  }
}
