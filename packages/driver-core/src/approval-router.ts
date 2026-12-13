import { homedir } from 'node:os';
import type { ApprovalScope, PermissionMode, RiskClass } from '@goodvibes/contracts';
import {
  extractCommandCandidatesFromRawInput,
  isModelNeverCapability,
  normalizeCandidatePath,
  reachesProductPastGate,
  type PolicyDecision,
  type PolicyGate,
  type PolicyRequest,
  type TurnInputParty,
} from '@goodvibes/policy';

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
  readonly signal?: AbortSignal | undefined;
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
    Array.isArray(val)
    && val.length > 0
    && typeof val[0] === 'string'
    && val[0].trim().length > 0
    && val.every((el) => typeof el === 'string');
  const isPlainObj = (val: unknown): val is Readonly<Record<string, unknown>> => {
    if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
    const proto: unknown = Object.getPrototypeOf(val);
    return proto === Object.prototype || proto === null;
  };
  const isValidArgsTail = (val: unknown): boolean =>
    Array.isArray(val) && val.every((el) => typeof el === 'string');
  const nestedCommandContainerKeys = new Set([
    'command',
    'cmd',
    'script',
    'argv',
    'args',
    'cmd_base64',
    'commands',
    'cwd',
    'working_dir',
    'workingDirectory',
    'env',
    'metadata',
    'subject',
  ]);

  if (rawInput) {
    let foundValidCommand = Boolean(req.command && req.command.trim());
    const inspectContainer = (
      obj: Readonly<Record<string, unknown>>,
      prefix: string,
      options?: {
        readonly allowCommandsArray?: boolean | undefined;
        readonly allowNestedMetadata?: boolean | undefined;
        readonly requireBaseCommand?: boolean | undefined;
      },
    ): string | undefined => {
      const allowCommandsArray = options?.allowCommandsArray !== false;
      const allowNestedMetadata = options?.allowNestedMetadata === true;
      const requireBaseCommand = options?.requireBaseCommand === true;
      let hasBaseCommandInObj = false;
      let hasAnyCommandInObj = false;
      if (!allowNestedMetadata) {
        for (const nestedKey of ['metadata', 'subject'] as const) {
          if (nestedKey in obj && obj[nestedKey] !== undefined) {
            const nested = obj[nestedKey];
            if (!isPlainObj(nested)) {
              return `Malformed nested "${prefix}${nestedKey}" in ${req.toolName} payload`;
            }
            for (const key of nestedCommandContainerKeys) {
              if (key in nested && nested[key] !== undefined) {
                return `Nested "${prefix}${nestedKey}.${key}" is not verifiable in ${req.toolName} payload`;
              }
            }
          }
        }
      }
      for (const dirKey of ['cwd', 'working_dir', 'workingDirectory'] as const) {
        if (dirKey in obj && obj[dirKey] !== undefined) {
          const val = obj[dirKey];
          if (typeof val !== 'string' || !val.trim()) {
            return `Non-string or empty "${prefix}${dirKey}" field (${typeof val}) in ${req.toolName} payload`;
          }
        }
      }
      for (const key of ['command', 'cmd', 'script']) {
        if (key in obj && obj[key] !== undefined) {
          const val = obj[key];
          if (typeof val === 'string') {
            if (!val.trim()) return `Empty "${prefix}${key}" string in ${req.toolName} payload`;
            foundValidCommand = true;
            hasAnyCommandInObj = true;
            if (key === 'command' || key === 'cmd') hasBaseCommandInObj = true;
          } else if ((key === 'command' || key === 'cmd') && Array.isArray(val)) {
            if (!isValidArgvArray(val)) {
              return `Malformed "${prefix}${key}" argv array in ${req.toolName} payload`;
            }
            foundValidCommand = true;
            hasAnyCommandInObj = true;
            hasBaseCommandInObj = true;
          } else {
            return `Non-string "${prefix}${key}" field (${typeof val}) in ${req.toolName} payload`;
          }
        }
      }
      if ('argv' in obj && obj['argv'] !== undefined) {
        if (!isValidArgvArray(obj['argv'])) {
          return `Malformed "${prefix}argv" array in ${req.toolName} payload`;
        }
        foundValidCommand = true;
        hasAnyCommandInObj = true;
        hasBaseCommandInObj = true;
      }
      if ('args' in obj && obj['args'] !== undefined) {
        if (!isValidArgsTail(obj['args'])) {
          return `Malformed "${prefix}args" array in ${req.toolName} payload`;
        }
        const argsArr = obj['args'] as string[];
        if (argsArr.length > 0 && !hasBaseCommandInObj && (requireBaseCommand || !(req.command && req.command.trim()))) {
          return `Orphan "${prefix}args" array without verifiable base command in ${req.toolName} payload`;
        }
      }
      if ('cmd_base64' in obj && obj['cmd_base64'] !== undefined) {
        if (typeof obj['cmd_base64'] !== 'string' || !obj['cmd_base64'].trim()) {
          return `Malformed "${prefix}cmd_base64" field in ${req.toolName} payload`;
        }
        const compactB64 = obj['cmd_base64'].replace(/\s+/g, '');
        if (
          compactB64.length === 0
          || compactB64.length % 4 !== 0
          || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(compactB64)
        ) {
          return `Non-base64 "${prefix}cmd_base64" field in ${req.toolName} payload`;
        }
        const rawBytes = Buffer.from(compactB64, 'base64');
        if (rawBytes.includes(0)) {
          return `NUL-byte "${prefix}cmd_base64" command in ${req.toolName} payload`;
        }
        const decoded = rawBytes.toString('utf8').trim();
        if (!decoded) {
          return `Empty decoded "${prefix}cmd_base64" command in ${req.toolName} payload`;
        }
        foundValidCommand = true;
        hasAnyCommandInObj = true;
      }
      if ('commands' in obj && obj['commands'] !== undefined) {
        if (!allowCommandsArray) {
          return `Nested "${prefix}commands" array is not verifiable in ${req.toolName} payload`;
        }
        const list = obj['commands'];
        if (!Array.isArray(list) || list.length === 0) {
          return `Malformed "${prefix}commands" array in ${req.toolName} payload`;
        }
        for (let ci = 0; ci < list.length; ci += 1) {
          const item = list[ci];
          if (typeof item === 'string') {
            if (!item.trim()) {
              return `Empty "${prefix}commands[${ci}]" string in ${req.toolName} payload`;
            }
            foundValidCommand = true;
            hasAnyCommandInObj = true;
          } else if (Array.isArray(item)) {
            if (!isValidArgvArray(item)) {
              return `Malformed "${prefix}commands[${ci}]" argv array in ${req.toolName} payload`;
            }
            foundValidCommand = true;
            hasAnyCommandInObj = true;
          } else if (isPlainObj(item)) {
            const entryErr = inspectContainer(item, `${prefix}commands[${ci}].`, {
              allowCommandsArray: false,
              allowNestedMetadata: false,
              requireBaseCommand: true,
            });
            if (entryErr) return entryErr;
            hasAnyCommandInObj = true;
          } else {
            return `Malformed "${prefix}commands[${ci}]" element (${item === null ? 'null' : typeof item}) in ${req.toolName} payload`;
          }
        }
      }
      if (requireBaseCommand && !hasAnyCommandInObj) {
        return `Unsupported or empty command entry object at "${prefix.replace(/\.$/, '')}" in ${req.toolName} payload`;
      }
      return undefined;
    };
    const topErr = inspectContainer(rawInput, '', { allowNestedMetadata: true });
    if (topErr) return topErr;
    for (const nestedKey of ['metadata', 'subject'] as const) {
      const nested = rawInput[nestedKey];
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        const nestedErr = inspectContainer(nested as Readonly<Record<string, unknown>>, `${nestedKey}.`, {
          allowNestedMetadata: false,
        });
        if (nestedErr) return nestedErr;
      }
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

export interface HarnessApprovalTargets {
  readonly commands: readonly string[];
  readonly primaryCommand?: string | undefined;
  readonly targetPaths: readonly string[];
  readonly unverifiableReason?: string | undefined;
}

/**
 * Canonical command & path extractor shared across ALL external CLI harnesses (`claude-code`,
 * `codex`, `opencode`, `muse`, `acp`) so every driver speaks ONE policy extraction contract.
 * Delegates shell command extraction to `@goodvibes/policy`'s `extractCommandCandidatesFromRawInput`
 * (covering `command`, `cmd`, `script`, `commands`, `argv`, `args`, `cmd_base64`, `metadata`, `subject`)
 * and extracts every file/directory target (`path`, `file_path`, `grantRoot`, `permissions.fileSystem`,
 * `subject.path`, `locations`, `edits`, `file_ops`, `cwd`, `working_dir`, `workingDirectory`).
 */
export function extractHarnessApprovalTargets(input: {
  readonly toolName: string;
  readonly riskClass?: RiskClass | undefined;
  readonly kind?: HarnessApprovalKind | undefined;
  readonly acpKind?: string | undefined;
  readonly command?: string | undefined;
  readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
}): HarnessApprovalTargets {
  const unverifiableReason = detectUnverifiableCommand(input);
  const commands: string[] = [];
  const addCmd = (c: string | undefined): void => {
    const t = c?.trim();
    if (t && !commands.includes(t)) commands.push(t);
  };
  addCmd(input.command);
  for (const c of extractCommandCandidatesFromRawInput(input.rawInput, input.command)) {
    addCmd(c);
  }

  const normalizedTool = input.toolName.trim().toLowerCase();
  const baseTool = normalizedTool.includes(':')
    ? normalizedTool.slice(normalizedTool.lastIndexOf(':') + 1)
    : normalizedTool;
  const skipPatternAsPath = new Set(['grep', 'grep_search', 'ripgrep', 'rg', 'search']).has(baseTool);

  const targetPaths: string[] = [];
  const addPath = (p: unknown): void => {
    if (typeof p === 'string') {
      const t = p.trim();
      if (t && !targetPaths.includes(t)) targetPaths.push(t);
    }
  };
  const visitPaths = (obj: Readonly<Record<string, unknown>>, depth: number): void => {
    if (depth > 4) return;
    for (const k of [
      'path',
      'file_path',
      'filePath',
      'filepath',
      'file',
      'source',
      'src',
      'from',
      'to',
      'old_path',
      'new_path',
      'oldPath',
      'newPath',
      'target',
      'targetPath',
      'target_path',
      'destination',
      'dest',
      'notebook_path',
      'notebookPath',
      'uri',
      'fileUri',
      'file_uri',
      'directory',
      'dir',
      'cwd',
      'working_dir',
      'workingDirectory',
      'grantRoot',
      'grant_root',
      'root',
      'basePath',
      'base_path',
      'search_path',
      'searchPath',
      'folder',
      'glob',
      ...(skipPatternAsPath ? [] : ['pattern']),
    ]) {
      addPath(obj[k]);
    }
    for (const k of [
      'paths',
      'files',
      'targets',
      'targetPaths',
      'target_paths',
      'directories',
      'dirs',
      'globs',
      ...(skipPatternAsPath ? [] : ['patterns']),
    ]) {
      if (Array.isArray(obj[k])) {
        for (const item of obj[k] as unknown[]) {
          if (typeof item === 'string') addPath(item);
          else if (item && typeof item === 'object' && !Array.isArray(item)) {
            visitPaths(item as Readonly<Record<string, unknown>>, depth + 1);
          }
        }
      }
    }
    for (const k of ['locations', 'edits', 'file_ops', 'notebook_operations']) {
      const container = obj[k];
      if (Array.isArray(container)) {
        for (const item of container as unknown[]) {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            visitPaths(item as Readonly<Record<string, unknown>>, depth + 1);
          }
        }
      } else if (container && typeof container === 'object') {
        visitPaths(container as Readonly<Record<string, unknown>>, depth + 1);
      }
    }
    const perms = obj['permissions'];
    if (perms && typeof perms === 'object' && !Array.isArray(perms)) {
      const fsPerms = (perms as Record<string, unknown>)['fileSystem'];
      if (fsPerms && typeof fsPerms === 'object' && !Array.isArray(fsPerms)) {
        for (const side of ['read', 'write'] as const) {
          const arr = (fsPerms as Record<string, unknown>)[side];
          if (Array.isArray(arr)) {
            for (const item of arr) addPath(item);
          }
        }
      }
    }
    for (const nestedKey of ['metadata', 'subject'] as const) {
      const nested = obj[nestedKey];
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        visitPaths(nested as Readonly<Record<string, unknown>>, depth + 1);
      }
    }
  };
  if (input.rawInput) {
    visitPaths(input.rawInput, 0);
  }

  return {
    commands,
    ...(commands[0] !== undefined ? { primaryCommand: commands[0] } : {}),
    targetPaths,
    ...(unverifiableReason !== undefined ? { unverifiableReason } : {}),
  };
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
  if (isModelNeverCapability(input.req.toolName, input.req.rawInput)) {
    return { denied: true, reason: `Blocked by MODEL_NEVER: "${input.req.toolName}" requires direct owner action.` };
  }
  const unverifiable = input.req.unverifiableReason ?? detectUnverifiableCommand(input.req);
  if (unverifiable) {
    return { denied: true, reason: `Blocked unverifiable command: ${unverifiable}` };
  }
  const allCmds = [
    ...(input.req.command ? [input.req.command] : []),
    ...extractCommandCandidatesFromRawInput(input.req.rawInput, input.req.command),
  ];
  const effectiveRisk: RiskClass =
    input.req.riskClass === 'read' && allCmds.length > 0 ? 'exec' : input.req.riskClass;
  if (input.turnInputParty?.party === 'other' && effectiveRisk !== 'read') {
    const who = input.turnInputParty.who ? ` (${input.turnInputParty.who})` : '';
    return { denied: true, reason: `Non-owner turn${who} is strictly read-only; blocked ${input.req.toolName}.` };
  }
  const homeDir = process.env['HOME']?.trim() || homedir();
  const candidateCwds = new Set<string>([input.workspaceRoot]);
  if (input.req.rawInput) {
    const visitCwd = (obj: Readonly<Record<string, unknown>>, depth: number): void => {
      if (depth > 3) return;
      for (const k of ['cwd', 'working_dir', 'workingDirectory'] as const) {
        const v = obj[k];
        if (typeof v === 'string' && v.trim()) {
          const norm = normalizeCandidatePath(v, input.workspaceRoot, homeDir);
          if (norm) candidateCwds.add(norm);
        }
      }
      if (Array.isArray(obj['commands'])) {
        for (const item of obj['commands'] as unknown[]) {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            visitCwd(item as Readonly<Record<string, unknown>>, depth + 1);
          }
        }
      }
      for (const nk of ['metadata', 'subject'] as const) {
        const sub = obj[nk];
        if (sub && typeof sub === 'object' && !Array.isArray(sub)) {
          visitCwd(sub as Readonly<Record<string, unknown>>, depth + 1);
        }
      }
    };
    visitCwd(input.req.rawInput, 0);
  }
  for (const cmd of allCmds) {
    for (const checkCwd of candidateCwds) {
      const neverRun = input.policy.checkNeverRun(cmd, checkCwd, input.req.rawInput);
      if (neverRun) return { denied: true, reason: neverRun };
    }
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
      const effectiveSignal: AbortSignal | undefined =
        signal && req.signal && signal !== req.signal
          ? AbortSignal.any([signal, req.signal])
          : signal ?? req.signal;
      if (effectiveSignal?.aborted) {
        return {
          approved: false,
          scope: 'once',
          reason: 'Approval request cancelled before evaluation.',
          decidedBy: 'rule',
          reachesProduct: false,
        };
      }
      const unverifiable = req.unverifiableReason ?? detectUnverifiableCommand(req);
      const mode = options.getPermissionMode();

      // 1. Compute product-reach probe up front (letting `reachesProductPastGate` walk raw commands with POSIX quoting intact)
      const allCmds = [
        ...(req.command ? [req.command] : []),
        ...extractCommandCandidatesFromRawInput(req.rawInput, req.command),
      ];
      const reach = reachesProductPastGate({
        toolName: req.toolName,
        workspaceRoot: options.workspaceRoot,
        command: req.command,
        targetPaths: req.targetPaths,
        rawInput: req.rawInput,
        goodvibesHomes: options.goodvibesHomes,
      });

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

      // 3. Never downgrade write/admin/network/file-change/permissions to 'read'; promote read+commands to 'exec'
      const effectiveRisk: RiskClass =
        allCmds.length > 0 && req.riskClass === 'read' ? 'exec' : req.riskClass;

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
        signal: effectiveSignal,
      };

      const decision: PolicyDecision = await options.policy.evaluate(policyReq);
      if (effectiveSignal?.aborted) {
        return {
          approved: false,
          scope: 'once',
          reason: 'Approval request cancelled during policy evaluation.',
          decidedBy: 'rule',
          reachesProduct: reach.reachesProduct,
        };
      }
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
        effectiveSignal,
      );
      if (effectiveSignal?.aborted) {
        return {
          approved: false,
          scope: 'once',
          reason: 'Approval request cancelled before owner decision applied.',
          decidedBy: 'rule',
          reachesProduct: reach.reachesProduct,
        };
      }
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
