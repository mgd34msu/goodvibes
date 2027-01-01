/**
 * Updates the desktop app this program came in while the service that runs is one of another installation, which updates
 * only itself. The app starts it with `--update-app`, or with `--update-app look` to only look for a newer version. Each
 * line it writes is an `UpdateOverview`. The last one says how it has ended.
 */
import type { UpdateOverview } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { ensurePrivateDir } from '@goodvibes/sandbox';
import { DaemonAutoUpdater } from './auto-updater.ts';
import { BootRollbackCoordinator } from './boot-rollback.ts';
import { OWN_PACKAGE, packagesFolder } from './desktop-package.ts';
import { lifecycleFile, readLifecycle } from './lifecycle-marker.ts';
import { resolveGoodVibesV4Home } from './supervisor-detection.ts';
import { Updates } from './updates.ts';

const LOOK_MS = 200;

export async function updateDesktopApp(isLookOnly: boolean): Promise<void> {
  if (!OWN_PACKAGE) throw new Error('GoodVibes was not started from the desktop app');
  // The app may be closed meanwhile. An update that has begun goes on.
  process.stdout.on('error', () => {});
  const dataDir = resolveGoodVibesV4Home();
  // What came of it is written down here, apart from what the service that runs writes down of itself.
  const folder = packagesFolder(dataDir);
  ensurePrivateDir(folder);
  const bootRollback = new BootRollbackCoordinator({ dataDir: folder, currentVersion: GOODVIBES_VERSION });
  let inPlace: string | undefined;
  const ending = new AbortController();
  const updater = new DaemonAutoUpdater({
    currentVersion: GOODVIBES_VERSION,
    dataDir: folder,
    desktopApp: { package: OWN_PACKAGE, packages: folder },
    // Nothing of what runs is touched.
    isIdle: () => true,
    // One that did not run here as the service is not taken again.
    getRejectedVersion: () => readLifecycle(lifecycleFile(dataDir), GOODVIBES_VERSION).rejectedVersion ?? null,
    onInstalled: (from, to) => bootRollback.recordPreviousVersion(from, to),
    onReceipt: (receipt) => {
      bootRollback.appendReceipt(receipt);
      if (receipt.kind === 'update') inPlace = receipt.message;
    },
    // The app itself starts anew.
    requestRestart: () => ({ ok: true }),
  });
  const updates = new Updates({
    version: GOODVIBES_VERSION,
    dataDir: folder,
    updater,
    bootRollback,
    runningModules: () => [],
    isIdle: () => true,
    waitsFor: () => '',
    forbidden: () => undefined,
    stop: async () => {},
    restart: async () => {},
    ended: ending.signal,
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      ending.abort();
      updater.stop();
    });
  }

  let said = '';
  const say = async (): Promise<UpdateOverview> => {
    const now = await updates.overview(true);
    const overview: UpdateOverview = inPlace === undefined ? now : { ...now, job: { status: 'done', message: inPlace } };
    const line = JSON.stringify(overview);
    if (line !== said) process.stdout.write(`${line}\n`);
    said = line;
    return overview;
  };
  if (isLookOnly) {
    await updates.look(false);
    await say();
    return;
  }
  await updates.install();
  while ((await say()).job?.status === 'running') await Bun.sleep(LOOK_MS);
}
