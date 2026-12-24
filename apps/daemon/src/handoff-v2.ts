import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, join } from 'node:path';
import { z } from 'zod';
import {
  boundToolOutput,
  DriverIdSchema,
  endRunsInCopy,
  MAX_HANDOFF_SUBAGENT_DEPTH,
  MAX_SESSION_NOTE_CHARS,
  MAX_SESSION_NOTES,
  movePartsForCleaning,
  SessionNoteSchema,
  ThreadHandoffBundleV2Schema,
  type CheckpointRecord,
  type DriverId,
  type HandoffContextEdit,
  type HandoffGitState,
  type HandoffSecurityState,
  type HandoffSubagentBundle,
  type HandoffSubagentDepth2,
  type HandoffSubagentDepth3,
  type MessagePart,
  type MessageRecord,
  type ModuleContext,
  type PermissionMode,
  type SessionEvent,
  type ThreadHandoffBundleV2,
} from '@goodvibes/contracts';
import type { ContextEditEntry } from '@goodvibes/driver-native';
import { STEP_UP_ASSERTION_HEADER } from './opt-in-ports.ts';
import {
  redactExportText,
  redactLocalText,
  redactTextPreservingLines,
  redactValue,
  type ExportRedactionContext,
} from '@goodvibes/redaction';
import {
  buildSanitizedEnv,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafeServiceDestination,
  runContained,
} from '@goodvibes/sandbox';
import {
  buildHardenedGitArgs,
  buildHardenedGitEnv,
  captureWorkingTreeSnapshot,
  createGitBundle,
  importGitBundle,
  materializeHandoffWorktree,
  removeManagedWorktree,
  resolveGitRepoRoot,
  sanitizeHandoffSlug,
} from '@goodvibes/vcs-git';
import {
  buildDefaultExportRedactionContext,
  deleteSessionCeiling,
  getPrincipalRedactionContext,
  intersectPermissionModes,
  isPeerPrincipal,
  isPrincipalAllowedProject,
  isRelayedHttpRequest,
  isRestrictedDevicePrincipal,
  readSessionCeiling,
  relayStepUpVerifiedStorage,
  requestPrincipalStorage,
  securityHeaders,
  shouldStripHostPathsForPrincipal,
  toPrincipalKey,
  type AuthPrincipal,
  type ResolvedRequestAuth,
} from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import type { HttpRequestContext } from './http/loopback-uid.ts';
import { BodyTooLargeError, readBoundedRequestBytes, type HttpRequestHelpers } from './http/shared.ts';

export const MAX_HANDOFF_V2_BYTES = 64 * 1024 * 1024; // 64 MiB hard cap
export const MAX_HANDOFF_CHUNK_BYTES = 1024 * 1024; // 1 MiB per RPC chunk
const MAX_PENDING_HANDOFFS_TOTAL = 16;
const MAX_PENDING_HANDOFFS_PER_PRINCIPAL = 4;
const MAX_PEER_BYTES_PER_WINDOW = 128 * 1024 * 1024; // 128 MiB / 10 min per peer
/** The most tool output and notes sent along, the newest first. */
const MAX_HANDOFF_SHOWN_CHARS = 16 * 1024 * 1024;
const PEER_QUOTA_WINDOW_MS = 10 * 60_000;
const HANDOFF_TRANSFER_TTL_MS = 10 * 60_000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const STRICT_COMMIT_SHA_RE = /^[0-9a-f]{40,64}$/i;

const HandoffEnvelopeV2Schema = z.object({
  bundle: ThreadHandoffBundleV2Schema,
  targetProjectId: z.string().min(1).max(256).optional(),
  gitBundleBase64: z.string().optional(),
  subagentGitBundles: z.record(z.string().min(1).max(256), z.string()).optional(),
  /** What tool calls gave back, by the session they were made in. */
  toolOutputs: z.record(z.string().min(1).max(256), z.array(z.object({ turnId: z.string(), callId: z.string(), text: z.string() }))).optional(),
  /** Text shown between messages, by session. */
  notes: z.record(z.string().min(1).max(256), z.array(SessionNoteSchema).max(MAX_SESSION_NOTES)).optional(),
  warnings: z.array(z.string()).optional(),
});

export type HandoffEnvelopeV2 = z.infer<typeof HandoffEnvelopeV2Schema>;

interface PendingHandoffTransfer {
  readonly transferId: string;
  readonly handoffId: string;
  readonly principalKey: string;
  readonly totalBytes: number;
  readonly totalChunks: number;
  readonly expectedSha256: string;
  readonly targetProjectId?: string | undefined;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly chunks: Map<number, Buffer>;
  receivedBytes: number;
}

interface PeerQuotaEntry {
  readonly at: number;
  readonly bytes: number;
}

export interface HandoffCommitResult {
  readonly ok: true;
  readonly handoffId: string;
  readonly sessionId: string;
  readonly projectId: string;
  readonly importedMessages: number;
  readonly importedSubagents: number;
  readonly importedCheckpoints: number;
  readonly quarantineBranch?: string | undefined;
  readonly quarantineWorktreePath?: string | undefined;
  readonly subagentSessionIds: readonly string[];
  readonly warnings?: readonly string[] | undefined;
}

export interface DaemonHandoffV2Service {
  readonly registerRpcs: (ctx: ModuleContext) => void;
  readonly exportBundleV2: (input: {
    readonly sessionId: string;
    readonly targetProjectId?: string | undefined;
    readonly includeGit?: boolean | undefined;
    readonly scrubOnSecretFallback?: boolean | undefined;
    readonly extraSecrets?: readonly string[] | undefined;
  }) => Promise<HandoffEnvelopeV2>;
  readonly sendChunkedHandoffV2: (input: {
    readonly sessionId: string;
    readonly linkId?: string | undefined;
    readonly targetUrl?: string | undefined;
    readonly bearerToken: string;
    readonly targetProjectId?: string | undefined;
    readonly includeGit?: boolean | undefined;
    readonly scrubOnSecretFallback?: boolean | undefined;
    readonly chunkBytes?: number | undefined;
  }) => Promise<{
    readonly handoffId: string;
    readonly chunksSent: number;
    readonly totalBytes: number;
    readonly sha256: string;
    readonly messageCount: number;
    readonly subagentCount: number;
    readonly warnings?: readonly string[] | undefined;
    readonly remote: unknown;
  }>;
  readonly handleHandoffUpload: (
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ) => Promise<Response>;
}

function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function buildHandoffExportRedactionContext(
  daemon: DaemonContext,
  extraSecrets?: readonly string[],
): ExportRedactionContext {
  const baseSecrets = daemon.secretValuesProvider();
  const allSecrets = extraSecrets && extraSecrets.length > 0
    ? [...baseSecrets, ...extraSecrets]
    : baseSecrets;
  let currentUser: string | undefined;
  try {
    currentUser = userInfo().username;
  } catch {
    /* ignore */
  }
  return {
    secretValues: allSecrets,
    profileValues: daemon.live.ownerProfileStore?.exportMaskValues() ?? [],
    homeDirectory: homedir(),
    ...(currentUser ? { userName: currentUser } : {}),
  };
}

async function runHardenedGitHelper(
  daemon: DaemonContext,
  cwd: string,
  args: readonly string[],
): Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string }> {
  const hardenedArgs = buildHardenedGitArgs(cwd, [
    '-c', 'transfer.fsckObjects=true',
    '-c', 'receive.fsckObjects=true',
    '-c', 'core.hooksPath=/dev/null',
    ...args,
  ]);
  const baseEnv: Record<string, string | undefined> = { ...process.env };
  delete baseEnv['GIT_INDEX_FILE'];
  const sanitizedEnv = buildSanitizedEnv(baseEnv, undefined, []);
  const hardenedEnv = buildHardenedGitEnv(sanitizedEnv);
  const requireContainment = daemon.policy.requiresOsContainment();
  const res = await runContained(['git', ...hardenedArgs], {
    cwd,
    workspaceRoot: cwd,
    timeoutMs: 30_000,
    env: hardenedEnv,
    replaceEnv: true,
    boundary: requireContainment ? 'required' : 'host-allowed',
    useBubblewrap: requireContainment,
    allowDangerousEnvKeys: ['GIT_ASKPASS'],
    maxOutputBytes: 1024 * 1024,
  });
  return { ok: res.exitCode === 0, stdout: res.stdout, stderr: res.stderr };
}

function redactMessageForHandoff(
  message: MessageRecord,
  exportCtx: ExportRedactionContext,
): MessageRecord {
  const safe = redactValue(message, 'export', exportCtx) as MessageRecord;
  return message.parts && safe.parts
    ? { ...safe, parts: moveParts(message, safe, safe.parts, (text) => redactExportText(text, exportCtx)) }
    : safe;
}

/** The parts of a message whose text and thinking were cleaned, pointing to where theirs begin now. */
function moveParts(
  before: MessageRecord,
  after: Pick<MessageRecord, 'content' | 'thinking'>,
  cleaned: readonly MessagePart[],
  clean: (text: string) => string,
): MessagePart[] {
  const parts = before.parts ?? [];
  const moved = movePartsForCleaning(parts, before.content, before.thinking ?? '', clean);
  const isMoved = clean(before.content) === after.content && clean(before.thinking ?? '') === (after.thinking ?? '');
  const seen = new Set<string>();
  return parts.flatMap((p, i): MessagePart[] => {
    if (p.kind !== 'text' && p.kind !== 'thinking') return cleaned[i] ? [cleaned[i]] : [];
    if (isMoved) return [moved[i]!];
    // Structured text is cleaned as a whole, so nothing tells where in it a later part begins.
    if (seen.has(p.kind)) return [];
    seen.add(p.kind);
    return [p.kind === 'text' ? { kind: 'text', at: 0 } : { ...p, at: 0 }];
  });
}

/** Parts that arrived, naming only sessions that arrived with them: any other id could be one of this host's own. */
function linkParts(parts: readonly MessagePart[], sessionIds: ReadonlyMap<string, string>, now: number): MessagePart[] {
  return endRunsInCopy(parts, now).flatMap((p): MessagePart[] => {
    if (p.kind === 'agent') {
      const sessionId = sessionIds.get(p.sessionId);
      return sessionId ? [{ kind: 'agent', sessionId }] : [];
    }
    if (p.kind !== 'workflow') return [p];
    const steps = p.run.steps.map(({ sessionId: sentId, ...step }) => {
      const sessionId = sentId ? sessionIds.get(sentId) : undefined;
      return sessionId ? { ...step, sessionId } : step;
    });
    return [{ kind: 'workflow', run: { ...p.run, runId: `ho2_${randomUUID()}`, steps } }];
  });
}

const callKey = (turnId: string | undefined, callId: string): string => `${turnId ?? ''}\0${callId}`;

function toHandoffContextEdits(
  edits: readonly ContextEditEntry[] | undefined,
  exportCtx: ExportRedactionContext,
): HandoffContextEdit[] {
  if (!edits || edits.length === 0) return [];
  return edits.map((e, idx) => ({
    type: 'context_edit' as const,
    editId: e.editId,
    ...(e.targetMessageId !== undefined ? { targetMessageId: e.targetMessageId } : {}),
    ...(e.targetIndex !== undefined ? { targetIndex: e.targetIndex } : {}),
    operation: e.operation,
    ...(e.replacementContent !== undefined
      ? { replacementContent: redactExportText(e.replacementContent, exportCtx) }
      : {}),
    ...(e.reason !== undefined ? { reason: redactExportText(e.reason, exportCtx) } : {}),
    createdAt: e.createdAt,
    sequence: e.sequence ?? idx,
  }));
}

function collectSecurityStateForSession(
  daemon: DaemonContext,
  sessionId: string,
): HandoffSecurityState {
  const exposures = daemon.exposure.get(sessionId).map((e) => ({
    surface: e.surface,
    origin: e.origin,
    at: e.at,
  }));
  const hasTaint = daemon.policy.taintLedger.hasSources(sessionId);
  const taintIncomplete = daemon.policy.taintLedger.isIncomplete(sessionId) || daemon.exposure.isIncomplete(sessionId);
  const ceiling = readSessionCeiling(daemon.sink, sessionId);
  const overrides = daemon.engine.getSessionOverrides(sessionId);
  const turnInputParty = overrides?.turnInputParty?.party === 'other'
    ? {
        party: 'other' as const,
        ...(overrides.turnInputParty.who ? { who: overrides.turnInputParty.who } : {}),
      }
    : { party: 'owner' as const };
  return {
    exposure: exposures,
    tainted: hasTaint || daemon.exposure.isExposed(sessionId) || daemon.isPeerExposed(sessionId),
    taintIncomplete,
    ...(ceiling?.permissionCeiling ? { permissionCeiling: ceiling.permissionCeiling } : {}),
    ...(ceiling?.autonomyCeiling ? { autonomyCeiling: ceiling.autonomyCeiling } : {}),
    turnInputParty,
  };
}

async function captureGitStateForSession(
  daemon: DaemonContext,
  repoDir: string,
  checkpoints: readonly CheckpointRecord[],
  exportCtx: ExportRedactionContext,
  scrubOnSecretFallback: boolean,
): Promise<{
  readonly git?: HandoffGitState | undefined;
  readonly gitBundleBase64?: string | undefined;
  readonly warnings: readonly string[];
}> {
  const requireOs = (): boolean => daemon.policy.requiresOsContainment();
  const repoRoot = await resolveGitRepoRoot(repoDir, { requireOsContainment: requireOs });
  if (!repoRoot) {
    return {
      warnings: ['Project directory is not a Git repository; no Git history or working tree changes were transferred.'],
    };
  }

  // Pass a credential-only redaction context (vault secrets + built-in credential detectors)
  // to git bundle/working-tree scanning so local OS usernames/emails in git commit headers never
  // cause false-positive secret blocks, while real API keys, tokens, PEMs, JWTs, passwords,
  // cards, and vault secrets still fail closed.
  const gitRedactionCtx: ExportRedactionContext = {
    secretValues: exportCtx.secretValues,
  };

  const warnings: string[] = [];
  const revSpecs: string[] = ['HEAD'];
  const seenRefs = new Set<string>(['HEAD']);
  const tempCheckpointRefs: string[] = [];
  const safeCheckpoints: CheckpointRecord[] = [];

  const tmpDir = join(daemon.dataDir, 'tmp');
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const tmpBundlePath = join(tmpDir, `handoff-export-${randomUUID()}.bundle`);
  try {
    for (const cp of checkpoints) {
      const sha = cp.commitSha.trim().toLowerCase();
      const refName = cp.refName.trim();
      const { repoPath: _hostRepoPath, ...cpNoHostPath } = cp;

      if (refName.startsWith('refs/')) {
        const refRes = await runHardenedGitHelper(daemon, repoRoot, ['rev-parse', '--verify', `${refName}^{commit}`]);
        if (refRes.ok) {
          const resolvedSha = refRes.stdout.trim().toLowerCase();
          if (!seenRefs.has(refName)) {
            seenRefs.add(refName);
            revSpecs.push(refName);
          }
          safeCheckpoints.push({
            ...cpNoHostPath,
            commitSha: STRICT_COMMIT_SHA_RE.test(resolvedSha) ? resolvedSha : sha,
            label: redactExportText(cp.label, exportCtx),
          });
          continue;
        }
      }

      if (STRICT_COMMIT_SHA_RE.test(sha)) {
        const shaRes = await runHardenedGitHelper(daemon, repoRoot, ['rev-parse', '--verify', `${sha}^{commit}`]);
        if (shaRes.ok) {
          const ancRes = await runHardenedGitHelper(daemon, repoRoot, ['merge-base', '--is-ancestor', sha, 'HEAD']);
          if (!ancRes.ok) {
            const tmpRef = `refs/goodvibes/handoff-export/${randomUUID().slice(0, 12)}`;
            const updRes = await runHardenedGitHelper(daemon, repoRoot, ['update-ref', '--', tmpRef, sha]);
            if (updRes.ok) {
              tempCheckpointRefs.push(tmpRef);
              revSpecs.push(tmpRef);
            }
          }
          safeCheckpoints.push({
            ...cpNoHostPath,
            commitSha: sha,
            label: redactExportText(cp.label, exportCtx),
          });
          continue;
        }
      }

      warnings.push(
        `Checkpoint "${cp.id}" (${sha.slice(0, 8) || 'invalid'}) could not be resolved in source repository and was omitted from the handoff bundle.`,
      );
    }

    const bundleRes = await createGitBundle(repoRoot, {
      outFile: tmpBundlePath,
      revRange: revSpecs,
      scrubOnSecretFallback,
      redactionContext: gitRedactionCtx,
      requireOsContainment: requireOs,
    });
    if (bundleRes.warnings && bundleRes.warnings.length > 0) {
      warnings.push(...bundleRes.warnings);
    }
    if (bundleRes.scrubbedFallback) {
      warnings.push('Secrets were detected in Git history; fell back to a scrubbed patch instead of a full Git bundle.');
    }

    const snapshot = await captureWorkingTreeSnapshot(repoRoot, {
      scrubOnSecretFallback,
      redactionContext: gitRedactionCtx,
      requireOsContainment: requireOs,
    });
    let gitBundleBase64: string | undefined;
    let bundleSha256 = bundleRes.bundleSha256;
    let bundleByteLength = bundleRes.bundleByteLength;
    if (bundleRes.bundlePath && existsSync(bundleRes.bundlePath)) {
      const rawBytes = readFileSync(bundleRes.bundlePath);
      gitBundleBase64 = rawBytes.toString('base64');
      bundleSha256 = sha256Hex(rawBytes);
      bundleByteLength = rawBytes.byteLength;
    } else if (!bundleSha256) {
      bundleSha256 = sha256Hex(Buffer.alloc(0));
      bundleByteLength = 0;
    }

    const git: HandoffGitState = {
      baseSha: bundleRes.baseSha,
      headSha: bundleRes.headSha,
      branchName: bundleRes.branchName,
      bundleSha256,
      bundleByteLength,
      checkpoints: safeCheckpoints,
      ...(snapshot.workingTreePatch ? { workingTreePatch: snapshot.workingTreePatch } : {}),
      ...(snapshot.stagedPatch ? { stagedPatch: snapshot.stagedPatch } : {}),
      ...(snapshot.unstagedPatch ? { unstagedPatch: snapshot.unstagedPatch } : {}),
      untrackedFiles: [...snapshot.untrackedFiles],
    };
    return { git, ...(gitBundleBase64 ? { gitBundleBase64 } : {}), warnings };
  } finally {
    for (const tmpRef of tempCheckpointRefs) {
      try {
        await runHardenedGitHelper(daemon, repoRoot, ['update-ref', '-d', '--', tmpRef]);
      } catch {
        // best-effort temp ref cleanup
      }
    }
    try {
      rmSync(tmpBundlePath, { force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

export function createDaemonHandoffV2Service(daemon: DaemonContext): DaemonHandoffV2Service {
  const pendingTransfers = new Map<string, PendingHandoffTransfer>();
  const peerByteHistory = new Map<string, PeerQuotaEntry[]>();

  const pruneExpiredTransfers = (nowMs: number): void => {
    for (const [id, tx] of [...pendingTransfers.entries()]) {
      if (tx.expiresAt <= nowMs) {
        pendingTransfers.delete(id);
      }
    }
  };

  const assertPeerByteQuota = (principal: AuthPrincipal | undefined, bytesToAdd: number, nowMs: number): void => {
    if (!principal || !isPeerPrincipal(principal)) return;
    const key = toPrincipalKey(principal);
    const history = (peerByteHistory.get(key) ?? []).filter((e) => nowMs - e.at < PEER_QUOTA_WINDOW_MS);
    const usedBytes = history.reduce((sum, e) => sum + e.bytes, 0);
    if (usedBytes + bytesToAdd > MAX_PEER_BYTES_PER_WINDOW) {
      throw new Error(
        `Peer handoff quota exceeded for "${key}" (${usedBytes + bytesToAdd} > ${MAX_PEER_BYTES_PER_WINDOW} bytes in window)`,
      );
    }
    history.push({ at: nowMs, bytes: bytesToAdd });
    peerByteHistory.set(key, history);
  };

  const assertCanReceiveHandoff = (principal: AuthPrincipal | undefined): void => {
    if (!principal) return;
    if (principal.sessionId) {
      throw new Error('Forbidden: continuation tokens cannot invoke chunked handoff endpoints');
    }
    if (principal.kind === 'guest') {
      throw new Error('Forbidden: guest principals cannot invoke chunked handoff endpoints');
    }
    if (principal.kind === 'user' && principal.role !== 'admin' && principal.role !== 'editor') {
      throw new Error(`Forbidden: user "${principal.userId}" lacks write permission for chunked handoff`);
    }
    if (principal.kind === 'device') {
      const hasWrite =
        principal.scopes.includes('admin')
        || principal.scopes.includes('session:write')
        || principal.scopes.includes('*');
      if (!hasWrite) {
        throw new Error(`Forbidden: device "${principal.deviceId}" lacks "session:write" scope for chunked handoff`);
      }
    }
  };

  const exportBundleV2: DaemonHandoffV2Service['exportBundleV2'] = async (input) => {
    const rootDetail = daemon.sink.getSessionDetail(input.sessionId);
    if (!rootDetail) {
      throw new Error(`Session not found: ${input.sessionId}`);
    }
    const exportCtx = buildHandoffExportRedactionContext(daemon, input.extraSecrets);
    const scrubFallback = input.scrubOnSecretFallback === true;
    const includeGit = input.includeGit !== false;
    const allSessions = daemon.sink.listSessions();
    const subagentGitBundles: Record<string, string> = {};
    const exportWarnings: string[] = [];
    const seenExportWarnings = new Set<string>();
    const addExportWarning = (w: string): void => {
      if (!seenExportWarnings.has(w)) {
        seenExportWarnings.add(w);
        exportWarnings.push(w);
      }
    };

    const toolOutputs: NonNullable<HandoffEnvelopeV2['toolOutputs']> = {};
    const notes: NonNullable<HandoffEnvelopeV2['notes']> = {};
    let shownCharsLeft = MAX_HANDOFF_SHOWN_CHARS;
    const cleanLines = (text: string): string => redactExportText(redactTextPreservingLines(text, exportCtx.secretValues), exportCtx);

    /** Take along what a session shows besides its messages, as far as there is room. */
    const exportShown = (sessionId: string, messages: readonly MessageRecord[]): void => {
      const keptNotes: NonNullable<HandoffEnvelopeV2['notes']>[string] = [];
      for (const note of [...daemon.sink.getSessionDetail(sessionId)?.notes ?? []].reverse()) {
        const text = cleanLines(note.text);
        if (text.length > shownCharsLeft) break;
        shownCharsLeft -= text.length;
        keptNotes.unshift({ ...note, text });
      }
      if (keptNotes.length > 0) notes[sessionId] = keptNotes;
      const outputs: NonNullable<HandoffEnvelopeV2['toolOutputs']>[string] = [];
      for (const { turnId, tools } of [...messages].reverse()) {
        const callIds = (tools ?? []).filter((t) => t.output).map((t) => t.callId);
        if (!turnId || callIds.length === 0 || shownCharsLeft <= 0) continue;
        for (const { callId, text: kept } of daemon.sink.getToolOutputs(sessionId, turnId, callIds)) {
          const text = cleanLines(kept);
          if (text.length > shownCharsLeft) continue;
          shownCharsLeft -= text.length;
          outputs.push({ turnId, callId, text });
        }
      }
      if (outputs.length > 0) toolOutputs[sessionId] = outputs;
    };

    const exportNodeCommon = async (sessionId: string): Promise<{
      readonly session: ThreadHandoffBundleV2['session'];
      readonly messages: MessageRecord[];
      readonly contextEdits: HandoffContextEdit[];
      readonly queued: ThreadHandoffBundleV2['queued'];
      readonly git?: HandoffGitState | undefined;
      readonly gitBundleBase64?: string | undefined;
      readonly security: HandoffSecurityState;
    }> => {
      const detail = daemon.sink.getSessionDetail(sessionId);
      if (!detail) {
        throw new Error(`Session not found during handoff export: ${sessionId}`);
      }
      const { worktreePath: _wt, ...sessionNoHostPath } = detail.session;
      const attachedWorkspaces = daemon.sink.listSessionWorkspaces(sessionId);
      const safeWorkspaceRoots = attachedWorkspaces.length > 0
        ? attachedWorkspaces.map((r) => {
            const { worktreePath: _rwt, ...restRoot } = r;
            return {
              ...restRoot,
              path: `[workspace]/${basename(r.path) || r.projectId || 'repo'}`,
            };
          })
        : undefined;
      const safeSession = redactValue(
        {
          ...sessionNoHostPath,
          ...(safeWorkspaceRoots ? { workspaceRoots: safeWorkspaceRoots } : {}),
        },
        'export',
        exportCtx,
      ) as ThreadHandoffBundleV2['session'];
      const sourceMessages = daemon.sink.listMessages(sessionId);
      const fullMessages = sourceMessages.map((m) => redactMessageForHandoff(m, exportCtx));
      exportShown(sessionId, sourceMessages);
      const contextEdits = toHandoffContextEdits(daemon.pendingContextEdits.get(sessionId), exportCtx);
      const queued = daemon.sink.listQueued(sessionId).map((q) => ({
        ...q,
        content: redactExportText(q.content, exportCtx),
      }));
      const security = collectSecurityStateForSession(daemon, sessionId);
      let git: HandoffGitState | undefined;
      let gitBundleBase64: string | undefined;
      if (includeGit) {
        const proj = daemon.sink.listProjects().find((p) => p.id === detail.session.projectId);
        const repoDir = detail.session.worktreePath ?? proj?.path;
        if (repoDir) {
          const captured = await captureGitStateForSession(
            daemon,
            repoDir,
            detail.checkpoints,
            exportCtx,
            scrubFallback,
          );
          for (const w of captured.warnings) addExportWarning(w);
          if (captured.git) {
            git = captured.git;
            gitBundleBase64 = captured.gitBundleBase64;
          }
        } else {
          addExportWarning('Project directory is not a Git repository; no Git history or working tree changes were transferred.');
        }
      }
      return {
        session: safeSession,
        messages: fullMessages,
        contextEdits,
        queued,
        ...(git ? { git } : {}),
        ...(gitBundleBase64 ? { gitBundleBase64 } : {}),
        security,
      };
    };

    const visited = new Set<string>([input.sessionId]);

    const exportDepth3 = async (parentId: string): Promise<HandoffSubagentDepth3[]> => {
      const children = allSessions.filter((s) => s.parentSessionId === parentId && !visited.has(s.id));
      const out: HandoffSubagentDepth3[] = [];
      for (const child of children) {
        visited.add(child.id);
        const common = await exportNodeCommon(child.id);
        if (common.gitBundleBase64) subagentGitBundles[child.id] = common.gitBundleBase64;
        out.push({
          session: common.session,
          messages: common.messages,
          contextEdits: common.contextEdits,
          queued: common.queued,
          ...(common.git ? { git: common.git } : {}),
          security: common.security,
          subagents: [],
        });
      }
      return out;
    };

    const exportDepth2 = async (parentId: string): Promise<HandoffSubagentDepth2[]> => {
      const children = allSessions.filter((s) => s.parentSessionId === parentId && !visited.has(s.id));
      const out: HandoffSubagentDepth2[] = [];
      for (const child of children) {
        visited.add(child.id);
        const common = await exportNodeCommon(child.id);
        if (common.gitBundleBase64) subagentGitBundles[child.id] = common.gitBundleBase64;
        const grandChildren = await exportDepth3(child.id);
        out.push({
          session: common.session,
          messages: common.messages,
          contextEdits: common.contextEdits,
          queued: common.queued,
          ...(common.git ? { git: common.git } : {}),
          security: common.security,
          subagents: grandChildren,
        });
      }
      return out;
    };

    const exportDepth1 = async (parentId: string): Promise<HandoffSubagentBundle[]> => {
      const children = allSessions.filter((s) => s.parentSessionId === parentId && !visited.has(s.id));
      const out: HandoffSubagentBundle[] = [];
      for (const child of children) {
        visited.add(child.id);
        const common = await exportNodeCommon(child.id);
        if (common.gitBundleBase64) subagentGitBundles[child.id] = common.gitBundleBase64;
        const nested = await exportDepth2(child.id);
        out.push({
          session: common.session,
          messages: common.messages,
          contextEdits: common.contextEdits,
          queued: common.queued,
          ...(common.git ? { git: common.git } : {}),
          security: common.security,
          subagents: nested,
        });
      }
      return out;
    };

    const rootCommon = await exportNodeCommon(input.sessionId);
    const subagents = await exportDepth1(input.sessionId);
    const handoffId = `ho2_${daemon.clockNow().toString(36)}_${randomBytes(4).toString('hex')}`;
    const bundle: ThreadHandoffBundleV2 = ThreadHandoffBundleV2Schema.parse({
      version: 2,
      handoffId,
      ...(daemon.live.clusterService ? { sourceNodeId: daemon.live.clusterService.group.nodeId } : {}),
      session: rootCommon.session,
      messages: rootCommon.messages,
      contextEdits: rootCommon.contextEdits,
      queued: rootCommon.queued,
      subagents,
      ...(rootCommon.git ? { git: rootCommon.git } : {}),
      security: rootCommon.security,
      exportedAt: daemon.clockNow(),
    });

    return {
      bundle,
      ...(input.targetProjectId ? { targetProjectId: input.targetProjectId } : {}),
      ...(rootCommon.gitBundleBase64 ? { gitBundleBase64: rootCommon.gitBundleBase64 } : {}),
      ...(Object.keys(subagentGitBundles).length > 0 ? { subagentGitBundles } : {}),
      ...(Object.keys(toolOutputs).length > 0 ? { toolOutputs } : {}),
      ...(Object.keys(notes).length > 0 ? { notes } : {}),
      ...(exportWarnings.length > 0 ? { warnings: exportWarnings } : {}),
    };
  };

  interface ImportedNodeLike {
    readonly session: ThreadHandoffBundleV2['session'];
    readonly messages: readonly MessageRecord[];
    readonly contextEdits: readonly HandoffContextEdit[];
    readonly queued: ThreadHandoffBundleV2['queued'];
    readonly git?: HandoffGitState | undefined;
    readonly security: HandoffSecurityState;
    readonly subagents: readonly ImportedNodeLike[];
  }

  const commitHandoffV2Envelope = async (
    envelope: HandoffEnvelopeV2,
    caller: AuthPrincipal | undefined,
  ): Promise<HandoffCommitResult> => {
    const validated = HandoffEnvelopeV2Schema.parse(envelope);
    const { bundle } = validated;
    const project = daemon.resolveTargetProject(validated.targetProjectId, 'receive v2 handoff bundle');
    const requireOs = (): boolean => daemon.policy.requiresOsContainment();
    const targetRepoRoot = await resolveGitRepoRoot(project.path, { requireOsContainment: requireOs });
    const isGitRepo = targetRepoRoot !== null;
    const secretVals = daemon.secretValuesProvider();
    const now = daemon.clockNow();
    const callerKey = caller ? toPrincipalKey(caller) : 'unknown';
    const originId = `${callerKey}:${bundle.sourceNodeId ?? bundle.handoffId}`;
    const hostMode = daemon.policy.clampPermissionMode(
      daemon.sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
    );
    const callerPeerCeiling = caller?.kind === 'device' ? caller.peerCeiling : undefined;
    const commitWarnings: string[] = [];

    const createdSessionIds: string[] = [];
    const createdWorktrees: Array<{ readonly repoRoot: string; readonly worktreePath: string; readonly branchName: string }> = [];
    const createdRefs: Array<{ readonly repoRoot: string; readonly refName: string }> = [];
    const tmpFilesToDelete: string[] = [];

    const rollbackAll = async (): Promise<void> => {
      for (const sid of [...createdSessionIds].reverse()) {
        daemon.delegatedChildSessions.delete(sid);
        daemon.delegationDepth.delete(sid);
        daemon.deleteSessionProvenance(sid);
        daemon.clearPeerExposed(sid);
        daemon.exposure.clear(sid);
        daemon.policy.taintLedger.clear(sid);
        daemon.pendingContextEdits.delete(sid);
        deleteSessionCeiling(daemon.sink, sid);
        try {
          daemon.fleet.pruneBySessionId(sid);
        } catch {
          // ignore
        }
        try {
          if (!daemon.sink.isClosed() && daemon.sink.getSession(sid)) {
            daemon.engine.deleteSession(sid);
          }
        } catch {
          // ignore
        }
      }
      for (const wt of [...createdWorktrees].reverse()) {
        try {
          await removeManagedWorktree(wt.repoRoot, wt.worktreePath, {
            force: true,
            deleteBranch: true,
            branchName: wt.branchName,
            requireOsContainment: () => daemon.policy.requiresOsContainment(),
          });
        } catch {
          // best-effort worktree rollback
        }
      }
      for (const ref of [...createdRefs].reverse()) {
        try {
          await runHardenedGitHelper(daemon, ref.repoRoot, ['update-ref', '-d', '--', ref.refName]);
        } catch {
          // best-effort ref cleanup
        }
      }
    };

    let totalImportedMessages = 0;
    let totalImportedCheckpoints = 0;
    const subagentSessionIds: string[] = [];
    /** The sessions made here, by the ids they had where they came from. */
    const arrivedSessionIds = new Map<string, string>();
    let rootQuarantineBranch: string | undefined;
    let rootQuarantineWorktreePath: string | undefined;

    const importTreeNode = async (
      node: ImportedNodeLike,
      depth: number,
      localParentSessionId: string | undefined,
      gitBundleBase64: string | undefined,
    ): Promise<string> => {
      if (depth > MAX_HANDOFF_SUBAGENT_DEPTH) {
        throw new Error(`Handoff subagent tree exceeds maximum depth (${MAX_HANDOFF_SUBAGENT_DEPTH})`);
      }

      const parsedDriver = DriverIdSchema.safeParse(node.session.driverId);
      const requestedDriver: DriverId | undefined = parsedDriver.success ? parsedDriver.data : undefined;
      const effectiveDriver: DriverId = requestedDriver ?? daemon.sink.getSetting<DriverId>('drivers.default', 'native');
      daemon.assertDriverAllowedByManagedPolicy(effectiveDriver);

      const safeTitle = redactLocalText(
        depth === 0 ? `${node.session.title} (handoff v2)` : node.session.title,
        secretVals,
      );

      await daemon.runPreSessionHooks({
        projectId: project.id,
        title: safeTitle,
        cwd: project.path,
        driverId: effectiveDriver,
        ...(node.session.model ? { model: node.session.model } : {}),
        source: 'handoff-v2',
      });

      let quarantineWorktreePath: string | undefined;
      let quarantineBranch: string | undefined;
      let importedHeadSha: string | undefined;

      if (node.git && targetRepoRoot) {
        const scopedSlug = sanitizeHandoffSlug(
          depth === 0
            ? `${bundle.handoffId}-${randomBytes(2).toString('hex')}`
            : `${bundle.handoffId}-sub${depth}-${randomBytes(2).toString('hex')}`,
        );

        if (gitBundleBase64 && gitBundleBase64.length > 0) {
          const bundleBytes = Buffer.from(gitBundleBase64, 'base64');
          if (bundleBytes.byteLength > MAX_HANDOFF_V2_BYTES) {
            throw new Error(`Git bundle exceeds 64 MiB limit (${bundleBytes.byteLength} bytes)`);
          }
          const tmpDir = join(daemon.dataDir, 'tmp');
          mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
          const tmpBundle = join(tmpDir, `handoff-import-${randomUUID()}.bundle`);
          writeFileSync(tmpBundle, bundleBytes, { mode: 0o600, flag: 'wx' });
          tmpFilesToDelete.push(tmpBundle);

          const imported = await importGitBundle(targetRepoRoot, tmpBundle, scopedSlug, {
            expectedSha256: node.git.bundleSha256,
            maxBundleBytes: MAX_HANDOFF_V2_BYTES,
            requireOsContainment: requireOs,
          });
          importedHeadSha = imported.headSha;
          for (const ref of imported.refs) {
            createdRefs.push({ repoRoot: targetRepoRoot, refName: ref.targetRef });
          }
        }

        const materialized = await materializeHandoffWorktree(
          targetRepoRoot,
          daemon.dataDir,
          scopedSlug,
          {
            ...(importedHeadSha ? { baseRef: importedHeadSha } : {}),
            ...(node.git.workingTreePatch ? { workingTreePatch: node.git.workingTreePatch } : {}),
            ...(node.git.stagedPatch ? { stagedPatch: node.git.stagedPatch } : {}),
            ...(node.git.unstagedPatch ? { unstagedPatch: node.git.unstagedPatch } : {}),
            ...(node.git.untrackedFiles.length > 0
              ? {
                  untrackedFiles: node.git.untrackedFiles.map((f) => ({
                    path: f.path,
                    sha256: f.sha256,
                    sizeBytes: f.sizeBytes,
                    contentBase64: f.contentBase64,
                    mode: f.mode ?? 0o644,
                  })),
                }
              : {}),
            requireOsContainment: requireOs,
          },
        );
        quarantineWorktreePath = materialized.worktreePath;
        quarantineBranch = materialized.branchName;
        createdWorktrees.push({
          repoRoot: targetRepoRoot,
          worktreePath: materialized.worktreePath,
          branchName: materialized.branchName,
        });
        if (depth === 0) {
          rootQuarantineBranch = quarantineBranch;
          rootQuarantineWorktreePath = quarantineWorktreePath;
        }
      } else if (node.git && !isGitRepo) {
        commitWarnings.push(
          'Target project directory is not a Git repository; Git history, working tree changes, and checkpoints were not imported.',
        );
      }

      const created = daemon.engine.createSession({
        projectId: project.id,
        ...(localParentSessionId ? { parentSessionId: localParentSessionId } : {}),
        title: safeTitle,
        driverId: effectiveDriver,
        ...(node.session.model ? { model: node.session.model } : {}),
        ...(quarantineWorktreePath ? { worktreePath: quarantineWorktreePath } : {}),
        ...(quarantineBranch ? { branchName: quarantineBranch } : {}),
      });
      createdSessionIds.push(created.id);
      arrivedSessionIds.set(node.session.id, created.id);
      if (depth > 0) {
        subagentSessionIds.push(created.id);
      }

      // Restore attached multi-repo workspaceRoots matched cleanly to local registered projects allowed for caller
      if (node.session.workspaceRoots && node.session.workspaceRoots.length > 0) {
        const localProjects = daemon.sink.listProjects();
        for (const root of node.session.workspaceRoots) {
          if (root.role === 'primary') continue;
          const matchedProj = root.projectId
            ? localProjects.find((pr) => pr.id === root.projectId)
            : undefined;
          if (!matchedProj || !isPrincipalAllowedProject(caller, matchedProj.id)) continue;
          daemon.sink.attachSessionWorkspace(created.id, {
            path: matchedProj.path,
            projectId: matchedProj.id,
            role: 'attached',
            ...(root.readOnly !== undefined ? { readOnly: root.readOnly } : {}),
            attachedAt: now,
          });
        }
      }

      const batch: Array<{ readonly sessionId: string; readonly event: SessionEvent }> = [];
      const clean = (text: string): string => redactLocalText(text, secretVals);
      const outputs = (validated.toolOutputs?.[node.session.id] ?? []).map((o) => ({
        ...o,
        text: boundToolOutput({ kind: 'text', text: redactTextPreservingLines(o.text, secretVals) }).text,
      }));
      const arrivedOutputs = new Set(outputs.map((o) => callKey(o.turnId, o.callId)));
      const messageIds = new Map<string, string>();
      /** Its messages, once the agents they started have sessions here. */
      const arrivedMessages = (): typeof batch => node.messages.map((m, msgIdx) => {
        const rawContent = m.role === 'system' ? `[Transferred system note] ${m.content}` : m.content;
        const content = clean(rawContent);
        const thinking = m.thinking ? clean(m.thinking) : undefined;
        const tools = m.tools?.map(({ output, ...call }) => ({
          ...call,
          ...(output && arrivedOutputs.has(callKey(m.turnId, call.callId)) ? { output } : {}),
        }));
        const parts = m.role === 'assistant' && m.parts
          ? moveParts(m, { content, thinking }, redactValue(m.parts, 'local', { secretValues: secretVals }) as MessagePart[], clean)
          : undefined;
        const id = `ho2_${now}_${depth}_${msgIdx}_${randomBytes(2).toString('hex')}`;
        messageIds.set(m.id, id);
        const message: MessageRecord = {
          id,
          sessionId: created.id,
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content,
          deliveryState: m.deliveryState === 'failed' ? 'failed'
            : m.deliveryState === 'cancelled' || m.deliveryState === 'streaming' ? 'cancelled' : 'sent',
          ...(thinking ? { thinking } : {}),
          ...(tools ? { tools: redactValue(tools, 'local', { secretValues: secretVals }) as MessageRecord['tools'] } : {}),
          ...(m.attachments ? { attachments: redactValue(m.attachments, 'local', { secretValues: secretVals }) as MessageRecord['attachments'] } : {}),
          ...(parts ? { parts: linkParts(parts, arrivedSessionIds, now) } : {}),
          ...(m.usage ? { usage: m.usage } : {}),
          ...(m.model ? { model: clean(m.model) } : {}),
          ...(m.error ? { error: clean(m.error) } : {}),
          ...(m.turnId ? { turnId: m.turnId } : {}),
          createdAt: m.createdAt ?? (now + msgIdx),
          updatedAt: m.updatedAt ?? m.createdAt ?? (now + msgIdx),
        };
        return { sessionId: created.id, event: { type: 'message.upserted', message } };
      });
      const arrivedNotes = (): typeof batch => (validated.notes?.[node.session.id] ?? []).flatMap((note) => {
        const { afterMessageId: sentAfter, ...rest } = note;
        const afterMessageId = sentAfter ? messageIds.get(sentAfter) : undefined;
        if (sentAfter && !afterMessageId) return [];
        const text = redactTextPreservingLines(note.text, secretVals).slice(0, MAX_SESSION_NOTE_CHARS);
        return [{
          sessionId: created.id,
          event: { type: 'session.noted', note: { ...rest, sessionId: created.id, text, ...(afterMessageId ? { afterMessageId } : {}) } },
        }];
      });

      // Restore context edits in memory
      if (node.contextEdits.length > 0) {
        const restoredEdits: ContextEditEntry[] = node.contextEdits.map((e, i) => ({
          type: 'context_edit' as const,
          editId: e.editId,
          ...(e.targetMessageId !== undefined ? { targetMessageId: e.targetMessageId } : {}),
          ...(e.targetIndex !== undefined ? { targetIndex: e.targetIndex } : {}),
          operation: e.operation,
          ...(e.replacementContent !== undefined
            ? { replacementContent: redactLocalText(e.replacementContent, secretVals) }
            : {}),
          ...(e.reason !== undefined ? { reason: redactLocalText(e.reason, secretVals) } : {}),
          createdAt: e.createdAt,
          sequence: e.sequence ?? i,
        }));
        daemon.pendingContextEdits.set(created.id, restoredEdits);
      }

      // Restore queued messages cleanly
      for (let qIdx = 0; qIdx < node.queued.length; qIdx += 1) {
        const q = node.queued[qIdx]!;
        batch.push({
          sessionId: created.id,
          event: {
            type: 'queue.enqueued',
            item: {
              ...q,
              id: `ho2q_${now}_${depth}_${qIdx}`,
              sessionId: created.id,
              content: redactLocalText(q.content, secretVals),
            },
          },
        });
      }

      // Verify imported checkpoint SHAs against local unpacked objects BEFORE recording local checkpoint refs
      if (node.git && node.git.checkpoints.length > 0 && targetRepoRoot) {
        for (const cp of node.git.checkpoints) {
          const sha = cp.commitSha.trim().toLowerCase();
          if (!STRICT_COMMIT_SHA_RE.test(sha)) {
            commitWarnings.push(
              `Checkpoint "${cp.id}" has invalid commit SHA and could not be imported.`,
            );
            continue;
          }
          const verifyRes = await runHardenedGitHelper(daemon, targetRepoRoot, ['rev-parse', '--verify', `${sha}^{commit}`]);
          if (!verifyRes.ok) {
            commitWarnings.push(
              `Checkpoint "${cp.id}" (${sha.slice(0, 8)}) could not be resolved in target repository and was skipped.`,
            );
            continue;
          }
          const localCpId = `cp_${randomUUID().slice(0, 12)}`;
          const localRefName = `refs/goodvibes/checkpoints/${created.id}/${localCpId}`;
          const updRes = await runHardenedGitHelper(daemon, targetRepoRoot, ['update-ref', '--', localRefName, sha]);
          if (!updRes.ok) {
            commitWarnings.push(
              `Checkpoint "${cp.id}" (${sha.slice(0, 8)}) failed to register ref "${localRefName}" and was skipped.`,
            );
            continue;
          }
          createdRefs.push({ repoRoot: targetRepoRoot, refName: localRefName });
          batch.push({
            sessionId: created.id,
            event: {
              type: 'checkpoint.created',
              checkpoint: {
                id: localCpId,
                sessionId: created.id,
                label: redactLocalText(cp.label, secretVals),
                refName: localRefName,
                commitSha: sha,
                ...(quarantineWorktreePath ? { repoPath: quarantineWorktreePath } : {}),
                ...(cp.turnId ? { turnId: cp.turnId } : {}),
                createdAt: cp.createdAt,
              },
            },
          });
          totalImportedCheckpoints += 1;
        }
      }

      // UNCONDITIONAL untrusted arrival fencing on EVERY arrived session & subagent:
      daemon.markPeerExposed(created.id);
      daemon.exposure.record(created.id, 'mcp', `handoff-v2:${originId}`);
      for (const priorExp of node.security.exposure) {
        daemon.exposure.record(created.id, 'mcp', `handoff-v2-prior:${priorExp.origin}`);
      }
      const taintChunks: string[] = [];
      for (const m of node.messages) {
        if (m.content) taintChunks.push(m.content);
        if (m.thinking) taintChunks.push(m.thinking);
      }
      if (node.git) {
        taintChunks.push(`branch:${node.git.branchName} head:${node.git.headSha} base:${node.git.baseSha}`);
        if (node.git.workingTreePatch) taintChunks.push(node.git.workingTreePatch);
        if (node.git.stagedPatch) taintChunks.push(node.git.stagedPatch);
        if (node.git.unstagedPatch) taintChunks.push(node.git.unstagedPatch);
        for (const u of node.git.untrackedFiles) {
          taintChunks.push(`untracked:${u.path}\n${Buffer.from(u.contentBase64, 'base64').toString('utf8')}`);
        }
      }
      const combinedTaint = taintChunks.join('\n');
      if (combinedTaint) {
        daemon.policy.taintLedger.recordRead(created.id, 'mcp', `handoff-v2:${originId}`, combinedTaint);
      }

      // Intersect permission ceilings monotonically across hostMode, bundle security ceiling, and caller ceiling
      let effectiveCeiling: PermissionMode = hostMode;
      if (node.security.permissionCeiling) {
        effectiveCeiling = intersectPermissionModes(effectiveCeiling, node.security.permissionCeiling);
      }
      if (callerPeerCeiling) {
        effectiveCeiling = intersectPermissionModes(effectiveCeiling, callerPeerCeiling);
      }
      // Never allow arrived untrusted handoff above 'jev-decides' unless already lower
      effectiveCeiling = intersectPermissionModes(effectiveCeiling, 'jev-decides');
      daemon.narrowSessionCeiling(created.id, localParentSessionId, {
        permissionMode: effectiveCeiling,
        ...(node.security.autonomyCeiling ? { autonomyLevel: node.security.autonomyCeiling } : {}),
        turnInputParty: { party: 'other', who: `handoff-v2:${originId}` },
      });

      // Reconstruct delegationDepth & FleetCoordinator tree
      if (depth > 0) {
        daemon.markDelegatedChild(created.id, depth);
      }
      daemon.fleet.upsertNode({
        id: depth === 0 ? `session:${created.id}` : `sub_${created.id}`,
        ...(localParentSessionId
          ? { parentId: depth === 1 ? `session:${localParentSessionId}` : `sub_${localParentSessionId}` }
          : {}),
        sessionId: created.id,
        kind: depth === 0 ? 'session' : 'subagent',
        driverId: effectiveDriver,
        label: safeTitle,
        status: 'idle',
        isBackgroundService: false,
      });

      for (const child of node.subagents) {
        const childGitBundle = validated.subagentGitBundles?.[child.session.id];
        await importTreeNode(child, depth + 1, created.id, childGitBundle);
      }

      const messages = arrivedMessages();
      const arrived = [...messages, ...arrivedNotes(), ...batch];
      if (arrived.length > 0) daemon.sink.commit(arrived);
      daemon.sink.addToolOutputs(created.id, outputs);
      totalImportedMessages += messages.length;

      return created.id;
    };

    try {
      const rootSessionId = await importTreeNode(bundle, 0, undefined, validated.gitBundleBase64);
      const stripHostPaths = shouldStripHostPathsForPrincipal(caller);
      return {
        ok: true,
        handoffId: bundle.handoffId,
        sessionId: rootSessionId,
        projectId: project.id,
        importedMessages: totalImportedMessages,
        importedSubagents: subagentSessionIds.length,
        importedCheckpoints: totalImportedCheckpoints,
        ...(rootQuarantineBranch ? { quarantineBranch: rootQuarantineBranch } : {}),
        ...(!stripHostPaths && rootQuarantineWorktreePath ? { quarantineWorktreePath: rootQuarantineWorktreePath } : {}),
        subagentSessionIds,
        ...(commitWarnings.length > 0 ? { warnings: commitWarnings } : {}),
      };
    } catch (err) {
      await rollbackAll();
      throw err;
    } finally {
      for (const tmp of tmpFilesToDelete) {
        try {
          rmSync(tmp, { force: true });
        } catch {
          // ignore
        }
      }
    }
  };

  const sendChunkedHandoffV2: DaemonHandoffV2Service['sendChunkedHandoffV2'] = async (input) => {
    const trimmedBearer = input.bearerToken.trim();
    if (!trimmedBearer) {
      throw new Error('Handoff v2 requires a non-empty bearer token');
    }
    const envelope = await exportBundleV2({
      sessionId: input.sessionId,
      targetProjectId: input.targetProjectId,
      includeGit: input.includeGit,
      scrubOnSecretFallback: input.scrubOnSecretFallback,
      extraSecrets: [trimmedBearer],
    });
    let payloadBuf = Buffer.from(JSON.stringify(envelope), 'utf8');
    // The conversation goes before what is shown beside it.
    for (const without of [{ toolOutputs: undefined }, { toolOutputs: undefined, notes: undefined }]) {
      if (payloadBuf.byteLength <= MAX_HANDOFF_V2_BYTES) break;
      payloadBuf = Buffer.from(JSON.stringify({ ...envelope, ...without }), 'utf8');
    }
    if (payloadBuf.byteLength > MAX_HANDOFF_V2_BYTES) {
      throw new Error(`Handoff v2 payload (${payloadBuf.byteLength} bytes) exceeds 64 MiB hard cap`);
    }
    const sha256 = sha256Hex(payloadBuf);
    const chunkSize = Math.max(
      4096,
      Math.min(MAX_HANDOFF_CHUNK_BYTES, Math.floor(input.chunkBytes ?? 512 * 1024)),
    );
    const totalChunks = Math.max(1, Math.ceil(payloadBuf.byteLength / chunkSize));
    const initPayload = {
      handoffId: envelope.bundle.handoffId,
      totalBytes: payloadBuf.byteLength,
      totalChunks,
      sha256,
      ...(input.targetProjectId ? { targetProjectId: input.targetProjectId } : {}),
    };

    const countSubagents = (list: readonly { readonly subagents: readonly { readonly subagents: readonly unknown[] }[] }[]): number => {
      let count = 0;
      for (const s1 of list) {
        count += 1;
        for (const s2 of s1.subagents) {
          count += 1;
          count += s2.subagents.length;
        }
      }
      return count;
    };

    let remote: unknown;
    if (input.linkId) {
      if (!daemon.live.peerLinksStore) {
        throw new Error('mod-peer-links must be enabled to forward chunked handoff via peer link');
      }
      const transferId = `htx_${randomUUID().slice(0, 12)}`;
      const chunks: Array<{ readonly transferId: string; readonly index: number; readonly dataBase64: string }> = [];
      for (let i = 0; i < totalChunks; i += 1) {
        const slice = payloadBuf.subarray(i * chunkSize, (i + 1) * chunkSize);
        chunks.push({ transferId, index: i, dataBase64: slice.toString('base64') });
      }
      const forwarded = await daemon.live.peerLinksStore.forwardHandoffChunks(
        input.linkId,
        { ...initPayload, transferId },
        chunks,
        { transferId, sha256 },
        {
          bearerToken: trimmedBearer,
          initMethod: 'session.handoff.init',
          chunkMethod: 'session.handoff.chunk',
          commitMethod: 'session.handoff.commit',
        },
      );
      remote = forwarded.commitResponse;
    } else if (input.targetUrl) {
      const dest = await resolveSafeServiceDestination(input.targetUrl, 'session handoff v2 target URL');
      const uploadUrl = new URL('/api/handoff/upload', dest.url);
      const resp = await pinnedHttpRequestAnyAddress(uploadUrl, dest.addresses, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${trimmedBearer}`,
          'x-handoff-sha256': sha256,
        },
        signal: AbortSignal.timeout(60_000),
        body: payloadBuf.toString('utf8'),
      });
      if (!resp.ok) {
        throw new Error(`Handoff v2 upload failed: HTTP ${resp.status}`);
      }
      remote = await readBoundedJsonStrict(resp, 1024 * 1024, 'Session handoff v2 upload response');
    } else {
      throw new Error('sendChunkedHandoffV2 requires linkId or targetUrl');
    }

    const remoteWarnings =
      remote && typeof remote === 'object' && 'warnings' in remote && Array.isArray((remote as { warnings?: unknown }).warnings)
        ? ((remote as { warnings: unknown[] }).warnings.filter((w): w is string => typeof w === 'string' && w.trim().length > 0))
        : [];
    const combinedWarnings = [...new Set([...(envelope.warnings ?? []), ...remoteWarnings])];

    return {
      handoffId: envelope.bundle.handoffId,
      chunksSent: totalChunks,
      totalBytes: payloadBuf.byteLength,
      sha256,
      messageCount: envelope.bundle.messages.length,
      subagentCount: countSubagents(envelope.bundle.subagents),
      ...(combinedWarnings.length > 0 ? { warnings: combinedWarnings } : {}),
      remote,
    };
  };

  const registerRpcs = (ctx: ModuleContext): void => {
    ctx.registerRpc({
      method: 'session.handoff.init',
      riskClass: 'write',
      description: 'Initialize a chunked ThreadHandoff v2 transfer (64 MiB hard cap, SHA-256 verified, single step-up bound to init/commit)',
      inputSchema: z.object({
        transferId: z.string().trim().min(1).max(128).optional(),
        handoffId: z.string().trim().min(1).max(256),
        totalBytes: z.number().int().min(1).max(MAX_HANDOFF_V2_BYTES),
        totalChunks: z.number().int().min(1).max(1024),
        sha256: z.string().regex(SHA256_HEX_RE),
        targetProjectId: z.string().min(1).max(256).optional(),
      }),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        assertCanReceiveHandoff(caller);
        const nowMs = daemon.clockNow();
        pruneExpiredTransfers(nowMs);
        assertPeerByteQuota(caller, p.totalBytes, nowMs);

        const principalKey = caller ? toPrincipalKey(caller) : 'owner';
        if (pendingTransfers.size >= MAX_PENDING_HANDOFFS_TOTAL) {
          throw new Error('Too many concurrent handoff transfers in progress');
        }
        let ownPending = 0;
        for (const tx of pendingTransfers.values()) {
          if (tx.principalKey === principalKey) ownPending += 1;
        }
        if (ownPending >= MAX_PENDING_HANDOFFS_PER_PRINCIPAL) {
          throw new Error(`Principal "${principalKey}" reached max concurrent handoff transfers (${MAX_PENDING_HANDOFFS_PER_PRINCIPAL})`);
        }
        const transferId = p.transferId ?? `htx_${randomUUID().slice(0, 12)}`;
        if (pendingTransfers.has(transferId)) {
          throw new Error(`Handoff transfer "${transferId}" already exists`);
        }
        pendingTransfers.set(transferId, {
          transferId,
          handoffId: p.handoffId,
          principalKey,
          totalBytes: p.totalBytes,
          totalChunks: p.totalChunks,
          expectedSha256: p.sha256.toLowerCase(),
          ...(p.targetProjectId ? { targetProjectId: p.targetProjectId } : {}),
          createdAt: nowMs,
          expiresAt: nowMs + HANDOFF_TRANSFER_TTL_MS,
          chunks: new Map(),
          receivedBytes: 0,
        });
        return {
          ok: true,
          transferId,
          handoffId: p.handoffId,
          maxChunkBytes: MAX_HANDOFF_CHUNK_BYTES,
          expiresAt: nowMs + HANDOFF_TRANSFER_TTL_MS,
        };
      },
    });

    ctx.registerRpc({
      method: 'session.handoff.chunk',
      riskClass: 'write',
      description: 'Append a base64-encoded chunk to an initialized ThreadHandoff v2 transfer',
      inputSchema: z.object({
        transferId: z.string().trim().min(1).max(128),
        index: z.number().int().min(0).max(1023),
        dataBase64: z.string().min(1),
      }),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        assertCanReceiveHandoff(caller);
        const nowMs = daemon.clockNow();
        pruneExpiredTransfers(nowMs);
        const tx = pendingTransfers.get(p.transferId);
        if (!tx) {
          throw new Error(`Unknown or expired handoff transfer "${p.transferId}"`);
        }
        const principalKey = caller ? toPrincipalKey(caller) : 'owner';
        if (tx.principalKey !== principalKey) {
          throw new Error(`Forbidden: principal "${principalKey}" does not own handoff transfer "${p.transferId}"`);
        }
        if (p.index >= tx.totalChunks) {
          throw new Error(`Chunk index ${p.index} out of range (totalChunks=${tx.totalChunks})`);
        }
        const buf = Buffer.from(p.dataBase64, 'base64');
        if (buf.byteLength === 0 || buf.byteLength > MAX_HANDOFF_CHUNK_BYTES) {
          throw new Error(`Handoff chunk size ${buf.byteLength} bytes out of allowed bounds`);
        }
        if (!tx.chunks.has(p.index)) {
          if (tx.receivedBytes + buf.byteLength > tx.totalBytes || tx.receivedBytes + buf.byteLength > MAX_HANDOFF_V2_BYTES) {
            pendingTransfers.delete(p.transferId);
            throw new Error('Handoff transfer byte count exceeded declared totalBytes / 64 MiB cap');
          }
          tx.chunks.set(p.index, buf);
          tx.receivedBytes += buf.byteLength;
        }
        return {
          ok: true,
          transferId: tx.transferId,
          receivedChunks: tx.chunks.size,
          totalChunks: tx.totalChunks,
          receivedBytes: tx.receivedBytes,
        };
      },
    });

    ctx.registerRpc({
      method: 'session.handoff.commit',
      riskClass: 'write',
      description: 'Verify SHA-256 and atomically commit a chunked ThreadHandoff v2 transfer with unconditional untrusted arrival fencing',
      inputSchema: z.object({
        transferId: z.string().trim().min(1).max(128),
        sha256: z.string().regex(SHA256_HEX_RE).optional(),
      }),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        assertCanReceiveHandoff(caller);
        const nowMs = daemon.clockNow();
        pruneExpiredTransfers(nowMs);
        const tx = pendingTransfers.get(p.transferId);
        if (!tx) {
          throw new Error(`Unknown or expired handoff transfer "${p.transferId}"`);
        }
        const principalKey = caller ? toPrincipalKey(caller) : 'owner';
        if (tx.principalKey !== principalKey) {
          throw new Error(`Forbidden: principal "${principalKey}" does not own handoff transfer "${p.transferId}"`);
        }
        pendingTransfers.delete(p.transferId);
        if (p.sha256 && p.sha256.toLowerCase() !== tx.expectedSha256) {
          throw new Error('Handoff commit SHA-256 does not match init SHA-256');
        }
        if (tx.chunks.size !== tx.totalChunks) {
          throw new Error(`Incomplete handoff transfer: received ${tx.chunks.size}/${tx.totalChunks} chunks`);
        }
        const ordered: Buffer[] = [];
        for (let i = 0; i < tx.totalChunks; i += 1) {
          const part = tx.chunks.get(i);
          if (!part) throw new Error(`Missing handoff chunk index ${i}`);
          ordered.push(part);
        }
        const combined = Buffer.concat(ordered);
        if (combined.byteLength !== tx.totalBytes || combined.byteLength > MAX_HANDOFF_V2_BYTES) {
          throw new Error(`Reassembled handoff byte length mismatch (${combined.byteLength} !== ${tx.totalBytes})`);
        }
        const actualSha256 = sha256Hex(combined);
        if (actualSha256 !== tx.expectedSha256) {
          throw new Error(`Handoff SHA-256 verification failed: expected ${tx.expectedSha256}, got ${actualSha256}`);
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(combined.toString('utf8'));
        } catch {
          throw new Error('Reassembled handoff v2 payload is not valid JSON');
        }
        const envelopeObj =
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null;
        if (!envelopeObj) {
          throw new Error('Reassembled handoff v2 payload must be a JSON object');
        }
        const normalizedEnvelope: unknown =
          'bundle' in envelopeObj
            ? {
                ...envelopeObj,
                ...(tx.targetProjectId && !envelopeObj['targetProjectId'] ? { targetProjectId: tx.targetProjectId } : {}),
              }
            : {
                bundle: envelopeObj,
                ...(tx.targetProjectId ? { targetProjectId: tx.targetProjectId } : {}),
              };
        return commitHandoffV2Envelope(normalizedEnvelope as HandoffEnvelopeV2, caller);
      },
    });
  };

  const handleHandoffUpload: DaemonHandoffV2Service['handleHandoffUpload'] = async (req, httpCtx, helpers) => {
    const { url, allowedCorsOrigin, withCors, isAllowedForRequest, classifyRequestTransport, evaluateHttpRouteStepUp } = helpers;
    if (req.method !== 'POST') {
      return withCors(
        new Response('Method Not Allowed', {
          status: 405,
          headers: { ...securityHeaders(), allow: 'POST, OPTIONS', 'cache-control': 'no-store' },
        }),
      );
    }
    const syncAuthRes = daemon.auth.resolveRequestAuth(req);
    const needsAsyncCfAuth = !syncAuthRes && !daemon.auth.hasExplicitBearerAuth(req.headers) && req.headers.has('cf-access-jwt-assertion');
    const authRes = needsAsyncCfAuth ? await daemon.auth.resolveRequestAuthAsync(req) : syncAuthRes;
    if (!authRes) {
      return withCors(Response.json({ ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 }));
    }
    if (!isAllowedForRequest(authRes.viaCookie)) {
      return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin' }, { status: 403 }));
    }
    const badRelayCode = daemon.auth.rejectInvalidPresentedRelayCode(req.headers);
    if (badRelayCode) return withCors(badRelayCode);

    try {
      assertCanReceiveHandoff(authRes.principal);
    } catch (err) {
      return withCors(
        Response.json(
          { ok: false, code: 'FORBIDDEN', message: err instanceof Error ? err.message : 'Forbidden' },
          { status: 403 },
        ),
      );
    }

    let liveAuth: ResolvedRequestAuth = authRes;
    const recheckAuthContinuity = async (): Promise<Response | null> => {
      if (req.signal.aborted) {
        return withCors(new Response('Client Closed Request', { status: 499 }));
      }
      if (daemon.live.daemonStopped || daemon.sink.isClosed()) {
        return withCors(new Response('Service Unavailable', { status: 503 }));
      }
      const rechecked = needsAsyncCfAuth ? await daemon.auth.resolveRequestAuthAsync(req) : daemon.auth.resolveRequestAuth(req);
      if (!daemon.auth.isSameAuthContinuity(liveAuth, rechecked)) {
        return withCors(Response.json({ ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 }));
      }
      const postBadRelay = daemon.auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
      if (postBadRelay) return withCors(postBadRelay);
      liveAuth = rechecked;
      try {
        assertCanReceiveHandoff(liveAuth.principal);
      } catch (err) {
        return withCors(
          Response.json(
            { ok: false, code: 'FORBIDDEN', message: err instanceof Error ? err.message : 'Forbidden' },
            { status: 403 },
          ),
        );
      }
      return null;
    };

    const reqTransport = classifyRequestTransport(liveAuth);
    const reqIsRelayed = isRelayedHttpRequest(req.headers, reqTransport);
    if (reqIsRelayed && relayStepUpVerifiedStorage.getStore() !== true) {
      const assertionHeader = req.headers.get(STEP_UP_ASSERTION_HEADER)
        ?? req.headers.get('x-goodvibes-step-up-assertion')
        ?? undefined;
      const stepUpBlock = await evaluateHttpRouteStepUp({
        principal: liveAuth.principal,
        bindingMethod: 'POST',
        bindingPath: url.pathname,
        assertionHeader,
        validatedOrigin: allowedCorsOrigin,
        boundPort: httpCtx.boundPort,
      });
      if (stepUpBlock) {
        return withCors(Response.json(stepUpBlock, { status: stepUpBlock.status }));
      }
      const postStepUpErr = await recheckAuthContinuity();
      if (postStepUpErr) return postStepUpErr;
    }

    let rawBytes: Buffer;
    try {
      rawBytes = await readBoundedRequestBytes(req, MAX_HANDOFF_V2_BYTES);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return withCors(
          Response.json(
            { ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Handoff upload exceeds 64 MiB hard cap' },
            { status: 413 },
          ),
        );
      }
      if (req.signal.aborted) {
        return withCors(new Response('Client Closed Request', { status: 499 }));
      }
      return withCors(
        Response.json(
          { ok: false, code: 'INVALID_BODY', message: 'Failed to read handoff upload body' },
          { status: 400 },
        ),
      );
    }
    const postBodyErr = await recheckAuthContinuity();
    if (postBodyErr) return postBodyErr;
    if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_HANDOFF_V2_BYTES) {
      return withCors(
        Response.json(
          { ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Handoff upload body is empty or exceeds 64 MiB hard cap' },
          { status: rawBytes.byteLength > MAX_HANDOFF_V2_BYTES ? 413 : 400 },
        ),
      );
    }

    try {
      assertPeerByteQuota(liveAuth.principal, rawBytes.byteLength, daemon.clockNow());
    } catch (err) {
      return withCors(
        Response.json(
          { ok: false, code: 'RATE_LIMITED', message: err instanceof Error ? err.message : 'Peer quota exceeded' },
          { status: 429 },
        ),
      );
    }

    const expectedSha = req.headers.get('x-handoff-sha256')?.trim().toLowerCase();
    if (expectedSha) {
      if (!SHA256_HEX_RE.test(expectedSha)) {
        return withCors(
          Response.json({ ok: false, code: 'INVALID_SHA256', message: 'Invalid X-Handoff-Sha256 header' }, { status: 400 }),
        );
      }
      const actualSha = sha256Hex(rawBytes);
      if (actualSha !== expectedSha) {
        return withCors(
          Response.json(
            { ok: false, code: 'SHA256_MISMATCH', message: `SHA-256 mismatch: expected ${expectedSha}, got ${actualSha}` },
            { status: 400 },
          ),
        );
      }
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBytes.toString('utf8'));
    } catch {
      return withCors(
        Response.json({ ok: false, code: 'INVALID_JSON', message: 'Handoff upload body must be valid JSON' }, { status: 400 }),
      );
    }
    const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
    if (!obj) {
      return withCors(
        Response.json({ ok: false, code: 'INVALID_PAYLOAD', message: 'Handoff upload body must be a JSON object' }, { status: 400 }),
      );
    }

    try {
      const normalized = 'bundle' in obj ? obj : { bundle: obj };
      const committed = await requestPrincipalStorage.run(liveAuth.principal, () =>
        commitHandoffV2Envelope(normalized as HandoffEnvelopeV2, liveAuth.principal),
      );
      return withCors(
        Response.json(committed, {
          status: 200,
          headers: { 'cache-control': 'no-store', ...securityHeaders() },
        }),
      );
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = isRestrictedDevicePrincipal(liveAuth.principal)
        ? redactExportText(
            rawMsg,
            getPrincipalRedactionContext(
              liveAuth.principal,
              buildDefaultExportRedactionContext({
                secretValues: daemon.secretValuesProvider(),
                profileValues: daemon.live.ownerProfileStore?.exportMaskValues() ?? [],
              }),
            ),
          )
        : redactLocalText(rawMsg, daemon.secretValuesProvider());
      return withCors(
        Response.json(
          { ok: false, code: 'HANDOFF_IMPORT_FAILED', message: safeMsg },
          { status: 400, headers: { 'cache-control': 'no-store', ...securityHeaders() } },
        ),
      );
    }
  };

  return {
    registerRpcs,
    exportBundleV2,
    sendChunkedHandoffV2,
    handleHandoffUpload,
  };
}
