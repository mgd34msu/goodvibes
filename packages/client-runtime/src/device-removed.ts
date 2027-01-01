import { DEVICE_REMOVED } from '@goodvibes/contracts/device-removed';
import { NotConnectedError } from './connection-errors.ts';

/** The GoodVibes this device was paired with has removed it. */
export class DeviceRemovedError extends NotConnectedError {
  constructor(
    /** Which service that was, as far as it is known. */
    readonly serviceId: string | undefined,
  ) {
    super('This device was removed from that GoodVibes. It needs a new pairing code from there.');
    this.name = 'DeviceRemovedError';
  }
}

/** Whether a request was refused because this device was removed. Nothing else is read from the answer after that. */
export async function removalIn(answer: Response): Promise<DeviceRemovedError | undefined> {
  if (answer.status !== 401) {
    await answer.body?.cancel().catch(() => {});
    return undefined;
  }
  return removalSaidIn(answer.status, await answer.text().catch(() => ''));
}

/** What a refusal says; nothing when it isn't one of the service's own. */
export function saidIn(refusal: string): { readonly code?: unknown; readonly message?: unknown; readonly serviceId?: unknown } {
  try {
    return Object(JSON.parse(refusal));
  } catch {
    return {};
  }
}

export function removalSaidIn(status: number, text: string): DeviceRemovedError | undefined {
  if (status !== 401 || !text.includes(DEVICE_REMOVED)) return undefined;
  const { code, serviceId } = saidIn(text);
  return code === DEVICE_REMOVED ? new DeviceRemovedError(typeof serviceId === 'string' ? serviceId : undefined) : undefined;
}

/** Asks for the reason after a socket was refused, which doesn't give one. */
export async function askWhyRefused(
  fetchFn: (input: string, init: RequestInit) => Promise<Response>,
  httpBaseUrl: string,
  token: string | undefined,
  signal?: AbortSignal,
): Promise<{ readonly status: number; readonly removal: DeviceRemovedError | undefined }> {
  const answer = await fetchFn(`${httpBaseUrl}/api/rpc`, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ method: 'remote.listDevices', params: {} }),
    ...(signal ? { signal } : {}),
  });
  return { status: answer.status, removal: await removalIn(answer) };
}
