import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  isCloudMetadataHost,
  isRestrictedHost,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafeServiceDestination,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';

export interface AzureDevOpsPullRequest {
  readonly pullRequestId: number;
  readonly title: string;
  readonly status: string;
  readonly url: string;
  readonly sourceRefName: string;
  readonly targetRefName: string;
  readonly createdBy: string;
}

export interface AzureDevOpsWorkItem {
  readonly id: number;
  readonly title: string;
  readonly state: string;
  readonly workItemType: string;
  readonly url: string;
}

export interface AzureDevOpsSecretStorePort {
  get?(key: string): string | undefined;
  set(key: string, value: string, scope?: 'daemon-needed' | 'surface-local'): void;
}

export type AzureDevOpsFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const AZDO_SEGMENT_RE = /^[A-Za-z0-9._ -]{1,128}$/;
const AZDO_PR_STATUSES: ReadonlySet<string> = new Set(['active', 'abandoned', 'completed', 'all']);
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const MAX_AZDO_RESPONSE_BYTES = 2 * 1024 * 1024;
const UNRESOLVED_TOKEN_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
const UNRESOLVED_URL_REF_RE = /(?:^|[\s=,;:'"])(?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function assertSegment(raw: string, label: string): string {
  const s = raw.trim();
  if (!AZDO_SEGMENT_RE.test(s) || s === '.' || s === '..' || s.includes('..')) {
    throw new Error(`Invalid Azure DevOps ${label}: "${redactLocalText(raw).slice(0, 120)}"`);
  }
  return encodeURIComponent(s);
}

function normalizeGitRef(branch: string): string {
  const clean = branch.trim();
  if (!clean || /[\r\n\0]/.test(clean) || clean.includes('..')) {
    throw new Error(`Invalid Azure DevOps git ref: "${redactLocalText(branch).slice(0, 120)}"`);
  }
  return clean.startsWith('refs/') ? clean : `refs/heads/${clean}`;
}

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

function validateAzureDevOpsBaseUrl(raw: string): string {
  if (/[\r\n\0]/.test(raw)) {
    throw new Error('AZURE_DEVOPS_API_BASE contains invalid control characters');
  }
  if (UNRESOLVED_URL_REF_RE.test(raw.trim())) {
    throw new Error('AZURE_DEVOPS_API_BASE contains an unresolved secret reference');
  }
  const safe = assertSafeServiceBaseUrl(raw, 'Azure DevOps API base');
  const parsed = new URL(safe);
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname;
    const isIpLiteral = /^[\d.]+$/.test(host) || host.includes(':');
    if (isIpLiteral && (!isRestrictedHost(host) || isCloudMetadataHost(host))) {
      throw new Error(`Refusing to send Azure DevOps PAT over cleartext http:// to public host "${host}"; use https://`);
    }
  }
  return safe;
}

/**
 * Constant-time Azure DevOps webhook verification supporting BOTH:
 * - HMAC-SHA256 (`sha256=<64-hex>` header over `rawBody`)
 * - Shared-secret header (`timingSafeEqual` on SHA-256 digests so secret length never leaks).
 */
export function verifyAzureDevOpsWebhook(input: {
  readonly secret: string;
  readonly rawBody?: string | undefined;
  readonly signatureHeader?: string | undefined;
  readonly sharedSecretHeader?: string | undefined;
}): boolean {
  const cleanSecret = input.secret.trim();
  if (!cleanSecret) return false;

  if (input.signatureHeader !== undefined && input.signatureHeader.trim() !== '') {
    if (typeof input.rawBody !== 'string') return false;
    const cleanHeader = input.signatureHeader.trim();
    if (!cleanHeader.toLowerCase().startsWith('sha256=')) return false;
    const providedHex = cleanHeader.slice('sha256='.length).trim();
    if (!HEX_64_RE.test(providedHex)) return false;
    const expectedHex = createHmac('sha256', cleanSecret)
      .update(input.rawBody, 'utf8')
      .digest('hex');
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    const providedBuf = Buffer.from(providedHex, 'hex');
    if (expectedBuf.length !== providedBuf.length) return false;
    return timingSafeEqual(expectedBuf, providedBuf);
  }

  if (input.sharedSecretHeader !== undefined && input.sharedSecretHeader.trim() !== '') {
    const expectedDigest = createHash('sha256').update(cleanSecret, 'utf8').digest();
    const providedDigest = createHash('sha256').update(input.sharedSecretHeader.trim(), 'utf8').digest();
    return timingSafeEqual(expectedDigest, providedDigest);
  }

  return false;
}

export interface AzureDevOpsForgeServiceOptions {
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly vaultSecretResolver?: ((key: string) => string | undefined) | undefined;
  readonly hasVaultKey?: ((key: string) => boolean) | undefined;
  readonly secretStore?: AzureDevOpsSecretStorePort | undefined;
  readonly apiBase?: string | undefined;
}

export class AzureDevOpsForgeService {
  private configuredApiBase?: string | undefined;

  constructor(
    private readonly fetchImpl: AzureDevOpsFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    private readonly options?: AzureDevOpsForgeServiceOptions,
  ) {
    if (options?.apiBase) {
      this.configuredApiBase = validateAzureDevOpsBaseUrl(options.apiBase);
    }
  }

  configure(input: {
    readonly pat?: string | undefined;
    readonly webhookSecret?: string | undefined;
    readonly apiBase?: string | undefined;
  }): { readonly configuredPat: boolean; readonly configuredWebhookSecret: boolean; readonly apiBase?: string | undefined } {
    const secrets = this.options?.secretStore;
    let configuredPat = false;
    let configuredWebhookSecret = false;
    if (input.pat !== undefined) {
      const cleanPat = assertResolvedToken(input.pat, 'AZURE_DEVOPS_PAT');
      if (!secrets) throw new Error('Vault secretStore is required to persist AZURE_DEVOPS_PAT');
      secrets.set('AZURE_DEVOPS_PAT', cleanPat, 'daemon-needed');
      configuredPat = true;
    }
    if (input.webhookSecret !== undefined) {
      const cleanSecret = assertResolvedToken(input.webhookSecret, 'AZURE_DEVOPS_WEBHOOK_SECRET');
      if (!secrets) throw new Error('Vault secretStore is required to persist AZURE_DEVOPS_WEBHOOK_SECRET');
      secrets.set('AZURE_DEVOPS_WEBHOOK_SECRET', cleanSecret, 'daemon-needed');
      configuredWebhookSecret = true;
    }
    if (input.apiBase !== undefined) {
      const cleanApiBase = validateAzureDevOpsBaseUrl(input.apiBase);
      if (!secrets) throw new Error('Vault secretStore is required to persist AZURE_DEVOPS_API_BASE');
      secrets.set('AZURE_DEVOPS_API_BASE', cleanApiBase, 'daemon-needed');
      this.configuredApiBase = cleanApiBase;
    }
    return {
      configuredPat,
      configuredWebhookSecret,
      ...(this.configuredApiBase ? { apiBase: this.configuredApiBase } : {}),
    };
  }

  private resolveSecret(key: 'AZURE_DEVOPS_PAT' | 'AZURE_DEVOPS_WEBHOOK_SECRET'): {
    readonly value: string;
    readonly fromVault: boolean;
  } {
    const vaultHas = Boolean(this.options?.hasVaultKey?.(key));
    const rawVault = this.options?.vaultSecretResolver
      ? this.options.vaultSecretResolver(key)
      : this.options?.secretStore?.get?.(key);
    const rawEnv = this.env[key];
    if (rawVault !== undefined && /[\r\n\0]/.test(rawVault)) {
      throw new Error(`${key} contains invalid control characters`);
    }
    const vaultVal = rawVault?.trim();
    if (vaultHas && !vaultVal) {
      throw new Error(`${key} is configured in the vault but could not be resolved (check external secret provider)`);
    }
    const fromVault = Boolean(vaultVal);
    const value = assertResolvedToken(fromVault ? rawVault : rawEnv, key);
    return { value, fromVault };
  }

  private async resolveDestination(rawBase: string): Promise<ResolvedDestination> {
    const safeBase = validateAzureDevOpsBaseUrl(rawBase);
    if (this.fetchImpl === fetch || this.options?.dnsLookupFn) {
      return resolveSafeServiceDestination(safeBase, 'Azure DevOps API base', {
        ...(this.options?.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
      });
    }
    return { url: new URL(safeBase), addresses: [] };
  }

  private async request<T>(path: string, init?: { readonly method?: string; readonly body?: unknown }): Promise<T> {
    const { value: pat, fromVault: patFromVault } = this.resolveSecret('AZURE_DEVOPS_PAT');
    const vaultHasBase = Boolean(this.options?.hasVaultKey?.('AZURE_DEVOPS_API_BASE'));
    const rawVaultBase = this.options?.vaultSecretResolver
      ? this.options.vaultSecretResolver('AZURE_DEVOPS_API_BASE')
      : this.options?.secretStore?.get?.('AZURE_DEVOPS_API_BASE');
    if (rawVaultBase !== undefined && /[\r\n\0]/.test(rawVaultBase)) {
      throw new Error('AZURE_DEVOPS_API_BASE contains invalid control characters');
    }
    const vaultBase = rawVaultBase?.trim();
    if (vaultHasBase && !vaultBase) {
      throw new Error(
        'AZURE_DEVOPS_API_BASE is configured in the vault but could not be resolved (check external secret provider); refusing to fall back to https://dev.azure.com',
      );
    }
    const rawEnvBase = this.env['AZURE_DEVOPS_API_BASE'];
    const envBase = rawEnvBase?.trim();
    const effectiveConfiguredBase = this.configuredApiBase ?? (vaultBase ? rawVaultBase : undefined);
    if (patFromVault && !effectiveConfiguredBase && envBase) {
      throw new Error(
        'Refusing to send vault-stored AZURE_DEVOPS_PAT to ambient process.env AZURE_DEVOPS_API_BASE; store AZURE_DEVOPS_API_BASE in the encrypted vault or unset ambient AZURE_DEVOPS_API_BASE.',
      );
    }
    if (!patFromVault && !effectiveConfiguredBase && rawEnvBase !== undefined && /[\r\n\0]/.test(rawEnvBase)) {
      throw new Error('AZURE_DEVOPS_API_BASE contains invalid control characters');
    }
    const selectedRawBase = effectiveConfiguredBase ?? (patFromVault ? undefined : rawEnvBase);
    const rawBase = selectedRawBase?.trim() ? selectedRawBase : 'https://dev.azure.com';
    const basicAuth = Buffer.from(`:${pat}`, 'utf8').toString('base64');
    try {
      const dest = await this.resolveDestination(rawBase);
      if (dest.url.protocol === 'http:') {
        const isPrivateTarget = dest.addresses.length > 0
          ? dest.addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))
          : isRestrictedHost(dest.url.hostname) && !isCloudMetadataHost(dest.url.hostname);
        if (!isPrivateTarget) {
          throw new Error(
            `Refusing to send Azure DevOps PAT over cleartext http:// to public host "${dest.url.hostname}"; use https://`,
          );
        }
      }
      const baseUrl = `${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}`;
      const targetUrl = new URL(`${baseUrl}${path}`);
      const headers: Record<string, string> = {
        authorization: `Basic ${basicAuth}`,
        'content-type': 'application/json',
        accept: 'application/json',
      };
      const bodyStr = init?.body !== undefined ? JSON.stringify(init.body) : undefined;
      const signal = AbortSignal.timeout(15_000);
      const resp = this.fetchImpl === fetch && dest.addresses.length > 0
        ? await pinnedHttpRequestAnyAddress(targetUrl, dest.addresses, {
            method: init?.method ?? 'GET',
            headers,
            signal,
            ...(bodyStr !== undefined ? { body: bodyStr } : {}),
          })
        : await this.fetchImpl(targetUrl.toString(), {
            method: init?.method ?? 'GET',
            redirect: 'error',
            headers,
            signal,
            ...(bodyStr !== undefined ? { body: bodyStr } : {}),
          });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`Azure DevOps API redirect rejected: HTTP ${resp.status}`);
      }
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`Azure DevOps API failed: HTTP ${resp.status}`);
      }
      const json = await readBoundedJsonStrict(resp, MAX_AZDO_RESPONSE_BYTES, 'Azure DevOps response');
      return redactValue(json, 'local', { secretValues: [pat, basicAuth] }) as T;
    } catch (err) {
      throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [pat, basicAuth]));
    }
  }

  verifyWebhook(input: {
    readonly rawBody?: string | undefined;
    readonly signatureHeader?: string | undefined;
    readonly sharedSecretHeader?: string | undefined;
  }): boolean {
    const { value: secret } = this.resolveSecret('AZURE_DEVOPS_WEBHOOK_SECRET');
    return verifyAzureDevOpsWebhook({ ...input, secret });
  }

  async listPullRequests(
    organization: string,
    project: string,
    repository: string,
    status: 'active' | 'abandoned' | 'completed' | 'all' = 'active',
  ): Promise<AzureDevOpsPullRequest[]> {
    const org = assertSegment(organization, 'organization');
    const proj = assertSegment(project, 'project');
    const repo = assertSegment(repository, 'repository');
    if (typeof status !== 'string' || !AZDO_PR_STATUSES.has(status)) {
      throw new Error(`Invalid Azure DevOps PR status: "${redactLocalText(String(status))}"`);
    }
    const data = await this.request<unknown>(
      `/${org}/${proj}/_apis/git/repositories/${repo}/pullrequests?searchCriteria.status=${encodeURIComponent(status)}&api-version=7.1`,
    );
    const items = isRecord(data) && Array.isArray(data['value']) ? data['value'].filter(isRecord) : [];
    return items.map((r) => {
      const createdBy = isRecord(r['createdBy']) ? r['createdBy'] : {};
      return {
        pullRequestId: Number(r['pullRequestId'] ?? 0),
        title: String(r['title'] ?? ''),
        status: String(r['status'] ?? ''),
        url: String(r['url'] ?? ''),
        sourceRefName: String(r['sourceRefName'] ?? ''),
        targetRefName: String(r['targetRefName'] ?? ''),
        createdBy: String(createdBy['displayName'] ?? createdBy['uniqueName'] ?? ''),
      };
    });
  }

  async createPullRequest(input: {
    readonly organization: string;
    readonly project: string;
    readonly repository: string;
    readonly title: string;
    readonly sourceBranch: string;
    readonly targetBranch: string;
    readonly description?: string | undefined;
  }): Promise<AzureDevOpsPullRequest> {
    const org = assertSegment(input.organization, 'organization');
    const proj = assertSegment(input.project, 'project');
    const repo = assertSegment(input.repository, 'repository');
    const sourceRefName = normalizeGitRef(input.sourceBranch);
    const targetRefName = normalizeGitRef(input.targetBranch);
    const raw = await this.request<unknown>(
      `/${org}/${proj}/_apis/git/repositories/${repo}/pullrequests?api-version=7.1`,
      {
        method: 'POST',
        body: {
          title: input.title,
          sourceRefName,
          targetRefName,
          ...(input.description !== undefined ? { description: input.description } : {}),
        },
      },
    );
    const r = isRecord(raw) ? raw : {};
    const createdBy = isRecord(r['createdBy']) ? r['createdBy'] : {};
    return {
      pullRequestId: Number(r['pullRequestId'] ?? 0),
      title: String(r['title'] ?? input.title),
      status: String(r['status'] ?? 'active'),
      url: String(r['url'] ?? ''),
      sourceRefName: String(r['sourceRefName'] ?? sourceRefName),
      targetRefName: String(r['targetRefName'] ?? targetRefName),
      createdBy: String(createdBy['displayName'] ?? createdBy['uniqueName'] ?? ''),
    };
  }

  async listWorkItems(
    organization: string,
    project: string,
    options?: { readonly top?: number | undefined; readonly state?: string | undefined },
  ): Promise<AzureDevOpsWorkItem[]> {
    const org = assertSegment(organization, 'organization');
    const proj = assertSegment(project, 'project');
    const top = Math.max(1, Math.min(200, Math.floor(options?.top ?? 50)));
    const safeState = options?.state?.trim();
    if (safeState && !/^[A-Za-z0-9 _-]{1,64}$/.test(safeState)) {
      throw new Error(`Invalid Azure DevOps work item state: "${redactLocalText(safeState)}"`);
    }
    const stateClause = safeState ? ` AND [System.State] = '${safeState}'` : '';
    const wiql = `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project${stateClause} ORDER BY [System.ChangedDate] DESC`;
    const queryRes = await this.request<unknown>(
      `/${org}/${proj}/_apis/wit/wiql?$top=${top}&api-version=7.1`,
      { method: 'POST', body: { query: wiql } },
    );
    const refs = isRecord(queryRes) && Array.isArray(queryRes['workItems'])
      ? queryRes['workItems'].filter(isRecord)
      : [];
    const ids = refs
      .map((r) => Number(r['id'] ?? 0))
      .filter((id) => Number.isInteger(id) && id > 0)
      .slice(0, top);
    if (ids.length === 0) return [];

    const batchRes = await this.request<unknown>(
      `/${org}/${proj}/_apis/wit/workitems?ids=${ids.join(',')}&api-version=7.1`,
    );
    const items = isRecord(batchRes) && Array.isArray(batchRes['value'])
      ? batchRes['value'].filter(isRecord)
      : [];
    return items.map((item) => {
      const fields = isRecord(item['fields']) ? item['fields'] : {};
      return {
        id: Number(item['id'] ?? 0),
        title: String(fields['System.Title'] ?? ''),
        state: String(fields['System.State'] ?? ''),
        workItemType: String(fields['System.WorkItemType'] ?? ''),
        url: String(item['url'] ?? ''),
      };
    });
  }
}

export interface AzureDevOpsModuleOptions {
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

export function createAzureDevOpsForgeModule(
  service = new AzureDevOpsForgeService(),
  options?: AzureDevOpsModuleOptions,
): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'forge-azure-devops',
      name: 'Azure DevOps Forge',
      version: '4.0.0',
      kind: 'forge',
      description: 'Azure DevOps pull requests, work items, and webhook signature verification via REST API 7.1',
      capabilities: [
        'azdo.prs.list',
        'azdo.prs.create',
        'azdo.workItems.list',
        'azdo.webhooks.verify',
        'azdo.configure',
      ],
    },
    setup(ctx) {
      const isVerifiedSession = (sid: string): boolean => Boolean(options?.isKnownSession?.(sid));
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
            `Refused ${method}: non-owner / peer-exposed session "${effectiveSessionId || '(unattributed)'}" cannot access owner Azure DevOps credentials.`,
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
              `Refused ${method}: session "${normalized}" has been exposed to untrusted external content; refusing external Azure DevOps mutation.`,
            );
          }
          if (checkAnyExposed?.() && !isVerifiedSession(normalized)) {
            throw new Error(
              `Refused ${method}: unverified sessionId "${normalized}" cannot bypass active untrusted exposure.`,
            );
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
        options?.exposure?.record(sid, 'azure-devops', origin);
        options?.taintLedger?.recordRead(sid, 'azure-devops', origin, text);
      };

      ctx.registerRpc({
        method: 'azdo.prs.list',
        riskClass: 'network',
        description: 'List Azure DevOps Git pull requests',
        inputSchema: z.object({
          organization: z.string().min(1).max(128),
          project: z.string().min(1).max(128),
          repository: z.string().min(1).max(128),
          status: z.enum(['active', 'abandoned', 'completed', 'all']).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sid = assertOwnerSession('azdo.prs.list', p.sessionId);
          const pullRequests = await service.listPullRequests(p.organization, p.project, p.repository, p.status ?? 'active');
          if (pullRequests.length > 0) {
            const summary = pullRequests
              .map((pr) => `#${pr.pullRequestId} [${pr.status}] ${pr.title} (${pr.sourceRefName}->${pr.targetRefName})`)
              .join('\n');
            recordRead(sid, `azdo:${p.organization.trim()}/${p.project.trim()}/${p.repository.trim()}`, summary);
          }
          return { pullRequests };
        },
      });

      ctx.registerRpc({
        method: 'azdo.prs.create',
        riskClass: 'network',
        description: 'Create an Azure DevOps Git pull request',
        inputSchema: z.object({
          organization: z.string().min(1).max(128),
          project: z.string().min(1).max(128),
          repository: z.string().min(1).max(128),
          title: z.string().trim().min(1).max(512),
          sourceBranch: z.string().trim().min(1).max(256),
          targetBranch: z.string().trim().min(1).max(256),
          description: z.string().max(65_536).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sid = assertOwnerSession('azdo.prs.create', p.sessionId);
          assertNotExposed('azdo.prs.create', sid);
          return service.createPullRequest(p);
        },
      });

      ctx.registerRpc({
        method: 'azdo.workItems.list',
        riskClass: 'network',
        description: 'Query Azure DevOps work items via WIQL',
        inputSchema: z.object({
          organization: z.string().min(1).max(128),
          project: z.string().min(1).max(128),
          top: z.number().int().min(1).max(200).optional(),
          state: z.string().min(1).max(64).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sid = assertOwnerSession('azdo.workItems.list', p.sessionId);
          const workItems = await service.listWorkItems(p.organization, p.project, { top: p.top, state: p.state });
          if (workItems.length > 0) {
            const summary = workItems
              .map((w) => `#${w.id} [${w.workItemType}/${w.state}] ${w.title}`)
              .join('\n');
            recordRead(sid, `azdo:wit:${p.organization.trim()}/${p.project.trim()}`, summary);
          }
          return { workItems };
        },
      });

      ctx.registerRpc({
        method: 'azdo.webhooks.verify',
        riskClass: 'admin',
        description: 'Verify Azure DevOps webhook HMAC-SHA256 signature or shared-secret header',
        inputSchema: z.object({
          rawBody: z.string().optional(),
          signatureHeader: z.string().optional(),
          sharedSecretHeader: z.string().optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('azdo.webhooks.verify');
          return { valid: service.verifyWebhook(p) };
        },
      });

      ctx.registerRpc({
        method: 'azdo.configure',
        riskClass: 'admin',
        description: 'Persist Azure DevOps PAT and webhook secret to encrypted vault and optional custom API base',
        inputSchema: z.object({
          pat: z.string().min(1).max(4_096).optional(),
          webhookSecret: z.string().min(1).max(4_096).optional(),
          apiBase: z.string().url().optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sid = assertOwnerSession('azdo.configure', p.sessionId);
          assertNotExposed('azdo.configure', sid);
          return service.configure(p);
        },
      });

      ctx.registerTool?.({
        name: 'azdo_prs',
        description: 'List Azure DevOps pull requests for organization/project/repository.',
        riskClass: 'network',
        inputSchema: z.object({
          organization: z.string().min(1).max(128),
          project: z.string().min(1).max(128),
          repository: z.string().min(1).max(128),
          status: z.enum(['active', 'abandoned', 'completed', 'all']).optional(),
        }),
        activityLabel: (i) =>
          redactLocalText(
            `Listing Azure DevOps PRs (${(i as { organization?: string }).organization ?? ''}/${(i as { project?: string }).project ?? ''})`,
          ).slice(0, 120),
        execute: async (i, toolCtx) => {
          const toolSessionId = toolCtx?.sessionId?.trim() ?? '';
          const callerSessionId = options?.resolveCallerSessionId?.()?.trim() ?? '';
          if (callerSessionId && toolSessionId && toolSessionId !== callerSessionId) {
            return {
              output: `Refused azdo_prs: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`,
              isError: true,
            };
          }
          const effectiveSessionId = toolSessionId || callerSessionId;
          if (options?.isNonOwnerSession?.(effectiveSessionId)) {
            return {
              output: 'Refused azdo_prs: non-owner / peer-exposed session cannot access owner Azure DevOps credentials.',
              isError: true,
            };
          }
          if (effectiveSessionId && options?.isKnownSession && !isVerifiedSession(effectiveSessionId)) {
            return {
              output: `Refused azdo_prs: unknown or closed sessionId "${effectiveSessionId}".`,
              isError: true,
            };
          }
          const p = i as { organization: string; project: string; repository: string; status?: 'active' | 'abandoned' | 'completed' | 'all' };
          const prs = await service.listPullRequests(p.organization, p.project, p.repository, p.status ?? 'active');
          const output = prs.map((x) => `- #${x.pullRequestId} [${x.status}] ${x.title}`).join('\n') || '(no PRs)';
          if (effectiveSessionId) recordRead(effectiveSessionId, `azdo:${p.organization.trim()}/${p.project.trim()}/${p.repository.trim()}`, output);
          return { output, detail: `${prs.length} PRs` };
        },
      });

      ctx.registerTool?.({
        name: 'azdo_work_items',
        description: 'List Azure DevOps work items for organization/project.',
        riskClass: 'network',
        inputSchema: z.object({
          organization: z.string().min(1).max(128),
          project: z.string().min(1).max(128),
          top: z.number().int().min(1).max(200).optional(),
          state: z.string().min(1).max(64).optional(),
        }),
        activityLabel: (i) =>
          redactLocalText(
            `Listing Azure DevOps work items (${(i as { organization?: string }).organization ?? ''}/${(i as { project?: string }).project ?? ''})`,
          ).slice(0, 120),
        execute: async (i, toolCtx) => {
          const toolSessionId = toolCtx?.sessionId?.trim() ?? '';
          const callerSessionId = options?.resolveCallerSessionId?.()?.trim() ?? '';
          if (callerSessionId && toolSessionId && toolSessionId !== callerSessionId) {
            return {
              output: `Refused azdo_work_items: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`,
              isError: true,
            };
          }
          const effectiveSessionId = toolSessionId || callerSessionId;
          if (options?.isNonOwnerSession?.(effectiveSessionId)) {
            return {
              output: 'Refused azdo_work_items: non-owner / peer-exposed session cannot access owner Azure DevOps credentials.',
              isError: true,
            };
          }
          if (effectiveSessionId && options?.isKnownSession && !isVerifiedSession(effectiveSessionId)) {
            return {
              output: `Refused azdo_work_items: unknown or closed sessionId "${effectiveSessionId}".`,
              isError: true,
            };
          }
          const p = i as { organization: string; project: string; top?: number; state?: string };
          const items = await service.listWorkItems(p.organization, p.project, { top: p.top, state: p.state });
          const output = items.map((w) => `- #${w.id} [${w.workItemType}/${w.state}] ${w.title}`).join('\n') || '(no work items)';
          if (effectiveSessionId) recordRead(effectiveSessionId, `azdo:wit:${p.organization.trim()}/${p.project.trim()}`, output);
          return { output, detail: `${items.length} work items` };
        },
      });
    },
  });
}
