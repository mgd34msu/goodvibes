export interface ConfigV3 {
  readonly version: 3;
  readonly server: {
    readonly host: string;
    readonly port: number;
  };
  readonly timeoutMs: number;
  readonly retry: {
    readonly maxAttempts: number;
    readonly backoffMs: number;
  };
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
  readonly [extension: string]: unknown;
}

export function migrateConfig(input: Record<string, unknown>): ConfigV3 {
  const version = input['version'];
  if (version === 3) {
    return input as unknown as ConfigV3;
  }
  return {
    version: 3,
    server: {
      host: String(input['host'] ?? '127.0.0.1'),
      port: Number(input['port'] ?? 8080),
    },
    timeoutMs: Number(input['timeoutSec'] ?? 30),
    retry: { maxAttempts: 1, backoffMs: 250 },
    logLevel: 'info',
  };
}
