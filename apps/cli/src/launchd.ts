/**
 * The service as launchd of macOS runs it. `launchctl load` and `unload` report success whatever happened, and nothing
 * says that `unload` waits for the end of the service. So what is loaded, and which process runs, tells whether it worked.
 */
import { existsSync, readFileSync } from 'node:fs';
import { runCommand } from '@goodvibes/driver-core';
import { LAUNCHD_LABEL, usualDataDir, type KeptService } from '../../daemon/src/service-entry.ts';
import { isSpawnedPidAlive } from './cli-daemon-bootstrap.ts';

const LOOK_MS = 100;

async function launchctl(...args: readonly string[]): Promise<{ readonly exitCode: number; readonly words: string }> {
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const { exitCode, stdout, stderr } = await runCommand(['launchctl', ...args], { env });
  return { exitCode, words: `${stdout}${stderr}`.trim() };
}

/** What launchd knows of the service: undefined when its entry is not loaded, without a process when none runs now. */
export async function launchdJob(): Promise<{ readonly pid?: number } | undefined> {
  const { exitCode, words } = await launchctl('list', LAUNCHD_LABEL);
  if (exitCode !== 0) return undefined;
  const pid = /"PID" = (\d+);/.exec(words)?.[1];
  return pid === undefined ? {} : { pid: Number(pid) };
}

const XML_NAMES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export async function serviceOfLaunchd(entry: string): Promise<KeptService> {
  const isInstalled = existsSync(entry);
  const stated = isInstalled ? /<key>GOODVIBES_HOME<\/key>\s*<string>([^<]*)<\/string>/.exec(readFileSync(entry, 'utf8'))?.[1] : undefined;
  return {
    isInstalled,
    ...await launchdJob(),
    dataDir: stated?.replace(/&(amp|lt|gt|quot|apos);/g, (_all, name: string) => XML_NAMES[name] ?? '') ?? usualDataDir(),
  };
}

/** Starts the service, now and at every login. Throws with what launchd says. */
export async function startWithLaunchd(entry: string): Promise<void> {
  const job = await launchdJob();
  if (job?.pid !== undefined) return;
  // One that is loaded waits for its next turn.
  const { words } = job ? await launchctl('start', LAUNCHD_LABEL) : await launchctl('load', '-w', entry);
  if (!await launchdJob()) throw new Error(`launchd did not start GoodVibes${words ? `: ${words}` : '.'}`);
}

/** Ends the service until the next login. Throws with what launchd says. */
export async function stopWithLaunchd(entry: string): Promise<void> {
  const job = await launchdJob();
  if (!job) return;
  const { words } = await launchctl('unload', entry);
  if (/fail|could not|error/i.test(words)) throw new Error(`launchd did not stop GoodVibes: ${words}`);
  // launchd ends it by force when it takes longer than its entry says.
  while (job.pid !== undefined && isSpawnedPidAlive(job.pid)) await new Promise((resolve) => { setTimeout(resolve, LOOK_MS); });
}
