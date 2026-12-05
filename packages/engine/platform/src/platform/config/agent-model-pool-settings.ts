/**
 * Owner-configured subagent model pool (`agents.modelPool`).
 *
 * Lets the owner approve a curated cross-provider set of subagent models and
 * allowed reasoning effort levels. When enabled, the orchestrator and contract
 * route planner may choose any model + effort from this pool (assisted by
 * ZeroEval benchmarks and pricing), and the host rejects requests outside it.
 */

export interface AgentModelPoolEntry {
  readonly provider: string;
  readonly model: string;
  /** Optional allowlist of reasoning effort levels (e.g. ['low', 'medium', 'high']). */
  readonly allowedEfforts?: readonly string[] | undefined;
  /** Default reasoning effort when the orchestrator omits one. */
  readonly defaultEffort?: string | undefined;
  /** Optional hint for the orchestrator (e.g. 'fast-triage', 'deep-coding', 'verification'). */
  readonly role?: string | undefined;
  /** Optional owner budget guardrail in USD per 1M input tokens. */
  readonly maxCostUsdPerMTok?: number | undefined;
  /** Optional owner budget guardrail in USD per 1M output tokens. */
  readonly maxOutputCostUsdPerMTok?: number | undefined;
}

export interface AgentModelPoolSettings {
  readonly enabled: boolean;
  readonly entries: readonly AgentModelPoolEntry[];
  /** Optional pool-wide budget guardrail in USD per 1M input tokens (entries may set a tighter cap). */
  readonly maxCostUsdPerMTok?: number | undefined;
  /** Optional pool-wide budget guardrail in USD per 1M output tokens (entries may set a tighter cap). */
  readonly maxOutputCostUsdPerMTok?: number | undefined;
}

export const DEFAULT_AGENT_MODEL_POOL_SETTINGS: AgentModelPoolSettings = Object.freeze({
  enabled: false,
  entries: Object.freeze([]),
});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const VALID_EFFORT_TOKEN = /^[a-z0-9_-]{1,24}$/i;

export function validAgentModelPoolEntry(value: unknown): value is AgentModelPoolEntry {
  if (!isPlainRecord(value)) return false;
  const provider = value['provider'];
  const model = value['model'];
  if (typeof provider !== 'string' || provider.trim().length === 0) return false;
  if (typeof model !== 'string' || model.trim().length === 0) return false;
  if (value['allowedEfforts'] !== undefined) {
    if (!Array.isArray(value['allowedEfforts'])) return false;
    if (!value['allowedEfforts'].every((item) => typeof item === 'string' && VALID_EFFORT_TOKEN.test(item.trim()))) {
      return false;
    }
  }
  if (value['defaultEffort'] !== undefined) {
    if (typeof value['defaultEffort'] !== 'string' || !VALID_EFFORT_TOKEN.test(value['defaultEffort'].trim())) {
      return false;
    }
  }
  if (value['role'] !== undefined && typeof value['role'] !== 'string') return false;
  if (value['maxCostUsdPerMTok'] !== undefined) {
    const cost = value['maxCostUsdPerMTok'];
    if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) return false;
  }
  if (value['maxOutputCostUsdPerMTok'] !== undefined) {
    const outputCost = value['maxOutputCostUsdPerMTok'];
    if (typeof outputCost !== 'number' || !Number.isFinite(outputCost) || outputCost < 0) return false;
  }
  return true;
}

export function validAgentModelPoolSettings(value: unknown): value is AgentModelPoolSettings {
  if (!isPlainRecord(value)) return false;
  if (typeof value['enabled'] !== 'boolean') return false;
  if (!Array.isArray(value['entries'])) return false;
  if (value['entries'].length > 64) return false;
  if (value['maxCostUsdPerMTok'] !== undefined) {
    const cost = value['maxCostUsdPerMTok'];
    if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) return false;
  }
  if (value['maxOutputCostUsdPerMTok'] !== undefined) {
    const outputCost = value['maxOutputCostUsdPerMTok'];
    if (typeof outputCost !== 'number' || !Number.isFinite(outputCost) || outputCost < 0) return false;
  }
  return value['entries'].every(validAgentModelPoolEntry);
}

export function captureAgentModelPoolSettings(raw: unknown): AgentModelPoolSettings {
  if (!validAgentModelPoolSettings(raw)) return DEFAULT_AGENT_MODEL_POOL_SETTINGS;
  return {
    enabled: raw.enabled,
    ...(raw.maxCostUsdPerMTok !== undefined ? { maxCostUsdPerMTok: raw.maxCostUsdPerMTok } : {}),
    ...(raw.maxOutputCostUsdPerMTok !== undefined ? { maxOutputCostUsdPerMTok: raw.maxOutputCostUsdPerMTok } : {}),
    entries: raw.entries.map((entry) => ({
      provider: entry.provider.trim(),
      model: entry.model.trim(),
      ...(entry.allowedEfforts ? { allowedEfforts: entry.allowedEfforts.map((e) => e.trim()) } : {}),
      ...(entry.defaultEffort ? { defaultEffort: entry.defaultEffort.trim() } : {}),
      ...(entry.role !== undefined ? { role: entry.role.trim() } : {}),
      ...(entry.maxCostUsdPerMTok !== undefined ? { maxCostUsdPerMTok: entry.maxCostUsdPerMTok } : {}),
      ...(entry.maxOutputCostUsdPerMTok !== undefined ? { maxOutputCostUsdPerMTok: entry.maxOutputCostUsdPerMTok } : {}),
    })),
  };
}
