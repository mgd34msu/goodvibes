import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { z } from 'zod';
import { defineModule, type GoodVibesModule, type PreviewTargetRecord, type SessionEvent } from '@goodvibes/contracts';
import {
  assertSafeServiceBaseUrl,
  ensurePrivateSafeTmpCwd,
  lookUpName,
  resolveSafeServiceDestination,
  runContained,
  type DnsLookupFn,
} from '@goodvibes/sandbox';

const LOOPBACK_OR_WILDCARD_IPV4_HEX = new Set([
  // IPv4: 127.0.0.1 (LE & BE), 0.0.0.0
  '0100007F',
  '7F000001',
  '00000000',
  // IPv6 wildcard :: (dual-stack reachable on IPv4/IPv6)
  '00000000000000000000000000000000',
  // IPv4-mapped IPv6: ::ffff:127.0.0.1 (LE & BE) and ::ffff:0.0.0.0
  '0000000000000000FFFF00000100007F',
  '00000000000000000000FFFF7F000001',
  '0000000000000000FFFF000000000000',
  '00000000000000000000FFFF00000000',
]);

const LOOPBACK_IPV6_ONLY_HEX = new Set([
  // IPv6: ::1 (LE & BE)
  '00000000000000000000000001000000',
  '00000000000000000000000000000001',
]);

export interface DetectedListener {
  readonly port: number;
  readonly host: '127.0.0.1' | '[::1]';
}

function normalizePreviewLoopbackHost(rawHostname: string): string | null {
  const bare = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (bare === 'localhost') return 'localhost';
  if (bare === '::1' || bare === '0:0:0:0:0:0:0:1') return '[::1]';
  if (/^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(bare)) {
    return bare;
  }
  const mapped = /^::ffff:(127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))$/.exec(bare);
  if (mapped?.[1]) return mapped[1];
  return null;
}

/**
 * Parse Linux `/proc/net/tcp` (and `/proc/net/tcp6`) LISTEN sockets on loopback,
 * preserving IPv6-only `[::1]` vs IPv4-reachable `127.0.0.1` host selection.
 */
export function parseProcNetTcpListenerDetails(content: string): DetectedListener[] {
  const byPort = new Map<number, '127.0.0.1' | '[::1]'>();
  const lines = content.split('\n').slice(1);
  for (const line of lines) {
    const cols = line.trim().split(/\s+/, 4);
    if (cols.length < 4) continue;
    const localAddr = cols[1] ?? '';
    const state = cols[3] ?? '';
    if (state.toUpperCase() !== '0A') continue; // 0A == TCP_LISTEN
    const colon = localAddr.lastIndexOf(':');
    if (colon === -1) continue;
    const ipHex = localAddr.slice(0, colon).toUpperCase();
    const portHex = localAddr.slice(colon + 1);
    const isV4 = LOOPBACK_OR_WILDCARD_IPV4_HEX.has(ipHex);
    const isV6Only = LOOPBACK_IPV6_ONLY_HEX.has(ipHex);
    if (!isV4 && !isV6Only) {
      continue;
    }
    if (!/^[0-9A-Fa-f]{1,4}$/.test(portHex)) continue;
    const port = Number.parseInt(portHex, 16);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) continue;
    const existing = byPort.get(port);
    if (isV4 || existing === undefined) {
      byPort.set(port, isV4 ? '127.0.0.1' : '[::1]');
    }
  }
  return [...byPort.entries()]
    .sort(([a], [b]) => a - b)
    .map(([port, host]) => ({ port, host }));
}

/**
 * Parse Linux `/proc/net/tcp` (and `/proc/net/tcp6`) LISTEN sockets on loopback
 * (including dual-stack IPv4-mapped IPv6 `::ffff:127.0.0.1`) so GoodVibes can detect
 * active local dev servers without shelling out.
 */
export function parseProcNetTcpListeners(content: string): number[] {
  return parseProcNetTcpListenerDetails(content).map((d) => d.port);
}

/** Parse macOS/BSD `lsof -iTCP -sTCP:LISTEN -P -n` or Windows `netstat -ano` output for local LISTEN sockets with address family. */
export function parseCrossPlatformListenerDetails(output: string): DetectedListener[] {
  const byPort = new Map<number, '127.0.0.1' | '[::1]'>();
  for (const line of output.split(/\r?\n/)) {
    if (!/\bLISTEN(?:ING)?\b/i.test(line)) continue;
    const matches = line.matchAll(/(?:^|\s)(127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]|\[::ffff:127\.0\.0\.1\]|::ffff:127\.0\.0\.1|\*|localhost):(\d{4,5})\b/gi);
    for (const m of matches) {
      const matchedHost = (m[1] ?? '').toLowerCase();
      const port = Number.parseInt(m[2]!, 10);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) continue;
      const isV6Only = matchedHost === '[::1]';
      const existing = byPort.get(port);
      if (!isV6Only || existing === undefined) {
        byPort.set(port, isV6Only ? '[::1]' : '127.0.0.1');
      }
    }
  }
  return [...byPort.entries()]
    .sort(([a], [b]) => a - b)
    .map(([port, host]) => ({ port, host }));
}

/** Parse macOS/BSD `lsof -iTCP -sTCP:LISTEN -P -n` or Windows `netstat -ano` output for local LISTEN ports. */
export function parseCrossPlatformListeners(output: string): number[] {
  return parseCrossPlatformListenerDetails(output).map((d) => d.port);
}

const readTable = (path: string): Promise<string | undefined> => readFile(path, 'utf8').catch((err: NodeJS.ErrnoException) => {
  // Without IPv6 there is no table for it.
  if (err.code === 'ENOENT') return undefined;
  throw err;
});

/** What listens at this computer's own addresses, as the system lists it. Undefined when it doesn't say. */
async function listenersHere(): Promise<readonly DetectedListener[] | undefined> {
  try {
    if (process.platform === 'linux') {
      const tables = await Promise.all([readTable('/proc/net/tcp'), readTable('/proc/net/tcp6')]);
      const there = tables.filter((table) => table !== undefined);
      if (there.length > 0) return there.flatMap(parseProcNetTcpListenerDetails);
    }
    const res = await runContained(['lsof', '-iTCP', '-sTCP:LISTEN', '-P', '-n'], {
      cwd: ensurePrivateSafeTmpCwd('goodvibes-preview'),
      timeoutMs: 4_000,
      maxOutputBytes: 128 * 1024,
    });
    return res.exitCode !== 0 || res.timedOut || res.aborted || res.truncated ? undefined : parseCrossPlatformListenerDetails(res.stdout);
  } catch {
    return undefined;
  }
}

/** Inside one computer the system itself takes a connection, at once, however busy the program is. */
const TAKEN_WITHIN_MS = 1_000;

function takesConnections(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const end = (isTaken: boolean): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(isTaken);
    };
    const timer = setTimeout(() => end(false), TAKEN_WITHIN_MS);
    socket.on('connect', () => end(true));
    socket.on('error', () => end(false));
  });
}

/**
 * Whether something listens where a preview was registered. Only what the system doesn't list is tried with a connection: a
 * server of another user on macOS isn't in there, nor is a port that a rule of the firewall leads into a container.
 */
async function isRunning({ url, port }: Pick<PreviewTargetRecord, 'url' | 'port'>, listeners: readonly DetectedListener[] = []): Promise<boolean> {
  const host = normalizePreviewLoopbackHost(new URL(url).hostname) ?? 'localhost';
  if (listeners.some((one) => one.port === port && (host === 'localhost' || host === one.host))) return true;
  const addresses = host === 'localhost' ? ['127.0.0.1', '::1'] : [host.replace(/^\[|\]$/g, '')];
  return (await Promise.all(addresses.map((address) => takesConnections(address, port)))).includes(true);
}

/** GoodVibes has found it by its port, and nobody has registered it. */
const isFoundByPort = ({ id }: Pick<PreviewTargetRecord, 'id'>): boolean => id.startsWith('prev_port_');

export const COMMON_DEV_PORTS: ReadonlySet<number> = new Set([
  3000, 3001, 3002, 3003, 3004, 3005, 3008, 3010,
  4000, 4001, 4173, 4174, 4175, 4200, 4321,
  5000, 5001, 5173, 5174, 5175, 5176, 5177, 5178, 5179, 5500,
  6006,
  8000, 8001, 8008, 8080, 8081, 8088, 8443, 8787, 8888,
  9000, 9090,
]);

const DEFAULT_MAX_PREVIEW_TARGETS = 64;
export const MAX_PREVIEW_URL_LENGTH = 2048;
export const MAX_PREVIEW_TITLE_LENGTH = 200;
export const MAX_PREVIEW_PROJECT_ID_LENGTH = 128;

export interface PreviewScanOptions {
  readonly excludePorts?: readonly number[] | undefined;
  readonly projectId?: string | undefined;
  /** Additional or override ports to recognize as dev servers. */
  readonly allowedPorts?: readonly number[] | undefined;
  /** When true, accept any listening unprivileged port (1024-65535) not in `excludePorts`. */
  readonly includeAllUnprivileged?: boolean | undefined;
}

export interface PreviewRegistryOptions {
  readonly maxTargets?: number | undefined;
  /** Where GoodVibes itself listens. That is never a preview. */
  readonly isOwnPort?: ((port: number) => boolean) | undefined;
  /** Optional DNS lookup function passed through to `@goodvibes/sandbox` destination validation. */
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  /** What listens here, in place of what the system says. */
  readonly readListeners?: typeof listenersHere | undefined;
}

export class PreviewRegistry {
  private readonly targets = new Map<string, PreviewTargetRecord>();
  private readonly maxTargets: number;
  private readonly isOwnPort: (port: number) => boolean;
  private readonly dnsLookupFn: DnsLookupFn | undefined;
  private readonly readListeners: typeof listenersHere;
  private looking: Promise<PreviewTargetRecord[]> | undefined;

  constructor(
    private readonly emitEvent?: (event: SessionEvent) => void,
    options?: PreviewRegistryOptions,
  ) {
    this.maxTargets = Math.max(1, options?.maxTargets ?? DEFAULT_MAX_PREVIEW_TARGETS);
    this.isOwnPort = options?.isOwnPort ?? (() => false);
    this.dnsLookupFn = options?.dnsLookupFn;
    this.readListeners = options?.readListeners ?? listenersHere;
  }

  private validateAndNormalizeTarget(input: {
    readonly projectId?: string | undefined;
    readonly url: string;
    readonly port: number;
    readonly title: string;
  }): { readonly normalizedUrl: string; readonly normalizedHost: string; readonly port: number; readonly title: string; readonly projectId: string | undefined } {
    if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
      throw new Error(`Invalid preview port: ${String(input.port)}`);
    }
    const trimmedUrl = input.url.trim();
    if (trimmedUrl.length > MAX_PREVIEW_URL_LENGTH) {
      throw new Error(`Preview URL exceeds maximum length of ${MAX_PREVIEW_URL_LENGTH} characters`);
    }
    const trimmedTitle = input.title.trim();
    if (!trimmedTitle) {
      throw new Error('Preview title must not be empty');
    }
    if (trimmedTitle.length > MAX_PREVIEW_TITLE_LENGTH) {
      throw new Error(`Preview title exceeds maximum length of ${MAX_PREVIEW_TITLE_LENGTH} characters`);
    }
    let normalizedProjectId: string | undefined;
    if (input.projectId !== undefined) {
      const trimmedProjectId = input.projectId.trim();
      if (!trimmedProjectId) {
        throw new Error('Preview projectId must not be empty');
      }
      if (trimmedProjectId.length > MAX_PREVIEW_PROJECT_ID_LENGTH) {
        throw new Error(`Preview projectId exceeds maximum length of ${MAX_PREVIEW_PROJECT_ID_LENGTH} characters`);
      }
      normalizedProjectId = trimmedProjectId;
    }
    const normalizedUrl = assertSafeServiceBaseUrl(trimmedUrl, 'the address of the preview', {
      allowQuery: true,
      preserveTrailingSlash: true,
    });
    if (normalizedUrl.length > MAX_PREVIEW_URL_LENGTH) {
      throw new Error(`Preview URL exceeds maximum length of ${MAX_PREVIEW_URL_LENGTH} characters`);
    }
    const parsed = new URL(normalizedUrl);
    const normalizedHost = normalizePreviewLoopbackHost(parsed.hostname);
    if (!normalizedHost) {
      throw new Error(
        `Preview URL must target a local loopback host (localhost, 127.0.0.1, or [::1]); got "${parsed.hostname}"`,
      );
    }
    const effectivePort = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === 'https:'
        ? 443
        : 80;
    if (effectivePort !== input.port) {
      throw new Error(`Preview URL port (${effectivePort}) does not match declared port (${input.port})`);
    }
    if (this.isOwnPort(effectivePort)) {
      throw new Error(`Preview URL cannot target the GoodVibes daemon's own port (${effectivePort})`);
    }
    return { normalizedUrl, normalizedHost, port: effectivePort, title: trimmedTitle, projectId: normalizedProjectId };
  }

  private findTargetByHostPort(normalizedHost: string, port: number): PreviewTargetRecord | undefined {
    for (const existing of this.targets.values()) {
      if (existing.port !== port) continue;
      try {
        const existingHost = normalizePreviewLoopbackHost(new URL(existing.url).hostname);
        if (existingHost === normalizedHost) return existing;
      } catch {
        // ignore malformed legacy entry
      }
    }
    return undefined;
  }

  private upsertValidatedTarget(
    validated: {
      readonly normalizedUrl: string;
      readonly normalizedHost: string;
      readonly port: number;
      readonly title: string;
      readonly projectId: string | undefined;
    },
    alive: boolean,
  ): PreviewTargetRecord {
    const existing = this.findTargetByHostPort(validated.normalizedHost, validated.port);
    if (existing && !isFoundByPort(existing)) {
      const updated: PreviewTargetRecord = {
        ...existing,
        projectId: validated.projectId ?? existing.projectId,
        url: validated.normalizedUrl,
        port: validated.port,
        title: validated.title,
        alive,
        detectedAt: Date.now(),
      };
      this.targets.set(existing.id, updated);
      this.emitEvent?.({ type: 'preview.updated', targets: this.list() });
      return updated;
    }

    // One that was found takes its new name and path from here, and stays when it ends like every registered one.
    if (existing) this.targets.delete(existing.id);
    if (this.targets.size >= this.maxTargets) {
      throw new Error(`Maximum preview targets (${this.maxTargets}) reached; remove an existing preview first.`);
    }
    const id = `prev_${randomUUID().slice(0, 8)}`;
    const record: PreviewTargetRecord = {
      id,
      projectId: validated.projectId ?? existing?.projectId ?? 'default',
      url: validated.normalizedUrl,
      port: validated.port,
      title: validated.title,
      alive,
      detectedAt: Date.now(),
    };
    this.targets.set(id, record);
    this.emitEvent?.({ type: 'preview.updated', targets: this.list() });
    return record;
  }

  /** It counts as running until somebody looks. */
  register(input: { readonly projectId?: string | undefined; readonly url: string; readonly port: number; readonly title: string }): PreviewTargetRecord {
    const validated = this.validateAndNormalizeTarget(input);
    return this.upsertValidatedTarget(validated, true);
  }

  /**
   * Async registration path that additionally runs `@goodvibes/sandbox`'s DNS-resolved
   * destination check (`resolveSafeServiceDestination`) and verifies every resolved IP is loopback.
   */
  async registerResolved(input: {
    readonly projectId?: string | undefined;
    readonly url: string;
    readonly port: number;
    readonly title: string;
  }): Promise<PreviewTargetRecord> {
    const validated = this.validateAndNormalizeTarget(input);
    const resolved = await resolveSafeServiceDestination(validated.normalizedUrl, 'the address of the preview', {
      allowQuery: true,
      preserveTrailingSlash: true,
      ...(this.dnsLookupFn ? { dnsLookupFn: this.dnsLookupFn } : {}),
    });
    const addressesToVerify: string[] = [...resolved.addresses];
    if (validated.normalizedHost === 'localhost') {
      const lookupFn = this.dnsLookupFn ?? lookUpName;
      let records: ReadonlyArray<{ readonly address: string }>;
      try {
        records = await lookupFn('localhost');
      } catch (err) {
        throw new Error(
          `DNS resolution failed for Preview URL host "localhost": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (records.length === 0) {
        throw new Error('Blocked Preview URL host "localhost": DNS resolution returned no addresses');
      }
      for (const rec of records) {
        addressesToVerify.push(rec.address);
      }
    }
    for (const addr of addressesToVerify) {
      if (!normalizePreviewLoopbackHost(addr)) {
        throw new Error(`Preview URL resolved to non-loopback address "${addr}"`);
      }
    }
    const alive = await isRunning({ url: validated.normalizedUrl, port: validated.port }, await this.readListeners());
    return this.upsertValidatedTarget(validated, alive);
  }

  remove(id: string): boolean {
    const existed = this.targets.delete(id);
    if (existed) {
      this.emitEvent?.({ type: 'preview.updated', targets: this.list() });
    }
    return existed;
  }

  list(): PreviewTargetRecord[] {
    return [...this.targets.values()];
  }

  /** Whether something has changed by it. */
  private applyDetectedPorts(detected: ReadonlyMap<number, '127.0.0.1' | '[::1]'>, projectId: string): boolean {
    let changed = false;
    // Remove stale auto-detected ports that stopped listening
    for (const [id, target] of this.targets.entries()) {
      if (isFoundByPort(target) && !detected.has(target.port)) {
        this.targets.delete(id);
        changed = true;
      }
    }
    const existingByPort = new Map([...this.targets.values()].map((t) => [t.port, t]));
    for (const [port, host] of detected.entries()) {
      const existing = existingByPort.get(port);
      const nextUrl = `http://${host}:${port}`;
      if (!existing && this.targets.size < this.maxTargets) {
        const record: PreviewTargetRecord = {
          id: `prev_port_${port}`,
          projectId,
          url: nextUrl,
          port,
          title: `Local dev server :${port}`,
          alive: true,
          detectedAt: Date.now(),
        };
        this.targets.set(record.id, record);
        changed = true;
      } else if (existing && isFoundByPort(existing) && existing.url !== nextUrl) {
        this.targets.set(existing.id, {
          ...existing,
          url: nextUrl,
          detectedAt: Date.now(),
        });
        changed = true;
      }
    }
    return changed;
  }

  private isAcceptedDevPort(port: number, exclude: ReadonlySet<number>, options?: PreviewScanOptions): boolean {
    if (exclude.has(port) || this.isOwnPort(port)) return false;
    if (options?.includeAllUnprivileged) return true;
    if (options?.allowedPorts) {
      return options.allowedPorts.includes(port) || COMMON_DEV_PORTS.has(port);
    }
    return COMMON_DEV_PORTS.has(port);
  }

  private mergeDetectedListener(
    detected: Map<number, '127.0.0.1' | '[::1]'>,
    listener: DetectedListener,
    exclude: ReadonlySet<number>,
    scanOpts: PreviewScanOptions,
  ): void {
    if (!this.isAcceptedDevPort(listener.port, exclude, scanOpts)) return;
    const existing = detected.get(listener.port);
    if (listener.host === '127.0.0.1' || existing === undefined) {
      detected.set(listener.port, listener.host);
    }
  }

  /** Looks for dev servers, and whether those that were registered still run. All that has changed is told at once. */
  async scan(options: PreviewScanOptions = {}): Promise<PreviewTargetRecord[]> {
    const registered = this.list().filter((target) => !isFoundByPort(target));
    const listeners = await this.readListeners();
    const running = await Promise.all(registered.map((target) => isRunning(target, listeners)));
    let changed = false;
    for (const [i, target] of registered.entries()) {
      const alive = running[i] === true;
      // When it was registered again meanwhile, this is older than what is known of it.
      if (alive === target.alive || this.targets.get(target.id) !== target) continue;
      this.targets.set(target.id, { ...target, alive });
      changed = true;
    }
    if (listeners) {
      const exclude = new Set(options.excludePorts);
      const detected = new Map<number, '127.0.0.1' | '[::1]'>();
      for (const listener of listeners) this.mergeDetectedListener(detected, listener, exclude, options);
      const projectId = options.projectId?.trim().slice(0, MAX_PREVIEW_PROJECT_ID_LENGTH) || 'default';
      changed = this.applyDetectedPorts(detected, projectId) || changed;
    }
    const list = this.list();
    if (changed) this.emitEvent?.({ type: 'preview.updated', targets: list });
    return list;
  }

  /** The list as it is now. All who ask at the same time share one look. */
  current(): Promise<PreviewTargetRecord[]> {
    return this.looking ??= this.scan().finally(() => { this.looking = undefined; });
  }
}

/** An address of its own for one dev server, for an app at another computer. */
export interface OpenedPreview {
  /** The origin its page has. */
  readonly address: string;
  /**
   * The app sends a POST there before it shows the page, and gets the cookie for it. That works once. The page itself never
   * has the key in its address, and a service worker of its own can't answer in place of this.
   */
  readonly openPath: string;
  /** Where GoodVibes listens for it, or the app. */
  readonly port: number;
  readonly computer: string;
  /** The address is a name at Cloudflare, which asks for its sign-in there before anything else. `new` was added for this. */
  readonly atCloudflare?: 'new' | 'known' | undefined;
  /** What the app opens a connection to (`Pipes`) for each one that comes to its own port. */
  readonly pipe?: string | undefined;
}

/** The ways to previews for apps that are not on this computer. */
export interface PreviewWays {
  readonly open: (asked: {
    readonly server: string; readonly at: string; readonly isLost?: boolean | undefined; readonly isCarried?: boolean | undefined;
  }) => Promise<OpenedPreview>;
  readonly openPlace: (asked: { readonly at: string; readonly nth: number; readonly isAhead?: boolean | undefined }) => Promise<Partial<Pick<OpenedPreview, 'address' | 'atCloudflare'>>>;
  readonly openHere: () => Promise<{ readonly port: number; readonly word: string }>;
}

export function createPreviewModule(registry: PreviewRegistry, { open, openPlace, openHere }: PreviewWays): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'preview',
      name: 'Preview',
      version: '4.4.0',
      kind: 'core',
      description: 'The web pages your projects serve on this computer, shown beside the chat',
      capabilities: ['preview.list', 'preview.open', 'preview.place', 'preview.here', 'preview.scan', 'preview.register', 'preview.remove'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'preview.list',
        riskClass: 'read',
        description: 'List the dev servers that run on this computer, and whether the ones that were registered run',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ targets: await registry.current() }),
      });
      ctx.registerRpc({
        method: 'preview.open',
        riskClass: 'write',
        description: 'Give a dev server of this computer an address that an app at another one can show it from',
        inputSchema: z.object({
          server: z.string().trim().max(MAX_PREVIEW_URL_LENGTH).url().describe('The dev server as this computer names it, such as http://localhost:5173'),
          at: z.string().trim().max(MAX_PREVIEW_URL_LENGTH).url().describe('Where the app reaches GoodVibes'),
          isLost: z.boolean().optional().describe('The app has got an address before, and nothing answers there'),
          isCarried: z.boolean().optional().describe('The app carries the connections from that address here itself: it is a port that the app has opened on its own computer, or was got with preview.place'),
        }),
        handler: open,
      });
      ctx.registerRpc({
        method: 'preview.place',
        // Only the files of GoodVibes itself are there, and they are the same for everybody.
        riskClass: 'read',
        description: 'Say at which address of this computer the web app can show a preview of another one',
        inputSchema: z.object({
          at: z.string().trim().max(MAX_PREVIEW_URL_LENGTH).url().describe('Where the web app was opened'),
          nth: z.number().int().min(0).max(999).describe('Which of the addresses for that web app'),
          isAhead: z.boolean().optional().describe('For a preview that may be opened later, when the web app can’t reach this computer'),
        }),
        handler: openPlace,
      });
      ctx.registerRpc({
        method: 'preview.here',
        riskClass: 'read',
        description: 'Let a browser find out whether it is on this computer: only then it gets the word at the port',
        inputSchema: z.object({}).optional(),
        handler: openHere,
      });
      ctx.registerRpc({
        method: 'preview.scan',
        riskClass: 'write',
        description: 'Scan local loopback ports for dev servers',
        inputSchema: z.object({
          excludePorts: z.array(z.number().int().min(1).max(65535)).max(1024).optional(),
          projectId: z.string().trim().min(1).max(MAX_PREVIEW_PROJECT_ID_LENGTH).optional(),
        }).optional(),
        handler: async (p) => ({ targets: await registry.scan(p) }),
      });
      ctx.registerRpc({
        method: 'preview.register',
        riskClass: 'write',
        description: 'Register a loopback preview URL target',
        inputSchema: z.object({
          projectId: z.string().trim().min(1).max(MAX_PREVIEW_PROJECT_ID_LENGTH).optional(),
          url: z.string().trim().max(MAX_PREVIEW_URL_LENGTH).url(),
          port: z.number().int().min(1).max(65535),
          title: z.string().trim().min(1).max(MAX_PREVIEW_TITLE_LENGTH),
        }),
        handler: async (p) => registry.registerResolved(p),
      });
      ctx.registerRpc({
        method: 'preview.remove',
        riskClass: 'write',
        description: 'Remove a registered preview target by ID',
        inputSchema: z.object({ id: z.string().min(1).max(128) }),
        handler: async (p) => ({ removed: registry.remove(p.id), targets: registry.list() }),
      });
    },
  });
}
