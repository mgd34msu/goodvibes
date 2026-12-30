/** The network cards of this computer, as far as another one needs them to turn it on over the network. */
import { existsSync, readFileSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { runContained } from '@goodvibes/sandbox';
import { z } from 'zod';

const NetworkCardSchema = z.object({
  name: z.string().min(1),
  /** The hardware address. */
  address: z.string().regex(/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/),
  /** The networks it is in, such as `192.168.1.0/24`. */
  networks: z.array(z.string()),
  isWireless: z.boolean(),
  /** Whether it listens for the signal while the computer is off. Missing when the system doesn't say. */
  listens: z.boolean().optional(),
});
export type NetworkCard = z.infer<typeof NetworkCardSchema>;

/** What a machine tells the others about how it can be turned on. */
export const MachineCardsSchema = z.object({
  /** `other` for one where nothing is known of its cards. */
  system: z.enum(['linux', 'mac', 'windows', 'other']).catch('other'),
  cards: z.array(NetworkCardSchema),
});
export type MachineCards = z.infer<typeof MachineCardsSchema>;

type SystemCard = Pick<NetworkCard, 'isWireless' | 'listens'>;

const QUESTION_MS = 20_000;

const toNumber = (address: string): number => address.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);
const toAddress = (number: number): string => [24, 16, 8, 0].map((shift) => Math.floor(number / 2 ** shift) % 256).join('.');

/** The network of an IPv4 address with its length, such as `192.168.1.7/24`. */
export function networkOf(cidr: string): string {
  const [address, length] = cidr.split('/');
  const size = 2 ** (32 - Number(length));
  return `${toAddress(Math.floor(toNumber(address!) / size) * size)}/${length}`;
}

/** The address that every computer of that network hears. */
export function broadcastOf(network: string): string {
  const [address, length] = network.split('/');
  return toAddress(toNumber(address!) + 2 ** (32 - Number(length)) - 1);
}

export interface OwnAddress {
  readonly card: string;
  readonly address: string;
  readonly hardware: string;
  readonly network: string;
}

/** This computer in each of its networks. The signal goes over IPv4, which every network at home has. */
export function ownNetworks(cards: ReturnType<typeof networkInterfaces> = networkInterfaces()): OwnAddress[] {
  return Object.entries(cards).flatMap(([card, all]) => (all ?? []).flatMap(({ family, internal, cidr, address, mac }) => (
    family === 'IPv4' && !internal && cidr && !address.startsWith('169.254.') ? [{ card, address, hardware: mac.toLowerCase(), network: networkOf(cidr) }] : []
  )));
}

const read = (path: string): string | undefined => {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return undefined;
  }
};

/** Linux inside Windows, where the cards of the computer are those of Windows. */
const isInWindows = (): boolean => /microsoft/i.test(read('/proc/sys/kernel/osrelease') ?? '');

/** A card that is no device exists only inside the computer. */
function linuxCard(name: string): SystemCard | undefined {
  const folder = `/sys/class/net/${name}`;
  if (!existsSync(`${folder}/device`)) return undefined;
  const wakeup = read(`${folder}/device/power/wakeup`);
  return {
    isWireless: existsSync(`${folder}/wireless`) || existsSync(`${folder}/phy80211`),
    ...(wakeup === 'enabled' || wakeup === 'disabled' ? { listens: wakeup === 'enabled' } : {}),
  };
}

async function ask(argv: readonly string[]): Promise<string> {
  const { exitCode, stdout } = await runContained(argv, {
    cwd: homedir(),
    env: { PATH: process.env['PATH'] ?? '' },
    sandboxPolicy: 'host',
    timeoutMs: QUESTION_MS,
  }).catch(() => ({ exitCode: 1, stdout: '' }));
  return exitCode === 0 ? stdout : '';
}

async function macCards(): Promise<(name: string) => SystemCard | undefined> {
  const [ports, power] = await Promise.all([ask(['/usr/sbin/networksetup', '-listallhardwareports']), ask(['/usr/bin/pmset', '-g'])]);
  const wakes = /^\s*womp\s+(\d)/m.exec(power)?.[1];
  const kinds = new Map([...ports.matchAll(/Hardware Port: (.+)\nDevice: (\S+)/g)].map(([, kind, name]) => [name, kind]));
  return (name) => {
    const kind = kinds.get(name);
    return kind === undefined ? undefined : { isWireless: /wi-?fi|airport/i.test(kind), ...(wakes === undefined ? {} : { listens: wakes === '1' }) };
  };
}

const WindowsCardsSchema = z.array(z.object({
  name: z.string().min(1), address: z.string(), media: z.string(), wakes: z.string(), networks: z.array(z.string()),
}));
const WINDOWS_CARDS = [
  'ConvertTo-Json -Depth 3 @(Get-NetAdapter -Physical | ForEach-Object { @{',
  'name = $_.Name; address = $_.MacAddress; media = "$($_.PhysicalMediaType)";',
  'wakes = "$((Get-NetAdapterPowerManagement -Name $_.Name -ErrorAction SilentlyContinue).WakeOnMagicPacket)";',
  'networks = @(Get-NetIPAddress -InterfaceIndex $_.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | ForEach-Object { "$($_.IPAddress)/$($_.PrefixLength)" })',
  '} })',
].join(' ');

function windowsCards(said: string): NetworkCard[] {
  let answer: unknown;
  try {
    answer = JSON.parse(said);
  } catch {
    return [];
  }
  return WindowsCardsSchema.catch([]).parse(answer).flatMap(({ name, address, media, wakes, networks }) => NetworkCardSchema.safeParse({
    name,
    address: address.replaceAll('-', ':').toLowerCase(),
    networks: networks.filter((cidr) => !cidr.startsWith('169.254.')).map(networkOf),
    isWireless: /802\.11|wireless/i.test(media),
    ...(wakes ? { listens: wakes === 'Enabled' } : {}),
  }).data ?? []);
}

/** The cards that belong to this computer as devices. One that is in no network right now keeps those it was in before. */
export async function readOwnCards(former: readonly NetworkCard[]): Promise<MachineCards> {
  const known = new Map(former.map((card) => [card.name, card]));
  if (process.platform === 'linux' && isInWindows()) {
    const cards = windowsCards(await ask(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_CARDS]));
    return { system: 'windows', cards: cards.map((card) => (card.networks.length > 0 ? card : { ...card, networks: known.get(card.name)?.networks ?? [] })) };
  }
  const look = process.platform === 'linux' ? linuxCard : process.platform === 'darwin' ? await macCards() : () => undefined;
  const own = ownNetworks();
  const names = [...new Set([...own.map(({ card }) => card), ...known.keys()])].sort();
  return {
    system: process.platform === 'linux' ? 'linux' : process.platform === 'darwin' ? 'mac' : 'other',
    cards: names.flatMap((name): NetworkCard[] => {
      const card = look(name);
      const now = own.filter((one) => one.card === name);
      const address = now[0]?.hardware ?? known.get(name)?.address;
      if (!card || address === undefined) return [];
      const networks = now.length > 0 ? [...new Set(now.map(({ network }) => network))].sort() : known.get(name)?.networks ?? [];
      return [{ name, address, networks, ...card }];
    }),
  };
}
