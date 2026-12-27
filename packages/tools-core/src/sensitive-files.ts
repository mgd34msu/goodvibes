import { realpathSync, type Stats } from 'node:fs';
import { relative } from 'node:path';
import { foldCase, otherNamesOf } from '@goodvibes/sandbox';

/** Which files hold passwords and keys, by their names in small letters. A program on another computer goes by the same. */
export const SENSITIVE_NAMES = {
  /** These only show what such a file looks like. */
  templates: ['.env.example', '.env.sample', '.env.template', '.env.dist'],
  /** All that is in them. */
  folders: ['.aws', '.ssh', '.gnupg', '.kube'],
  files: [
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
  ],
  /** How such a name begins, and how it ends. */
  between: [['.env.', ''], ['id_rsa.', ''], ['id_dsa.', ''], ['id_ecdsa.', ''], ['id_ed25519.', ''], ['service-account', '.json']],
  endings: ['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.kdbx'],
} as const;

const TEMPLATES: ReadonlySet<string> = new Set(SENSITIVE_NAMES.templates);
const FOLDERS: ReadonlySet<string> = new Set(SENSITIVE_NAMES.folders);
const FILES: ReadonlySet<string> = new Set(SENSITIVE_NAMES.files);

/**
 * Patterns that keep ripgrep from opening such files. Those that can't be told from a template by a pattern are only left
 * out of what it finds.
 */
export const SENSITIVE_RIPGREP_EXCLUDE_GLOBS: readonly string[] = [
  ...SENSITIVE_NAMES.files.map((name) => `!${name}`),
  ...SENSITIVE_NAMES.between.filter(([beginning]) => beginning !== '.env.').map(([beginning, end]) => `!${beginning}*${end}`),
  ...SENSITIVE_NAMES.endings.map((end) => `!*${end}`),
  ...SENSITIVE_NAMES.folders.map((folder) => `!${folder}/**`),
];

/**
 * Whether a path from the workspace on is that of a file with passwords or keys, which a search and a code index on
 * another computer leave out.
 */
export function isSensitiveWorkspaceFilePath(relPath: string): boolean {
  const names = foldCase(relPath).split(/[\\/]/).filter((name) => name !== '' && name !== '.');
  const name = names.pop();
  if (name === undefined) return false;
  if (names.some((folder) => FOLDERS.has(folder))) return true;
  if (TEMPLATES.has(name)) return false;
  return FILES.has(name)
    || SENSITIVE_NAMES.between.some(([beginning, end]) => name.startsWith(beginning) && name.endsWith(end))
    || SENSITIVE_NAMES.endings.some((end) => name.length > end.length && name.endsWith(end));
}

/**
 * Whether one of the other names (hard links) that a file has in the folder `root` is such a path: `file` is what is at its
 * real path. `askedAt`: when the work began, for one that goes through many files.
 */
export async function isSensitiveByOtherName(
  root: string,
  path: string,
  file: Stats,
  askedAt?: number,
  isSensitive: (relPath: string) => boolean = isSensitiveWorkspaceFilePath,
): Promise<boolean> {
  if (file.nlink < 2) return false;
  const names = await otherNamesOf(path, file, root, askedAt);
  if (names.length === 0) return false;
  const top = realpathSync(root);
  return names.some((name) => isSensitive(relative(top, name)));
}
