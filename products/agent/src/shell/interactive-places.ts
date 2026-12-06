/**
 * Usage tracking, spending alerts, Places menu wiring, WorkBoard (`openAgents`),
 * and footer click target routing for the Agent interactive shell.
 */
import { LocalCalendarEvents, localCalendarPaths } from '@goodvibes/engine/platform/platform/calendar';
import type { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import {
  resolveConnectedHost,
  type createConnectedHost,
} from '@goodvibes/engine/terminal-shell/agent-turn/connected-host-client';
import { openModeSegment } from '@goodvibes/engine/terminal-shell/first-run';
import { createVerbSpawnGateway, FleetSpawn } from '@goodvibes/engine/terminal-shell/fleet-spawn';
import { subscribeSpendingAlert } from '@goodvibes/engine/terminal-shell/interactive-wiring';
import { sessionsPlaceSources, UsageTracker, wirePlaces } from '@goodvibes/engine/terminal-shell/places';
import { createDaemonFleetActions } from '@goodvibes/engine/terminal-shell/session-views';
import { WorkBoardModal, waitingAskOf } from '@goodvibes/engine/terminal-shell/work-board-input';
import { ownerPressBinding } from '../input/commands/capability-binding.ts';
import { setupPlace } from '../input/commands/onboarding-runtime.ts';
import { sessionCapabilityServices, systemSessionOf } from '../input/commands/session-capabilities.ts';
import { sessionsPlaceHostOf } from '../input/commands/sessions-place-host.ts';
import { confirmThrough } from '../input/confirm-dialog.ts';
import type { InputHandler } from '../input/handler.ts';
import type { BootstrapContext } from '../runtime/bootstrap.ts';
import { onDaemonAttached } from '../runtime/daemon-attach-signal.ts';
import type { PendingPermissionState } from './blocking-input.ts';
import type { SessionViews } from './session-views.ts';
import type { WiredShellUiOpeners } from './ui-openers.ts';

export function wireAgentOpenAgentsModal(deps: {
  readonly ctx: BootstrapContext;
  readonly getInput: () => InputHandler;
  readonly sessionViews: SessionViews;
  readonly getPendingPermission: () => PendingPermissionState | null;
  readonly render: () => void;
}): void {
  const { ctx, getInput, sessionViews, getPendingPermission, render } = deps;
  const { commandContext, systemMessageRouter } = ctx;
  const sessionStartedAt = Math.floor(performance.timeOrigin);
  const agentSpawn = new FleetSpawn({
    resolveGateway: () => createVerbSpawnGateway(ctx.services.daemonVerbs),
    currentDirectory: () => ctx.services.workingDirectory,
    notify: (message) => systemMessageRouter.high(message),
    markDirty: render,
  });

  const boardFleetActions = createDaemonFleetActions({
    hasLocalAgent: (id) => Boolean(ctx.services.agentManager.getStatus(id)),
    hasLocalNode: (id) => Boolean(ctx.services.processRegistry.getNode(id)),
    localSteer: (id, text) => ctx.services.processRegistry.steer(id, text),
    localKill: (id, opts) => ctx.services.processRegistry.kill(id, opts),
    fleetNodes: () => ctx.services.fleetUnion.nodes(),
    daemonVerbs: ctx.services.daemonVerbs,
  });

  commandContext.openAgents = (opts = {}) => {
    const input = getInput();
    const open = input.surfaceModals.modals().find((modal): modal is WorkBoardModal => modal instanceof WorkBoardModal);
    const modal =
      open
      ?? new WorkBoardModal({
        sources: {
          nodes: () => ctx.services.fleetUnion.nodes(),
          asks: () => waitingAskOf(getPendingPermission()),
          sessionStartedAt,
          eventsToday: () => {
            const start = new Date();
            return new LocalCalendarEvents(localCalendarPaths(ctx.services.shellPaths.homeDirectory).events).occurrences(start, start).length;
          },
        },
        openEventsToday: () => {
          commandContext.openPlace?.('messages', { list: 'calendar' });
          render();
        },
        subscribe: (listener) => {
          const unsubLocal = ctx.services.processRegistry.subscribe(() => listener());
          const unsubUnion = ctx.services.fleetUnion.subscribe(() => listener());
          return () => {
            unsubLocal();
            unsubUnion();
          };
        },
        requestRender: render,
        openSessionView: (target) => {
          if (sessionViews.open(target)) return true;
          if (target.kind !== 'process') return false;
          input.processModal.open();
          return true;
        },
        kill: (id) => boardFleetActions.kill(id, { cascade: true }),
        resume: (id) => ctx.services.processRegistry.resume(id),
        confirm: (options) => confirmThrough(input.surfaceModals, options),
        spawn: agentSpawn,
      });
    if (opts.target && !modal.list.selectId(opts.target)) {
      modal.status = { text: `${opts.target} is no longer running here.`, tone: 'warning' };
    }
    input.surfaceModals.push(modal);
    render();
  };
}

export function wireAgentPlacesAndFooterTargets(deps: {
  readonly ctx: BootstrapContext;
  readonly configManager: ConfigManager;
  readonly homeDirectory: string;
  readonly automationHost: ReturnType<typeof createConnectedHost>;
  readonly input: InputHandler;
  readonly getSettingsProgram: () => WiredShellUiOpeners['settings'] | undefined;
  readonly render: () => void;
  readonly unsubs: Array<() => void>;
}): void {
  const { ctx, configManager, homeDirectory, automationHost, input, getSettingsProgram, render, unsubs } = deps;
  const { orchestrator, commandContext, uiServices, commandRegistry, systemMessageRouter } = ctx;
  const { agentManager, providerRegistry } = ctx.services;

  const usageTracker = new UsageTracker({
    turnEvents: uiServices.events.turns,
    agentEvents: uiServices.events.agents,
    getUsage: () => orchestrator.usage,
    getContextTokens: () => orchestrator.lastInputTokens ?? 0,
    getContextWindow: () => providerRegistry.getKnownContextWindowForModel(providerRegistry.getCurrentModel()) ?? 0,
    getModelId: () => providerRegistry.getCurrentModel().id,
    getModelKey: () => {
      const model = providerRegistry.getCurrentModel();
      return `${model.provider}:${model.id}`;
    },
    pricing: providerRegistry,
    getAgentStatus: (id) => agentManager.getStatus(id),
    configManager,
    requestRender: render,
  });
  unsubs.push(
    () => usageTracker.dispose(),
    subscribeSpendingAlert({
      tracker: usageTracker,
      onTurnCompleted: (listener) => uiServices.events.turns.on('TURN_COMPLETED', listener),
      userReceipt: (message, level) => systemMessageRouter.userReceipt(message, level),
      render,
    }),
  );

  const places = wirePlaces({
    context: commandContext,
    executeFromOwner: (name, args, context) => commandRegistry.executeFromOwner(name, args, context as typeof commandContext),
    keys: ctx.services.keybindingsManager,
    invoke: (method, payload) => automationHost.invoke(method as never, payload as never),
    capabilityBinding: ownerPressBinding,
    setup: setupPlace(commandContext),
    systemSession: () => systemSessionOf(commandContext),
    sessionServices: () => sessionCapabilityServices(commandContext),
    daemonEndpoint: async () => {
      const connection = resolveConnectedHost({ configManager, homeDirectory });
      return connection.token !== null
        ? { baseUrl: connection.baseUrl, token: connection.token }
        : { unavailable: connection.unavailable?.reason ?? 'no connected-host credential was found' };
    },
    onDaemonBack: onDaemonAttached,
    program: 'agent',
    hookRuns: ctx.services.hookActivityTracker,
    sources: sessionsPlaceSources(sessionsPlaceHostOf(commandContext)),
    providerRegistry,
    spending: () => usageTracker,
    settings: getSettingsProgram,
    modals: input.surfaceModals,
    requestRender: render,
  });
  unsubs.push(() => places.stop());

  commandContext.openSettingsModal = (target) => places.openSettings(target);
  commandContext.openPlaceMenu = places.openMenu;
  commandContext.openPlace = (id, start) => {
    places.openPlace(id, start);
  };
  commandContext.runPlaceKey = (action) => {
    places.runKey(action);
  };
  commandContext.cycleModelPickerGroup = () => {
    if (input.modelPicker.active && input.modelPicker.mode === 'model') input.modelPicker.cycleGroupBy();
  };

  // A click on a status bar segment opens its view (status-line.ts); the Agent keeps no changes view, so its branch only reads.
  input.onFooterTarget = (target) => {
    if (target === 'mode') void openModeSegment(commandContext).finally(render);
    else if (target === 'notices') commandContext.openNotifications?.();
    else if (target === 'context') commandContext.openContextInspector?.();
    else if (target === 'model') commandContext.openModelPicker?.();
    else if (target === 'agents') commandContext.openAgents?.();
    else if (target === 'commands') commandContext.openCommandPalette?.();
    else if (target === 'places') commandContext.openPlaceMenu?.();
    else if (target === 'usage') commandContext.openPlace?.('money', { list: 'spending' });
    else if (target === 'bottom') {
      if (input.sessionView?.active) input.sessionView.follow();
      else input.transcriptScroll?.toBottom();
    }
    render();
  };
}
