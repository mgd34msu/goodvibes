import { BatteryRegistry, type NamedDecision } from '@goodvibes/judgment';
import { ALL_DAEMON_BATTERIES } from './daemon.ts';
import { ALL_GATE_BATTERIES } from './gate.ts';
import { ALL_REDACTION_BATTERIES } from './redaction.ts';
import { ALL_SECURITY_BATTERIES } from './security.ts';

/**
 * Unified spine `BatteryRegistry` for all Policy/Gate, Security, Redaction, and Daemon
 * System One decision batteries (`packages/policy`), plus `registerDecisionBatteries`
 * for owning packages/modules (`tools-core`, `driver-native`, `mod-payments`, `mod-memory`,
 * `mod-knowledge`, `mod-contracts`, `mod-browser`) to register their domain batteries cleanly
 * without the spine ever importing upward.
 */

export const gateRegistry = new BatteryRegistry();
for (const b of ALL_GATE_BATTERIES) gateRegistry.register(b);
for (const b of ALL_SECURITY_BATTERIES) gateRegistry.register(b);
for (const b of ALL_REDACTION_BATTERIES) gateRegistry.register(b);
for (const b of ALL_DAEMON_BATTERIES) gateRegistry.register(b);

export const platformDecisionRegistry = new BatteryRegistry();
for (const b of gateRegistry.list()) platformDecisionRegistry.register(b);

/**
 * Register domain-owned System One batteries into the process-wide `platformDecisionRegistry`
 * (idempotent by battery name so repeated imports or module reloads never throw).
 */
export function registerDecisionBatteries(batteries: readonly NamedDecision[]): void {
  const existing = new Set(platformDecisionRegistry.list().map((d) => d.name));
  for (const b of batteries) {
    if (!existing.has(b.name)) {
      platformDecisionRegistry.register(b);
      existing.add(b.name);
    }
  }
}
