import type { ConfigManager } from '../config/index.ts';
import { ConfigError } from '@goodvibes/engine/platform/platform/types/errors';
import {
  DEFAULT_CONTROL_PLANE_PORT,
  deriveControlPlaneBaseUrl,
  parseDaemonOrigin,
  readConnectedDaemonOrigin,
  readControlPlaneBinding,
} from '@goodvibes/engine/platform/platform/config/control-plane-base-url';
import { dialHostForConfiguredHost } from '@goodvibes/engine/terminal-shell/agent-turn/connected-host-dial';
import { isThisMachineHost } from '@goodvibes/engine/platform/platform/runtime/client/daemon-target-resolver';
import { resolveFeatureEnablementWrite } from '../runtime/feature-enablement.ts';
import type { GoodVibesCliCommand, GoodVibesCliFlags } from './types.ts';
import { RUNTIME_ENDPOINT_CONFIG_KEYS, hostModeForHostname } from './endpoints.ts';
import type { RuntimeEndpointId } from './endpoints.ts';

// `-c key=value` and a single runtime write have one owner, shared with the terminal app.
import { applyRuntimeConfigValue } from '@goodvibes/engine/terminal-shell/cli-config-overrides';
export { applyRuntimeConfigOverrides, applyRuntimeConfigValue } from '@goodvibes/engine/terminal-shell/cli-config-overrides';

function parseRuntimeUrl(rawValue: string, source: string): string {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    throw new ConfigError(`${source} requires a non-empty http(s)://host:port value.`);
  }

  const hasExplicitScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed);
  const value = hasExplicitScheme ? trimmed : `http://${trimmed}`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${source} must be a valid http(s)://host:port URL.`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(`${source} must use http:// or https://.`);
  }
  if (!url.hostname) {
    throw new ConfigError(`${source} must include a hostname.`);
  }
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash || url.username || url.password) {
    throw new ConfigError(`${source} must point at the connected GoodVibes API root, not a path, query, hash or user name.`);
  }

  // Without a port, the daemon's default port: a bare host names a GoodVibes daemon, not a web server.
  // The URL parser drops a port equal to the scheme's default, so a written port is read from the text.
  const writtenPort = /^[a-z][a-z\d+.-]*:\/\/(?:\[[^\]]*\]|[^/:?#]*):(\d+)/i.exec(value)?.[1];
  const port = writtenPort ? Number.parseInt(writtenPort, 10) : DEFAULT_CONTROL_PLANE_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(`${source} port must be from 1 to 65535.`);
  }
  if (!hasExplicitScheme) {
    const rawHost = url.hostname.replace(/^\[(.*)\]$/, '$1');
    const localHost = isThisMachineHost(dialHostForConfiguredHost(rawHost));
    if (!localHost) {
      // Never silently default a remote host to cleartext http://.
      const hostPort = `${formatUrlHost(rawHost)}:${port}`;
      throw new ConfigError(
        `'${rawHost}' is another machine, and its connection type was not stated. `
        + `Pass an explicit scheme: ${source} https://${hostPort} (encrypted), or ${source} http://${hostPort} to send credentials unencrypted.`,
      );
    }
  }
  const origin = parseDaemonOrigin(`${url.protocol}//${url.host.replace(/:\d+$/, '')}:${port}`);
  if (!origin) throw new ConfigError(`${source} must be a valid http(s)://host:port URL.`);
  return origin.baseUrl;
}

export function applyRuntimeUrlOverride(
  configManager: ConfigManager,
  rawValue: string,
  source = '--runtime-url',
): readonly string[] {
  try {
    // The stated origin, scheme included, is the connected host for this run (connected-host-dial.ts reads it first).
    applyRuntimeConfigValue(configManager, 'daemon.connectedHost.url', parseRuntimeUrl(rawValue, source));
    return [];
  } catch (error) {
    return [error instanceof Error ? error.message : `Invalid ${source}`];
  }
}

/**
 * Apply --enable/--disable as RUNTIME-ONLY writes to the
 * feature's domain settings key (the dissolved feature model has no separate
 * enablement namespace). Nothing is persisted: the write lands on the
 * in-memory config just like --config overrides, and the settings-derived
 * gate seeding in bootstrap picks it up. Returns honest per-feature errors
 * (unknown ids, always-available features) instead of silently accepting
 * anything, matching applyRuntimeConfigOverrides' contract.
 */
export function applyRuntimeFeatureOverrides(
  configManager: ConfigManager,
  options: {
    readonly enableFeatures: readonly string[];
    readonly disableFeatures: readonly string[];
  },
): readonly string[] {
  const errors: string[] = [];
  const requests = [
    ...options.enableFeatures.map((featureId) => ({ featureId, desired: 'enabled' as const, flag: '--enable' })),
    ...options.disableFeatures.map((featureId) => ({ featureId, desired: 'disabled' as const, flag: '--disable' })),
  ];
  for (const request of requests) {
    try {
      const write = resolveFeatureEnablementWrite(request.featureId, request.desired);
      applyRuntimeConfigValue(configManager, write.key, write.value);
    } catch (error) {
      errors.push(error instanceof Error
        ? `Invalid ${request.flag} ${request.featureId}. ${error.message}`
        : `Invalid ${request.flag} ${request.featureId}`);
    }
  }
  return errors;
}

export function applyRuntimeEndpointFlagOverrides(
  configManager: ConfigManager,
  endpoint: RuntimeEndpointId,
  flags: Pick<GoodVibesCliFlags, 'hostname' | 'port'>,
): readonly string[] {
  const keys = RUNTIME_ENDPOINT_CONFIG_KEYS[endpoint];
  const errors: string[] = [];

  if (flags.hostname !== undefined) {
    try {
      applyRuntimeConfigValue(configManager, keys.hostMode, hostModeForHostname(flags.hostname));
      applyRuntimeConfigValue(configManager, keys.host, flags.hostname);
    } catch (error) {
      errors.push(error instanceof Error
        ? `Invalid --hostname. ${error.message}`
        : 'Invalid --hostname.');
    }
  }

  if (flags.port !== undefined) {
    try {
      applyRuntimeConfigValue(configManager, keys.port, flags.port);
    } catch (error) {
      errors.push(error instanceof Error
        ? `Invalid --port. ${error.message}`
        : 'Invalid --port.');
    }
  }

  return errors;
}

function formatUrlHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function resolveTargetDaemonUrlFromFlags(
  configManager: ConfigManager,
  flags: Pick<GoodVibesCliFlags, 'hostname' | 'port'>,
): string {
  if (flags.port !== undefined && (!Number.isInteger(flags.port) || flags.port < 1 || flags.port > 65535)) {
    throw new ConfigError('--port must be from 1 to 65535.');
  }

  const binding = readControlPlaneBinding((key) => configManager.get(key as never));

  if (flags.hostname !== undefined) {
    const trimmed = flags.hostname.trim();
    if (trimmed.length === 0) {
      throw new ConfigError('--host requires a non-empty host name or http(s)://host[:port] URL.');
    }

    if (/^[a-z][a-z\d+.-]*:\/\//i.test(trimmed)) {
      const bareIpv6 = /^(https?):\/\/([0-9a-f]*:[0-9a-f:.]*:[0-9a-f:.]*)\/?$/i.exec(trimmed);
      const normalizedInput = bareIpv6 ? `${bareIpv6[1]!.toLowerCase()}://[${bareIpv6[2]!}]` : trimmed;
      let url: URL;
      try {
        url = new URL(normalizedInput);
      } catch {
        throw new ConfigError('--host must be a valid host name or http(s)://host[:port] URL.');
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new ConfigError('--host must use http:// or https://.');
      }
      if (!url.hostname) {
        throw new ConfigError('--host must include a hostname.');
      }
      if ((url.pathname && url.pathname !== '/') || url.search || url.hash || url.username || url.password) {
        throw new ConfigError('--host must point at the GoodVibes API root, not a path, query, hash or user name.');
      }
      const writtenPortRaw = /^[a-z][a-z\d+.-]*:\/\/(?:\[[^\]]*\]|[^/:?#]*):(\d+)/i.exec(normalizedInput)?.[1];
      const writtenPort = writtenPortRaw ? Number.parseInt(writtenPortRaw, 10) : undefined;
      if (writtenPort !== undefined && flags.port !== undefined && writtenPort !== flags.port) {
        throw new ConfigError(`--host names port ${writtenPort} and --port says ${flags.port}.`);
      }
      const port = writtenPort ?? flags.port ?? (url.protocol === 'https:' ? 443 : 80);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new ConfigError('--host port must be from 1 to 65535.');
      }
      const origin = parseDaemonOrigin(`${url.protocol}//${url.host.replace(/:\d+$/, '')}:${port}`);
      if (!origin) throw new ConfigError('--host must be a valid host name or http(s)://host[:port] URL.');
      return origin.baseUrl;
    }

    if (/[/?#@\s]/.test(trimmed)) {
      throw new ConfigError('--host must be a host name, IP address, or http(s)://host[:port] URL.');
    }

    let rawHost = trimmed;
    let inlinePort: number | undefined;
    const bracketedWithPort = /^\[([0-9a-f:.]+)\]:(\d+)$/i.exec(trimmed);
    const bracketedOnly = /^\[([0-9a-f:.]+)\]$/i.exec(trimmed);
    if (bracketedWithPort) {
      rawHost = bracketedWithPort[1]!;
      inlinePort = Number.parseInt(bracketedWithPort[2]!, 10);
    } else if (bracketedOnly) {
      rawHost = bracketedOnly[1]!;
    } else {
      const colons = trimmed.split(':').length - 1;
      if (colons === 1) {
        const [hostPart, portPart] = trimmed.split(':');
        if (!hostPart || !portPart || !/^\d+$/.test(portPart)) {
          throw new ConfigError('--host must be a host name, IP address, or http(s)://host[:port] URL.');
        }
        rawHost = hostPart;
        inlinePort = Number.parseInt(portPart, 10);
      }
    }

    if (inlinePort !== undefined && flags.port !== undefined && inlinePort !== flags.port) {
      throw new ConfigError(`--host names port ${inlinePort} and --port says ${flags.port}.`);
    }

    const dialedHost = dialHostForConfiguredHost(rawHost);
    const localHost = isThisMachineHost(dialedHost);
    const port = inlinePort ?? flags.port ?? (localHost ? binding.port : DEFAULT_CONTROL_PLANE_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new ConfigError('--port must be from 1 to 65535.');
    }
    if (!localHost) {
      // Mirror resolveRemoteDaemonTarget: never silently default a remote host to cleartext http://.
      const hostPort = `${formatUrlHost(rawHost)}:${port}`;
      throw new ConfigError(
        `'${rawHost}' is another machine, and its connection type was not stated. `
        + `Pass an explicit scheme: --host https://${hostPort} (encrypted), or --host http://${hostPort} to send credentials unencrypted.`,
      );
    }
    const scheme = binding.tlsMode !== 'off' && binding.tlsMode !== 'none' ? 'https:' : 'http:';
    const origin = parseDaemonOrigin(`${scheme}//${formatUrlHost(dialedHost)}:${port}`);
    if (!origin) throw new ConfigError('--host must be a valid host name or http(s)://host[:port] URL.');
    return origin.baseUrl;
  }

  // Only `--port` was given: preserve the current host/scheme (connected host if configured, else local control-plane).
  const currentOrigin = readConnectedDaemonOrigin((key) => configManager.get(key))
    ?? parseDaemonOrigin(deriveControlPlaneBaseUrl(binding, 'loopback'));
  if (!currentOrigin) {
    throw new ConfigError('Could not determine the daemon host for --port.');
  }
  const updated = parseDaemonOrigin(`${currentOrigin.scheme}://${formatUrlHost(currentOrigin.host)}:${flags.port!}`);
  if (!updated) throw new ConfigError('Invalid --port.');
  return updated.baseUrl;
}

export function applyRuntimeCommandEndpointFlagOverrides(
  configManager: ConfigManager,
  command: GoodVibesCliCommand,
  flags: Pick<GoodVibesCliFlags, 'hostname' | 'port'>,
): readonly string[] {
  if (flags.hostname === undefined && flags.port === undefined) return [];
  if (command === 'pair' || command === 'ps') {
    try {
      const targetUrl = resolveTargetDaemonUrlFromFlags(configManager, flags);
      applyRuntimeConfigValue(configManager, 'daemon.connectedHost.url', targetUrl);
      return [];
    } catch (error) {
      return [error instanceof Error ? error.message : 'Invalid --host/--port.'];
    }
  }
  return [];
}
