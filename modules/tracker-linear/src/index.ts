import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  isCloudMetadataHost,
  isRestrictedHost,
  pinnedHttpRequestAnyAddress,
  readBoundedTextStrict,
  resolveSafeServiceDestination,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';

export interface LinearIssueRecord {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly state: string;
  readonly url: string;
}

export type LinearFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const MAX_LINEAR_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_LINEAR_ERROR_CHARS = 512;
const TEAM_KEY_RE = /^[A-Z0-9_-]{1,20}$/;
const UNRESOLVED_TOKEN_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
const UNRESOLVED_URL_REF_RE = /(?:^|[\s=,;:'"])(?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;

function assertResolvedToken(raw: string | undefined, envKey: string): string {
  if (raw !== undefined && /[\r\n\0]/.test(raw)) {
    throw new Error(`${envKey} contains invalid control characters`);
  }
  const token = raw?.trim();
  if (!token) throw new Error(`${envKey} is not configured`);
  if (UNRESOLVED_TOKEN_REF_RE.test(token)) {
    throw new Error(`${envKey} contains an unresolved secret reference`);
  }
  return token;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function validateLinearUrl(raw: string): string {
  if (/[\r\n\0]/.test(raw)) {
    throw new Error('LINEAR_API_URL contains invalid control characters');
  }
  if (UNRESOLVED_URL_REF_RE.test(raw.trim())) {
    throw new Error('LINEAR_API_URL contains an unresolved secret reference');
  }
  const safe = assertSafeServiceBaseUrl(raw, 'Linear API URL', { preserveTrailingSlash: true });
  const parsed = new URL(safe);
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname;
    const isIpLiteral = /^[\d.]+$/.test(host) || host.includes(':');
    if (isIpLiteral && (!isRestrictedHost(host) || isCloudMetadataHost(host))) {
      throw new Error(`Refusing to send Linear API key over cleartext http:// to public host "${host}"; use https://`);
    }
  }
  return safe;
}

export interface LinearTrackerServiceOptions {
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly vaultSecretResolver?: ((key: string) => string | undefined) | undefined;
  readonly hasVaultKey?: ((key: string) => boolean) | undefined;
}

export class LinearTrackerService {
  constructor(
    private readonly fetchImpl: LinearFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    private readonly options?: LinearTrackerServiceOptions,
  ) {}

  private async resolveDestination(rawUrl: string): Promise<ResolvedDestination> {
    const safeUrl = validateLinearUrl(rawUrl);
    if (this.fetchImpl === fetch || this.options?.dnsLookupFn) {
      return resolveSafeServiceDestination(safeUrl, 'Linear API URL', {
        preserveTrailingSlash: true,
        ...(this.options?.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
      });
    }
    return { url: new URL(safeUrl), addresses: [] };
  }

  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const vaultHasKey = Boolean(this.options?.hasVaultKey?.('LINEAR_API_KEY'));
    const rawVaultKey = this.options?.vaultSecretResolver?.('LINEAR_API_KEY');
    const rawEnvKey = this.env['LINEAR_API_KEY'];
    if (rawVaultKey !== undefined && /[\r\n\0]/.test(rawVaultKey)) {
      throw new Error('LINEAR_API_KEY contains invalid control characters');
    }
    const vaultKey = rawVaultKey?.trim();
    if (vaultHasKey && !vaultKey) {
      throw new Error('LINEAR_API_KEY is configured in the vault but could not be resolved (check external secret provider)');
    }
    const keyFromVault = Boolean(vaultKey);
    const apiKey = assertResolvedToken(keyFromVault ? rawVaultKey : rawEnvKey, 'LINEAR_API_KEY');
    const vaultHasUrl = Boolean(this.options?.hasVaultKey?.('LINEAR_API_URL'));
    const rawVaultUrl = this.options?.vaultSecretResolver?.('LINEAR_API_URL');
    const rawEnvUrl = this.env['LINEAR_API_URL'];
    if (rawVaultUrl !== undefined && /[\r\n\0]/.test(rawVaultUrl)) {
      throw new Error('LINEAR_API_URL contains invalid control characters');
    }
    const vaultUrl = rawVaultUrl?.trim();
    if (vaultHasUrl && !vaultUrl) {
      throw new Error(
        'LINEAR_API_URL is configured in the vault but could not be resolved (check external secret provider); refusing to fall back to https://api.linear.app/graphql',
      );
    }
    const envUrl = rawEnvUrl?.trim();
    if (keyFromVault && !vaultUrl && envUrl) {
      throw new Error(
        'Refusing to send vault-stored LINEAR_API_KEY to ambient process.env LINEAR_API_URL; store LINEAR_API_URL in the encrypted vault or unset ambient LINEAR_API_URL.',
      );
    }
    if (!keyFromVault && !vaultUrl && rawEnvUrl !== undefined && /[\r\n\0]/.test(rawEnvUrl)) {
      throw new Error('LINEAR_API_URL contains invalid control characters');
    }
    const selectedRawUrl = keyFromVault ? rawVaultUrl : (vaultUrl ? rawVaultUrl : rawEnvUrl);
    const rawUrl = selectedRawUrl?.trim() ? selectedRawUrl : 'https://api.linear.app/graphql';
    try {
      const dest = await this.resolveDestination(rawUrl);
      if (dest.url.protocol === 'http:') {
        const isPrivateTarget = dest.addresses.length > 0
          ? dest.addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))
          : isRestrictedHost(dest.url.hostname) && !isCloudMetadataHost(dest.url.hostname);
        if (!isPrivateTarget) {
          throw new Error(
            `Refusing to send Linear API key over cleartext http:// to public host "${dest.url.hostname}"; use https://`,
          );
        }
      }
      const headers: Record<string, string> = {
        authorization: apiKey,
        'content-type': 'application/json',
      };
      const bodyStr = JSON.stringify({ query, variables });
      const signal = AbortSignal.timeout(15_000);
      const resp = this.fetchImpl === fetch && dest.addresses.length > 0
        ? await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
            method: 'POST',
            headers,
            signal,
            body: bodyStr,
          })
        : await this.fetchImpl(dest.url.toString(), {
            method: 'POST',
            redirect: 'error',
            headers,
            signal,
            body: bodyStr,
          });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`Linear API redirect rejected: HTTP ${resp.status}`);
      }
      const rawText = await readBoundedTextStrict(resp, MAX_LINEAR_RESPONSE_BYTES, 'Linear response');
      let rawParsed: unknown = {};
      if (rawText.trim()) {
        try {
          rawParsed = JSON.parse(rawText);
        } catch {
          if (!resp.ok) throw new Error(`Linear API error: HTTP ${resp.status}`);
          throw new Error('Linear API returned malformed JSON');
        }
      }
      const parsed = (rawParsed && typeof rawParsed === 'object' && !Array.isArray(rawParsed) ? rawParsed : {}) as {
        data?: unknown;
        errors?: unknown;
      };
      if (!resp.ok || (Array.isArray(parsed.errors) && parsed.errors.length > 0)) {
        const rawMsg = Array.isArray(parsed.errors)
          ? parsed.errors
              .map((e) => (e && typeof e === 'object' && typeof (e as { message?: unknown }).message === 'string' ? (e as { message: string }).message : ''))
              .filter(Boolean)
              .join('; ') || `HTTP ${resp.status}`
          : `HTTP ${resp.status}`;
        const safeRawMsg = redactLocalText(rawMsg, [apiKey]);
        const msg = safeRawMsg.length > MAX_LINEAR_ERROR_CHARS
          ? `${safeRawMsg.slice(0, MAX_LINEAR_ERROR_CHARS)}…`
          : safeRawMsg;
        throw new Error(`Linear API error: ${msg}`);
      }
      return redactValue(parsed.data ?? {}, 'local', { secretValues: [apiKey] }) as T;
    } catch (err) {
      throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [apiKey]));
    }
  }

  async listIssues(input: { readonly teamKey?: string | undefined; readonly limit?: number | undefined } = {}): Promise<LinearIssueRecord[]> {
    const first = Math.max(1, Math.min(100, Math.floor(Number.isFinite(input.limit) ? input.limit! : 25)));
    let filter: Record<string, unknown> | undefined;
    if (input.teamKey !== undefined) {
      const key = input.teamKey.trim().toUpperCase();
      if (!TEAM_KEY_RE.test(key)) throw new Error(`Invalid Linear teamKey: "${redactLocalText(input.teamKey)}"`);
      filter = { team: { key: { eq: key } } };
    }
    const query = `query ListIssues($first: Int!, $filter: IssueFilter) {
      issues(first: $first, filter: $filter) {
        nodes { id identifier title url state { name } }
      }
    }`;
    const data = await this.graphql<unknown>(query, { first, filter });
    const issuesObj = isRecord(data) && isRecord(data['issues']) ? data['issues'] : undefined;
    const nodes = Array.isArray(issuesObj?.['nodes']) ? issuesObj['nodes'].filter(isRecord) : [];
    return nodes.map((n) => {
      const stateObj = isRecord(n['state']) ? n['state'] : {};
      return {
        id: String(n['id'] ?? ''),
        identifier: String(n['identifier'] ?? ''),
        title: String(n['title'] ?? ''),
        state: String(stateObj['name'] ?? ''),
        url: String(n['url'] ?? ''),
      };
    });
  }

  async createIssue(input: {
    readonly teamId: string;
    readonly title: string;
    readonly description?: string | undefined;
    readonly priority?: number | undefined;
  }): Promise<LinearIssueRecord> {
    const mutation = `mutation CreateIssue($input: IssueCreateInput!) {
      issueCreate(input: $input) {
        success
        issue { id identifier title url state { name } }
      }
    }`;
    const data = await this.graphql<unknown>(mutation, {
      input: {
        teamId: input.teamId.trim(),
        title: input.title.trim(),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
      },
    });
    const issueCreate = isRecord(data) && isRecord(data['issueCreate']) ? data['issueCreate'] : undefined;
    const issue = issueCreate?.['success'] === true && isRecord(issueCreate['issue']) ? issueCreate['issue'] : undefined;
    if (!issue) {
      throw new Error('Linear issueCreate did not succeed');
    }
    const stateObj = isRecord(issue['state']) ? issue['state'] : {};
    return {
      id: String(issue['id'] ?? ''),
      identifier: String(issue['identifier'] ?? ''),
      title: String(issue['title'] ?? input.title),
      state: String(stateObj['name'] ?? ''),
      url: String(issue['url'] ?? ''),
    };
  }

  async updateIssue(input: {
    readonly id: string;
    readonly title?: string | undefined;
    readonly description?: string | undefined;
    readonly stateId?: string | undefined;
  }): Promise<LinearIssueRecord> {
    const mutation = `mutation UpdateIssue($id: String!, $input: IssueUpdateInput!) {
      issueUpdate(id: $id, input: $input) {
        success
        issue { id identifier title url state { name } }
      }
    }`;
    const patch: Record<string, unknown> = {};
    if (input.title !== undefined) patch['title'] = input.title.trim();
    if (input.description !== undefined) patch['description'] = input.description;
    if (input.stateId !== undefined) patch['stateId'] = input.stateId.trim();
    const data = await this.graphql<unknown>(mutation, {
      id: input.id.trim(),
      input: patch,
    });
    const issueUpdate = isRecord(data) && isRecord(data['issueUpdate']) ? data['issueUpdate'] : undefined;
    const issue = issueUpdate?.['success'] === true && isRecord(issueUpdate['issue']) ? issueUpdate['issue'] : undefined;
    if (!issue) {
      throw new Error('Linear issueUpdate did not succeed');
    }
    const stateObj = isRecord(issue['state']) ? issue['state'] : {};
    return {
      id: String(issue['id'] ?? input.id),
      identifier: String(issue['identifier'] ?? ''),
      title: String(issue['title'] ?? ''),
      state: String(stateObj['name'] ?? ''),
      url: String(issue['url'] ?? ''),
    };
  }
}

export interface LinearTrackerModuleOptions {
  readonly exposure?: {
    record(sessionId: string, surface: string, origin: string): void;
    isExposed?(sessionId: string): boolean;
    hasAnyExposed?(): boolean;
  } | undefined;
  readonly taintLedger?: { recordRead(sessionId: string, surface: string, origin: string, text: string): unknown } | undefined;
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly isSessionExposed?: ((sessionId: string) => boolean) | undefined;
  readonly hasAnyExposedSession?: (() => boolean) | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
}

export function createLinearTrackerModule(
  service = new LinearTrackerService(),
  options?: LinearTrackerModuleOptions,
): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'tracker-linear',
      name: 'Linear Issue Tracker',
      version: '4.0.0',
      kind: 'tool-pack',
      description: 'List, create, and update Linear issues via the Linear GraphQL API',
      capabilities: ['linear.issues.list', 'linear.issues.create', 'linear.issues.update'],
    },
    setup(ctx) {
      const isVerifiedSession = (sid: string): boolean =>
        Boolean(options?.isKnownSession?.(sid));
      const assertOwnerSession = (method: string, sessionId?: string): string | undefined => {
        const normalized = sessionId !== undefined ? sessionId.trim() : undefined;
        if (sessionId !== undefined && !normalized) {
          throw new Error('sessionId cannot be empty or whitespace-only.');
        }
        const callerSessionId = options?.resolveCallerSessionId?.()?.trim() || undefined;
        if (callerSessionId !== undefined && normalized !== undefined && normalized !== callerSessionId) {
          throw new Error(
            `Refused ${method}: sessionId "${normalized}" does not match caller session "${callerSessionId}".`,
          );
        }
        const effectiveSessionId = normalized ?? callerSessionId;
        if (options?.isNonOwnerSession?.(effectiveSessionId ?? '')) {
          throw new Error(
            `Refused ${method}: non-owner / peer-exposed session "${effectiveSessionId || '(unattributed)'}" cannot access owner Linear credentials.`,
          );
        }
        if (effectiveSessionId && options?.isKnownSession && !isVerifiedSession(effectiveSessionId)) {
          throw new Error(`Refused ${method}: unknown or closed sessionId "${effectiveSessionId}".`);
        }
        return effectiveSessionId;
      };
      const assertNotExposed = (method: string, effectiveSessionId?: string): void => {
        const normalized = effectiveSessionId?.trim() ?? '';
        const checkSessionExposed =
          options?.isSessionExposed
          ?? (options?.exposure?.isExposed ? (sid: string) => options.exposure!.isExposed!(sid) : undefined);
        const checkAnyExposed =
          options?.hasAnyExposedSession
          ?? (options?.exposure?.hasAnyExposed ? () => options.exposure!.hasAnyExposed!() : undefined);
        if (normalized) {
          if (checkSessionExposed?.(normalized)) {
            throw new Error(
              `Refused ${method}: session "${normalized}" has been exposed to untrusted external content; refusing external Linear mutation.`,
            );
          }
          if (checkAnyExposed?.() && !isVerifiedSession(normalized)) {
            throw new Error(
              `Refused ${method}: unverified sessionId "${normalized}" cannot bypass active untrusted exposure.`,
            );
          }
          if (options?.isKnownSession && !isVerifiedSession(normalized)) {
            throw new Error(`Refused ${method}: unknown or closed sessionId "${normalized}".`);
          }
        } else if (checkSessionExposed?.('') || checkAnyExposed?.()) {
          throw new Error(
            `Refused ${method}: unattributed call while another session is exposed to untrusted external content; supply a clean sessionId.`,
          );
        }
      };
      const recordRead = (sessionId: string | undefined, origin: string, text: string): void => {
        const sid = sessionId?.trim();
        if (!sid || !text) return;
        if (options?.isKnownSession && !isVerifiedSession(sid)) return;
        options?.exposure?.record(sid, 'linear', origin);
        options?.taintLedger?.recordRead(sid, 'linear', origin, text);
      };
      ctx.registerRpc({
        method: 'linear.issues.list',
        riskClass: 'network',
        description: 'List Linear issues optionally filtered by team key',
        inputSchema: z.object({
          teamKey: z.string().max(20).optional(),
          limit: z.number().int().min(1).max(100).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }).optional(),
        handler: async (p) => {
          const sid = assertOwnerSession('linear.issues.list', p?.sessionId);
          const issues = await service.listIssues(p ?? {});
          if (issues.length > 0) {
            const summary = issues
              .map((iss) => `${iss.identifier} [${iss.state}] ${iss.title} ${iss.url}`)
              .join('\n');
            recordRead(sid, `linear:${p?.teamKey?.trim() || 'all'}`, summary);
          }
          return { issues };
        },
      });
      ctx.registerRpc({
        method: 'linear.issues.create',
        riskClass: 'network',
        description: 'Create a Linear issue',
        inputSchema: z.object({
          teamId: z.string().trim().min(1).max(128),
          title: z.string().trim().min(1).max(512),
          description: z.string().max(65_536).optional(),
          priority: z.number().int().min(0).max(4).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sid = assertOwnerSession('linear.issues.create', p.sessionId);
          assertNotExposed('linear.issues.create', sid);
          return service.createIssue(p);
        },
      });
      ctx.registerRpc({
        method: 'linear.issues.update',
        riskClass: 'network',
        description: 'Update a Linear issue',
        inputSchema: z.object({
          id: z.string().trim().min(1).max(128),
          title: z.string().trim().min(1).max(512).optional(),
          description: z.string().max(65_536).optional(),
          stateId: z.string().trim().min(1).max(128).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sid = assertOwnerSession('linear.issues.update', p.sessionId);
          assertNotExposed('linear.issues.update', sid);
          const updated = await service.updateIssue(p);
          const summary = `${updated.identifier} [${updated.state}] ${updated.title} ${updated.url}`.trim();
          recordRead(sid, `linear:issue:${updated.id || p.id}`, summary);
          return updated;
        },
      });
      ctx.registerTool?.({
        name: 'linear_issues',
        description: 'List or search Linear issues.',
        riskClass: 'network',
        inputSchema: z.object({ teamKey: z.string().max(20).optional(), limit: z.number().int().min(1).max(50).optional() }),
        activityLabel: () => 'Querying Linear issues',
        execute: async (i, toolCtx) => {
          const toolSessionId = toolCtx?.sessionId?.trim() ?? '';
          const callerSessionId = options?.resolveCallerSessionId?.()?.trim() ?? '';
          if (callerSessionId && toolSessionId && toolSessionId !== callerSessionId) {
            return {
              output: `Refused linear_issues: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`,
              isError: true,
            };
          }
          const effectiveSessionId = toolSessionId || callerSessionId;
          if (options?.isNonOwnerSession?.(effectiveSessionId)) {
            return {
              output: 'Refused linear_issues: non-owner / peer-exposed session cannot access owner Linear credentials.',
              isError: true,
            };
          }
          if (effectiveSessionId && options?.isKnownSession && !isVerifiedSession(effectiveSessionId)) {
            return {
              output: `Refused linear_issues: unknown or closed sessionId "${effectiveSessionId}".`,
              isError: true,
            };
          }
          const p = i as { teamKey?: string; limit?: number };
          const issues = await service.listIssues(p);
          const output = issues.map((x) => `- ${x.identifier} [${x.state}]: ${x.title}`).join('\n') || '(no issues)';
          if (effectiveSessionId) {
            recordRead(effectiveSessionId, `linear:${p.teamKey?.trim() || 'all'}`, output);
          }
          return { output, detail: `${issues.length} issues` };
        },
      });
    },
  });
}
