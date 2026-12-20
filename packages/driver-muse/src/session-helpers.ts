import {
  redactLocalText,
  sanitizeMcpServers,
  type DriverMcpServerSpec,
  type DriverModelInfo,
} from '@goodvibes/driver-core';

const MAX_MUSE_ERROR_CHARS = 512;

export const DEFAULT_MUSE_MODELS: readonly DriverModelInfo[] = [
  { id: 'meta/llama-4-maverick', displayName: 'Llama 4 Maverick', providerId: 'meta' },
  { id: 'meta/llama-4-scout', displayName: 'Llama 4 Scout', providerId: 'meta' },
];

export function sanitizeMuseErrorText(raw: unknown): string {
  const str = raw instanceof Error ? raw.message : String(raw ?? '');
  const redacted = redactLocalText(str).trim();
  return redacted.length <= MAX_MUSE_ERROR_CHARS ? redacted : `${redacted.slice(0, MAX_MUSE_ERROR_CHARS - 3)}...`;
}

export function getEnvCaseInsensitive(
  env: Readonly<Record<string, string | undefined>> | undefined,
  key: string,
): string | undefined {
  if (!env) return undefined;
  const direct = Object.hasOwn(env, key) ? env[key] : undefined;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const target = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === target && typeof v === 'string' && v.trim()) {
      return v.trim();
    }
  }
  return undefined;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function buildMuseServeArgs(
  bin: string,
  isReadOnlySession: boolean,
  extraWorkspaceRoots: readonly string[],
): string[] {
  const args = isReadOnlySession
    ? [bin, 'serve', '--trust-workspace', '--disable-shell', '--disable-write']
    : [bin, 'serve', '--trust-workspace'];
  for (const root of extraWorkspaceRoots) {
    const cleaned = root.trim();
    if (!cleaned) continue;
    if (cleaned.startsWith('-')) {
      throw new Error(`Invalid Muse additionalWorkspaceRoot "${root}": value must not start with "-"`);
    }
    args.push('--add-dir', cleaned);
  }
  return args;
}

export function extractMuseApprovalId(params: Record<string, unknown>): string | undefined {
  const direct = params['approvalId'];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const curReqObj = asRecord(params['currentRequirementId']);
  if (typeof curReqObj?.['approvalId'] === 'string' && curReqObj['approvalId'].trim()) {
    return curReqObj['approvalId'].trim();
  }
  const curReqStr = params['currentRequirementId'];
  if (typeof curReqStr === 'string' && curReqStr.trim()) return curReqStr.trim();
  const reqObj = asRecord(params['requirementId']);
  if (typeof reqObj?.['approvalId'] === 'string' && reqObj['approvalId'].trim()) {
    return reqObj['approvalId'].trim();
  }
  const reqStr = params['requirementId'];
  if (typeof reqStr === 'string' && reqStr.trim()) return reqStr.trim();
  return undefined;
}

export function buildMuseMcpServersConfig(
  mcpServers: readonly DriverMcpServerSpec[] | undefined,
): Record<string, Record<string, unknown>> | undefined {
  const sanitized = sanitizeMcpServers(mcpServers);
  if (sanitized.length === 0) return undefined;
  const out = Object.create(null) as Record<string, Record<string, unknown>>;
  for (const spec of sanitized) {
    if (spec.url) {
      out[spec.id] = {
        transport: 'streamableHttp',
        mode: 'optional',
        url: spec.url,
        ...(spec.headers && Object.keys(spec.headers).length > 0 ? { headers: spec.headers } : {}),
      };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function isMuseMethodUnsupportedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /method not found|-32601|not supported|unsupported|not implemented|unknown method/i.test(msg);
}

/**
 * Capability-negotiated Muse rollback:
 * tries `session/rollback` then `turn/rollback`, returning `true` if the server
 * accepted the rewind, or `false` cleanly if the server does not implement rollback
 * or explicitly returns `{ ok: false }`.
 */
export async function executeMuseRollback(input: {
  readonly sessionId: string;
  readonly turns: number;
  readonly request: (method: string, params: unknown, timeoutMs?: number) => Promise<unknown>;
  readonly isDisconnected: () => boolean;
}): Promise<boolean> {
  const params = { sessionId: input.sessionId, turns: input.turns, numTurns: input.turns };
  for (const method of ['session/rollback', 'turn/rollback'] as const) {
    try {
      const raw = await input.request(method, params, 5_000);
      const rec = asRecord(raw);
      if (rec && rec['ok'] === false) {
        return false;
      }
      return true;
    } catch (err) {
      if (input.isDisconnected()) throw err;
      if (isMuseMethodUnsupportedError(err)) {
        continue;
      }
      throw err;
    }
  }
  return false;
}
