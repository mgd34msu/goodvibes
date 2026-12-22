import type {
  AutonomyLevel,
  DaemonProtocolInfo,
  PermissionMode,
  ProtocolCompatibilityResult,
} from '@goodvibes/contracts';

/**
 * Pure runtime helpers kept local to `client-runtime` so browser/mobile bundles
 * never pull `@goodvibes/contracts`'s Zod runtime schemas into the initial eager chunk.
 */
export const PROTOCOL_VERSION = 1;
export const MIN_COMPATIBLE_PROTOCOL_VERSION = 1;

export function checkProtocolCompatibility(
  daemonInfo: DaemonProtocolInfo | null | undefined,
  clientProtocolVersion: number = PROTOCOL_VERSION,
): ProtocolCompatibilityResult {
  const rawDaemonProto = daemonInfo?.protocolVersion;
  const daemonProtocolVersion =
    typeof rawDaemonProto === 'number' && Number.isInteger(rawDaemonProto) && rawDaemonProto >= 1
      ? rawDaemonProto
      : 1;
  const rawMinClient = daemonInfo?.minClientProtocolVersion;
  const daemonMinClientProtocolVersion =
    typeof rawMinClient === 'number' && Number.isInteger(rawMinClient) && rawMinClient >= 1
      ? rawMinClient
      : 1;

  if (daemonMinClientProtocolVersion > clientProtocolVersion) {
    return {
      compatible: false,
      daemonProtocolVersion,
      clientProtocolVersion,
      reason: `Daemon requires client protocol v${daemonMinClientProtocolVersion}, but this client supports protocol v${clientProtocolVersion}. Please update your GoodVibes client.`,
    };
  }
  if (daemonProtocolVersion > clientProtocolVersion) {
    return {
      compatible: false,
      daemonProtocolVersion,
      clientProtocolVersion,
      reason: `Daemon speaks protocol v${daemonProtocolVersion}, which is newer than this client's protocol v${clientProtocolVersion}. Please update your GoodVibes client.`,
    };
  }
  if (daemonProtocolVersion < MIN_COMPATIBLE_PROTOCOL_VERSION) {
    return {
      compatible: false,
      daemonProtocolVersion,
      clientProtocolVersion,
      reason: `Daemon speaks protocol v${daemonProtocolVersion}, which is older than minimum supported protocol v${MIN_COMPATIBLE_PROTOCOL_VERSION}. Please update your GoodVibes daemon.`,
    };
  }
  return {
    compatible: true,
    daemonProtocolVersion,
    clientProtocolVersion,
  };
}

export function unrefTimer(timer: unknown): void {
  if (
    typeof timer === 'object'
    && timer !== null
    && 'unref' in timer
    && typeof timer.unref === 'function'
  ) {
    timer.unref();
  }
}

export function permissionModeToAutonomyLevel(
  mode: PermissionMode,
  hitlProfile?: 'supervised' | 'assisted' | 'autonomous' | 'unattended-strict',
): AutonomyLevel {
  switch (mode) {
    case 'plan':
      return 'off';
    case 'ask':
      return 'low';
    case 'jev-decides':
      return hitlProfile === 'autonomous' ? 'high' : 'medium';
    case 'just-vibes':
      return 'max';
    case 'yolo':
      return 'yolo';
    default:
      return 'medium';
  }
}
