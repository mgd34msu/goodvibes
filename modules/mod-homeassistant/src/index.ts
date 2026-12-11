import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText, redactValue } from '@goodvibes/redaction';

export interface HomeAssistantEntityState {
  readonly entity_id: string;
  readonly state: string;
  readonly attributes?: Record<string, unknown> | undefined;
}

export type HaFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const CLOUD_METADATA_HOSTS = new Set(['169.254.169.254', 'metadata.google.internal', 'metadata.goog', 'metadata']);
const MAX_HA_RESPONSE_BYTES = 2 * 1024 * 1024;

function isCloudMetadataHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (CLOUD_METADATA_HOSTS.has(host) || host.startsWith('169.254.')) return true;
  if (host === 'fd00:ec2::254' || host.includes('a9fe:') || host.includes('169.254.')) return true;
  return false;
}

function validateHaBaseUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Home Assistant URL must use http:// or https://');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Home Assistant URL must not contain embedded credentials');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Home Assistant base URL must not contain query parameters or fragments');
  }
  if (isCloudMetadataHost(parsed.hostname)) {
    throw new Error(`Blocked cloud metadata host: ${parsed.hostname}`);
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}`;
}

function validateHaToken(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw new Error('Invalid Home Assistant access token');
  }
  return trimmed;
}

function assertSafeHaSlug(val: string, label: string): string {
  if (!/^[a-z0-9_]+$/.test(val)) {
    throw new Error(`Invalid Home Assistant ${label}: "${val}"`);
  }
  return val;
}

async function readBoundedJson(resp: Response, maxBytes: number): Promise<unknown> {
  if (!resp.body) return null;
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Home Assistant response exceeded ${maxBytes} byte limit`);
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { combined.set(c, off); off += c.byteLength; }
  return JSON.parse(new TextDecoder().decode(combined)) as unknown;
}

export class HomeAssistantClient {
  private baseUrl?: string | undefined;
  private token?: string | undefined;

  constructor(private readonly fetchImpl: HaFetchLike = fetch) {}

  configure(baseUrl: string, token: string): void {
    this.baseUrl = validateHaBaseUrl(baseUrl);
    this.token = validateHaToken(token);
  }

  private getConfig(): { baseUrl: string; token: string } {
    const rawUrl = this.baseUrl ?? process.env['HOME_ASSISTANT_URL'];
    const rawToken = this.token ?? process.env['HOME_ASSISTANT_TOKEN'];
    if (!rawUrl || !rawToken) throw new Error('Home Assistant URL and token are not configured');
    return {
      baseUrl: this.baseUrl ?? validateHaBaseUrl(rawUrl),
      token: this.token ?? validateHaToken(rawToken),
    };
  }

  async listStates(): Promise<HomeAssistantEntityState[]> {
    const { baseUrl, token } = this.getConfig();
    try {
      const resp = await this.fetchImpl(`${baseUrl}/api/states`, {
        redirect: 'error',
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15_000),
      });
      if (!resp.ok) throw new Error(`Home Assistant states failed: HTTP ${resp.status}`);
      const json = await readBoundedJson(resp, MAX_HA_RESPONSE_BYTES);
      return redactValue(json, 'local', { secretValues: [token] }) as HomeAssistantEntityState[];
    } catch (err) {
      throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [token]));
    }
  }

  async callService(domain: string, service: string, data: Record<string, unknown> = {}): Promise<unknown> {
    const { baseUrl, token } = this.getConfig();
    const d = assertSafeHaSlug(domain, 'domain');
    const s = assertSafeHaSlug(service, 'service');
    try {
      const resp = await this.fetchImpl(`${baseUrl}/api/services/${d}/${s}`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify(data),
      });
      if (!resp.ok) throw new Error(`Home Assistant service ${d}.${s} failed: HTTP ${resp.status}`);
      const json = await readBoundedJson(resp, MAX_HA_RESPONSE_BYTES);
      return redactValue(json, 'local', { secretValues: [token] });
    } catch (err) {
      throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [token]));
    }
  }

  clear(): void {
    this.baseUrl = undefined;
    this.token = undefined;
  }
}

export function createHomeAssistantModule(client = new HomeAssistantClient()): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'mod-homeassistant',
      name: 'Home Assistant',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Inspect smart-home entity states and call Home Assistant services',
      capabilities: ['ha.configure', 'ha.states', 'ha.callService'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'ha.configure',
        riskClass: 'admin',
        description: 'Configure Home Assistant base URL and long-lived access token',
        inputSchema: z.object({ baseUrl: z.string().url(), token: z.string().trim().min(1) }),
        handler: async (p) => {
          client.configure(p.baseUrl, p.token);
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'ha.states',
        riskClass: 'network',
        description: 'List Home Assistant entity states',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ states: await client.listStates() }),
      });
      ctx.registerRpc({
        method: 'ha.callService',
        riskClass: 'network',
        description: 'Invoke a Home Assistant domain service',
        inputSchema: z.object({
          domain: z.string().min(1),
          service: z.string().min(1),
          data: z.record(z.string(), z.unknown()).optional(),
        }),
        handler: async (p) => ({ result: await client.callService(p.domain, p.service, p.data ?? {}) }),
      });
    },
    dispose() {
      client.clear();
    },
  });
}
