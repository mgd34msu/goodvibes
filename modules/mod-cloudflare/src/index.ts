import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText, redactValue } from '@goodvibes/redaction';

export interface CloudflareTunnelRecord {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly createdAt?: string | undefined;
}

export interface CloudflareDnsRecord {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly content: string;
  readonly proxied: boolean;
}

export interface CloudflareWorkerRecord {
  readonly id: string;
  readonly modifiedOn?: string | undefined;
}

export type CloudflareFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const SLUG_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DNS_NAME_RE = /^[A-Za-z0-9_.*-]{1,253}$/;
const MAX_CF_RESPONSE_BYTES = 2 * 1024 * 1024;

function assertSlug(value: string, label: string): string {
  const trimmed = value.trim();
  if (!SLUG_RE.test(trimmed)) throw new Error(`Invalid Cloudflare ${label}`);
  return trimmed;
}

function assertDnsName(value: string): string {
  const trimmed = value.trim();
  if (!DNS_NAME_RE.test(trimmed) || trimmed.startsWith('-') || trimmed.includes('..')) {
    throw new Error(`Invalid DNS hostname: "${redactLocalText(trimmed)}"`);
  }
  return trimmed;
}

function validateCloudflareBaseUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Cloudflare API base must use http:// or https:// (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Embedded credentials are not allowed in Cloudflare API base URL');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Query parameters and fragments are not allowed in Cloudflare API base URL');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (
    host === '169.254.169.254'
    || host.startsWith('169.254.')
    || host.includes('169.254.')
    || host.includes('a9fe:')
    || host === '100.100.100.200'
    || host.includes('6464:64c8')
    || host === 'metadata.google.internal'
    || host === 'metadata.goog'
    || host === 'metadata'
    || host === 'fd00:ec2::254'
  ) {
    throw new Error(`Blocked cloud metadata host in Cloudflare API base: ${host}`);
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}`;
}

async function readBoundedText(resp: Response, maxBytes: number): Promise<string> {
  if (!resp.body) return '';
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
        throw new Error(`Cloudflare response exceeded ${maxBytes} byte limit`);
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return '';
  const combined = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { combined.set(c, off); off += c.byteLength; }
  return new TextDecoder().decode(combined);
}

export class CloudflareService {
  constructor(
    private readonly fetchImpl: CloudflareFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
  ) {}

  private getConfig(): { readonly baseUrl: string; readonly token: string } {
    const token = this.env['CLOUDFLARE_API_TOKEN']?.trim();
    if (!token) throw new Error('CLOUDFLARE_API_TOKEN is not configured');
    const baseUrl = validateCloudflareBaseUrl(this.env['CLOUDFLARE_API_BASE']?.trim() || 'https://api.cloudflare.com/client/v4');
    return { baseUrl, token };
  }

  private async request<T>(path: string, init?: { readonly method?: string; readonly body?: unknown }): Promise<T> {
    const { baseUrl, token } = this.getConfig();
    try {
      const resp = await this.fetchImpl(`${baseUrl}${path}`, {
        method: init?.method ?? 'GET',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        signal: AbortSignal.timeout(15_000),
        ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
      const rawText = await readBoundedText(resp, MAX_CF_RESPONSE_BYTES);
      let parsed: unknown = {};
      if (rawText.trim()) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          if (!resp.ok) throw new Error(`Cloudflare API error: HTTP ${resp.status}`);
          throw new Error('Cloudflare API returned malformed JSON');
        }
      }
      const data = (parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}) as {
        success?: boolean;
        result?: unknown;
        errors?: unknown;
      };
      if (!resp.ok || data.success === false) {
        const msg = Array.isArray(data.errors)
          ? data.errors
              .map((e) => (e && typeof e === 'object' && typeof (e as { message?: unknown }).message === 'string' ? (e as { message: string }).message : ''))
              .filter(Boolean)
              .join('; ') || `HTTP ${resp.status}`
          : `HTTP ${resp.status}`;
        throw new Error(`Cloudflare API error: ${msg}`);
      }
      return redactValue(data.result ?? {}, 'local', { secretValues: [token] }) as T;
    } catch (err) {
      throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [token]));
    }
  }

  async listTunnels(accountId: string): Promise<CloudflareTunnelRecord[]> {
    const id = assertSlug(accountId, 'accountId');
    const rows = await this.request<Array<{ id?: string; name?: string; status?: string; created_at?: string }>>(
      `/accounts/${id}/cfd_tunnel`,
    );
    return (Array.isArray(rows) ? rows : []).map((r) => ({
      id: String(r.id ?? ''),
      name: String(r.name ?? ''),
      status: String(r.status ?? 'unknown'),
      ...(typeof r.created_at === 'string' ? { createdAt: r.created_at } : {}),
    }));
  }

  async createTunnel(input: { readonly accountId: string; readonly name: string }): Promise<CloudflareTunnelRecord> {
    const accountId = assertSlug(input.accountId, 'accountId');
    const name = input.name.trim();
    if (!name || name.length > 100) throw new Error('Invalid Cloudflare tunnel name');
    const r = await this.request<{ id?: string; name?: string; status?: string; created_at?: string }>(
      `/accounts/${accountId}/cfd_tunnel`,
      { method: 'POST', body: { name, config_src: 'cloudflare' } },
    );
    return {
      id: String(r.id ?? ''),
      name: String(r.name ?? name),
      status: String(r.status ?? 'inactive'),
      ...(typeof r.created_at === 'string' ? { createdAt: r.created_at } : {}),
    };
  }

  async listDnsRecords(zoneId: string): Promise<CloudflareDnsRecord[]> {
    const id = assertSlug(zoneId, 'zoneId');
    const rows = await this.request<Array<{ id?: string; type?: string; name?: string; content?: string; proxied?: boolean }>>(
      `/zones/${id}/dns_records`,
    );
    return (Array.isArray(rows) ? rows : []).map((r) => ({
      id: String(r.id ?? ''),
      type: String(r.type ?? ''),
      name: String(r.name ?? ''),
      content: String(r.content ?? ''),
      proxied: Boolean(r.proxied),
    }));
  }

  async upsertDnsRecord(input: {
    readonly zoneId: string;
    readonly type: 'A' | 'AAAA' | 'CNAME' | 'TXT';
    readonly name: string;
    readonly content: string;
    readonly proxied?: boolean | undefined;
  }): Promise<CloudflareDnsRecord> {
    const zoneId = assertSlug(input.zoneId, 'zoneId');
    const name = assertDnsName(input.name);
    const content = input.content.trim();
    if (!content) throw new Error('DNS record content cannot be empty');
    const r = await this.request<{ id?: string; type?: string; name?: string; content?: string; proxied?: boolean }>(
      `/zones/${zoneId}/dns_records`,
      { method: 'POST', body: { type: input.type, name, content, proxied: input.proxied ?? true } },
    );
    return {
      id: String(r.id ?? ''),
      type: String(r.type ?? input.type),
      name: String(r.name ?? name),
      content: String(r.content ?? content),
      proxied: Boolean(r.proxied),
    };
  }

  async listWorkers(accountId: string): Promise<CloudflareWorkerRecord[]> {
    const id = assertSlug(accountId, 'accountId');
    const rows = await this.request<Array<{ id?: string; modified_on?: string }>>(
      `/accounts/${id}/workers/scripts`,
    );
    return (Array.isArray(rows) ? rows : []).map((r) => ({
      id: String(r.id ?? ''),
      ...(typeof r.modified_on === 'string' ? { modifiedOn: r.modified_on } : {}),
    }));
  }
}

export function createCloudflareModule(service = new CloudflareService()): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'mod-cloudflare',
      name: 'Cloudflare',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Manage Cloudflare Tunnels, DNS records, and Workers via Cloudflare API v4',
      capabilities: [
        'cloudflare.tunnels.list',
        'cloudflare.tunnels.create',
        'cloudflare.dns.list',
        'cloudflare.dns.upsert',
        'cloudflare.workers.list',
      ],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'cloudflare.tunnels.list',
        riskClass: 'read',
        description: 'List Cloudflare Tunnels in an account',
        inputSchema: z.object({ accountId: z.string().min(1) }),
        handler: async (p) => ({ tunnels: await service.listTunnels(p.accountId) }),
      });
      ctx.registerRpc({
        method: 'cloudflare.tunnels.create',
        riskClass: 'admin',
        description: 'Create a Cloudflare Tunnel',
        inputSchema: z.object({ accountId: z.string().min(1), name: z.string().trim().min(1).max(100) }),
        handler: async (p) => service.createTunnel(p),
      });
      ctx.registerRpc({
        method: 'cloudflare.dns.list',
        riskClass: 'read',
        description: 'List DNS records in a Cloudflare zone',
        inputSchema: z.object({ zoneId: z.string().min(1) }),
        handler: async (p) => ({ records: await service.listDnsRecords(p.zoneId) }),
      });
      ctx.registerRpc({
        method: 'cloudflare.dns.upsert',
        riskClass: 'admin',
        description: 'Create a DNS record in a Cloudflare zone',
        inputSchema: z.object({
          zoneId: z.string().min(1),
          type: z.enum(['A', 'AAAA', 'CNAME', 'TXT']),
          name: z.string().min(1),
          content: z.string().min(1),
          proxied: z.boolean().optional(),
        }),
        handler: async (p) => service.upsertDnsRecord(p),
      });
      ctx.registerRpc({
        method: 'cloudflare.workers.list',
        riskClass: 'read',
        description: 'List Workers scripts in an account',
        inputSchema: z.object({ accountId: z.string().min(1) }),
        handler: async (p) => ({ workers: await service.listWorkers(p.accountId) }),
      });
    },
  });
}
