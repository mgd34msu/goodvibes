import type { SecureStorageAdapter, SecureStorageOptions } from '@goodvibes/client-runtime';

export const NATIVE_SECURE_STORE_DEFAULT_SERVICE = 'com.goodvibes.mobile.credentials';
const CREDENTIAL_KEY_PREFIX = 'gv.cred.v4.';
const ENVIRONMENT_INDEX_KEY = 'gv.cred.v4.env_index';

/**
 * Low-level bridge matching Expo SecureStore or React Native Nitro Keychain/Keystore modules.
 */
export interface NativeSecureStoreBridge {
  readonly isHardwareBacked?: boolean | undefined;
  readonly supportsBiometric?: boolean | undefined;
  getItem(key: string, options?: SecureStorageOptions): Promise<string | null> | string | null;
  setItem(key: string, value: string, options?: SecureStorageOptions): Promise<void> | void;
  deleteItem(key: string, options?: SecureStorageOptions): Promise<void> | void;
}

/**
 * Paired daemon credential persisted in Keychain / Keystore.
 */
export interface MobileCredentialRecord {
  readonly environmentId: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly token: string;
  readonly principalId?: string | undefined;
  readonly scopes?: readonly string[] | undefined;
  readonly relayPairing?: string | undefined;
  readonly savedAt: number;
}

/**
 * Adapt a native Expo SecureStore / Nitro Keychain bridge into a `SecureStorageAdapter`
 * usable across `@goodvibes/client-runtime`.
 */
export function createSecureStoreAdapter(
  bridge: NativeSecureStoreBridge,
  defaultOptions?: SecureStorageOptions,
): SecureStorageAdapter {
  const mergeOptions = (options?: SecureStorageOptions): SecureStorageOptions => ({
    service: options?.service ?? defaultOptions?.service ?? NATIVE_SECURE_STORE_DEFAULT_SERVICE,
    ...(options?.requireBiometric !== undefined
      ? { requireBiometric: options.requireBiometric }
      : defaultOptions?.requireBiometric !== undefined
        ? { requireBiometric: defaultOptions.requireBiometric }
        : {}),
  });

  return {
    isHardwareBacked: bridge.isHardwareBacked ?? true,
    get(key: string, options?: SecureStorageOptions): Promise<string | null> | string | null {
      return bridge.getItem(key, mergeOptions(options));
    },
    set(key: string, value: string, options?: SecureStorageOptions): Promise<void> | void {
      return bridge.setItem(key, value, mergeOptions(options));
    },
    remove(key: string, options?: SecureStorageOptions): Promise<void> | void {
      return bridge.deleteItem(key, mergeOptions(options));
    },
  };
}

export interface InMemorySecureStoreBridge extends NativeSecureStoreBridge {
  readonly lastOptionsByKey: ReadonlyMap<string, SecureStorageOptions>;
  size(): number;
}

/**
 * Deterministic in-memory SecureStore bridge for tests, simulators, and previews.
 */
export function createInMemorySecureStoreBridge(options?: {
  readonly isHardwareBacked?: boolean | undefined;
  readonly supportsBiometric?: boolean | undefined;
}): InMemorySecureStoreBridge {
  const entries = new Map<string, string>();
  const lastOptions = new Map<string, SecureStorageOptions>();

  return {
    isHardwareBacked: options?.isHardwareBacked ?? false,
    supportsBiometric: options?.supportsBiometric ?? false,
    lastOptionsByKey: lastOptions,
    size(): number {
      return entries.size;
    },
    getItem(key: string, opts?: SecureStorageOptions): string | null {
      if (opts) lastOptions.set(key, opts);
      return entries.get(key) ?? null;
    },
    setItem(key: string, value: string, opts?: SecureStorageOptions): void {
      if (opts) lastOptions.set(key, opts);
      entries.set(key, value);
    },
    deleteItem(key: string, opts?: SecureStorageOptions): void {
      if (opts) lastOptions.set(key, opts);
      entries.delete(key);
    },
  };
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateEnvironmentId(environmentId: string): string {
  const clean = environmentId.trim();
  if (!clean) {
    throw new Error('environmentId is required for credential custody');
  }
  return clean;
}

function credentialKeyFor(environmentId: string): string {
  return `${CREDENTIAL_KEY_PREFIX}${encodeURIComponent(environmentId)}`;
}

function parseCredentialRecord(raw: string, expectedEnvId: string): MobileCredentialRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Stored credential record for "${expectedEnvId}" is malformed JSON`);
  }
  if (!isJsonRecord(parsed)) {
    throw new Error(`Stored credential record for "${expectedEnvId}" must be a JSON object`);
  }
  const envId = typeof parsed['environmentId'] === 'string' ? parsed['environmentId'].trim() : '';
  const deviceId = typeof parsed['deviceId'] === 'string' ? parsed['deviceId'].trim() : '';
  const deviceName = typeof parsed['deviceName'] === 'string' ? parsed['deviceName'].trim() : '';
  const token = typeof parsed['token'] === 'string' ? parsed['token'].trim() : '';
  const savedAt = typeof parsed['savedAt'] === 'number' && Number.isFinite(parsed['savedAt']) ? parsed['savedAt'] : 0;

  if (!envId || !deviceId || !token) {
    throw new Error(`Stored credential record for "${expectedEnvId}" is missing required fields`);
  }

  let scopes: readonly string[] | undefined;
  if (Array.isArray(parsed['scopes'])) {
    const out: string[] = [];
    for (const s of parsed['scopes']) {
      if (typeof s === 'string') out.push(s);
    }
    scopes = out;
  }

  return {
    environmentId: envId,
    deviceId,
    deviceName: deviceName || 'GoodVibes Mobile',
    token,
    ...(typeof parsed['principalId'] === 'string' && parsed['principalId'].trim().length > 0
      ? { principalId: parsed['principalId'].trim() }
      : {}),
    ...(scopes ? { scopes } : {}),
    ...(typeof parsed['relayPairing'] === 'string' && parsed['relayPairing'].trim().length > 0
      ? { relayPairing: parsed['relayPairing'].trim() }
      : {}),
    savedAt,
  };
}

/**
 * Typed credential vault over a `SecureStorageAdapter` (Keychain / Keystore).
 * Never includes bearer tokens in thrown error messages.
 */
export class MobileCredentialVault {
  private readonly store: SecureStorageAdapter;
  private readonly defaultRequireBiometric: boolean;
  private readonly service: string;

  constructor(
    store: SecureStorageAdapter,
    options?: {
      readonly requireBiometric?: boolean | undefined;
      readonly service?: string | undefined;
    },
  ) {
    this.store = store;
    this.defaultRequireBiometric = options?.requireBiometric ?? false;
    this.service = options?.service ?? NATIVE_SECURE_STORE_DEFAULT_SERVICE;
  }

  private resolveOptions(options?: SecureStorageOptions): SecureStorageOptions {
    return {
      service: options?.service ?? this.service,
      requireBiometric: options?.requireBiometric ?? this.defaultRequireBiometric,
    };
  }

  async saveCredential(record: MobileCredentialRecord, options?: SecureStorageOptions): Promise<void> {
    const envId = validateEnvironmentId(record.environmentId);
    const deviceId = record.deviceId.trim();
    const token = record.token.trim();
    if (!deviceId) {
      throw new Error(`deviceId is required to save credential for "${envId}"`);
    }
    if (!token) {
      throw new Error(`Bearer token is required to save credential for "${envId}"`);
    }

    const sanitized: MobileCredentialRecord = {
      environmentId: envId,
      deviceId,
      deviceName: record.deviceName.trim() || 'GoodVibes Mobile',
      token,
      ...(record.principalId?.trim() ? { principalId: record.principalId.trim() } : {}),
      ...(record.scopes ? { scopes: [...record.scopes] } : {}),
      ...(record.relayPairing?.trim() ? { relayPairing: record.relayPairing.trim() } : {}),
      savedAt: Number.isFinite(record.savedAt) ? record.savedAt : Date.now(),
    };

    const resolvedOpts = this.resolveOptions(options);
    await this.store.set(credentialKeyFor(envId), JSON.stringify(sanitized), resolvedOpts);

    const existing = await this.listEnvironmentIds();
    if (!existing.includes(envId)) {
      await this.store.set(
        ENVIRONMENT_INDEX_KEY,
        JSON.stringify([...existing, envId]),
        { service: resolvedOpts.service, requireBiometric: false },
      );
    }
  }

  async loadCredential(
    environmentId: string,
    options?: SecureStorageOptions,
  ): Promise<MobileCredentialRecord | null> {
    const envId = validateEnvironmentId(environmentId);
    const raw = await this.store.get(credentialKeyFor(envId), this.resolveOptions(options));
    if (raw === null) return null;
    return parseCredentialRecord(raw, envId);
  }

  async deleteCredential(environmentId: string, options?: SecureStorageOptions): Promise<void> {
    const envId = validateEnvironmentId(environmentId);
    const resolvedOpts = this.resolveOptions(options);
    await this.store.remove(credentialKeyFor(envId), resolvedOpts);
    const existing = await this.listEnvironmentIds();
    if (existing.includes(envId)) {
      await this.store.set(
        ENVIRONMENT_INDEX_KEY,
        JSON.stringify(existing.filter((id) => id !== envId)),
        { service: resolvedOpts.service, requireBiometric: false },
      );
    }
  }

  async listEnvironmentIds(): Promise<readonly string[]> {
    const raw = await this.store.get(ENVIRONMENT_INDEX_KEY, {
      service: this.service,
      requireBiometric: false,
    });
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const out: string[] = [];
      for (const item of parsed) {
        if (typeof item === 'string' && item.trim().length > 0 && !out.includes(item)) {
          out.push(item);
        }
      }
      return out;
    } catch {
      return [];
    }
  }
}
