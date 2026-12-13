import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafeServiceDestination,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';

export interface HomeAssistantEntityState {
  readonly entity_id: string;
  readonly state: string;
  readonly attributes?: Record<string, unknown> | undefined;
}

export interface HomeAssistantExposurePort {
  record(sessionId: string, source: string, detail?: string): void;
}

export interface HomeAssistantTaintLedgerPort {
  recordRead(sessionId: string, source: string, origin: string, text: string): void;
}

export interface HomeAssistantSecretStorePort {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): boolean;
}

export interface HomeAssistantClientOptions {
  readonly exposure?: HomeAssistantExposurePort | undefined;
  readonly taintLedger?: HomeAssistantTaintLedgerPort | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  readonly secretStore?: HomeAssistantSecretStorePort | undefined;
  readonly db?: Database | undefined;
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

function assertSafeHaEntityId(val: string): string {
  if (!/^[a-z0-9_]+\.[a-z0-9_]+$/.test(val)) {
    throw new Error(`Invalid Home Assistant entity_id: "${val}"`);
  }
  return val;
}

function isHomeAssistantState(value: unknown): value is HomeAssistantEntityState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (typeof rec['entity_id'] !== 'string' || typeof rec['state'] !== 'string') return false;
  if (rec['attributes'] !== undefined && (typeof rec['attributes'] !== 'object' || rec['attributes'] === null || Array.isArray(rec['attributes']))) {
    return false;
  }
  return true;
}

export class HomeAssistantClient {
  private baseUrl?: string | undefined;
  private token?: string | undefined;
  private configTableReady = false;

  constructor(
    private readonly fetchImpl: HaFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    private readonly dnsLookupFn?: DnsLookupFn,
    private readonly options?: HomeAssistantClientOptions,
  ) {}

  private ensureConfigTable(): Database | undefined {
    const db = this.options?.db;
    if (!db) return undefined;
    if (!this.configTableReady) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS mod_homeassistant_config (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          base_url TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      this.configTableReady = true;
    }
    return db;
  }

  private collectSecretValues(token: string): string[] {
    const extra = this.options?.getExtraSecrets?.() ?? [];
    return extra.length > 0 ? [token, ...extra] : [token];
  }

  private recordStateRead(sessionId: string | undefined, origin: string, states: readonly HomeAssistantEntityState[]): void {
    if (!sessionId || states.length === 0) return;
    this.options?.exposure?.record(sessionId, 'homeassistant', origin);
    const summary = states
      .slice(0, 100)
      .map((s) => `${s.entity_id}=${s.state}${s.attributes ? ` ${JSON.stringify(s.attributes).slice(0, 400)}` : ''}`)
      .join('\n');
    this.options?.taintLedger?.recordRead(sessionId, 'homeassistant', origin, summary);
  }

  private recordResponseRead(sessionId: string | undefined, origin: string, redacted: unknown): void {
    if (!sessionId || redacted === null || redacted === undefined) return;
    if (Array.isArray(redacted) && redacted.length === 0) return;
    if (typeof redacted === 'string' && redacted.trim().length === 0) return;
    if (typeof redacted === 'object' && !Array.isArray(redacted) && Object.keys(redacted).length === 0) return;
    const serialized = JSON.stringify(redacted);
    if (typeof serialized !== 'string' || serialized.length === 0) return;
    this.options?.exposure?.record(sessionId, 'homeassistant', origin);
    this.options?.taintLedger?.recordRead(sessionId, 'homeassistant', origin, serialized.slice(0, 32_768));
  }

  configure(baseUrl: string, token: string): void {
    const validUrl = validateHaBaseUrl(baseUrl);
    const validToken = validateHaToken(token);
    this.baseUrl = validUrl;
    if (this.options?.secretStore) {
      this.options.secretStore.set('HOME_ASSISTANT_TOKEN', validToken);
      this.token = undefined;
    } else {
      this.token = validToken;
    }
    const db = this.ensureConfigTable();
    if (db) {
      db.query(
        `INSERT INTO mod_homeassistant_config (id, base_url, updated_at)
         VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET base_url = excluded.base_url, updated_at = excluded.updated_at`,
      ).run(validUrl, Date.now());
    }
  }

  private lookupVault(key: string): string | undefined {
    return this.options?.secretStore?.get(key)?.trim() || undefined;
  }

  private lookupEnv(key: string): string | undefined {
    return this.env[key]?.trim() || undefined;
  }

  private getConfig(): { baseUrl: string; token: string } {
    let persistedUrl: string | undefined;
    if (!this.baseUrl) {
      const db = this.ensureConfigTable();
      if (db) {
        const row = db.query<{ base_url: string }, []>(
          'SELECT base_url FROM mod_homeassistant_config WHERE id = 1',
        ).get();
        const trimmed = row?.base_url?.trim();
        if (trimmed) persistedUrl = trimmed;
      }
    }
    const vaultUrl = this.lookupVault('HOME_ASSISTANT_URL')
      ?? this.lookupVault('HOMEASSISTANT_URL')
      ?? this.lookupVault('HA_URL');
    const vaultToken = this.lookupVault('HOME_ASSISTANT_TOKEN')
      ?? this.lookupVault('HOMEASSISTANT_TOKEN')
      ?? this.lookupVault('HA_TOKEN')
      ?? this.lookupVault('HOME_ASSISTANT_ACCESS_TOKEN')
      ?? this.lookupVault('HOMEASSISTANT_ACCESS_TOKEN')
      ?? this.lookupVault('HA_ACCESS_TOKEN');
    const envUrl = this.lookupEnv('HOME_ASSISTANT_URL')
      ?? this.lookupEnv('HOMEASSISTANT_URL')
      ?? this.lookupEnv('HA_URL');
    const envToken = this.lookupEnv('HOME_ASSISTANT_TOKEN')
      ?? this.lookupEnv('HOMEASSISTANT_TOKEN')
      ?? this.lookupEnv('HA_TOKEN')
      ?? this.lookupEnv('HOME_ASSISTANT_ACCESS_TOKEN')
      ?? this.lookupEnv('HOMEASSISTANT_ACCESS_TOKEN')
      ?? this.lookupEnv('HA_ACCESS_TOKEN');

    const pinnedUrl = this.baseUrl ?? persistedUrl;
    let rawUrl: string | undefined;
    let rawToken: string | undefined;
    if (pinnedUrl) {
      rawUrl = pinnedUrl;
      rawToken = this.token ?? vaultToken ?? envToken;
    } else if (this.token || vaultToken) {
      if (!vaultUrl) {
        throw new Error(
          'Refused Home Assistant request: vault token requires a pinned URL via ha.configure or vault HOME_ASSISTANT_URL/HOMEASSISTANT_URL/HA_URL (will not send vault token to process.env URL)',
        );
      }
      rawUrl = vaultUrl;
      rawToken = this.token ?? vaultToken;
    } else {
      rawUrl = envUrl;
      rawToken = envToken;
    }
    if (!rawUrl || !rawToken) throw new Error('Home Assistant URL and token are not configured');
    return {
      baseUrl: this.baseUrl ?? validateHaBaseUrl(rawUrl),
      token: this.token ?? validateHaToken(rawToken),
    };
  }

  private async resolveDestination(baseUrl: string): Promise<ResolvedDestination> {
    if (this.fetchImpl === fetch || this.dnsLookupFn) {
      return resolveSafeServiceDestination(baseUrl, 'Home Assistant URL', {
        ...(this.dnsLookupFn ? { dnsLookupFn: this.dnsLookupFn } : {}),
      });
    }
    return { url: new URL(baseUrl), addresses: [] };
  }

  private async haRequest(
    baseUrl: string,
    path: string,
    init: {
      readonly method?: 'GET' | 'POST' | undefined;
      readonly headers: Record<string, string>;
      readonly body?: string | undefined;
    },
  ): Promise<Response> {
    const dest = await this.resolveDestination(baseUrl);
    const safeBaseUrl = `${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}`;
    const targetUrl = new URL(`${safeBaseUrl}${path}`);
    const signal = AbortSignal.timeout(15_000);
    if (this.fetchImpl === fetch && dest.addresses.length > 0) {
      const resp = await pinnedHttpRequestAnyAddress(targetUrl, dest.addresses, {
        method: init.method ?? 'GET',
        headers: init.headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal,
      });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`Home Assistant redirect rejected (HTTP ${resp.status})`);
      }
      return resp;
    }
    return this.fetchImpl(targetUrl.toString(), {
      ...(init.method ? { method: init.method } : {}),
      redirect: 'error',
      headers: init.headers,
      signal,
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
  }

  async listStates(sessionId?: string): Promise<HomeAssistantEntityState[]> {
    const { baseUrl, token } = this.getConfig();
    const secretValues = this.collectSecretValues(token);
    try {
      const resp = await this.haRequest(baseUrl, '/api/states', {
        headers: { authorization: `Bearer ${token}` },
      });
      if (!resp.ok) throw new Error(`Home Assistant states failed: HTTP ${resp.status}`);
      const json = await readBoundedJsonStrict(resp, MAX_HA_RESPONSE_BYTES, 'Home Assistant response');
      const redacted = redactValue(json, 'local', { secretValues });
      const states = Array.isArray(redacted) ? redacted.filter(isHomeAssistantState) : [];
      this.recordStateRead(sessionId, 'states', states);
      return states;
    } catch (err) {
      throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), secretValues));
    }
  }

  async getState(entityId: string, sessionId?: string): Promise<HomeAssistantEntityState | null> {
    const { baseUrl, token } = this.getConfig();
    const secretValues = this.collectSecretValues(token);
    const safeEntityId = assertSafeHaEntityId(entityId);
    try {
      const resp = await this.haRequest(baseUrl, `/api/states/${safeEntityId}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (resp.status === 404) return null;
      if (!resp.ok) throw new Error(`Home Assistant state ${safeEntityId} failed: HTTP ${resp.status}`);
      const json = await readBoundedJsonStrict(resp, MAX_HA_RESPONSE_BYTES, 'Home Assistant response');
      const redacted = redactValue(json, 'local', { secretValues });
      const state = isHomeAssistantState(redacted) ? redacted : null;
      if (state) this.recordStateRead(sessionId, safeEntityId, [state]);
      return state;
    } catch (err) {
      throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), secretValues));
    }
  }

  async listServices(sessionId?: string): Promise<unknown[]> {
    const { baseUrl, token } = this.getConfig();
    const secretValues = this.collectSecretValues(token);
    try {
      const resp = await this.haRequest(baseUrl, '/api/services', {
        headers: { authorization: `Bearer ${token}` },
      });
      if (!resp.ok) throw new Error(`Home Assistant services failed: HTTP ${resp.status}`);
      const json = await readBoundedJsonStrict(resp, MAX_HA_RESPONSE_BYTES, 'Home Assistant response');
      const redacted = redactValue(json, 'local', { secretValues });
      const services = Array.isArray(redacted) ? redacted : [];
      this.recordResponseRead(sessionId, 'services', services);
      return services;
    } catch (err) {
      throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), secretValues));
    }
  }

  async callService(
    domain: string,
    service: string,
    data: Record<string, unknown> = {},
    options?: { readonly returnResponse?: boolean | undefined; readonly sessionId?: string | undefined },
    sessionId?: string,
  ): Promise<unknown> {
    const { baseUrl, token } = this.getConfig();
    const secretValues = this.collectSecretValues(token);
    const d = assertSafeHaSlug(domain, 'domain');
    const s = assertSafeHaSlug(service, 'service');
    const suffix = options?.returnResponse ? '?return_response' : '';
    const safeData = redactValue(data, 'local', { secretValues });
    const sid = sessionId ?? options?.sessionId;
    try {
      const resp = await this.haRequest(baseUrl, `/api/services/${d}/${s}${suffix}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(safeData),
      });
      if (!resp.ok) throw new Error(`Home Assistant service ${d}.${s} failed: HTTP ${resp.status}`);
      const json = await readBoundedJsonStrict(resp, MAX_HA_RESPONSE_BYTES, 'Home Assistant response');
      const redacted = redactValue(json, 'local', { secretValues });
      this.recordResponseRead(sid, `${d}.${s}`, redacted);
      return redacted;
    } catch (err) {
      throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), secretValues));
    }
  }

  async fireEvent(eventType: string, eventData: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
    const { baseUrl, token } = this.getConfig();
    const secretValues = this.collectSecretValues(token);
    const safeEventType = assertSafeHaSlug(eventType, 'event type');
    const safeEventData = redactValue(eventData, 'local', { secretValues });
    try {
      const resp = await this.haRequest(baseUrl, `/api/events/${safeEventType}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(safeEventData),
      });
      if (!resp.ok) throw new Error(`Home Assistant event ${safeEventType} failed: HTTP ${resp.status}`);
      const json = await readBoundedJsonStrict(resp, MAX_HA_RESPONSE_BYTES, 'Home Assistant response');
      const redacted = redactValue(json, 'local', { secretValues });
      this.recordResponseRead(sessionId, `event:${safeEventType}`, redacted);
      return redacted;
    } catch (err) {
      throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), secretValues));
    }
  }

  clear(): void {
    this.baseUrl = undefined;
    this.token = undefined;
  }
}

export function createHomeAssistantModule(
  clientOrFactory: HomeAssistantClient | (() => HomeAssistantClient) = () => new HomeAssistantClient(),
  options?: {
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  },
): GoodVibesModule {
  let client: HomeAssistantClient | null = typeof clientOrFactory === 'function' ? null : clientOrFactory;
  const getClient = (): HomeAssistantClient => {
    if (!client) client = typeof clientOrFactory === 'function' ? clientOrFactory() : clientOrFactory;
    return client;
  };
  return defineModule({
    manifest: {
      id: 'mod-homeassistant',
      name: 'Home Assistant',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Inspect smart-home entity states and call Home Assistant services',
      capabilities: ['ha.configure', 'ha.states', 'ha.getState', 'ha.listServices', 'ha.callService', 'ha.fireEvent'],
    },
    setup(ctx) {
      const ha = getClient();
      const assertOwnerSession = (method: string, sessionId?: string): void => {
        if (sessionId !== undefined && options?.isNonOwnerSession?.(sessionId)) {
          throw new Error(
            `Refused ${method}: non-owner / peer-exposed session "${sessionId}" cannot access private owner Home Assistant.`,
          );
        }
      };
      ctx.registerRpc({
        method: 'ha.configure',
        riskClass: 'admin',
        description: 'Configure Home Assistant base URL and long-lived access token',
        inputSchema: z.object({ baseUrl: z.string().url(), token: z.string().trim().min(1) }),
        handler: async (p) => {
          ha.configure(p.baseUrl, p.token);
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'ha.states',
        riskClass: 'admin',
        description: 'List Home Assistant entity states',
        inputSchema: z.object({ sessionId: z.string().min(1).optional() }).optional(),
        handler: async (p) => {
          assertOwnerSession('ha.states', p?.sessionId);
          return { states: await ha.listStates(p?.sessionId) };
        },
      });
      ctx.registerRpc({
        method: 'ha.getState',
        riskClass: 'admin',
        description: 'Fetch a single Home Assistant entity state by entity_id',
        inputSchema: z.object({ entityId: z.string().min(1), sessionId: z.string().min(1).optional() }),
        handler: async (p) => {
          assertOwnerSession('ha.getState', p.sessionId);
          return { state: await ha.getState(p.entityId, p.sessionId) };
        },
      });
      ctx.registerRpc({
        method: 'ha.listServices',
        riskClass: 'admin',
        description: 'List available Home Assistant domains and services',
        inputSchema: z.object({ sessionId: z.string().min(1).optional() }).optional(),
        handler: async (p) => {
          assertOwnerSession('ha.listServices', p?.sessionId);
          return { services: await ha.listServices(p?.sessionId) };
        },
      });
      ctx.registerRpc({
        method: 'ha.callService',
        riskClass: 'admin',
        description: 'Invoke a Home Assistant domain service',
        inputSchema: z.object({
          domain: z.string().min(1),
          service: z.string().min(1),
          data: z.record(z.string(), z.unknown()).optional(),
          returnResponse: z.boolean().optional(),
          sessionId: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('ha.callService', p.sessionId);
          return {
            result: await ha.callService(p.domain, p.service, p.data ?? {}, { returnResponse: p.returnResponse }, p.sessionId),
          };
        },
      });
      ctx.registerRpc({
        method: 'ha.fireEvent',
        riskClass: 'admin',
        description: 'Fire a custom Home Assistant event',
        inputSchema: z.object({
          eventType: z.string().min(1),
          eventData: z.record(z.string(), z.unknown()).optional(),
          sessionId: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('ha.fireEvent', p.sessionId);
          return { result: await ha.fireEvent(p.eventType, p.eventData ?? {}, p.sessionId) };
        },
      });
      ctx.registerTool?.({
        name: 'ha_list_states',
        description: 'List Home Assistant entity states.',
        riskClass: 'network',
        inputSchema: z.object({}),
        activityLabel: () => 'Reading Home Assistant states',
        execute: async (_i, toolCtx) => {
          if (options?.isNonOwnerSession?.(toolCtx?.sessionId ?? '')) {
            return {
              output: 'Refused ha_list_states: non-owner / peer-exposed session cannot access owner Home Assistant.',
              isError: true,
            };
          }
          const states = await ha.listStates(toolCtx.sessionId);
          return { output: states.slice(0, 60).map((s) => `- ${s.entity_id}: ${s.state}`).join('\n') || '(no entities)', detail: `${states.length} entities` };
        },
      });
      ctx.registerTool?.({
        name: 'ha_call_service',
        description: 'Invoke a Home Assistant domain service (e.g. light.turn_on).',
        riskClass: 'network',
        inputSchema: z.object({
          domain: z.string().min(1),
          service: z.string().min(1),
          data: z.record(z.string(), z.unknown()).optional(),
          returnResponse: z.boolean().optional(),
        }),
        activityLabel: (i) => `Home Assistant ${(i as { domain?: string; service?: string }).domain ?? ''}.${(i as { service?: string }).service ?? ''}`,
        execute: async (i, toolCtx) => {
          if (options?.isNonOwnerSession?.(toolCtx?.sessionId ?? '')) {
            return {
              output: 'Refused ha_call_service: non-owner / peer-exposed session cannot control owner Home Assistant.',
              isError: true,
            };
          }
          const p = i as { domain: string; service: string; data?: Record<string, unknown>; returnResponse?: boolean };
          const res = await ha.callService(p.domain, p.service, p.data ?? {}, { returnResponse: p.returnResponse }, toolCtx.sessionId);
          return { output: JSON.stringify(res).slice(0, 1000), detail: `${p.domain}.${p.service}` };
        },
      });
    },
    dispose() {
      client?.clear();
      if (typeof clientOrFactory === 'function') client = null;
    },
  });
}
