import type { ContainmentResourceLimits } from './backends.ts';

export interface NormalizedContainmentResourceLimits {
  readonly maxMemoryBytes?: number | undefined;
  readonly maxCpuPercent?: number | undefined;
  readonly maxProcesses?: number | undefined;
  readonly requireResourceLimits: boolean;
}

export function hasActiveResourceLimits(limits?: ContainmentResourceLimits): boolean {
  if (!limits) return false;
  return (
    limits.maxMemoryBytes !== undefined
    || limits.maxCpuPercent !== undefined
    || limits.maxProcesses !== undefined
  );
}

export function normalizeContainmentResourceLimits(
  limits: ContainmentResourceLimits,
): NormalizedContainmentResourceLimits {
  let maxMemoryBytes: number | undefined;
  if (limits.maxMemoryBytes !== undefined) {
    if (!Number.isFinite(limits.maxMemoryBytes) || limits.maxMemoryBytes <= 0) {
      throw new RangeError(`resourceLimits.maxMemoryBytes must be a positive finite number (got ${limits.maxMemoryBytes})`);
    }
    maxMemoryBytes = Math.floor(limits.maxMemoryBytes);
  }

  let maxCpuPercent: number | undefined;
  if (limits.maxCpuPercent !== undefined) {
    if (!Number.isFinite(limits.maxCpuPercent) || limits.maxCpuPercent <= 0) {
      throw new RangeError(`resourceLimits.maxCpuPercent must be a positive finite number (got ${limits.maxCpuPercent})`);
    }
    maxCpuPercent = limits.maxCpuPercent;
  }

  let maxProcesses: number | undefined;
  if (limits.maxProcesses !== undefined) {
    if (!Number.isFinite(limits.maxProcesses) || limits.maxProcesses < 1) {
      throw new RangeError(`resourceLimits.maxProcesses must be a positive integer >= 1 (got ${limits.maxProcesses})`);
    }
    maxProcesses = Math.floor(limits.maxProcesses);
  }

  return {
    ...(maxMemoryBytes !== undefined ? { maxMemoryBytes } : {}),
    ...(maxCpuPercent !== undefined ? { maxCpuPercent } : {}),
    ...(maxProcesses !== undefined ? { maxProcesses } : {}),
    requireResourceLimits: Boolean(limits.requireResourceLimits),
  };
}
