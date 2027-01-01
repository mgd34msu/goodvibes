/** A module that is switched on and did not start. */
export interface FailedModule {
  readonly id: string;
  readonly name: string;
  readonly reason: string;
}

export function failedModuleText({ name, reason }: Pick<FailedModule, 'name' | 'reason'>): string {
  return `The module "${name}" does not start: ${reason}`;
}

export function switchedOffText({ name }: Pick<FailedModule, 'name'>): string {
  return `The module "${name}" is switched off.`;
}

export const START_AGAIN = 'Switch it off, or off and on again to try once more.';

/** `modules.list` has one that did not start as not enabled. For the user it is on, and can be switched off. */
export function isSwitchedOn({ enabled, bootError }: { readonly enabled: boolean; readonly bootError?: string | undefined }): boolean {
  return enabled || bootError !== undefined;
}
