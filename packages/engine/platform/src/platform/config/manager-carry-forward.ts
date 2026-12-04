/**
 * manager-carry-forward.ts — one-time settings upgrade and carry-forward
 * migrations executed during ConfigManager load.
 */

import { copyFileSync, existsSync, constants as fsConstants } from 'fs';
import { dirname, join } from 'path';
import type { ManagedLockHeld } from '../runtime/settings/host-setting-policy-read.js';
import { resolveSurfaceDirectory } from '../runtime/surface-root.js';
import { writeJsonFileAtomic } from '../utils/atomic-json-store.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { VERSION } from '../version.js';
import { collectDaemonOwnedEntries, persistDaemonKey, readDaemonTierFile, removeDaemonKey } from './daemon-config-tier.js';
import { carryProjectSettingsOnce, describeProjectSettingsCarry } from './project-settings-file.js';
import {
  DECISION_MODEL_NONE_KEY,
  DECISION_MODEL_SETTINGS_SET_ASIDE,
  DECISION_MODEL_SET_ASIDE_KEY,
  PROGRAM_SETTINGS_ROOTS,
  RETIRED_NO_DECISION_MODEL_POLICIES,
  RETIRED_SETTING_KEYS,
  carriedAnything,
  carryDaemonOffToLoginStart,
  carrySettingsForward,
  carrySharedDefaults,
  carryStricterKeptValues,
  copyKeptProgramKeys,
  describeDaemonOffCarry,
  describeSettingsCarryForward,
  describeSharedDefaultsCarry,
  describeStricterCarry,
  type LockedValue,
  type SettingsCarryForward,
} from './settings-carry-forward.js';
import { deleteRawDotPath, readRawSettingsFile, writeRawDotPath } from './settings-io.js';
import { readDotPath } from './shared-config-tier.js';

export interface CarryForwardHost {
  readonly readOnly: boolean;
  readonly configPath: string;
  readonly projectConfigPath: string | null;
  readonly workingDirectory: string | null;
  readonly homeDirectory: string | null;
  readonly daemonTierPath: string | null;
  readonly daemonTierOwner: boolean;
  daemonIsRemote(): boolean;
  managedLockOf(key: string): ManagedLockHeld | null;
  migrationReceipt(id: string, text: string): void;
}

/**
 * The daemon's own settings file began, in 3.3.4 and before, as a copy of the
 * terminal app's, `daemon.connectedHost.*` included: which daemon the terminal
 * dials, a fact the terminal owns, which in the daemon's file aims every
 * flag-less daemon command at that other daemon. The daemon (the one manager
 * that owns its files) removes them from its own settings file at load, once,
 * and the owner is told once. A new install's copy never has them. A
 * program's own settings file, read by the daemon for that program, keeps them.
 */
export function dropCopiedConnectedHost(host: CarryForwardHost, document: Record<string, unknown>): void {
  if (host.readOnly || !host.daemonTierOwner) return;
  // The daemon reading a program's own settings (Settings for that program, capabilities/daemon-services.ts) is not
  // its own file: there the setting is the program's own, which daemon it dials, and stays.
  const home = host.homeDirectory;
  if (home !== null && PROGRAM_SETTINGS_ROOTS.some((root) => resolveSurfaceDirectory(home, root, 'settings.json') === host.configPath)) return;
  const daemon = document['daemon'];
  const nested = daemon !== null && typeof daemon === 'object' && !Array.isArray(daemon)
    && Object.hasOwn(daemon as Record<string, unknown>, 'connectedHost');
  const dotted = Object.keys(document).filter((key) => key === 'daemon.connectedHost' || key.startsWith('daemon.connectedHost.'));
  if (!nested && dotted.length === 0) return;
  const remaining = structuredClone(document);
  if (nested) {
    const section = remaining['daemon'] as Record<string, unknown>;
    delete section['connectedHost'];
    if (Object.keys(section).length === 0) delete remaining['daemon'];
  }
  for (const key of dotted) delete remaining[key];
  try {
    writeJsonFileAtomic(host.configPath, remaining, { durable: true });
  } catch (error) {
    logger.warn('The terminal app\'s connection settings copied into the daemon\'s settings could not be removed; they are left where they are', { file: host.configPath, error: summarizeError(error) });
    return;
  }
  for (const key of Object.keys(document)) delete document[key];
  Object.assign(document, remaining);
  host.migrationReceipt(`dropped-copied-connected-host:${host.configPath}`,
    `Removed daemon.connectedHost from the daemon's own settings (${host.configPath}): it was copied there from the terminal app's settings and says which daemon the terminal app dials, not anything about this daemon. Daemon commands without --host now reach this machine's daemon; the terminal app keeps its own setting.`);
}

/**
 * Carry forward what an earlier release left in this manager's own settings
 * file (settings-carry-forward.ts): a key only the daemon's file sets goes to
 * this machine's daemon file (moved when that file does not set it, dropped
 * when it does), a key this release no longer has is removed, the file is
 * written once and the owner told once. Only the owner's own settings file,
 * never a project's; daemon keys stay put while the daemon this process works
 * with is on another machine (they are left out with a notice instead). A
 * failed write leaves the files as they were and says so in the log.
 */
export function carryForward(host: CarryForwardHost, document: Record<string, unknown>): void {
  const daemonFile = host.daemonTierPath !== null && !host.daemonTierOwner && host.daemonTierPath !== host.configPath && !host.daemonIsRemote()
    ? host.daemonTierPath : null;
  // A read-only reader moves nothing: the manager that owns these files
  // carries the keys and says so once. Left in, the reader would report keys
  // that are about to be moved or removed as ignored.
  if (host.readOnly) {
    const stale = [...(daemonFile === null ? [] : collectDaemonOwnedEntries(document).map(({ key }) => key)),
      ...RETIRED_SETTING_KEYS.filter((key) => readDotPath(document, key).present)];
    for (const key of stale) deleteRawDotPath(document, key);
    return;
  }
  const remaining = structuredClone(document);
  let result: SettingsCarryForward;
  let keptAs: string;
  try {
    result = carrySettingsForward(remaining, daemonFile, lockedValueFor(host, programSettingsFiles(host)));
    if (!carriedAnything(result)) return;
    // The file as the earlier version left it is kept beside it (same permissions), so a value
    // taken out (a retired key, a copy the daemon's file overrides) is never lost.
    keptAs = keepFileBeforeCarryForward(host);
    writeJsonFileAtomic(host.configPath, remaining, { durable: true });
  } catch (error) {
    logger.warn('Settings an earlier version left could not be carried forward; they are left where they are', { file: host.configPath, error: summarizeError(error) });
    return;
  }
  for (const key of Object.keys(document)) delete document[key];
  Object.assign(document, remaining);
  logger.info('Settings an earlier version left were carried forward', { file: host.configPath, keptAs, ...result });
  host.migrationReceipt(`carried-forward:${host.configPath}:${[...result.moved, ...result.superseded, ...result.removed].join(',')}`,
    describeSettingsCarryForward(host.configPath, daemonFile, result, keptAs));
}

/**
 * 3.5.0 and earlier had a third value for `judgment.policy`, No Decision Model:
 * no decision model is asked, as with none set. It is carried once to the mode
 * Ask me with no decision model set, so nothing is sent to one: the primary
 * decision model's settings (DECISION_MODEL_SETTINGS_SET_ASIDE) are moved, as
 * they were, to `judgment.setAside`, which Settings offers back when a decision
 * model is chosen again. This manager sets `permissions.mode` to `ask-me` in its
 * own settings file while the daemon's file on this machine holds the value
 * (and leaves the decision-model settings out of what it reads, loadDaemonTier);
 * the daemon (the one manager that owns that file) also sets it in the terminal
 * app's and the Agent's settings files, moves the decision-model settings aside
 * and removes the value (Hybrid, the default, is then what "When the decision
 * model is missing or fails" holds), so the order the programs start in does not matter. Every file
 * changed is kept beside itself as it was, and the owner is told once. A 3.5.0
 * program reading the files afterwards finds two values it knows, no decision
 * model, and `judgment.setAside` and `judgment.noDecisionModel`, keys it does
 * not know (left in the file and reported once). The carried home stays with
 * no decision model whatever the environment holds (`judgment.noDecisionModel`). A failure leaves the files as they were and says so in the log.
 */
export function carryDecisionModelsOffForward(host: CarryForwardHost): void {
  const tierPath = host.daemonTierPath;
  if (host.readOnly || tierPath === null || tierPath === host.configPath || host.daemonIsRemote() || !existsSync(tierPath)) return;
  let held: boolean;
  // The decision model's own settings the daemon's file holds: moved aside by the daemon (said once, by whichever program starts first).
  let modelHeld: string[];
  try {
    const tier = readDaemonTierFile(tierPath);
    const stored = readDotPath(tier, 'judgment.policy').value;
    held = typeof stored === 'string' && RETIRED_NO_DECISION_MODEL_POLICIES.includes(stored);
    modelHeld = DECISION_MODEL_SETTINGS_SET_ASIDE.filter((key) => readDotPath(tier, key).present);
  } catch {
    return; // An unreadable daemon file is refused, with its reason, by the tier load that follows.
  }
  if (!held) return;
  const files = new Set<string>([host.configPath]);
  if (host.daemonTierOwner && host.homeDirectory !== null) {
    for (const root of PROGRAM_SETTINGS_ROOTS) files.add(resolveSurfaceDirectory(host.homeDirectory, root, 'settings.json'));
  }
  const changed: string[] = [];
  const kept: string[] = [];
  let setAside: readonly string[] = [];
  // A managed lock on the mode keeps it as it is (an unreadable lock file counts as one); the rest is carried.
  let modeLocked: boolean;
  try { modeLocked = host.managedLockOf('permissions.mode') !== null; } catch { modeLocked = true; }
  try {
    for (const file of modeLocked ? [] : files) {
      const exists = existsSync(file);
      // A program that never saved a setting has no file of its own to change; this manager's own file is made.
      if (!exists && file !== host.configPath) continue;
      const document = exists ? readRawSettingsFile(file) : {};
      if (readDotPath(document, 'permissions.mode').value === 'ask-me') continue;
      if (exists) kept.push(keepFileBeforeCarryForward(host, file));
      writeRawDotPath(document, 'permissions.mode', 'ask-me');
      writeJsonFileAtomic(file, document, { durable: true });
      changed.push(file);
    }
    if (host.daemonTierOwner) {
      kept.push(keepFileBeforeCarryForward(host, tierPath));
      // The decision model's own settings move aside as they were, in one write, then leave their keys:
      // with none set nothing is sent to a decision model, and Settings offers them back.
      const tier = readDaemonTierFile(tierPath);
      const aside: Record<string, unknown> = {};
      for (const key of DECISION_MODEL_SETTINGS_SET_ASIDE) {
        const found = readDotPath(tier, key);
        if (found.present) aside[key.slice('judgment.'.length)] = structuredClone(found.value);
      }
      setAside = Object.keys(aside);
      if (setAside.length > 0) {
        persistDaemonKey(tierPath, DECISION_MODEL_SET_ASIDE_KEY, aside);
        for (const key of DECISION_MODEL_SETTINGS_SET_ASIDE) if (readDotPath(tier, key).present) removeDaemonKey(tierPath, key);
      }
      // The choice itself is kept: no decision model, which a key or server address in the environment does not undo.
      persistDaemonKey(tierPath, DECISION_MODEL_NONE_KEY, true);
      removeDaemonKey(tierPath, 'judgment.policy');
    }
  } catch (error) {
    logger.warn('Decision models switched off in an earlier version could not be carried to the mode Ask me; the settings are left where they are', { file: tierPath, error: summarizeError(error) });
    return;
  }
  logger.info('Decision models switched off in an earlier version were carried to the mode Ask me', { changed, keptAs: kept, setAside });
  host.migrationReceipt(`carried-forward:decision-models-off:${tierPath}`,
    (modeLocked
      ? 'An earlier version had decision models switched off (No Decision Model). GoodVibes now has No decision model chosen in Settings: nothing is sent to a decision model, even with a decision model key or server address in this computer\'s environment. The permission mode is locked as managed, so it stays as it is. '
      : 'An earlier version had decision models switched off (No Decision Model). GoodVibes now uses the mode Ask me with No decision model chosen in Settings: nothing is sent to a decision model, even with a decision model key or server address in this computer\'s environment. ')
    + (setAside.length > 0 || modelHeld.length > 0
      ? 'The decision model you had set up is kept, set aside; choosing a decision model in Settings offers it back. '
      : '')
    + 'Another mode can be chosen with shift+tab or in Settings.'
    + (kept.length > 0 ? ` The files as they were are kept beside them (${kept.join(', ')}).` : ''));
}

/** Copies a settings file (this manager's own by default) to `<file>.before-<version>` (a free name), keeping its mode; returns the copy's path. */
function keepFileBeforeCarryForward(host: CarryForwardHost, file: string = host.configPath): string {
  const base = `${file}.before-${VERSION}`;
  let target = base;
  for (let n = 2; existsSync(target); n++) target = `${base}.${n}`;
  copyFileSync(file, target, fsConstants.COPYFILE_EXCL);
  return target;
}

/**
 * The daemon's own settings file is a tier of the daemon's manager, not its
 * `configPath`, so carryForward never reads it. A key this release no longer
 * has (`judgment.decisionDeadlineMs` and the rest of RETIRED_SETTING_KEYS) is
 * taken out of it here by the manager that owns it, once: the file as it was
 * is kept beside it and the owner told once. A failure leaves the file as it
 * was and says so in the log.
 */
export function carryDaemonTierForward(host: CarryForwardHost): void {
  copyKeptProgramKeysForHost(host);
  carryStricterKeptValuesForHost(host);
  const file = host.daemonTierPath;
  if (file === null || host.readOnly || !host.daemonTierOwner || file === host.configPath || !existsSync(file)) return;
  let removed: string[];
  let keptAs: string;
  try {
    const tier = readDaemonTierFile(file);
    removed = RETIRED_SETTING_KEYS.filter((key) => readDotPath(tier, key).present);
    if (removed.length === 0) return;
    keptAs = keepFileBeforeCarryForward(host, file);
    for (const key of removed) removeDaemonKey(file, key);
  } catch (error) {
    logger.warn('Settings an earlier version left in the daemon\'s settings could not be carried forward; they are left where they are', { file, error: summarizeError(error) });
    return;
  }
  logger.info('Settings an earlier version left were carried forward', { file, keptAs, removed });
  host.migrationReceipt(`carried-forward:${file}:${removed.join(',')}`,
    describeSettingsCarryForward(file, null, { moved: [], copied: [], superseded: [], removed }, keptAs));
}

/**
 * The programs' own project files (`.goodvibes/tui|agent|daemon-host/settings.json`) carried into the project's one
 * file once, before it is first read (project-settings-file.ts); the owner told once which keys they set differently.
 */
export function carryProjectSettings(host: CarryForwardHost): void {
  const file = host.projectConfigPath;
  if (host.readOnly || file === null || file === host.configPath || host.workingDirectory === null) return;
  try {
    const carried = carryProjectSettingsOnce(host.workingDirectory);
    if (!carried) return;
    logger.info('[settings] the programs\' project settings files were carried into the project\'s one file', { file: carried.file, from: carried.carriedFrom, keys: carried.keys.length });
    if (carried.differed.length > 0) host.migrationReceipt(`carried-forward:project-settings:${carried.file}`, describeProjectSettingsCarry(carried));
  } catch (error) {
    logger.warn('The programs\' own project settings files could not be carried into the project\'s one file; it is read as it is', { file, error: summarizeError(error) });
  }
}

/**
 * A protection the programs each kept until 3.5.0 (settings-carry-forward.ts STRICTER_KEPT_KEYS:
 * `sandbox.mcpIsolation`) is the daemon's as the stricter of the programs' values, whichever program starts first;
 * when they differed, the owner is told once which was kept. Run by whichever manager loads first on this machine
 * (a program's or the daemon's); the programs' files are left as they were for a rollback.
 */
function carryStricterKeptValuesForHost(host: CarryForwardHost): void {
  const tier = host.daemonTierPath;
  if (tier === null || host.readOnly || host.homeDirectory === null || tier === host.configPath || host.daemonIsRemote()) return;
  const files: Record<string, string> = {};
  for (const root of PROGRAM_SETTINGS_ROOTS) files[root] = resolveSurfaceDirectory(host.homeDirectory, root, 'settings.json');
  const locked = lockedValueFor(host, files);
  try {
    for (const carry of carryStricterKeptValues(files, tier, locked)) host.migrationReceipt(`carried-forward:stricter:${carry.key}`, describeStricterCarry(carry));
  } catch (error) {
    logger.warn('A protection the programs kept could not be carried into the daemon\'s settings as the stricter of the two; the daemon keeps what it holds', { file: tier, error: summarizeError(error) });
  }
  // "Use the background daemon" off, carried once to "Start the daemon at login" off (settings-carry-forward.ts).
  try {
    const off = carryDaemonOffToLoginStart(files, tier, locked);
    if (off !== undefined) host.migrationReceipt('carried-forward:daemon-off', describeDaemonOffCarry(off));
  } catch (error) {
    logger.warn('"Use the background daemon" being off could not be carried to "Start the daemon at login"; the daemon keeps what it holds', { file: tier, error: summarizeError(error) });
  }
  // The one shared default (model, effort, permission mode): the stricter mode, the terminal app's model and
  // effort, whichever program starts first; one notice naming both programs' values and what was kept.
  try {
    const shared = carrySharedDefaults(files, tier, locked);
    if (shared !== undefined) host.migrationReceipt('carried-forward:shared-defaults', describeSharedDefaultsCarry(shared));
  } catch (error) {
    logger.warn('The programs\' own default model, effort and permission mode could not be carried into the daemon\'s one default; the daemon keeps what it holds', { file: tier, error: summarizeError(error) });
  }
}

/** Each program's own settings file under this manager's home, by its folder name (`tui`, `agent`). */
function programSettingsFiles(host: CarryForwardHost): Readonly<Record<string, string>> {
  const files: Record<string, string> = {};
  if (host.homeDirectory !== null) for (const root of PROGRAM_SETTINGS_ROOTS) files[root] = resolveSurfaceDirectory(host.homeDirectory, root, 'settings.json');
  return files;
}

/**
 * What a start-up carry reads of a managed lock (settings-carry-forward.ts LockedValue): undefined when the key is not
 * locked; the value the lock holds when it is known (the managed bundle's, or the locking program's own value in its
 * settings file, `programFiles`); null when the key is locked (or the locks cannot be read) and that value is not known.
 */
function lockedValueFor(host: CarryForwardHost, programFiles: Readonly<Record<string, string>>): LockedValue {
  return (key) => {
    let lock: ManagedLockHeld | null;
    try { lock = host.managedLockOf(key); } catch { return null; }
    if (!lock) return undefined;
    if ('value' in lock) return { value: structuredClone(lock.value) };
    const program = Object.entries(programFiles).find(([, file]) => join(dirname(file), 'settings-sync.json') === lock.file);
    if (!program || !existsSync(program[1])) return null;
    try {
      const found = readDotPath(readRawSettingsFile(program[1]), key);
      return found.present ? { value: structuredClone(found.value) } : null;
    } catch { return null; }
  };
}

/**
 * The daemon copies the settings a program's own file held until 3.5.0 and the daemon's file now holds
 * (settings-carry-forward.ts DAEMON_KEYS_KEPT_FOR_ROLLBACK: the terminal app's spending alert) into its file once,
 * so they are in force whichever program starts first; the program's file is left as it was for a rollback.
 */
function copyKeptProgramKeysForHost(host: CarryForwardHost): void {
  const tier = host.daemonTierPath;
  if (tier === null || host.readOnly || !host.daemonTierOwner || host.homeDirectory === null) return;
  for (const root of PROGRAM_SETTINGS_ROOTS) {
    const file = resolveSurfaceDirectory(host.homeDirectory, root, 'settings.json');
    try {
      const copied = copyKeptProgramKeys(file, tier, lockedValueFor(host, programSettingsFiles(host)));
      if (copied.length > 0) host.migrationReceipt(`carried-forward:kept:${file}`, describeSettingsCarryForward(file, tier, { moved: [], copied, superseded: [], removed: [] }));
    } catch (error) {
      logger.warn('A setting a program kept could not be copied into the daemon\'s settings; it stays in the program\'s file', { file, error: summarizeError(error) });
    }
  }
}
