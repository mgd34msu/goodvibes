/** What `-c` sets for one run: it is kept with the connection of that run, and nothing of it is stored as a setting. */
import { countsForAll, settingsOfRun, withSettingsOfRun, type RunSettings } from '@goodvibes/kernel';
import type { DaemonContext } from './daemon-context.ts';

type Service = Pick<DaemonContext, 'sink' | 'live' | 'notifySettingChanged' | 'updatePromptCacheWarming'>;

/** All others are part of how the service itself is set up. They are stored, and go back after the run (run-loans.ts). */
const KEPT_WITH_RUN = /^(?:agent|automation|context|daemon|display|model|plugins|power|promptCache|providers|routing|speech|usage|voice)\./;

/** Where a setting of a run is kept; undefined for one that can only be stored, or without a connection that stays open. */
export const runFor = (key: string): RunSettings | undefined => (KEPT_WITH_RUN.test(key) ? settingsOfRun() : undefined);

/** What GoodVibes does by itself goes by the setting as it counts now. */
function followSetting({ sink, notifySettingChanged, updatePromptCacheWarming }: Service, key: string): void {
  if (!countsForAll(key)) return;
  if (key.startsWith('promptCache.warming.')) updatePromptCacheWarming();
  notifySettingChanged(key, withSettingsOfRun(undefined, () => sink.getSetting<unknown>(key, undefined)));
}

/** Without a value it is as if the setting had never been set. */
export function setForRun(service: Service, run: RunSettings, key: string, value?: unknown): void {
  run.set(key, value);
  service.sink.runsWithSettings.add(run);
  followSetting(service, key);
}

/** The connection of the run is over, and the stored settings count again. */
export function endOfRun(service: Service, run: RunSettings): void {
  const keys = run.keys();
  run.end();
  service.sink.runsWithSettings.delete(run);
  if (service.live.daemonStopped || service.sink.isClosed()) return;
  for (const key of keys) followSetting(service, key);
}
