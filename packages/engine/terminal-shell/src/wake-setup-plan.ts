/**
 * Shared wake-word setup runner for both terminal apps (TUI and Agent).
 *
 * Runs the platform's one voice setup (`VoiceSetupService.setup`) for the given
 * surface, guards against recursive re-entry while toggling `voice.wake.enabled`,
 * and checks whether the resulting plan still proposes speech-to-text.
 */
import type { VoiceSetupOutcome, VoiceSetupService } from '@goodvibes/engine/platform/platform/runtime/voice-setup';

export interface WakeSetupPlanRunner {
  /** Run the wake setup for this surface. `acceptProposals` installs what the plan proposes. */
  runWakeSetupPlan(
    voiceSetup: Pick<VoiceSetupService, 'setup'>,
    acceptProposals?: boolean,
  ): Promise<VoiceSetupOutcome>;
  /** True while a wake setup runs here: the switch it turns on must not start a second one. */
  wakeSetupRunning(): boolean;
}

/** Create a surface-scoped wake setup runner (`tui` or `agent`). */
export function createWakeSetupPlanRunner(surface: 'tui' | 'agent'): WakeSetupPlanRunner {
  let running = 0;
  return {
    async runWakeSetupPlan(
      voiceSetup: Pick<VoiceSetupService, 'setup'>,
      acceptProposals = false,
    ): Promise<VoiceSetupOutcome> {
      running += 1;
      try {
        return await voiceSetup.setup({ intent: 'wake', surface, acceptProposals });
      } finally {
        running -= 1;
      }
    },
    wakeSetupRunning(): boolean {
      return running > 0;
    },
  };
}

/** Whether the plan still proposes speech-to-text (the answer `yes` installs it). */
export function proposesSpeechToText(outcome: VoiceSetupOutcome): boolean {
  return outcome.plan.steps.some((step) => step.kind === 'propose' && step.subject === 'stt');
}
