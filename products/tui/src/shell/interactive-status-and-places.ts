/**
 * Topology-aware power chip source, `/status` report describer, and Places
 * menu + spending-alert wiring for the TUI interactive shell.
 */
import { isEffectiveDangerMode, type ConfigManager } from '@goodvibes/engine/platform/platform/config';
import { describePermissionModeInForce } from '@goodvibes/engine/platform/platform/permissions';
import { watchDaemonPowerEvents, type PowerState } from '@goodvibes/engine/platform/platform/power';
import { describeContextWindowSource } from '@goodvibes/engine/platform/platform/providers';
import { resolveWebSurfaceUrl } from '@goodvibes/engine/platform/platform/runtime/feature-announcements';
import { worktreeStatusLines } from '@goodvibes/engine/platform/platform/runtime/shell';
import { recordedRunsPlaceSource, sessionsPlaceSources, wirePlaces } from '@goodvibes/engine/terminal-shell/places';
import { subscribeSpendingAlert } from '@goodvibes/engine/terminal-shell/interactive-wiring';
import { resolveActiveModelDisplay } from '../core/active-model-identity.ts';
import { isConversationContextAvailable, isConversationUsageAvailable } from '../core/conversation-usage.ts';
import { createPowerChipSource, type PowerChipSource } from '../core/power-chip-source.ts';
import { keepAwakeHolding } from '../core/power-status.ts';
import type { VoiceCaptureIndicatorState } from '../core/voice-capture-status.ts';
import { voiceCaptureRowVisible } from '../core/voice-capture-status.ts';
import { capabilityBinding } from '../input/commands/capability-binding.ts';
import { setupPlace } from '../input/commands/onboarding-runtime.ts';
import { resolveOperatorRpc } from '../input/commands/operator-rpc.ts';
import { sessionCapabilityServices, systemSessionOf } from '../input/commands/session-capabilities.ts';
import { sessionsPlaceHostOf } from '../input/commands/sessions-place-host.ts';
import type { InputHandler } from '../input/handler.ts';
import { statusCostText } from '../renderer/shell-surface.ts';
import { voiceCaptureDescription } from '../renderer/voice-capture-chip.ts';
import type { BootstrapContext } from '../runtime/bootstrap.ts';
import { createDaemonVerbCaller, resolveDaemonEndpoint } from '../runtime/client/operator-endpoint.ts';
import { onDaemonAttached } from '../runtime/daemon-attach-signal.ts';
import { footerFleetCost } from '../views/fleet-read-model.ts';
import { formatStatusReport } from './status-report.ts';
import type { WiredShellUiOpeners } from './ui-openers.ts';

export function createTuiPowerChip(deps: {
  readonly ctx: BootstrapContext;
  readonly configManager: ConfigManager;
  readonly homeDirectory: string;
  readonly isExternalDaemon: () => boolean;
  readonly render: () => void;
  readonly unsubs: Array<() => void | Promise<void>>;
}): PowerChipSource {
  const { ctx, configManager, homeDirectory, isExternalDaemon, render, unsubs } = deps;
  const { uiServices } = ctx;
  const daemonRpc = () => resolveOperatorRpc({ configManager, homeDirectory });
  const fetchDaemonPowerState = async (): Promise<PowerState | null> => {
    const rpc = isExternalDaemon() ? daemonRpc() : null;
    if (!rpc?.available) return null;
    try {
      return (await rpc.platformClient.operator.invoke('power.status.get', {})) as unknown as PowerState;
    } catch {
      return null;
    }
  };
  const powerChipSource = createPowerChipSource({
    powerManager: ctx.services.powerManager,
    render,
    isExternalDaemon,
    onPowerEvent: (cb) => uiServices.events.ops.on('OPS_POWER_STATE_CHANGED', cb as never),
    fetchDaemonPowerState,
    // The daemon says when sleep ownership changes; the chip polls only while this stream is not open.
    watchDaemonPowerEvents: async (handlers) => {
      const endpoint = await resolveDaemonEndpoint({ configManager, homeDirectory });
      return endpoint.available
        ? await watchDaemonPowerEvents({ baseUrl: endpoint.baseUrl, getAuthToken: () => endpoint.token, ...handlers })
        : null;
    },
  });
  // A keep-awake change (here or taken from the daemon) redraws the chip from the daemon's state.
  const unsubscribeKeepAwakeChip = configManager.subscribe('power.keepAwake', () => {
    if (isExternalDaemon()) powerChipSource.refresh();
  });
  unsubs.push(uiServices.events.turns.on('TURN_COMPLETED', () => powerChipSource.refresh()));
  unsubs.push(powerChipSource.stop, unsubscribeKeepAwakeChip);
  return powerChipSource;
}

export function createTuiStatusDescriber(deps: {
  readonly ctx: BootstrapContext;
  readonly configManager: ConfigManager;
  readonly workingDir: string;
  readonly powerChipSource: PowerChipSource;
  readonly voiceCaptureStatus: () => VoiceCaptureIndicatorState | null;
}): () => string {
  const { ctx, configManager, workingDir, powerChipSource, voiceCaptureStatus } = deps;
  const { orchestrator, runtime, toolRegistry, uiServices, lastGitInfoRef } = ctx;
  const { agentManager, modeManager, processManager, providerRegistry } = ctx.services;

  return () => {
    const serving = providerRegistry.getCurrentModel();
    const active = resolveActiveModelDisplay({
      serving,
      configuredRegistryKey: configManager.get('provider.model') as string,
      configuredLabel: runtime.model,
      configuredProvider: runtime.provider,
      // The engine's failover in force for this turn, so the header and footer name the model that answers.
      failover: orchestrator.turnFailoverInForce(),
    });
    const spine = uiServices.platform.externalServices?.inspect();
    const voice = voiceCaptureStatus();
    const git = lastGitInfoRef.value;
    return formatStatusReport({
      workingDirectory: workingDir,
      branch: git?.branch,
      dirty: git?.dirty,
      model: active.footerModel,
      provider: active.footerProvider,
      modelNote: active.divergenceNote,
      // The mode in force: jev-decides shows as ask-me while no decision model works (decision-model-readiness.ts).
      permissionMode: describePermissionModeInForce(configManager).mode,
      toolCount: toolRegistry.list().length,
      notifyMode: modeManager.getHITLMode(),
      usage: orchestrator.usage,
      contextUsageAvailable: isConversationContextAvailable(orchestrator),
      cost: statusCostText(
        {
          available: isConversationUsageAvailable(orchestrator.usage),
          up: orchestrator.usage.input,
          down: orchestrator.usage.output,
          cacheRead: orchestrator.usage.cacheRead,
          cacheWrite: orchestrator.usage.cacheWrite,
          costUsd: orchestrator.usage.costUsd,
          fleetCostUsd: footerFleetCost(() => ctx.services.processRegistry.query().nodes, true),
        },
        active.footerModel,
        providerRegistry,
      ),
      contextTokens: orchestrator.lastInputTokens,
      contextWindow: providerRegistry.getKnownContextWindowForModel(serving) ?? 0,
      contextWindowSource: describeContextWindowSource(serving),
      compactFraction: Math.min(1, Math.max(0, (configManager.get('behavior.autoCompactThreshold') as number) / 100)),
      sessionSpine:
        spine?.sessionSpineActive && spine.sessionSpineStatus && spine.sessionSpineStatus !== 'unknown'
          ? spine.sessionSpineStatus
          : undefined,
      sessionSpineRefusal: spine?.sessionSpineActive ? spine.sessionSpineRefusal ?? undefined : undefined,
      webSurfaceUrl: resolveWebSurfaceUrl(configManager),
      autoApprove: isEffectiveDangerMode(configManager),
      keepAwake: powerChipSource.get().keepAwake,
      keepAwakeRefused: !keepAwakeHolding(powerChipSource.get()) && powerChipSource.get().keepAwake,
      microphone: voice && voiceCaptureRowVisible(voice) ? voiceCaptureDescription(voice) : null,
      runningAgents: agentManager.list().filter((a) => a.status === 'running' || a.status === 'pending').length,
      runningProcesses: processManager.runningCount(),
      worktrees: worktreeStatusLines(ctx.services.worktreeRegistry.lastStartupReport(), workingDir),
    });
  };
}

export function wireTuiPlaces(deps: {
  readonly ctx: BootstrapContext;
  readonly configManager: ConfigManager;
  readonly homeDirectory: string;
  readonly input: InputHandler;
  readonly uiOpeners: WiredShellUiOpeners;
  readonly render: () => void;
  readonly unsubs: Array<() => void | Promise<void>>;
}): void {
  const { ctx, configManager, homeDirectory, input, uiOpeners, render, unsubs } = deps;
  const { commandContext, uiServices, commandRegistry, systemMessageRouter } = ctx;
  const { providerRegistry } = ctx.services;

  // The menu of every place and the places themselves (terminal-shell/places), on this program's
  // modal stack: their lists are the daemon's (through the verb caller) or this session's own.
  const placeVerbs = createDaemonVerbCaller({ configManager, homeDirectory });
  const places = wirePlaces({
    context: commandContext,
    // A key pressed or a form submitted in a place is the owner's own request, as a line typed in full.
    executeFromOwner: (name, args, context) => commandRegistry.executeFromOwner(name, args, context as typeof commandContext),
    keys: ctx.services.keybindingsManager,
    invoke: (method, payload) => placeVerbs.invoke(method, payload),
    // A daemon capability no slash command here carries runs with this app's binding, as the owner's press.
    capabilityBinding,
    // The System place's Setup list: this app's settings, skip file and "Who decides" record.
    setup: setupPlace(commandContext),
    // The System place's "This session" list: this app's status report and print level.
    systemSession: () => systemSessionOf(commandContext),
    // A capability of this app's own conversation no slash command carries runs with this app's services (session-capabilities.ts).
    sessionServices: () => sessionCapabilityServices(commandContext),
    daemonEndpoint: async () => {
      const endpoint = await resolveDaemonEndpoint({ configManager, homeDirectory });
      return endpoint.available ? { baseUrl: endpoint.baseUrl, token: endpoint.token } : { unavailable: endpoint.reason };
    },
    // A place opened while the daemon was down reads again when this program's daemon connection is back.
    onDaemonBack: onDaemonAttached,
    program: 'tui',
    // The hooks this app runs, posted to the daemon's one hook trace (Tools and extensions, Hook runs).
    hookRuns: ctx.services.hookActivityTracker,
    // The Work place's Your agents and Work contracts: read again on each change to this app's agents.
    agentChanges: (listener) => {
      const stops = (['AGENT_SPAWNING', 'AGENT_RUNNING', 'AGENT_COMPLETED', 'AGENT_FAILED', 'AGENT_CANCELLED'] as const).map((type) =>
        uiServices.events.agents.on(type, () => listener()),
      );
      return () => {
        for (const stop of stops) stop();
      };
    },
    // The Sessions place's lists this app holds: its saved sessions, the conversation's branches, the hosted session it joined.
    sources: {
      ...sessionsPlaceSources(sessionsPlaceHostOf(commandContext)),
      // The Work place's recorded runs: this app's own, a new one at each turn's end.
      ...recordedRunsPlaceSource(commandContext.platform.replayEngine, (listener) => uiServices.events.turns.on('TURN_COMPLETED', () => listener())),
    },
    // This app's turns read the daemon's context window sizes again whenever the daemon changes one.
    providerRegistry,
    // Money, Spending: this conversation's usage and cost, collected since start (views/builtin-views.ts).
    spending: () => ctx.views.usage,
    // Settings: the one settings screen both programs show; what this app keeps and the pickers it draws (ui-openers.ts).
    settings: () => uiOpeners.settings,
    modals: input.surfaceModals,
    requestRender: render,
  });
  unsubs.push(() => places.stop());
  // /settings, the System place and the menu open the one settings screen (terminal-shell settings-screen).
  commandContext.openSettingsModal = (target) => places.openSettings(target);
  // The daemon's spending alert, checked at each turn's end from this app's copy of the daemon's settings.
  unsubs.push(
    subscribeSpendingAlert({
      tracker: ctx.views.usage,
      onTurnCompleted: (listener) => uiServices.events.turns.on('TURN_COMPLETED', listener),
      userReceipt: (message, level) => systemMessageRouter.userReceipt(message, level),
      render,
    }),
  );
  commandContext.openPlaceMenu = places.openMenu;
  commandContext.openPlace = (id, start) => {
    places.openPlace(id, start);
  };
  // This conversation's controls a person bound to a key in the composer (Keys place, "This conversation, while writing a message").
  commandContext.runPlaceKey = (action) => {
    places.runKey(action);
  };
  // Key-table actions that act on a screen of this program (keybinding-catalog.ts).
  commandContext.cycleModelPickerGroup = () => {
    if (input.modelPicker.active && input.modelPicker.mode === 'model') input.modelPicker.cycleGroupBy();
  };
}
