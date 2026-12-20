import type { AutonomyLevel, PermissionMode } from '@goodvibes/contracts';

/**
 * Pure runtime helpers kept local to `client-runtime` so browser/mobile bundles
 * never pull `@goodvibes/contracts`'s Zod runtime schemas into the initial eager chunk.
 */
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
