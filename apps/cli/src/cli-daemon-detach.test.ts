import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDaemon, type RunningDaemon } from '@goodvibes/daemon';
import {
  bootstrapDaemonConnection,
  isSpawnedPidAlive,
  spawnDetachedSharedDaemon,
} from './cli-daemon-bootstrap.ts';

function parseLinuxProcStatPgrpAndSid(pid: number): { readonly pgrp: number; readonly sid: number } | null {
  if (process.platform !== 'linux') return null;
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // Format: "<pid> (<comm>) <state> <ppid> <pgrp> <session> ..."
    const rparen = raw.lastIndexOf(')');
    if (rparen === -1) return null;
    const fields = raw.slice(rparen + 2).trim().split(/\s+/);
    const pgrp = Number.parseInt(fields[2] ?? '', 10);
    const sid = Number.parseInt(fields[3] ?? '', 10);
    if (!Number.isInteger(pgrp) || !Number.isInteger(sid)) return null;
    return { pgrp, sid };
  } catch {
    return null;
  }
}

describe('CLI detached shared daemon session isolation & slow-boot polling', () => {
  test('spawnDetachedSharedDaemon starts child in its own POSIX session (setsid) with ignored stdio and captures live PID', async () => {
    let resolveReport!: (info: { readonly pid: number; readonly pgrp: number | null; readonly sid: number | null }) => void;
    const reported = new Promise<{ readonly pid: number; readonly pgrp: number | null; readonly sid: number | null }>((r) => {
      resolveReport = r;
    });

    const reportServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const body = await req.json() as { pid: number; pgrp: number | null; sid: number | null };
        resolveReport(body);
        return new Response('ok', { status: 200 });
      },
    });

    let spawnedPid: number | undefined;
    try {
      const childScript = [
        'const { readFileSync } = require("node:fs");',
        'let pgrp = null, sid = null;',
        'if (process.platform === "linux") {',
        '  const raw = readFileSync("/proc/self/stat", "utf8");',
        '  const fields = raw.slice(raw.lastIndexOf(")") + 2).trim().split(/\\s+/);',
        '  pgrp = Number.parseInt(fields[2], 10);',
        '  sid = Number.parseInt(fields[3], 10);',
        '}',
        `fetch("http://127.0.0.1:${reportServer.port}/report", {`,
        '  method: "POST",',
        '  headers: { "content-type": "application/json" },',
        '  body: JSON.stringify({ pid: process.pid, pgrp, sid }),',
        '}).then(() => {',
        '  setInterval(() => {}, 60000);',
        '});',
      ].join('\n');

      const launched = spawnDetachedSharedDaemon([process.execPath, '-e', childScript]);
      spawnedPid = launched.pid;
      expect(typeof spawnedPid).toBe('number');
      expect(spawnedPid!).toBeGreaterThan(0);

      const childInfo = await reported;
      expect(childInfo.pid).toBe(spawnedPid!);
      expect(isSpawnedPidAlive(spawnedPid!)).toBe(true);
      expect(launched.isAlive?.()).toBe(true);

      // On Linux, verify the detached daemon is its own process group AND session leader (setsid),
      // distinct from the parent CLI's process group and session so terminal SIGHUP/SIGINT cannot kill it.
      if (process.platform === 'linux') {
        const parentStat = parseLinuxProcStatPgrpAndSid(process.pid);
        expect(parentStat).not.toBeNull();
        expect(childInfo.pgrp).toBe(childInfo.pid);
        expect(childInfo.sid).toBe(childInfo.pid);
        expect(childInfo.pgrp).not.toBe(parentStat!.pgrp);
        expect(childInfo.sid).not.toBe(parentStat!.sid);
      }
    } finally {
      reportServer.stop(true);
      if (spawnedPid !== undefined) {
        try { process.kill(spawnedPid, 'SIGKILL'); } catch { /* already exited */ }
      }
    }
  });

  test('bootstrapDaemonConnection keeps waiting while spawned PID is alive past short initial timeout and attaches without HomeLockBusyError fallback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-cli-slow-boot-'));
    let slowDaemon: RunningDaemon | null = null;
    let fallbackCalled = false;
    let aliveChecks = 0;

    try {
      const conn = await bootstrapDaemonConnection({
        standalone: false,
        dataDir: dir,
        detachedDaemonCommand: ['/opt/gv/goodvibes-daemon'],
        // Short unknown-PID timeout (20ms), generous live-PID ceiling (10s), fast poll interval (10ms)
        detachedReadyTimeoutMs: 20,
        detachedBootCeilingMs: 10_000,
        detachedPollIntervalMs: 10,
        spawnDetachedDaemonImpl: () => {
          // Simulate a slow-booting detached daemon that finishes writing daemon.json after >20ms
          // (triggered deterministically once polling checks liveness a few times)
          let startedBoot = false;
          return {
            pid: process.pid,
            isAlive: () => {
              aliveChecks += 1;
              if (!startedBoot && aliveChecks >= 3) {
                startedBoot = true;
                void startDaemon({
                  port: 0,
                  dataDir: dir,
                  writeDiscoveryFile: true,
                  managedPolicy: null,
                }).then((d) => {
                  slowDaemon = d;
                });
              }
              return true;
            },
          };
        },
        startDaemonImpl: async () => {
          fallbackCalled = true;
          throw new Error('Fallback embedded daemon must NOT run while spawned PID is still booting');
        },
      });

      expect(fallbackCalled).toBe(false);
      expect(aliveChecks).toBeGreaterThanOrEqual(3);
      expect(conn.embeddedDaemon).toBeNull();
      expect(slowDaemon).not.toBeNull();
      expect(conn.wsUrl).toBe(slowDaemon!.wsUrl);
      expect(conn.token).toBe(slowDaemon!.token);
    } finally {
      await (slowDaemon as RunningDaemon | null)?.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('bootstrapDaemonConnection falls back promptly when spawned detached daemon exits before becoming ready', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-cli-dead-child-'));
    let fallbackDaemon: RunningDaemon | null = null;
    const startedAt = Date.now();
    try {
      const conn = await bootstrapDaemonConnection({
        standalone: false,
        dataDir: dir,
        detachedDaemonCommand: ['/opt/gv/goodvibes-daemon'],
        // Huge 30s ceiling proves we exit immediately on dead child instead of waiting out the ceiling
        detachedBootCeilingMs: 30_000,
        detachedPollIntervalMs: 10,
        spawnDetachedDaemonImpl: () => ({
          pid: 999_999_999,
          isAlive: () => false,
        }),
        startDaemonImpl: async (opts) => {
          fallbackDaemon = await startDaemon({ ...opts, managedPolicy: null });
          return fallbackDaemon;
        },
      });
      const elapsedMs = Date.now() - startedAt;
      expect(elapsedMs).toBeLessThan(10_000);
      expect(conn.embeddedDaemon).not.toBeNull();
      expect(conn.wsUrl).toBe(fallbackDaemon!.wsUrl);
    } finally {
      await (fallbackDaemon as RunningDaemon | null)?.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
