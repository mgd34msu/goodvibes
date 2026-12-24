import { randomBytes } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { z } from 'zod';
import {
  holdsOnlyStarted,
  type ModuleContext,
  type PermissionMode,
  type RiskClass,
  type SessionRecord,
  type SessionWorkspaceRoot,
} from '@goodvibes/contracts';
import { discoverAcpPresets } from '@goodvibes/driver-core';
import type { NativePriorHistoryMessage } from '@goodvibes/driver-native';
import { extractOutgoingTaintSpecForTool } from '@goodvibes/policy';
import { redactExportText, redactLocalText, redactValue } from '@goodvibes/redaction';
import { assertWithinWorkspace } from '@goodvibes/sandbox';
import { assertNoUnconsumedSecretRefs } from '@goodvibes/tools-core';
import {
  assertPrincipalCanAccessSession,
  authorizePrincipalSessionScope,
  buildDefaultExportRedactionContext,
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
  redactRpcOutputForPrincipal,
  requestPrincipalStorage,
  shouldStripHostPathsForPrincipal,
  validateWorkspacePath,
  withKeyedLock,
} from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import { readBoundedRedactedMcpResource } from './mcp-gateway.ts';
import { applyNonOwnerPostureAndReclamp } from './non-owner-posture.ts';

// ---------------------------------------------------------------------------
// Daemon Execution RPCs (Multi-Repo Workspaces, Durable Signals, Session Trees,
// ACP Registry, Provider Credential Pools, MCP Apps & One-Use Secret Prompts)
// ---------------------------------------------------------------------------

const VALID_SERVER_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const VALID_VAULT_KEY_RE = /^[A-Za-z0-9._-]{1,128}$/;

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

function buildAutoBranchSummary(
  messages: readonly { readonly role: string; readonly content: string }[],
  secretValues: readonly string[],
): string {
  if (messages.length === 0) return 'Empty branch (0 messages).';
  const recent = messages.slice(-6);
  const parts = recent.map((m) => {
    const clean = redactLocalText(m.content, secretValues).replace(/\s+/g, ' ').trim();
    const clipped = clean.length > 140 ? `${clean.slice(0, 140)}...` : clean;
    return `${m.role}: ${clipped || '(no text)'}`;
  });
  return `Branch (${messages.length} message${messages.length === 1 ? '' : 's'}): ${parts.join(' | ')}`.slice(0, 1200);
}

export function registerExecutionRpcs(ctx: ModuleContext, daemon: DaemonContext): void {
  const {
    sink,
    policy,
    tools,
    activeDriverSessions,
    nativeDriver,
    pendingContextEdits,
    sessionMutationLocks,
    secretValuesProvider,
  } = daemon;
  const sessionScopeLookup = createSessionScopeLookup(sink, daemon.fleet);
  const buildExportRedactionContext = () => buildDefaultExportRedactionContext({
    secretValues: secretValuesProvider(),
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
      const updatedSession = sink.getSession(p.sessionId);
      if (updatedSession) {
        sink.commit([{ sessionId: p.sessionId, event: { type: 'session.updated', session: updatedSession } }]);
      }

      const isNonOwner = applyNonOwnerPostureAndReclamp(
        daemon,
        p.sessionId,
        caller,
        'session.workspace.attach',
        p.path,
      );

      // Evict cached driver session so next turn launches with updated additionalWorkspaceRoots and posture
      const ds = activeDriverSessions.get(p.sessionId);
      if (ds) {
        activeDriverSessions.delete(p.sessionId);
        await ds.session.stop().catch(() => {});
      }
      if (isNonOwner) {
        await nativeDriver?.evictSession(p.sessionId).catch(() => {});
      }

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

      const caller = requestPrincipalStorage.getStore();
      const isNonOwner = applyNonOwnerPostureAndReclamp(
        daemon,
        p.sessionId,
        caller,
        'session.workspace.detach',
        targetPath,
      );

      if (detached || isNonOwner) {
        const ds = activeDriverSessions.get(p.sessionId);
        if (ds) {
          activeDriverSessions.delete(p.sessionId);
          await ds.session.stop().catch(() => {});
        }
        if (isNonOwner) {
          await nativeDriver?.evictSession(p.sessionId).catch(() => {});
        }
      }

      const stripPaths = shouldStripHostPathsForPrincipal(caller);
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

      const caller = requestPrincipalStorage.getStore();
      const rawSignalText = p.payload !== undefined
        ? (typeof p.payload === 'string' ? p.payload : JSON.stringify(p.payload))
        : p.signalName;
      const isNonOwnerCaller = applyNonOwnerPostureAndReclamp(daemon, p.sessionId, caller, 'session.signal', rawSignalText);

      const safePayload = p.payload !== undefined
        ? redactValue(p.payload, 'local', { secretValues: secretValuesProvider() })
        : {};
      const recorded = sink.recordTurnSignal({
        sessionId: p.sessionId,
        signalName: p.signalName,
        payload: safePayload,
        ...(p.idempotencyKey ? { idempotencyKey: p.idempotencyKey } : {}),
        createdAt: daemon.clockNow(),
      });

      let resumed = false;
      let resumedSuspensionId: string | undefined;
      const activeSusp = sink.getActiveSuspension(p.sessionId);
      if (
        activeSusp
        && activeSusp.status === 'suspended'
        && (!activeSusp.signalName || activeSusp.signalName === p.signalName)
      ) {
        sink.consumeTurnSignal(p.sessionId, p.signalName, daemon.clockNow());
        const execution = requireExecution();
        const resumeRes = await execution.resumeSuspendedTurn(activeSusp, {
          resumedBy: 'signal',
          signalName: p.signalName,
          signalPayload: safePayload,
          ...(isNonOwnerCaller ? { explicitOwnerTurn: false } : {}),
        });
        resumed = resumeRes.resumed;
        if (resumed) resumedSuspensionId = activeSusp.id;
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
    }),
    handler: async (p) => {
      assertSessionAccess(p.sessionId, 'session.tree');
      const sess = sink.getSession(p.sessionId);
      if (!sess) throw new Error(`Session not found: ${p.sessionId}`);
      const tree = sink.getSessionTree(p.sessionId);
      const summaries = sink.listBranchSummaries(p.sessionId);
      const caller = requestPrincipalStorage.getStore();
      const payload = { ...tree, summaries };
      const redactionCtx = getPrincipalRedactionContext(caller, buildExportRedactionContext());
      if (isRestrictedDevicePrincipal(caller)) {
        return redactValue(payload, 'export', redactionCtx);
      }
      return redactValue(payload, 'local', { secretValues: redactionCtx.secretValues });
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
      const caller = requestPrincipalStorage.getStore();
      const isNonOwner = applyNonOwnerPostureAndReclamp(
        daemon,
        p.sessionId,
        caller,
        'session.branch.switch',
        `branch:${p.targetLeafId}`,
      );

      // Non-destructive branch switch preserves monotonic exposure & taint (never clears exposure/taintLedger)
      const switched = sink.switchSessionBranch(p.sessionId, p.targetLeafId, secretValuesProvider());

      // Invalidate daemon pendingContextEdits & tear down stateful Python PTC kernel
      pendingContextEdits.delete(p.sessionId);
      await daemon.execution?.pythonPtc.teardownSession(p.sessionId).catch(() => {});

      // Rebuild driver-native history (also invalidating CompactionManager & context edits).
      // When switched by a non-owner, evict cached native driver sessions as well so the next turn
      // launches fresh with non-owner system prompt and read-only session posture.
      const ds = activeDriverSessions.get(p.sessionId);
      let externalDriverEvicted = false;
      let nativeHistoryRebuilt = false;
      if (isNonOwner) {
        if (ds) {
          activeDriverSessions.delete(p.sessionId);
          await ds.session.stop().catch(() => {});
          if (ds.session.driverId !== 'native') {
            externalDriverEvicted = true;
          }
        }
        await nativeDriver?.evictSession(p.sessionId).catch(() => {});
      } else {
        const activeMessages = sink.listMessages(p.sessionId);
        const rebuiltHistory: NativePriorHistoryMessage[] = activeMessages
          .filter((m) => (m.role === 'user' || m.role === 'assistant') && !holdsOnlyStarted(m))
          .map((m) => ({
            id: m.id,
            role: m.role === 'assistant' ? 'assistant' : 'user',
            content: m.content,
            ...(m.attachments && m.attachments.length > 0 ? { attachments: m.attachments } : {}),
            ...(m.tools && m.tools.length > 0
              ? {
                  tools: m.tools.map((t) => ({
                    callId: t.callId,
                    toolName: t.toolName,
                    label: t.label,
                    ...(t.detail !== undefined ? { detail: t.detail } : {}),
                    status: t.status,
                    ...(t.error !== undefined ? { error: t.error } : {}),
                  })),
                }
              : {}),
          }));
        nativeHistoryRebuilt = nativeDriver?.rebuildSessionHistory(p.sessionId, rebuiltHistory) ?? false;

        // Evict external harness sessions cleanly so next turn starts fresh with the switched branch history
        if (ds && ds.session.driverId !== 'native') {
          activeDriverSessions.delete(p.sessionId);
          await ds.session.stop().catch(() => {});
          externalDriverEvicted = true;
        }
      }

      return {
        ok: true,
        ...switched,
        nativeHistoryRebuilt,
        externalDriverEvicted,
        exposurePreserved: daemon.exposure.isExposed(p.sessionId),
      };
    }),
  });

  ctx.registerRpc({
    method: 'session.branch.summarize',
    riskClass: 'write',
    description: 'Save or generate a redacted summary for a conversation branch in a session tree',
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
      const secrets = secretValuesProvider();

      let summaryText: string;
      if (typeof p.summary === 'string' && p.summary.trim().length > 0) {
        summaryText = redactLocalText(p.summary.trim(), secrets);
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
        summaryText = buildAutoBranchSummary(chain, secrets);
      }

      const caller = requestPrincipalStorage.getStore();
      const isNonOwner = applyNonOwnerPostureAndReclamp(
        daemon,
        p.sessionId,
        caller,
        'session.branch.summarize',
        typeof p.summary === 'string' && p.summary.trim().length > 0 ? p.summary.trim() : summaryText,
      );
      if (isNonOwner) {
        const ds = activeDriverSessions.get(p.sessionId);
        if (ds) {
          activeDriverSessions.delete(p.sessionId);
          await ds.session.stop().catch(() => {});
        }
        await nativeDriver?.evictSession(p.sessionId).catch(() => {});
      }

      const saved = sink.saveBranchSummary(
        {
          sessionId: p.sessionId,
          branchId,
          leafMessageId: targetLeafId,
          summary: summaryText,
          createdAt: daemon.clockNow(),
        },
        secrets,
      );
      return redactRpcOutputForPrincipal(
        { ok: true, summary: saved },
        caller,
        buildExportRedactionContext(),
      );
    }),
  });

  // =========================================================================
  // E3: Dynamic ACP Registry (`acp.agents.*`)
  // =========================================================================

  ctx.registerRpc({
    method: 'acp.agents.list',
    riskClass: 'read',
    description: 'List available first-party, built-in preset, and installed dynamic ACP harness agents',
    inputSchema: z.object({}).optional(),
    handler: async () => {
      const execution = requireExecution();
      execution.syncAcpRegistryFromSink();
      const agents = execution.acpRegistry.listAgents();
      const persisted = sink.listAcpAgents(false);
      const presets = discoverAcpPresets();
      return { agents, persisted, presets };
    },
  });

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
    handler: async (p) => {
      const execution = requireExecution();
      if (p.registryUrl) {
        const fetched = await execution.acpRegistry.fetchRegistryManifest(p.registryUrl, {
          registerAccepted: false,
        });
        const targetId = p.agentId?.trim().toLowerCase();
        const selected = targetId
          ? fetched.accepted.filter((a) => a.id === targetId)
          : fetched.accepted;
        if (targetId && selected.length === 0) {
          const rej = fetched.rejected.find((r) => r.id.toLowerCase() === targetId);
          throw new Error(
            rej
              ? `ACP agent "${targetId}" rejected by registry policy: ${rej.reason}`
              : `ACP agent "${targetId}" not found in registry manifest`,
          );
        }
        const installed = [];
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
        return {
          ok: true,
          manifestUrl: fetched.manifestUrl,
          installed,
          rejected: fetched.rejected,
        };
      }

      if (!p.id || !p.command) {
        throw new Error('acp.agents.install requires either registryUrl or both id and command');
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
      return { ok: true, agent: saved, descriptor };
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
      return { ok: true, removed: removedFromRegistry || removedFromDb };
    },
  });

  // =========================================================================
  // E3: Per-Provider Multi-Credential Rotation Pools (`providers.credentials.*`)
  // =========================================================================

  ctx.registerRpc({
    method: 'providers.credentials.list',
    riskClass: 'admin',
    description: 'List credential pool slot metadata for one or all providers (never returns raw secrets)',
    inputSchema: z.object({
      providerId: z.string().trim().min(1).max(64).optional(),
    }).optional(),
    handler: async (p) => {
      const execution = requireExecution();
      const slots = execution.credentialPool.listSlots(p?.providerId);
      return { slots };
    },
  });

  ctx.registerRpc({
    method: 'providers.credentials.add',
    riskClass: 'admin',
    description: 'Add or update a credential slot in a provider rotation pool (stored in encrypted vault)',
    inputSchema: z.object({
      providerId: z.string().trim().min(1).max(64),
      slotId: z.string().trim().min(1).max(64).optional(),
      label: z.string().trim().min(1).max(128).optional(),
      secret: z.string().min(1),
      priority: z.number().int().min(0).max(10_000).optional(),
    }),
    handler: async (p) => {
      const execution = requireExecution();
      const slot = execution.credentialPool.addSlot({
        providerId: p.providerId,
        ...(p.slotId ? { slotId: p.slotId } : {}),
        ...(p.label ? { label: p.label } : {}),
        secretValue: p.secret,
        ...(p.priority !== undefined ? { priority: p.priority } : {}),
      });
      execution.onSecretChanged(`provider.pool.${slot.providerId}.${slot.slotId}`);
      return { ok: true, slot };
    },
  });

  ctx.registerRpc({
    method: 'providers.credentials.remove',
    riskClass: 'admin',
    description: 'Remove a credential slot from a provider rotation pool and delete its vault secret',
    inputSchema: z.object({
      providerId: z.string().trim().min(1).max(64),
      slotId: z.string().trim().min(1).max(64),
    }),
    handler: async (p) => {
      const execution = requireExecution();
      const removed = execution.credentialPool.removeSlot(p.providerId, p.slotId);
      if (removed) {
        execution.onSecretChanged(`provider.pool.${p.providerId}.${p.slotId}`);
      }
      return { ok: true, removed };
    },
  });

  ctx.registerRpc({
    method: 'providers.credentials.rotate',
    riskClass: 'admin',
    description: 'Rotate the active credential pool slot for a provider or specific session',
    inputSchema: z.object({
      providerId: z.string().trim().min(1).max(64),
      slotId: z.string().trim().min(1).max(64).optional(),
      sessionId: z.string().min(1).optional(),
      reason: z.string().max(256).optional(),
    }),
    handler: async (p) => {
      const execution = requireExecution();
      const result = execution.credentialPool.rotateSlot({
        providerId: p.providerId,
        ...(p.slotId ? { targetSlotId: p.slotId } : {}),
        ...(p.sessionId ? { sessionId: p.sessionId } : {}),
      });
      return {
        ok: true,
        ...result,
        ...(p.reason ? { reason: p.reason } : {}),
      };
    },
  });

  ctx.registerRpc({
    method: 'providers.credentials.test',
    riskClass: 'admin',
    description: 'Verify vault presence and health status of a provider credential pool slot',
    inputSchema: z.object({
      providerId: z.string().trim().min(1).max(64),
      slotId: z.string().trim().min(1).max(64),
    }),
    handler: async (p) => {
      const execution = requireExecution();
      return execution.credentialPool.testSlot({
        providerId: p.providerId,
        slotId: p.slotId,
      });
    },
  });

  // =========================================================================
  // E4: MCP Apps (`mcp.apps.readResource`, `mcp.apps.callTool`)
  // =========================================================================

  ctx.registerRpc({
    method: 'mcp.apps.readResource',
    riskClass: 'admin',
    description: 'Policy-checked read of an MCP App ui:// resource for opaque-origin rendering',
    inputSchema: z.object({
      serverName: z.string().regex(VALID_SERVER_NAME_RE),
      uri: z.string().min(1),
      sessionId: z.string().min(1).optional(),
    }),
    handler: async (p) => {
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
        reclampSessionCeilingForLiveGlobal(sink, daemon.engine, policy, p.sessionId, daemon.isPeerExposed(p.sessionId));
      }
      const trimmedUri = p.uri.trim();
      if (!trimmedUri.toLowerCase().startsWith('ui://')) {
        throw new Error('mcp.apps.readResource requires a ui:// resource URI');
      }
      const pendingLock = daemon.mcpServerLocks.get(p.serverName);
      if (pendingLock) await pendingLock.catch(() => {});
      const entry = daemon.mcpClients.get(p.serverName);
      if (!entry) {
        throw new Error(`MCP server "${p.serverName}" is not connected`);
      }
      const sessionId = p.sessionId ?? 'mcp-apps';
      const wsRoot = daemon.resolveSessionCwd(sessionId) ?? daemon.dataDir;
      const ov = daemon.engine.getSessionOverrides(sessionId);
      const isNonOwner = ov?.turnInputParty?.party === 'other' || daemon.isPeerExposed(sessionId);
      let effectiveUri = trimmedUri;
      if (p.sessionId && targetSess) {
        const gate = await daemon.engine.gateToolAction({
          sessionId: p.sessionId,
          turnId: targetSess.activeTurnId ?? 'mcp_apps',
          callId: `mcpapp_res_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`,
          workspaceRoot: wsRoot,
          toolName: `mcp_${p.serverName}_apps_read`,
          riskClass: 'read',
          summary: `MCP Apps readResource ${p.serverName}: ${trimmedUri.slice(0, 120)}`,
          rawInput: { uri: trimmedUri },
          ...(isNonOwner ? { turnInputParty: { party: 'other' as const, who: ov?.turnInputParty?.party === 'other' ? ov.turnInputParty.who : 'peer' } } : {}),
          goodvibesHomes: [daemon.dataDir],
          sandboxed: daemon.hasOsContainment(),
          canIsolateNetwork: false,
          autonomous: true,
          signal: daemon.daemonShutdownAbort.signal,
        });
        if (!gate.allowed) {
          throw new Error(
            redactLocalText(`Policy denied mcp.apps.readResource: ${gate.reason}`, secretValuesProvider()),
          );
        }
        if (gate.updatedInput && Object.prototype.hasOwnProperty.call(gate.updatedInput, 'uri')) {
          const rewrittenUri = gate.updatedInput['uri'];
          if (typeof rewrittenUri !== 'string' || !rewrittenUri.trim().toLowerCase().startsWith('ui://')) {
            throw new Error('Invalid updatedInput uri for mcp.apps.readResource');
          }
          effectiveUri = rewrittenUri.trim();
        }
      } else {
        const effectiveMode = policy.clampPermissionMode(
          ov?.permissionMode ?? sink.getSetting<PermissionMode>('permissions.mode', 'ask'),
        );
        const decision = await policy.evaluate({
          sessionId,
          workspaceRoot: wsRoot,
          toolName: `mcp_${p.serverName}_apps_read`,
          riskClass: 'read',
          summary: `MCP Apps readResource ${p.serverName}: ${trimmedUri.slice(0, 120)}`,
          mode: effectiveMode,
          ...(isNonOwner ? { turnInputParty: { party: 'other' as const, who: ov?.turnInputParty?.party === 'other' ? ov.turnInputParty.who : 'peer' } } : {}),
          goodvibesHomes: [daemon.dataDir],
          sandboxed: daemon.hasOsContainment(),
        });
        if (decision.action !== 'allow') {
          throw new Error(`Policy denied mcp.apps.readResource: ${decision.reason}`);
        }
      }
      assertNoUnconsumedSecretRefs({ uri: effectiveUri }, `MCP App readResource "${p.serverName}"`);
      const caller = requestPrincipalStorage.getStore();
      const redactionCtx = getPrincipalRedactionContext(caller, buildExportRedactionContext());
      const isRestricted = isRestrictedDevicePrincipal(caller);
      const redactAppText = (raw: string): string =>
        isRestricted
          ? redactExportText(raw, redactionCtx)
          : redactLocalText(raw, redactionCtx.secretValues);
      const readOut = await readBoundedRedactedMcpResource({
        client: entry.client,
        uri: effectiveUri,
        redactText: redactAppText,
        secretValues: redactionCtx.secretValues,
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
    description: 'Invoke an MCP tool from an opaque-origin MCP App with policy checks, explicit write approval, and untrusted context exposure tracking',
    inputSchema: z.object({
      serverName: z.string().regex(VALID_SERVER_NAME_RE),
      toolName: z.string().min(1),
      args: z.record(z.unknown()).optional(),
      sessionId: z.string().min(1).optional(),
      approved: z.boolean().optional(),
      updateModelContext: z.unknown().optional(),
    }),
    handler: async (p) => {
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
        reclampSessionCeilingForLiveGlobal(sink, daemon.engine, policy, p.sessionId, daemon.isPeerExposed(p.sessionId));
      }
      const pendingLock = daemon.mcpServerLocks.get(p.serverName);
      if (pendingLock) await pendingLock.catch(() => {});
      const entry = daemon.mcpClients.get(p.serverName);
      if (!entry) {
        throw new Error(`MCP server "${p.serverName}" is not connected`);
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

      const sessionId = p.sessionId ?? 'mcp-apps';
      const wsCtx = daemon.execution?.getSessionWorkspaceContext(sessionId);
      const wsRoot = wsCtx?.primaryCwd ?? daemon.resolveSessionCwd(sessionId) ?? daemon.dataDir;

      // Mark `ui/update-model-context` strictly untrusted via ExposureTracker + UntrustedContentLedger
      let exposedMarked = false;
      if (p.updateModelContext !== undefined) {
        const serializedContext =
          typeof p.updateModelContext === 'string'
            ? p.updateModelContext
            : JSON.stringify(p.updateModelContext);
        daemon.exposure.record(sessionId, 'mcp-app-ui', `mcp-app:${p.serverName}:${p.toolName}`);
        policy.taintLedger.recordRead(
          sessionId,
          'mcp',
          `mcp-app:${p.serverName}:${p.toolName}`,
          serializedContext,
        );
        exposedMarked = true;
      }

      const riskClass: RiskClass = tool.riskClass;
      if (riskClass !== 'read' && p.approved !== true) {
        throw new Error(
          `Explicit user approval (approved: true) is required for non-read MCP App tool "${p.toolName}" (riskClass="${riskClass}")`,
        );
      }

      const argsObj = p.args ?? {};
      const taintSpec = extractOutgoingTaintSpecForTool(tool.name, argsObj);
      const ownerEmail = daemon.live.ownerProfileStore?.get()?.email?.trim();
      const ov = daemon.engine.getSessionOverrides(sessionId);
      const isNonOwner = ov?.turnInputParty?.party === 'other' || daemon.isPeerExposed(sessionId);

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
            summary: `MCP App ${p.serverName}/${p.toolName}`,
            rawInput: argsObj,
            ...(taintSpec && Object.keys(taintSpec.outgoingFields).length > 0 ? { outgoingFields: taintSpec.outgoingFields } : {}),
            ...(taintSpec && taintSpec.exactMatchFields.length > 0 ? { exactMatchFields: taintSpec.exactMatchFields } : {}),
            ...(taintSpec && taintSpec.stripQuotedFields.length > 0 ? { stripQuotedFields: taintSpec.stripQuotedFields } : {}),
            ...(ownerEmail ? { ownerAddresses: [ownerEmail] } : {}),
            ...(isNonOwner ? { turnInputParty: { party: 'other' as const, who: ov?.turnInputParty?.party === 'other' ? ov.turnInputParty.who : 'peer' } } : {}),
            goodvibesHomes: [daemon.dataDir],
            sandboxed: daemon.hasOsContainment(),
            canIsolateNetwork: false,
            autonomous: p.approved !== true,
            signal: daemon.daemonShutdownAbort.signal,
          });
        } finally {
          unsubApproval?.();
        }
        if (!gate.allowed) {
          throw new Error(
            redactLocalText(`Policy blocked MCP App tool "${p.toolName}": ${gate.reason}`, secretValuesProvider()),
          );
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
          summary: `MCP App ${p.serverName}/${p.toolName}`,
          mode: effectiveMode,
          ...(taintSpec && Object.keys(taintSpec.outgoingFields).length > 0 ? { outgoingFields: taintSpec.outgoingFields } : {}),
          ...(taintSpec && taintSpec.exactMatchFields.length > 0 ? { exactMatchFields: taintSpec.exactMatchFields } : {}),
          ...(taintSpec && taintSpec.stripQuotedFields.length > 0 ? { stripQuotedFields: taintSpec.stripQuotedFields } : {}),
          ...(ownerEmail ? { ownerAddresses: [ownerEmail] } : {}),
          ...(isNonOwner ? { turnInputParty: { party: 'other' as const, who: ov?.turnInputParty?.party === 'other' ? ov.turnInputParty.who : 'peer' } } : {}),
          rawInput: argsObj,
          goodvibesHomes: [daemon.dataDir],
          sandboxed: daemon.hasOsContainment(),
        });
        if (decision.action === 'deny') {
          throw new Error(`Policy denied MCP App tool "${p.toolName}": ${decision.reason}`);
        }
        if (decision.action === 'ask' && p.approved !== true) {
          throw new Error(`Policy requires explicit approval for MCP App tool "${p.toolName}": ${decision.reason}`);
        }
        isolateNetwork = decision.isolateNetwork === true;
      }

      assertNoUnconsumedSecretRefs(effectiveArgs, `MCP App tool "${p.serverName}/${p.toolName}"`);
      const parsedArgs = tool.inputSchema.parse(effectiveArgs);
      const out = await tool.execute(parsedArgs, {
        sessionId,
        workspaceRoot: wsRoot,
        ...(wsCtx && wsCtx.additionalWorkspaceRoots.length > 0
          ? { additionalWorkspaceRoots: wsCtx.additionalWorkspaceRoots }
          : {}),
        ...(wsCtx && wsCtx.readOnlyWorkspaceRoots.length > 0
          ? { readOnlyWorkspaceRoots: wsCtx.readOnlyWorkspaceRoots }
          : {}),
        signal: daemon.daemonShutdownAbort.signal,
        exposure: daemon.exposure,
        taintLedger: policy.taintLedger,
        secretValuesProvider,
        requireOsContainment: policy.requiresOsContainment(),
        ...(isolateNetwork ? { isolateNetwork: true } : {}),
      });
      const secretVals = secretValuesProvider();
      return {
        ok: out.ok,
        output: redactLocalText(out.output, secretVals),
        ...(out.error ? { error: redactLocalText(out.error, secretVals) } : {}),
        exposedMarked,
      };
    },
  });

  ctx.registerRpc({
    method: 'mcp.apps.updateModelContext',
    riskClass: 'admin',
    description: 'Record untrusted ui/update-model-context payloads emitted by an opaque-origin MCP App iframe into daemon exposure and taint tracking',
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
      const serializedContext =
        typeof p.context === 'string'
          ? p.context
          : JSON.stringify(p.context ?? '');
      daemon.exposure.record(p.sessionId, 'mcp', sourceRef);
      policy.taintLedger.recordRead(p.sessionId, 'mcp', sourceRef, serializedContext);
      return {
        ok: true,
        sessionId: p.sessionId,
        serverName: p.serverName,
        ...(p.uri ? { uri: p.uri } : {}),
        exposed: daemon.exposure.isExposed(p.sessionId),
        tainted: policy.taintLedger.hasSources(p.sessionId),
      };
    },
  });

  // =========================================================================
  // One-Use Interactive `secret-ref:` Prompts (`secretPrompt.submit` / `cancel`)
  // =========================================================================

  ctx.registerRpc({
    method: 'secretPrompt.submit',
    riskClass: 'admin',
    description: 'Submit a one-use secret for a pending interactive secret prompt (owner-only, never idempotency-cached or persisted)',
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
        expiresAt: resolved.expiresAt,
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
