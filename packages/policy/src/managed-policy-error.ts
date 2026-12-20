export const DEFAULT_MAX_MANAGED_POLICY_BYTES = 256 * 1024;
export const MAX_PLIST_NESTING_DEPTH = 32;
export const FORBIDDEN_PLIST_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export type ManagedPolicyErrorCode =
  | 'READ_FAILED'
  | 'NOT_REGULAR_FILE'
  | 'FILE_TOO_LARGE'
  | 'UNSUPPORTED_BINARY_PLIST'
  | 'UNSAFE_XML_ENTITY'
  | 'MALFORMED_PLIST'
  | 'MALFORMED_JSON'
  | 'SCHEMA_VALIDATION_FAILED';

export class ManagedPolicyError extends Error {
  readonly code: ManagedPolicyErrorCode;
  readonly sourcePath?: string | undefined;

  constructor(code: ManagedPolicyErrorCode, message: string, sourcePath?: string) {
    super(sourcePath ? `Managed policy (${sourcePath}): ${message}` : `Managed policy: ${message}`);
    this.name = 'ManagedPolicyError';
    this.code = code;
    this.sourcePath = sourcePath;
  }
}
