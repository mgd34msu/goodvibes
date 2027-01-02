/** How other devices reach this computer, as both apps show and change it: pairing them, the relay, and what is paired. */
import type { LentDevice } from '@goodvibes/contracts';
import { DATE_LANGUAGE } from '@goodvibes/contracts/date-language';
import { neverLine } from '@goodvibes/contracts/agent-device-grants';
import { isLoopbackHostName } from './host-address.ts';
import type { ProgramRpcCall } from './program-models.ts';
import { isUnknownMethod } from './rpc-error.ts';

export const REMOTE_ACCESS_MODULE = 'mod-remote-access';

/** How long a code that was made is shown. One that pairs a device works as long; the relay code of a paired device works until it is ended. */
export const CODE_SHOWN_MS = 5 * 60_000;

/** What a paired device may do, as the service calls it. */
export const PAIRING_RIGHTS = {
  all: ['session:read', 'session:write', 'admin'],
  chats: ['session:read', 'session:write'],
} as const;

export function rightsLine(scopes: readonly string[]): string {
  if (scopes.includes('admin')) return 'It may do everything you can.';
  if (scopes.includes('session:write') || scopes.includes('*')) return 'It may read and write in chats.';
  return 'It may read chats.';
}

export interface PairedDevice {
  readonly id: string;
  readonly name: string;
  readonly scopes: readonly string[];
  readonly createdAt?: number | undefined;
}

export interface PairingCode {
  readonly code: string;
  readonly url: string;
  readonly svg: string;
  /** The picture made of characters, for a terminal. */
  readonly ascii: string;
  /** Why the link opens nothing in a browser. */
  readonly warning?: string | undefined;
}

export interface RelayStatus {
  readonly enabled: boolean;
  readonly status: string;
  readonly relayUrl: string;
  /** How it stands, as a sentence. */
  readonly words: string;
}

export interface RelayCode {
  readonly id: string;
  readonly deviceId: string;
  readonly name: string;
  readonly createdAt: number;
  readonly lastSeenAt?: number | undefined;
  /** Where it leads. Not known of one that was made before version 4.7.2. */
  readonly relayUrl?: string | undefined;
  /** The device got it without anybody asking for it, as each one does in a group of computers. */
  readonly isByItself?: boolean | undefined;
}

export interface MadeRelayCode {
  readonly text: string;
  readonly svg: string;
  readonly ascii: string;
  /** What a device that isn't paired yet is paired with. */
  readonly pairingCode?: string | undefined;
  /** What to do with it on the device. */
  readonly about: string;
  readonly said: string;
  /** What is true once it isn't shown any more. */
  readonly gone: string;
}

export const RELAY_WORDS = {
  about: 'A relay passes on what a device and this computer say to each other when they can\'t reach each other directly. It can\'t read any of it.',
  own: 'You can run one yourself, behind a web server that has a public name and a certificate for it:',
  ownCommand: 'goodvibes relay serve',
  example: 'wss://relay.example.com/ws',
  isOn: 'GoodVibes connects to the relay now.',
  isOff: 'The relay is no longer used. What was connected through it is disconnected.',
  codeEnded: 'The code no longer works.',
  newIdentity: 'New identity…',
  aboutNewIdentity: 'This computer gets a new key and a new name at the relay. Every code that was made so far ends, and whatever is connected through the relay is disconnected. Each device needs a new code to come in through it again. It stays paired. In a group of computers, each gets its new code by itself when it connects another way.',
  identityIsNew: 'This computer has a new identity at the relay, and the earlier codes have ended.',
} as const;

export const PAIRING_WORDS = {
  code: 'The code works once, within the next five minutes.',
  address: 'As the other device reaches it: from Tailscale, Cloudflare Tunnel or your own network.',
  onlyHere: 'Another device can\'t reach this address, since there it means that device itself. Enter the one from Tailscale, Cloudflare Tunnel or your own network.',
  noAddress: 'Enter an address that begins with https:// or http://, without a name and password in it.',
  withoutEncryption: 'This works in your own network. Notifications, the camera and the wake word need an address with https://, such as the one from Tailscale or Cloudflare Tunnel.',
} as const;

/** Where another device opens this computer, as it was typed or as this app reaches it. Undefined when it is no such address. */
export function addressForDevices(typed: string): { readonly address: string; readonly isOnlyHere: boolean; readonly warning?: string | undefined } | undefined {
  const text = typed.trim().replace(/^ws(?=s?:\/\/)/i, 'http');
  if (!URL.canParse(text)) return undefined;
  const { protocol, username, password, origin, hostname, pathname } = new URL(text);
  if (!/^https?:$/.test(protocol) || username || password) return undefined;
  const isOnlyHere = isLoopbackHostName(hostname) || /^(127\.[\d.]+|0\.0\.0\.0|\[::\]|.*\.localhost)$/i.test(hostname);
  return {
    address: `${origin}${pathname.replace(/\/ws\/?$/i, '').replace(/\/+$/, '')}`,
    isOnlyHere,
    warning: isOnlyHere ? PAIRING_WORDS.onlyHere : protocol === 'http:' ? PAIRING_WORDS.withoutEncryption : undefined,
  };
}

/** Where other devices open this computer, the best address first. `reached` is the one this app has it at, which is one of them unless it leads every device to itself. */
export async function readDeviceAddresses(call: ProgramRpcCall, reached: string): Promise<readonly string[]> {
  const { addresses } = await call('daemon.addresses', {}) as { readonly addresses: readonly string[] };
  const own = addressForDevices(reached);
  if (!own || own.isOnlyHere) return addresses;
  return [...new Set([...addresses.filter((address) => address.startsWith('https:')), own.address, ...addresses])];
}

export const aboutRemovingDevice = (name: string): string => `"${name}" is signed out at once, and its codes for the relay end. To use it again, pair it again.`;

type Named = Pick<PairedDevice, 'id' | 'name'>;
/** Its device may have been renamed since the codes were read. */
export const deviceOfCode = ({ deviceId, name }: RelayCode, devices: readonly Named[] | undefined): string => devices?.find(({ id }) => id === deviceId)?.name ?? name;
/** `all` are the codes of the list it stands in. */
export const aboutEndingCode = (code: RelayCode, devices: readonly Named[] | undefined, all: readonly RelayCode[]): string =>
  `"${deviceOfCode(code, devices)}" can't connect through the relay with it any more. It stays paired.${all.some(({ isByItself }) => isByItself) ? ' Since your computers are in a group, it gets a new one by itself when it connects another way.' : ''}`;

const moment = (at: number): string => new Date(at).toLocaleString(DATE_LANGUAGE, { dateStyle: 'medium', timeStyle: 'short' });

/** What stands behind the name of its device. `address` is where the relay is now. */
export function relayCodeLine({ createdAt, lastSeenAt, relayUrl, isByItself }: RelayCode, address: string): string {
  const isForEarlier = relayUrl !== undefined && relayUrl !== address;
  return [
    ...(isForEarlier ? [`for an earlier address of the relay, ${isByItself ? 'gets a new one by itself' : 'needs a new one'}`] : []),
    `${isByItself ? 'got by itself' : 'made'} ${moment(createdAt)}`,
    lastSeenAt === undefined ? 'not used yet' : `last used ${moment(lastSeenAt)}`,
  ].join(', ');
}

/** Those that are paired now; the service also has the ones that were removed. A device gets only itself. */
export async function readPairedDevices(call: ProgramRpcCall): Promise<{ readonly devices: readonly PairedDevice[]; readonly isOnlyOwn?: boolean | undefined }> {
  const { devices, isOnlyOwn } = await call('remote.listDevices', {}) as {
    readonly devices: ReadonlyArray<PairedDevice & { readonly revokedAt?: number }>;
    readonly isOnlyOwn?: boolean;
  };
  return { devices: devices.filter(({ revokedAt }) => revokedAt === undefined), isOnlyOwn };
}

export async function readRelay(call: ProgramRpcCall): Promise<{ readonly status: RelayStatus; readonly codes: readonly RelayCode[] }> {
  const [status, { codes }] = await Promise.all([
    call('relay.reachability.status', {}) as Promise<RelayStatus>,
    call('relay.codes.list', {}) as Promise<{ readonly codes: readonly RelayCode[] }>,
  ]);
  return { status, codes };
}

/** Also says whose codes lead to the relay before. */
export async function saveRelayAddress(call: ProgramRpcCall, typed: string): Promise<string> {
  const address = typed.trim();
  const { status, codes } = await readRelay(call).catch(() => ({ status: undefined, codes: [] }));
  await call('settings.set', { key: 'remote.relayUrl', value: address || null });
  const earlier = address && address !== status?.relayUrl ? codes.filter(({ relayUrl }) => relayUrl !== address) : [];
  const gettingOne = new Set(earlier.filter(({ isByItself }) => isByItself).map(({ name }) => name));
  const needingOne = new Set(earlier.map(({ name }) => name).filter((name) => !gettingOne.has(name)));
  const listed = (names: ReadonlySet<string>): string => new Intl.ListFormat('en').format([...names].map((name) => `"${name}"`));
  return [
    'Saved the address of the relay.',
    ...(needingOne.size > 0 ? [`${listed(needingOne)} ${needingOne.size === 1 ? 'needs' : 'need'} a new code to come in through it.`] : []),
    ...(gettingOne.size > 0 ? [`${listed(gettingOne)} ${gettingOne.size === 1 ? 'gets a new code by itself when it connects' : 'get new codes by themselves when they connect'} another way.`] : []),
  ].join(' ');
}

export async function turnRelay(call: ProgramRpcCall, on: boolean): Promise<string> {
  await call('settings.set', { key: 'remote.relayEnabled', value: on });
  return on ? RELAY_WORDS.isOn : RELAY_WORDS.isOff;
}

/** A code with which a device reaches this computer through the relay. Without a device it is for a new one, and pairs it too. */
export async function makeRelayCode(call: ProgramRpcCall, relayUrl: string, device: Pick<PairedDevice, 'id' | 'name'> | undefined): Promise<MadeRelayCode> {
  const pairing = device ? undefined : await call('remote.createPairingCode', { ttlMs: CODE_SHOWN_MS, scopes: PAIRING_RIGHTS.all }) as { readonly id: string; readonly code: string };
  const { payload, qr } = await call('relay.pairing.mint', { deviceId: device?.id ?? pairing?.id, name: device?.name ?? 'New device', relayUrl }) as {
    readonly payload: string;
    readonly qr?: { readonly svg?: string; readonly ascii?: string };
  };
  return {
    text: payload,
    svg: qr?.svg ?? '',
    ascii: qr?.ascii ?? '',
    pairingCode: pairing?.code,
    about: device
      ? 'On that device, open GoodVibes in the browser it is paired in, choose "Relay", and scan this or paste the text. In the desktop app or the terminal app, paste the text under "Hosts", as the address of a relay for this computer.'
      : 'On that device, open GoodVibes in the browser, choose "Relay", and scan this or paste the text.',
    said: `The code for ${device?.name ?? 'the new device'} is shown for five minutes.`,
    gone: device ? 'The code is no longer shown. It works until you end it in the list.' : 'The code no longer works. Go back and make a new one.',
  };
}

export async function endRelayCode(call: ProgramRpcCall, id: string): Promise<string> {
  await call('relay.codes.revoke', { id });
  return RELAY_WORDS.codeEnded;
}

export async function renewRelayIdentity(call: ProgramRpcCall): Promise<string> {
  await call('relay.identity.rotate', {});
  return RELAY_WORDS.identityIsNew;
}

/** `baseUrl` is where the other device opens this computer. */
export async function makePairingCode(call: ProgramRpcCall, baseUrl: string, mayDoAll: boolean): Promise<PairingCode> {
  return await call('remote.pairingQr', { baseUrl, ttlMs: CODE_SHOWN_MS, scopes: mayDoAll ? PAIRING_RIGHTS.all : PAIRING_RIGHTS.chats }) as PairingCode;
}

export async function renameDevice(call: ProgramRpcCall, { id }: Pick<PairedDevice, 'id'>, name: string): Promise<string> {
  await call('remote.renameDevice', { deviceId: id, name: name.trim() });
  return `It is called "${name.trim()}" now.`;
}

export async function removeDevice(call: ProgramRpcCall, { id, name }: Pick<PairedDevice, 'id' | 'name'>): Promise<string> {
  await call('remote.revokeDevice', { deviceId: id });
  return `"${name}" is removed.`;
}

/** The devices the person has lent to the agent. A device gets only itself, and before version 4.5.0 there was no such list. */
export async function readLentDevices(call: ProgramRpcCall): Promise<readonly LentDevice[]> {
  try {
    const { devices } = await call('phone.lent', {}) as { readonly devices: readonly LentDevice[] };
    return devices;
  } catch (err) {
    if (isUnknownMethod(err)) return [];
    throw err;
  }
}

export const lentLine = (device: LentDevice): string => `The agent may use it${device.never.length > 0 ? `, but ${neverLine(device)}` : ''}.`;
export const aboutTakingBack = (name: string): string => `The agent can't use "${name}" any more, and what it asked for there ends. It can be lent again on the device itself.`;

export async function takeBackDevice(call: ProgramRpcCall, { deviceId, name }: Pick<LentDevice, 'deviceId' | 'name'>): Promise<string> {
  await call('phone.takeBack', { deviceId });
  return `The agent can no longer use "${name}".`;
}
