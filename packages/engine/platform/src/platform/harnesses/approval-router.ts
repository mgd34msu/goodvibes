/**
 * Unified approval routing for hosted CLI harnesses across Claude Code
 * (`canUseTool`), Codex CLI (`item/* /requestApproval`), and ACP
 * (`session/request_permission`).
 *
 * Two clear modes:
 * - `'interactive'`: follows GoodVibes's active permission mode (`ask-me`,
 *   `jev-decides`, `yolo`, `just-vibes`, `plan`).
 * - `'autonomous'`: for background Fleet workers; uses Jev/policy evaluation
 *   only and never blocks waiting for a human. Fails closed if no autonomous
 *   evaluator is configured.
 */
import type {
  HostedHarnessApprovalDecision,
  HostedHarnessApprovalHandler,
  HostedHarnessApprovalMode,
  HostedHarnessApprovalRequest,
  HostedHarnessPermissionMode,
} from './types.js';

export type HostedHarnessJevOutcome =
  | { readonly action: 'allow'; readonly reason?: string | undefined; readonly scope?: 'once' | 'session' | undefined }
  | { readonly action: 'deny'; readonly reason: string }
  | { readonly action: 'ask'; readonly reason?: string | undefined };

export interface HostedHarnessApprovalRouterOptions {
  readonly mode: HostedHarnessApprovalMode;
  readonly getPermissionMode?: (() => HostedHarnessPermissionMode) | undefined;
  /** Interactive user confirmation callback (used in `ask-me`, and `jev-decides` when Jev defers). */
  readonly askUser?: HostedHarnessApprovalHandler | undefined;
  /** Jev / autonomous policy evaluator (used in `jev-decides`, `just-vibes`, and `autonomous` mode). */
  readonly evaluateAutonomous?: ((
    request: HostedHarnessApprovalRequest,
    signal: AbortSignal,
  ) => Promise<HostedHarnessJevOutcome>) | undefined;
  /** Optional hard policy check applied first across every mode, including `yolo` and `just-vibes` (e.g. never-run rules). */
  readonly checkPolicyDeny?: ((request: HostedHarnessApprovalRequest) => string | undefined) | undefined;
}

const READ_ONLY_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'glob',
  'grep',
  'ls',
  'list_dir',
  'search',
  'web_search',
  'websearch',
  'view_file',
]);

function isLikelyReadOnlyRequest(request: HostedHarnessApprovalRequest): boolean {
  if (request.kind === 'command' || request.kind === 'file-change' || request.kind === 'permissions') {
    return false;
  }
  const normalized = request.toolName.trim().toLowerCase();
  return READ_ONLY_TOOL_NAMES.has(normalized);
}

/**
 * Create a single `HostedHarnessApprovalHandler` that enforces GoodVibes's
 * interactive permission mode or Fleet autonomous admission consistently
 * across every hosted CLI harness.
 */
export function createHostedHarnessApprovalHandler(
  options: HostedHarnessApprovalRouterOptions,
): HostedHarnessApprovalHandler {
  return async (
    request: HostedHarnessApprovalRequest,
    signal: AbortSignal,
  ): Promise<HostedHarnessApprovalDecision> => {
    if (signal.aborted) {
      return { approved: false, reason: 'Approval request was cancelled.' };
    }

    const hardDeny = options.checkPolicyDeny?.(request);
    if (hardDeny !== undefined) {
      return { approved: false, reason: hardDeny };
    }

    if (options.mode === 'autonomous') {
      if (!options.evaluateAutonomous) {
        return {
          approved: false,
          reason: 'Autonomous harness approval failed closed: no Jev or policy evaluator is configured.',
        };
      }
      const outcome = await options.evaluateAutonomous(request, signal);
      if (outcome.action === 'allow') {
        return {
          approved: true,
          ...(outcome.scope !== undefined ? { scope: outcome.scope } : {}),
          ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
        };
      }
      return {
        approved: false,
        reason: outcome.reason ?? 'Autonomous policy requires human confirmation, which is unavailable for background Fleet harnesses.',
      };
    }

    const permissionMode = options.getPermissionMode?.() ?? 'ask-me';

    if (permissionMode === 'yolo') {
      return {
        approved: true,
        scope: 'once',
        reason: `Allowed by active GoodVibes permission mode (${permissionMode}).`,
      };
    }

    if (permissionMode === 'just-vibes') {
      if (options.evaluateAutonomous) {
        const outcome = await options.evaluateAutonomous(request, signal);
        if (outcome.action === 'allow') {
          return {
            approved: true,
            ...(outcome.scope !== undefined ? { scope: outcome.scope } : {}),
            ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
          };
        }
        if (outcome.action === 'deny') {
          return { approved: false, reason: outcome.reason };
        }
        return {
          approved: false,
          reason: outcome.reason
            ? `Held for owner review in just-vibes mode: ${outcome.reason}`
            : 'Held for owner review in just-vibes mode.',
        };
      }
      return {
        approved: false,
        reason: 'Held for owner review in just-vibes mode.',
      };
    }

    if (permissionMode === 'plan') {
      if (isLikelyReadOnlyRequest(request)) {
        return { approved: true, scope: 'once', reason: 'Read-only inspection allowed in plan mode.' };
      }
      return {
        approved: false,
        reason: 'Refused in plan mode: mutating commands and edits are disabled.',
      };
    }

    if (permissionMode === 'jev-decides' && options.evaluateAutonomous) {
      const outcome = await options.evaluateAutonomous(request, signal);
      if (outcome.action === 'allow') {
        return {
          approved: true,
          ...(outcome.scope !== undefined ? { scope: outcome.scope } : {}),
          ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
        };
      }
      if (outcome.action === 'deny') {
        return { approved: false, reason: outcome.reason };
      }
      // outcome.action === 'ask': fall through to interactive user prompt
    }

    if (!options.askUser) {
      return {
        approved: false,
        reason: `Interactive approval required (${permissionMode}) but no terminal approval prompt is attached.`,
      };
    }

    return options.askUser(request, signal);
  };
}
