import { redactLocalText } from '@goodvibes/redaction';

const ALLOWED_ENV_TEMPLATE_NAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
]);

const SENSITIVE_DIR_SEGMENTS = new Set([
  '.aws',
  '.ssh',
  '.gnupg',
  '.kube',
]);

const SENSITIVE_EXACT_BASENAMES = new Set([
  '.env',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.dockercfg',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'credentials.json',
  'credentials.yaml',
  'credentials.yml',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  'auth.json',
  'kubeconfig',
]);

const SENSITIVE_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.kdbx',
]);

/**
 * Negative ripgrep `--glob` patterns excluding sensitive credential, key, and secret files
 * from workspace text search so `grep` cannot bypass `PolicyGate` sensitive-file protections.
 */
export const SENSITIVE_RIPGREP_EXCLUDE_GLOBS: readonly string[] = [
  '!.env',
  '!.env.*',
  '!*.pem',
  '!*.key',
  '!*.p12',
  '!*.pfx',
  '!*.jks',
  '!*.keystore',
  '!*.kdbx',
  '!id_rsa',
  '!id_rsa.*',
  '!id_dsa',
  '!id_dsa.*',
  '!id_ecdsa',
  '!id_ecdsa.*',
  '!id_ed25519',
  '!id_ed25519.*',
  '!credentials.json',
  '!credentials.yaml',
  '!credentials.yml',
  '!secrets.json',
  '!secrets.yaml',
  '!secrets.yml',
  '!service-account*.json',
  '!.npmrc',
  '!.netrc',
  '!.pypirc',
  '!.dockercfg',
  '!auth.json',
  '!kubeconfig',
  '!.aws/**',
  '!.ssh/**',
  '!.gnupg/**',
  '!.kube/**',
];

/**
 * Returns `true` when a workspace-relative path targets a sensitive credential/key/secret file
 * that should be excluded from workspace grep and remote code-index embedding by default.
 */
export function isSensitiveWorkspaceFilePath(relPath: string): boolean {
  const norm = relPath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!norm) return false;
  const segments = norm.split('/').filter(Boolean);
  if (segments.length === 0) return false;

  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i]!.toLowerCase();
    if (SENSITIVE_DIR_SEGMENTS.has(seg)) return true;
  }

  const base = segments[segments.length - 1]!.toLowerCase();
  if (ALLOWED_ENV_TEMPLATE_NAMES.has(base)) return false;
  if (SENSITIVE_EXACT_BASENAMES.has(base)) return true;
  if (base.startsWith('.env.')) return true;
  if (
    base.startsWith('id_rsa.')
    || base.startsWith('id_dsa.')
    || base.startsWith('id_ecdsa.')
    || base.startsWith('id_ed25519.')
  ) {
    return true;
  }
  if (base.startsWith('service-account') && base.endsWith('.json')) {
    return true;
  }
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx > 0) {
    const ext = base.slice(dotIdx);
    if (SENSITIVE_EXTENSIONS.has(ext)) return true;
  }
  return false;
}

const MULTILINE_PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|[\s\S]*$)/g;

/**
 * Redact multi-line PEM private keys, multi-line vault secrets, and all `redactLocalText`
 * patterns while strictly preserving newline counts so line-indexed slicing (`read`, `grep`)
 * keeps accurate line numbers and can never leak inner lines of multi-line secrets.
 */
export function redactTextPreservingLines(
  raw: string,
  secretValues?: readonly string[],
): string {
  if (!raw) return raw;
  // 1. Replace multi-line PEM private key blocks line-for-line so line indices remain intact.
  let out = raw.replace(MULTILINE_PEM_PRIVATE_KEY_RE, (match) =>
    match
      .split('\n')
      .map(() => '[REDACTED_PRIVATE_KEY]')
      .join('\n'),
  );

  // 2. Replace any multi-line exact vault secret literals line-for-line before single-line redaction.
  if (secretValues && secretValues.length > 0) {
    const multilineSecrets = secretValues
      .filter((s) => typeof s === 'string' && s.length >= 6 && (s.includes('\n') || s.includes('\r')))
      .sort((a, b) => b.length - a.length);
    for (const secret of multilineSecrets) {
      if (!out.includes(secret)) continue;
      const replacement = secret
        .split('\n')
        .map(() => '[REDACTED_SECRET]')
        .join('\n');
      out = out.split(secret).join(replacement);
    }
  }

  // 3. Apply standard local redaction line-by-line (safe because all multi-line patterns were handled above).
  if (!out.includes('\n')) {
    return redactLocalText(out, secretValues);
  }
  return out
    .split('\n')
    .map((line) => redactLocalText(line, secretValues))
    .join('\n');
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Slice from the start of `text` without leaving an unpaired trailing UTF-16 high surrogate. */
export function sliceUtf16SafeStart(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  let end = maxLen;
  if (end > 0 && isHighSurrogate(text.charCodeAt(end - 1))) {
    end -= 1;
  }
  return text.slice(0, end);
}

/** Slice from the end of `text` without leaving an unpaired leading UTF-16 low surrogate. */
export function sliceUtf16SafeEnd(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  let start = text.length - maxLen;
  if (start < text.length && isLowSurrogate(text.charCodeAt(start))) {
    start += 1;
  }
  return text.slice(start);
}
