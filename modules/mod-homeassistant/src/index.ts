import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import { assertSafeServiceBaseUrl, readBoundedJsonStrict } from '@goodvibes/sandbox';

export interface HomeAssistantEntityState {
  readonly entity_id: string;
  readonly state: string;
  readonly attributes?: Record<string, unknown> | undefined;
}

export type HaFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const MAX_HA_RESPONSE_BYTES = 2 * 1024 * 1024;

function validateHaBaseUrl(raw: string): string {
  return assertSafeServiceBaseUrl(raw, 'Home Assistant URL');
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

export class HomeAssistantClient {
  private baseUrl?: string | undefined;
  private token?: string | undefined;

  constructor(
    private readonly fetchImpl: HaFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
  ) {}

  configure(baseUrl: string, token: string): void {
    this.baseUrl = validateHaBaseUrl(baseUrl);
    this.token = validateHaToken(token);
  }

  private getConfig(): { baseUrl: string; token: string } {
    const rawUrl = this.baseUrl ?? this.env['HOME_ASSISTANT_URL'];
    const rawToken = this.token ?? this.env['HOME_ASSISTANT_TOKEN'] ?? this.env['HA_TOKEN'];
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
      const json = await readBoundedJsonStrict(resp, MAX_HA_RESPONSE_BYTES, 'Home Assistant response');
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
      const json = await readBoundedJsonStrict(resp, MAX_HA_RESPONSE_BYTES, 'Home Assistant response');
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
      ctx.registerTool?.({
        name: 'ha_list_states',
        description: 'List Home Assistant entity states.',
        riskClass: 'read',
        inputSchema: z.object({}),
        activityLabel: () => 'Reading Home Assistant states',
        execute: async () => {
          const states = await client.listStates();
          return { output: states.slice(0, 60).map((s) => `- ${s.entity_id}: ${s.state}`).join('\n') || '(no entities)', detail: `${states.length} entities` };
        },
      });
      ctx.registerTool?.({
        name: 'ha_call_service',
        description: 'Invoke a Home Assistant domain service (e.g. light.turn_on).',
        riskClass: 'network',
        inputSchema: z.object({ domain: z.string().min(1), service: z.string().min(1), data: z.record(z.string(), z.unknown()).optional() }),
        activityLabel: (i) => `Home Assistant ${(i as { domain?: string; service?: string }).domain ?? ''}.${(i as { service?: string }).service ?? ''}`,
        execute: async (i) => {
          const p = i as { domain: string; service: string; data?: Record<string, unknown> };
          const res = await client.callService(p.domain, p.service, p.data ?? {});
          return { output: JSON.stringify(res).slice(0, 1000), detail: `${p.domain}.${p.service}` };
        },
      });
    },
    dispose() {
      client.clear();
    },
  });
}
