/** Reaching GoodVibes through Cloudflare, as both apps show it, set it up and switch it off. */
import type { ProgramRpcCall } from './program-models.ts';

export const CLOUDFLARE_MODULE = 'mod-cloudflare';

/** What reaching this computer through Cloudflare takes. The Worker parts are named because they are on unless switched off. */
export const REMOTE_ACCESS_COMPONENTS = {
  zeroTrustTunnel: true,
  zeroTrustAccess: true,
  dns: true,
  workers: false,
  queues: false,
};

export const CLOUDFLARE_WORDS = {
  isOff: 'Cloudflare is switched off.',
  about: 'Your own domain leads to GoodVibes through a tunnel of Cloudflare, and Cloudflare asks who you are before it opens the page.',
  aboutKey: 'With the token you give here GoodVibes makes one for itself that may do less. Yours is not kept.',
  aboutRights: 'You make it at Cloudflare under My Profile, API Tokens.',
  keyName: 'What Cloudflare calls the new key (if you like)',
  makeKey: 'Make a key for GoodVibes',
  account: 'Account at Cloudflare',
  domain: 'Domain at Cloudflare',
  hostname: 'Name on the internet',
  emails: 'Email addresses that get in',
  address: 'Address of GoodVibes on its computer',
  aboutAddress: 'The name on the internet leads there.',
  tunnel: 'Name of the tunnel',
  leftOut: 'What was left out or went wrong',
  made: 'What GoodVibes has at Cloudflare',
} as const;

export const aboutEmails = (isSetUp: boolean): string =>
  `Several with a comma between them. Cloudflare sends a code there before it opens the page. ${isSetUp ? 'What you enter takes the place of the earlier ones. Left empty, those stay.' : 'Without an address nobody can open it in a browser.'}`;

export interface CloudflareThing {
  readonly id: string;
  readonly name: string;
}

export interface CloudflareConnector {
  readonly state: 'not-configured' | 'not-installed' | 'starting' | 'connected' | 'failed' | 'stopped';
  readonly detail: string;
  /** While it starts: there is no connection to Cloudflare yet, or no longer, and it is tried again. */
  readonly isRetrying?: boolean | undefined;
}

/** `isMade` is false for what was there before. It stays when the rest is deleted. */
export interface DeployedThing {
  readonly kind: string;
  readonly id: string;
  readonly message: string;
  readonly isMade?: boolean | undefined;
}

export interface CloudflareStatus {
  readonly enabled: boolean;
  /** `operationalToken` is the key that GoodVibes has made for itself. */
  readonly configured: { readonly apiToken: boolean; readonly operationalToken: boolean; readonly tunnel: boolean };
  /** What Cloudflare calls that key. */
  readonly operationalTokenName?: string | undefined;
  readonly config: { readonly daemonHostname: string; readonly tunnelName: string };
  /** The address on the computer of GoodVibes that the tunnel leads to, or will. */
  readonly tunnelTarget: string;
  readonly warnings: readonly string[];
  readonly deployed: readonly DeployedThing[];
  readonly tunnelConnector?: CloudflareConnector | undefined;
}

interface Zone extends CloudflareThing {
  readonly accountId?: string | undefined;
}

export interface CloudflarePlaces {
  readonly accounts: readonly CloudflareThing[];
  readonly selectedAccount?: CloudflareThing | undefined;
  readonly zones: readonly Zone[];
  readonly selectedZone?: Zone | undefined;
  readonly warnings: readonly string[];
}

/** The account and the domain that were chosen. Without a choice they are those the service takes itself. */
export interface CloudflareChoice {
  readonly accountId?: string | undefined;
  readonly zoneId?: string | undefined;
}

/** What counts of what the service knows, and which domains there are to choose from. */
export function chosenPlaces(places: CloudflarePlaces | undefined, chosen: CloudflareChoice): {
  readonly account: CloudflareThing | undefined;
  readonly zone: CloudflareThing | undefined;
  readonly zones: readonly CloudflareThing[];
} {
  const account = places?.accounts.find(({ id }) => id === chosen.accountId) ?? places?.selectedAccount;
  const zones = places?.zones.filter(({ accountId }) => !accountId || accountId === account?.id) ?? [];
  const zone = zones.find(({ id }) => id === (chosen.zoneId ?? places?.selectedZone?.id)) ?? (zones.length === 1 ? zones[0] : undefined);
  return { account, zone, zones };
}

interface Step {
  readonly name: string;
  readonly status: 'ok' | 'skipped' | 'warning';
  readonly message?: string | undefined;
}

/** What was left out or went wrong. What went well needs no line of its own. */
const toSay = (steps: readonly Step[] = []): readonly string[] => steps.flatMap(({ status, message }) => (status !== 'ok' && message ? [message] : []));

const HOLDS_THINGS = new Set(['queue', 'dead-letter-queue', 'kv', 'kv-namespace', 'r2', 'r2-bucket', 'secrets-store']);

/** What "Switch off and delete" takes away. */
const DELETE_EVERYTHING = {
  deleteTunnel: true, deleteDns: true, deleteAccess: true, deleteQueues: true, deleteKv: true, deleteR2: true, deleteSecretsStore: true,
};

const made = (things: readonly DeployedThing[]): readonly DeployedThing[] => things.filter(({ isMade }) => isMade !== false);

/** Queues and stores go with everything that is in them. */
export const aboutSwitchingOff = ({ deployed }: Pick<CloudflareStatus, 'deployed'>): string =>
  `The tunnel is closed, and GoodVibes can't be reached through Cloudflare any more. What GoodVibes made at Cloudflare can stay there for the next time, or be deleted: the tunnel, the name${
    made(deployed).some(({ kind }) => HOLDS_THINGS.has(kind)) ? ', who gets in, and the queues and stores with everything in them.' : ' and who gets in.'}`;

export function tunnelLine({ enabled, config, tunnelConnector, configured }: CloudflareStatus): string {
  switch (tunnelConnector?.state) {
    case 'connected': return enabled && config.daemonHostname ? `GoodVibes can be reached at https://${config.daemonHostname}.` : 'The tunnel is open.';
    case 'starting': return tunnelConnector.isRetrying ? `GoodVibes can't be reached through Cloudflare now. ${tunnelConnector.detail}` : 'The tunnel is being opened…';
    case 'failed':
    case 'not-installed': return `The tunnel is not open. ${tunnelConnector.detail}`;
    default: return configured.tunnel ? 'The tunnel is closed. GoodVibes can\'t be reached through Cloudflare.' : 'Nothing is set up yet.';
  }
}

/** Those that don't stand in `tunnelLine` already. */
export const warningsBeside = ({ warnings, tunnelConnector }: CloudflareStatus): readonly string[] =>
  warnings.filter((warning) => !tunnelConnector?.detail || !warning.includes(tunnelConnector.detail));

/** What can be done with the tunnel now. After a failure GoodVibes goes on trying to open it, which can be ended. */
export function tunnelActions({ configured, tunnelConnector, enabled, deployed }: CloudflareStatus): {
  readonly canOpen: boolean;
  readonly canClose: boolean;
  readonly canSwitchOff: boolean;
} {
  const state = tunnelConnector?.state;
  const isOpen = state === 'connected' || state === 'starting';
  return {
    canOpen: configured.tunnel && !isOpen,
    canClose: configured.tunnel && (isOpen || state === 'failed'),
    canSwitchOff: configured.tunnel || enabled || deployed.length > 0,
  };
}

/** Nobody says when the tunnel has opened or closed. After a failure it is opened again by itself. */
export function readAgainAfterMs({ tunnelConnector }: Pick<CloudflareStatus, 'tunnelConnector'>): number | undefined {
  const state = tunnelConnector?.state;
  return state === 'starting' || state === 'failed' ? 2_000 : state === 'connected' ? 10_000 : undefined;
}

/** What the key that was typed can see, and the account it is for. With `why` it is for none yet: one of those in `places` has to be chosen first. */
export async function placesOfKey(call: ProgramRpcCall, apiToken: string, account: CloudflareThing | undefined): Promise<
  { readonly places: CloudflarePlaces; readonly accountId: string } | { readonly places: CloudflarePlaces; readonly why: string }
> {
  const found = await call('cloudflare.resources.list', { ...(account ? { accountId: account.id } : {}), apiToken, includeResources: false }) as CloudflarePlaces;
  const wanted = account ?? found.selectedAccount;
  // Not every key may read the accounts.
  if (wanted && (found.accounts.length === 0 || found.accounts.some(({ id }) => id === wanted.id))) return { places: found, accountId: wanted.id };
  const places = { ...found, selectedAccount: undefined };
  if (found.accounts.length === 0) return { places, why: found.warnings[0] ?? 'This key works for no account.' };
  return {
    places,
    why: account
      ? `This key doesn't work in the account "${account.name}". Choose the one it is for, then press the button again.`
      : found.accounts.length > 1
        ? 'This key works for several accounts. Choose one, then press the button again.'
        : 'This key is for another account than before. Choose that one, then press the button again.',
  };
}

/** Has GoodVibes make a key for itself with the one that was typed. Gives back what to say. */
export async function makeCloudflareKey(
  call: ProgramRpcCall,
  { accountId, zone, apiToken, keyName, status }: {
    readonly accountId: string;
    readonly zone: CloudflareThing | undefined;
    readonly apiToken: string;
    readonly keyName: string;
    readonly status: Pick<CloudflareStatus, 'operationalTokenName'>;
  },
): Promise<string> {
  const tokenName = keyName.trim();
  const { warnings } = await call('cloudflare.token.create', {
    ...(zone ? { zoneId: zone.id } : {}), accountId, bootstrapToken: apiToken, components: REMOTE_ACCESS_COMPONENTS, persistConfig: true, storeApiToken: true,
    // A key that still works stays, with the name it has. Another name takes a new key, and the earlier one is deleted.
    ...(tokenName ? { tokenName, reuse: status.operationalTokenName === tokenName } : {}),
  }) as { readonly warnings: readonly string[] };
  return ['GoodVibes has its own key for Cloudflare now.', ...warnings].join(' ');
}

/** What came of setting it up or switching it off. `leftOut` is there when something was left out or went wrong. */
export interface CloudflareDone {
  readonly said: string;
  readonly isComplete: boolean;
  readonly leftOut: readonly string[];
}

export async function setUpCloudflare(
  call: ProgramRpcCall,
  { account, zone, hostname, address, tunnel, emails }: {
    readonly account: CloudflareThing | undefined;
    readonly zone: CloudflareThing | undefined;
    readonly hostname: string;
    readonly address: string;
    readonly tunnel: string;
    readonly emails: string;
  },
): Promise<CloudflareDone> {
  const allowed = emails.split(/[,\s]+/).filter(Boolean);
  const done = await call('cloudflare.provision', {
    ...(account ? { accountId: account.id } : {}),
    ...(zone ? { zoneId: zone.id } : {}),
    daemonHostname: hostname.trim(),
    ...(address.trim() ? { tunnelServiceUrl: address.trim() } : {}),
    ...(tunnel.trim() ? { tunnelName: tunnel.trim() } : {}),
    ...(allowed.length > 0 ? { accessAllowedEmails: allowed } : {}),
    components: REMOTE_ACCESS_COMPONENTS,
    startConnector: true,
    persistConfig: true,
  }) as { readonly ok: boolean; readonly steps: readonly Step[]; readonly daemonHostname?: string };
  const isComplete = done.ok && Boolean(done.daemonHostname);
  return {
    isComplete,
    leftOut: toSay(done.steps),
    said: isComplete ? `Set up. ${done.daemonHostname} leads to GoodVibes as soon as the tunnel is open.` : 'Not everything could be set up. What is missing stands below.',
  };
}

export async function switchOffCloudflare(call: ProgramRpcCall, isDeleted: boolean, { configured }: Pick<CloudflareStatus, 'configured'>): Promise<CloudflareDone> {
  const { steps, remainingDeployed } = await call('cloudflare.disable', {
    ...(isDeleted ? DELETE_EVERYTHING : {}), persistConfig: true,
  }) as { readonly steps: readonly Step[]; readonly remainingDeployed: readonly DeployedThing[] };
  const leftOut = toSay(steps);
  if (!isDeleted) return { isComplete: true, leftOut, said: 'Switched off. What GoodVibes made at Cloudflare is still there.' };
  if (made(remainingDeployed).length > 0) {
    return { isComplete: false, leftOut, said: 'Switched off, but not everything that GoodVibes made at Cloudflare is deleted. What stays, and why, stands below.' };
  }
  return {
    isComplete: true,
    leftOut,
    said: `Switched off, and what GoodVibes had made at Cloudflare is deleted.${configured.operationalToken ? ' Only its key stays, for the next time.' : ''}`,
  };
}

export async function openOrCloseTunnel(call: ProgramRpcCall, isOpened: boolean): Promise<string> {
  await call(isOpened ? 'cloudflare.connector.start' : 'cloudflare.connector.stop', {});
  return isOpened ? 'The tunnel is being opened.' : 'The tunnel is closed.';
}

/** One thing that the key has to be allowed at Cloudflare. */
export interface CloudflareRight {
  readonly permission: string;
  readonly scope: 'account' | 'zone' | 'user';
  readonly reason: string;
}

const SCOPES = { account: 'Account', zone: 'Zone', user: 'User' } as const;

export const rightText = ({ scope, permission }: CloudflareRight): string => `${SCOPES[scope]}: ${permission}`;

export async function readCloudflareRights(call: ProgramRpcCall): Promise<readonly CloudflareRight[]> {
  const { requirements } = await call('cloudflare.token.requirements.get', { components: REMOTE_ACCESS_COMPONENTS, includeBootstrap: true }) as {
    readonly requirements: readonly CloudflareRight[];
  };
  return requirements;
}
