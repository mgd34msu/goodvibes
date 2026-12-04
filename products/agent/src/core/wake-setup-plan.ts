/**
 * wake-setup-plan.ts, this app's wake-word setup through the shared terminal-shell runner.
 */
import { createWakeSetupPlanRunner, proposesSpeechToText } from '@goodvibes/engine/terminal-shell/wake-setup-plan';

const runner = createWakeSetupPlanRunner('agent');

export const runWakeSetupPlan = runner.runWakeSetupPlan;
export const wakeSetupRunning = runner.wakeSetupRunning;
export { proposesSpeechToText };
