/**
 * Slack writes & < > as &amp; &lt; &gt;, and between < and > it writes links, people, channels and calls to everybody.
 * https://docs.slack.dev/messaging/formatting-message-text
 */
import { z } from 'zod';
import { unrefTimer } from '@goodvibes/contracts';

const WRITTEN: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
const MEANT: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>' };

/** For what is sent: every sign of it shows up in Slack as it is, and nobody is called by it. */
export const toSlack = (text: string): string => text.replace(/[&<>]/g, (sign) => WRITTEN[sign]!);

/** How much of a message of Slack a text takes. */
export const sizeInSlack = (text: string): number => toSlack(text).length;

export const signs = (text: string): string => text.replace(/&(amp|lt|gt);/g, (_, name: string) => MEANT[name]!);

/** What a person sees of it: the address, and the words it stands behind when those are others. */
function link(address: string, words: string): string {
  const bare = address.replace(/^(?:https?:\/\/|mailto:|tel:)/i, '');
  if (!words) return /^(?:mailto|tel):/i.test(address) ? bare : address;
  const same = (one: string): string => one.replace(/\/$/, '').toLowerCase();
  return [address, bare].some((one) => same(one) === same(words)) || /^tel:/i.test(address) ? words : `${words} (${address})`;
}

/** What stands in Slack, as somebody reads and writes it there. */
export function fromSlack(text: string, nameOf: (person: string) => string | undefined = () => undefined): string {
  return text.replace(/<([^<>]+)>|&(?:amp|lt|gt);/g, (whole, inside: string | undefined) => {
    if (inside === undefined) return signs(whole);
    const bar = inside.indexOf('|');
    const what = signs(bar < 0 ? inside : inside.slice(0, bar));
    const words = bar < 0 ? '' : signs(inside.slice(bar + 1));
    const id = what.slice(1);
    if (what.startsWith('@')) return `@${(words || nameOf(id) || id).replace(/^@/, '')}`;
    if (what.startsWith('#')) return `#${(words || id).replace(/^#/, '')}`;
    // A time that everybody sees in his own zone, and else everybody or a group of people
    if (what.startsWith('!date^')) return words || whole;
    if (what.startsWith('!')) return `@${(words || id.replace(/^subteam\^/, '')).replace(/^@/, '')}`;
    return /^[a-z][a-z\d+.-]*:/i.test(what) ? link(what, words) : whole;
  });
}

/** A message waits no longer than this for the name of somebody it mentions. */
const NAME_MS = 2_000;
const AppSchema = z.object({ ok: z.literal(true), user_id: z.string(), user: z.string() });
const PersonSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  user: z.object({ name: z.string().optional(), real_name: z.string().optional(), profile: z.object({ display_name: z.string().optional() }).optional() }).optional(),
});

/** Slack names the people in a message by their number only. Their names it tells an app that may read them, once for each. */
export class SlackNames {
  private readonly names = new Map<string, string>();
  private own: Promise<void> | undefined;
  /** The names that are being asked for, for as long as they are. */
  private last: Promise<void> | undefined;

  /** `ask` gives the answer to a request, or nothing when it can't be made. */
  constructor(private readonly ask: (request: string) => Promise<unknown>) {}

  /**
   * What a message says, with the names of the people in it where Slack gives them. At once when there is nothing to ask
   * for, and never before one that was given here earlier.
   */
  read(text: string): string | Promise<string> {
    const unknown = [...new Set([...text.matchAll(/<@(\w+)>/g)].map(([, id]) => id!))].filter((id) => !this.names.has(id));
    const before = this.last;
    if (unknown.length === 0 && !before) return this.known(text);
    const asked = Promise.all([before, unknown.length > 0 ? this.lookAll(unknown) : undefined]).then(() => {
      if (this.last === asked) this.last = undefined;
    });
    this.last = asked;
    return asked.then(() => this.known(text));
  }

  private known(text: string): string {
    return fromSlack(text, (id) => this.names.get(id));
  }

  private async lookAll(people: readonly string[]): Promise<void> {
    let late: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(people.map((id) => this.look(id).catch(() => {}))),
      new Promise<void>((resolve) => { late = setTimeout(resolve, NAME_MS); unrefTimer(late); }),
    ]);
    clearTimeout(late);
  }

  private async look(id: string): Promise<void> {
    // The app itself is mentioned most, and it may always ask who it is
    this.own ??= this.ask('auth.test').then((said) => {
      const app = AppSchema.safeParse(said).data;
      if (app) this.names.set(app.user_id, app.user);
    });
    await this.own.catch(() => { this.own = undefined; });
    if (this.names.has(id)) return;
    const { data } = PersonSchema.safeParse(await this.ask(`users.info?user=${encodeURIComponent(id)}`));
    const isFinal = data?.ok || /^(?:missing_scope|user_not_found|user_not_visible)$/.test(data?.error ?? '');
    if (isFinal) this.names.set(id, data?.user?.profile?.display_name || data?.user?.real_name || data?.user?.name || id);
  }
}
