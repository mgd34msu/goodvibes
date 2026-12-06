/**
 * remote-access/guided-https.ts
 *
 * Strictly read-only HTTPS capability detector for LAN serving (`webui enable --lan`)
 * and LAN device pairing (`pair --lan`).
 *
 * Detects concrete HTTPS upgrade paths available on this machine without ever
 * spawning an unreviewed process or mutating state:
 *   1. Tailscale Serve availability + MagicDNS hostname (reusing `detectTailscale`
 *      from `./tailscale.ts`, or consuming pre-probed `StableHostInputs` state).
 *   2. Existing local TLS cert + key files configured in `secureAddress.*` or
 *      `controlPlane.tls.*`.
 *   3. `mkcert` availability on `PATH` (pure `existsSync`/`statSync` scan) with
 *      exact copy-paste commands to mint and serve trusted local LAN certificates.
 *   4. GoodVibes' built-in one-command LAN HTTPS (`webui enable --lan --https`).
 */
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { detectTailscale, type TailscaleCommandRunner, type TailscaleDetection } from './tailscale.js';

/** Browser capabilities that require a secure context (HTTPS) on a LAN origin. */
export const HTTPS_UNLOCKED_FEATURES: readonly string[] = [
  'PWA install',
  'Web Push',
  'WebAuthn passkeys',
  'camera',
  'microphone',
];

/** Plain-language summary of what works on plain HTTP vs what unlocks with HTTPS. */
export const PLAIN_HTTP_FALLBACK_NOTE =
  'Plain HTTP fallback keeps working on your LAN for chat, sessions, tasks, and approvals, while HTTPS unlocks PWA install, Web Push, WebAuthn passkeys, camera, and microphone.';

export interface GuidedHttpsTailscaleOption {
  readonly available: boolean;
  readonly loggedIn: boolean;
  readonly magicDnsName?: string | undefined;
  readonly httpsUrl?: string | undefined;
  readonly serveCommand?: string | undefined;
  readonly detail: string;
}

export interface GuidedHttpsLocalCertOption {
  readonly configured: boolean;
  readonly exists: boolean;
  readonly source: 'secure-address' | 'control-plane-tls' | 'none';
  readonly certFile?: string | undefined;
  readonly keyFile?: string | undefined;
  readonly enableCommand?: string | undefined;
}

export interface GuidedHttpsMkcertOption {
  readonly available: boolean;
  readonly binaryPath?: string | undefined;
  readonly host: string;
  readonly certFile: string;
  readonly keyFile: string;
  readonly generateCommand: string;
  readonly enableCommand: string;
}

export type GuidedHttpsRecommendedKind = 'tailscale' | 'local-cert' | 'mkcert' | 'built-in';

export interface GuidedHttpsOptions {
  readonly port: number;
  readonly tailscale: GuidedHttpsTailscaleOption;
  readonly localCert: GuidedHttpsLocalCertOption;
  readonly mkcert: GuidedHttpsMkcertOption;
  readonly builtInCommand: string;
  readonly recommendedKind: GuidedHttpsRecommendedKind;
  readonly unlocks: readonly string[];
  readonly plainHttpNote: string;
}

export interface DetectGuidedHttpsInput {
  /** Local daemon control-plane port fronted by HTTPS / Tailscale Serve (defaults to 3421). */
  readonly port?: number | undefined;
  /** LAN hostname or IP to place in generated `mkcert` commands (defaults to `goodvibes.local`). */
  readonly host?: string | undefined;
  /** Directory suggested for `mkcert` output files (defaults to `~/.goodvibes/certs`). */
  readonly certDir?: string | undefined;
  /** Configured `secureAddress.certFile` path, if any. */
  readonly configuredCertFile?: string | undefined;
  /** Configured `secureAddress.keyFile` path, if any. */
  readonly configuredKeyFile?: string | undefined;
  /** Configured `controlPlane.tls.certFile` path, if any. */
  readonly controlPlaneTlsCertFile?: string | undefined;
  /** Configured `controlPlane.tls.keyFile` path, if any. */
  readonly controlPlaneTlsKeyFile?: string | undefined;
  /**
   * Pre-probed Tailscale state (e.g. from `StableHostInputs.tailscale` or a daemon
   * `tailscale.get` reply). When provided, no subprocess is invoked.
   */
  readonly tailscaleState?: {
    readonly available?: boolean | undefined;
    readonly up?: boolean | undefined;
    readonly loggedIn?: boolean | undefined;
    readonly magicDnsName?: string | undefined;
    readonly httpsUrl?: string | undefined;
    readonly detail?: string | undefined;
  } | undefined;
  /**
   * Whether to run read-only `detectTailscale` when `tailscaleState` is omitted.
   * Defaults to true. Set false when the caller already knows Tailscale should not be probed.
   */
  readonly probeTailscale?: boolean | undefined;
  /** Injectable Tailscale command runner for tests. */
  readonly tailscaleRunner?: TailscaleCommandRunner | undefined;
  /** Injectable `PATH` string for tests (defaults to `process.env.PATH`). */
  readonly envPath?: string | undefined;
  /** Injectable file-existence predicate for tests (defaults to checking regular files on disk). */
  readonly fileExists?: ((path: string) => boolean) | undefined;
  /** Injectable platform name for Windows `.exe` lookup in tests (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform | undefined;
}

function defaultFileExists(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

const SAFE_HOST_RE = /^(?!-)[a-zA-Z0-9.:-]+$/;
const SHELL_SAFE_RE = /^[a-zA-Z0-9_./:@%+=,-]+$/;

function shellQuote(value: string): string {
  if (value.length > 0 && SHELL_SAFE_RE.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function normalizeHost(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return 'goodvibes.local';
  let candidate: string;
  try {
    const parsed = trimmed.includes('://') ? new URL(trimmed) : new URL(`http://${trimmed}`);
    candidate = parsed.hostname.replace(/^\[|\]$/g, '').trim();
  } catch {
    candidate = trimmed.replace(/^\[|\]$/g, '').split(':')[0]?.trim() ?? '';
  }
  if (!candidate || candidate.length > 253 || !SAFE_HOST_RE.test(candidate) || !/[a-zA-Z0-9]/.test(candidate)) {
    return 'goodvibes.local';
  }
  return candidate;
}

function findBinaryOnPath(
  binaryName: string,
  envPath: string,
  fileExists: (path: string) => boolean,
  platform: NodeJS.Platform,
): string | undefined {
  if (!envPath) return undefined;
  const candidates = platform === 'win32'
    ? [`${binaryName}.exe`, `${binaryName}.cmd`, `${binaryName}.bat`, binaryName]
    : [binaryName];
  const pathDelimiter = platform === 'win32' ? ';' : ':';
  for (const rawDir of envPath.split(pathDelimiter)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    for (const candidate of candidates) {
      const fullPath = join(dir, candidate);
      if (fileExists(fullPath)) return fullPath;
    }
  }
  return undefined;
}

function resolveTailscaleOption(
  port: number,
  input: DetectGuidedHttpsInput,
): GuidedHttpsTailscaleOption {
  const serveCmd = `tailscale serve --bg http://127.0.0.1:${port}`;
  if (input.tailscaleState !== undefined) {
    const loggedIn = input.tailscaleState.loggedIn ?? input.tailscaleState.up ?? false;
    const rawDns = input.tailscaleState.magicDnsName?.trim().replace(/\.$/, '');
    const httpsUrl = input.tailscaleState.httpsUrl?.trim()
      || (rawDns ? `https://${rawDns}` : undefined);
    const available = input.tailscaleState.available ?? (loggedIn || Boolean(rawDns) || Boolean(httpsUrl));
    if (available && loggedIn && httpsUrl) {
      return {
        available: true,
        loggedIn: true,
        ...(rawDns ? { magicDnsName: rawDns } : {}),
        httpsUrl,
        serveCommand: serveCmd,
        detail: input.tailscaleState.detail ?? `tailscale is connected${rawDns ? ` as ${rawDns}` : ''}`,
      };
    }
    if (available) {
      return {
        available: true,
        loggedIn,
        ...(rawDns ? { magicDnsName: rawDns } : {}),
        detail: input.tailscaleState.detail
          ?? (loggedIn
            ? 'tailscale is connected but reports no MagicDNS name'
            : 'tailscale is installed but not connected'),
      };
    }
    return {
      available: false,
      loggedIn: false,
      detail: input.tailscaleState.detail ?? 'tailscale binary not found',
    };
  }

  if (input.probeTailscale === false) {
    return { available: false, loggedIn: false, detail: 'tailscale not probed' };
  }

  const detected: TailscaleDetection = detectTailscale(input.tailscaleRunner);
  if (detected.available && detected.loggedIn && detected.httpsUrl) {
    return {
      available: true,
      loggedIn: true,
      ...(detected.magicDnsName ? { magicDnsName: detected.magicDnsName } : {}),
      httpsUrl: detected.httpsUrl,
      serveCommand: serveCmd,
      detail: detected.detail,
    };
  }
  return {
    available: detected.available,
    loggedIn: detected.loggedIn,
    ...(detected.magicDnsName ? { magicDnsName: detected.magicDnsName } : {}),
    detail: detected.detail,
  };
}

function resolveLocalCertOption(
  input: DetectGuidedHttpsInput,
  fileExists: (path: string) => boolean,
): GuidedHttpsLocalCertOption {
  const candidates: ReadonlyArray<{
    readonly source: 'secure-address' | 'control-plane-tls';
    readonly certFile: string;
    readonly keyFile: string;
  }> = [
    {
      source: 'secure-address',
      certFile: (input.configuredCertFile ?? '').trim(),
      keyFile: (input.configuredKeyFile ?? '').trim(),
    },
    {
      source: 'control-plane-tls',
      certFile: (input.controlPlaneTlsCertFile ?? '').trim(),
      keyFile: (input.controlPlaneTlsKeyFile ?? '').trim(),
    },
  ];

  let fallback: GuidedHttpsLocalCertOption | undefined;
  for (const candidate of candidates) {
    if (!candidate.certFile || !candidate.keyFile) continue;
    const exists = fileExists(candidate.certFile) && fileExists(candidate.keyFile);
    const option: GuidedHttpsLocalCertOption = {
      configured: true,
      exists,
      source: candidate.source,
      certFile: candidate.certFile,
      keyFile: candidate.keyFile,
      enableCommand: `goodvibes-daemon webui enable --lan --https --certificate own-files --cert-file ${shellQuote(candidate.certFile)} --key-file ${shellQuote(candidate.keyFile)}`,
    };
    if (exists) return option;
    if (fallback === undefined) fallback = option;
  }

  return fallback ?? {
    configured: false,
    exists: false,
    source: 'none',
  };
}

/**
 * Inspect local HTTPS options in strictly read-only fashion:
 *  - Tailscale Serve + MagicDNS hostname
 *  - Configured/existing local TLS cert + key files
 *  - `mkcert` on PATH with exact copy-paste cert generation + enable commands
 *  - Built-in `webui enable --lan --https`
 */
export function detectGuidedHttpsOptions(input: DetectGuidedHttpsInput = {}): GuidedHttpsOptions {
  const port = typeof input.port === 'number' && Number.isFinite(input.port) && input.port > 0
    ? Math.trunc(input.port)
    : 3421;
  const fileExists = input.fileExists ?? defaultFileExists;
  const envPath = input.envPath ?? process.env['PATH'] ?? '';
  const platform = input.platform ?? process.platform;
  const host = normalizeHost(input.host);
  const certDir = (input.certDir ?? '').trim() || join(homedir(), '.goodvibes', 'certs');
  const mkcertCertFile = join(certDir, 'lan-cert.pem');
  const mkcertKeyFile = join(certDir, 'lan-key.pem');

  const tailscale = resolveTailscaleOption(port, input);
  const localCert = resolveLocalCertOption(input, fileExists);
  const mkcertPath = findBinaryOnPath('mkcert', envPath, fileExists, platform);
  const hostArgs = host === 'localhost' || host === '127.0.0.1'
    ? 'localhost 127.0.0.1'
    : `${host} localhost 127.0.0.1`;
  const mkcert: GuidedHttpsMkcertOption = {
    available: mkcertPath !== undefined,
    ...(mkcertPath ? { binaryPath: mkcertPath } : {}),
    host,
    certFile: mkcertCertFile,
    keyFile: mkcertKeyFile,
    generateCommand: `mkdir -p ${shellQuote(certDir)} && mkcert -cert-file ${shellQuote(mkcertCertFile)} -key-file ${shellQuote(mkcertKeyFile)} ${hostArgs}`,
    enableCommand: `goodvibes-daemon webui enable --lan --https --certificate own-files --cert-file ${shellQuote(mkcertCertFile)} --key-file ${shellQuote(mkcertKeyFile)}`,
  };

  const recommendedKind: GuidedHttpsRecommendedKind =
    tailscale.available && tailscale.loggedIn && tailscale.httpsUrl
      ? 'tailscale'
      : localCert.configured && localCert.exists
        ? 'local-cert'
        : mkcert.available
          ? 'mkcert'
          : 'built-in';

  return {
    port,
    tailscale,
    localCert,
    mkcert,
    builtInCommand: 'goodvibes-daemon webui enable --lan --https',
    recommendedKind,
    unlocks: HTTPS_UNLOCKED_FEATURES,
    plainHttpNote: PLAIN_HTTP_FALLBACK_NOTE,
  };
}

export interface FormatGuidedHttpsChecklistOptions {
  /** Leading indentation on each line (default: two spaces). */
  readonly indent?: string | undefined;
  /** Optional custom heading line. */
  readonly heading?: string | undefined;
}

/**
 * Format detected HTTPS options into a concise, actionable CLI checklist that explains
 * what HTTPS unlocks vs. the plain-HTTP fallback and gives copy-pasteable commands.
 */
export function formatGuidedHttpsChecklist(
  options: GuidedHttpsOptions,
  formatOpts: FormatGuidedHttpsChecklistOptions = {},
): string[] {
  const indent = formatOpts.indent ?? '  ';
  const sub = `${indent}  `;
  const heading = formatOpts.heading
    ?? `Guided HTTPS options (unlocks ${options.unlocks.join(', ')}):`;
  const lines: string[] = [
    `${indent}${heading}`,
    `${sub}${options.plainHttpNote}`,
  ];

  let step = 1;
  if (options.tailscale.available && options.tailscale.loggedIn && options.tailscale.httpsUrl && options.tailscale.serveCommand) {
    lines.push(
      `${sub}${step}. Tailscale Serve (detected: ${options.tailscale.magicDnsName ?? options.tailscale.httpsUrl}): ${options.tailscale.serveCommand}`,
      `${sub}   Opens trusted HTTPS at ${options.tailscale.httpsUrl} (or use: goodvibes-daemon webui enable --lan --https-tailscale).`,
    );
    step += 1;
  } else if (options.tailscale.available) {
    lines.push(
      `${sub}${step}. Tailscale detected (${options.tailscale.detail}): sign in / enable MagicDNS, then run: tailscale serve --bg http://127.0.0.1:${options.port}`,
    );
    step += 1;
  }

  if (options.localCert.configured && options.localCert.exists && options.localCert.enableCommand) {
    lines.push(
      `${sub}${step}. Existing local TLS certificate detected (${options.localCert.certFile}):`,
      `${sub}   ${options.localCert.enableCommand}`,
    );
    step += 1;
  }

  if (options.mkcert.available) {
    lines.push(
      `${sub}${step}. mkcert detected on PATH (trusted local LAN cert):`,
      `${sub}   ${options.mkcert.generateCommand}`,
      `${sub}   ${options.mkcert.enableCommand}`,
    );
    step += 1;
  }

  lines.push(
    `${sub}${step}. Built-in LAN HTTPS: ${options.builtInCommand} [--certificate local-authority|lets-encrypt|own-files]`,
  );

  if (!options.tailscale.available) {
    lines.push(
      `${sub}   Or put Tailscale Serve / a reverse proxy in front of http://127.0.0.1:${options.port} and set web.publicBaseUrl to the https:// origin.`,
    );
  }

  return lines;
}
