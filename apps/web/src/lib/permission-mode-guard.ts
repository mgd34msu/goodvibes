import type { PermissionMode } from '@goodvibes/contracts';

export type PermissionModeChangeDecision = 'apply' | 'confirm-yolo';

/**
 * Every entry point that switches the underlying permission mode (slash `/mode`,
 * Command Palette `Switch Permission Mode`, and Settings `<select>`) MUST pass
 * through this guard so transitioning into `yolo` always prompts confirmation.
 */
export function evaluatePermissionModeChange(
  nextMode: PermissionMode,
  currentMode: PermissionMode,
): PermissionModeChangeDecision {
  if (nextMode === 'yolo' && currentMode !== 'yolo') {
    return 'confirm-yolo';
  }
  return 'apply';
}

export interface PermissionModeChangeRunner {
  readonly currentMode: PermissionMode;
  readonly onConfirmYolo: () => void;
  readonly onApply: (mode: PermissionMode) => void | Promise<void>;
}

/**
 * Shared dispatcher used by `/mode`, Command Palette, and Settings `<select>`:
 * opens confirmation when transitioning into `yolo`, and invokes `onApply`
 * immediately for all other transitions (or when already in `yolo`).
 */
export function dispatchPermissionModeChange(
  nextMode: PermissionMode,
  runner: PermissionModeChangeRunner,
): PermissionModeChangeDecision {
  const decision = evaluatePermissionModeChange(nextMode, runner.currentMode);
  if (decision === 'confirm-yolo') {
    runner.onConfirmYolo();
    return decision;
  }
  void runner.onApply(nextMode);
  return decision;
}
