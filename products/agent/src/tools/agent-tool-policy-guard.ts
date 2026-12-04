import { posix } from 'node:path';
import { readModeCategory, type Tool } from '@goodvibes/engine/platform/platform/types';
import {
  assertProjectionExecution,
  ToolInputProjectionError,
  type ToolInputProjector,
  type ToolRegistry,
} from '@goodvibes/engine/platform/platform/tools';
import { wrapAgentContextToolForAgentPolicy } from './agent-context-policy.ts';
import {
  AGENT_READ_ADMISSION_DENIAL_MESSAGE,
  validateAgentSettingsMechanics,
  type SettingsToolArgs,
} from '@goodvibes/engine/platform/platform/gate/policy';
import type { AgentToolPolicyInvocationExplanation } from './agent-tool-policy-guard-types.ts';
import {
  agentReadModesFor,
  declareAgentReadModes,
  installAgentToolPolicy,
} from '@goodvibes/engine/terminal-shell/agent-turn/read-modes';
export type { AgentToolPolicyInvocationExplanation } from './agent-tool-policy-guard-types.ts';

interface SshReadCapture {
  readonly paths: readonly string[];
  released: boolean;
}

const sshReadCaptures = new WeakMap<object, SshReadCapture>();
let sshReadProjectionSequence = 0;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * Block every path inside `.goodvibes/` except strictly nested worktree files under
 * `.goodvibes/.worktrees/<wt>/...` or `.goodvibes/worktrees/<wt>/...`, matching the
 * local sandbox boundary so no GoodVibes secret, token, pairing, payment key, or
 * cloud credential store can be read via SSH.
 */
function isSshProtectedGoodVibesPath(normalizedPosixPath: string): boolean {
  const segments = normalizedPosixPath.split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    if (segments[i]!.toLowerCase() !== '.goodvibes') continue;
    const next = segments[i + 1]?.toLowerCase();
    const isWorktreeSubtree = (next === '.worktrees' || next === 'worktrees') && i + 2 < segments.length;
    if (!isWorktreeSubtree) return true;
  }
  return false;
}

function extractSshReadCwd(args: Record<string, unknown>): string | undefined {
  if (args.cwd === undefined) return undefined;
  if (
    typeof args.cwd !== 'string'
    || args.cwd.length === 0
    || CONTROL_CHAR_RE.test(args.cwd)
    || args.cwd !== args.cwd.trim()
  ) {
    throw new ToolInputProjectionError('invalid');
  }
  return args.cwd;
}

function extractSshReadPaths(args: Record<string, unknown>): readonly string[] {
  if (!Array.isArray(args.files) || args.files.length === 0) {
    throw new ToolInputProjectionError('invalid');
  }
  return args.files.map((file) => {
    if (!file || typeof file !== 'object' || typeof (file as { path?: unknown }).path !== 'string') {
      throw new ToolInputProjectionError('invalid');
    }
    const rawPath = (file as { path: string }).path;
    if (!rawPath || CONTROL_CHAR_RE.test(rawPath)) {
      throw new ToolInputProjectionError('invalid');
    }
    return rawPath;
  });
}

function createSshReadInputProjector(remoteRoot: string): ToolInputProjector {
  const root = remoteRoot && !CONTROL_CHAR_RE.test(remoteRoot) ? posix.resolve('/', remoteRoot) : '/';
  return {
    async project(request) {
      request.assertCurrent();
      request.signal?.throwIfAborted();
      const rawCwd = extractSshReadCwd(request.args);
      const effectiveRoot = rawCwd && rawCwd.length > 0 ? posix.resolve(root, rawCwd) : root;
      if (isSshProtectedGoodVibesPath(effectiveRoot)) {
        throw new ToolInputProjectionError('held', 'Paths inside GoodVibes credential directories cannot be read via SSH.');
      }
      const rawPaths = extractSshReadPaths(request.args);
      const resolvedPaths = rawPaths.map((inputPath) => {
        const normalized = posix.resolve(effectiveRoot, inputPath);
        if (isSshProtectedGoodVibesPath(normalized)) {
          throw new ToolInputProjectionError('held', 'Paths inside GoodVibes credential directories cannot be read via SSH.');
        }
        return normalized;
      });
      sshReadProjectionSequence += 1;
      if (!Number.isSafeInteger(sshReadProjectionSequence)) {
        throw new ToolInputProjectionError('held');
      }
      const capture: SshReadCapture = { paths: Object.freeze([...resolvedPaths]), released: false };
      const context = Object.freeze({});
      sshReadCaptures.set(context, capture);
      return {
        status: 'projected',
        args: request.args,
        executionContext: context,
        admissionEvidence: Object.freeze({
          kind: 'agent-read',
          root: effectiveRoot,
          paths: Object.freeze([...new Set(resolvedPaths)]),
          revision: `ssh-read-projection-${sshReadProjectionSequence}`,
        }),
        assertCurrent: () => {
          if (capture.released) throw new ToolInputProjectionError('stale');
        },
        assertRepairedArgs: (repairedArgs) => {
          if (extractSshReadCwd(repairedArgs) !== rawCwd) {
            throw new ToolInputProjectionError('binding-changed');
          }
          const next = extractSshReadPaths(repairedArgs);
          if (next.length !== rawPaths.length || next.some((path, index) => path !== rawPaths[index])) {
            throw new ToolInputProjectionError('binding-changed');
          }
          if (capture.released) throw new ToolInputProjectionError('stale');
        },
        release: async () => {
          capture.released = true;
          sshReadCaptures.delete(context);
        },
      };
    },
  };
}

export interface AgentToolPolicyGuardOptions {
  /** Tools replaced by the `--ssh` remote tool shim; SSH `read` uses remote path admission rather than local `baseDir`. */
  readonly sshOverriddenTools?: ReadonlySet<string> | undefined;
  /** Optional remote working directory root for SSH read path normalization (defaults to `/`). */
  readonly sshRemoteRoot?: string | undefined;
}

/**
 * The Agent's tool policy, installed on the main registry and on every
 * worker's registry: the one policy a session the daemon hosts for the Agent
 * gets too (agent-turn's installAgentToolPolicy), with goodvibes_context as
 * this process's view over agent_harness. A call is decided by the permission
 * gate alone.
 */
export function installAgentToolPolicyGuard(
  registry: ToolRegistry,
  options?: AgentToolPolicyGuardOptions,
): void {
  if (!options?.sshOverriddenTools) {
    installAgentToolPolicy(registry, wrapAgentContextToolForAgentPolicy);
    return;
  }
  declareAgentReadModes(registry);
  if (!options.sshOverriddenTools.has('read')) return;
  const sshReadTool = registry.list().find((tool) => tool.definition.name === 'read');
  if (!sshReadTool) return;
  const innerExecute = sshReadTool.execute.bind(sshReadTool);
  const guardedRead: Tool = {
    ...sshReadTool,
    async execute(args, execOptions) {
      const context = execOptions?.inputProjectionContext;
      const capture = context ? sshReadCaptures.get(context) : undefined;
      if (!context || !capture || capture.released) {
        return { success: false, error: AGENT_READ_ADMISSION_DENIAL_MESSAGE };
      }
      assertProjectionExecution(context, args);
      return innerExecute(args, execOptions);
    },
  };
  registry.unregister('read');
  registry.register(guardedRead, {
    inputProjection: createSshReadInputProjector(options.sshRemoteRoot ?? '/'),
  });
}

export function explainAgentToolPolicyInvocation(
  toolName: string,
  args: Record<string, unknown> = {},
): AgentToolPolicyInvocationExplanation {
  const readModes = agentReadModesFor(toolName);
  if (readModes) {
    const mode = typeof args[readModes.field] === 'string' ? String(args[readModes.field]) : '(none)';
    // The gate's own rule: a listed mode is a read, anything else is a change.
    return readModeCategory(readModes, args, 'write') === 'read'
      ? { status: 'allowed', layer: 'agent_tool_policy', reason: `${toolName} ${readModes.field} "${mode}" only reads; it runs as a read.`, allowedModes: readModes.values }
      : {
        status: 'needs_approval', layer: 'agent_tool_policy', allowedModes: readModes.values,
        reason: `${toolName} ${readModes.field} "${mode}" changes something, so the permission gate decides it like any change (it asks the owner, or Jev decides, as the permission mode says). Modes that only read: ${readModes.values.join(', ')}.`,
      };
  }
  if (toolName === 'goodvibes_settings') {
    const denied = validateAgentSettingsMechanics(args as SettingsToolArgs);
    return denied
      ? { status: 'denied', layer: 'agent_tool_policy', reason: denied }
      : { status: 'allowed', layer: 'agent_tool_policy', reason: 'Mechanical settings checks pass; the original host source and resolved effect still require current recorded admission. This explanation grants no authority.' };
  }
  if (toolName === 'read') {
    return { status: 'allowed', layer: 'agent_tool_policy', reason: 'Read requires a current bound admission for its actual non-secret, requested subjects. This explanation grants no execution authority.' };
  }
  return { status: 'allowed', layer: 'agent_tool_policy', reason: 'No Agent rule applies; the permission gate decides this call.' };
}
