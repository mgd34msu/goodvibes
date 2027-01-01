/** The phones and other devices the user has lent to the agent, each through the browser GoodVibes is open in there. */

export const DEVICE_ABILITIES = ['camera', 'screen', 'location', 'clipboard', 'notify'] as const;
export type DeviceAbility = (typeof DEVICE_ABILITIES)[number];

export interface LentDevice {
  readonly deviceId: string;
  /** The agent knows it by this. */
  readonly name: string;
  /** What is set to "Never" there. About the rest the device decides when it is asked. */
  readonly never: readonly DeviceAbility[];
}

const ABILITY: Readonly<Record<DeviceAbility, string>> = {
  camera: 'the camera', screen: 'the screen', location: 'the location', clipboard: 'what was copied', notify: 'notifications',
};

/** Such as "never the camera or the screen"; empty when nothing is set to "Never". */
export function neverLine({ never }: Pick<LentDevice, 'never'>): string {
  const names = never.map((ability) => ABILITY[ability]);
  const last = names.pop();
  if (last === undefined) return '';
  return `never ${names.length > 0 ? `${names.join(', ')} or ` : ''}${last}`;
}

/** Why a device has not done what the agent asked it for, as the agent reads it. */
export const NOT_DONE_ON_DEVICE = {
  never: 'This is set to "Never" on the device.',
  notAllowed: 'The user did not allow it when the device asked.',
  notPossible: 'The browser on the device can not do this, or does not let GoodVibes do it.',
  notSent: 'The user did not send the answer from the device.',
  gone: 'The device had dealt with this before GoodVibes was loaded again there, and what came of it is gone. Ask it once more.',
  unknown: 'The device does not know what this is. GoodVibes has to be loaded again there.',
} as const;
export type WhyNotDone = keyof typeof NOT_DONE_ON_DEVICE;
