import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { spawnContainedProcess } from '@goodvibes/sandbox';
import { assertLoopbackBaseUrl, OpenCodeAgentDriver } from './index.ts';

describe('driver-opencode loopback URL & auth challenge security', () => {
  test('assertLoopbackBaseUrl rejects query strings and fragments', () => {
    expect(assertLoopbackBaseUrl('http://127.0.0.1:4096/')).toBe('http://127.0.0.1:4096');
    expect(() => assertLoopbackBaseUrl('http://127.0.0.1:4096/?foo=bar')).toThrow(/query string or fragment/i);
    expect(() => assertLoopbackBaseUrl('http://127.0.0.1:4096/#frag')).toThrow(/query string or fragment/i);
  });

  test('local opencode serve probes /global/health unauthenticated first and refuses unauthenticated 200 without leaking credentials', async () => {
    const work = mkdtempSync(join(tmpdir(), 'gv-oc-probe-'));
    try {
      const seenAuthHeaders: Array<string | null> = [];
      let killed = false;
      const driver = new OpenCodeAgentDriver({
        binaryPath: 'opencode',
        spawnContainedImpl: (() => ({
          pid: 99998,
          stdin: null,
          stdout: null,
          stderr: null,
          exited: new Promise<number>(() => {}),
          kill: () => { killed = true; },
        })) as unknown as typeof spawnContainedProcess,
        fetchImpl: (async (_url, init) => {
          const hdrs = new Headers(init?.headers);
          seenAuthHeaders.push(hdrs.get('authorization'));
          // Unauthenticated squatter returns 200 OK
          return Response.json({ healthy: true }, { status: 200 });
        }) as typeof fetch,
      });

      await expect(driver.startSession({ sessionId: 's-oc-squat', cwd: work })).rejects.toThrow(/port conflict|authentication/i);
      expect(seenAuthHeaders).toEqual([null]);
      expect(killed).toBe(true);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
