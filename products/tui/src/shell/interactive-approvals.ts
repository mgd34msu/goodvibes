/**
 * Approval card queue, broker subscription, delegated-agent wait signalling,
 * permission-prompt alert wrapping, and CI fix-session offer wiring for TUI.
 */
import type { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import { waitingAskOf } from '@goodvibes/engine/terminal-shell/work-board-input';
import { programNotices } from '@goodvibes/engine/terminal-shell/places';
import { wrapDelegatedAgentAskCallback } from '@goodvibes/engine/terminal-shell/interactive-wiring';
import { readTuiConfigValue } from '../config/host-settings.ts';
import { buildPendingPermissionExtras } from '../permissions/prompt.ts';
import {
  createApprovalCardQueue,
  handleBrokerApprovalChange,
  settledAskDecision,
  sweepBrokerApprovals,
} from '../permissions/broker-approval-card.ts';
import { wrapRequestPermissionWithAlert } from '../core/approval-alert.ts';
import type { createTerminalNotifier } from '../core/terminal-notifier.ts';
import type { BootstrapContext } from '../runtime/bootstrap.ts';
import type { PendingPermissionState } from './blocking-input.ts';
import { FIX_SESSION_CHORD_LABEL, type ShellActionOffers } from './retry-affordance.ts';

export type LocalApprovalCard = {
  readonly request: Parameters<typeof buildPendingPermissionExtras>[0];
  readonly resolve: Parameters<typeof buildPendingPermissionExtras>[1];
  readonly queuedAt: number;
};

export interface TuiApprovalCardsHandle {
  readonly getPending: () => PendingPermissionState | null;
  readonly setPending: (next: PendingPermissionState | null) => void;
  readonly nextCard: () => void;
  readonly queueSize: () => number;
  readonly wirePermissionRequest: (terminalNotifier: ReturnType<typeof createTerminalNotifier>) => void;
}

export function wireTuiApprovalCards(deps: {
  readonly ctx: BootstrapContext;
  readonly configManager: ConfigManager;
  readonly actionOffers: ShellActionOffers;
  readonly render: () => void;
}): TuiApprovalCardsHandle {
  const { ctx, configManager, actionOffers, render } = deps;
  const { conversation, runtime, commandContext, uiServices, permissionPromptRef, systemMessageRouter } = ctx;
  const { approvalBroker } = ctx.services;

  let pendingPermission: PendingPermissionState | null = null;
  const offeredFixSessions = new Set<string>();

  // Your agents lists the ask on screen with its card's words (terminal-shell work-board-input.ts).
  commandContext.waitingAsks = () => waitingAskOf(pendingPermission);
  commandContext.armFixSessionAttach = (fixSessionId) => {
    if (offeredFixSessions.has(fixSessionId)) return; // a repeated run result offers it once
    offeredFixSessions.add(fixSessionId);
    actionOffers.fixSessionId = fixSessionId;
    systemMessageRouter.high(`[CI] Fix session ready: ${FIX_SESSION_CHORD_LABEL} opens it (or /resume ${fixSessionId}).`);
    render();
  };

  const localCards = createApprovalCardQueue<LocalApprovalCard>({
    getPending: () => pendingPermission,
    callIdOf: (card) => card.request.callId,
    show: ({ request, resolve, queuedAt }) => {
      // An ask that waited behind another card may have been settled meanwhile, on another surface, with an amended or per-hunk answer.
      const settled = settledAskDecision(approvalBroker.listApprovals(Number.MAX_SAFE_INTEGER), request.callId, queuedAt);
      if (settled) {
        resolve(settled);
        return false;
      }
      const answer = wrapDelegatedAgentAskCallback({
        bus: uiServices.runtime.runtimeBus,
        sessionId: runtime.sessionId,
        request,
        resolve,
      });
      pendingPermission = { ...request, ...buildPendingPermissionExtras(request, answer, approvalBroker) };
      render();
      return true;
    },
  });

  const brokerCardParams = {
    broker: approvalBroker,
    render,
    notify: (message: string) => {
      systemMessageRouter.high(message);
      render();
    },
    getPending: () => pendingPermission,
    setPending: (next: PendingPermissionState | null) => {
      pendingPermission = next;
      if (next === null) localCards.next();
    },
  };

  approvalBroker.subscribe((approval) => {
    handleBrokerApprovalChange({ ...brokerCardParams, approval });
    queueMicrotask(() =>
      sweepBrokerApprovals({
        ...brokerCardParams,
        listApprovals: () => approvalBroker.listApprovals(Number.MAX_SAFE_INTEGER),
      }),
    );
  });

  const wirePermissionRequest = (terminalNotifier: ReturnType<typeof createTerminalNotifier>): void => {
    permissionPromptRef.requestPermission = wrapRequestPermissionWithAlert(
      // The broker aborts the signal when the ask is cancelled, expires or is decided elsewhere: a waiting ask
      // leaves the queue, its card comes down if it is on screen, and the call settles as a denial.
      (request, options) =>
        new Promise((resolve) => {
          const signal = options?.signal;
          const deny = (): void => resolve({ approved: false, remember: false });
          if (signal?.aborted) {
            deny();
            return;
          }
          const card: LocalApprovalCard = { request, resolve, queuedAt: Date.now() };
          signal?.addEventListener(
            'abort',
            () => {
              if (localCards.withdraw(card)) {
                deny();
                render();
                return;
              }
              if (pendingPermission?.callId !== request.callId) return;
              pendingPermission = null;
              deny();
              localCards.next();
              render();
            },
            { once: true },
          );
          localCards.offer(card);
        }),
      {
        focusTracker: ctx.services.focusTracker,
        configGet: (k: string) => readTuiConfigValue(configManager, k),
        notices: programNotices,
        terminalNotifier,
        conversation,
      },
    );
  };

  return {
    getPending: () => pendingPermission,
    setPending: (next) => {
      pendingPermission = next;
    },
    nextCard: () => localCards.next(),
    queueSize: () => localCards.size(),
    wirePermissionRequest,
  };
}
