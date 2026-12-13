import { createHash } from 'node:crypto';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafeWorkspaceDir, runContained } from '@goodvibes/sandbox';

export interface TriggerApprovedAction {
  readonly version: 1;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string | null;
}

export interface TriggerActionGrant {
  readonly id: string;
  readonly description: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string | undefined;
  readonly createdAt: number;
  readonly confirmedAt: number;
  readonly confirmedBy: string;
  readonly digest: string;
  readonly approvedAction: TriggerApprovedAction;
}

export interface RegisterGrantInput {
  readonly id: string;
  readonly description: string;
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly confirmedBy: string;
  readonly now?: number | undefined;
}

export type GrantVerification =
  | { readonly ok: true; readonly grant: TriggerActionGrant }
  | { readonly ok: false; readonly reason: string };

export interface GrantExecutionResult {
  readonly ok: boolean;
  readonly refused: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string | undefined;
}

const GRANT_REVISION_RE = /^grant-revision-v1:[0-9a-f]{32}$/;
const MAX_GRANT_ARGS = 128;
const MAX_ARG_BYTES = 8192;

export function validateGrantArgv(
  command: string,
  args?: readonly string[],
): { readonly command: string; readonly args: readonly string[] } {
  const cmd = command.trim();
  if (!cmd) {
    throw new Error('Action grant command cannot be empty');
  }
  if (/[\0\r\n]/.test(cmd)) {
    throw new Error('Action grant command cannot contain NUL or newline characters');
  }
  if (/[;&|`$<>()]/.test(cmd)) {
    throw new Error('Action grant command must be a direct executable name or path, never a shell expression');
  }
  const argList = args ?? [];
  if (!Array.isArray(argList) || argList.length > MAX_GRANT_ARGS) {
    throw new Error(`Action grant args must contain at most ${MAX_GRANT_ARGS} entries`);
  }
  const validated: string[] = [];
  for (const a of argList) {
    if (typeof a !== 'string' || a.includes('\0') || a.length > MAX_ARG_BYTES) {
      throw new Error('Invalid action grant argument');
    }
    validated.push(a);
  }
  return { command: cmd, args: Object.freeze(validated) };
}

function validApprovedAction(approval: unknown): approval is TriggerApprovedAction {
  if (!approval || typeof approval !== 'object' || Array.isArray(approval)) return false;
  const rec = approval as Record<string, unknown>;
  return Object.keys(rec).length === 4
    && rec.version === 1
    && typeof rec.command === 'string'
    && Array.isArray(rec.args)
    && rec.args.every((a) => typeof a === 'string')
    && (rec.cwd === null || typeof rec.cwd === 'string');
}

function sameAction(
  left: { readonly command: string; readonly args: readonly string[]; readonly cwd?: string | null | undefined },
  right: { readonly command: string; readonly args: readonly string[]; readonly cwd?: string | null | undefined },
): boolean {
  return left.command === right.command
    && (left.cwd ?? null) === (right.cwd ?? null)
    && left.args.length === right.args.length
    && left.args.every((arg, i) => arg === right.args[i]);
}

export function computeGrantDigest(id: string, action: TriggerApprovedAction): string {
  const canonical = JSON.stringify({
    v: 1,
    id,
    command: action.command,
    args: action.args,
    cwd: action.cwd,
  });
  const hex = createHash('sha256').update(canonical).digest('hex').slice(0, 32);
  return `grant-revision-v1:${hex}`;
}

export function createActionGrant(
  input: RegisterGrantInput,
  previous?: TriggerActionGrant,
): TriggerActionGrant {
  const id = input.id.trim();
  if (!id || !/^[a-zA-Z0-9._:-]{1,80}$/.test(id)) {
    throw new Error('Action grant id must be 1-80 safe identifier characters');
  }
  const { command, args } = validateGrantArgv(input.command, input.args);
  const confirmedBy = redactLocalText(input.confirmedBy.trim());
  if (!confirmedBy) {
    throw new Error('An action grant must record who confirmed it');
  }
  const description = redactLocalText(input.description.trim());
  if (!description) {
    throw new Error('An action grant must carry a description of what it does');
  }
  const safeCwd = input.cwd !== undefined && input.cwd.trim().length > 0
    ? assertSafeWorkspaceDir(input.cwd.trim())
    : undefined;
  const now = input.now ?? Date.now();
  const base = { command, args, ...(safeCwd !== undefined ? { cwd: safeCwd } : {}) };

  const retained = previous?.id === id
    && sameAction(base, previous)
    && verifyActionGrant(previous, previous.digest).ok
    ? previous
    : undefined;

  const approvedAction: TriggerApprovedAction = retained
    ? retained.approvedAction
    : Object.freeze({ version: 1 as const, command, args, cwd: safeCwd ?? null });
  const digest = computeGrantDigest(id, approvedAction);

  return Object.freeze({
    id,
    description,
    ...base,
    createdAt: retained?.createdAt ?? now,
    confirmedAt: now,
    confirmedBy,
    digest,
    approvedAction,
  });
}

export function verifyActionGrant(
  grant: TriggerActionGrant | undefined,
  pinnedDigest: string,
  pinnedAction?: TriggerApprovedAction,
): GrantVerification {
  if (!grant) {
    return { ok: false, reason: 'Action grant is not registered; refusing to fire' };
  }
  if (!GRANT_REVISION_RE.test(grant.digest)) {
    return { ok: false, reason: `Action grant "${grant.id}" has an invalid revision digest` };
  }
  if (!validApprovedAction(grant.approvedAction)) {
    return { ok: false, reason: `Action grant "${grant.id}" has a corrupted approval record` };
  }
  try {
    validateGrantArgv(grant.command, grant.args);
  } catch (err) {
    return { ok: false, reason: `Action grant "${grant.id}" failed argv validation: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!sameAction(grant, grant.approvedAction)) {
    return { ok: false, reason: `Action grant "${grant.id}" was mutated after confirmation; refusing to fire` };
  }
  const recomputed = computeGrantDigest(grant.id, grant.approvedAction);
  if (grant.digest !== recomputed) {
    return { ok: false, reason: `Action grant "${grant.id}" content digest mismatch (tampered on disk); refusing to fire` };
  }
  if (grant.digest !== pinnedDigest) {
    return { ok: false, reason: `Trigger pin does not match current revision of action grant "${grant.id}"` };
  }
  if (pinnedAction !== undefined) {
    if (!validApprovedAction(pinnedAction) || !sameAction(grant, pinnedAction)) {
      return { ok: false, reason: `Action grant "${grant.id}" no longer matches trigger's independently pinned action` };
    }
  }
  return { ok: true, grant };
}

export async function executeActionGrant(
  grant: TriggerActionGrant | undefined,
  pinnedDigest: string,
  options?: {
    readonly pinnedAction?: TriggerApprovedAction | undefined;
    readonly isNeverRun?: ((command: string, workspaceRoot?: string) => string | undefined) | undefined;
    readonly timeoutMs?: number | undefined;
    readonly defaultCwd?: string | undefined;
  },
): Promise<GrantExecutionResult> {
  const verified = verifyActionGrant(grant, pinnedDigest, options?.pinnedAction);
  if (!verified.ok) {
    return { ok: false, refused: true, exitCode: -1, stdout: '', stderr: '', error: verified.reason };
  }
  const g = verified.grant;
  const displayCmd = [g.command, ...g.args].join(' ');
  const blockedReason = options?.isNeverRun?.(displayCmd, g.cwd ?? options.defaultCwd);
  if (blockedReason) {
    return { ok: false, refused: true, exitCode: -1, stdout: '', stderr: '', error: `Blocked by never-run policy: ${blockedReason}` };
  }
  let cwd = g.cwd ?? options?.defaultCwd ?? process.cwd();
  try {
    cwd = assertSafeWorkspaceDir(cwd);
  } catch (err) {
    return { ok: false, refused: true, exitCode: -1, stdout: '', stderr: '', error: err instanceof Error ? err.message : String(err) };
  }
  const res = await runContained([g.command, ...g.args], {
    cwd,
    timeoutMs: Math.max(1_000, Math.min(options?.timeoutMs ?? 30_000, 120_000)),
  });
  return {
    ok: res.exitCode === 0 && !res.timedOut,
    refused: false,
    exitCode: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
    ...(res.timedOut ? { error: 'Action grant timed out' } : {}),
  };
}
