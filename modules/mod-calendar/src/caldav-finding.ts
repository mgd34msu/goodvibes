/** Finds the calendars somebody has at a CalDAV server from one address there: that of the server, of the user or of a calendar (RFC 4791, RFC 6764). */
import { firstChars } from '@goodvibes/contracts';
import { assertSafeServiceBaseUrl, sameRegistrableDomain } from '@goodvibes/sandbox';
import {
  ArrivingAnswer, assertSafeCaldavBaseUrl, authHeaders, caldavRequest, CHECK_SIGN_IN, decodeXmlContent, extractXmlElements, extractXmlTag,
  kindOfAddress, noCalendarAt, resolveCaldavDestination, type CaldavConfig,
} from './caldav.ts';
import { asSyncError, CalendarSyncError, MAX_ADDRESS_CHARS, refusedSync } from './sync-errors.ts';

export interface FoundCalendar {
  readonly url: string;
  readonly name: string;
  /** Whether the address that was given is this calendar. */
  readonly isAsked: boolean;
}

/** As many as a browser follows. */
const MOST_MOVES = 20;

/** Whether the sign-in for one address may go to another one that its server names: to the same server, or encrypted to one of the same owner. */
export function maySignInAt(from: URL, to: URL): boolean {
  if (to.origin === from.origin) return true;
  return to.protocol === 'https:' && (to.hostname === from.hostname || (to.port === '' && sameRegistrableDomain(from.hostname, to.hostname)));
}

/** Whether two addresses are the same, however they are written. */
export function isSamePlace(a: string, b: string): boolean {
  const placeOf = (address: string): string => {
    const { origin, pathname } = new URL(address);
    const path = pathname.replace(/\/+$/, '');
    try {
      return origin + decodeURIComponent(path);
    } catch {
      return origin + path;
    }
  };
  return placeOf(a) === placeOf(b);
}

/** An address of the server's answer, or nothing when it can't be one of a calendar. */
function namedAddress(raw: string, at: URL): URL | undefined {
  const text = raw.trim();
  if (!text || /[\x00-\x1f\x7f\\]/.test(text) || !URL.canParse(text, at)) return undefined;
  const address = new URL(text, at);
  if (address.username || address.password || address.search || address.hash) return undefined;
  // Raw `..`/`.` segments, before or after percent-decoding.
  if (text.split('/').some((part) => part === '.' || part === '..')) return undefined;
  for (const part of address.pathname.split('/')) {
    try {
      const decoded = decodeURIComponent(part);
      if (decoded === '.' || decoded === '..' || /[\x00-\x1f\x7f/\\]/.test(decoded)) return undefined;
    } catch {
      return undefined;
    }
  }
  return address;
}

/** The server has nothing for calendars at an address. It will say the same the next time. */
class NothingThereError extends CalendarSyncError {
  constructor(message: string, readonly status?: number) {
    super('refused', message);
  }
}

interface Answer {
  /** Where it came from, after the moves. */
  readonly at: URL;
  /** What it says of each address. */
  readonly blocks: readonly string[];
}

type Found = Omit<FoundCalendar, 'isAsked'>;

const OF_THE_ADDRESS = '<d:current-user-principal/><c:calendar-home-set/>';

class Finding {
  private readonly base: URL;
  /** Where the server sent to, when the sign-in does not go there. */
  private elsewhere: URL | undefined;
  private why: CalendarSyncError | undefined;

  constructor(private readonly cfg: CaldavConfig) {
    this.base = new URL(assertSafeCaldavBaseUrl(cfg.baseUrl));
  }

  async find(): Promise<FoundCalendar[]> {
    const given = await this.ask(this.base, '0').catch(this.unlessNothingThere);
    const asked = given && this.calendarsIn(given).find(({ url }) => isSamePlace(url, given.at.href));
    let homes = given ? await this.homesIn(given) : [];
    if (!asked) {
      for (const path of ['/.well-known/caldav', '/']) {
        const there = new URL(path, this.base);
        if (homes.length === 0 && there.href !== this.base.href) homes = await this.homesAt(there);
      }
    }
    const listed = homes.length > 0
      ? await Promise.all(homes.map((home) => (asked ? this.listAt(home).catch(this.unlessNothingThere) : this.listAt(home))))
      // A server that does not say where its calendars are can still have them right below the address.
      : asked ? [] : [await this.listAt(this.base).catch(this.unlessNothingThere)];
    const found = [...(asked ? [asked] : []), ...listed.flatMap((calendars) => calendars ?? [])];
    if (found.length === 0) throw this.nothingFound(homes.length > 0);
    return found
      .filter(({ url }, i) => found.findIndex((other) => isSamePlace(other.url, url)) === i)
      .map((calendar) => ({ ...calendar, isAsked: isSamePlace(calendar.url, asked?.url ?? this.base.href) }));
  }

  private readonly unlessNothingThere = (err: unknown): undefined => {
    if (!(err instanceof NothingThereError)) throw err;
    this.why ??= err;
    return undefined;
  };

  private nothingFound(hasList: boolean): CalendarSyncError {
    if (this.elsewhere) {
      return new CalendarSyncError('refused', `The CalDAV server sends to another address: ${firstChars(this.elsewhere.href, MAX_ADDRESS_CHARS)}. Your sign-in is not sent there by itself. If it belongs to your calendar provider, connect with that address.`);
    }
    if (hasList) return new CalendarSyncError('refused', 'The CalDAV server has no calendar for this user.');
    if (this.why instanceof NothingThereError && this.why.status === 403) return this.why;
    return noCalendarAt(this.base.href);
  }

  private async homesAt(there: URL): Promise<readonly URL[]> {
    try {
      return await this.homesIn(await this.ask(there, '0'));
    } catch (err) {
      if (asSyncError(err).kind === 'unreachable') throw err;
      return [];
    }
  }

  /** Where the calendars of the user are, as the answer says itself or the address of the user which it names. */
  private async homesIn(answer: Answer): Promise<readonly URL[]> {
    const homes = this.namedIn(answer, 'calendar-home-set');
    const [user] = this.namedIn(answer, 'current-user-principal');
    if (homes.length > 0 || !user || isSamePlace(user.href, answer.at.href)) return homes;
    const ofUser = await this.ask(user, '0').catch(this.unlessNothingThere);
    return ofUser ? this.namedIn(ofUser, 'calendar-home-set') : [];
  }

  private namedIn({ at, blocks }: Answer, property: string): URL[] {
    return blocks
      .flatMap((block) => extractXmlElements(block, property))
      .flatMap((inner) => extractXmlElements(inner, 'href'))
      .flatMap((raw) => this.allowed(decodeXmlContent(raw), at) ?? []);
  }

  private async listAt(address: URL): Promise<Found[]> {
    return this.calendarsIn(await this.ask(address, '1'));
  }

  private calendarsIn({ at, blocks }: Answer): Found[] {
    return blocks.flatMap((block) => {
      if (kindOfAddress(block) !== 'calendar') return [];
      const url = this.allowed(extractXmlTag(block, 'href') ?? '', at);
      if (!url) return [];
      const folder = decodeURIComponent(url.pathname).split('/').findLast(Boolean);
      return [{ url: url.href, name: extractXmlTag(block, 'displayname') || folder || url.host }];
    });
  }

  /** An address the server names, when the sign-in may go there. */
  private allowed(raw: string, at: URL): URL | undefined {
    const named = namedAddress(raw, at);
    if (!named) return undefined;
    // A server behind another one that encrypts for it can give its own unencrypted address.
    const address = named.protocol === 'http:' && this.base.protocol === 'https:' && named.hostname === this.base.hostname
      ? new URL(named.pathname, this.base.origin)
      : named;
    try {
      if (maySignInAt(this.base, address)) return new URL(assertSafeServiceBaseUrl(address.href, 'the address of the CalDAV server', { preserveTrailingSlash: true }));
      if (/^https?:$/.test(address.protocol)) this.elsewhere ??= address;
    } catch {
      // No address that may be asked.
    }
    return undefined;
  }

  /** What the server says of an address, and with `depth` 1 of what is right below it. */
  private async ask(address: URL, depth: '0' | '1'): Promise<Answer> {
    let at = address;
    for (let moves = 0; moves <= MOST_MOVES; moves += 1) {
      const dest = await resolveCaldavDestination(at.href, this.cfg);
      const resp = await caldavRequest(dest, this.cfg.fetchImpl ?? fetch, {
        method: 'PROPFIND',
        headers: authHeaders(this.cfg, { depth, 'content-type': 'application/xml; charset=utf-8' }),
        body: `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><d:displayname/><d:resourcetype/><c:supported-calendar-component-set/>${depth === '0' ? OF_THE_ADDRESS : ''}</d:prop>
</d:propfind>`,
        mayMove: true,
      }, this.cfg);
      if (resp.ok) return this.read(resp, dest.url);
      await resp.body?.cancel().catch(() => {});
      const { status } = resp;
      const next = status >= 300 && status < 400 ? this.allowed(resp.headers.get('location') ?? '', dest.url) : undefined;
      if (!next) {
        const problem = refusedSync('The CalDAV server', status, CHECK_SIGN_IN);
        // These can be over the next time, or once the person has signed in right.
        throw status === 401 || status === 429 || (status >= 500 && status !== 501) ? problem : new NothingThereError(problem.message, status);
      }
      at = next;
    }
    throw new NothingThereError('The CalDAV server sends from one address to the next.');
  }

  private async read(resp: Response, at: URL): Promise<Answer> {
    const answer = new ArrivingAnswer(resp);
    const blocks: string[] = [];
    for await (const some of answer.responses()) blocks.push(...some);
    if (answer.problem !== undefined) throw asSyncError(answer.problem);
    if (!answer.hasBegun) throw new NothingThereError('The CalDAV server answered with something other than a list.');
    if (!answer.hasEnded) throw new CalendarSyncError('other', 'The CalDAV server stopped in the middle of its answer.');
    return { at, blocks };
  }
}

/** The calendars with events the user of this sign-in has. Never fewer than there are: when one part of the answer is missing, it throws. */
export async function findCaldavCalendars(cfg: CaldavConfig): Promise<FoundCalendar[]> {
  return new Finding(cfg).find();
}
