/** Other computers with GoodVibes that chats can move to, as both apps show and link them. */
import { getAutonomyLevelSpec, permissionModeToAutonomyLevel, typedSecret, type PermissionMode } from '@goodvibes/contracts';
import type { ProgramRpcCall } from './program-models.ts';

export const LINKED_COMPUTERS_MODULE = 'mod-peer-links';

export interface LinkedComputer {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly modeCeiling: PermissionMode;
  /** The newest is the first in the list. */
  readonly createdAt: number;
}

export interface TypedLink {
  readonly label: string;
  readonly url: string;
  readonly token: string;
  readonly level: PermissionMode;
  /** The person has agreed to an address that anybody in between can read along. */
  readonly isPlain: boolean;
}

export const NO_LINK: TypedLink = { label: '', url: '', token: '', level: 'ask', isPlain: false };
export const LINK_LEVELS: readonly PermissionMode[] = ['plan', 'ask', 'jev-decides', 'just-vibes', 'yolo'];

export const LINK_WORDS = {
  about: 'GoodVibes has to run there too. Chats can move to it then, with the changes in their files. Link this computer there as well.',
  level: 'What comes from there runs here at most at',
  plain: 'Without encryption. With http://, what is sent can be read on its way.',
  token: 'Token of that computer',
  aboutToken: 'It is shown there when this computer is linked. You can enter it later.',
  aboutEnding: 'It can no longer reach this computer. Chats that moved stay where they are.',
  ended: 'This link is ended.',
  example: 'https://laptop.example.ts.net',
} as const;

export const noLongerLinked = (label: string): string => `${label} is no longer linked.`;

export const aboutOwnToken = (label: string): string =>
  `This is the token of this computer. Enter it on ${label}, at the link to this computer: in the app under Places, Machines, in the terminal under Linked Computers. It is not shown again.`;

/** A link at the middle one lets chats run at High too. */
export const linkLevelName = (mode: PermissionMode): string => getAutonomyLevelSpec(permissionModeToAutonomyLevel(mode, 'autonomous')).label;

/** An address in the network that anybody in between can read along. */
export const isUnencryptedAddress = (url: string): boolean => (
  /^http:\/\//i.test(url.trim()) && URL.canParse(url.trim()) && !/^(localhost|127\.[\d.]+|\[::1\])$/.test(new URL(url.trim()).hostname)
);

export async function readLinkedComputers(call: ProgramRpcCall): Promise<readonly LinkedComputer[]> {
  const { links } = await call('peers.listLinks', { includeRevoked: false }) as { readonly links: readonly LinkedComputer[] };
  return links;
}

/** The computer that was chosen, as it stands in the list now. One that was linked anew at its address is still the same. */
export const linkedNow = (links: readonly LinkedComputer[], chosen: LinkedComputer | null | undefined): LinkedComputer | undefined => (
  chosen ? links.find(({ id }) => id === chosen.id) ?? links.find(({ url }) => url === chosen.url) : undefined
);

/** Links a computer. The token is the one that is to be entered there; it is not shown a second time. */
export async function linkComputer(
  call: ProgramRpcCall,
  typed: TypedLink,
): Promise<{ readonly link: LinkedComputer; readonly token: string; readonly said: string }> {
  const label = typed.label.trim();
  const { link, bearerToken } = await call('peers.createLink', {
    label,
    url: typed.url.trim(),
    linkOrigin: label,
    requestedCeiling: typed.level,
    ...(typed.isPlain && isUnencryptedAddress(typed.url) ? { allowInsecureHttp: true } : {}),
    ...(typed.token.trim() ? { outboundBearerToken: typedSecret(typed.token) } : {}),
  }) as { readonly link: LinkedComputer; readonly bearerToken: string };
  return {
    link,
    token: bearerToken,
    said: link.modeCeiling === typed.level
      ? `${label} is linked.`
      : `${label} is linked. What comes from there runs at most at ${linkLevelName(link.modeCeiling)}, because that is the level here now.`,
  };
}

export async function storeTokenOfLink(call: ProgramRpcCall, { id, label }: LinkedComputer, token: string): Promise<string> {
  await call('peers.setOutboundToken', { linkId: id, bearerToken: typedSecret(token) });
  return `The token of ${label} is stored.`;
}

/** `wasLinked` is false when it was ended already, in another window. */
export async function endLink(call: ProgramRpcCall, { id, label }: LinkedComputer): Promise<{ readonly wasLinked: boolean; readonly said: string }> {
  const { revoked } = await call('peers.revokeLink', { linkId: id }) as { readonly revoked: boolean };
  return { wasLinked: revoked, said: `The link to ${label} is ended.` };
}
