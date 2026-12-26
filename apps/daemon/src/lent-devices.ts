/** Which devices the user has lent to the agent. */
import type { Database } from 'bun:sqlite';
import { DEVICE_ABILITIES, type DeviceAbility, type LentDevice } from '@goodvibes/contracts';
import { z } from 'zod';

const NeverSchema = z.array(z.enum(DEVICE_ABILITIES));

export const LentDeviceSchema = z.object({
  deviceId: z.string().min(1),
  name: z.string().trim().min(1),
  never: NeverSchema,
});

interface Kept extends LentDevice {
  /** A browser that is not paired, as on this computer itself, has an id of its own. */
  readonly isPaired: boolean;
}

export class LentDevices {
  private kept: readonly Kept[] | undefined;

  constructor(
    private readonly db: Database,
    /** Whether this device is paired now and can reach GoodVibes. */
    private readonly isPaired: (deviceId: string) => boolean,
    private readonly now: () => number,
    private readonly changed: () => void,
  ) {}

  /** The first lent comes first. No two have the same name. */
  list(): readonly LentDevice[] {
    const names = new Set<string>();
    return this.all().filter((device) => !device.isPaired || this.isPaired(device.deviceId)).map(({ deviceId, name, never }) => {
      let own = name;
      for (let n = 2; names.has(own.toLowerCase()); n += 1) own = `${name} ${n}`;
      names.add(own.toLowerCase());
      return { deviceId, name: own, never };
    });
  }

  lend({ deviceId, name, never }: LentDevice): void {
    const before = this.all().find((device) => device.deviceId === deviceId);
    const isPaired = this.isPaired(deviceId);
    if (before && before.name === name && before.isPaired === isPaired && before.never.join() === never.join()) return;
    this.db.query(
      `INSERT INTO daemon_lent_devices (device_id, name, is_paired, never_json, lent_at_ms) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (device_id) DO UPDATE SET name = excluded.name, is_paired = excluded.is_paired, never_json = excluded.never_json`,
    ).run(deviceId, name, isPaired ? 1 : 0, JSON.stringify(never), this.now());
    this.kept = undefined;
    this.changed();
  }

  takeBack(deviceId: string): boolean {
    const isGone = this.db.query('DELETE FROM daemon_lent_devices WHERE device_id = ?').run(deviceId).changes > 0;
    if (!isGone) return false;
    this.kept = undefined;
    this.changed();
    return true;
  }

  private all(): readonly Kept[] {
    this.kept ??= this.db.query<{ device_id: string; name: string; is_paired: number; never_json: string }, []>(
      'SELECT device_id, name, is_paired, never_json FROM daemon_lent_devices ORDER BY lent_at_ms, device_id',
    ).all().map((row) => ({
      deviceId: row.device_id,
      name: row.name,
      isPaired: row.is_paired === 1,
      never: neverOf(row.never_json),
    }));
    return this.kept;
  }
}

function neverOf(json: string): readonly DeviceAbility[] {
  try {
    return NeverSchema.safeParse(JSON.parse(json)).data ?? [];
  } catch {
    return [];
  }
}
