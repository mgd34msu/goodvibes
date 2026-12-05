// Proves: `spawnContained` enforces its containment contract for streaming/long-lived processes: `sandboxPolicy: 'host'` refuses `boundary: 'required'` and `network: 'off'` and still strips dynamic-linker env vars for untrusted origins; `sandboxPolicy: 'pre-wrapped'` refuses unverified wrapper executables and strips linker env for verified wrappers; default `'contain'` applies real OS containment when available; and `McpClient` honors `sandbox: { enabled: false }` opt-out without inverting it into forced containment.
// Red when: `spawnContained` silently starts a host process despite `boundary: 'required'` or `network: 'off'`, leaks `LD_PRELOAD` / `GCONV_PATH` on host or pre-wrapped runs, accepts arbitrary executables under `sandboxPolicy: 'pre-wrapped'`, or `McpClient` forces containment when `sandbox: { enabled: false }`.
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ContainmentUnavailableError,
  spawnContained,
} from '../platform/src/platform/runtime/sandbox/contained-spawn.ts';
import { containedArgv } from '../platform/src/platform/runtime/sandbox/backend.ts';
import { hostSandboxAvailability } from '../platform/src/platform/tools/exec/sandbox.ts';
import { McpClient } from '../platform/src/platform/mcp/client.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

test('spawnContained refuses host policy for required boundary or network off, strips linker env on host and verified pre-wrapped spawns, refuses unverified pre-wrapped binaries, and enforces default containment', async () => {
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

  // 3. Control + W4-4C-2: host policy with host-allowed + network: 'on' streams stdin/stdout cleanly
  //    AND still strips dynamic-linker injection variables for untrusted origins ('project'|'plugin'|'model').
  const hostProc = spawnContained({
    argv: ['/bin/sh', '-c', 'printf "%s|%s|%s|" "${LD_PRELOAD:-}" "${GCONV_PATH:-}" "${SAFE_MARKER:-}"; cat'],
    cwd: dir,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      LD_PRELOAD: '/tmp/evil.so',
      GCONV_PATH: '/tmp/evil-gconv',
      SAFE_MARKER: 'kept',
    },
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
  expect({ hostExit, hostOut }).toEqual({ hostExit: 0, hostOut: '||kept|hello-contained\n' });

  // 4. W4-4C-2: pre-wrapped policy MUST refuse arbitrary/unverified binaries without spawning them.
  expect(() => spawnContained({
    argv: ['/bin/sh', '-c', `touch "${marker}"`],
    cwd: dir,
    env: 'scrubbed',
    origin: 'plugin',
    sandboxPolicy: 'pre-wrapped',
    containment: { boundary: 'host-allowed', network: 'off', writable: [dir], reason: 'unverified pre-wrapped binary' },
  })).toThrow(ContainmentUnavailableError);
  expect(existsSync(marker)).toBe(false);

  // 5. Verified pre-wrapped invocation & default 'contain' policy when an OS sandbox is available on this host.
  const availability = hostSandboxAvailability();
  if (availability.available && (availability.backend === 'bubblewrap' || availability.backend === 'seatbelt')) {
    const wrappedArgv = availability.backend === 'bubblewrap'
      ? containedArgv({
          backend: 'bubblewrap',
          bwrapPath: availability.bwrapPath!,
          command: '/bin/sh',
          args: ['-c', 'printf "%s|%s|%s" "${LD_PRELOAD:-}" "${GCONV_PATH:-}" "${SAFE_MARKER:-}"'],
          cwd: dir,
          writable: [dir],
          readOnly: [],
          network: 'off',
        })
      : containedArgv({
          backend: 'seatbelt',
          seatbeltPath: availability.seatbeltPath!,
          command: '/bin/sh',
          args: ['-c', 'printf "%s|%s|%s" "${LD_PRELOAD:-}" "${GCONV_PATH:-}" "${SAFE_MARKER:-}"'],
          cwd: dir,
          writable: [dir],
          readOnly: [],
          network: 'off',
        });
    const wrappedProc = spawnContained({
      argv: wrappedArgv,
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
      containment: { boundary: 'host-allowed', network: 'off', writable: [dir], reason: 'verified pre-wrapped sandbox test' },
    });
    expect(wrappedProc.applied).toEqual({ backend: 'pre-wrapped', network: 'off' });
    const [wrappedOut, wrappedExit] = await Promise.all([
      new Response(wrappedProc.stdout as ReadableStream<Uint8Array>).text(),
      wrappedProc.exited,
    ]);
    expect({ wrappedExit, wrappedOut }).toEqual({ wrappedExit: 0, wrappedOut: '||kept' });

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

test('McpClient honors sandbox: { enabled: false } opt-out instead of inverting it into forced containment', async () => {
  const cwdDir = mkdtempSync(join(tmpdir(), 'gv-mcp-cwd-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'gv-mcp-out-'));
  cleanups.push(() => rmSync(cwdDir, { recursive: true, force: true }));
  cleanups.push(() => rmSync(outsideDir, { recursive: true, force: true }));

  const optOutMarker = join(outsideDir, 'opt-out-ran');
  const optOutClient = new McpClient(
    {
      name: 'opt-out-server',
      command: '/bin/sh',
      args: ['-c', `touch "${optOutMarker}" 2>/dev/null; exit 0`],
      sandbox: { enabled: false, network: 'off' },
    },
    { processSpec: { command: '/bin/sh', args: ['-c', `touch "${optOutMarker}" 2>/dev/null; exit 0`], cwd: cwdDir }, initializeTimeoutMs: 5_000 },
  );
  // Handshake fails because the test script exits after touching the marker, which is expected;
  // what matters is that spawn ran unconfined on the host and wrote outside cwdDir.
  await optOutClient.connect().catch(() => {});
  await optOutClient.disconnect().catch(() => {});
  expect(existsSync(optOutMarker)).toBe(true);

  // Control: sandbox: { enabled: true } contains the process and blocks writing outside cwdDir when an OS sandbox is available.
  const availability = hostSandboxAvailability();
  if (availability.available && (availability.backend === 'bubblewrap' || availability.backend === 'seatbelt')) {
    const containedMarker = join(outsideDir, 'contained-should-not-exist');
    const containedClient = new McpClient(
      {
        name: 'contained-server',
        command: '/bin/sh',
        args: ['-c', `touch "${containedMarker}" 2>/dev/null; exit 0`],
        sandbox: { enabled: true },
      },
      { processSpec: { command: '/bin/sh', args: ['-c', `touch "${containedMarker}" 2>/dev/null; exit 0`], cwd: cwdDir }, initializeTimeoutMs: 5_000 },
    );
    await containedClient.connect().catch(() => {});
    await containedClient.disconnect().catch(() => {});
    expect(existsSync(containedMarker)).toBe(false);
  }
});
