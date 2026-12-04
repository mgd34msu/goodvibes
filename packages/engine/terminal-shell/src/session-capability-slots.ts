/**
 * Shared late-bound capability slot registry used by both the terminal app and
 * the Agent to break the runtime import cycle between session-capabilities.ts
 * and the individual command modules (shell-core, session-content,
 * status-runtime, onboarding-runtime).
 */
import type { SessionCapabilityServices } from './agent-turn/capability-tools.js';

type Of<Context, T> = (ctx: Context) => T;
type SystemSession = NonNullable<SessionCapabilityServices['systemSession']>;
type Help = ((about: string) => Promise<string>) | undefined;

export interface SessionCapabilitySlots<Context> {
  provideSessionCapabilities(services: Of<Context, SessionCapabilityServices>, system: Of<Context, SystemSession>): void;
  provideHelp(source: Of<Context, Help>): void;
  sessionServicesOf(ctx: Context): SessionCapabilityServices;
  systemSessionOfSlot(ctx: Context): SystemSession;
  helpOfSlot(ctx: Context): Help;
}

export function createSessionCapabilitySlots<Context>(appLabel: string): SessionCapabilitySlots<Context> {
  let sessionServices: Of<Context, SessionCapabilityServices> | undefined;
  let systemSession: Of<Context, SystemSession> | undefined;
  let help: Of<Context, Help> | undefined;

  function given<T>(slot: Of<Context, T> | undefined, what: string): Of<Context, T> {
    if (!slot) throw new Error(`${what} is not loaded yet (${appLabel} loads it at its start).`);
    return slot;
  }

  return {
    provideSessionCapabilities(services, system) {
      sessionServices = services;
      systemSession = system;
    },
    provideHelp(source) {
      help = source;
    },
    sessionServicesOf(ctx) {
      return given(sessionServices, 'The session capabilities')(ctx);
    },
    systemSessionOfSlot(ctx) {
      return given(systemSession, 'The System session')(ctx);
    },
    helpOfSlot(ctx) {
      return help ? help(ctx) : undefined;
    },
  };
}
