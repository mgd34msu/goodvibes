/** The environments GoodVibes starts `agy` in. */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { buildProgramEnv } from '@goodvibes/driver-core';
import { antigravityKeyName, type AntigravityAuthConfig } from './auth.ts';
import type { AntigravityProfilePaths } from './profile.ts';
import { ANTIGRAVITY_BROWSER_COMMAND } from './sign-in-link.ts';

type BaseEnv = Readonly<Record<string, string | undefined>>;

/**
 * What the user may have set for programs of their own, and what would lead `agy` to another account,
 * project, folder or browser than the profile's.
 */
const NOT_PASSED_ON = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GCLOUD_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
  'AGY_ACP_CCPA_PROJECT',
  'AGY_ACP_ENABLE_OAUTH',
  'AGY_ACP_FORCE_FILE_STORAGE',
  'AGY_CLI_FORCE_FILE_TOKEN_STORAGE',
  'AGY_CLI_DISABLE_AUTO_UPDATE',
  'GEMINI_HOME',
  'BROWSER',
  'PYTHONUNBUFFERED',
  'CHROME_CRASHPAD_PIPE_NAME',
] as const;

/** Where Linux distributions keep the certificates of the system. */
const CERTIFICATE_FILES = [
  '/etc/ssl/certs/ca-bundle.crt',
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt',
  '/etc/ssl/cert.pem',
] as const;

/** The Python inside `agy` looks for certificates where the machine it was built on had them. */
function certificates(env: BaseEnv): Record<string, string> {
  if (process.platform !== 'linux' || env['SSL_CERT_FILE'] || env['SSL_CERT_DIR']) return {};
  const file = [env['NIX_SSL_CERT_FILE'], ...CERTIFICATE_FILES].find((path) => path && isAbsolute(path) && existsSync(path));
  return file ? { SSL_CERT_FILE: file } : {};
}

/** Our values come last, so that nothing the caller hands over can change them. */
function environment(baseEnv: BaseEnv, own: (env: Record<string, string>) => Record<string, string>, overrides: BaseEnv = {}): Record<string, string> {
  const env = buildProgramEnv(baseEnv, NOT_PASSED_ON, overrides);
  return { ...env, ...certificates(env), ...own(env) };
}

/** The temporary folder, by the names the systems have for it. */
export function temporaryFolder(folder: string): Record<string, string> {
  return { TMPDIR: folder, TEMP: folder, TMP: folder };
}

/** A home for one run, which also takes what the run leaves in its temporary folder. */
function privateHome(home: string): Record<string, string> {
  return { HOME: home, USERPROFILE: home, ...temporaryFolder(home) };
}

/** `agy` only keeps a personal sign-in in a file where it believes to be used from another machine. */
function signInFromFile(env: BaseEnv): Record<string, string> {
  return {
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    SSH_CONNECTION: env['SSH_CONNECTION'] || '127.0.0.1 0 127.0.0.1 0',
  };
}

/** `agy` installed with mise is a stand-in that looks up the real one in the user's home. */
function miseFolders(env: BaseEnv): Record<string, string> {
  if (process.platform === 'win32') return {};
  const home = env['HOME'] || homedir();
  return {
    MISE_CONFIG_DIR: env['MISE_CONFIG_DIR'] || join(env['XDG_CONFIG_HOME'] || join(home, '.config'), 'mise'),
    MISE_DATA_DIR: env['MISE_DATA_DIR'] || join(env['XDG_DATA_HOME'] || join(home, '.local', 'share'), 'mise'),
  };
}

/** For asking its version, installing and updating. With `home`, in an empty home. */
export function antigravitySetupEnvironment(baseEnv: BaseEnv, home?: string): Record<string, string> {
  return environment(baseEnv, () => (home === undefined ? {} : privateHome(home)));
}

/** For `agy usage`, in a home that holds a copy of the sign-in. */
export function environmentForLimits(baseEnv: BaseEnv, home: string): Record<string, string> {
  return environment(baseEnv, (env) => ({
    ...miseFolders(env),
    ...signInFromFile(env),
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    BROWSER: ANTIGRAVITY_BROWSER_COMMAND,
    ...privateHome(home),
  }));
}

/** For `agy acp`: the user's own environment, with the profile's sign-in and nobody else's. */
export function antigravityEnvironment(
  baseEnv: BaseEnv,
  paths: Pick<AntigravityProfilePaths, 'geminiDir'>,
  auth: AntigravityAuthConfig,
  overrides: BaseEnv = {},
): Record<string, string> {
  const keyName = antigravityKeyName(auth.method);
  return environment(baseEnv, (env) => ({
    GEMINI_HOME: paths.geminiDir,
    AGY_ACP_FORCE_FILE_STORAGE: '1',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    // The address of the sign-in page has to arrive as soon as it is printed.
    PYTHONUNBUFFERED: '1',
    BROWSER: ANTIGRAVITY_BROWSER_COMMAND,
    ...(auth.method === 'oauth-personal' ? signInFromFile(env) : {}),
    ...(keyName && auth.apiKey ? { [keyName]: auth.apiKey } : {}),
  }), overrides);
}
