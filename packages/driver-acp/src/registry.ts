import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import {
  isPathWithinAnyBindRoot,
  partitionWorkspaceBinds,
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
 * - Enforces `ManagedPolicy.allowedAcpAgents` via `isAcpAgentAllowed(policy, agentId)`.
 * - Attaches `AcpRunnerCeilingTask` with `workingDirectories[]` on every spawned dynamic ACP agent.
 */

export const MAX_ACP_REGISTRY_MANIFEST_BYTES = 2 * 1024 * 1024;
export const MAX_ACP_REGISTRY_ENTRIES = 256;

const VALID_ACP_AGENT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const UNSAFE_ACP_AGENT_IDS = new Set(['__proto__', 'prototype', 'constructor']);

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
  readonly fetchImpl?: PinnedHttpsFetchImpl | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly spawnImpl?: AcpSpawnFn | undefined;
  readonly spawnContainedImpl?: typeof spawnContainedProcess | undefined;
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  /** Where running programs are recorded, so that the next daemon start can stop ones left behind. */
  readonly stateDir?: string | undefined;
  readonly includeFirstPartyAdapters?: boolean | undefined;
  readonly initialEntries?: readonly AcpRegistryEntryInput[] | undefined;
}

export interface DynamicAcpLaunchOptions {
  readonly cwd: string;
  /** What the user set for an account of the agent, in place of what the agent was added with. */
  readonly program?: string | undefined;
  readonly arguments?: readonly string[] | undefined;
  readonly env?: AcpDriverOptions['env'];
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
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  readonly onModels?: AcpDriverOptions['onModels'];
  readonly onSignInSeen?: AcpDriverOptions['onSignInSeen'];
  readonly onInitialized?: AcpDriverOptions['onInitialized'];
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
    capabilities: Object.freeze({ streaming: true, tools: true, steer: true, rollback: false, usageProbe: true }),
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
    capabilities: Object.freeze({ streaming: true, tools: true, steer: true, rollback: false, usageProbe: true }),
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
    capabilities: Object.freeze({ streaming: true, tools: true, steer: true, rollback: false, usageProbe: true }),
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

/** The public list of ACP names a package instead of a command: `npx` and `uvx` fetch it and run it. */
function packageCommand(distribution: Record<string, unknown>): string[] | undefined {
  for (const [runner, flags] of [['npx', ['-y']], ['uvx', []]] as const) {
    const { package: name, args } = asPlainRecord(distribution[runner]) ?? {};
    // A name that begins like an option would be one.
    if (typeof name !== 'string' || !/^[@\w][\w@./+:=~^-]*$/.test(name)) continue;
    const more = Array.isArray(args) ? args.filter((arg): arg is string => typeof arg === 'string') : [];
    return [runner, ...flags, name, ...more];
  }
  return undefined;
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
    const distribution = asPlainRecord(rec['distribution']);
    command = distribution ? packageCommand(distribution) : undefined;
    if (!command) {
      return {
        invalidId: rawId,
        reason: distribution
          ? 'It is only offered as a download. Install it yourself, then add it by its command.'
          : 'Registry entry must include "command" or "binary"',
      };
    }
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

  constructor(private readonly options: DynamicAcpRegistryOptions = {}) {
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

  private normalizeAndValidate(input: AcpRegistryEntryInput): AcpRegistryAgentDescriptor {
    const id = normalizeAgentId(input.id);
    const { binary, args } = extractCommandTuple(input);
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

  /** Register or update an ACP agent entry after enforcing the ManagedPolicy allowlist. */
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

  /** Look up an ACP agent descriptor if present and currently allowed by ManagedPolicy. */
  getAgent(agentId: string): AcpRegistryAgentDescriptor | undefined {
    const normalized = agentId.trim().toLowerCase();
    const entry = this.entries.get(normalized);
    if (!entry) return undefined;
    if (!isAcpAgentAllowed(this.getEffectivePolicy(), entry.id)) return undefined;
    return entry;
  }

  /** List all registered ACP agents currently allowed by ManagedPolicy. */
  listAgents(): readonly AcpRegistryAgentDescriptor[] {
    const policy = this.getEffectivePolicy();
    return [...this.entries.values()].filter((entry) => isAcpAgentAllowed(policy, entry.id));
  }

  /**
   * Fetch and ingest a remote ACP registry manifest strictly over `@goodvibes/sandbox`'s
   * `pinnedHttpsFetch` (enforcing HTTPS-only, DNS-pinned SSRF protection, zero redirects,
   * and `ManagedPolicy.allowedAcpAgents`).
   */
  async fetchRegistryManifest(
    manifestUrl: string,
    options?: { readonly signal?: AbortSignal | undefined; readonly registerAccepted?: boolean | undefined },
  ): Promise<AcpRegistryFetchResult> {
    const resp = await pinnedHttpsFetch(manifestUrl, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        'user-agent': `GoodVibes/${GOODVIBES_VERSION}`,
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
   * - Re-validates `ManagedPolicy.allowedAcpAgents` fail-closed.
   * - Attaches an `AcpRunnerCeilingTask` only when the launch names `tools` or a `writeScope`.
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
    // A ceiling bounds a task that was given limits; a session without them is the agent's to ask about.
    const runnerCeiling: AcpRunnerCeilingTask | undefined = launchOpts.tools || launchOpts.writeScope !== undefined
      ? {
          workingDirectory: launchOpts.cwd,
          workingDirectories,
          ...(launchOpts.tools ? { tools: launchOpts.tools } : {}),
          ...(filteredWriteScope !== undefined ? { writeScope: filteredWriteScope } : {}),
          ...(launchOpts.readOnlyWorkspaceRoots && launchOpts.readOnlyWorkspaceRoots.length > 0
            ? { readOnlyWorkspaceRoots: launchOpts.readOnlyWorkspaceRoots }
            : {}),
          ...(mergedRoBinds.length > 0 ? { extraRoBinds: mergedRoBinds } : {}),
        }
      : undefined;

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
      command: [launchOpts.program ?? entry.binary, ...(launchOpts.arguments ?? entry.args)],
      env: launchOpts.env,
      ...(entry.addDirFlag !== undefined ? { addDirFlag: entry.addDirFlag } : {}),
      ...(effectiveRequireOsContainment !== undefined ? { requireOsContainment: effectiveRequireOsContainment } : {}),
      ...(this.options.stateDir !== undefined ? { stateDir: this.options.stateDir } : {}),
      ...(runnerCeiling ? { runnerCeiling } : {}),
      ...(launchOpts.extraEnv ? { extraEnv: launchOpts.extraEnv } : {}),
      ...(launchOpts.extraStripEnv ? { extraStripEnv: launchOpts.extraStripEnv } : {}),
      ...(mergedRoBinds.length > 0 ? { extraRoBinds: mergedRoBinds } : {}),
      ...(filteredRwBinds.length > 0 ? { extraRwBinds: filteredRwBinds } : {}),
      ...(launchOpts.handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs: launchOpts.handshakeTimeoutMs } : {}),
      ...(launchOpts.onModels ? { onModels: launchOpts.onModels } : {}),
      ...(launchOpts.onSignInSeen ? { onSignInSeen: launchOpts.onSignInSeen } : {}),
      ...(launchOpts.onInitialized ? { onInitialized: launchOpts.onInitialized } : {}),
      ...(launchOpts.spawnImpl ?? this.options.spawnImpl ? { spawnImpl: launchOpts.spawnImpl ?? this.options.spawnImpl } : {}),
      ...(launchOpts.spawnContainedImpl ?? this.options.spawnContainedImpl
        ? { spawnContainedImpl: launchOpts.spawnContainedImpl ?? this.options.spawnContainedImpl }
        : {}),
    };
  }

  /** Create a configured `AcpAgentDriver` for the requested dynamic ACP agent. */
  createDriver(agentId: string, launchOpts: DynamicAcpLaunchOptions): AcpAgentDriver {
    return new AcpAgentDriver(this.buildDriverOptions(agentId, launchOpts));
  }

  /** Launch an ACP session for `agentId` with an `AcpRunnerCeilingTask`. */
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
    });
  }
}
