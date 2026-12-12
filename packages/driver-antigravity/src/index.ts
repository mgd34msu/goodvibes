import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DriverStatusRecord } from '@goodvibes/contracts';
import { AcpAgentDriver, type AcpSpawnFn } from '@goodvibes/driver-acp';
import {
  assertDriverModelCompatible,
  sanitizeSubscriptionCliEnv,
  type AgentDriver,
  type DriverSession,
  type DriverSessionOptions,
  type DriverUsageLimits,
  type DriverUsageWindow,
} from '@goodvibes/driver-core';

export const ANTIGRAVITY_TESTING_NOTE =
  'Antigravity (agy) is implemented behind AgentDriver, but live/E2E testing is paused until Google further clarifies its Terms of Service and Acceptable Use Policy.';

export const MIN_ANTIGRAVITY_ACP_VERSION = [1, 5, 1] as const;

/** Parse an Antigravity CLI semver tuple `[major, minor, patch]` without executing any binary. */
export function parseAntigravityCliVersion(raw: string): readonly [number, number, number] | null {
  const m = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(raw);
  if (!m?.[1] || !m[2] || !m[3]) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])] as const;
}

export function isAntigravityVersionSupported(ver: readonly [number, number, number] | null): boolean {
  if (!ver) return false;
  const [maj, min, pat] = ver;
  const [reqMaj, reqMin, reqPat] = MIN_ANTIGRAVITY_ACP_VERSION;
  if (maj !== reqMaj) return maj > reqMaj;
  if (min !== reqMin) return min > reqMin;
  return pat >= reqPat;
}

/** Allow only Gemini models through Antigravity, rejecting Orchestrator or non-Gemini model IDs. */
export function isAntigravityGeminiModel(modelId: string): boolean {
  const m = modelId.trim().toLowerCase();
  if (!m || m.includes('orchestrator')) return false;
  return m.startsWith('google/gemini') || m.startsWith('gemini');
}

function assertAntigravityGeminiModel(model?: string): void {
  if (!model) return;
  assertDriverModelCompatible('antigravity', model);
  if (!isAntigravityGeminiModel(model)) {
    throw new Error(`Model "${model}" is not a supported Gemini model for Antigravity (orchestrator and non-Gemini models are rejected)`);
  }
}

/** Pure host-env sanitizer for Antigravity ACP spawns (never strips HOME; strips ambient API/proxy/nested vars). */
export function sanitizeAntigravityHostEnvironment(
  baseEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return sanitizeSubscriptionCliEnv(baseEnv, ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_GENAI_USE_VERTEXAI']);
}

export interface AntigravityProfilePaths {
  readonly profileDir: string;
  readonly appDataDir: string;
}

export function resolveAntigravityProfilePaths(
  profileId = 'default',
  baseHome = process.env['GOODVIBES_HOME'] ?? join(homedir(), '.goodvibes', 'next'),
): AntigravityProfilePaths {
  const cleaned = profileId.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+/, '');
  const safeId = cleaned.length > 0 ? cleaned : 'default';
  const profileDir = join(baseHome, 'profiles', 'antigravity', safeId);
  return {
    profileDir,
    appDataDir: join(profileDir, 'app-data'),
  };
}

export function buildAntigravityAcpArgs(paths: AntigravityProfilePaths): readonly string[] {
  return ['acp', '--app-data-dir', paths.appDataDir];
}

export function parseAntigravityUsageJson(raw: string): DriverUsageLimits {
  try {
    const parsed = JSON.parse(raw) as {
      groups?: Array<{
        id?: string;
        label?: string;
        windows?: Array<{
          window?: string;
          label?: string;
          usedPct?: number;
          usedPercent?: number;
          remainingPct?: number;
          resetsAt?: string;
        }>;
      }>;
    };
    const windows: DriverUsageWindow[] = [];
    for (const group of parsed.groups ?? []) {
      for (const w of group.windows ?? []) {
        const used = typeof w.usedPct === 'number'
          ? w.usedPct
          : typeof w.usedPercent === 'number'
            ? w.usedPercent
            : typeof w.remainingPct === 'number'
              ? Math.max(0, Math.min(100, 100 - w.remainingPct))
              : 0;
        windows.push({
          label: w.label ?? w.window ?? group.label ?? 'quota',
          usedPct: Math.round(used),
          resetsAt: w.resetsAt,
        });
      }
    }
    return {
      driverId: 'antigravity',
      available: windows.length > 0,
      summary: windows.length > 0 ? windows.map((w) => `${w.label}: ${w.usedPct}%`).join(' · ') : 'No quota windows reported',
      windows,
    };
  } catch {
    return {
      driverId: 'antigravity',
      available: false,
      summary: 'Could not parse Antigravity usage output',
      windows: [],
    };
  }
}

export function parseGeminiThoughtLevels(
  configOptions: ReadonlyArray<{ readonly id?: string; readonly options?: ReadonlyArray<{ readonly value?: string }> }>,
): readonly string[] {
  const opt = configOptions.find((c) => c.id === 'thought_level');
  if (!opt?.options) return [];
  return opt.options.map((o) => o.value).filter((v): v is string => typeof v === 'string' && v.length > 0);
}

export interface AntigravityDriverOptions {
  readonly binaryPath?: string | undefined;
  readonly profileId?: string | undefined;
  readonly baseHome?: string | undefined;
  readonly spawnImpl?: AcpSpawnFn | undefined;
  /** Injectable usage JSON probe for unit testing without spawning real `agy`. */
  readonly usageJsonProvider?: (() => Promise<string>) | undefined;
}

/**
 * Antigravity (`agy acp`) AgentDriver built on `@goodvibes/driver-acp`.
 *
 * IMPORTANT: Unit-tested ONLY against local stubs/fixtures. Never execute
 * live or E2E runs against `agy` until Google clarifies its ToS/AUP.
 */
export class AntigravityAgentDriver implements AgentDriver {
  readonly id = 'antigravity' as const;
  readonly displayName = 'Antigravity (agy)';
  readonly e2eTestingPaused = true;
  readonly testingNote = ANTIGRAVITY_TESTING_NOTE;
  readonly capabilities = {
    streaming: true,
    tools: true,
    steer: false,
    rollback: false,
    usageProbe: true,
  } as const;

  private readonly acp: AcpAgentDriver;
  private readonly paths: AntigravityProfilePaths;
  private readonly usageJsonProvider?: (() => Promise<string>) | undefined;
  private readonly hasStubSpawn: boolean;

  constructor(options: AntigravityDriverOptions = {}) {
    this.paths = resolveAntigravityProfilePaths(options.profileId, options.baseHome);
    this.usageJsonProvider = options.usageJsonProvider;
    this.hasStubSpawn = Boolean(options.spawnImpl);
    const bin = options.binaryPath ?? 'agy';
    this.acp = new AcpAgentDriver({
      id: 'antigravity',
      displayName: this.displayName,
      command: [bin, ...buildAntigravityAcpArgs(this.paths)],
      spawnImpl: options.spawnImpl,
      e2eTestingPaused: true,
      testingNote: ANTIGRAVITY_TESTING_NOTE,
      beforeStart: (sessionOpts) => {
        assertAntigravityGeminiModel(sessionOpts.model);
        mkdirSync(this.paths.appDataDir, { recursive: true, mode: 0o700 });
      },
    });
  }

  async probeStatus(): Promise<DriverStatusRecord> {
    const status = await this.acp.probeStatus();
    return {
      ...status,
      e2eTestingPaused: true,
      testingNote: ANTIGRAVITY_TESTING_NOTE,
      models: ['google/gemini-2.5-pro', 'google/gemini-2.5-flash'],
      capabilities: this.capabilities,
    };
  }

  async probeUsage(): Promise<DriverUsageLimits> {
    if (!this.usageJsonProvider) {
      return {
        driverId: 'antigravity',
        available: false,
        summary: ANTIGRAVITY_TESTING_NOTE,
        windows: [],
      };
    }
    const raw = await this.usageJsonProvider();
    return parseAntigravityUsageJson(raw);
  }

  async startSession(options: DriverSessionOptions): Promise<DriverSession> {
    if (!this.hasStubSpawn) {
      throw new Error(ANTIGRAVITY_TESTING_NOTE);
    }
    assertAntigravityGeminiModel(options.model);
    const inner = await this.acp.startSession(options);
    return {
      ...inner,
      setModel: async (model: string) => {
        assertAntigravityGeminiModel(model);
        await inner.setModel?.(model);
      },
    };
  }
}
