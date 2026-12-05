// Proves: `spawnContained` enforces its containment contract for streaming/long-lived processes: `sandboxPolicy: 'host'` refuses `boundary: 'required'` and `network: 'off'`, `sandboxPolicy: 'pre-wrapped'` strips dynamic-linker injection variables, and default `'contain'` applies real OS containment when available.
// Red when: `spawnContained` silently starts a host process despite `boundary: 'required'` or `network: 'off'`, passes `LD_PRELOAD` / `GCONV_PATH` to a pre-wrapped sandbox wrapper, or fails to stream stdio cleanly.
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ContainmentUnavailableError,
  spawnContained,
} from '../platform/src/platform/runtime/sandbox/contained-spawn.ts';
import { hostSandboxAvailability } from '../platform/src/platform/tools/exec/sandbox.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

test('spawnContained refuses host policy for required boundary or network off, strips linker env when pre-wrapped, and enforces default containment', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gv-spawn-contained-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, 'should-not-exist');

  // 1. Host policy MUST refuse boundary: 'required' without spawning anything.
  expect(() => spawnContained({
    argv: ['/bin/sh', '-c', `touch "${marker}"`],
    cwd: dir,
    env: 'scrubbed',
    origin: 'plugin',
    sandboxPolicy: 'host',
    containment: { boundary: 'required', network: 'on', writable: [dir], reason: 'must not bypass required boundary' },
  })).toThrow(ContainmentUnavailableError);
  expect(existsSync(marker)).toBe(false);

  // 2. Host policy MUST refuse network: 'off' without spawning anything.
  expect(() => spawnContained({
    argv: ['/bin/sh', '-c', `touch "${marker}"`],
    cwd: dir,
    env: 'scrubbed',
    origin: 'plugin',
    sandboxPolicy: 'host',
    containment: { boundary: 'host-allowed', network: 'off', writable: [dir], reason: 'must not bypass network off' },
  })).toThrow(ContainmentUnavailableError);
  expect(existsSync(marker)).toBe(false);

  // 3. Control: host policy with host-allowed + network: 'on' streams stdin/stdout cleanly.
  const hostProc = spawnContained({
    argv: ['/bin/sh', '-c', 'cat'],
    cwd: dir,
    env: 'scrubbed',
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    origin: 'project',
    sandboxPolicy: 'host',
    containment: { boundary: 'host-allowed', network: 'on', writable: [dir], reason: 'host control' },
  });
  expect(hostProc.applied).toEqual({ backend: 'host', network: 'on' });
  const sink = hostProc.stdin as import('bun').FileSink;
  sink.write('hello-contained\n');
  await sink.end();
  const [hostOut, hostExit] = await Promise.all([
    new Response(hostProc.stdout as ReadableStream<Uint8Array>).text(),
    hostProc.exited,
  ]);
  expect({ hostExit, hostOut }).toEqual({ hostExit: 0, hostOut: 'hello-contained\n' });

  // 4. Pre-wrapped policy strips dynamic-linker env vars while preserving ordinary env vars.
  const wrappedProc = spawnContained({
    argv: ['/bin/sh', '-c', 'printf "%s|%s|%s" "${LD_PRELOAD:-}" "${GCONV_PATH:-}" "${SAFE_MARKER:-}"'],
    cwd: dir,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      LD_PRELOAD: '/tmp/evil.so',
      GCONV_PATH: '/tmp/evil-gconv',
      SAFE_MARKER: 'kept',
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    origin: 'plugin',
    sandboxPolicy: 'pre-wrapped',
    containment: { boundary: 'host-allowed', network: 'off', writable: [dir], reason: 'pre-wrapped sandbox test' },
  });
  expect(wrappedProc.applied).toEqual({ backend: 'pre-wrapped', network: 'off' });
  const [wrappedOut, wrappedExit] = await Promise.all([
    new Response(wrappedProc.stdout as ReadableStream<Uint8Array>).text(),
    wrappedProc.exited,
  ]);
  expect({ wrappedExit, wrappedOut }).toEqual({ wrappedExit: 0, wrappedOut: '||kept' });

  // 5. Default policy ('contain') applies real OS containment when available on this host.
  const availability = hostSandboxAvailability();
  if (availability.available && (availability.backend === 'bubblewrap' || availability.backend === 'seatbelt')) {
    const outsideMarker = join(dir, 'outside-ro');
    const containedProc = spawnContained({
      argv: ['/bin/sh', '-c', `touch "${outsideMarker}" 2>/dev/null; echo "ran"`],
      cwd: dir,
      env: 'scrubbed',
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      origin: 'project',
      containment: { boundary: 'required', network: 'on', writable: [], reason: 'read-only containment proof' },
    });
    expect(containedProc.applied).toEqual({ backend: availability.backend, network: 'on' });
    const [containedOut, containedExit] = await Promise.all([
      new Response(containedProc.stdout as ReadableStream<Uint8Array>).text(),
      containedProc.exited,
    ]);
    expect({ containedExit, containedOut: containedOut.trim(), wroteOutside: existsSync(outsideMarker) }).toEqual({
      containedExit: 0,
      containedOut: 'ran',
      wroteOutside: false,
    });
  }
});
