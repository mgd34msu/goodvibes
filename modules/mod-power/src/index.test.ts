import { describe, expect, test } from 'bun:test';
import { PowerManager } from './index.ts';

describe('mod-power', () => {
  test('acquires and releases OS sleep inhibitor cleanly without leaking handles', () => {
    let killed = false;
    const spawned: string[][] = [];
    const pm = new PowerManager(
      (argv) => {
        spawned.push([...argv]);
        return { kill: () => { killed = true; } };
      },
      (reason) => ({ backend: 'systemd-inhibit', argv: ['systemd-inhibit', `--why=${reason}`] }),
    );
    expect(pm.status().active).toBe(false);
    const st = pm.acquire('Overnight build');
    expect(st.active).toBe(true);
    expect(st.backend).toBe('systemd-inhibit');
    expect(spawned).toHaveLength(1);
    const rel = pm.release();
    expect(rel.active).toBe(false);
    expect(killed).toBe(true);
  });
});
