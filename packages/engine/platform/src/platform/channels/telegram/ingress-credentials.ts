import { statSync } from 'node:fs';
import { isSecretRefInput, normalizeSecretRef } from '../../config/secret-refs.js';
import { looksLikeSecretRef } from '../../config/secret-ref-refusal.js';
import type { SecretsManager } from '../../config/secrets.js';
import { Secret } from '../../security/secret.js';
import { summarizeError } from '../../utils/error-display.js';
import { logger } from '../../utils/logger.js';
import { resolveSurfaceSecret } from '../builtin/surface-secrets.js';
import { channelCredentials } from '../credential-holder.js';
import { TelegramApiError, type TelegramBotApi, type TelegramBotIdentity } from './api.js';
import type { TelegramIngressDeps } from './ingress-types.js';

/**
 * Credential resolution, revision fencing, change watching, and bot identity
 * discovery for TelegramIngressSupervisor.
 */
export class TelegramIngressCredentials {
  private credentialRevision = 0;
  private credentialUnsubscribe: (() => void) | null = null;
  /** The last credential comparison and the owner revisions it was made under. */
  private credentialCheck: { readonly key: string; readonly snapshot: string; readonly token: string; readonly result: boolean } | null = null;
  /** Who this bot is, per getMe, see resolveBotIdentity. */
  private botIdentity: TelegramBotIdentity | null = null;
  /**
   * A cursor saved by an earlier version is waiting for the owner's review
   * because no bot was ever recorded for it. While it waits, the discovered
   * bot is not recorded either: that record is what would name the cursor's
   * bot, and writing the current bot into it would bind the cursor unasked.
   */
  private earlierCursorHeld = false;
  /** The token the latest start() resolved, compared when a secret changes. */
  private startedToken: string | null = null;

  constructor(private readonly deps: TelegramIngressDeps) {}

  get revision(): number {
    return this.credentialRevision;
  }

  get isWatching(): boolean {
    return this.credentialUnsubscribe !== null;
  }

  /**
   * The numeric id of the bot the latest start() resolved a token for, read
   * from the token itself, or null when no usable token was resolved. Known
   * before getMe answers, and whether or not it ever does.
   */
  get servingBotId(): string | null {
    const id = this.startedToken?.split(':')[0] ?? '';
    return /^[1-9]\d*$/.test(id) ? id : null;
  }

  /** The resolved bot identity, or null when getMe has not succeeded yet. */
  get identity(): TelegramBotIdentity | null {
    return this.botIdentity;
  }

  setStartedToken(token: string): void {
    this.startedToken = token;
  }

  setEarlierCursorHeld(held: boolean): void {
    this.earlierCursorHeld = held;
  }

  /**
   * Whether the bot token resolves differently from the one the latest start
   * used. Lets a secret-store write restart ingress only when it is this
   * bot's credential that changed.
   */
  async botTokenChangedSinceStart(): Promise<boolean> {
    const token = await this.resolveBotToken();
    return token !== (this.startedToken ?? '');
  }

  /** Owner-mediated writes revoke synchronously, before any await can resume. */
  watchSourceCredentials(): void {
    if (!this.deps.telegramSourceAccounts || this.credentialUnsubscribe) return;
    if (typeof this.deps.secretsManager.onDidChange !== 'function') return;
    const descriptor = this.sourceCredentialSnapshot();
    const token = this.resolveSourceTokenSync();
    this.credentialUnsubscribe = this.deps.secretsManager.onDidChange(() => {
      // An unrelated API key in the same store must not strand this poller.
      if (this.sourceCredentialSnapshot() === descriptor && this.resolveSourceTokenSync() === token) return;
      this.credentialRevision++;
      this.deps.telegramSourceAccounts?.invalidate();
    });
  }

  stopWatching(): void {
    this.credentialUnsubscribe?.();
    this.credentialUnsubscribe = null;
  }

  /**
   * Whether the bot credential is still the one polling started with. The
   * answer is kept with the owners' revisions it was read under (settings
   * incarnation, credential store revision, one `stat` of the services
   * file) and read again only when one of them moved, so the check run on
   * every poll does not re-read services.json and the credential store.
   */
  sourceCredentialsUnchanged(snapshot: string | null, token: string): boolean {
    if (snapshot === null) return false;
    const key = this.credentialRevisionsKey();
    const kept = this.credentialCheck;
    if (key !== null && kept !== null && kept.key === key && kept.snapshot === snapshot && kept.token === token) return kept.result;
    const result = this.sourceCredentialSnapshot() === snapshot && this.resolveSourceTokenSync() === token;
    this.credentialCheck = key === null ? null : { key, snapshot, token, result };
    return result;
  }

  /** Null when an owner has no revision: every check then reads afresh. */
  private credentialRevisionsKey(): string | null {
    const config = this.deps.configManager, secrets = this.deps.secretsManager;
    if (typeof config.getConfigurationIncarnation !== 'function' || !secrets.revisionSource) return null;
    const path = this.deps.serviceRegistry.userServicesFilePath;
    let services = 'absent';
    if (path) {
      try {
        const stat = statSync(path);
        services = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      }
    }
    return `${config.getConfigurationIncarnation()}:${secrets.revisionSource.revision()}:${services}`;
  }

  /**
   * Private owner state only, never returned, logged, hashed, or persisted.
   * Registry.get re-reads services.json synchronously, including external edits.
   * Actual effective local/env credential bytes are rechecked separately by
   * resolveSourceTokenSync; neither check lends those bytes to the reader.
   */
  sourceCredentialSnapshot(): string | null {
    if (!this.deps.telegramSourceAccounts) return null;
    if (typeof this.deps.serviceRegistry.get !== 'function') return null;
    try {
      return JSON.stringify([
        this.deps.configManager.get('surfaces.telegram.botToken'),
        this.deps.serviceRegistry.get('telegram'),
      ]);
    } catch { return null; }
  }

  /**
   * Selected intake supports locally fenceable credentials only. External and
   * nested secret refs have no synchronous owner revision and must hold; legacy
   * ingress retains its existing general async resolver below.
   */
  private resolveSourceTokenSync(): string | null {
    type Resolution = ReturnType<SecretsManager['resolveLocalSecretSync']>;
    const literal = (value: unknown): Resolution => {
      if (value === undefined || value === null || value === '') return { state: 'absent' };
      return typeof value !== 'string' || isSecretRefInput(value) || looksLikeSecretRef(value)
        ? { state: 'unsupported' } : { state: 'resolved', value: Secret.of(value, 'telegram bot token') };
    };
    const local = (key: string): Resolution => typeof this.deps.secretsManager.resolveLocalSecretSync === 'function'
      ? this.deps.secretsManager.resolveLocalSecretSync(key) : { state: 'unsupported' };
    const reference = (value: unknown): Resolution => {
      const ref = normalizeSecretRef(value);
      if (ref?.source === 'env') return literal(process.env[ref.id]);
      if (ref?.source === 'goodvibes') return local(ref.id);
      return { state: 'unsupported' };
    };
    try {
      const registry = this.deps.serviceRegistry.get('telegram');
      if (registry) {
        const candidate = registry.tokenRef ?? (isSecretRefInput(registry.tokenKey) ? registry.tokenKey : undefined);
        const fromRegistry = candidate ? reference(candidate) : registry.tokenKey ? local(registry.tokenKey) : { state: 'absent' } as const;
        if (fromRegistry.state === 'unsupported') return null;
        if (fromRegistry.state === 'resolved' && !fromRegistry.value.empty) return fromRegistry.value.reveal('dispatch');
      }
      const configured = this.deps.configManager.get('surfaces.telegram.botToken');
      const configuredLiteral = typeof configured === 'string' ? configured.trim() : configured;
      const fromConfig = isSecretRefInput(configured) ? reference(configured) : literal(configuredLiteral);
      if (fromConfig.state === 'unsupported') return null;
      if (fromConfig.state === 'resolved' && !fromConfig.value.empty) return fromConfig.value.reveal('dispatch');
      const environment = literal(process.env.TELEGRAM_BOT_TOKEN);
      return environment.state === 'resolved' ? environment.value.reveal('dispatch') : null;
    } catch { return null; }
  }

  /**
   * The public numeric id of the bot this node can ACTUALLY read, or null when
   * no token resolves. Only the id half of the token is returned, the secret
   * half is never returned, logged, or hashed.
   */
  async resolveServableBotId(): Promise<string | null> {
    const token = await this.resolveBotToken();
    if (!token) return null;
    const separator = token.indexOf(':');
    return separator === -1 ? token : token.slice(0, separator);
  }

  /**
   * The bot token, read like every other reader of it (status, the probe,
   * delivery): the service registry, then `surfaces.telegram.botToken` (a
   * `goodvibes://secrets/...` reference is resolved), then TELEGRAM_BOT_TOKEN.
   */
  async resolveBotToken(): Promise<string> {
    return await resolveSurfaceSecret(this.deps, 'telegram', 'primary') ?? '';
  }

  async resolveWebhookSecret(): Promise<string> {
    return await resolveSurfaceSecret(this.deps, 'telegram', 'signingSecret') ?? '';
  }

  /**
   * Resolve the bot's own identity from its token and cache it in config.
   */
  async resolveBotIdentity(api: TelegramBotApi, current: () => boolean): Promise<void> {
    const config = this.deps.configManager;
    const configured = String(config.get('surfaces.telegram.botUsername') ?? '').replace(/^@/, '').trim();
    const cachedFor = String(config.get('surfaces.telegram.discoveredBotTokenId') ?? '');
    if (configured && cachedFor === api.botId) {
      this.botIdentity = { id: api.botId, username: configured, displayName: '' };
      return;
    }
    if (configured && cachedFor !== api.botId && cachedFor !== '') {
      // The handle on file belongs to a different token. Re-discover rather
      // than run a new bot under the previous bot's identity.
      logger.info('Telegram ingress: bot token changed; re-resolving the bot identity', { botId: api.botId });
    } else if (configured) {
      // Operator-supplied and never discovered, honour it, but still record
      // which token it belongs to so a later rotation is detected.
      this.botIdentity = { id: api.botId, username: configured, displayName: '' };
      this.rememberDiscoveredToken(api.botId);
      return;
    }

    // The handle on file was recorded against a different bot, so it names
    // that bot; the new bot's own handle replaces it rather than living on.
    const staleDiscovery = configured !== '' && cachedFor !== '' && cachedFor !== api.botId;
    let identity: TelegramBotIdentity;
    try {
      identity = await api.getMe();
    } catch (error) {
      if (error instanceof TelegramApiError && error.isUnauthorized) channelCredentials.release();
      if (!current()) return;
      logger.warn('Telegram ingress: could not resolve the bot username from its token', {
        botId: api.botId,
        error: summarizeError(error),
        impact: '@mentions in groups will not be recognised, /goodvibes@botname will not be stripped, '
          + 'and a /start addressed to another bot in a shared group may be answered as if it were ours',
        detail: 'set surfaces.telegram.botUsername manually, or run the Telegram start account action to retry getMe',
      });
      return;
    }
    // A start that was replaced while getMe was in flight must not write the
    // identity of the token it was started with over the newer one.
    if (!current()) return;
    if (!identity.username) {
      logger.warn('Telegram ingress: getMe returned no username for this bot', { botId: identity.id });
      return;
    }
    this.botIdentity = identity;
    try {
      if (!configured || staleDiscovery) config.set('surfaces.telegram.botUsername', identity.username);
      this.rememberDiscoveredToken(identity.id);
      logger.info('Telegram ingress: resolved the bot identity from its token', {
        botId: identity.id,
        botUsername: identity.username,
        displayName: identity.displayName,
      });
    } catch (error) {
      // Discovery still succeeded in memory; only the cache write failed.
      logger.warn('Telegram ingress: could not persist the discovered bot username', {
        botUsername: identity.username,
        error: summarizeError(error),
      });
    }
  }

  private rememberDiscoveredToken(botId: string): void {
    if (this.earlierCursorHeld) return;
    try {
      this.deps.configManager.set('surfaces.telegram.discoveredBotTokenId', botId);
    } catch {
      // A host without this key in its schema simply re-discovers next start.
    }
  }
}
