import type { ApprovalScope, PermissionMode, RiskClass } from '@goodvibes/contracts';
import {
  expandShellCommandCandidates,
  extractCommandCandidatesFromRawInput,
  isModelNeverCapability,
  reachesProductPastGate,
  type PolicyDecision,
  type PolicyGate,
  type PolicyRequest,
  type TurnInputParty,
} from '@goodvibes/policy-jev';

/**
 * Unified Harness Approval Router lifted from `main@0793f5bee:harnesses/approval-router.ts`:
 * - Hard unconditional deny layer (`MODEL_NEVER`, non-owner read-only boundary, unverifiable commands, never-run)
 * - `ProductReachProbe` (`reachesProductPastGate`) ensuring GoodVibes internals are NEVER auto-approved even in `yolo`
 * - Clean separation of `'interactive'` (prompts owner when policy returns `'ask'`) vs `'autonomous'`
 *   (Fleet / background workers: NEVER blocks on a human, fails closed when policy/Jev returns `'ask'`).
 */

export type HarnessApprovalMode = 'interactive' | 'autonomous';

export type HarnessApprovalKind = 'command' | 'file-change' | 'permissions' | 'tool';

export interface HarnessApprovalInput {
  readonly callId: string;
  readonly toolName: string;
  readonly riskClass: RiskClass;
  readonly summary: string;
  readonly kind?: HarnessApprovalKind | undefined;
  readonly acpKind?: string | undefined;
  readonly command?: string | undefined;
  readonly targetPaths?: readonly string[] | undefined;
  readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
  readonly unverifiableReason?: string | undefined;
}

export interface HarnessApprovalDecision {
  readonly approved: boolean;
  readonly scope: ApprovalScope;
  readonly reason: string;
  readonly decidedBy: 'rule' | 'memory' | 'jev' | 'operator' | 'autonomous-fail-closed';
  readonly reachesProduct: boolean;
}

export interface CreateHarnessApprovalRouterOptions {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly policy: PolicyGate;
  readonly getPermissionMode: () => PermissionMode;
  readonly approvalMode: HarnessApprovalMode;
  readonly turnInputParty?: TurnInputParty | undefined;
  readonly goodvibesHomes?: readonly string[] | undefined;
  readonly askOwner?: ((
    req: HarnessApprovalInput & { readonly policyReason: string; readonly reachesProduct: boolean },
    signal?: AbortSignal,
  ) => Promise<{ readonly approved: boolean; readonly scope?: ApprovalScope | undefined }>) | undefined;
}

const READ_ONLY_HARNESS_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'read_file',
  'view_file',
  'glob',
  'grep',
  'rg',
  'ls',
  'list_dir',
  'find',
  'find_by_name',
  'web_search',
]);

/**
 * Inspect a harness approval payload for unverifiable/malformed/missing shell commands so
 * polymorphic or empty command payloads fail closed before ever reaching `yolo` or `jev-decides`.
 * Accepts both non-empty string commands AND valid non-empty `string[]` argv arrays (e.g. Codex `app-server`).
 */
export function detectUnverifiableCommand(
  toolNameOrReq:
    | string
    | {
        readonly toolName: string;
        readonly riskClass?: RiskClass | undefined;
        readonly kind?: HarnessApprovalKind | undefined;
        readonly acpKind?: string | undefined;
        readonly command?: string | undefined;
        readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
      },
  commandArg?: string | undefined,
  rawInputArg?: Readonly<Record<string, unknown>>,
): string | undefined {
  const req = typeof toolNameOrReq === 'string'
    ? { toolName: toolNameOrReq, command: commandArg, rawInput: rawInputArg }
    : toolNameOrReq;
  const isShellLike =
    req.riskClass === 'exec'
    || req.kind === 'command'
    || (req.acpKind ?? '').toLowerCase() === 'execute'
    || /^(?:exec|bash|shell|sh|run_command|command|terminal|execute)$/i.test(req.toolName);

  const rawInput = req.rawInput;
  const isValidArgvArray = (val: unknown): boolean =>
    Array.isArray(val) && val.length > 0 && val.every((el) => typeof el === 'string' && el.trim().length > 0);

  if (rawInput) {
    let foundValidCommand = Boolean(req.command && req.command.trim());
    const inspectContainer = (obj: Readonly<Record<string, unknown>>, prefix: string): string | undefined => {
      for (const key of ['command', 'cmd', 'script']) {
        if (key in obj && obj[key] !== undefined) {
          const val = obj[key];
          if (typeof val === 'string') {
            if (!val.trim()) return `Empty "${prefix}${key}" string in ${req.toolName} payload`;
            foundValidCommand = true;
          } else if ((key === 'command' || key === 'cmd') && Array.isArray(val)) {
            if (!isValidArgvArray(val)) {
              return `Malformed "${prefix}${key}" argv array in ${req.toolName} payload`;
            }
            foundValidCommand = true;
          } else {
            return `Non-string "${prefix}${key}" field (${typeof val}) in ${req.toolName} payload`;
          }
        }
      }
      if ('commands' in obj && obj['commands'] !== undefined) {
        if (!isValidArgvArray(obj['commands'])) {
          return `Malformed "${prefix}commands" array in ${req.toolName} payload`;
        }
        foundValidCommand = true;
      }
      return undefined;
    };
    const topErr = inspectContainer(rawInput, '');
    if (topErr) return topErr;
    const meta = rawInput['metadata'];
    if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
      const metaErr = inspectContainer(meta as Readonly<Record<string, unknown>>, 'metadata.');
      if (metaErr) return metaErr;
    }
    if (isShellLike && !foundValidCommand) {
      return `Missing verifiable command string in ${req.toolName} payload`;
    }
    return undefined;
  }

  if (!isShellLike) return undefined;

  // Even without rawInput, an exec/command call with an empty/missing command string cannot be verified
  if (!req.command || !req.command.trim()) {
    return `Missing verifiable command string for ${req.toolName}`;
  }
  return undefined;
}

/**
 * Hard unconditional deny check evaluated BEFORE every permission mode (including `yolo` & `just-vibes`).
 */
export function evaluateHostedHarnessPolicyDeny(input: {
  readonly policy: PolicyGate;
  readonly workspaceRoot: string;
  readonly req: HarnessApprovalInput;
  readonly turnInputParty?: TurnInputParty | undefined;
}): { readonly denied: boolean; readonly reason?: string | undefined } {
  if (isModelNeverCapability(input.req.toolName)) {
    return { denied: true, reason: `Blocked by MODEL_NEVER: "${input.req.toolName}" requires direct owner action.` };
  }
  const unverifiable = input.req.unverifiableReason ?? detectUnverifiableCommand(input.req);
  if (unverifiable) {
    return { denied: true, reason: `Blocked unverifiable command: ${unverifiable}` };
  }
  const allCmds = [
    ...(input.req.command ? [input.req.command] : []),
    ...extractCommandCandidatesFromRawInput(input.req.rawInput),
  ];
  const effectiveRisk: RiskClass =
    input.req.riskClass === 'read' && allCmds.length > 0 ? 'exec' : input.req.riskClass;
  if (input.turnInputParty?.party === 'other' && effectiveRisk !== 'read') {
    const who = input.turnInputParty.who ? ` (${input.turnInputParty.who})` : '';
    return { denied: true, reason: `Non-owner turn${who} is strictly read-only; blocked ${input.req.toolName}.` };
  }
  for (const cmd of allCmds) {
    const neverRun = input.policy.checkNeverRun(cmd, input.workspaceRoot);
    if (neverRun) return { denied: true, reason: neverRun };
  }
  return { denied: false };
}

/**
 * Create a unified approval router shared across all external CLI harnesses (`claude-code`,
 * `codex`, `opencode`, `muse`, `acp`) and GoodVibes Native.
 */
export function createHarnessApprovalRouter(options: CreateHarnessApprovalRouterOptions): {
  evaluate(req: HarnessApprovalInput, signal?: AbortSignal): Promise<HarnessApprovalDecision>;
} {
  return {
    async evaluate(req: HarnessApprovalInput, signal?: AbortSignal): Promise<HarnessApprovalDecision> {
      const unverifiable = req.unverifiableReason ?? detectUnverifiableCommand(req);
      const mode = options.getPermissionMode();

      // 1. Compute product-reach probe up front (including expanded shell candidates from req.command + req.rawInput)
      const allCmds = [
        ...(req.command ? [req.command] : []),
        ...extractCommandCandidatesFromRawInput(req.rawInput),
      ];
      const expandedCmds: string[] = [];
      for (const cmd of allCmds) {
        for (const exp of expandShellCommandCandidates(cmd, options.workspaceRoot)) {
          if (!expandedCmds.includes(exp)) expandedCmds.push(exp);
        }
      }
      const reach = reachesProductPastGate(
        {
          toolName: req.toolName,
          workspaceRoot: options.workspaceRoot,
          command: req.command,
          targetPaths: req.targetPaths,
          rawInput: req.rawInput,
          goodvibesHomes: options.goodvibesHomes,
        },
        expandedCmds,
      );

      // 2. Hard unconditional deny layer (before any mode fast-path)
      const hardDeny = evaluateHostedHarnessPolicyDeny({
        policy: options.policy,
        workspaceRoot: options.workspaceRoot,
        req: { ...req, unverifiableReason: unverifiable },
        turnInputParty: options.turnInputParty,
      });
      if (hardDeny.denied) {
        return {
          approved: false,
          scope: 'once',
          reason: hardDeny.reason ?? 'Blocked by hard policy rail.',
          decidedBy: 'rule',
          reachesProduct: reach.reachesProduct,
        };
      }

      // 3. Fast read-only allowlist ONLY when `!reachesProduct` and ZERO command payloads exist (never downgrade exec/polymorphic commands to read!)
      const effectiveRisk: RiskClass =
        allCmds.length > 0 && req.riskClass === 'read'
          ? 'exec'
          : req.riskClass === 'read'
              || (READ_ONLY_HARNESS_TOOLS.has(req.toolName.toLowerCase()) && allCmds.length === 0 && req.riskClass !== 'exec')
            ? 'read'
            : req.riskClass;

      const policyReq: PolicyRequest = {
        sessionId: options.sessionId,
        workspaceRoot: options.workspaceRoot,
        toolName: req.toolName,
        riskClass: effectiveRisk,
        summary: req.summary,
        command: req.command,
        targetPaths: req.targetPaths,
        rawInput: req.rawInput,
        rawCommandUnverifiable: unverifiable,
        turnInputParty: options.turnInputParty,
        goodvibesHomes: options.goodvibesHomes,
        mode,
        signal,
      };

      const decision: PolicyDecision = await options.policy.evaluate(policyReq);
      if (decision.action === 'allow') {
        // Double-fence: product-reach actions MUST NEVER be auto-approved even if a custom rule returned allow
        if (!reach.reachesProduct) {
          return {
            approved: true,
            scope: 'once',
            reason: decision.reason,
            decidedBy: decision.decidedBy,
            reachesProduct: false,
          };
        }
      }
      if (decision.action === 'deny') {
        return {
          approved: false,
          scope: 'once',
          reason: decision.reason,
          decidedBy: decision.decidedBy,
          reachesProduct: reach.reachesProduct,
        };
      }

      // 4. Autonomous mode (Fleet / background workers): NEVER block on a human; fail closed on 'ask' or product-reach
      if (options.approvalMode === 'autonomous') {
        return {
          approved: false,
          scope: 'once',
          reason: reach.reachesProduct
            ? `Autonomous session blocked product-reach action: ${reach.reason ?? req.toolName}`
            : `Autonomous session requires explicit approval (fail-closed): ${decision.reason}`,
          decidedBy: 'autonomous-fail-closed',
          reachesProduct: reach.reachesProduct,
        };
      }

      // 5. Interactive mode: escalate to owner prompt callback
      if (!options.askOwner) {
        return {
          approved: false,
          scope: 'once',
          reason: `No interactive approval handler configured: ${decision.reason}`,
          decidedBy: decision.decidedBy,
          reachesProduct: reach.reachesProduct,
        };
      }

      const ownerRes = await options.askOwner(
        {
          ...req,
          policyReason: reach.reachesProduct ? (reach.reason ?? decision.reason) : decision.reason,
          reachesProduct: reach.reachesProduct,
        },
        signal,
      );
      return {
        approved: ownerRes.approved,
        // Never widen product-reach approval beyond one-shot `'once'`
        scope: reach.reachesProduct ? 'once' : (ownerRes.scope ?? 'once'),
        reason: ownerRes.approved ? 'Approved by owner.' : 'Denied by owner.',
        decidedBy: 'operator',
        reachesProduct: reach.reachesProduct,
      };
    },
  };
}
