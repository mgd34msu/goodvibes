import {
  isPathWithinAnyBindRoot,
  isPausedAntigravityArgv,
  isPausedAntigravityCommand,
  partitionWorkspaceBinds,
  redactLocalText,
  type DriverSession,
  type DriverSessionOptions,
} from '@goodvibes/driver-core';
import { isAcpAgentAllowed, type ManagedPolicy } from '@goodvibes/policy';
import {
  pinnedHttpsFetch,
  readBoundedJsonStrict,
  type DnsLookupFn,
  type PinnedHttpsFetchImpl,
  type spawnContainedProcess,
} from '@goodvibes/sandbox';
import { AcpHostError } from './manager.ts';
import type { AcpRunnerCeilingTask } from './runner-ceiling.ts';
import { AcpAgentDriver, type AcpDriverOptions, type AcpSpawnFn } from './index.ts';

/**
 * Dynamic ACP Registry & First-Party Harness Adapters:
 * - Ships built-in first-party ACP adapter descriptors (`gemini-cli`, `aider`, `goose`)
 *   running strictly behind `driverId: 'acp'` + `acpAgentId` (preserving the closed 7-driver
 *   `DriverIdSchema` invariant enforced by `contracts:check`).
 * - Fetches remote ACP registry manifests strictly over `@goodvibes/sandbox`'s `pinnedHttpsFetch`
 *   (zero duplicated SSRF/DNS validation).
 * - Enforces `isPausedAntigravityCommand` + `isPausedAntigravityArgv` blocklist unconditionally
 *   on every built-in, registered, fetched, and launched entry.
 * - Enforces `ManagedPolicy.allowedAcpAgents` via `isAcpAgentAllowed(policy, agentId)`.
 * - Requires `sandboxPolicy: 'contain'` and attaches `AcpRunnerCeilingTask` with
 *   `workingDirectories[]` on every spawned dynamic ACP agent.
 */

export const MAX_ACP_REGISTRY_MANIFEST_BYTES = 2 * 1024 * 1024;
export const MAX_ACP_REGISTRY_ENTRIES = 256;

const VALID_ACP_AGENT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const UNSAFE_ACP_AGENT_IDS = new Set(['__proto__', 'prototype', 'constructor']);
const PAUSED_ANTIGRAVITY_ID_RE = /^(?:agy|antigravity)(?:$|[._:-])/i;

export interface AcpAdapterCapabilitiesHint {
  readonly streaming?: boolean | undefined;
  readonly tools?: boolean | undefined;
  readonly steer?: boolean | undefined;
  readonly rollback?: boolean | undefined;
  readonly usageProbe?: boolean | undefined;
}

export interface AcpRegistryAgentDescriptor {
  readonly id: string;
  readonly driverId: 'acp';
  readonly acpAgentId: string;
  readonly displayName: string;
  readonly binary: string;
  readonly args: readonly string[];
  readonly addDirFlag?: string | false | undefined;
  readonly description?: string | undefined;
  readonly version?: string | undefined;
  readonly homepage?: string | undefined;
  readonly source: 'first-party' | 'registry' | 'custom';
  readonly capabilities?: AcpAdapterCapabilitiesHint | undefined;
}

export interface AcpRegistryEntryInput {
  readonly id: string;
  readonly displayName: string;
  readonly binary?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly command?: readonly string[] | undefined;
  readonly addDirFlag?: string | false | undefined;
  readonly description?: string | undefined;
  readonly version?: string | undefined;
  readonly homepage?: string | undefined;
  readonly source?: 'first-party' | 'registry' | 'custom' | undefined;
  readonly capabilities?: AcpAdapterCapabilitiesHint | undefined;
}

export interface AcpRegistryRejectedEntry {
  readonly id: string;
  readonly reason: string;
}

export interface AcpRegistryFetchResult {
  readonly manifestUrl: string;
  readonly accepted: readonly AcpRegistryAgentDescriptor[];
  readonly rejected: readonly AcpRegistryRejectedEntry[];
}

export interface DynamicAcpRegistryOptions {
  readonly policy?: ManagedPolicy | null | (() => ManagedPolicy | null) | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly fetchImpl?: PinnedHttpsFetchImpl | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly spawnImpl?: AcpSpawnFn | undefined;
  readonly spawnContainedImpl?: typeof spawnContainedProcess | undefined;
  readonly onContainmentFallback?: ((warning: string) => void) | undefined;
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  readonly includeFirstPartyAdapters?: boolean | undefined;
  readonly initialEntries?: readonly AcpRegistryEntryInput[] | undefined;
}

export interface DynamicAcpLaunchOptions {
  readonly cwd: string;
  readonly additionalWorkspaceRoots?: readonly string[] | undefined;
  readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
  readonly tools?: readonly string[] | undefined;
  readonly writeScope?: readonly string[] | undefined;
  readonly extraEnv?: Record<string, string> | undefined;
  readonly extraStripEnv?: readonly string[] | undefined;
  readonly extraRoBinds?: readonly string[] | undefined;
  readonly extraRwBinds?: readonly string[] | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly spawnImpl?: AcpSpawnFn | undefined;
  readonly spawnContainedImpl?: typeof spawnContainedProcess | undefined;
  readonly onContainmentFallback?: ((warning: string) => void) | undefined;
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
}

export const FIRST_PARTY_ACP_ADAPTERS: readonly AcpRegistryAgentDescriptor[] = Object.freeze([
  Object.freeze({
    id: 'gemini-cli',
    driverId: 'acp',
    acpAgentId: 'gemini-cli',
    displayName: 'Gemini CLI (ACP)',
    binary: 'gemini',
    args: Object.freeze(['--experimental-acp']),
    addDirFlag: '--include-directories',
    description: 'Google Gemini CLI coding harness running over ACP stdio',
    homepage: 'https://github.com/google-gemini/gemini-cli',
    source: 'first-party',
    capabilities: Object.freeze({ streaming: true, tools: true, steer: true, rollback: true, usageProbe: true }),
  }),
  Object.freeze({
    id: 'aider',
    driverId: 'acp',
    acpAgentId: 'aider',
    displayName: 'Aider (ACP)',
    binary: 'aider',
    args: Object.freeze(['--acp']),
    addDirFlag: '--add-dir',
    description: 'Aider pair-programming harness running over ACP stdio',
    homepage: 'https://aider.chat',
    source: 'first-party',
    capabilities: Object.freeze({ streaming: true, tools: true, steer: true, rollback: true, usageProbe: true }),
  }),
  Object.freeze({
    id: 'goose',
    driverId: 'acp',
    acpAgentId: 'goose',
    displayName: 'Goose (ACP)',
    binary: 'goose',
    args: Object.freeze(['acp']),
    addDirFlag: '--add-dir',
    description: 'Block Goose autonomous developer agent running over ACP stdio',
    homepage: 'https://block.github.io/goose',
    source: 'first-party',
    capabilities: Object.freeze({ streaming: true, tools: true, steer: true, rollback: true, usageProbe: true }),
  }),
]);

function asPlainRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function normalizeAgentId(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (!normalized || UNSAFE_ACP_AGENT_IDS.has(normalized) || !VALID_ACP_AGENT_ID_RE.test(normalized)) {
    throw new AcpHostError('spawn', `Invalid ACP agent ID "${raw}": must match [a-z0-9][a-z0-9._-]{0,63}`);
  }
  return normalized;
}

function validateAddDirFlag(raw: string | false | undefined): string | false | undefined {
  if (raw === undefined || raw === false) return raw;
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.startsWith('-') || /\s|[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new AcpHostError('spawn', `Invalid ACP addDirFlag "${raw}"`);
  }
  return trimmed;
}

function extractCommandTuple(input: AcpRegistryEntryInput): { readonly binary: string; readonly args: readonly string[] } {
  if (input.command && input.command.length > 0) {
    const cleaned = input.command.map((tok) => (typeof tok === 'string' ? tok.trim() : '')).filter(Boolean);
    if (cleaned.length === 0 || !cleaned[0]) {
      throw new AcpHostError('spawn', `ACP agent "${input.id}" command must be non-empty`);
    }
    return { binary: cleaned[0], args: cleaned.slice(1) };
  }
  const bin = typeof input.binary === 'string' ? input.binary.trim() : '';
  if (!bin) {
    throw new AcpHostError('spawn', `ACP agent "${input.id}" must specify a non-empty binary or command`);
  }
  const args = (input.args ?? []).map((tok) => (typeof tok === 'string' ? tok : '')).filter((tok) => tok.length > 0);
  return { binary: bin, args };
}

function assertNotPausedAntigravity(
  agentId: string,
  binary: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  cwd?: string,
): void {
  const argv = [binary, ...args];
  if (
    PAUSED_ANTIGRAVITY_ID_RE.test(agentId)
    || isPausedAntigravityCommand(agentId, env, cwd)
    || isPausedAntigravityCommand(binary, env, cwd)
    || isPausedAntigravityArgv(argv, env, cwd)
  ) {
    throw new AcpHostError(
      'spawn',
      `Refused paused Antigravity ACP agent "${agentId}" (${redactLocalText(argv.join(' ')).slice(0, 120)}): Antigravity execution is disabled until Google clarifies its Terms of Service and Acceptable Use Policy.`,
    );
  }
}

function parseCapabilitiesHint(raw: unknown): AcpAdapterCapabilitiesHint | undefined {
  const rec = asPlainRecord(raw);
  if (!rec) return undefined;
  return {
    ...(typeof rec['streaming'] === 'boolean' ? { streaming: rec['streaming'] } : {}),
    ...(typeof rec['tools'] === 'boolean' ? { tools: rec['tools'] } : {}),
    ...(typeof rec['steer'] === 'boolean' ? { steer: rec['steer'] } : {}),
    ...(typeof rec['rollback'] === 'boolean' ? { rollback: rec['rollback'] } : {}),
    ...(typeof rec['usageProbe'] === 'boolean' ? { usageProbe: rec['usageProbe'] } : {}),
  };
}

function parseManifestEntry(raw: unknown): AcpRegistryEntryInput | { readonly invalidId: string; readonly reason: string } {
  const rec = asPlainRecord(raw);
  if (!rec) {
    return { invalidId: '<non-object>', reason: 'Registry entry must be a JSON object' };
  }
  const rawId = typeof rec['id'] === 'string' ? rec['id'].trim() : '';
  if (!rawId) {
    return { invalidId: '<missing-id>', reason: 'Registry entry missing string "id"' };
  }
  const displayName = typeof rec['displayName'] === 'string' && rec['displayName'].trim()
    ? rec['displayName'].trim()
    : typeof rec['name'] === 'string' && rec['name'].trim()
      ? rec['name'].trim()
      : rawId;
  const rawCommand = rec['command'];
  let command: string[] | undefined;
  if (Array.isArray(rawCommand)) {
    if (!rawCommand.every((item): item is string => typeof item === 'string' && item.trim().length > 0)) {
      return { invalidId: rawId, reason: 'Registry entry "command" must be a non-empty array of non-empty strings' };
    }
    command = rawCommand.map((item) => item.trim());
  }
  const binary = typeof rec['binary'] === 'string' ? rec['binary'].trim() : undefined;
  let args: string[] | undefined;
  if (rec['args'] !== undefined) {
    if (!Array.isArray(rec['args']) || !rec['args'].every((item): item is string => typeof item === 'string')) {
      return { invalidId: rawId, reason: 'Registry entry "args" must be an array of strings' };
    }
    args = [...rec['args']];
  }
  if ((!command || command.length === 0) && !binary) {
    return { invalidId: rawId, reason: 'Registry entry must include "command" or "binary"' };
  }
  const addDirFlag = rec['addDirFlag'] === false
    ? false
    : typeof rec['addDirFlag'] === 'string'
      ? rec['addDirFlag']
      : undefined;
  return {
    id: rawId,
    displayName,
    ...(command ? { command } : {}),
    ...(binary ? { binary } : {}),
    ...(args ? { args } : {}),
    ...(addDirFlag !== undefined ? { addDirFlag } : {}),
    ...(typeof rec['description'] === 'string' ? { description: rec['description'].trim() } : {}),
    ...(typeof rec['version'] === 'string' ? { version: rec['version'].trim() } : {}),
    ...(typeof rec['homepage'] === 'string' ? { homepage: rec['homepage'].trim() } : {}),
    capabilities: parseCapabilitiesHint(rec['capabilities']),
    source: 'registry',
  };
}

export class DynamicAcpRegistry {
  private readonly entries = new Map<string, AcpRegistryAgentDescriptor>();
  private readonly env: Readonly<Record<string, string | undefined>>;

  constructor(private readonly options: DynamicAcpRegistryOptions = {}) {
    this.env = options.env ?? process.env;
    if (options.includeFirstPartyAdapters !== false) {
      for (const adapter of FIRST_PARTY_ACP_ADAPTERS) {
        this.entries.set(adapter.id, adapter);
      }
    }
    if (options.initialEntries) {
      for (const entry of options.initialEntries) {
        this.registerAgent(entry);
      }
    }
  }

  private getEffectivePolicy(): ManagedPolicy | null {
    const p = this.options.policy;
    if (typeof p === 'function') return p();
    return p ?? null;
  }

  private normalizeAndValidate(
    input: AcpRegistryEntryInput,
    cwd?: string,
  ): AcpRegistryAgentDescriptor {
    const id = normalizeAgentId(input.id);
    const { binary, args } = extractCommandTuple(input);
    assertNotPausedAntigravity(id, binary, args, this.env, cwd);
    const policy = this.getEffectivePolicy();
    if (!isAcpAgentAllowed(policy, id)) {
      throw new AcpHostError(
        'spawn',
        `ACP agent "${id}" is blocked by ManagedPolicy.allowedAcpAgents`,
      );
    }
    const addDirFlag = validateAddDirFlag(input.addDirFlag);
    const displayName = input.displayName.trim() || id;
    return {
      id,
      driverId: 'acp',
      acpAgentId: id,
      displayName,
      binary,
      args: [...args],
      ...(addDirFlag !== undefined ? { addDirFlag } : {}),
      ...(input.description ? { description: input.description } : {}),
      ...(input.version ? { version: input.version } : {}),
      ...(input.homepage ? { homepage: input.homepage } : {}),
      source: input.source ?? 'custom',
      ...(input.capabilities ? { capabilities: input.capabilities } : {}),
    };
  }

  /** Register or update an ACP agent entry after enforcing Antigravity blocklist & ManagedPolicy allowlist. */
  registerAgent(input: AcpRegistryEntryInput): AcpRegistryAgentDescriptor {
    const descriptor = this.normalizeAndValidate(input);
    this.entries.set(descriptor.id, descriptor);
    return descriptor;
  }

  /** Remove a registered ACP agent by ID. */
  removeAgent(agentId: string): boolean {
    const normalized = agentId.trim().toLowerCase();
    return this.entries.delete(normalized);
  }

  /** Look up an ACP agent descriptor if present and currently allowed by ManagedPolicy & Antigravity blocklist. */
  getAgent(agentId: string): AcpRegistryAgentDescriptor | undefined {
    const normalized = agentId.trim().toLowerCase();
    const entry = this.entries.get(normalized);
    if (!entry) return undefined;
    if (!isAcpAgentAllowed(this.getEffectivePolicy(), entry.id)) return undefined;
    try {
      assertNotPausedAntigravity(entry.id, entry.binary, entry.args, this.env);
    } catch {
      return undefined;
    }
    return entry;
  }

  /** List all registered ACP agents currently allowed by ManagedPolicy & Antigravity blocklist. */
  listAgents(): readonly AcpRegistryAgentDescriptor[] {
    const policy = this.getEffectivePolicy();
    const out: AcpRegistryAgentDescriptor[] = [];
    for (const entry of this.entries.values()) {
      if (!isAcpAgentAllowed(policy, entry.id)) continue;
      try {
        assertNotPausedAntigravity(entry.id, entry.binary, entry.args, this.env);
        out.push(entry);
      } catch {
        // Skip paused Antigravity entries
      }
    }
    return out;
  }

  /**
   * Fetch and ingest a remote ACP registry manifest strictly over `@goodvibes/sandbox`'s
   * `pinnedHttpsFetch` (enforcing HTTPS-only, DNS-pinned SSRF protection, zero redirects,
   * Antigravity command/argv blocklist, and `ManagedPolicy.allowedAcpAgents`).
   */
  async fetchRegistryManifest(
    manifestUrl: string,
    options?: { readonly signal?: AbortSignal | undefined; readonly registerAccepted?: boolean | undefined },
  ): Promise<AcpRegistryFetchResult> {
    const resp = await pinnedHttpsFetch(manifestUrl, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        'user-agent': 'GoodVibes/4.1.0',
      },
      signal: options?.signal,
      ...(this.options.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
      ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
    });
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new AcpHostError('initialize', `ACP registry fetch failed with HTTP ${resp.status}`);
    }
    const rawJson = await readBoundedJsonStrict(resp, MAX_ACP_REGISTRY_MANIFEST_BYTES, 'ACP registry manifest');
    const rawEntries: unknown[] = Array.isArray(rawJson)
      ? rawJson
      : asPlainRecord(rawJson) && Array.isArray((rawJson as Record<string, unknown>)['agents'])
        ? ((rawJson as Record<string, unknown>)['agents'] as unknown[])
        : (() => {
            throw new AcpHostError('initialize', 'ACP registry manifest must be a JSON array or { agents: [...] } object');
          })();

    if (rawEntries.length > MAX_ACP_REGISTRY_ENTRIES) {
      throw new AcpHostError(
        'initialize',
        `ACP registry manifest exceeds maximum ${MAX_ACP_REGISTRY_ENTRIES} entries`,
      );
    }

    const accepted: AcpRegistryAgentDescriptor[] = [];
    const rejected: AcpRegistryRejectedEntry[] = [];
    const shouldRegister = options?.registerAccepted !== false;

    for (const rawItem of rawEntries) {
      const parsed = parseManifestEntry(rawItem);
      if ('invalidId' in parsed) {
        rejected.push({ id: parsed.invalidId, reason: parsed.reason });
        continue;
      }
      try {
        const validated = this.normalizeAndValidate(parsed);
        if (shouldRegister) {
          this.entries.set(validated.id, validated);
        }
        accepted.push(validated);
      } catch (err) {
        rejected.push({
          id: parsed.id,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      manifestUrl,
      accepted,
      rejected,
    };
  }

  /**
   * Build hardened `AcpDriverOptions` for a registered dynamic ACP agent:
   * - Re-validates Antigravity blocklist & `ManagedPolicy.allowedAcpAgents` fail-closed.
   * - ALWAYS enforces `sandboxPolicy: 'contain'` (cannot be downgraded to `'host'`).
   * - ALWAYS attaches `AcpRunnerCeilingTask` with `workingDirectory` + `workingDirectories[]`.
   */
  buildDriverOptions(agentId: string, launchOpts: DynamicAcpLaunchOptions): AcpDriverOptions {
    const normalizedId = normalizeAgentId(agentId);
    const entry = this.entries.get(normalizedId);
    if (!entry) {
      throw new AcpHostError('spawn', `Unknown ACP agent "${normalizedId}"`);
    }
    const policy = this.getEffectivePolicy();
    if (!isAcpAgentAllowed(policy, entry.id)) {
      throw new AcpHostError('spawn', `ACP agent "${entry.id}" is blocked by ManagedPolicy.allowedAcpAgents`);
    }
    assertNotPausedAntigravity(entry.id, entry.binary, entry.args, this.env, launchOpts.cwd);

    const workspaceBinds = partitionWorkspaceBinds(
      launchOpts.cwd,
      launchOpts.additionalWorkspaceRoots,
      launchOpts.readOnlyWorkspaceRoots,
    );
    const workingDirectories = [launchOpts.cwd, ...workspaceBinds.allAdditionalRoots];
    const roGuardRoots = [...(launchOpts.readOnlyWorkspaceRoots ?? []), ...workspaceBinds.roRoots];
    const filteredWriteScope = launchOpts.writeScope !== undefined
      ? launchOpts.writeScope.filter((entry) => !isPathWithinAnyBindRoot(entry, launchOpts.readOnlyWorkspaceRoots, launchOpts.cwd))
      : undefined;
    const filteredRwBinds: string[] = [];
    const movedRoBinds: string[] = [];
    for (const rwEntry of launchOpts.extraRwBinds ?? []) {
      if (roGuardRoots.length > 0 && isPathWithinAnyBindRoot(rwEntry, roGuardRoots, launchOpts.cwd)) {
        movedRoBinds.push(rwEntry);
      } else {
        filteredRwBinds.push(rwEntry);
      }
    }
    const mergedRoBinds = [
      ...new Set([
        ...(launchOpts.extraRoBinds ?? []),
        ...workspaceBinds.roRoots,
        ...movedRoBinds,
      ]),
    ];
    const runnerCeiling: AcpRunnerCeilingTask = {
      workingDirectory: launchOpts.cwd,
      workingDirectories,
      ...(launchOpts.tools ? { tools: launchOpts.tools } : {}),
      ...(filteredWriteScope !== undefined ? { writeScope: filteredWriteScope } : {}),
      ...(launchOpts.readOnlyWorkspaceRoots && launchOpts.readOnlyWorkspaceRoots.length > 0
        ? { readOnlyWorkspaceRoots: launchOpts.readOnlyWorkspaceRoots }
        : {}),
      ...(mergedRoBinds.length > 0 ? { extraRoBinds: mergedRoBinds } : {}),
    };

    const parentReq = this.options.requireOsContainment;
    const childReq = launchOpts.requireOsContainment;
    const effectiveRequireOsContainment: boolean | (() => boolean) | undefined =
      typeof parentReq === 'function' || typeof childReq === 'function'
        ? () => (typeof parentReq === 'function' ? parentReq() : parentReq === true)
            || (typeof childReq === 'function' ? childReq() : childReq === true)
        : (parentReq === true || childReq === true)
          ? true
          : undefined;

    return {
      id: 'acp',
      displayName: entry.displayName,
      command: [entry.binary, ...entry.args],
      ...(entry.addDirFlag !== undefined ? { addDirFlag: entry.addDirFlag } : {}),
      sandboxPolicy: 'contain',
      ...(effectiveRequireOsContainment !== undefined ? { requireOsContainment: effectiveRequireOsContainment } : {}),
      runnerCeiling,
      ...(launchOpts.extraEnv ? { extraEnv: launchOpts.extraEnv } : {}),
      ...(launchOpts.extraStripEnv ? { extraStripEnv: launchOpts.extraStripEnv } : {}),
      ...(mergedRoBinds.length > 0 ? { extraRoBinds: mergedRoBinds } : {}),
      ...(filteredRwBinds.length > 0 ? { extraRwBinds: filteredRwBinds } : {}),
      ...(launchOpts.handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs: launchOpts.handshakeTimeoutMs } : {}),
      ...(launchOpts.spawnImpl ?? this.options.spawnImpl ? { spawnImpl: launchOpts.spawnImpl ?? this.options.spawnImpl } : {}),
      ...(launchOpts.spawnContainedImpl ?? this.options.spawnContainedImpl
        ? { spawnContainedImpl: launchOpts.spawnContainedImpl ?? this.options.spawnContainedImpl }
        : {}),
      ...(launchOpts.onContainmentFallback ?? this.options.onContainmentFallback
        ? { onContainmentFallback: launchOpts.onContainmentFallback ?? this.options.onContainmentFallback }
        : {}),
    };
  }

  /** Create a configured `AcpAgentDriver` for the requested dynamic ACP agent. */
  createDriver(agentId: string, launchOpts: DynamicAcpLaunchOptions): AcpAgentDriver {
    return new AcpAgentDriver(this.buildDriverOptions(agentId, launchOpts));
  }

  /** Launch a contained ACP session for `agentId` with `sandboxPolicy: 'contain'` and `AcpRunnerCeilingTask`. */
  async startSession(
    agentId: string,
    sessionOpts: DriverSessionOptions,
    launchOpts?: Omit<DynamicAcpLaunchOptions, 'cwd' | 'additionalWorkspaceRoots'>,
  ): Promise<DriverSession> {
    const mergedReadOnlyRoots = [
      ...(sessionOpts.readOnlyWorkspaceRoots ?? []),
      ...(launchOpts?.readOnlyWorkspaceRoots ?? []),
    ];
    const driver = this.createDriver(agentId, {
      ...launchOpts,
      cwd: sessionOpts.cwd,
      additionalWorkspaceRoots: sessionOpts.additionalWorkspaceRoots,
      ...(mergedReadOnlyRoots.length > 0 ? { readOnlyWorkspaceRoots: mergedReadOnlyRoots } : {}),
    });
    return driver.startSession({
      ...sessionOpts,
      ...(mergedReadOnlyRoots.length > 0 ? { readOnlyWorkspaceRoots: mergedReadOnlyRoots } : {}),
      acpAgentId: agentId.trim().toLowerCase(),
      // Enforce mandatory containment even if caller passed sandboxPolicy: 'host'
      sandboxPolicy: 'contain',
    });
  }
}
