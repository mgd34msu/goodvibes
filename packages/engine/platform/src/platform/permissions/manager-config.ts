import { isDeepStrictEqual } from 'node:util';
import { configKeyFacts } from '../config/config-key-facts.js';
import { getConfigSnapshot, isAutoApproveEnabled } from '../config/config-readers.js';
import { retainPermissionConfigurationOwner, type ConfigManager, type PermissionConfigurationOwner } from '../config/manager.js';
import { projectLayerSetting, projectSettingsInForce } from '../config/project-view.js';
import type { ConfigKey } from '../config/schema.js';
import type { SecretsManager } from '../config/secrets.js';
import { currentExecutionMode, currentExecutionModeOwner, type ExecutionModeOwner } from '../gate/execution-context.js';
import { captureJsonEntry } from '../gate/judgment-input.js';
import { effectivePermissionMode, normalizePermissionMode, presetForMode, type GatePreset, type GatePresetName } from '../gate/presets.js';
import { resolveNotificationWebhookLocally } from '../integrations/notification-webhooks.js';
import type { DecisionOtlpConfig } from '../runtime/permissions/decision-otlp.js';
import { projectOfDecision, projectRootOfDirectory } from './call-project.js';
import { describePermissionModeInForce, permissionDecisionModelReady, type PermissionModeInForce } from './decision-model-readiness.js';
import type { ManagerSharedState, PermissionConfigReader } from './manager-types.js';

/** Read the three `telemetry.decisionOtlp*` keys into the exporter's config. */
function readDecisionOtlpConfig(configManager: Pick<ConfigManager, 'get'>): DecisionOtlpConfig {
  const signal = configManager.get('telemetry.decisionOtlpSignal');
  return {
    enabled: configManager.get('telemetry.decisionOtlpEnabled') === true,
    endpoint: String(configManager.get('telemetry.decisionOtlpEndpoint') ?? ''),
    // A hand-edited settings file is the only way to get something outside the
    // enum here, and spans are the shape the key ships with.
    signal: signal === 'log' || signal === 'both' ? signal : 'span',
  };
}

export const permissionConfigOwners = new WeakMap<PermissionConfigReader, object>();

const nativePermissionConfigs = new WeakMap<PermissionConfigReader, {
  readonly owner: PermissionConfigurationOwner;
  readonly snapshot: NonNullable<PermissionConfigReader['getAutonomousSnapshot']>;
}>();

/** Native revisions avoid repeated serialization; custom readers retain exact snapshots. */
export function capturePermissionConfiguration(reader: PermissionConfigReader, read: () => unknown, captured: unknown): () => void {
  const native = nativePermissionConfigs.get(reader);
  if (native && Object.getOwnPropertyDescriptor(reader, 'getAutonomousSnapshot')?.value === native.snapshot) {
    const unchanged = native.owner.captureRevision();
    return () => {
      if (Object.getOwnPropertyDescriptor(reader, 'getAutonomousSnapshot')?.value !== native.snapshot || !unchanged()) {
        throw new Error('Permission configuration changed while deciding');
      }
    };
  }
  const original = captureJsonEntry(captured);
  return () => {
    if (!isDeepStrictEqual(captureJsonEntry(read()), original)) throw new Error('Permission configuration changed while deciding');
  };
}

export function createPermissionConfigReader(
  configManager: Pick<ConfigManager, 'get' | 'getRaw' | 'getWorkingDirectory'> & Partial<Pick<ConfigManager, 'getAutonomousPermissionSnapshot' | 'flushConfigFileChanges' | 'isExplicitlySet'>>,
  secrets?: Pick<SecretsManager, 'resolveLocalSecretSync'> | null,
  /**
   * The project this reader's decisions are for when it is not the settings
   * owner's own folder: a session the daemon hosts in a project reads the
   * daemon's settings, and decides, keeps rules and resolves paths for its own
   * project. Absent: the settings owner's folder.
   */
  project?: string,
): PermissionConfigReader {
  const snapshotAccessor = configManager.getAutonomousPermissionSnapshot;
  const ownSnapshot = snapshotAccessor?.bind(configManager);
  // The settings in force for the project a decision is for (config/project-view.ts projectSettingsInForce: the
  // owner's settings with the project's own file over them, a protection only ever stricter), when that project is not
  // the settings owner's own: a terminal program's manager already holds its project's file, the daemon's holds none.
  // Where the project sets nothing, the owner's settings answer. One reader of them, the one the project's turns read.
  const fullManager = typeof (configManager as Partial<ConfigManager>).getCategory === 'function' ? configManager as ConfigManager : undefined;
  let ownProject: string | null | undefined;
  // One view per project, kept: a decision held over an owner's answer checks the same view at its claim, even when
  // decisions for other projects (another runner, another session) were made meanwhile.
  const views = new Map<string, ConfigManager | undefined>();
  const projectSettings = (): ConfigManager | undefined => {
    const decided = projectOfDecision() ?? project;
    if (!fullManager || decided === undefined) return undefined;
    if (views.has(decided)) return views.get(decided);
    if (ownProject === undefined) {
      const own = configManager.getWorkingDirectory();
      ownProject = own ? projectRootOfDirectory(own) : null;
    }
    const identity = projectRootOfDirectory(decided);
    // projectSettingsInForce keeps the one view of each project, so a folder dropped from this list finds the same view.
    const view = identity === ownProject ? undefined : projectSettingsInForce(fullManager, identity);
    views.set(decided, view);
    if (views.size > 64) views.delete(views.keys().next().value!);
    return view;
  };
  const settingsHere = () => projectSettings() ?? configManager;
  const permissionSnapshot = ownSnapshot
    ? () => {
      const own = ownSnapshot();
      const scoped = project !== undefined ? { ...own, directory: project } : own;
      const view = projectSettings();
      return view === undefined ? scoped : {
        ...scoped,
        permissions: structuredClone(view.getCategory('permissions')) as typeof own.permissions,
        autoApprove: view.get('behavior.autoApprove') === true,
      };
    }
    : undefined;
  const flushPendingChanges = configManager.flushConfigFileChanges?.bind(configManager);
  const reader: PermissionConfigReader = {
    ...(flushPendingChanges ? { flushPendingChanges } : {}),
    ...(permissionSnapshot ? { getAutonomousSnapshot: permissionSnapshot } : {}),
    isAutoApproveEnabled: () => isAutoApproveEnabled(settingsHere()),
    isDecisionModelReady: (chosen, assumeAnswering) => permissionDecisionModelReady(configManager,
      { ...(chosen === true ? { chosen: true } : {}), ...(assumeAnswering === true ? { assumeAnswering: true } : {}) }),
    describeModeInForce: (chosen, explicitlyChosen) => describePermissionModeInForce(settingsHere(), { chosen, explicitlyChosen }),
    getSnapshot: permissionSnapshot
      ? () => ({ permissions: permissionSnapshot().permissions })
      : () => getConfigSnapshot(settingsHere()),
    getWorkingDirectory: project !== undefined ? () => project : () => configManager.getWorkingDirectory(),
    projectLayerSetting: (key) => {
      const view = projectSettings();
      return view === undefined ? undefined : projectLayerSetting(view, key);
    },
    getSetting: (key) => {
      try { return settingsHere().get(key as ConfigKey); } catch { return undefined; }
    },
    ...(secrets ? { readStoredReference: (reference: string) => resolveNotificationWebhookLocally(reference, secrets) } : {}),
    // Read per decision, not captured: switching export on is a live change.
    getDecisionOtlpConfig: () => readDecisionOtlpConfig(configManager),
  };
  permissionConfigOwners.set(reader, configManager);
  const native = retainPermissionConfigurationOwner(configManager, snapshotAccessor);
  if (native && permissionSnapshot) {
    // The owner's one revision, and for a decision made for a project the project's own permission settings too: a
    // change to its file while a call is decided ends that decision as a change to the owner's settings does.
    const projectPermissions = (view: ConfigManager | undefined): string | undefined => view === undefined ? undefined
      : JSON.stringify([view.getCategory('permissions'), view.get('behavior.autoApprove')]);
    const owner: PermissionConfigurationOwner = Object.freeze({
      readMode: () => {
        const view = projectSettings();
        return view === undefined ? native.readMode() : { mode: view.get('permissions.mode'), autoApprove: view.get('behavior.autoApprove') === true };
      },
      captureRevision: () => {
        const unchanged = native.captureRevision();
        const view = projectSettings();
        const held = projectPermissions(view);
        return () => unchanged() && projectSettings() === view && projectPermissions(view) === held;
      },
    });
    nativePermissionConfigs.set(reader, { owner, snapshot: permissionSnapshot });
  }
  return reader;
}

/**
 * Whether Jev can decide now: the decision-model settings, read when a
 * decision is made. `chosen`: the mode was chosen for this session rather
 * than read from settings.
 */
export function decisionModelWorks(configReader: PermissionConfigReader, state: Pick<ManagerSharedState, 'assumeAnswering'>, chosen = false): boolean {
  return configReader.isDecisionModelReady?.(chosen, state.assumeAnswering) ?? true;
}

/** Reads `read` with a set decision model taken as answering through its failure episode. */
export function steady<T>(state: Pick<ManagerSharedState, 'assumeAnswering'>, read: () => T): T {
  const prior = state.assumeAnswering;
  state.assumeAnswering = true;
  try { return read(); } finally { state.assumeAnswering = prior; }
}

/**
 * The mode in force for a mode settled with the decision model taken as
 * answering: jev-decides is ask-me while the set model is failing, until it
 * answers again.
 */
export function failureAware(configReader: PermissionConfigReader, state: Pick<ManagerSharedState, 'assumeAnswering'>, mode: GatePresetName): GatePresetName {
  if (mode !== 'jev-decides' || decisionModelWorks(configReader, state, true)) return mode;
  return steady(state, () => decisionModelWorks(configReader, state, true)) ? 'ask-me' : mode;
}

/**
 * The mode in force for a mode a session or surface chose: jev-decides is
 * ask-me while no decision model works, the same rule the configured mode
 * follows, so judgments go to the owner rather than to a model that cannot
 * answer. Read per call: setting up a decision model takes effect at once.
 * `explicitlyChosen`: the mode was chosen for this session or channel (a
 * Shift+Tab, a hosted session's mode, a channel profile), which counts as the
 * owner's choice like a saved one. Otherwise whether the saved setting is
 * the owner's or the shipped default decides, as for the configured mode.
 */
export function modeInForce(configReader: PermissionConfigReader, state: Pick<ManagerSharedState, 'assumeAnswering'>, chosen: unknown, explicitlyChosen = false): GatePresetName {
  return effectivePermissionMode(chosen, false, decisionModelWorks(configReader, state, explicitlyChosen));
}

/**
 * The mode in force for a chosen mode, as {@link modeInForce} decides it,
 * with the chosen mode and why they differ, for the surfaces that report it
 * (sessions.permissionMode.get). A few settings reads; no request.
 */
export function describeModeInForce(configReader: PermissionConfigReader, state: Pick<ManagerSharedState, 'assumeAnswering'>, chosen: unknown, explicitlyChosen = false): PermissionModeInForce {
  const selected = normalizePermissionMode(chosen);
  const mode = modeInForce(configReader, state, selected, explicitlyChosen);
  if (mode === selected) return { chosen: selected, mode };
  const reason = configReader.describeModeInForce?.(selected, explicitlyChosen).reason;
  return { chosen: selected, mode, ...(reason !== undefined ? { reason } : {}) };
}

/** A session owner's mode in force; the owner holds the mode the session chose, or the settings' when it chose none. */
export function ownerMode(configReader: PermissionConfigReader, state: Pick<ManagerSharedState, 'assumeAnswering'>, owner: ExecutionModeOwner): GatePresetName {
  // A session in a project whose own settings file sets a stricter mode runs under that one: the stricter wins.
  const chosen = owner.getMode();
  const project = configReader.projectLayerSetting?.('permissions.mode');
  const held = project !== undefined && configKeyFacts('permissions.mode').loosens?.(project, chosen) === true;
  return modeInForce(configReader, state, held ? project : chosen, owner.isChosen?.() === true);
}

/**
 * Returns the active session permission mode from config.
 * Surfaces (mode pill) and the orchestrator's standing plan-mode instruction
 * read this to reflect the current mode. Defaults to jev-decides (ask-me with no working decision model).
 */
export function getMode(configReader: PermissionConfigReader, state: Pick<ManagerSharedState, 'assumeAnswering'>): GatePresetName {
  const scoped = currentExecutionModeOwner();
  if (scoped) return ownerMode(configReader, state, scoped);
  const native = nativePermissionConfigs.get(configReader);
  if (native && Object.getOwnPropertyDescriptor(configReader, 'getAutonomousSnapshot')?.value === native.snapshot) {
    const frame = native.owner.readMode();
    return effectivePermissionMode(frame.mode, frame.autoApprove, decisionModelWorks(configReader, state));
  }
  const frame = configReader.getAutonomousSnapshot?.();
  return frame ? effectivePermissionMode(frame.permissions.mode, frame.autoApprove, decisionModelWorks(configReader, state))
    : effectivePermissionMode(configReader.getSnapshot().permissions?.mode, configReader.isAutoApproveEnabled(), decisionModelWorks(configReader, state));
}

/**
 * Whether `captured` is still the mode in force `now` reads, either side of a
 * decision-model failure episode: the first failure turns jev-decides into
 * ask-me and an answer turns it back, for the next call. A call already being
 * decided keeps the mode it started under; a settings or owner change still
 * counts. Synchronous reads only.
 */
export function sameModeInForce(state: Pick<ManagerSharedState, 'assumeAnswering'>, captured: GatePresetName, now: () => GatePresetName): boolean {
  if (captured === now()) return true;
  const steadyMode = steady(state, now);
  return steadyMode === captured || (steadyMode === 'jev-decides' && captured === 'ask-me');
}

/** Capture the live host mode and its generation before entering an invocation scope. */
export function captureExecutionMode(configReader: PermissionConfigReader, state: Pick<ManagerSharedState, 'assumeAnswering'>): { readonly mode: GatePresetName; assertCurrent(): void } {
  const owner = currentExecutionModeOwner();
  const ownerRevision = owner?.getRevision();
  const snapshot = () => configReader.getAutonomousSnapshot?.() ?? {
    permissions: configReader.getSnapshot().permissions,
    autoApprove: configReader.isAutoApproveEnabled(),
    directory: configReader.getWorkingDirectory(),
  };
  const frame = snapshot();
  const assertConfiguration = capturePermissionConfiguration(configReader, snapshot, frame);
  const mode = owner ? ownerMode(configReader, state, owner) : effectivePermissionMode(frame.permissions.mode, frame.autoApprove, decisionModelWorks(configReader, state));
  return Object.freeze({
    mode,
    assertCurrent: () => {
      // A setting written during the invocation (a call the owner approved while another waited on them, a change made
      // anywhere) does not end it while the mode in force is the one it started under; a changed mode still does.
      try {
        assertConfiguration();
      } catch (error) {
        if (!sameModeInForce(state, mode, () => getMode(configReader, state))) throw error;
      }
      if (currentExecutionModeOwner() !== owner || owner?.getRevision() !== ownerRevision
        || (owner && !sameModeInForce(state, mode, () => ownerMode(configReader, state, owner)))) {
        throw new Error('Execution mode owner or configuration changed during the invocation');
      }
    },
  });
}

export function assertSelectedModeCurrent(configReader: PermissionConfigReader, state: Pick<ManagerSharedState, 'assumeAnswering'>): void {
  const selected = currentExecutionMode();
  if (selected !== undefined && !sameModeInForce(state, selected, () => getMode(configReader, state))) {
    throw new Error('Execution mode changed during the invocation');
  }
}

/** The gate preset the current `permissions.mode` selects. */
export function getPreset(configReader: PermissionConfigReader, state: Pick<ManagerSharedState, 'assumeAnswering'>): GatePreset {
  return presetForMode(getMode(configReader, state));
}
