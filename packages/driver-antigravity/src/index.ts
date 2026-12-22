import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DriverStatusRecord } from '@goodvibes/contracts';
import { AcpAgentDriver, type AcpDriverOptions, type AcpSpawnFn } from '@goodvibes/driver-acp';
import {
  assertDriverModelCompatible,
  resolveIsolatedHarnessProfileDir,
  sanitizeSubscriptionCliEnv,
  type AgentDriver,
  type DriverSession,
  type DriverSessionOptions,
  type DriverUsageLimits,
  type DriverUsageWindow,
} from '@goodvibes/driver-core';

export const ANTIGRAVITY_TESTING_NOTE =
  'Antigravity (agy) runtime is enabled; automated unit tests remain isolated behind local spawnImpl stubs.';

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

/** Normalize an Antigravity model ID by stripping known provider prefixes (`google-gemini`, `google-ai`, `google`, `gemini`, `antigravity`). */
export function normalizeAntigravityModelSlug(modelId: string): string | undefined {
  const trimmed = modelId.trim();
  if (!trimmed || trimmed.toLowerCase() === 'default') return undefined;
  const stripped = trimmed.replace(/^(?:google-gemini|google-ai|google|gemini|antigravity)[/:]/i, '').trim();
  if (!stripped || stripped.toLowerCase() === 'default') return undefined;
  return stripped;
}

/** Allow only Gemini models through Antigravity, rejecting Orchestrator or non-Gemini model IDs. */
export function isAntigravityGeminiModel(modelId: string): boolean {
  const slug = normalizeAntigravityModelSlug(modelId);
  if (!slug || /[:/]/.test(slug)) return false;
  const lower = slug.toLowerCase();
  if (/(?:orchestrator|claude|sonnet|opus|haiku|gpt|codex)/.test(lower)) return false;
  return /^gemini(?:[-._\s]|$)/.test(lower);
}

function isAntigravityDefaultModelAlias(raw: string): boolean {
  const lower = raw.trim().toLowerCase();
  return lower === 'default' || /^(?:google-gemini|google-ai|google|gemini|antigravity)[/:]default$/.test(lower);
}

function assertAndNormalizeAntigravityModel(model?: string): string | undefined {
  if (!model) return undefined;
  const trimmed = model.trim();
  if (!trimmed || isAntigravityDefaultModelAlias(trimmed)) return undefined;
  const normalized = normalizeAntigravityModelSlug(trimmed);
  if (!normalized || !isAntigravityGeminiModel(trimmed)) {
    assertDriverModelCompatible('antigravity', trimmed);
    throw new Error(`Model "${model}" is not a supported Gemini model for Antigravity (orchestrator and non-Gemini models are rejected)`);
  }
  assertDriverModelCompatible('antigravity', normalized);
  return normalized;
}

export const FORBIDDEN_ANTIGRAVITY_ENV_VARS: readonly string[] = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_GEMINI_BASE_URL',
  'GEMINI_BASE_URL',
  'GOOGLE_VERTEX_BASE_URL',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_PROJECT_ID',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GCLOUD_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
  'AGY_ACP_CCPA_PROJECT',
  'AGY_ACP_ENABLE_OAUTH',
  'AGY_ACP_FORCE_FILE_STORAGE',
  'GEMINI_HOME',
  'BROWSER',
  'CHROME_CRASHPAD_PIPE_NAME',
];

const LINUX_CA_BUNDLE_CANDIDATES = [
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt',
  '/etc/ssl/ca-bundle.pem',
];

function hasEnvKeyCaseInsensitive(env: Readonly<Record<string, string | undefined>>, keys: readonly string[]): boolean {
  const lowerSet = new Set(keys.map((k) => k.toLowerCase()));
  for (const [k, v] of Object.entries(env)) {
    if (lowerSet.has(k.toLowerCase()) && typeof v === 'string' && v.trim().length > 0) {
      return true;
    }
  }
  return false;
}

/** Pure host-env sanitizer for Antigravity ACP spawns (never strips HOME; strips ambient API/proxy/GCP/nested vars). */
export function sanitizeAntigravityHostEnvironment(
  baseEnv: Readonly<Record<string, string | undefined>>,
  extraOverrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const sanitized = sanitizeSubscriptionCliEnv(
    baseEnv,
    FORBIDDEN_ANTIGRAVITY_ENV_VARS,
    extraOverrides ?? {},
  );
  const internalOverrides: Record<string, string> = {
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    AGY_CLI_HIDE_ACCOUNT_INFO: 'true',
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    PYTHONUNBUFFERED: '1',
  };
  const hasCustomCaEnv = hasEnvKeyCaseInsensitive(sanitized, ['SSL_CERT_FILE', 'SSL_CERT_DIR', 'NIX_SSL_CERT_FILE']);
  // Strip non-canonical case variants of SSL_CERT_FILE (e.g. `ssl_cert_file`) so they can never
  // shadow canonical `SSL_CERT_FILE` through case-insensitive dangerous-env allowlisting.
  for (const existing of Object.keys(sanitized)) {
    if (existing !== 'SSL_CERT_FILE' && existing.toUpperCase() === 'SSL_CERT_FILE') {
      delete sanitized[existing];
    }
  }
  if (process.platform === 'linux' && !hasCustomCaEnv) {
    const caBundle = LINUX_CA_BUNDLE_CANDIDATES.find((p) => existsSync(p));
    if (caBundle) internalOverrides['SSL_CERT_FILE'] = caBundle;
  }
  for (const [k, v] of Object.entries(internalOverrides)) {
    const ku = k.toUpperCase();
    for (const existing of Object.keys(sanitized)) {
      if (existing.toUpperCase() === ku) delete sanitized[existing];
    }
    sanitized[k] = v;
  }
  return sanitized;
}

export interface AntigravityProfilePaths {
  readonly profileDir: string;
  readonly appDataDir: string;
  readonly geminiDir: string;
}

export function resolveAntigravityProfilePaths(
  profileId = 'default',
  baseHome = process.env['GOODVIBES_HOME'] ?? join(homedir(), '.goodvibes', 'v4'),
): AntigravityProfilePaths {
  const normalized = profileId.trim() || 'default';
  const safeId = normalized === 'default'
    ? 'default'
    : `p-${createHash('sha256').update(normalized).digest('hex').slice(0, 16)}`;
  // Place Antigravity profile state outside ~/.goodvibes when baseHome resolves inside a GoodVibes
  // product home so OS sandboxes (bwrap/Seatbelt) can RW-bind only this profile dir without touching ~/.goodvibes.
  const profileDir = resolveIsolatedHarnessProfileDir('antigravity', baseHome, safeId);
  return {
    profileDir,
    appDataDir: join(profileDir, 'app-data'),
    geminiDir: join(profileDir, 'gemini'),
  };
}

export function buildAntigravityAcpArgs(paths: AntigravityProfilePaths): readonly string[] {
  return ['acp', '--app-data-dir', paths.appDataDir, '--gemini-dir', paths.geminiDir];
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function firstString(...values: readonly unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return undefined;
}

export function parseAntigravityUsageJson(raw: string): DriverUsageLimits {
  try {
    const parsed = asRecord(JSON.parse(raw));
    if (!parsed) {
      return {
        driverId: 'antigravity',
        available: false,
        summary: 'Could not parse Antigravity usage output',
        windows: [],
      };
    }
    const cmdRec = asRecord(parsed['command']);
    const cmdDataRec = asRecord(cmdRec?.['data']);
    const dataRec = asRecord(parsed['data']);
    const rawGroups = cmdDataRec?.['groups'] ?? cmdRec?.['groups'] ?? dataRec?.['groups'] ?? parsed['groups'];
    const groups = Array.isArray(rawGroups) ? rawGroups : [];
    const rawQuotas = cmdDataRec?.['quotas'] ?? cmdRec?.['quotas'] ?? dataRec?.['quotas'] ?? parsed['quotas'];
    const quotas = Array.isArray(rawQuotas) ? rawQuotas : [];
    const toUsedPct = (w: Record<string, unknown>): number | null => {
      if (typeof w['usedPct'] === 'number' && Number.isFinite(w['usedPct'])) return Math.max(0, Math.min(100, w['usedPct']));
      if (typeof w['usedPercent'] === 'number' && Number.isFinite(w['usedPercent'])) return Math.max(0, Math.min(100, w['usedPercent']));
      if (typeof w['remainingPct'] === 'number' && Number.isFinite(w['remainingPct'])) return Math.max(0, Math.min(100, 100 - w['remainingPct']));
      const remFrac = typeof w['remaining_fraction'] === 'number' && Number.isFinite(w['remaining_fraction'])
        ? w['remaining_fraction']
        : typeof w['remainingFraction'] === 'number' && Number.isFinite(w['remainingFraction'])
          ? w['remainingFraction']
          : undefined;
      if (remFrac !== undefined) return Math.max(0, Math.min(100, (1 - remFrac) * 100));
      return null;
    };
    const windows: DriverUsageWindow[] = [];
    for (const rawGroup of groups) {
      const group = asRecord(rawGroup);
      if (!group) continue;
      const groupWindows = Array.isArray(group['windows']) ? group['windows'] : [];
      const groupBuckets = Array.isArray(group['buckets']) ? group['buckets'] : [];
      const items = [...groupWindows, ...groupBuckets];
      for (const rawItem of items) {
        const w = asRecord(rawItem);
        if (!w) continue;
        const usedPct = toUsedPct(w);
        if (usedPct === null) continue;
        const resetsAt = firstString(w['resetsAt'], w['reset_time'], w['resetTime']);
        windows.push({
          label: firstString(w['label'], w['name'], w['window'], group['label'], group['name']) ?? 'quota',
          usedPct: Math.round(usedPct),
          ...(resetsAt ? { resetsAt } : {}),
        });
      }
    }
    for (const rawQ of quotas) {
      const q = asRecord(rawQ);
      if (!q) continue;
      const usedPct = toUsedPct(q);
      if (usedPct === null) continue;
      const resetsAt = firstString(q['resetsAt'], q['reset_time'], q['resetTime']);
      windows.push({
        label: firstString(q['label'], q['name'], q['model'], q['window']) ?? 'quota',
        usedPct: Math.round(usedPct),
        ...(resetsAt ? { resetsAt } : {}),
      });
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
  readonly sandboxPolicy?: AcpDriverOptions['sandboxPolicy'];
  /** Enforce fail-closed OS containment (`boundary: 'required'` and upgrading `'host'` -> `'contain'`). */
  readonly requireOsContainment?: AcpDriverOptions['requireOsContainment'];
  readonly spawnContainedImpl?: AcpDriverOptions['spawnContainedImpl'];
  readonly onContainmentFallback?: AcpDriverOptions['onContainmentFallback'];
  readonly spawnImpl?: AcpSpawnFn | undefined;
  /** Injectable usage JSON probe for unit testing without spawning real `agy`. */
  readonly usageJsonProvider?: (() => Promise<string>) | undefined;
}

/**
 * Antigravity (`agy acp`) AgentDriver built on `@goodvibes/driver-acp`.
 *
 * Automated tests remain isolated behind local `spawnImpl` stubs (`architecture:check`).
 */
export class AntigravityAgentDriver implements AgentDriver {
  readonly id = 'antigravity' as const;
  readonly displayName = 'Antigravity (agy)';
  readonly e2eTestingPaused = false;
  readonly testingNote = ANTIGRAVITY_TESTING_NOTE;
  readonly capabilities = {
    streaming: true,
    tools: true,
    steer: true,
    rollback: true,
    usageProbe: true,
  } as const;

  private readonly driverOptions: AntigravityDriverOptions;
  private readonly acp: AcpAgentDriver;
  private readonly usageJsonProvider?: (() => Promise<string>) | undefined;

  constructor(options: AntigravityDriverOptions = {}) {
    this.driverOptions = options;
    this.usageJsonProvider = options.usageJsonProvider;
    const defaultPaths = resolveAntigravityProfilePaths(options.profileId, options.baseHome);
    this.acp = this.createAcpDriverForPaths(defaultPaths);
  }

  private createAcpDriverForPaths(paths: AntigravityProfilePaths): AcpAgentDriver {
    const bin = this.driverOptions.binaryPath ?? 'agy';
    return new AcpAgentDriver({
      id: 'antigravity',
      displayName: this.displayName,
      command: [bin, ...buildAntigravityAcpArgs(paths)],
      buildEnv: (hostEnv, partyEnv) => sanitizeAntigravityHostEnvironment(hostEnv, partyEnv),
      extraStripEnv: FORBIDDEN_ANTIGRAVITY_ENV_VARS,
      extraRwBinds: [paths.appDataDir, paths.geminiDir],
      allowDangerousEnvKeys: ['SSL_CERT_FILE'],
      sandboxPolicy: this.driverOptions.sandboxPolicy,
      requireOsContainment: this.driverOptions.requireOsContainment,
      spawnContainedImpl: this.driverOptions.spawnContainedImpl,
      onContainmentFallback: this.driverOptions.onContainmentFallback,
      spawnImpl: this.driverOptions.spawnImpl,
      e2eTestingPaused: false,
      testingNote: ANTIGRAVITY_TESTING_NOTE,
      beforeStart: (sessionOpts) => {
        assertAndNormalizeAntigravityModel(sessionOpts.model);
        mkdirSync(paths.profileDir, { recursive: true, mode: 0o700 });
        mkdirSync(paths.appDataDir, { recursive: true, mode: 0o700 });
        mkdirSync(paths.geminiDir, { recursive: true, mode: 0o700 });
        try { chmodSync(paths.profileDir, 0o700); } catch { /* ignore */ }
        try { chmodSync(paths.appDataDir, 0o700); } catch { /* ignore */ }
        try { chmodSync(paths.geminiDir, 0o700); } catch { /* ignore */ }
      },
    });
  }

  async probeStatus(): Promise<DriverStatusRecord> {
    const status = await this.acp.probeStatus();
    const parsedVersion = status.version ? parseAntigravityCliVersion(status.version) : null;
    const unsupportedVersion = Boolean(status.installed && parsedVersion && !isAntigravityVersionSupported(parsedVersion));
    const minVerLabel = MIN_ANTIGRAVITY_ACP_VERSION.join('.');
    return {
      ...status,
      ...(unsupportedVersion ? { installed: false, authenticated: false } : {}),
      e2eTestingPaused: false,
      testingNote: unsupportedVersion
        ? `Antigravity CLI version ${status.version} is below minimum supported ${minVerLabel}; upgrade agy to >= ${minVerLabel}.`
        : ANTIGRAVITY_TESTING_NOTE,
      models: ['google/gemini-2.5-pro', 'google/gemini-2.5-flash'],
      capabilities: this.capabilities,
    };
  }

  async probeUsage(): Promise<DriverUsageLimits> {
    if (this.usageJsonProvider) {
      const raw = await this.usageJsonProvider();
      return parseAntigravityUsageJson(raw);
    }
    return this.acp.probeUsage();
  }

  async startSession(options: DriverSessionOptions): Promise<DriverSession> {
    const normalizedModel = assertAndNormalizeAntigravityModel(options.model);
    const effectiveProfileId = options.profileId ?? this.driverOptions.profileId;
    const sessionPaths = resolveAntigravityProfilePaths(effectiveProfileId, this.driverOptions.baseHome);
    const acpForSession = this.createAcpDriverForPaths(sessionPaths);
    const inner = await acpForSession.startSession({
      ...options,
      model: normalizedModel,
    });
    return {
      ...inner,
      setModel: async (model: string) => {
        const nextNormalized = assertAndNormalizeAntigravityModel(model);
        if (!nextNormalized) {
          throw new Error(`Model "${model}" is not a supported Gemini model for Antigravity (orchestrator and non-Gemini models are rejected)`);
        }
        await inner.setModel?.(nextNormalized);
      },
    };
  }
}
