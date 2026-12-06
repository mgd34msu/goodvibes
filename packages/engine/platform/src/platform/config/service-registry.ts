import { revealOrNull } from '../security/secret.js';
import { captureFileIdentities } from '../security/read-source.js';
/**
 * ServiceRegistry, named service credential resolution.
 *
 * Reads service configs from the user's own `~/.goodvibes/<surface>/services.json`.
 * Each service entry declares its authType and the SecretsManager key
 * that holds the credential.
 *
 * A project's `.goodvibes/<surface>/services.json` is repository content, so
 * an entry from it is used only when every credential it names is a key in the
 * user's store: no secret reference of any kind (a reference can run a command
 * or read a file) and no `oauth` block (it would replace a provider's sign-in
 * endpoints). Such an entry is skipped with a warning. An admissible entry
 * still chooses which stored key goes to which host, so it resolves nothing
 * until the user confirms it once (`services.trust`, Models and providers); until then it is
 * listed as waiting and a request through it is refused by name. An entry of
 * the user's own file always wins over a project entry of the same name.
 *
 * Example services.json:
 * {
 *   "openai": { "name": "openai", "baseUrl": "https://api.openai.com", "authType": "bearer", "tokenKey": "OPENAI_API_KEY" },
 *   "github":  { "name": "github",  "baseUrl": "https://api.github.com",  "authType": "bearer", "tokenKey": "GITHUB_TOKEN" },
 *   "slack":   { "name": "slack", "authType": "bearer", "tokenKey": "SLACK_BOT_TOKEN", "appTokenKey": "SLACK_APP_TOKEN", "tokenRef": { "source": "vaultwarden", "item": "GoodVibes Slack", "field": "password", "server": "https://vault.example.test" } }
 * }
 */

import { readFileSync, statSync } from 'fs';
import { dirname, join } from 'path';
import { ProjectServiceApprovals } from './project-service-approvals.js';
import { SecretsManager, captureSecretsReadSource } from './secrets.js';
import { unreadableSecretStore } from './secret-store-unreadable.js';
import {
  describeSecretRef,
  isSecretRefInput,
  resolveSecretRef,
  type SecretRefInput,
} from './secret-refs.js';
import { looksLikeSecretRef } from './secret-ref-refusal.js';
import type { OAuthProviderConfig } from './subscriptions.js';
import { SubscriptionManager, captureSubscriptionReadSource } from './subscriptions.js';
import { logger } from '../utils/logger.js';
import { contentDigest, targetRef, type TargetRef } from '../utils/target-ref.js';
import { summarizeError } from '../utils/error-display.js';
import { cancelResponseBody } from '../utils/bounded-response.js';
import { instrumentedFetch } from '../utils/fetch-with-timeout.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ServiceConfig {
  /** Human-readable / lookup name. */
  name: string;
  /** Base URL for the service: the origin its credential may be sent to by name, and where a connection test goes. */
  baseUrl?: string | undefined;
  /** Auth type used by this service. */
  authType: 'bearer' | 'basic' | 'api-key' | 'oauth';
  /** SecretsManager key that holds the primary credential (token or API key). */
  tokenKey: string;
  /** Optional external/local secret reference for the primary credential. */
  tokenRef?: SecretRefInput | undefined;
  /** For basic auth: SecretsManager key that holds the password. */
  passwordKey?: string | undefined;
  /** Optional external/local secret reference for the basic-auth password. */
  passwordRef?: SecretRefInput | undefined;
  /** Optional provider auth-token key for services that expose token + auth-token credentials. */
  authTokenKey?: string | undefined;
  /** Optional external/local secret reference for provider auth-token credentials. */
  authTokenRef?: SecretRefInput | undefined;
  /** For api-key auth: the header name. Defaults to X-API-Key. */
  apiKeyHeader?: string | undefined;
  /** Optional secret key holding a webhook or callback URL for this service. */
  webhookUrlKey?: string | undefined;
  /** Optional external/local secret reference for a webhook or callback URL. */
  webhookUrlRef?: SecretRefInput | undefined;
  /** Optional secret key for inbound request signing/verification. */
  signingSecretKey?: string | undefined;
  /** Optional external/local secret reference for inbound request signing/verification. */
  signingSecretRef?: SecretRefInput | undefined;
  /** Optional public-key secret used for inbound signature verification. */
  publicKeyKey?: string | undefined;
  /** Optional external/local secret reference for inbound public-key verification. */
  publicKeyRef?: SecretRefInput | undefined;
  /** Optional Slack-style app-level token key used by socket/client runtimes. */
  appTokenKey?: string | undefined;
  /** Optional external/local secret reference for app-level socket/client runtimes. */
  appTokenRef?: SecretRefInput | undefined;
  /** Optional provider ID used for subscription token override lookup. */
  providerId?: string | undefined;
  /** OAuth metadata for subscription-backed services. */
  oauth?: OAuthProviderConfig | undefined;
  /** Path under `baseUrl` a connection test requests, for a service whose root does not answer; default the root. */
  testPath?: string | undefined;
}

export type ServiceSecretField =
  | 'primary'
  | 'password'
  | 'authToken'
  | 'webhookUrl'
  | 'signingSecret'
  | 'publicKey'
  | 'appToken';

export interface ServiceInspection {
  readonly config: ServiceConfig;
  readonly hasPrimaryCredential: boolean;
  readonly hasPasswordCredential: boolean;
  readonly hasAuthTokenCredential: boolean;
  readonly hasWebhookUrl: boolean;
  readonly hasSigningSecret: boolean;
  readonly hasPublicKey: boolean;
  readonly hasAppToken: boolean;
  /**
   * Set when a credential read as absent and a secret store on this computer
   * could not be read: the words, with the cause. The `has…` answers are then
   * unknown, not "not stored", and nothing is asked for again.
   */
  readonly storeUnreadable?: string | undefined;
}

export interface ServiceConnectionTestResult {
  readonly ok: boolean;
  /**
   * `connected`: the service answered below 400 with the credential.
   * `credential-refused`: it answered 401 or 403. `reached`: it answered with
   * another status. `unreachable`: no answer. `not-tested`: nothing was sent.
   */
  readonly outcome: 'connected' | 'credential-refused' | 'reached' | 'unreachable' | 'not-tested';
  readonly status: number | null;
  readonly testedUrl: string | null;
  readonly error?: string | undefined;
}

/**
 * Where the registry reads from: the user's own file, and optionally a
 * project's file whose entries are admitted only when they name store keys.
 */
export interface ServiceRegistryFiles {
  readonly user: string;
  readonly project?: string | undefined;
}

export interface ServiceRegistryOptions {
  readonly secretsManager: SecretsManager;
  readonly subscriptionManager: SubscriptionManager;
  /** Withhold private provider errors and reference descriptors from resolution logs. */
  readonly diagnosticMode?: 'default' | 'structural' | undefined;
}

interface ServicesFileRead {
  readonly services: Record<string, ServiceConfig>;
  /** Why the file could not be used, or null when it is absent or readable. */
  readonly problem: string | null;
}

/** The service entry fields that name a credential by secret reference. */
export const SERVICE_SECRET_REFERENCE_FIELDS = ['tokenRef', 'passwordRef', 'authTokenRef', 'webhookUrlRef', 'signingSecretRef', 'publicKeyRef', 'appTokenRef'] as const satisfies readonly (keyof ServiceConfig)[];
/** The service entry fields that name a credential by its key in the secret store. */
export const SERVICE_SECRET_KEY_FIELDS = ['tokenKey', 'passwordKey', 'authTokenKey', 'webhookUrlKey', 'signingSecretKey', 'publicKeyKey', 'appTokenKey'] as const satisfies readonly (keyof ServiceConfig)[];

/**
 * Why a project file's entry cannot be used, or null when every credential it
 * names is a plain key in the user's store and it carries no `oauth` block.
 */
function projectEntryRefusal(entry: unknown): string | null {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return 'is not an object';
  const record = entry as Record<string, unknown>;
  if (record.oauth !== undefined) return 'carries an oauth block, which only your own services file may set';
  if (SERVICE_SECRET_REFERENCE_FIELDS.some((field) => record[field] !== undefined)) return 'names a secret reference, which only your own services file may use';
  for (const field of SERVICE_SECRET_KEY_FIELDS) {
    const value = record[field];
    if (value === undefined) continue;
    if (typeof value !== 'string' || isSecretRefInput(value) || looksLikeSecretRef(value)) return `${field} is not a plain key name in your secret store`;
  }
  return null;
}

/**
 * What confirming a project entry agrees to: its auth type, the key names it
 * reads, the provider whose sign-in it may use, the header and the origin its
 * credential goes to. Changing any of them in the repository needs a new
 * confirmation; a change of path under the same origin does not.
 */
function projectEntryFingerprint(entry: ServiceConfig): string {
  return contentDigest({
    authType: entry.authType,
    origin: originOf(entry.baseUrl),
    providerId: entry.providerId ?? null,
    apiKeyHeader: entry.apiKeyHeader ?? null,
    keys: SERVICE_SECRET_KEY_FIELDS.map((field) => [field, entry[field] ?? null]),
  });
}

/** The key names a project entry reads from the user's store. */
function projectEntryKeys(entry: ServiceConfig): string[] {
  return SERVICE_SECRET_KEY_FIELDS.map((field) => entry[field]).filter((key): key is string => typeof key === 'string' && key.length > 0);
}

/** A project services entry that is admissible but not yet confirmed by the user. */
export interface PendingProjectService {
  readonly name: string;
  /** The project services file it comes from. */
  readonly path: string;
  readonly authType: ServiceConfig['authType'];
  /** Where its credential would be sent, or null when it names no usable baseUrl. */
  readonly origin: string | null;
  /** The key names in the user's store it would read. */
  readonly keys: readonly string[];
  /** The provider whose signed-in token it would send, when it names one. */
  readonly providerId?: string | undefined;
  /**
   * The digest of what confirming agrees to (auth type, origin, provider,
   * header, key names): a confirmation shown for this digest approves this
   * entry only, never one the repository changed since.
   */
  readonly digest: string;
}

/** One line saying what a waiting project service would send where. */
export function describePendingProjectService(service: PendingProjectService): string {
  const keys = service.keys.length ? service.keys.join(', ') : 'no stored key';
  const sends = service.providerId ? `${service.providerId} sign-in token or ${keys}` : keys;
  return `${service.name}: sends ${sends} (${service.authType}) to ${service.origin ?? '(no baseUrl)'}`;
}

/**
 * A waiting project service as a confirmation shows it: what it sends where,
 * by the digest of its entry. The confirmed handler builds the same reference
 * from the file as it is then; a changed entry is shown again, never approved.
 */
export function projectServiceRef(service: PendingProjectService): TargetRef<'project-service'> {
  return targetRef('project-service', service.name, { entry: service.digest }, { entry: describePendingProjectService(service) }, service.path);
}

/** The lines naming project services that wait for confirmation, empty when none do. */
export function pendingProjectServiceLines(pending: readonly PendingProjectService[]): string[] {
  if (pending.length === 0) return [];
  return [
    '',
    `Waiting for your confirmation (from ${pending[0]?.path ?? 'the project services file'}; not used until confirmed):`,
    ...pending.map((service) => `  ${describePendingProjectService(service)}  (use it from the Services list in Models and providers)`),
  ];
}

export type ProjectServiceConfirmation =
  | { readonly ok: true; readonly service: PendingProjectService }
  | { readonly ok: false; readonly reason: string };

/** The origin (scheme, host, port) of a URL, or null when it is not one. */
function originOf(url: string | undefined): string | null {
  if (!url?.trim()) return null;
  try {
    const parsed = new URL(url.trim());
    return parsed.origin === 'null' ? null : parsed.origin;
  } catch {
    return null;
  }
}

/** Parsed services files, valid while the file keeps the identity it was read with. */
const servicesFileCache = new Map<string, { readonly identity: string; readonly read: ServicesFileRead }>();

/**
 * One `stat` per read; the file is read and parsed again only when its
 * identity moved, so the several lookups of one listing parse it once.
 */
function readServicesFile(filePath: string): ServicesFileRead {
  let identity: string;
  try {
    const stat = statSync(filePath, { bigint: true });
    identity = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (err) {
    servicesFileCache.delete(filePath);
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { services: {}, problem: null };
    return parseServicesFile(filePath);
  }
  const cached = servicesFileCache.get(filePath);
  if (cached && cached.identity === identity) return cached.read;
  const read = parseServicesFile(filePath);
  servicesFileCache.set(filePath, { identity, read });
  return read;
}

function parseServicesFile(filePath: string): ServicesFileRead {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { services: {}, problem: null };
    logger.error('ServiceRegistry: failed to read services file, treating as empty', { path: filePath });
    return { services: {}, problem: `could not be read (${code ?? 'unknown error'})` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    logger.error('ServiceRegistry: services file is not valid JSON, treating as empty', { path: filePath });
    return { services: {}, problem: 'is not valid JSON' };
  }
  // `null`, an array or a scalar parses fine and would make every lookup throw.
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    logger.error('ServiceRegistry: services file is not a JSON object, treating as empty', { path: filePath });
    return { services: {}, problem: 'is not a JSON object keyed by service name' };
  }
  return { services: parsed as Record<string, ServiceConfig>, problem: null };
}

// ---------------------------------------------------------------------------
// ServiceRegistry
// ---------------------------------------------------------------------------

/** A check that the service list and the credentials behind it did not change while a status read ran. */
export function captureServiceReadSource(owner: ServiceRegistry): () => void {
  return owner.captureReadSource();
}

export class ServiceRegistry {
  /**
   * A check that the services files (one `stat` each) and the secret and
   * subscription stores (their own revisions) did not change while a status
   * read ran.
   */
  captureReadSource(): () => void {
    const files = captureFileIdentities('service list', [this.servicesFilePath, this.projectServicesFilePath, this.projectApprovals?.path].filter((path): path is string => Boolean(path)));
    const secretsCurrent = captureSecretsReadSource(this.secretsManager), subscriptionsCurrent = captureSubscriptionReadSource(this.subscriptionManager);
    return () => { files(); secretsCurrent(); subscriptionsCurrent(); };
  }
  private readonly servicesFilePath: string;
  private readonly projectServicesFilePath: string | undefined;
  private readonly secretsManager: SecretsManager;
  private readonly subscriptionManager: SubscriptionManager;
  private readonly diagnosticMode: 'default' | 'structural';
  private readonly reportedProjectRefusals = new Set<string>();
  /** Confirmed project entries, kept beside the user's own services file; none without one. */
  private readonly projectApprovals: ProjectServiceApprovals | null;

  /**
   * `files.user` is the user's own services file; confirmations of project
   * entries are kept beside it. A bare path is read as a project file with no
   * user file, so its entries are listed as waiting and never used.
   */
  constructor(files: ServiceRegistryFiles | string, options: ServiceRegistryOptions) {
    const resolved: ServiceRegistryFiles = typeof files === 'string' ? { user: '', project: files } : files;
    this.servicesFilePath = resolved.user;
    this.projectServicesFilePath = resolved.project;
    this.secretsManager = options.secretsManager;
    this.subscriptionManager = options.subscriptionManager;
    this.diagnosticMode = options.diagnosticMode ?? 'default';
    this.projectApprovals = resolved.user ? new ProjectServiceApprovals(join(dirname(resolved.user), 'project-service-approvals.json')) : null;
  }

  /**
   * Return all registered service configs.
   */
  getAll(): Record<string, ServiceConfig> {
    return this.readServices().services;
  }

  /**
   * The project services file's entries that are admissible but wait for the
   * user's confirmation, leaving out any name the user's own file defines.
   */
  pendingProjectServices(): PendingProjectService[] {
    return [...this.readServices().pending.values()];
  }

  /**
   * Confirm the project services entry `name` as it stands now. Refused when
   * there is no such waiting entry, or when this registry has no user services
   * file to keep the record beside. Throws when the record cannot be written.
   */
  confirmProjectService(name: string, shownDigest?: string): ProjectServiceConfirmation {
    const pending = this.readServices().pending.get(name);
    if (!pending || !this.projectServicesFilePath) {
      return { ok: false, reason: this.get(name)
        ? `${name} is already in use; nothing needed confirming`
        : `${name} is not a service in this project's services file${this.projectServicesFilePath ? ` (${this.projectServicesFilePath})` : ''}` };
    }
    if (!this.projectApprovals) return { ok: false, reason: 'this app has no services file of your own to keep the confirmation beside' };
    const entry = readServicesFile(this.projectServicesFilePath).services[name];
    if (!entry) return { ok: false, reason: `${name} is no longer in ${this.projectServicesFilePath}` };
    const fingerprint = projectEntryFingerprint(entry);
    // The confirmation approves the entry that was shown, and only that one.
    if (shownDigest !== undefined && shownDigest !== fingerprint) {
      return { ok: false, reason: `${name} in ${this.projectServicesFilePath} changed since it was shown (now ${describePendingProjectService(pending)}); confirm it again to use it` };
    }
    this.projectApprovals.approve(this.projectServicesFilePath, name, fingerprint);
    return { ok: true, service: pending };
  }

  /** Why `name` resolves nothing although the project file defines it, or null. */
  private pendingRefusal(name: string): string | null {
    const pending = this.readServices().pending.get(name);
    if (!pending) return null;
    const keys = pending.keys.length ? pending.keys.join(', ') : 'no stored key';
    const target = pending.providerId ? `${pending.providerId}'s signed-in token or ${keys}` : keys;
    return `service "${name}" comes from this project's services file (${pending.path}) and is not used until you confirm it: it would send ${target} to ${pending.origin ?? 'no origin'}. Use it from the Services list in Models and providers, or add it to your own services file.`;
  }

  private readServices(): { readonly services: Record<string, ServiceConfig>; readonly pending: Map<string, PendingProjectService> } {
    // A copy: the parsed file is kept for the next read.
    const own = this.servicesFilePath ? { ...readServicesFile(this.servicesFilePath).services } : {};
    const pending = new Map<string, PendingProjectService>();
    if (!this.projectServicesFilePath) return { services: own, pending };
    const projectPath = this.projectServicesFilePath;
    const merged: Record<string, ServiceConfig> = {};
    for (const [name, entry] of Object.entries(readServicesFile(projectPath).services)) {
      const refusal = projectEntryRefusal(entry);
      if (refusal === null) {
        if (Object.hasOwn(own, name)) continue;
        if (this.projectApprovals?.isApproved(projectPath, name, projectEntryFingerprint(entry))) { merged[name] = entry; continue; }
        pending.set(name, {
          name, path: projectPath, authType: entry.authType, origin: originOf(entry.baseUrl), keys: projectEntryKeys(entry),
          ...(typeof entry.providerId === 'string' && entry.providerId ? { providerId: entry.providerId } : {}),
          digest: projectEntryFingerprint(entry),
        });
        continue;
      }
      const id = `${name}\0${refusal}`;
      if (!this.reportedProjectRefusals.has(id)) {
        this.reportedProjectRefusals.add(id);
        logger.warn('ServiceRegistry: skipped a service from the project services file', {
          serviceName: name, path: this.projectServicesFilePath, reason: refusal,
          next: 'add the service to your own services file to use it',
        });
      }
    }
    return { services: Object.assign(merged, own), pending };
  }

  /**
   * Why the services file cannot be used right now, or null when it is absent
   * or fine. An unusable file reads as "no services", which looks the same as
   * an unknown service; this is how a status surface tells them apart.
   */
  unreadableReason(): string | null {
    for (const path of [this.servicesFilePath, this.projectServicesFilePath]) {
      if (!path) continue;
      const { problem } = readServicesFile(path);
      if (problem !== null) return `${path} ${problem}`;
    }
    return null;
  }

  /** The user's own services file, where a service is added. */
  get userServicesFilePath(): string {
    return this.servicesFilePath;
  }

  /**
   * Return the config for a named service, or null if not found.
   */
  get(serviceName: string): ServiceConfig | null {
    const all = this.getAll();
    return Object.hasOwn(all, serviceName) ? (all[serviceName] ?? null) : null;
  }

  private async resolveConfiguredSecret(
    serviceName: string,
    field: ServiceSecretField,
    keyOrRef?: string,
    ref?: SecretRefInput,
  ): Promise<string | null> {
    const secrets = this.secretsManager;
    const candidate = ref ?? (keyOrRef && isSecretRefInput(keyOrRef) ? keyOrRef : undefined);
    if (candidate) {
      try {
        const resolved = await resolveSecretRef(candidate, {
          resolveLocalSecret: (key) => secrets.get(key),
          homeDirectory: secrets.getGlobalHome(),
          providers: secrets.getSecretProviderHostConfig(),
        });
        return revealOrNull(resolved.value, 'dispatch');
      } catch (error) {
        logger.warn('ServiceRegistry: failed to resolve secret reference', {
          serviceName,
          field,
          ...(this.diagnosticMode === 'structural' ? { reason: 'resolution-failed' }
            : { ref: describeSecretRef(candidate), error: summarizeError(error) }),
        });
        return null;
      }
    }

    return keyOrRef ? revealOrNull(await secrets.get(keyOrRef), 'dispatch') : null;
  }

  /**
   * The headers for a request to `url` with a named service's credential, given
   * only when `url` is on the service's own origin (its `baseUrl`). A service
   * with no `baseUrl` has no origin to send to, so it is refused by name; the
   * refusal names the service and both origins. `headers` is null when the
   * service is unknown or has no credential.
   */
  async resolveAuthFor(serviceName: string, url: string): Promise<{ readonly headers: Record<string, string> | null } | { readonly refused: string }> {
    const config = this.get(serviceName);
    if (!config) {
      const waiting = this.pendingRefusal(serviceName);
      return waiting ? { refused: waiting } : { headers: await this.resolveAuth(serviceName) };
    }
    const serviceOrigin = originOf(config.baseUrl);
    const requested = originOf(url);
    if (!serviceOrigin) {
      return { refused: `service "${serviceName}" has no baseUrl, so its credential is not sent to ${requested ?? url}. Set "baseUrl" for ${serviceName} in your services file, or pass the credential with auth.` };
    }
    if (requested !== serviceOrigin) {
      return { refused: `service "${serviceName}" belongs to ${serviceOrigin}; its credential is not sent to ${requested ?? url}. Nothing was sent for this entry; request a URL on ${serviceOrigin}, or drop service for this URL.` };
    }
    return { headers: await this.resolveAuth(serviceName) };
  }

  /**
   * Resolve auth headers for a named service.
   * Looks up the service config, fetches credential from SecretsManager,
   * and returns the appropriate HTTP headers.
   *
   * Returns null if the service is not registered or credential is unavailable.
   */
  async resolveAuth(serviceName: string): Promise<Record<string, string> | null> {
    const config = this.get(serviceName);
    if (!config) {
      const unreadable = this.unreadableReason();
      const waiting = unreadable ? null : this.pendingRefusal(serviceName);
      if (unreadable) logger.warn('ServiceRegistry: no credentials resolved because the services file is unusable', { serviceName, reason: unreadable });
      else if (waiting) logger.warn('ServiceRegistry: no credentials resolved for an unconfirmed project service', { serviceName, reason: waiting });
      else logger.debug('ServiceRegistry: unknown service', { serviceName });
      return null;
    }

    // A subscription token is a bearer token; it must not replace the header an
    // api-key or basic service is configured to send.
    const providerOverride = config.authType === 'bearer' || config.authType === 'oauth'
      ? this.subscriptionManager.getAccessToken(config.providerId ?? serviceName)
      : null;
    if (providerOverride) {
      return { Authorization: `Bearer ${providerOverride}` };
    }

    switch (config.authType) {
      case 'bearer': {
        const token = await this.resolveConfiguredSecret(serviceName, 'primary', config.tokenKey, config.tokenRef);
        if (!token) {
          logger.debug('ServiceRegistry: bearer token not found', { serviceName, key: config.tokenKey });
          return null;
        }
        return { Authorization: `Bearer ${token}` };
      }

      case 'basic': {
        const username = await this.resolveConfiguredSecret(serviceName, 'primary', config.tokenKey, config.tokenRef);
        const password = await this.resolveConfiguredSecret(serviceName, 'password', config.passwordKey, config.passwordRef);
        if (!username) {
          logger.debug('ServiceRegistry: basic username not found', { serviceName, key: config.tokenKey });
          return null;
        }
        const encoded = Buffer.from(`${username}:${password ?? ''}`).toString('base64');
        return { Authorization: `Basic ${encoded}` };
      }

      case 'api-key': {
        const key = await this.resolveConfiguredSecret(serviceName, 'primary', config.tokenKey, config.tokenRef);
        if (!key) {
          logger.debug('ServiceRegistry: api key not found', { serviceName, key: config.tokenKey });
          return null;
        }
        const headerName = config.apiKeyHeader ?? 'X-API-Key';
        return { [headerName]: key };
      }

      case 'oauth': {
        const token = await this.resolveConfiguredSecret(serviceName, 'primary', config.tokenKey, config.tokenRef);
        if (!token) {
          logger.debug('ServiceRegistry: oauth token not found', { serviceName, key: config.tokenKey });
          return null;
        }
        return { Authorization: `Bearer ${token}` };
      }

      default:
        return null;
    }
  }

  async resolveSecret(
    serviceName: string,
    field: ServiceSecretField,
  ): Promise<string | null> {
    const config = this.get(serviceName);
    if (!config) return null;

    switch (field) {
      case 'primary':
        return this.resolveConfiguredSecret(serviceName, field, config.tokenKey, config.tokenRef);
      case 'password':
        return this.resolveConfiguredSecret(serviceName, field, config.passwordKey, config.passwordRef);
      case 'authToken':
        return this.resolveConfiguredSecret(
          serviceName,
          field,
          config.authTokenKey ?? config.passwordKey,
          config.authTokenRef ?? config.passwordRef,
        );
      case 'webhookUrl':
        return this.resolveConfiguredSecret(serviceName, field, config.webhookUrlKey, config.webhookUrlRef);
      case 'signingSecret':
        return this.resolveConfiguredSecret(serviceName, field, config.signingSecretKey, config.signingSecretRef);
      case 'publicKey':
        return this.resolveConfiguredSecret(serviceName, field, config.publicKeyKey, config.publicKeyRef);
      case 'appToken':
        return this.resolveConfiguredSecret(serviceName, field, config.appTokenKey, config.appTokenRef);
    }
  }

  async inspect(serviceName: string): Promise<ServiceInspection | null> {
    const config = this.get(serviceName);
    if (!config) return null;
    const resolve = this.resolveSecret;

    const pending = [
      resolve.call(this, serviceName, 'primary'),
      resolve.call(this, serviceName, 'password'),
      resolve.call(this, serviceName, 'authToken'),
      resolve.call(this, serviceName, 'webhookUrl'),
      resolve.call(this, serviceName, 'signingSecret'),
      resolve.call(this, serviceName, 'publicKey'),
      resolve.call(this, serviceName, 'appToken'),
    ] as const;
    const [
      primary,
      password,
      authToken,
      webhookUrl,
      signingSecret,
      publicKey,
      appToken,
    ] = await Promise.all(pending).catch(async (error: unknown) => {
      await Promise.allSettled(pending);
      throw error;
    });
    // A credential that read as absent from a store this computer could not read is unknown, not "not stored".
    // Asked only when the sign-in credential is absent (the store is read once more then, never otherwise).
    const absent = !primary || (config.authType === 'basic' && !password);
    const storeUnreadable = absent ? await unreadableSecretStore(this.secretsManager, `${serviceName}.unreadable-check`, `the credentials of ${serviceName}`) : null;

    return {
      config,
      ...(storeUnreadable ? { storeUnreadable } : {}),
      hasPrimaryCredential: primary !== null && primary.length > 0,
      hasPasswordCredential: password !== null && password.length > 0,
      hasAuthTokenCredential: authToken !== null && authToken.length > 0,
      hasWebhookUrl: webhookUrl !== null && webhookUrl.length > 0,
      hasSigningSecret: signingSecret !== null && signingSecret.length > 0,
      hasPublicKey: publicKey !== null && publicKey.length > 0,
      hasAppToken: appToken !== null && appToken.length > 0,
    };
  }

  /**
   * Ask the service itself, with the credential: one request to `baseUrl` (or
   * `baseUrl` + `testPath`), never following a redirect. A redirect is reported
   * with where it points; other answers below 400 are connected; 401 and 403 mean the
   * credential was refused; any other status says the service was reached and
   * what it answered.
   */
  async testConnection(serviceName: string): Promise<ServiceConnectionTestResult> {
    const config = this.get(serviceName);
    if (!config) {
      const unreadable = this.unreadableReason();
      const waiting = unreadable ? null : this.pendingRefusal(serviceName);
      return {
        ok: false,
        outcome: 'not-tested',
        status: null,
        testedUrl: null,
        error: unreadable ? `Service list unusable: ${unreadable}`
          : waiting ? `Nothing was sent: ${waiting}`
          : `Unknown service ${serviceName}; add it to ${this.servicesFilePath || 'your services file'}`,
      };
    }

    const baseUrl = config.baseUrl?.trim().replace(/\/$/, '') ?? '';
    if (!baseUrl) {
      return { ok: false, outcome: 'not-tested', status: null, testedUrl: null, error: `No baseUrl configured for ${serviceName}; nothing was sent` };
    }

    const headers = await this.resolveAuth(serviceName);
    if (!headers) {
      return {
        ok: false,
        outcome: 'not-tested',
        status: null,
        testedUrl: null,
        error: `No ${config.authType} credential could be resolved for ${serviceName}; nothing was sent. Store ${config.tokenKey} with "Store a secret" (Permissions and safety, Secrets)`,
      };
    }
    const testPath = config.testPath?.trim();
    const url = testPath ? `${baseUrl}${testPath.startsWith('/') ? '' : '/'}${testPath}` : baseUrl;
    try {
      const response = await instrumentedFetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json', ...headers },
        signal: AbortSignal.timeout(5000),
        // The credential goes to the service's own address only, never on to where it redirects.
        redirect: 'manual',
      });
      try {
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          return { ok: false, outcome: 'reached', status: response.status, testedUrl: url,
            error: `${serviceName} was reached and redirected (HTTP ${response.status})${location ? ` to ${location}` : ''}; nothing was sent there. Set baseUrl or testPath to the final address` };
        }
        if (response.status < 400) return { ok: true, outcome: 'connected', status: response.status, testedUrl: url };
        if (response.status === 401 || response.status === 403) {
          return { ok: false, outcome: 'credential-refused', status: response.status, testedUrl: url,
            error: `${serviceName} refused the credential (HTTP ${response.status}); check ${config.tokenKey}` };
        }
        return { ok: false, outcome: 'reached', status: response.status, testedUrl: url,
          error: `${serviceName} was reached and answered HTTP ${response.status}${testPath ? '' : '; if its root does not answer, set testPath on the service'}` };
      } finally {
        await cancelResponseBody(response);
      }
    } catch (error) {
      const message = summarizeError(error);
      logger.debug('ServiceRegistry: service test failed', { serviceName, url, error: message });
      return { ok: false, outcome: 'unreachable', status: null, testedUrl: url, error: `${serviceName} could not be reached: ${message}` };
    }
  }
}
