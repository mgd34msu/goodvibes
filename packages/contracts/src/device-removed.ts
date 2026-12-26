/**
 * What GoodVibes answers to a device that was removed from it, whatever that tries, and why it closes its connection. Only
 * then does the device forget what it holds: any other refusal can be over soon, or come from something in between.
 */
export const DEVICE_REMOVED = 'DEVICE_REMOVED';

export interface DeviceRemovedAnswer {
  readonly ok: false;
  readonly code: typeof DEVICE_REMOVED;
  readonly error: string;
  /** Which service it is, for a device that has things of several. */
  readonly serviceId?: string | undefined;
}

export const deviceRemovedAnswer = (serviceId: string | undefined): DeviceRemovedAnswer => ({
  ok: false,
  code: DEVICE_REMOVED,
  // Apps before 4.5.0 only look for the first word
  error: 'Unauthorized: this device was removed from GoodVibes',
  ...(serviceId ? { serviceId } : {}),
});
