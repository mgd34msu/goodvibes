/** Which channel an agent means, when it knows only what the user calls it. */
import { KIND_NAMES } from './channel-errors.ts';

export interface NamedChannel {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly enabled: boolean;
}

const bare = (text: string): string => text.normalize('NFKC').trim().toLowerCase();
const kindName = (kind: string): string => KIND_NAMES[kind] ?? kind;
/** "Home Assistant", "home-assistant" and "homeassistant" are the same service. */
const bareKind = (text: string): string => bare(text).replace(/[\s_-]+/g, '');

export const channelInWords = ({ label, kind }: Pick<NamedChannel, 'label' | 'kind'>): string => `"${label}" (${kindName(kind)})`;

/**
 * The channel with this name, or the only one of this kind that is on. A name counts before a kind, and what is on
 * before what is switched off. Otherwise what to tell the agent: which channels there are.
 */
export function channelNamed(channels: readonly NamedChannel[], asked: string): NamedChannel | string {
  const byId = channels.find(({ id }) => id === asked.trim());
  if (byId) return byId;
  const called = (name: string): readonly NamedChannel[] => channels.filter(({ label }) => bare(label) === bare(name));
  const on = channels.filter(({ enabled }) => enabled);
  const byKind = on.filter(({ kind }) => [kind, kindName(kind)].some((name) => bareKind(name) === bareKind(asked)));
  const fitting = [called(asked).filter(({ enabled }) => enabled), called(asked), byKind].find((found) => found.length > 0) ?? [];
  if (fitting.length === 1) return fitting[0]!;
  if (channels.length === 0) return 'There is no channel yet. The user adds one in the web app under Places, Channels, or in the terminal app under /channels in the menu.';
  if (on.length === 0) return `No channel is on. Switched off: ${channels.map(channelInWords).join(', ')}.`;
  /** Two with the same name are told apart by their IDs. */
  const list = (fitting.length > 0 ? fitting : on)
    .map((channel) => `- ${channelInWords(channel)}${called(channel.label).length > 1 ? `, ID ${channel.id}` : ''}`)
    .join('\n');
  return fitting.length > 0 ? `Several channels fit "${asked}". Name one of them:\n${list}` : `No channel fits "${asked}". These are on:\n${list}`;
}
