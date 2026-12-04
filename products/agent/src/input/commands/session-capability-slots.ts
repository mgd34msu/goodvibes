import { createSessionCapabilitySlots } from '@goodvibes/engine/terminal-shell';
import type { CommandContext } from '../command-registry.ts';

const slots = createSessionCapabilitySlots<CommandContext>('the Agent');

export const {
  provideSessionCapabilities,
  provideHelp,
  sessionServicesOf,
  systemSessionOfSlot,
  helpOfSlot,
} = slots;
