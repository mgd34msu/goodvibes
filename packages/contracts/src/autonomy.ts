/** How much GoodVibes may do on its own. Without the schemas, which stand in `core-records.ts`: the web app shows this and checks nothing with them. */

export const PERMISSION_MODES = ['ask', 'jev-decides', 'plan', 'just-vibes', 'yolo'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/** What each permission mode does, in one line. */
export const PERMISSION_MODE_MEANINGS: Readonly<Record<PermissionMode, string>> = {
  plan: 'Reads and plans, and changes nothing',
  ask: 'Asks you before it writes, runs commands or goes online',
  'jev-decides': 'The decision model decides. Without one it asks you, or at High runs like just-vibes',
  'just-vibes': 'Runs everything but purchases without asking you',
  yolo: 'Like just-vibes, and your own refusals don\'t count either',
};

/**
 * Unified 6-step Autonomy Slider (`off` -> `low` -> `medium` -> `high` -> `max` -> `yolo`),
 * mirroring reasoning effort UX mapped cleanly onto `PermissionMode`.
 */
export const AUTONOMY_LEVELS = ['off', 'low', 'medium', 'high', 'max', 'yolo'] as const;
export type AutonomyLevel = (typeof AUTONOMY_LEVELS)[number];

export interface AutonomyLevelSpec {
  readonly level: AutonomyLevel;
  readonly index: number;
  readonly label: string;
  readonly shortLabel: string;
  readonly permissionMode: PermissionMode;
  readonly hitlProfile: 'supervised' | 'assisted' | 'autonomous';
  readonly description: string;
}

export const AUTONOMY_LEVEL_SPECS: readonly AutonomyLevelSpec[] = Object.freeze([
  {
    level: 'off',
    index: 0,
    label: 'Off (Plan only)',
    shortLabel: 'Off',
    permissionMode: 'plan',
    hitlProfile: 'supervised',
    description: 'Reads and plans, and changes nothing.',
  },
  {
    level: 'low',
    index: 1,
    label: 'Low',
    shortLabel: 'Low',
    permissionMode: 'ask',
    hitlProfile: 'supervised',
    description: 'Asks you before it writes a file, runs a command, goes online or changes how GoodVibes is set up.',
  },
  {
    level: 'medium',
    index: 2,
    label: 'Medium',
    shortLabel: 'Med',
    permissionMode: 'jev-decides',
    hitlProfile: 'assisted',
    description: 'The decision model runs what it is sure about and asks you about the rest. Without a model it asks you about everything but reading.',
  },
  {
    level: 'high',
    index: 3,
    label: 'High',
    shortLabel: 'High',
    permissionMode: 'jev-decides',
    hitlProfile: 'autonomous',
    description: 'The decision model decides alone and asks you only about extremely serious damage that cannot be undone. Without a model it acts like Max.',
  },
  {
    level: 'max',
    index: 4,
    label: 'Max',
    shortLabel: 'Max',
    permissionMode: 'just-vibes',
    hitlProfile: 'autonomous',
    description: 'Runs everything but purchases without asking, except what is never run, such as wiping the system, and what your own rules refuse.',
  },
  {
    level: 'yolo',
    index: 5,
    label: 'YOLO!',
    shortLabel: 'YOLO!',
    permissionMode: 'yolo',
    hitlProfile: 'autonomous',
    description: 'Like Max, and it also skips your saved deny rules. What is never run stays refused.',
  },
]);

export function getAutonomyLevelSpec(level: AutonomyLevel): AutonomyLevelSpec {
  // Fail closed to 'off' (plan-only) on any unrecognized runtime value.
  return AUTONOMY_LEVEL_SPECS.find((s) => s.level === level) ?? AUTONOMY_LEVEL_SPECS[0]!;
}

export function autonomyLevelToPermissionMode(level: AutonomyLevel): PermissionMode {
  return getAutonomyLevelSpec(level).permissionMode;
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
      return 'off';
  }
}

export function parseAutonomyLevel(raw: string): AutonomyLevel | undefined {
  const norm = raw.trim().toLowerCase().replace(/!+$/, '');
  if (norm === 'off' || norm === 'plan' || norm === 'plan-only' || norm === '0') return 'off';
  if (norm === 'low' || norm === 'ask' || norm === '1') return 'low';
  if (norm === 'medium' || norm === 'med' || norm === 'jev-decides' || norm === 'jev' || norm === '2') return 'medium';
  if (norm === 'high' || norm === 'autonomous' || norm === 'auto' || norm === '3') return 'high';
  if (norm === 'max' || norm === 'just-vibes' || norm === '4') return 'max';
  if (norm === 'yolo' || norm === '5') return 'yolo';
  return undefined;
}
