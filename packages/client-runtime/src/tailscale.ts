/** Tailscale on the computer GoodVibes runs on, as both apps show it and open this computer to the person's own devices. */
import type { ProgramRpcCall } from './program-models.ts';

export const TAILSCALE_MODULE = 'mod-tailscale';
/** The port GoodVibes usually answers at. */
export const USUAL_PORT = 4878;

export interface TailscaleState {
  readonly backendState: string;
  readonly self?: { readonly dnsName?: string | undefined } | undefined;
}

export interface TailscaleDevice {
  readonly id: string;
  readonly hostName: string;
  readonly dnsName?: string | undefined;
  readonly online: boolean;
}

export interface TailscaleNetwork extends TailscaleState {
  readonly peers: readonly TailscaleDevice[];
}

/** One address on this computer that is open to them; anything on it can have opened one. */
export interface TailscaleOpening {
  readonly address: string;
  readonly leadsTo: string;
  readonly isPublic: boolean;
}

export const TAILSCALE_WORDS = {
  isOff: 'Tailscale is switched off in GoodVibes.',
  port: 'Port on this computer',
  aboutPort: `GoodVibes usually answers at ${USUAL_PORT}.`,
  aboutOpening: 'Every device in your Tailscale network can open what answers there. For GoodVibes itself they still need a token or a pairing code.',
  isPublic: 'Tailscale Funnel is on for it, so everybody on the internet can open it.',
  noDevices: 'There is no other device.',
} as const;

export const aboutClosing = (address: string): string => `Devices that use ${address} lose the connection.`;
export const tailscaleDeviceName = ({ hostName, dnsName, id }: TailscaleDevice): string => hostName || dnsName || id;

/** Whether this computer is in a Tailscale network, as a person says it. */
export function tailscaleText({ backendState, self }: TailscaleState): string {
  switch (backendState) {
    case 'Running': return self?.dnsName ? `Tailscale is connected. This computer is ${self.dnsName} there.` : 'Tailscale is connected.';
    case 'Stopped': return 'Tailscale is not connected on this computer.';
    case 'NeedsLogin': return 'Nobody is signed in to Tailscale on this computer.';
    case 'NeedsMachineAuth': return 'This computer still has to be let into your Tailscale network.';
    case 'Starting': return 'Tailscale is starting.';
    default: return 'Tailscale is not running on this computer.';
  }
}

/** The port that was typed; undefined when it is none. */
export function portIn(typed: string): number | undefined {
  const port = Number(typed);
  return /^\s*\d+\s*$/.test(typed) && port >= 1 && port <= 65_535 ? port : undefined;
}

/** The port GoodVibes answers at, where the app is connected to it directly. */
export function portOfService(httpBaseUrl: string | undefined): number {
  const { protocol = '', port = '' } = httpBaseUrl && URL.canParse(httpBaseUrl) ? new URL(httpBaseUrl) : {};
  return protocol === 'http:' && port ? Number(port) : USUAL_PORT;
}

export async function readOpenings(call: ProgramRpcCall): Promise<readonly TailscaleOpening[]> {
  const { open } = await call('tailscale.serveList', {}) as { readonly open: readonly TailscaleOpening[] };
  return open;
}

export async function openToTailscale(call: ProgramRpcCall, port: number): Promise<string> {
  const { address } = await call('tailscale.serveEnable', { port }) as { readonly address?: string | undefined };
  return address ? `Your Tailscale devices can open it at ${address} now.` : 'Your Tailscale devices can open it now.';
}

export async function closeToTailscale(call: ProgramRpcCall, { address }: TailscaleOpening): Promise<string> {
  await call('tailscale.serveDisable', { address });
  return `Your Tailscale devices can't open ${address} any more.`;
}
