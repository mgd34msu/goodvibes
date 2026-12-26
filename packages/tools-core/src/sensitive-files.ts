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

