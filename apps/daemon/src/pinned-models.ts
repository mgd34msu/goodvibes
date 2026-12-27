/**
 * The models that stand above the others in the list of every app: those that are pinned, and those chosen last. Each has a
 * setting of its own with the time, so what two apps or two machines of a group change at the same time doesn't replace
 * each other.
 */
import type { PinnedModels } from '@goodvibes/contracts';
import type { EventSink } from '@goodvibes/kernel';
import type { DaemonContext } from './daemon-context.ts';

const PINNED = 'model.pinned.';
const CHOSEN = 'model.chosen.';
/** So many of those chosen last are shown. */
const SHOWN = 8;

type Settings = Pick<EventSink, 'settingsBelow'>;
type Daemon = Pick<DaemonContext, 'sink' | 'notifySettingChanged' | 'syncClusterSetting'>;

/** The model and when, the newest first. */
function listOf(sink: Settings, prefix: string): ReadonlyArray<readonly [string, number]> {
  return [...sink.settingsBelow(prefix)]
    .map(([model, at]) => [model, typeof at === 'number' ? at : 0] as const)
    .sort(([a, atA], [b, atB]) => atB - atA || a.localeCompare(b));
}

const namesOf = (sink: Settings, prefix: string): string[] => listOf(sink, prefix).map(([model]) => model);

export const pinnedModels = (sink: Settings): PinnedModels =>
  ({ pinned: namesOf(sink, PINNED), recent: namesOf(sink, CHOSEN).slice(0, SHOWN) });

export const isOfPinnedModels = (setting: string): boolean => setting.startsWith(PINNED) || setting.startsWith(CHOSEN);

function keep(daemon: Daemon, setting: string, at: number): void {
  daemon.sink.setSetting(setting, at);
  daemon.notifySettingChanged(setting, at);
  daemon.syncClusterSetting(setting, at);
}

/** Later than all that is there, also when the clock of another machine of the group is ahead. */
const nowAbove = (sink: Settings, prefix: string): number => Math.max(Date.now(), (listOf(sink, prefix)[0]?.[1] ?? 0) + 1);

/** Those that are pinned already stay in their places. The first of `models` stands above the others. */
export function pinModels(daemon: Daemon, models: readonly string[]): void {
  const there = daemon.sink.settingsBelow(PINNED);
  const added = models.filter((model) => !there.has(model));
  const last = nowAbove(daemon.sink, PINNED) + added.length - 1;
  for (const [at, model] of added.entries()) keep(daemon, PINNED + model, last - at);
}

export function unpinModels({ sink, notifySettingChanged, syncClusterSetting }: Daemon, models: readonly string[]): void {
  for (const setting of models.map((model) => PINNED + model)) {
    if (!sink.deleteSetting(setting)) continue;
    notifySettingChanged(setting, undefined);
    syncClusterSetting(setting, undefined);
  }
}

/** A chat gets this model. */
export function noteChosenModel(daemon: Daemon, model: string): void {
  const isNewest = pinnedModels(daemon.sink).recent[0] === model;
  if (!isNewest) keep(daemon, CHOSEN + model, nowAbove(daemon.sink, CHOSEN));
}

/** Models that an app has kept itself so far, the newest first. All that was chosen since counts as newer. */
export function takeChosenModels(daemon: Daemon, models: readonly string[]): void {
  const there = daemon.sink.settingsBelow(CHOSEN);
  for (const [at, model] of models.entries()) {
    if (!there.has(model)) keep(daemon, CHOSEN + model, models.length - at);
  }
}

/** For a machine that joins a group: what the group doesn't have goes along, and what it has comes here. */
export function bringPinnedModels({ sink, syncClusterSetting }: Daemon, hasInGroup: (setting: string) => boolean): void {
  for (const prefix of [PINNED, CHOSEN]) {
    for (const [model, at] of listOf(sink, prefix)) {
      if (!hasInGroup(prefix + model)) syncClusterSetting(prefix + model, at);
    }
  }
}
