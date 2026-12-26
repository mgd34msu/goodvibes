import { randomBytes } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { z } from 'zod';
import {
  PUBLIC_AGENTS_URL,
  RefusedError,
  type ModuleContext,
  type PermissionMode,
  type PublicAgent,
  type RiskClass,
  type RpcCall,
  type SessionRecord,
  type SessionWorkspaceRoot,
  firstChars,
} from '@goodvibes/contracts';
import { discoverAcpPresets, resolveHarnessBinary } from '@goodvibes/driver-core';
import { extractOutgoingTaintSpecForTool } from '@goodvibes/policy';
import { redactExportText } from '@goodvibes/redaction';
import { assertWithinWorkspace } from '@goodvibes/sandbox';
import { assertNoUnconsumedSecretRefs, validateMcpResourceUri } from '@goodvibes/tools-core';
import {
  assertPrincipalCanAccessSession,
  authorizePrincipalSessionScope,
  buildDefaultExportRedactionContext,
  cleanRpcOutputForPrincipal,
  createSessionScopeLookup,
  getPrincipalRedactionContext,
  isAdminPrincipal,
  isGuestPrincipal,
  isOwnerPrincipal,
  isPeerPrincipal,
  isPrincipalAllowedProject,
  isRestrictedDevicePrincipal,
  isSessionScopedPrincipal,
  reclampSessionCeilingForLiveGlobal,
  requestPrincipalStorage,
  shouldStripHostPathsForPrincipal,
  validateWorkspacePath,
  withKeyedLock,
} from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import { readBoundedMcpResource, resourcesOf } from './mcp-gateway.ts';
import { callOfPage, folderWithoutChat } from './mcp-pages.ts';

// ---------------------------------------------------------------------------
// Daemon Execution RPCs (Multi-Repo Workspaces, Durable Signals, Session Trees,
// ACP Registry, MCP Apps & One-Use Secret Prompts)
// ---------------------------------------------------------------------------

const VALID_SERVER_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const VALID_VAULT_KEY_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** `ui` for a page. The page of a server may read whatever else that server offers by address. */
const schemeOf = (uri: string): string => /^([a-z][a-z0-9+.-]*):\/\//i.exec(uri)?.[1]?.toLowerCase() ?? 'ui';

function sanitizeWorkspaceRootForCaller(
  root: SessionWorkspaceRoot,
  stripPaths: boolean,
): SessionWorkspaceRoot {
  if (!stripPaths) return root;
  const { worktreePath: _wt, ...rest } = root;
  return {
    ...rest,
    path: `[workspace]/${basename(root.path) || root.projectId || 'repo'}`,
  };
}

function buildAutoBranchSummary(messages: readonly { readonly role: string; readonly content: string }[]): string {
  if (messages.length === 0) return 'There are no messages in it.';
  const recent = messages.slice(-6);
  const lines = recent.map(({ role, content }) => {
    const oneLine = content.replace(/\s+/g, ' ').trim();
    const start = oneLine.length > 140 ? `${firstChars(oneLine, 140)}…` : oneLine;
    return `${role === 'user' ? 'You' : role === 'assistant' ? 'GoodVibes' : 'Note'}: ${start || '(no text)'}`;
  });
  const count = messages.length === 1 ? 'One message' : `${messages.length} messages`;
  return [`${count}${recent.length < messages.length ? `, the last ${recent.length} begin like this` : ''}:`, ...lines].join('\n');
}

export function registerExecutionRpcs(ctx: ModuleContext, daemon: DaemonContext): void {
  const {
    sink,
    policy,
    tools,
    activeDriverSessions,
    sessionMutationLocks,
  } = daemon;
  const sessionScopeLookup = createSessionScopeLookup(sink, daemon.fleet);
  const buildExportRedactionContext = () => buildDefaultExportRedactionContext({
    profileValues: daemon.live.ownerProfileStore?.exportMaskValues() ?? [],
  });

  const requireExecution = () => {
    if (!daemon.execution) {
      throw new Error('Execution runtime services are not initialized');
    }
    return daemon.execution;
  };

  const assertSessionAccess = (sessionId: string, method: string): void => {
    const caller = requestPrincipalStorage.getStore();
    const denied = authorizePrincipalSessionScope(caller, method, { sessionId }, sessionScopeLookup);
    if (denied) {
      throw new Error(`Forbidden: ${denied}`);
    }
  };

  const assertCanMutateSessionWorkspaces = (): void => {
    const caller = requestPrincipalStorage.getStore();
    if (!caller) return;
    if (isPeerPrincipal(caller)) {
      throw new Error('Forbidden: peer links cannot attach or detach session workspace roots');
    }
    if (isSessionScopedPrincipal(caller)) {
      throw new Error('Forbidden: continuation tokens cannot attach or detach session workspace roots');
    }
    if (isGuestPrincipal(caller)) {
      throw new Error('Forbidden: guest principals cannot attach or detach session workspace roots');
    }
    if (caller.kind === 'user' && caller.role !== 'admin' && caller.role !== 'editor') {
      throw new Error('Forbidden: workspace root mutation requires owner, admin, or editor role');
    }
  };

  const assertOwnerOnly = (method: string): void => {
    const caller = requestPrincipalStorage.getStore();
    if (caller && !isOwnerPrincipal(caller)) {
      throw new Error(`Forbidden: "${method}" is strictly owner-only`);
    }
  };

  const assertMcpAppsAuthorized = (method: string): void => {
    const caller = requestPrincipalStorage.getStore();
    if (!caller) return;
    if (
      isPeerPrincipal(caller)
      || isRestrictedDevicePrincipal(caller)
      || isSessionScopedPrincipal(caller)
      || !isAdminPrincipal(caller)
    ) {
      throw new Error(`Forbidden: "${method}" blocks peer links and restricted devices`);
    }
  };

  /** Aborted when the service stops, and when the user has had enough of a call. */
  const untilStopped = (call: RpcCall | undefined): AbortSignal =>
    call ? AbortSignal.any([daemon.daemonShutdownAbort.signal, call.signal]) : daemon.daemonShutdownAbort.signal;

  // =========================================================================
  // E1: Multi-Repo Workspaces (`session.workspace.attach` / `detach`)
  // =========================================================================

  ctx.registerRpc({
    method: 'session.workspace.attach',
    riskClass: 'write',
    description: 'Attach an additional workspace root to a session for multi-repo execution',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      path: z.string().min(1),
      projectId: z.string().min(1).optional(),
      readOnly: z.boolean().optional(),
    }),
    handler: async (p) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertCanMutateSessionWorkspaces();
      assertSessionAccess(p.sessionId, 'session.workspace.attach');
      const sess = sink.getSession(p.sessionId);
      if (!sess) throw new Error(`Session not found: ${p.sessionId}`);
      if (sess.status === 'closed') throw new Error(`Session "${p.sessionId}" is closed`);

      const caller = requestPrincipalStorage.getStore();
      const requiresProjectContainment =
        Boolean(caller && !isAdminPrincipal(caller))
        || (caller?.kind === 'user' && caller.workspaceIds !== undefined);
      let safePath = requiresProjectContainment
        ? daemon.containment.assertContainedInRegisteredProject(p.path, 'session.workspace.attach')
        : validateWorkspacePath(p.path);
      const registeredProjects = sink.listProjects();
      let resolvedProjectId = p.projectId?.trim() || undefined;
      if (resolvedProjectId) {
        const proj = registeredProjects.find((pr) => pr.id === resolvedProjectId);
        if (!proj) throw new Error(`Unknown projectId: ${resolvedProjectId}`);
        if (!isPrincipalAllowedProject(caller, proj.id)) {
          throw new Error(`Forbidden: principal cannot attach workspace from project "${proj.id}"`);
        }
        if (requiresProjectContainment) {
          safePath = validateWorkspacePath(assertWithinWorkspace(proj.path, safePath));
        }
      } else {
        const exactMatch = registeredProjects.find((pr) => resolve(pr.path) === safePath);
        if (exactMatch) {
          resolvedProjectId = exactMatch.id;
        } else if (requiresProjectContainment) {
          for (const pr of registeredProjects) {
            if (!isPrincipalAllowedProject(caller, pr.id)) continue;
            try {
              safePath = validateWorkspacePath(assertWithinWorkspace(pr.path, safePath));
              resolvedProjectId = pr.id;
              break;
            } catch {
              // try next registered project
            }
          }
        }
      }
      if (requiresProjectContainment) {
        if (!resolvedProjectId || !isPrincipalAllowedProject(caller, resolvedProjectId)) {
          throw new Error('Forbidden: session.workspace.attach requires a path inside an allowed registered project');
        }
      }

      const attached = sink.attachSessionWorkspace(p.sessionId, {
        path: safePath,
        ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
        role: 'attached',
        ...(p.readOnly !== undefined ? { readOnly: p.readOnly } : {}),
        attachedAt: daemon.clockNow(),
      });
      if (requiresProjectContainment) daemon.projectPlaces.note(safePath);
      else daemon.projectPlaces.take(safePath);
      const updatedSession = sink.getSession(p.sessionId);
      if (updatedSession) {
        sink.commit([{ sessionId: p.sessionId, event: { type: 'session.updated', session: updatedSession } }]);
      }

      await daemon.idleDriverSessions.foldersChanged(p.sessionId);

      const stripPaths = shouldStripHostPathsForPrincipal(caller);
      const allRoots = sink.listSessionWorkspaces(p.sessionId);
      return {
        ok: true,
        workspaceRoot: sanitizeWorkspaceRootForCaller(attached, stripPaths),
        workspaceRoots: allRoots.map((r) => sanitizeWorkspaceRootForCaller(r, stripPaths)),
      };
    }),
  });

  ctx.registerRpc({
    method: 'session.workspace.detach',
    riskClass: 'write',
    description: 'Detach an attached workspace root from a session',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      path: z.string().min(1),
    }),
    handler: async (p) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertCanMutateSessionWorkspaces();
      assertSessionAccess(p.sessionId, 'session.workspace.detach');
      const sess = sink.getSession(p.sessionId);
      if (!sess) throw new Error(`Session not found: ${p.sessionId}`);

      const existingRoots = sink.listSessionWorkspaces(p.sessionId);
      let normalizedCandidate = p.path.trim();
      try {
        normalizedCandidate = validateWorkspacePath(p.path);
      } catch {
        normalizedCandidate = resolve(p.path.trim());
      }
      const matched = existingRoots.find(
        (r) => r.path === p.path.trim() || resolve(r.path) === normalizedCandidate,
      );
      if (matched?.role === 'primary') {
        throw new Error('Cannot detach the primary workspace root of a session');
      }
      const targetPath = matched ? matched.path : normalizedCandidate;
      const detached = sink.detachSessionWorkspace(p.sessionId, targetPath);
      const updatedSession = sink.getSession(p.sessionId);
      if (detached && updatedSession) {
        sink.commit([{ sessionId: p.sessionId, event: { type: 'session.updated', session: updatedSession } }]);
      }

      if (detached) await daemon.idleDriverSessions.foldersChanged(p.sessionId);

      const stripPaths = shouldStripHostPathsForPrincipal(requestPrincipalStorage.getStore());
      const remaining = sink.listSessionWorkspaces(p.sessionId);
      return {
        ok: true,
        detached,
        workspaceRoots: remaining.map((r) => sanitizeWorkspaceRootForCaller(r, stripPaths)),
      };
    }),
  });

  // =========================================================================
  // E2: Durable Turn Signals & Non-Linear Session Trees
  // =========================================================================

  ctx.registerRpc({
    method: 'session.signal',
    riskClass: 'write',
    description: 'Deliver a durable, idempotent external signal to a session (resuming matching turn suspensions)',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      signalName: z.string().trim().min(1).max(128),
      payload: z.unknown().optional(),
      idempotencyKey: z.string().trim().min(1).max(256).optional(),
    }),
    handler: async (p) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionAccess(p.sessionId, 'session.signal');
      const sess = sink.getSession(p.sessionId);
      if (!sess) throw new Error(`Session not found: ${p.sessionId}`);
      if (sess.status === 'closed') throw new Error(`Session "${p.sessionId}" is closed`);

      const payload = p.payload ?? {};
      const recorded = sink.recordTurnSignal({
        sessionId: p.sessionId,
        signalName: p.signalName,
        payload,
        ...(p.idempotencyKey ? { idempotencyKey: p.idempotencyKey } : {}),
        createdAt: daemon.clockNow(),
      });

      let resumed = false;
      let resumedSuspensionId: string | undefined;
      // A signal that has woken a wait already is not for the next one: its sender only repeats it.
      const isRepeated = recorded.signal.deliveredAt !== undefined;
      const activeSusp = isRepeated ? undefined : sink.getActiveSuspension(p.sessionId);
      if (
        activeSusp
        && activeSusp.status === 'suspended'
        && (!activeSusp.signalName || activeSusp.signalName === p.signalName)
      ) {
        sink.markTurnSignalDelivered(recorded.signal.id, daemon.clockNow());
        const execution = requireExecution();
        const resumeRes = await execution.resumeSuspendedTurn(activeSusp, {
          resumedBy: 'signal',
          signalName: p.signalName,
          signalPayload: payload,
        });
        resumed = resumeRes.resumed;
        if (resumed) resumedSuspensionId = activeSusp.id;
      } else if (!isRepeated && daemon.externalProtocols?.signalBeforeWait(p.sessionId, p.signalName, payload)) {
        sink.markTurnSignalDelivered(recorded.signal.id, daemon.clockNow());
        resumed = true;
      }

      return {
        ok: true,
        signal: recorded.signal,
        deduplicated: recorded.deduplicated,
        resumed,
        ...(resumedSuspensionId ? { suspensionId: resumedSuspensionId } : {}),
      };
    }),
  });

  ctx.registerRpc({
    method: 'session.tree',
    riskClass: 'read',
    description: 'Fetch the non-linear message tree, branches, leaves, and branch summaries for a session',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      /** Each message comes with this much of its text, and without its tools, thoughts and files. */
      previewChars: z.number().int().min(1).optional(),
    }),
    handler: async (p) => {
      assertSessionAccess(p.sessionId, 'session.tree');
      const sess = sink.getSession(p.sessionId);
      if (!sess) throw new Error(`Session not found: ${p.sessionId}`);
      return cleanRpcOutputForPrincipal(
        sink.getSessionTree(p.sessionId, p.previewChars),
        requestPrincipalStorage.getStore(),
        buildExportRedactionContext(),
      );
    },
  });

  ctx.registerRpc({
    method: 'session.branch.switch',
    riskClass: 'write',
    description: 'Non-destructively switch the active conversation branch leaf, rebuilding driver history and preserving monotonic taint/exposure',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      targetLeafId: z.string().min(1),
    }),
    handler: async (p) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionAccess(p.sessionId, 'session.branch.switch');
      const sess = sink.getSession(p.sessionId);
      if (!sess) throw new Error(`Session not found: ${p.sessionId}`);
      if (sess.status === 'running' || sess.activeTurnId) {
        throw new Error(`Cannot switch branch while session "${p.sessionId}" is running an active turn`);
      }
      if (sess.status === 'suspended' || sess.status === 'closed') {
        throw new Error(`Cannot switch branch while session "${p.sessionId}" is ${sess.status}`);
      }

      // Non-destructive branch switch preserves monotonic exposure & taint (never clears exposure/taintLedger)
      const switched = sink.switchSessionBranch(p.sessionId, p.targetLeafId);

      await daemon.execution?.pythonPtc.teardownSession(p.sessionId).catch(() => {});

      // The next turn opens the conversation of this branch.
      const ds = activeDriverSessions.get(p.sessionId);
      if (ds) await daemon.idleDriverSessions.close(p.sessionId, ds);

      return {
        ok: true,
        ...switched,
        nativeHistoryRebuilt: ds?.session.driverId === 'native',
        externalDriverEvicted: ds !== undefined && ds.session.driverId !== 'native',
        exposurePreserved: daemon.exposure.isExposed(p.sessionId),
      };
    }),
  });

  ctx.registerRpc({
    method: 'session.branch.summarize',
    riskClass: 'write',
    description: 'Save or generate a summary for a conversation branch in a session tree',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      branchId: z.string().min(1).optional(),
      leafMessageId: z.string().min(1).optional(),
      summary: z.string().optional(),
    }),
    handler: async (p) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionAccess(p.sessionId, 'session.branch.summarize');
      const sess = sink.getSession(p.sessionId);
      if (!sess) throw new Error(`Session not found: ${p.sessionId}`);

      const tree = sink.getSessionTree(p.sessionId);
      const targetLeafId = p.leafMessageId?.trim() || tree.activeLeafId;
      if (!targetLeafId) {
        throw new Error(`Session "${p.sessionId}" has no messages to summarize`);
      }
      const targetNode = tree.nodes.find((n) => n.message.id === targetLeafId);
      if (!targetNode) {
        throw new Error(`Leaf message "${targetLeafId}" not found in session "${p.sessionId}"`);
      }
      const branchId = p.branchId?.trim() || targetNode.branchId || 'main';

      let summaryText: string;
      if (typeof p.summary === 'string' && p.summary.trim().length > 0) {
        summaryText = p.summary.trim();
      } else {
        // Walk from targetLeafId to root to gather messages on this branch
        const byId = new Map(tree.nodes.map((n) => [n.message.id, n]));
        const chain: Array<{ readonly role: string; readonly content: string }> = [];
        let cur: typeof targetNode | undefined = targetNode;
        const seen = new Set<string>();
        while (cur && !seen.has(cur.message.id)) {
          seen.add(cur.message.id);
          chain.push({ role: cur.message.role, content: cur.message.content });
          cur = cur.parentId ? byId.get(cur.parentId) : undefined;
        }
        chain.reverse();
        summaryText = buildAutoBranchSummary(chain);
      }

      const saved = sink.saveBranchSummary({
        sessionId: p.sessionId,
        branchId,
        leafMessageId: targetLeafId,
        summary: summaryText,
        createdAt: daemon.clockNow(),
      });
      return cleanRpcOutputForPrincipal(
        { ok: true, summary: saved },
        requestPrincipalStorage.getStore(),
        buildExportRedactionContext(),
      );
    }),
  });

  // =========================================================================
  // E3: Dynamic ACP Registry (`acp.agents.*`)
  // =========================================================================

  /** Says whether the program of an agent is on this computer. */
  const withInstalled = <A extends { readonly binary: string }>(agent: A): A & { readonly installed: boolean } => ({
    ...agent,
    installed: resolveHarnessBinary(agent.binary) !== null,
  });

  ctx.registerRpc({
    method: 'acp.agents.list',
    riskClass: 'read',
    description: 'List available first-party, built-in preset, and installed dynamic ACP harness agents',
    inputSchema: z.object({}).optional(),
    handler: async () => {
      const execution = requireExecution();
      execution.syncAcpRegistryFromSink();
      const agents = execution.acpRegistry.listAgents().map(withInstalled);
      if (isRestrictedDevicePrincipal(requestPrincipalStorage.getStore())) {
        // Enough to name the agent of a chat. How they are started is for who may set them up.
        return { agents: agents.map(({ id, displayName, installed }) => ({ id, displayName, installed })) };
      }
      const persisted = sink.listAcpAgents(false);
      const presets = discoverAcpPresets();
      return { agents, persisted, presets };
    },
  });

  ctx.registerRpc({
    method: 'acp.agents.public',
    riskClass: 'read',
    description: 'The agents on the public list of ACP, and how each would be started',
    inputSchema: z.object({}).optional(),
    handler: async (_p, call): Promise<{ readonly agents: readonly PublicAgent[] }> => {
      const { accepted, rejected } = await requireExecution().acpRegistry.fetchRegistryManifest(PUBLIC_AGENTS_URL, {
        registerAccepted: false,
        signal: call?.signal,
      });
      return {
        agents: [
          ...accepted.map(({ id, displayName, description, binary, args }) => ({
            id,
            name: displayName,
            ...(description ? { description } : {}),
            command: [binary, ...args].join(' '),
          })),
          ...rejected.map(({ id, reason }) => ({ id, name: id, note: reason })),
        ],
      };
    },
  });

  /** Shows new agents in all open screens. */
  const showAdded = (): void => {
    daemon.programAccounts.agentsAdded();
    daemon.driverStatuses.readInBackground();
  };

  ctx.registerRpc({
    method: 'acp.agents.install',
    riskClass: 'admin',
    description: 'Install a dynamic ACP harness agent from a pinned HTTPS registry manifest or explicit local command',
    inputSchema: z.object({
      id: z.string().trim().min(1).max(64).optional(),
      name: z.string().trim().min(1).max(128).optional(),
      command: z.string().trim().min(1).max(512).optional(),
      args: z.array(z.string()).max(64).optional(),
      registryUrl: z.string().url().optional(),
      agentId: z.string().trim().min(1).max(64).optional(),
    }),
    handler: async (p, call) => {
      const execution = requireExecution();
      if (p.registryUrl) {
        const fetched = await execution.acpRegistry.fetchRegistryManifest(p.registryUrl, {
          registerAccepted: false,
          signal: call?.signal,
        });
        const targetId = p.agentId?.trim().toLowerCase();
        const selected = targetId
          ? fetched.accepted.filter((a) => a.id === targetId)
          // Installing a whole list leaves out `agy`: Antigravity is its own driver.
          : fetched.accepted.filter((a) => basename(a.binary) !== 'agy');
        if (targetId && selected.length === 0) {
          const rej = fetched.rejected.find((r) => r.id.toLowerCase() === targetId);
          throw new Error(
            rej
              ? `ACP agent "${targetId}" rejected by registry policy: ${rej.reason}`
              : `ACP agent "${targetId}" not found in registry manifest`,
          );
        }
        const installed = [];
        try {
          for (const desc of selected) {
            execution.acpRegistry.registerAgent({
              id: desc.id,
              displayName: desc.displayName,
              binary: desc.binary,
              args: desc.args,
              addDirFlag: desc.addDirFlag,
              description: desc.description,
              version: desc.version,
              homepage: desc.homepage,
              source: 'registry',
              capabilities: desc.capabilities,
            });
            const saved = sink.upsertAcpAgent({
              id: desc.id,
              name: desc.displayName,
              command: desc.binary,
              args: [...desc.args],
              sourceUrl: p.registryUrl,
              enabled: true,
              updatedAt: daemon.clockNow(),
            });
            installed.push(saved);
          }
        } finally {
          showAdded();
        }
        return {
          ok: true,
          manifestUrl: fetched.manifestUrl,
          installed,
          rejected: fetched.rejected,
        };
      }

      if (!p.id || !p.command) {
        throw new Error('An agent takes a short name and a command, or the address of a list.');
      }
      const descriptor = execution.acpRegistry.registerAgent({
        id: p.id,
        displayName: p.name ?? p.id,
        binary: p.command,
        args: p.args ?? [],
        source: 'custom',
      });
      const saved = sink.upsertAcpAgent({
        id: descriptor.id,
        name: descriptor.displayName,
        command: descriptor.binary,
        args: [...descriptor.args],
        enabled: true,
        updatedAt: daemon.clockNow(),
      });
      showAdded();
      return { ok: true, agent: saved, descriptor: withInstalled(descriptor) };
    },
  });

  ctx.registerRpc({
    method: 'acp.agents.remove',
    riskClass: 'admin',
    description: 'Remove an installed dynamic ACP harness agent',
    inputSchema: z.object({
      id: z.string().trim().min(1).max(64),
    }),
    handler: async (p) => {
      const execution = requireExecution();
      const removedFromRegistry = execution.acpRegistry.removeAgent(p.id);
      const removedFromDb = sink.removeAcpAgent(p.id.trim().toLowerCase());
      daemon.drivers.get('acp')?.forgetAccount?.({ acpAgentId: p.id.trim().toLowerCase() });
      daemon.programAccounts.forgetAgent(p.id.trim().toLowerCase());
      daemon.driverStatuses.readInBackground();
      return { ok: true, removed: removedFromRegistry || removedFromDb };
    },
  });

  // =========================================================================
  // E4: MCP Apps (`mcp.apps.readResource`, `mcp.apps.callTool`)
  // =========================================================================

  ctx.registerRpc({
    method: 'mcp.apps.ofCall',
    riskClass: 'read',
    description: 'What the page of a tool call is told about it: the tool, what it was given and what it gave back',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      turnId: z.string().min(1),
      callId: z.string().min(1),
    }),
    handler: async (p) => {
      assertMcpAppsAuthorized('mcp.apps.ofCall');
      assertSessionAccess(p.sessionId, 'mcp.apps.ofCall');
      return callOfPage(daemon, p);
    },
  });

  ctx.registerRpc({
    method: 'mcp.apps.readResource',
    riskClass: 'admin',
    description: 'Policy-checked read of the page of an MCP server, or of another resource its page asks for',
    inputSchema: z.object({
      serverName: z.string().regex(VALID_SERVER_NAME_RE),
      uri: z.string().min(1),
      sessionId: z.string().min(1).optional(),
    }),
    handler: async (p, call) => {
      const signal = untilStopped(call);
      assertMcpAppsAuthorized('mcp.apps.readResource');
      let targetSess: SessionRecord | undefined;
      if (p.sessionId) {
        targetSess = sink.getSession(p.sessionId);
        if (!targetSess) {
          throw new Error(`Session not found: ${p.sessionId}`);
        }
        if (targetSess.status === 'closed' || targetSess.status === 'suspended') {
          throw new Error(`Session "${p.sessionId}" is ${targetSess.status} and cannot read MCP App resources`);
        }
        assertPrincipalCanAccessSession(requestPrincipalStorage.getStore(), targetSess, 'read MCP App resource for session');
        reclampSessionCeilingForLiveGlobal(sink, daemon.engine, policy, p.sessionId);
      }
      const trimmedUri = p.uri.trim();
      const scheme = schemeOf(trimmedUri);
      validateMcpResourceUri(trimmedUri, [scheme]);
      await daemon.whenMcpServerRunsAgain(p.serverName, signal);
      signal.throwIfAborted();
      if (!daemon.mcpClients.has(p.serverName)) {
        throw new Error(`The MCP server "${p.serverName}" is not running.`);
      }
      const sessionId = p.sessionId ?? 'mcp-apps';
      const wsRoot = daemon.resolveSessionCwd(sessionId) ?? folderWithoutChat();
      const ov = daemon.engine.getSessionOverrides(sessionId);
      let effectiveUri = trimmedUri;
      // The page belongs to a tool the program ran: in a session of another program it is not judged
      // a second time, unless a channel writes in it.
      if (p.sessionId && targetSess && (targetSess.driverId === 'native' || ov?.turnInputParty?.party === 'other')) {
        const gate = await daemon.engine.gateToolAction({
          sessionId: p.sessionId,
          turnId: targetSess.activeTurnId ?? 'mcp_apps',
          callId: `mcpapp_res_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`,
          workspaceRoot: wsRoot,
          toolName: `mcp_${p.serverName}_apps_read`,
          riskClass: 'read',
          summary: `MCP ${p.serverName}: read ${firstChars(trimmedUri, 120)}`,
          rawInput: { uri: trimmedUri },
          ...(ov?.turnInputParty?.party === 'other' ? { turnInputParty: ov.turnInputParty } : {}),
          goodvibesHomes: [daemon.dataDir],
          sandboxed: await daemon.hasOsContainment(),
          canIsolateNetwork: false,
          autonomous: true,
          signal,
        });
        if (!gate.allowed) {
          throw new Error(`This page may not load that: ${gate.reason}`);
        }
        if (gate.updatedInput && Object.prototype.hasOwnProperty.call(gate.updatedInput, 'uri')) {
          const rewrittenUri = gate.updatedInput['uri'];
          if (typeof rewrittenUri !== 'string' || schemeOf(rewrittenUri.trim()) !== scheme) {
            throw new Error('A hook gave this page an address it can\'t load.');
          }
          effectiveUri = rewrittenUri.trim();
        }
      } else if (!targetSess) {
        const effectiveMode = policy.clampPermissionMode(
          ov?.permissionMode ?? sink.getSetting<PermissionMode>('permissions.mode', 'ask'),
        );
        const decision = await policy.evaluate({
          sessionId,
          workspaceRoot: wsRoot,
          toolName: `mcp_${p.serverName}_apps_read`,
          riskClass: 'read',
          summary: `MCP ${p.serverName}: read ${firstChars(trimmedUri, 120)}`,
          mode: effectiveMode,
          ...(ov?.turnInputParty?.party === 'other' ? { turnInputParty: ov.turnInputParty } : {}),
          goodvibesHomes: [daemon.dataDir],
          sandboxed: await daemon.hasOsContainment(),
        });
        if (decision.action !== 'allow') {
          throw new Error(`This page may not load that: ${decision.reason}`);
        }
      }
      assertNoUnconsumedSecretRefs({ uri: effectiveUri }, `MCP App readResource "${p.serverName}"`);
      const caller = requestPrincipalStorage.getStore();
      const redactionCtx = isRestrictedDevicePrincipal(caller)
        ? getPrincipalRedactionContext(caller, buildExportRedactionContext())
        : undefined;
      const readOut = await readBoundedMcpResource({
        client: resourcesOf(daemon, p.serverName, signal),
        uri: effectiveUri,
        allowedSchemes: [scheme],
        ...(redactionCtx ? { cleanText: (raw: string) => redactExportText(raw, redactionCtx) } : {}),
      });
      if (!readOut.ok) {
        if (readOut.code === 'PAYLOAD_TOO_LARGE') {
          throw new Error('MCP App resource exceeds 2 MiB limit');
        }
        throw new Error(readOut.message);
      }
      const contents = readOut.contents;
      const query = new URLSearchParams({ uri: effectiveUri, ...(p.sessionId ? { sessionId: p.sessionId } : {}) });
      return {
        ok: true,
        serverName: p.serverName,
        uri: effectiveUri,
        contents,
        appUrl: `/api/mcp/apps/${encodeURIComponent(p.serverName)}?${query.toString()}`,
      };
    },
  });

  ctx.registerRpc({
    method: 'mcp.apps.callTool',
    riskClass: 'admin',
    description: 'Use a tool of an MCP server for a page of that server, with the checks and the approval the level asks for',
    inputSchema: z.object({
      serverName: z.string().regex(VALID_SERVER_NAME_RE),
      toolName: z.string().min(1),
      args: z.record(z.unknown()).optional(),
      sessionId: z.string().min(1).optional(),
      approved: z.boolean().optional(),
    }),
    handler: async (p, call) => {
      const signal = untilStopped(call);
      assertMcpAppsAuthorized('mcp.apps.callTool');
      let targetSess: SessionRecord | undefined;
      if (p.sessionId) {
        targetSess = sink.getSession(p.sessionId);
        if (!targetSess) {
          throw new Error(`Session not found: ${p.sessionId}`);
        }
        if (targetSess.status === 'closed' || targetSess.status === 'suspended') {
          throw new Error(`Session "${p.sessionId}" is ${targetSess.status} and cannot invoke MCP App tools`);
        }
        assertPrincipalCanAccessSession(requestPrincipalStorage.getStore(), targetSess, 'call MCP App tool for session');
        reclampSessionCeilingForLiveGlobal(sink, daemon.engine, policy, p.sessionId);
      }
      await daemon.whenMcpServerRunsAgain(p.serverName, signal);
      signal.throwIfAborted();
      const entry = daemon.mcpClients.get(p.serverName);
      if (!entry) {
        throw new Error(`The MCP server "${p.serverName}" is not running.`);
      }
      const colonPrefix = `mcp:${p.serverName}:`;
      const underscorePrefix = `mcp_${p.serverName}_`;
      const registeredName = entry.toolNames.find(
        (n) =>
          n === p.toolName
          || (n.startsWith(colonPrefix) && n.slice(colonPrefix.length) === p.toolName)
          || (n.startsWith(underscorePrefix) && n.slice(underscorePrefix.length) === p.toolName),
      );
      const tool = registeredName ? tools.get(registeredName) : undefined;
      if (!tool) {
        throw new Error(`Tool "${p.toolName}" is not registered on MCP server "${p.serverName}"`);
      }
      if (entry.client.getDiscoveredToolInfos().find(({ qualifiedName }) => qualifiedName === tool.name)?.isForPages === false) {
        throw new Error(`The MCP server "${p.serverName}" does not let its pages use "${p.toolName}".`);
      }

      const sessionId = p.sessionId ?? 'mcp-apps';
      const wsCtx = daemon.execution?.getSessionWorkspaceContext(sessionId);
      const wsRoot = wsCtx?.primaryCwd ?? daemon.resolveSessionCwd(sessionId) ?? folderWithoutChat();
      const riskClass: RiskClass = tool.riskClass;
      const approvalNeeded = (): Error => new RefusedError('APPROVAL_NEEDED', `"${p.toolName}" runs only once you allow it.`);
      // Off and Low always ask. From Medium on the level decides first, in the session the app is open in.
      const mode = p.sessionId ? daemon.engine.permissionModeOf(p.sessionId) : 'ask';
      if (p.approved !== true && (mode === 'ask' || mode === 'plan') && (riskClass !== 'read' || p.approved === false)) {
        throw approvalNeeded();
      }

      const argsObj = p.args ?? {};
      const taintSpec = extractOutgoingTaintSpecForTool(tool.name, argsObj);
      const ownerEmail = daemon.live.ownerProfileStore?.get()?.email?.trim();
      const ov = daemon.engine.getSessionOverrides(sessionId);

      let effectiveArgs: Record<string, unknown> = argsObj;
      let isolateNetwork = false;
      if (p.sessionId && targetSess) {
        const callId = `mcpapp_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
        let unsubApproval: (() => void) | undefined;
        if (p.approved === true) {
          unsubApproval = sink.subscribe((env) => {
            if (
              env.event.type === 'approval.requested'
              && env.event.approval.callId === callId
              && env.event.approval.sessionId === p.sessionId
            ) {
              daemon.engine.resolveApproval(env.event.approval.id, true, {
                scope: 'once',
                reason: 'Explicitly approved by owner in MCP App UI',
              });
            }
          });
        }
        let gate: Awaited<ReturnType<typeof daemon.engine.gateToolAction>>;
        try {
          gate = await daemon.engine.gateToolAction({
            sessionId: p.sessionId,
            turnId: targetSess.activeTurnId ?? 'mcp_apps',
            callId,
            workspaceRoot: wsRoot,
            toolName: tool.name,
            riskClass,
            summary: `MCP ${p.serverName}:${p.toolName}`,
            rawInput: argsObj,
            ...(taintSpec && Object.keys(taintSpec.outgoingFields).length > 0 ? { outgoingFields: taintSpec.outgoingFields } : {}),
            ...(taintSpec && taintSpec.exactMatchFields.length > 0 ? { exactMatchFields: taintSpec.exactMatchFields } : {}),
            ...(taintSpec && taintSpec.stripQuotedFields.length > 0 ? { stripQuotedFields: taintSpec.stripQuotedFields } : {}),
            ...(ownerEmail ? { ownerAddresses: [ownerEmail] } : {}),
            ...(ov?.turnInputParty?.party === 'other' ? { turnInputParty: ov.turnInputParty } : {}),
            goodvibesHomes: [daemon.dataDir],
            sandboxed: await daemon.hasOsContainment(),
            canIsolateNetwork: false,
            autonomous: p.approved !== true,
            signal,
          });
        } finally {
          unsubApproval?.();
        }
        if (gate.needsApproval) throw approvalNeeded();
        if (!gate.allowed) {
          throw new Error(`"${p.toolName}" may not run: ${gate.reason}`);
        }
        effectiveArgs = gate.updatedInput ? { ...gate.updatedInput } : argsObj;
        isolateNetwork = gate.isolateNetwork === true;
      } else {
        const effectiveMode = policy.clampPermissionMode(
          ov?.permissionMode ?? sink.getSetting<PermissionMode>('permissions.mode', 'ask'),
        );
        const decision = await policy.evaluate({
          sessionId,
          workspaceRoot: wsRoot,
          ...(wsCtx && wsCtx.additionalWorkspaceRoots.length > 0
            ? { additionalWorkspaceRoots: wsCtx.additionalWorkspaceRoots }
            : {}),
          toolName: tool.name,
          riskClass,
          summary: `MCP ${p.serverName}:${p.toolName}`,
          mode: effectiveMode,
          ...(taintSpec && Object.keys(taintSpec.outgoingFields).length > 0 ? { outgoingFields: taintSpec.outgoingFields } : {}),
          ...(taintSpec && taintSpec.exactMatchFields.length > 0 ? { exactMatchFields: taintSpec.exactMatchFields } : {}),
          ...(taintSpec && taintSpec.stripQuotedFields.length > 0 ? { stripQuotedFields: taintSpec.stripQuotedFields } : {}),
          ...(ownerEmail ? { ownerAddresses: [ownerEmail] } : {}),
          ...(ov?.turnInputParty?.party === 'other' ? { turnInputParty: ov.turnInputParty } : {}),
          rawInput: argsObj,
          goodvibesHomes: [daemon.dataDir],
          sandboxed: await daemon.hasOsContainment(),
        });
        if (decision.action === 'deny') {
          throw new Error(`"${p.toolName}" may not run: ${decision.reason}`);
        }
        if (decision.action === 'ask' && p.approved !== true) throw approvalNeeded();
        isolateNetwork = decision.isolateNetwork === true;
      }

      assertNoUnconsumedSecretRefs(effectiveArgs, `MCP App tool "${p.serverName}/${p.toolName}"`);
      const parsedArgs = tool.inputSchema.parse(effectiveArgs);
      let result: unknown;
      const out = await tool.execute(parsedArgs, {
        passMcpResult: (given) => { result = given; },
        sessionId,
        workspaceRoot: wsRoot,
        ...(wsCtx && wsCtx.additionalWorkspaceRoots.length > 0
          ? { additionalWorkspaceRoots: wsCtx.additionalWorkspaceRoots }
          : {}),
        ...(wsCtx && wsCtx.readOnlyWorkspaceRoots.length > 0
          ? { readOnlyWorkspaceRoots: wsCtx.readOnlyWorkspaceRoots }
          : {}),
        signal,
        exposure: daemon.exposure,
        taintLedger: policy.taintLedger,
        requireOsContainment: policy.requiresOsContainment(),
        ...(isolateNetwork ? { isolateNetwork: true } : {}),
      });
      return {
        ok: out.ok,
        output: out.output,
        ...(out.error ? { error: out.error } : {}),
        ...(result === undefined ? {} : { result }),
      };
    },
  });

  ctx.registerRpc({
    method: 'mcp.apps.updateModelContext',
    riskClass: 'admin',
    description: 'Give the agent with the next message what the page of an MCP server wants it to know, as untrusted text of that server',
    inputSchema: z.object({
      serverName: z.string().regex(VALID_SERVER_NAME_RE),
      uri: z.string().min(1).optional(),
      sessionId: z.string().min(1),
      context: z.unknown(),
    }),
    handler: async (p) => {
      assertMcpAppsAuthorized('mcp.apps.updateModelContext');
      assertSessionAccess(p.sessionId, 'mcp.apps.updateModelContext');
      const sess = sink.getSession(p.sessionId);
      if (!sess) {
        throw new Error(`Session not found: ${p.sessionId}`);
      }
      if (sess.status === 'closed' || sess.status === 'suspended') {
        throw new Error(`Session "${p.sessionId}" is ${sess.status} and cannot update MCP App model context`);
      }
      assertPrincipalCanAccessSession(requestPrincipalStorage.getStore(), sess, 'update MCP App model context for session');
      const sourceRef = `mcp-app:${p.serverName}:${p.uri?.trim() || 'context'}`;
      const text = daemon.pageContexts.set(p.sessionId, { server: p.serverName, uri: p.uri?.trim() ?? '' }, p.context);
      daemon.exposure.record(p.sessionId, 'mcp', sourceRef);
      policy.taintLedger.recordRead(p.sessionId, 'mcp', sourceRef, text);
      return {
        ok: true,
        text,
        sessionId: p.sessionId,
        serverName: p.serverName,
        ...(p.uri ? { uri: p.uri } : {}),
        exposed: daemon.exposure.isExposed(p.sessionId),
        tainted: policy.taintLedger.hasSources(p.sessionId),
      };
    },
  });

  // =========================================================================
  // Secrets the agent asks the user for (`secretPrompt.submit` / `cancel`)
  // =========================================================================

  ctx.registerRpc({
    method: 'secretPrompt.submit',
    riskClass: 'admin',
    description: 'Submit the secret of a pending interactive secret prompt, which the agent gets as the answer of its tool (owner-only, never idempotency-cached)',
    inputSchema: z.object({
      promptId: z.string().min(1),
      value: z.string().min(1),
      saveToVaultKey: z.string().regex(VALID_VAULT_KEY_RE).optional(),
      saveToVaultScope: z.enum(['daemon-needed', 'surface-local']).optional(),
    }),
    handler: async (p) => {
      assertOwnerOnly('secretPrompt.submit');
      const execution = requireExecution();
      const resolved = execution.secretRefStore.resolveSecretPrompt(p.promptId, p.value);
      if (!resolved.ok) {
        throw new Error(resolved.error);
      }
      let savedToVault = false;
      if (p.saveToVaultKey) {
        const vaultKey = p.saveToVaultKey.trim();
        if (p.saveToVaultScope === 'surface-local') {
          daemon.secrets.set(vaultKey, p.value, 'surface-local');
        } else {
          daemon.secrets.set(vaultKey, p.value, 'daemon-needed');
        }
        execution.onSecretChanged(vaultKey);
        savedToVault = true;
      }
      return {
        ok: true,
        promptId: p.promptId,
        status: 'submitted' as const,
        savedToVault,
      };
    },
  });

  ctx.registerRpc({
    method: 'secretPrompt.cancel',
    riskClass: 'admin',
    description: 'Cancel a pending interactive secret prompt (owner-only)',
    inputSchema: z.object({
      promptId: z.string().min(1),
      reason: z.string().max(256).optional(),
    }),
    handler: async (p) => {
      assertOwnerOnly('secretPrompt.cancel');
      const execution = requireExecution();
      const cancelled = execution.secretRefStore.cancelSecretPrompt(
        p.promptId,
        p.reason === 'expired' ? 'expired' : 'cancelled',
      );
      return { ok: true, promptId: p.promptId, cancelled };
    },
  });
}
