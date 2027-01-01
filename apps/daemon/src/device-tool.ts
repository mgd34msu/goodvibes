/** The tool GoodVibes' own agent asks a phone or another device with that the user has lent to it. */
import { neverLine, type DeviceAbility, type LentDevice } from '@goodvibes/contracts';
import type { CoreToolDefinition, ToolExecutionContext, ToolRunOutput } from '@goodvibes/tools-core';
import { z } from 'zod';
import { ASK_DEVICE, type DeviceRequests } from './device-requests.ts';
import type { LentDevices } from './agent-device-grants.ts';

const WANTED = ['camera', 'screen', 'location', 'clipboard', 'notification'] as const;
type Wanted = (typeof WANTED)[number];

interface AskDeviceInput {
  readonly device?: string | undefined;
  readonly what: Wanted;
  readonly title?: string | undefined;
  readonly text?: string | undefined;
}

const abilityOf = (what: Wanted): DeviceAbility => (what === 'notification' ? 'notify' : what);
const NONE_LENT = 'The user has lent no device to the agent. That is done under Places > Phone, on the device itself.';

const PictureSchema = z.object({
  width: z.number().optional(),
  height: z.number().optional(),
  imageDataUrl: z.string().regex(/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/).optional(),
  captureUnavailableReason: z.string().optional(),
});
const PlaceSchema = z.object({ latitude: z.number(), longitude: z.number(), accuracy: z.number().optional() });

/** The device meant by a name, or by none when there is only one. */
function deviceNamed(devices: readonly LentDevice[], name: string | undefined): LentDevice | undefined {
  const wanted = name?.trim().toLowerCase();
  return wanted ? devices.find((device) => device.name.toLowerCase() === wanted) : devices.length === 1 ? devices[0] : undefined;
}

const failed = (error: string): ToolRunOutput => ({ ok: false, output: '', error });

export function createAskDeviceTool({ lent, requests, isConnected }: {
  readonly lent: Pick<LentDevices, 'list'>;
  readonly requests: Pick<DeviceRequests, 'ask'>;
  /** Whether GoodVibes is open on this device now; nothing where that isn't known. */
  readonly isConnected: (deviceId: string) => boolean | undefined;
}): CoreToolDefinition<AskDeviceInput> {
  return {
    name: ASK_DEVICE,
    riskClass: 'network',
    get description() {
      const devices = lent.list().map((device) => `"${device.name}"${device.never.length > 0 ? ` (${neverLine(device)})` : ''}`);
      return 'Ask a device the user has lent to you, such as their phone, for a picture from its camera or of its screen, for its location or '
        + 'for what was copied on it last, or have it show a notification. The user may be asked on the device first. One that is not connected '
        + `answers when it is again, so this can take long.${devices.length > 0 ? ` Devices: ${devices.join(', ')}.` : ''}`;
    },
    inputSchema: z.object({
      device: z.string().optional().describe('The name of the device. Can be left out when there is only one'),
      what: z.enum(WANTED),
      title: z.string().optional().describe('For a notification: its title'),
      text: z.string().optional().describe('For a notification: what it says'),
    }),
    whyWithheld: () => (lent.list().length > 0 ? undefined : NONE_LENT),
    describeActivity({ device, what, title }) {
      const name = deviceNamed(lent.list(), device)?.name ?? device ?? 'the device';
      const label = {
        camera: `Asking "${name}" for a picture from its camera`,
        screen: `Asking "${name}" for a picture of its screen`,
        location: `Asking "${name}" for its location`,
        clipboard: `Asking "${name}" for what was copied on it last`,
        notification: `Showing a notification on "${name}"${title ? `: ${title}` : ''}`,
      }[what];
      return { label, detail: name };
    },
    async execute({ device: wantedName, what, title, text }, ctx) {
      const devices = lent.list();
      const device = deviceNamed(devices, wantedName);
      if (!device) {
        if (devices.length === 0) return failed(NONE_LENT);
        const names = devices.map(({ name }) => `"${name}"`).join(', ');
        return failed(wantedName?.trim() ? `No device has the name "${wantedName.trim()}". These are lent to you: ${names}.` : `Say which device you mean: ${names}.`);
      }
      const ability = abilityOf(what);
      if (device.never.includes(ability)) return failed(`On "${device.name}" this is set to "Never". The user can change that there.`);
      if (ability === 'notify' && !title?.trim() && !text?.trim()) return failed('A notification needs a title or a text.');
      const since = Date.now();
      const waits = (): void => ctx.onProgress?.(`Waiting for "${device.name}" to answer`, since);
      if (isConnected(device.deviceId) === false) ctx.onProgress?.(`"${device.name}" is not connected. It is asked as soon as it is`, since);
      else waits();
      const args = ability === 'notify' ? { ...(title?.trim() ? { title } : {}), ...(text?.trim() ? { body: text } : {}) } : undefined;
      const answer = await requests.ask(ctx.sessionId, device, ability, args, { signal: ctx.signal, seen: waits });
      ctx.onProgress?.('');
      ctx.exposure?.record(ctx.sessionId, 'device', device.name);
      if (!answer.ok) {
        const error = answer.error?.trim() || 'It did not work on the device, and the device did not say why.';
        noteRead(ctx, device, error);
        return failed(`"${device.name}": ${error}`);
      }
      return readAnswer(ability, answer.output, device, ctx);
    },
  };
}

function noteRead(ctx: ToolExecutionContext, { name }: LentDevice, text: string): void {
  ctx.taintLedger?.recordRead(ctx.sessionId, 'device', name, text);
}

function readAnswer(ability: DeviceAbility, output: unknown, device: LentDevice, ctx: ToolExecutionContext): ToolRunOutput {
  const { name } = device;
  if (ability === 'notify') return { ok: true, output: `The notification was shown on "${name}".` };
  if (ability === 'clipboard') {
    if (typeof output !== 'string') return failed(`"${name}" gave something that is no text.`);
    noteRead(ctx, device, output);
    return { ok: true, output: output === '' ? `There is no text among what was copied on "${name}".` : `Copied last on "${name}":\n${output}` };
  }
  if (ability === 'location') {
    const place = PlaceSchema.safeParse(output).data;
    if (!place) return failed(`"${name}" gave no location.`);
    const within = place.accuracy === undefined ? '' : `, accurate to within ${Math.round(place.accuracy)} m`;
    return { ok: true, output: `"${name}" is at latitude ${place.latitude}, longitude ${place.longitude}${within}.` };
  }
  const { width, height, imageDataUrl, captureUnavailableReason } = PictureSchema.safeParse(output).data ?? {};
  if (imageDataUrl === undefined) {
    const why = captureUnavailableReason ?? 'It gave no picture.';
    noteRead(ctx, device, why);
    return failed(`"${name}": ${why}`);
  }
  const comma = imageDataUrl.indexOf(',');
  const mimeType = imageDataUrl.slice('data:'.length, imageDataUrl.indexOf(';'));
  const dataBase64 = imageDataUrl.slice(comma + 1);
  const file = `${ability}.${mimeType === 'image/jpeg' ? 'jpg' : mimeType.slice('image/'.length)}`;
  const size = width && height ? `, ${width} × ${height}` : '';
  return {
    ok: true,
    output: `${ability === 'camera' ? 'The picture from the camera of' : 'The picture of the screen of'} "${name}"${size}.`,
    images: [{ mimeType, dataBase64, path: file }],
    files: [{ name: file, mimeType, dataBase64 }],
  };
}
