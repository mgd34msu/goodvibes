import { describe, expect, test } from 'bun:test';
import {
  PowerManager,
  type PowerInhibitClass,
  type PowerInhibitHandle,
  type PowerInhibitRequest,
  type PowerPlatformSeam,
} from './index.ts';

describe('mod-power', () => {
  test('acquires and releases OS sleep inhibitor cleanly without leaking handles', async () => {
    let released = 0;
    const requests: PowerInhibitRequest[] = [];

    const seam: PowerPlatformSeam = {
      platform: 'linux-logind',
      isAvailable: async () => true,
      readPowerSource: async () => 'ac',
      inhibit: async (input) => {
        requests.push(input);
        const grantedClasses: readonly PowerInhibitClass[] = [...input.classes];
        const handle: PowerInhibitHandle = {
          backend: 'systemd-inhibit',
          grantedClasses,
          deniedClasses: [],
          release: async () => {
            released += 1;
          },
        };
        return handle;
      },
      onPrepareForSleep: () => () => undefined,
    };

    const pm = new PowerManager({ seam, enableClockJump: false });
    await pm.start();

    expect(pm.status().active).toBe(false);
    const acquired = await pm.acquireKeepAwake({ reason: 'Overnight build' });
    expect(acquired.status.active).toBe(true);
    expect(acquired.status.backend).toBe('systemd-inhibit');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.why).toContain('Overnight build');

    const rel = await pm.releaseKeepAwake({ all: true });
    expect(rel.released).toBe(1);
    expect(rel.status.active).toBe(false);
    expect(released).toBe(1);

    await pm.dispose();
  });
});
