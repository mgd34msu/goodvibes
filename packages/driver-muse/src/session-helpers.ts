import { firstChars } from '@goodvibes/contracts';
import {
  sanitizeMcpServers,
  type DriverMcpServerSpec,
  type DriverTurnUsage,
} from '@goodvibes/driver-core';

const MAX_MUSE_ERROR_CHARS = 512;

export function sanitizeMuseErrorText(raw: unknown): string {
  const str = (raw instanceof Error ? raw.message : String(raw ?? '')).trim();
  return str.length <= MAX_MUSE_ERROR_CHARS ? str : `${firstChars(str, MAX_MUSE_ERROR_CHARS - 3)}...`;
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

export const museTokens = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);

export const museCachedTokens = (usage: Record<string, unknown>): number | undefined =>
  museTokens(usage['cacheReadTokens']) ?? museTokens(usage['cachedTokens']);

/** `total` and what one more model request used, as a `session/tokenUsage` message says it. */
export function addMuseRequestUsage(
  total: DriverTurnUsage | undefined,
  params: Record<string, unknown>,
): { readonly inputTokens: number; readonly outputTokens: number; readonly cacheReadTokens?: number } {
  const usage = asRecord(params['usage']) ?? params;
  const cached = museCachedTokens(usage);
  const cacheReadTokens = cached === undefined ? total?.cacheReadTokens : (total?.cacheReadTokens ?? 0) + cached;
  return {
    inputTokens: (total?.inputTokens ?? 0) + (museTokens(params['promptTokens']) ?? museTokens(usage['inputTokens']) ?? 0),
    outputTokens: (total?.outputTokens ?? 0) + (museTokens(usage['outputTokens']) ?? 0),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
  };
}

export function buildMuseServeArgs(
  bin: string,
  isReadOnlySession: boolean,
  extraWorkspaceRoots: readonly string[],
  fullAccess = false,
): string[] {
  const args = isReadOnlySession
    ? [bin, 'serve', '--trust-workspace', '--disable-shell', '--disable-write']
    : [bin, 'serve', '--trust-workspace', ...(fullAccess ? ['--disable-sandbox'] : [])];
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
