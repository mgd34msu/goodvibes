/** What every screen says about the sandbox that the commands of GoodVibes' own agent run in. */
import type { ProgramSwitch } from './programs.ts';

export const SANDBOX_FOR_COMMANDS = {
  key: 'safety.sandbox',
  label: 'Sandbox for Commands',
  description: 'Run the commands of GoodVibes\' own agent in the OS sandbox. Off, they run like commands of your own. Plan sessions and read-only folders keep it.',
  isOnByDefault: true,
} as const satisfies ProgramSwitch;
