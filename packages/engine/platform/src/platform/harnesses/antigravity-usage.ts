/**
 * T3-parity live quota polling (`agy usage --json`) and dynamic Gemini model +
 * per-model `thought_level` discovery for Antigravity (`agy acp`).
 *
 * Mirrors T3 Code's `antigravityUsageLimits.ts` + `AntigravityDriver.ts:publishCatalog`:
 * - Copies the profile's `antigravity-oauth-token` (0o600) into a private
 *   `usage-home/.gemini/antigravity-cli/antigravity-oauth-token` so `agy usage --json`
 *   reads the exact profile's sign-in without sharing or touching the OS keyring.
 * - Parses `agy usage --json` groups/buckets into normalized 5h/weekly windows.
 * - Probes `agy acp` `session/new` `configOptions` + cycles `session/set_config_option`
 *   across offered Gemini models to discover each model's supported `thought_level`s.
 */
import { chmod, copyFile, mkdir, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { stopAcpChild } from '../acp/protocol.js';
import { spawnContained, type ContainedProcess } from '../runtime/sandbox/contained-spawn.js';
import { summarizeError } from '../utils/error-display.js';
import { drainStderrTail } from '../utils/stderr-tail.js';
import { VERSION } from '../version.js';
import {
  ANTIGRAVITY_HANDSHAKE_TIMEOUT_MS,
  parseAntigravityCliVersion,
} from './acp-bridge-adapter.js';
import {
  buildAntigravityAcpArgs,
  buildAntigravityProfilePaths,
  prepareAntigravityProfile,
} from './antigravity-profile.js';
import {
  buildAntigravityUsageEnvironment,
  sanitizeAntigravityHostEnvironment,
} from './env.js';
import {
  ANTIGRAVITY_PAUSED_MESSAGE,
  isAntigravityGeminiModel,
  isHarnessPaused,
} from './routing.js';
import type {
  HarnessDiscoveredModel,
  HarnessUsageLimits,
  HarnessUsageWindow,
  HarnessUsageWindowKind,
} from './types.js';

export const ANTIGRAVITY_USAGE_MIN_VERSION = [1, 5, 22] as const;
const DEFAULT_USAGE_TIMEOUT_MS = 30_000;
const MAX_USAGE_STDOUT_BYTES = 256 * 1024;
const MAX_USAGE_STDERR_BYTES = 16 * 1024;

const UPDATE_USAGE_MESSAGE = `Update Antigravity to ${ANTIGRAVITY_USAGE_MIN_VERSION.join('.')} or newer to see limits.`;
const SIGN_IN_USAGE_MESSAGE = 'Sign in with Google to see Antigravity limits.';
const FAILED_USAGE_MESSAGE = 'Could not read Antigravity limits. Refresh to retry.';

const WINDOW_DEFS: Readonly<Record<string, { readonly kind: HarnessUsageWindowKind; readonly label: string; readonly mins: number }>> = {
  '5h': { kind: 'session', label: '5-hour', mins: 5 * 60 },
  weekly: { kind: 'weekly', label: 'Weekly', mins: 7 * 24 * 60 },
};

export type AntigravityProbeSpawnFn = (
  cmd: string[],
  opts: { readonly cwd: string; readonly env: Record<string, string> },
) => Bun.Subprocess | ContainedProcess;

export interface ProbeAntigravityUsageOptions {
  readonly binaryPath: string;
  readonly version?: string | undefined;
  readonly profileDir: string;
  readonly profileId?: string | undefined;
  readonly userHome?: string | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly timeoutMs?: number | undefined;
  readonly spawn?: AntigravityProbeSpawnFn | undefined;
  readonly now?: (() => number) | undefined;
}

export interface ProbeAntigravityModelsOptions {
  readonly binaryPath: string;
  readonly cwd: string;
  readonly profileDir?: string | undefined;
  readonly profileId?: string | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly userHome?: string | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly spawn?: AntigravityProbeSpawnFn | undefined;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function supportsAntigravityUsageCommand(version: string | undefined): boolean {
  const parsed = parseAntigravityCliVersion(version);
  if (!parsed) return true;
  for (let i = 0; i < 3; i += 1) {
    const diff = (parsed[i] ?? 0) - (ANTIGRAVITY_USAGE_MIN_VERSION[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return true;
}

function sortUsageWindows(windows: HarnessUsageWindow[]): HarnessUsageWindow[] {
  const rank = (kind: HarnessUsageWindowKind): number => {
    switch (kind) {
      case 'session': return 0;
      case 'weekly': return 1;
      case 'spend': return 2;
      case 'other': return 3;
    }
  };
  return [...windows].sort((a, b) => rank(a.kind) - rank(b.kind) || a.label.localeCompare(b.label));
}

/**
 * Normalize `agy usage --json` stdout into GoodVibes's unified `HarnessUsageLimits`.
 */
export function parseAntigravityUsageJson(
  stdout: string,
  profileId: string,
  checkedAt: string,
): HarnessUsageLimits {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return {
      harnessId: 'antigravity',
      profileId,
      unavailableReason: 'probeFailed',
      message: FAILED_USAGE_MESSAGE,
      windows: [],
      checkedAt,
    };
  }

  const root = asRecord(parsed);
  const command = asRecord(root?.['command']);
  const data = asRecord(command?.['data']);
  const groups = Array.isArray(data?.['groups']) ? data['groups'] : null;
  if (root?.['status'] !== 'SUCCESS' || command?.['name'] !== 'usage' || !groups) {
    return {
      harnessId: 'antigravity',
      profileId,
      unavailableReason: 'probeFailed',
      message: FAILED_USAGE_MESSAGE,
      windows: [],
      checkedAt,
    };
  }

  const windows: HarnessUsageWindow[] = [];
  for (const rawGroup of groups) {
    const group = asRecord(rawGroup);
    if (!group) continue;
    const groupName = asString(group['name'])?.trim() || 'Antigravity';
    const buckets = Array.isArray(group['buckets']) ? group['buckets'] : [];
    for (const rawBucket of buckets) {
      const bucket = asRecord(rawBucket);
      if (!bucket) continue;
      const id = asString(bucket['id']);
      const fraction = bucket['remaining_fraction'];
      if (!id || typeof fraction !== 'number' || !Number.isFinite(fraction)) continue;
      const windowKey = asString(bucket['window']) ?? '';
      const def = WINDOW_DEFS[windowKey];
      const bucketName = asString(bucket['name'])?.trim();
      let resetsAt: string | undefined;
      const rawReset = asString(bucket['reset_time']);
      if (rawReset) {
        const millis = Date.parse(rawReset);
        // An untouched bucket reports Unix epoch 0: its window has not started.
        if (Number.isFinite(millis) && millis > 0) {
          resetsAt = new Date(millis).toISOString();
        }
      }
      windows.push({
        id,
        kind: def?.kind ?? 'other',
        label: `${groupName} · ${def?.label ?? (bucketName || 'Quota')}`,
        usedPercent: clampPercent((1 - fraction) * 100),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        ...(def !== undefined ? { windowDurationMins: def.mins } : {}),
      });
    }
  }

  if (windows.length === 0) {
    return {
      harnessId: 'antigravity',
      profileId,
      unavailableReason: 'probeFailed',
      message: 'Antigravity did not return usable quota information.',
      windows: [],
      checkedAt,
    };
  }

  return {
    harnessId: 'antigravity',
    profileId,
    windows: sortUsageWindows(windows),
    checkedAt,
  };
}

async function readStreamCapped(
  stream: ReadableStream<Uint8Array> | number | null | undefined,
  maxBytes: number,
  onReader?: (reader: ReadableStreamDefaultReader<Uint8Array>) => void,
): Promise<string> {
  if (!stream || typeof stream === 'number') return '';
  const reader = (stream as unknown as ReadableStream<Uint8Array>).getReader();
  onReader?.(reader);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total < maxBytes) {
        const take = Math.min(value.byteLength, maxBytes - total);
        chunks.push(take === value.byteLength ? value : value.subarray(0, take));
        total += take;
      }
    }
  } catch {
    // Ignore read errors during termination.
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors.
    }
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

async function fileExistsNonEmpty(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

/**
 * Probe Antigravity's live quota windows using `agy usage --json` against an
 * isolated private `usage-home`.
 */
export async function probeAntigravityUsageLimits(
  options: ProbeAntigravityUsageOptions,
): Promise<HarnessUsageLimits> {
  const checkedAt = new Date((options.now ?? Date.now)()).toISOString();
  const profileId = options.profileId?.trim() || 'default';
  if (isHarnessPaused('antigravity')) {
    return {
      harnessId: 'antigravity',
      profileId,
      unavailableReason: 'unsupported',
      message: ANTIGRAVITY_PAUSED_MESSAGE,
      windows: [],
      checkedAt,
    };
  }
  const platform = options.platform ?? process.platform;
  const paths = buildAntigravityProfilePaths(options.profileDir, profileId);

  const tokenCandidates: string[] = [paths.tokenPath, paths.legacyTokenPath];
  if (profileId === 'default') {
    const home = options.userHome ?? homedir();
    tokenCandidates.push(
      join(home, '.gemini', 'antigravity-acp', 'antigravity-oauth-token'),
      join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    );
  }
  let sourceTokenPath: string | null = null;
  for (const candidate of tokenCandidates) {
    if (await fileExistsNonEmpty(candidate)) {
      sourceTokenPath = candidate;
      break;
    }
  }

  if (!sourceTokenPath) {
    await rm(paths.usageTokenPath, { force: true }).catch(() => {});
    return {
      harnessId: 'antigravity',
      profileId,
      unavailableReason: 'unauthenticated',
      message: SIGN_IN_USAGE_MESSAGE,
      windows: [],
      checkedAt,
    };
  }

  if (!supportsAntigravityUsageCommand(options.version)) {
    return {
      harnessId: 'antigravity',
      profileId,
      unavailableReason: 'unsupported',
      message: UPDATE_USAGE_MESSAGE,
      windows: [],
      checkedAt,
    };
  }

  try {
    await mkdir(dirname(paths.usageTokenPath), { recursive: true, mode: 0o700 });
    await copyFile(sourceTokenPath, paths.usageTokenPath);
    if (platform !== 'win32') {
      await chmod(paths.usageTokenPath, 0o600);
    }
  } catch (err) {
    return {
      harnessId: 'antigravity',
      profileId,
      unavailableReason: 'probeFailed',
      message: `${FAILED_USAGE_MESSAGE} (${summarizeError(err)})`,
      windows: [],
      checkedAt,
    };
  }

  const env = buildAntigravityUsageEnvironment(options.baseEnv ?? process.env, paths.usageHome, {
    platform,
  });
  const spawnFn: AntigravityProbeSpawnFn = options.spawn ?? ((cmd, spawnOpts) =>
    spawnContained({
      argv: cmd,
      cwd: spawnOpts.cwd,
      env: spawnOpts.env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      origin: 'project',
      sandboxPolicy: 'host',
      containment: {
        boundary: 'host-allowed',
        network: 'on',
        writable: [paths.usageHome],
        reason: 'Official Antigravity CLI subscription quota probe (agy usage --json)',
      },
    }));

  const timeoutMs = Math.max(5_000, options.timeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS);
  let child: Bun.Subprocess | ContainedProcess;
  try {
    child = spawnFn([options.binaryPath, 'usage', '--json'], { cwd: paths.usageHome, env });
  } catch {
    return {
      harnessId: 'antigravity',
      profileId,
      unavailableReason: 'probeFailed',
      message: FAILED_USAGE_MESSAGE,
      windows: [],
      checkedAt,
    };
  }

  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  let timedOut = false;
  let resolveTimeout!: () => void;
  const timeoutPromise = new Promise<'timeout'>((resolve) => {
    resolveTimeout = () => resolve('timeout');
  });
  const timer = setTimeout(() => {
    timedOut = true;
    for (const r of readers) {
      void r.cancel().catch(() => {});
    }
    resolveTimeout();
  }, timeoutMs);
  (timer as unknown as { unref?: () => void }).unref?.();

  try {
    const work = Promise.all([
      readStreamCapped(child.stdout, MAX_USAGE_STDOUT_BYTES, (r) => readers.push(r)),
      readStreamCapped(child.stderr, MAX_USAGE_STDERR_BYTES, (r) => readers.push(r)),
      child.exited,
    ]);
    const outcome = await Promise.race([work, timeoutPromise]);
    if (outcome === 'timeout' || timedOut) {
      return {
        harnessId: 'antigravity',
        profileId,
        unavailableReason: 'probeFailed',
        message: 'Antigravity quota check timed out. Refresh to retry.',
        windows: [],
        checkedAt,
      };
    }
    const [stdout, stderr, exitCode] = outcome;
    if (exitCode === 0) {
      return parseAntigravityUsageJson(stdout, profileId, checkedAt);
    }
    if (/please sign in/i.test(stderr)) {
      return {
        harnessId: 'antigravity',
        profileId,
        unavailableReason: 'unauthenticated',
        message: SIGN_IN_USAGE_MESSAGE,
        windows: [],
        checkedAt,
      };
    }
    if (/unexpected argument "usage"/i.test(stderr)) {
      return {
        harnessId: 'antigravity',
        profileId,
        unavailableReason: 'unsupported',
        message: UPDATE_USAGE_MESSAGE,
        windows: [],
        checkedAt,
      };
    }
    return {
      harnessId: 'antigravity',
      profileId,
      unavailableReason: 'probeFailed',
      message: FAILED_USAGE_MESSAGE,
      windows: [],
      checkedAt,
    };
  } finally {
    clearTimeout(timer);
    await stopAcpChild(child).catch(() => {});
  }
}

interface RawSelectEntry {
  readonly value: string;
  readonly name: string;
}

function extractSelectEntries(rawOptions: unknown): RawSelectEntry[] {
  if (!Array.isArray(rawOptions)) return [];
  const entries: RawSelectEntry[] = [];
  for (const item of rawOptions) {
    const rec = asRecord(item);
    if (!rec) continue;
    const val = asString(rec['value']);
    if (val) {
      entries.push({ value: val, name: asString(rec['name'])?.trim() || val });
      continue;
    }
    const nested = rec['options'];
    if (Array.isArray(nested)) {
      for (const child of nested) {
        const childRec = asRecord(child);
        const childVal = asString(childRec?.['value']);
        if (childVal) {
          entries.push({ value: childVal, name: asString(childRec?.['name'])?.trim() || childVal });
        }
      }
    }
  }
  return entries;
}

function extractThinkingLevelsFromConfig(configOptions: unknown): {
  readonly levels: readonly string[];
  readonly currentLevel?: string | undefined;
} {
  if (!Array.isArray(configOptions)) return { levels: [] };
  for (const item of configOptions) {
    const rec = asRecord(item);
    if (!rec) continue;
    const id = asString(rec['id']);
    const category = asString(rec['category']);
    if (id === 'thought_level' || category === 'thought_level') {
      const levels = extractSelectEntries(rec['options']).map((entry) => entry.value);
      const currentLevel = asString(rec['currentValue']);
      return { levels, ...(currentLevel !== undefined ? { currentLevel } : {}) };
    }
  }
  return { levels: [] };
}

/**
 * Probe Antigravity's dynamically offered Gemini models and each model's
 * supported `thought_level` options by opening a short-lived ACP session.
 */
export async function probeAntigravityModels(
  options: ProbeAntigravityModelsOptions,
): Promise<readonly HarnessDiscoveredModel[]> {
  if (isHarnessPaused('antigravity')) {
    return [];
  }
  let effectiveProfileDir = options.profileDir?.trim();
  if (effectiveProfileDir) {
    const prepared = await prepareAntigravityProfile({
      profileDir: effectiveProfileDir,
      profileId: options.profileId,
      userHome: options.userHome,
      platform: options.platform,
    });
    effectiveProfileDir = prepared.geminiHome;
  }

  const env = sanitizeAntigravityHostEnvironment(options.baseEnv ?? process.env, {
    ...(effectiveProfileDir ? { geminiDir: effectiveProfileDir } : {}),
    platform: options.platform,
  });
  const argv = [options.binaryPath, ...buildAntigravityAcpArgs(effectiveProfileDir)];
  const spawnFn: AntigravityProbeSpawnFn = options.spawn ?? ((cmd, spawnOpts) =>
    spawnContained({
      argv: cmd,
      cwd: spawnOpts.cwd,
      env: spawnOpts.env,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      origin: 'project',
      sandboxPolicy: 'host',
      containment: {
        boundary: 'host-allowed',
        network: 'on',
        writable: [spawnOpts.cwd, ...(effectiveProfileDir ? [effectiveProfileDir] : [])],
        reason: 'Official Antigravity ACP model & thought_level discovery probe',
      },
    }));

  const timeoutMs = options.handshakeTimeoutMs ?? ANTIGRAVITY_HANDSHAKE_TIMEOUT_MS;
  const child = spawnFn(argv, { cwd: options.cwd, env });
  // Drain stderr continuously so agy acp never deadlocks on a full stderr pipe buffer.
  const stderrTail = drainStderrTail(child.stderr);
  const stdinSink = child.stdin as import('bun').FileSink | null | undefined;
  if (!stdinSink || !child.stdout || typeof child.stdout === 'number') {
    await stopAcpChild(child).catch(() => {});
    stderrTail.cancel();
    throw new Error('Antigravity ACP stdio pipes were unavailable during model discovery.');
  }

  let nextId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const latestThinkingByModel = new Map<string, readonly string[]>();

  const reader = (child.stdout as unknown as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let readerDone = false;

  const readerTask = (async () => {
    let buffer = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf('\n');
        while (nl >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          nl = buffer.indexOf('\n');
          if (!line) continue;
          let msg: unknown;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          const rec = asRecord(msg);
          if (!rec) continue;
          const id = rec['id'];
          if (typeof id === 'number' && pending.has(id)) {
            const waiter = pending.get(id)!;
            pending.delete(id);
            const errRec = asRecord(rec['error']);
            if (errRec) {
              waiter.reject(new Error(asString(errRec['message']) ?? 'ACP request failed'));
            } else {
              waiter.resolve(rec['result']);
            }
          } else if (rec['method'] === 'session/update') {
            const params = asRecord(rec['params']);
            const update = asRecord(params?.['update']);
            if (update?.['sessionUpdate'] === 'config_option_update' && Array.isArray(update['configOptions'])) {
              const cfg = update['configOptions'];
              let modelVal: string | undefined;
              for (const entry of cfg) {
                const entryRec = asRecord(entry);
                if (entryRec && (entryRec['id'] === 'model' || entryRec['category'] === 'model')) {
                  modelVal = asString(entryRec['currentValue']);
                }
              }
              if (modelVal) {
                const thinking = extractThinkingLevelsFromConfig(cfg);
                latestThinkingByModel.set(modelVal, thinking.levels);
              }
            }
          }
        }
      }
    } catch {
      // Stream read failure is surfaced to pending callers in finally.
    } finally {
      readerDone = true;
      for (const waiter of pending.values()) {
        waiter.reject(new Error('Antigravity ACP closed stdout during model discovery.'));
      }
      pending.clear();
      try {
        reader.releaseLock();
      } catch {
        // Ignore release error.
      }
    }
  })();

  const sendRequest = (method: string, params: Record<string, unknown>): Promise<unknown> => {
    const id = nextId++;
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectPromise(new Error(`Antigravity ACP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolvePromise(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectPromise(err);
        },
      });
      try {
        stdinSink.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        rejectPromise(err instanceof Error ? err : new Error(summarizeError(err)));
      }
    });
  };

  try {
    const initRaw = await sendRequest('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'GoodVibes', version: VERSION },
      clientCapabilities: {},
    });
    const initRec = asRecord(initRaw);
    const authMethods = Array.isArray(initRec?.['authMethods']) ? initRec['authMethods'] : [];
    const hasOauthPersonal = authMethods.some((entry) => asString(asRecord(entry)?.['id']) === 'oauth-personal');
    if (hasOauthPersonal) {
      await sendRequest('authenticate', { methodId: 'oauth-personal' });
    }

    const sessionRaw = await sendRequest('session/new', {
      cwd: options.cwd,
      mcpServers: [],
    });
    const sessionRec = asRecord(sessionRaw);
    const sessionId = asString(sessionRec?.['sessionId']);
    const configOptions = Array.isArray(sessionRec?.['configOptions']) ? sessionRec['configOptions'] : [];

    let modelConfigId = 'model';
    let currentModel: string | undefined;
    let rawEntries: RawSelectEntry[] = [];
    for (const entry of configOptions) {
      const rec = asRecord(entry);
      if (!rec) continue;
      if (rec['id'] === 'model' || rec['category'] === 'model') {
        modelConfigId = asString(rec['id']) ?? 'model';
        currentModel = asString(rec['currentValue']);
        rawEntries = extractSelectEntries(rec['options']);
        break;
      }
    }

    if (rawEntries.length === 0) {
      const modelsObj = asRecord(sessionRec?.['models']);
      if (modelsObj) {
        currentModel = currentModel ?? asString(modelsObj['currentModelId']);
        const available = Array.isArray(modelsObj['availableModels']) ? modelsObj['availableModels'] : [];
        for (const item of available) {
          const itemRec = asRecord(item);
          const id = asString(itemRec?.['modelId']) ?? asString(itemRec?.['id']);
          if (id) {
            rawEntries.push({ value: id, name: asString(itemRec?.['name'])?.trim() || id });
          }
        }
      }
    }

    // Record initial current model's thought levels.
    if (currentModel) {
      const initialThinking = extractThinkingLevelsFromConfig(configOptions);
      if (initialThinking.levels.length > 0) {
        latestThinkingByModel.set(currentModel, initialThinking.levels);
      }
    }

    // Filter to Gemini models only (never expose Orchestrator or non-Gemini models).
    const geminiEntries: RawSelectEntry[] = [];
    const seen = new Set<string>();
    for (const entry of rawEntries) {
      if (seen.has(entry.value) || !isAntigravityGeminiModel(entry.value)) continue;
      seen.add(entry.value);
      geminiEntries.push(entry);
    }

    // Cycle through each offered Gemini model via session/set_config_option to
    // discover per-model thought_level options (matching T3 Code's publishCatalog).
    if (sessionId && configOptions.length > 0 && geminiEntries.some((entry) => entry.value !== currentModel)) {
      for (const entry of geminiEntries) {
        if (entry.value === currentModel) continue;
        try {
          const switched = await sendRequest('session/set_config_option', {
            sessionId,
            configId: modelConfigId,
            value: entry.value,
          });
          const switchRec = asRecord(switched);
          const thinking = extractThinkingLevelsFromConfig(switchRec?.['configOptions']);
          if (thinking.levels.length > 0) {
            latestThinkingByModel.set(entry.value, thinking.levels);
          }
        } catch {
          // Best-effort per-model thinking probe.
        }
      }
    }

    const usedNames = new Set<string>();
    return geminiEntries.map((entry): HarnessDiscoveredModel => {
      const name = usedNames.has(entry.name) ? `${entry.name} (${entry.value})` : entry.name;
      usedNames.add(entry.name);
      const levels = latestThinkingByModel.get(entry.value);
      return {
        id: entry.value,
        name,
        ...(entry.value === currentModel ? { isDefault: true } : {}),
        ...(levels && levels.length > 0 ? { effortLevels: levels } : {}),
      };
    });
  } finally {
    await stopAcpChild(child).catch(() => {});
    stderrTail.cancel();
    if (!readerDone) {
      try {
        await reader.cancel();
      } catch {
        // Ignore cancel errors.
      }
    }
    await readerTask.catch(() => {});
  }
}
