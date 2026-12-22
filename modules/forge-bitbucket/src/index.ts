import { createHmac, timingSafeEqual } from 'node:crypto';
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

export interface BitbucketPullRequest {
  readonly id: number;
  readonly title: string;
  readonly state: string;
  readonly webUrl: string;
  readonly sourceBranch: string;
  readonly targetBranch: string;
  readonly author: string;
}

export interface BitbucketIssue {
  readonly id: number;
  readonly title: string;
  readonly state: string;
  readonly webUrl: string;
  readonly reporter: string;
}

export interface BitbucketSecretStorePort {
  get?(key: string): string | undefined;
  set(key: string, value: string, scope?: 'daemon-needed' | 'surface-local'): void;
}

export type BitbucketFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const SLUG_RE = /^[A-Za-z0-9._-]{1,100}$/;
const BITBUCKET_PR_STATES: ReadonlySet<string> = new Set(['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED', 'ALL']);
const BITBUCKET_ISSUE_STATES: ReadonlySet<string> = new Set([
  'new', 'open', 'resolved', 'on hold', 'invalid', 'duplicate', 'wontfix', 'closed', 'all',
]);
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const MAX_BB_RESPONSE_BYTES = 2 * 1024 * 1024;
const UNRESOLVED_TOKEN_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
const UNRESOLVED_URL_REF_RE = /(?:^|[\s=,;:'"])(?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function assertSlug(raw: string, label: string): string {
  const s = raw.trim();
  if (!SLUG_RE.test(s) || s === '.' || s === '..') {
    throw new Error(`Invalid Bitbucket ${label}: "${redactLocalText(raw).slice(0, 120)}"`);
  }
  return encodeURIComponent(s);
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

function validateBitbucketBaseUrl(raw: string): string {
  if (/[\r\n\0]/.test(raw)) {
    throw new Error('BITBUCKET_API_BASE contains invalid control characters');
  }
  if (UNRESOLVED_URL_REF_RE.test(raw.trim())) {
    throw new Error('BITBUCKET_API_BASE contains an unresolved secret reference');
  }
  const safe = assertSafeServiceBaseUrl(raw, 'Bitbucket API base');
  const parsed = new URL(safe);
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname;
    const isIpLiteral = /^[\d.]+$/.test(host) || host.includes(':');
    if (isIpLiteral && (!isRestrictedHost(host) || isCloudMetadataHost(host))) {
      throw new Error(`Refusing to send Bitbucket token over cleartext http:// to public host "${host}"; use https://`);
    }
  }
  return safe;
}

/**
 * Verify Bitbucket `X-Hub-Signature` (`sha256=<hex>`) using constant-time HMAC-SHA256 comparison.
 */
export function verifyBitbucketWebhookSignature(
  secret: string,
  rawBody: string,
  signatureHeader: string,
): boolean {
  const cleanSecret = secret.trim();
  const cleanHeader = signatureHeader.trim();
  if (!cleanSecret || !cleanHeader) return false;
  const lower = cleanHeader.toLowerCase();
  if (!lower.startsWith('sha256=')) return false;
  const providedHex = cleanHeader.slice('sha256='.length).trim();
  if (!HEX_64_RE.test(providedHex)) return false;
  const expectedHex = createHmac('sha256', cleanSecret).update(rawBody, 'utf8').digest('hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(providedHex, 'hex');
  if (expectedBuf.length !== providedBuf.length) return false;
  return timingSafeEqual(expectedBuf, providedBuf);
}

export interface BitbucketForgeServiceOptions {
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly vaultSecretResolver?: ((key: string) => string | undefined) | undefined;
  readonly hasVaultKey?: ((key: string) => boolean) | undefined;
  readonly secretStore?: BitbucketSecretStorePort | undefined;
  readonly apiBase?: string | undefined;
}

export class BitbucketForgeService {
  private configuredApiBase?: string | undefined;

  constructor(
    private readonly fetchImpl: BitbucketFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    private readonly options?: BitbucketForgeServiceOptions,
  ) {
    if (options?.apiBase) {
      this.configuredApiBase = validateBitbucketBaseUrl(options.apiBase);
    }
  }

  configure(input: {
    readonly token?: string | undefined;
    readonly webhookSecret?: string | undefined;
    readonly apiBase?: string | undefined;
  }): { readonly configuredToken: boolean; readonly configuredWebhookSecret: boolean; readonly apiBase?: string | undefined } {
    const secrets = this.options?.secretStore;
    let configuredToken = false;
    let configuredWebhookSecret = false;
    if (input.token !== undefined) {
      const cleanToken = assertResolvedToken(input.token, 'BITBUCKET_TOKEN');
      if (!secrets) throw new Error('Vault secretStore is required to persist BITBUCKET_TOKEN');
      secrets.set('BITBUCKET_TOKEN', cleanToken, 'daemon-needed');
      configuredToken = true;
    }
    if (input.webhookSecret !== undefined) {
      const cleanSecret = assertResolvedToken(input.webhookSecret, 'BITBUCKET_WEBHOOK_SECRET');
      if (!secrets) throw new Error('Vault secretStore is required to persist BITBUCKET_WEBHOOK_SECRET');
      secrets.set('BITBUCKET_WEBHOOK_SECRET', cleanSecret, 'daemon-needed');
      configuredWebhookSecret = true;
    }
    if (input.apiBase !== undefined) {
      const cleanApiBase = validateBitbucketBaseUrl(input.apiBase);
      if (!secrets) throw new Error('Vault secretStore is required to persist BITBUCKET_API_BASE');
      secrets.set('BITBUCKET_API_BASE', cleanApiBase, 'daemon-needed');
      this.configuredApiBase = cleanApiBase;
    }
    return {
      configuredToken,
      configuredWebhookSecret,
      ...(this.configuredApiBase ? { apiBase: this.configuredApiBase } : {}),
    };
  }

  private resolveSecret(key: 'BITBUCKET_TOKEN' | 'BITBUCKET_WEBHOOK_SECRET'): {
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
    const safeBase = validateBitbucketBaseUrl(rawBase);
    if (this.fetchImpl === fetch || this.options?.dnsLookupFn) {
      return resolveSafeServiceDestination(safeBase, 'Bitbucket API base', {
        ...(this.options?.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
      });
    }
    return { url: new URL(safeBase), addresses: [] };
  }

  private async request<T>(path: string, init?: { readonly method?: string; readonly body?: unknown }): Promise<T> {
    const { value: token, fromVault: tokenFromVault } = this.resolveSecret('BITBUCKET_TOKEN');
    const vaultHasBase = Boolean(this.options?.hasVaultKey?.('BITBUCKET_API_BASE'));
    const rawVaultBase = this.options?.vaultSecretResolver
      ? this.options.vaultSecretResolver('BITBUCKET_API_BASE')
      : this.options?.secretStore?.get?.('BITBUCKET_API_BASE');
    if (rawVaultBase !== undefined && /[\r\n\0]/.test(rawVaultBase)) {
      throw new Error('BITBUCKET_API_BASE contains invalid control characters');
    }
    const vaultBase = rawVaultBase?.trim();
    if (vaultHasBase && !vaultBase) {
      throw new Error(
        'BITBUCKET_API_BASE is configured in the vault but could not be resolved (check external secret provider); refusing to fall back to https://api.bitbucket.org/2.0',
      );
    }
    const rawEnvBase = this.env['BITBUCKET_API_BASE'];
    const envBase = rawEnvBase?.trim();
    const effectiveConfiguredBase = this.configuredApiBase ?? (vaultBase ? rawVaultBase : undefined);
    if (tokenFromVault && !effectiveConfiguredBase && envBase) {
      throw new Error(
        'Refusing to send vault-stored BITBUCKET_TOKEN to ambient process.env BITBUCKET_API_BASE; store BITBUCKET_API_BASE in the encrypted vault or unset ambient BITBUCKET_API_BASE.',
      );
    }
    if (!tokenFromVault && !effectiveConfiguredBase && rawEnvBase !== undefined && /[\r\n\0]/.test(rawEnvBase)) {
      throw new Error('BITBUCKET_API_BASE contains invalid control characters');
    }
    const selectedRawBase = effectiveConfiguredBase ?? (tokenFromVault ? undefined : rawEnvBase);
    const rawBase = selectedRawBase?.trim() ? selectedRawBase : 'https://api.bitbucket.org/2.0';
    try {
      const dest = await this.resolveDestination(rawBase);
      if (dest.url.protocol === 'http:') {
        const isPrivateTarget = dest.addresses.length > 0
          ? dest.addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))
          : isRestrictedHost(dest.url.hostname) && !isCloudMetadataHost(dest.url.hostname);
        if (!isPrivateTarget) {
          throw new Error(
            `Refusing to send Bitbucket token over cleartext http:// to public host "${dest.url.hostname}"; use https://`,
          );
        }
      }
      const baseUrl = `${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}`;
      const targetUrl = new URL(`${baseUrl}${path}`);
      const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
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
        throw new Error(`Bitbucket API redirect rejected: HTTP ${resp.status}`);
      }
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`Bitbucket API failed: HTTP ${resp.status}`);
      }
      const json = await readBoundedJsonStrict(resp, MAX_BB_RESPONSE_BYTES, 'Bitbucket response');
      return redactValue(json, 'local', { secretValues: [token] }) as T;
    } catch (err) {
      throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [token]));
    }
  }

  verifyWebhook(rawBody: string, signatureHeader: string): boolean {
    const { value: secret } = this.resolveSecret('BITBUCKET_WEBHOOK_SECRET');
    return verifyBitbucketWebhookSignature(secret, rawBody, signatureHeader);
  }

  async listPullRequests(
    workspace: string,
    repoSlug: string,
    state: 'OPEN' | 'MERGED' | 'DECLINED' | 'SUPERSEDED' | 'ALL' = 'OPEN',
  ): Promise<BitbucketPullRequest[]> {
    const ws = assertSlug(workspace, 'workspace');
    const repo = assertSlug(repoSlug, 'repoSlug');
    if (typeof state !== 'string' || !BITBUCKET_PR_STATES.has(state)) {
      throw new Error(`Invalid Bitbucket PR state: "${redactLocalText(String(state))}"`);
    }
    const qs = state === 'ALL' ? '' : `?state=${encodeURIComponent(state)}`;
    const data = await this.request<unknown>(`/repositories/${ws}/${repo}/pullrequests${qs}`);
    const values = isRecord(data) && Array.isArray(data['values']) ? data['values'].filter(isRecord) : [];
    return values.map((r) => {
      const links = isRecord(r['links']) ? r['links'] : {};
      const html = isRecord(links['html']) ? links['html'] : {};
      const src = isRecord(r['source']) && isRecord(r['source']['branch']) ? r['source']['branch'] : {};
      const dst = isRecord(r['destination']) && isRecord(r['destination']['branch']) ? r['destination']['branch'] : {};
      const author = isRecord(r['author']) ? r['author'] : {};
      return {
        id: Number(r['id'] ?? 0),
        title: String(r['title'] ?? ''),
        state: String(r['state'] ?? ''),
        webUrl: String(html['href'] ?? ''),
        sourceBranch: String(src['name'] ?? ''),
        targetBranch: String(dst['name'] ?? ''),
        author: String(author['display_name'] ?? author['nickname'] ?? ''),
      };
    });
  }

  async createPullRequest(input: {
    readonly workspace: string;
    readonly repoSlug: string;
    readonly title: string;
    readonly sourceBranch: string;
    readonly targetBranch: string;
    readonly description?: string | undefined;
  }): Promise<BitbucketPullRequest> {
    const ws = assertSlug(input.workspace, 'workspace');
    const repo = assertSlug(input.repoSlug, 'repoSlug');
    const raw = await this.request<unknown>(`/repositories/${ws}/${repo}/pullrequests`, {
      method: 'POST',
      body: {
        title: input.title,
        source: { branch: { name: input.sourceBranch } },
        destination: { branch: { name: input.targetBranch } },
        ...(input.description !== undefined ? { description: input.description } : {}),
      },
    });
    const r = isRecord(raw) ? raw : {};
    const links = isRecord(r['links']) ? r['links'] : {};
    const html = isRecord(links['html']) ? links['html'] : {};
    const src = isRecord(r['source']) && isRecord(r['source']['branch']) ? r['source']['branch'] : {};
    const dst = isRecord(r['destination']) && isRecord(r['destination']['branch']) ? r['destination']['branch'] : {};
    const author = isRecord(r['author']) ? r['author'] : {};
    return {
      id: Number(r['id'] ?? 0),
      title: String(r['title'] ?? input.title),
      state: String(r['state'] ?? 'OPEN'),
      webUrl: String(html['href'] ?? ''),
      sourceBranch: String(src['name'] ?? input.sourceBranch),
      targetBranch: String(dst['name'] ?? input.targetBranch),
      author: String(author['display_name'] ?? author['nickname'] ?? ''),
    };
  }

  async listIssues(workspace: string, repoSlug: string, state = 'open'): Promise<BitbucketIssue[]> {
    const ws = assertSlug(workspace, 'workspace');
    const repo = assertSlug(repoSlug, 'repoSlug');
    const normalizedState = state.trim().toLowerCase();
    if (!BITBUCKET_ISSUE_STATES.has(normalizedState)) {
      throw new Error(`Invalid Bitbucket issue state: "${redactLocalText(state)}"`);
    }
    const qs = normalizedState === 'all' ? '' : `?q=${encodeURIComponent(`state="${normalizedState}"`)}`;
    const data = await this.request<unknown>(`/repositories/${ws}/${repo}/issues${qs}`);
    const values = isRecord(data) && Array.isArray(data['values']) ? data['values'].filter(isRecord) : [];
    return values.map((r) => {
      const links = isRecord(r['links']) ? r['links'] : {};
      const html = isRecord(links['html']) ? links['html'] : {};
      const reporter = isRecord(r['reporter']) ? r['reporter'] : {};
      return {
        id: Number(r['id'] ?? 0),
        title: String(r['title'] ?? ''),
        state: String(r['state'] ?? ''),
        webUrl: String(html['href'] ?? ''),
        reporter: String(reporter['display_name'] ?? reporter['nickname'] ?? ''),
      };
    });
  }
}

export interface BitbucketModuleOptions {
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

export function createBitbucketForgeModule(
  service = new BitbucketForgeService(),
  options?: BitbucketModuleOptions,
): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'forge-bitbucket',
      name: 'Bitbucket Forge',
      version: '4.2.3',
      kind: 'forge',
      description: 'Bitbucket Cloud/Server pull requests, issues, and HMAC-SHA256 webhook verification via REST API 2.0',
      capabilities: [
        'bitbucket.prs.list',
        'bitbucket.prs.create',
        'bitbucket.issues.list',
        'bitbucket.webhooks.verify',
        'bitbucket.configure',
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
            `Refused ${method}: non-owner / peer-exposed session "${effectiveSessionId || '(unattributed)'}" cannot access owner Bitbucket credentials.`,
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
              `Refused ${method}: session "${normalized}" has been exposed to untrusted external content; refusing external Bitbucket mutation.`,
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
        options?.exposure?.record(sid, 'bitbucket', origin);
        options?.taintLedger?.recordRead(sid, 'bitbucket', origin, text);
      };

      ctx.registerRpc({
        method: 'bitbucket.prs.list',
        riskClass: 'network',
        description: 'List Bitbucket repository pull requests',
        inputSchema: z.object({
          workspace: z.string().min(1).max(100),
          repoSlug: z.string().min(1).max(100),
          state: z.enum(['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED', 'ALL']).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sid = assertOwnerSession('bitbucket.prs.list', p.sessionId);
          const pullRequests = await service.listPullRequests(p.workspace, p.repoSlug, p.state ?? 'OPEN');
          if (pullRequests.length > 0) {
            const summary = pullRequests
              .map((pr) => `#${pr.id} [${pr.state}] ${pr.title} (${pr.sourceBranch}->${pr.targetBranch}) ${pr.webUrl}`)
              .join('\n');
            recordRead(sid, `bitbucket:${p.workspace.trim()}/${p.repoSlug.trim()}`, summary);
          }
          return { pullRequests };
        },
      });

      ctx.registerRpc({
        method: 'bitbucket.prs.create',
        riskClass: 'network',
        description: 'Create a Bitbucket pull request',
        inputSchema: z.object({
          workspace: z.string().min(1).max(100),
          repoSlug: z.string().min(1).max(100),
          title: z.string().trim().min(1).max(512),
          sourceBranch: z.string().trim().min(1).max(256),
          targetBranch: z.string().trim().min(1).max(256),
          description: z.string().max(65_536).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sid = assertOwnerSession('bitbucket.prs.create', p.sessionId);
          assertNotExposed('bitbucket.prs.create', sid);
          return service.createPullRequest(p);
        },
      });

      ctx.registerRpc({
        method: 'bitbucket.issues.list',
        riskClass: 'network',
        description: 'List Bitbucket repository issues',
        inputSchema: z.object({
          workspace: z.string().min(1).max(100),
          repoSlug: z.string().min(1).max(100),
          state: z.enum(['new', 'open', 'resolved', 'on hold', 'invalid', 'duplicate', 'wontfix', 'closed', 'all']).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sid = assertOwnerSession('bitbucket.issues.list', p.sessionId);
          const issues = await service.listIssues(p.workspace, p.repoSlug, p.state ?? 'open');
          if (issues.length > 0) {
            const summary = issues
              .map((iss) => `#${iss.id} [${iss.state}] ${iss.title} ${iss.webUrl}`)
              .join('\n');
            recordRead(sid, `bitbucket:issues:${p.workspace.trim()}/${p.repoSlug.trim()}`, summary);
          }
          return { issues };
        },
      });

      ctx.registerRpc({
        method: 'bitbucket.webhooks.verify',
        riskClass: 'admin',
        description: 'Verify Bitbucket X-Hub-Signature HMAC-SHA256 webhook signature',
        inputSchema: z.object({
          rawBody: z.string(),
          signatureHeader: z.string().min(1),
        }),
        handler: async (p) => {
          assertOwnerSession('bitbucket.webhooks.verify');
          return { valid: service.verifyWebhook(p.rawBody, p.signatureHeader) };
        },
      });

      ctx.registerRpc({
        method: 'bitbucket.configure',
        riskClass: 'admin',
        description: 'Persist Bitbucket credentials to encrypted vault and optional custom API base',
        inputSchema: z.object({
          token: z.string().min(1).max(4_096).optional(),
          webhookSecret: z.string().min(1).max(4_096).optional(),
          apiBase: z.string().url().optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sid = assertOwnerSession('bitbucket.configure', p.sessionId);
          assertNotExposed('bitbucket.configure', sid);
          return service.configure(p);
        },
      });

      ctx.registerTool?.({
        name: 'bitbucket_prs',
        description: 'List Bitbucket pull requests for workspace/repoSlug.',
        riskClass: 'network',
        inputSchema: z.object({
          workspace: z.string().min(1).max(100),
          repoSlug: z.string().min(1).max(100),
          state: z.enum(['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED', 'ALL']).optional(),
        }),
        activityLabel: (i) =>
          redactLocalText(
            `Listing Bitbucket PRs (${(i as { workspace?: string }).workspace ?? ''}/${(i as { repoSlug?: string }).repoSlug ?? ''})`,
          ).slice(0, 120),
        execute: async (i, toolCtx) => {
          const toolSessionId = toolCtx?.sessionId?.trim() ?? '';
          const callerSessionId = options?.resolveCallerSessionId?.()?.trim() ?? '';
          if (callerSessionId && toolSessionId && toolSessionId !== callerSessionId) {
            return {
              output: `Refused bitbucket_prs: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`,
              isError: true,
            };
          }
          const effectiveSessionId = toolSessionId || callerSessionId;
          if (options?.isNonOwnerSession?.(effectiveSessionId)) {
            return {
              output: 'Refused bitbucket_prs: non-owner / peer-exposed session cannot access owner Bitbucket credentials.',
              isError: true,
            };
          }
          if (effectiveSessionId && options?.isKnownSession && !isVerifiedSession(effectiveSessionId)) {
            return {
              output: `Refused bitbucket_prs: unknown or closed sessionId "${effectiveSessionId}".`,
              isError: true,
            };
          }
          const p = i as { workspace: string; repoSlug: string; state?: 'OPEN' | 'MERGED' | 'DECLINED' | 'SUPERSEDED' | 'ALL' };
          const prs = await service.listPullRequests(p.workspace, p.repoSlug, p.state ?? 'OPEN');
          const output = prs.map((x) => `- #${x.id} [${x.state}] ${x.title}`).join('\n') || '(no PRs)';
          if (effectiveSessionId) recordRead(effectiveSessionId, `bitbucket:${p.workspace.trim()}/${p.repoSlug.trim()}`, output);
          return { output, detail: `${prs.length} PRs` };
        },
      });

      ctx.registerTool?.({
        name: 'bitbucket_issues',
        description: 'List Bitbucket issues for workspace/repoSlug.',
        riskClass: 'network',
        inputSchema: z.object({
          workspace: z.string().min(1).max(100),
          repoSlug: z.string().min(1).max(100),
          state: z.enum(['new', 'open', 'resolved', 'on hold', 'invalid', 'duplicate', 'wontfix', 'closed', 'all']).optional(),
        }),
        activityLabel: (i) =>
          redactLocalText(
            `Listing Bitbucket issues (${(i as { workspace?: string }).workspace ?? ''}/${(i as { repoSlug?: string }).repoSlug ?? ''})`,
          ).slice(0, 120),
        execute: async (i, toolCtx) => {
          const toolSessionId = toolCtx?.sessionId?.trim() ?? '';
          const callerSessionId = options?.resolveCallerSessionId?.()?.trim() ?? '';
          if (callerSessionId && toolSessionId && toolSessionId !== callerSessionId) {
            return {
              output: `Refused bitbucket_issues: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`,
              isError: true,
            };
          }
          const effectiveSessionId = toolSessionId || callerSessionId;
          if (options?.isNonOwnerSession?.(effectiveSessionId)) {
            return {
              output: 'Refused bitbucket_issues: non-owner / peer-exposed session cannot access owner Bitbucket credentials.',
              isError: true,
            };
          }
          if (effectiveSessionId && options?.isKnownSession && !isVerifiedSession(effectiveSessionId)) {
            return {
              output: `Refused bitbucket_issues: unknown or closed sessionId "${effectiveSessionId}".`,
              isError: true,
            };
          }
          const p = i as { workspace: string; repoSlug: string; state?: string };
          const issues = await service.listIssues(p.workspace, p.repoSlug, p.state ?? 'open');
          const output = issues.map((x) => `- #${x.id} [${x.state}] ${x.title}`).join('\n') || '(no issues)';
          if (effectiveSessionId) recordRead(effectiveSessionId, `bitbucket:issues:${p.workspace.trim()}/${p.repoSlug.trim()}`, output);
          return { output, detail: `${issues.length} issues` };
        },
      });
    },
  });
}
