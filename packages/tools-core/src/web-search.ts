/** The searches of `web_search`: which service is asked, how, and what of its answer is for whoever asked. */
import { errorTextIn, firstChars, readableErrorBody, refusal } from '@goodvibes/contracts';
import { stripHtmlToText } from '@goodvibes/documents/html-text';
import { redactKnownValues } from '@goodvibes/redaction';
import {
  assertSafePublicHttpsUrl, openSafePublic, pinnedHttpRequestAnyAddress, readBoundedTextStream, readFittingText, requestUntilSilent,
  resolveSafePublicDestination, resolveSafeServiceDestination, type DnsLookupFn, type ResolvedDestination,
} from '@goodvibes/sandbox';

export interface Found {
  readonly text: string;
  readonly summary: string;
}

export interface WebSearchWay {
  readonly signal: AbortSignal;
  readonly fetchImpl: typeof fetch;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  /** Hears of the server that the words of the answer come from, also when they say why there is none. */
  readonly onServer: (origin: string) => void;
}

interface SearchService {
  readonly name: string;
  /** What comes from it is noted under this. */
  readonly origin: string;
  /** What must not stand in an error. */
  readonly secrets: readonly string[];
  readonly ask: (way: WebSearchWay) => Promise<Response>;
  readonly read: (written: string, status: number) => Found;
  /** Its own words for an answer that refuses. `said` is what it gives as the reason, and `written` its whole answer. */
  readonly refused?: ((status: number, said: string | undefined, written: string) => string | undefined) | undefined;
}

/** The reason stands at the beginning. */
const MAX_REASON_BYTES = 64 * 1024;
const NOTHING_FOUND = '(no results)';
/** Without a description of its own, this much of a page tells what it is about. */
const PAGE_BEGINNING_CHARS = 400;

const DUCKDUCKGO = 'DuckDuckGo';
const TAKEN_FOR_ROBOT = `${DUCKDUCKGO} takes this for the request of a robot and gives no results at the moment. Search again later, or save the key of another search service in GoodVibes (BRAVE_API_KEY, TAVILY_API_KEY, EXA_API_KEY, FIRECRAWL_API_KEY or PERPLEXITY_API_KEY) or the address of a SearXNG server (SEARXNG_URL)`;
/** What only its page for robots holds. It comes with 202, and at times with 200 or 403. */
const ROBOT_PAGE_RE = /anomaly-modal|\/anomaly\.js/;

/** What stands under a name in an answer that can have any shape. */
const at = (value: unknown, name: string): unknown => (value && typeof value === 'object' ? new Map<string, unknown>(Object.entries(value)).get(name) : undefined);
const rowsAt = (value: unknown, name: string): readonly unknown[] | undefined => {
  const rows = at(value, name);
  return Array.isArray(rows) ? rows : undefined;
};
const textAt = (value: unknown, name: string): string => {
  const text = at(value, name);
  return typeof text === 'string' ? text.trim() : '';
};

interface Hit {
  readonly title: string;
  readonly url: string;
  readonly about: string;
}

const listed = (hits: readonly Hit[]): Found => ({
  text: hits.map(({ title, url, about }, i) => [`${i + 1}. ${title}`, url, about].filter(Boolean).join('\n   ')).join('\n\n') || NOTHING_FOUND,
  summary: `${hits.length} ${hits.length === 1 ? 'result' : 'results'}`,
});

const hitsIn = (rows: readonly unknown[], limit: number, about: (row: unknown) => string): readonly Hit[] => (
  rows.slice(0, limit).map((row) => ({ title: textAt(row, 'title'), url: textAt(row, 'url'), about: about(row) }))
);

function answerIn(name: string, written: string): object {
  let answer: unknown;
  try {
    answer = JSON.parse(written);
  } catch {
    if (/^\s*[{[]/.test(written)) throw new Error(`${name} answered, but its answer can't be read`);
  }
  if (answer && typeof answer === 'object') return answer;
  const said = readableErrorBody(written);
  throw new Error(`${name} answered, but not with results${said ? `: ${said}` : ''}`);
}

/** Some send an error as if all had gone well. An answer without rows and without an error has found nothing. */
function rowsIn(name: string, answer: object, rows: readonly unknown[] | undefined): readonly unknown[] {
  const said = rows ? undefined : errorTextIn(answer);
  if (said) throw new Error(`${name} answered, but not with results: ${said}`);
  return rows ?? [];
}

interface KeyedRequest {
  readonly headers: Record<string, string>;
  readonly body?: object | undefined;
}

const send = (destination: ResolvedDestination, { headers, body }: KeyedRequest, signal: AbortSignal, fetchImpl: typeof fetch): Promise<Response> => {
  const request = {
    method: body ? 'POST' : 'GET',
    headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal,
  };
  return fetchImpl === fetch
    ? pinnedHttpRequestAnyAddress(destination.url, destination.addresses, request)
    : fetchImpl(destination.url.toString(), { ...request, redirect: 'error' });
};

/** A service that wants a key. `rows` finds the results in its answer, and `about` what is said of one. */
function keyed(
  name: string, key: string, url: string, request: KeyedRequest,
  read: (answer: object) => Found,
): SearchService {
  return {
    name,
    origin: new URL(url).host,
    secrets: [key],
    ask: async ({ signal, fetchImpl, dnsLookupFn }) => send(
      fetchImpl !== fetch && !dnsLookupFn
        ? { url: assertSafePublicHttpsUrl(url), addresses: [] }
        : await resolveSafePublicDestination(url, dnsLookupFn, { requireHttps: true, signal }),
      request, signal, fetchImpl,
    ),
    read: (written) => read(answerIn(name, written)),
  };
}

/** Brave writes signs as in HTML, and may mark the words that were searched for. Any other `<` belongs to the text. */
const wordsOfBrave = (text: string): string => wordsIn(text.replace(/<(?!\/?strong>)/g, '&lt;'));

function brave(key: string, query: string, limit: number): SearchService {
  const name = 'Brave Search';
  return keyed(
    name, key, `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${limit}&text_decorations=false`,
    { headers: { 'X-Subscription-Token': key } },
    (answer) => listed(
      hitsIn(rowsIn(name, answer, rowsAt(at(answer, 'web'), 'results')), limit, (row) => wordsOfBrave(textAt(row, 'description')))
        .map((hit) => ({ ...hit, title: wordsOfBrave(hit.title) })),
    ),
  );
}

function tavily(key: string, query: string, limit: number): SearchService {
  const name = 'Tavily';
  return keyed(
    name, key, 'https://api.tavily.com/search',
    { headers: { authorization: `Bearer ${key}` }, body: { query, max_results: limit } },
    (answer) => listed(hitsIn(rowsIn(name, answer, rowsAt(answer, 'results')), limit, (row) => textAt(row, 'content'))),
  );
}

function exa(key: string, query: string, limit: number): SearchService {
  const name = 'Exa';
  return keyed(
    name, key, 'https://api.exa.ai/search',
    { headers: { 'x-api-key': key }, body: { query, numResults: limit, contents: { text: { maxCharacters: PAGE_BEGINNING_CHARS } } } },
    (answer) => listed(hitsIn(rowsIn(name, answer, rowsAt(answer, 'results')), limit, (row) => textAt(row, 'text'))),
  );
}

function firecrawl(key: string, query: string, limit: number): SearchService {
  const name = 'Firecrawl';
  return keyed(
    name, key, 'https://api.firecrawl.dev/v1/search',
    { headers: { authorization: `Bearer ${key}` }, body: { query, limit } },
    (answer) => listed(hitsIn(
      rowsIn(name, answer, rowsAt(answer, 'data')), limit,
      (row) => textAt(row, 'description') || firstChars(textAt(row, 'markdown'), PAGE_BEGINNING_CHARS),
    )),
  );
}

function perplexity(key: string, query: string): SearchService {
  const name = 'Perplexity';
  return keyed(
    name, key, 'https://api.perplexity.ai/chat/completions',
    { headers: { authorization: `Bearer ${key}` }, body: { model: 'sonar', messages: [{ role: 'user', content: query }] } },
    (answer) => {
      const text = textAt(at(rowsAt(answer, 'choices')?.[0], 'message'), 'content');
      if (!text) {
        const said = errorTextIn(answer);
        throw new Error(`${name} answered, but not with a text${said ? `: ${said}` : ''}`);
      }
      // The text refers to all of them by their numbers.
      const sources = (rowsAt(answer, 'citations') ?? rowsAt(answer, 'search_results') ?? [])
        .map((source, i) => `[${i + 1}] ${typeof source === 'string' ? source : textAt(source, 'url')}`);
      return { text: sources.length > 0 ? `${text}\n\nSources:\n${sources.join('\n')}` : text, summary: 'Perplexity answer' };
    },
  );
}

/** Which of the engines behind a SearXNG server did not answer, and why. */
function silentEngines(answer: object): string {
  const engines = (rowsAt(answer, 'unresponsive_engines') ?? [])
    .map((engine) => (Array.isArray(engine) ? engine.filter((word) => typeof word === 'string' && word !== '') : []))
    .filter((words) => words.length > 0)
    .map(([engine, reason]) => (reason === undefined ? engine : `${engine} (${reason})`));
  return engines.length === 0 ? '' : `These search engines gave SearXNG no answer: ${engines.join(', ')}`;
}

function searxng(address: string, query: string, limit: number): SearchService {
  const name = 'SearXNG';
  const isUrl = URL.canParse(address);
  return {
    name,
    origin: isUrl ? new URL(address).origin : 'SEARXNG_URL',
    // It can carry a token.
    secrets: isUrl ? [...new URL(address).searchParams.values()] : [],
    ask: async ({ signal, fetchImpl, dnsLookupFn }) => {
      if (!isUrl) throw new Error('The address of SearXNG has to look like https://searx.example.com (SEARXNG_URL)');
      const isReal = fetchImpl === fetch;
      const { url, addresses } = await resolveSafeServiceDestination(address, 'the address of SearXNG (SEARXNG_URL)', {
        allowQuery: true,
        preserveTrailingSlash: true,
        ...(dnsLookupFn ? { dnsLookupFn } : isReal ? {} : { dnsLookupFn: async () => [], allowUnresolvedDns: true }),
        signal,
      });
      const target = new URL(url);
      const path = target.pathname.replace(/\/+$/, '');
      target.pathname = path.endsWith('/search') ? path : `${path}/search`;
      target.searchParams.set('q', query);
      target.searchParams.set('format', 'json');
      return send({ url: target, addresses }, { headers: {} }, signal, fetchImpl);
    },
    read: (written) => {
      const answer = answerIn(name, written);
      const found = listed(hitsIn(rowsIn(name, answer, rowsAt(answer, 'results')), limit, (row) => textAt(row, 'content')));
      const silent = found.text === NOTHING_FOUND ? silentEngines(answer) : '';
      return silent ? { ...found, text: `${found.text}\n${silent}` } : found;
    },
    refused: (status, said) => {
      // Its page for an error is often headed with the number.
      const because = said && !said.startsWith(String(status)) ? `: ${said}` : '';
      // Installed as it comes, it gives its results only as a page.
      if (status === 403) return `${name} refuses to give its results as JSON (HTTP 403${because}). Mostly "json" is missing in its settings.yml, under "search" and "formats"`;
      if (status === 401) return `${name} asks for a sign-in (HTTP 401${because})`;
      return undefined;
    },
  };
}

interface Link {
  readonly classes: readonly string[];
  readonly href: string;
  readonly inside: string;
}

/** The links of a page, one after the other. It goes through the page once, whatever stands in it. */
function* linksIn(html: string): Generator<Link> {
  // Of the same length as the page, which `toLowerCase` does not promise for every letter.
  const lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  let pos = 0;
  for (;;) {
    const openIdx = lower.indexOf('<a', pos);
    if (openIdx === -1) return;
    if (!/\s/.test(html[openIdx + 2] ?? '')) {
      pos = openIdx + 2;
      continue;
    }
    const tagEnd = html.indexOf('>', openIdx + 2);
    if (tagEnd === -1) return;
    const closeIdx = lower.indexOf('</a>', tagEnd + 1);
    if (closeIdx === -1) return;
    pos = closeIdx + 4;

    let classes: readonly string[] = [];
    let href = '';
    let i = openIdx + 2;
    while (i < tagEnd) {
      while (i < tagEnd && /[\s/]/.test(html[i]!)) i += 1;
      if (i >= tagEnd) break;
      const nameStart = i;
      while (i < tagEnd && !/[\s=/]/.test(html[i]!)) i += 1;
      const attrName = lower.slice(nameStart, i);
      while (i < tagEnd && /\s/.test(html[i]!)) i += 1;
      let attrVal = '';
      if (i < tagEnd && html[i] === '=') {
        i += 1;
        while (i < tagEnd && /\s/.test(html[i]!)) i += 1;
        const quote = html[i] === '"' || html[i] === "'" ? html[i]! : undefined;
        if (quote) i += 1;
        const valStart = i;
        while (i < tagEnd && (quote ? html[i] !== quote : !/\s/.test(html[i]!))) i += 1;
        attrVal = html.slice(valStart, i);
        if (quote) i += 1;
      }
      if (attrName === 'class') classes = attrVal.split(/\s+/);
      else if (attrName === 'href') href = attrVal.replace(/&amp;/g, '&');
    }
    yield { classes, href, inside: html.slice(tagEnd + 1, closeIdx) };
  }
}

const wordsIn = (html: string): string => stripHtmlToText(html).replace(/\s+/g, ' ').trim();

/** Where a result really leads. DuckDuckGo's own address before it only counts who follows it. */
function realAddress(href: string): string {
  if (!URL.canParse(href, 'https://duckduckgo.com')) return href;
  const url = new URL(href, 'https://duckduckgo.com');
  return (/(?:^|\.)duckduckgo\.com$/.test(url.hostname) ? url.searchParams.get('uddg') : undefined) ?? url.href;
}

function duckDuckGoHits(html: string, limit: number): readonly Hit[] {
  const hits: Hit[] = [];
  let isAd = false;
  for (const { classes, href, inside } of linksIn(html)) {
    if (classes.includes('result__a') && href) {
      const url = realAddress(href);
      isAd = /^https:\/\/(?:[a-z]+\.)?duckduckgo\.com\/y\.js/.test(url);
      if (isAd) continue;
      if (hits.length === limit) break;
      hits.push({ title: wordsIn(inside), url, about: '' });
    } else if (classes.includes('result__snippet') && !isAd) {
      const last = hits.at(-1);
      if (last && !last.about) hits[hits.length - 1] = { ...last, about: wordsIn(inside) };
    }
  }
  return hits;
}

/** Needs no key: reads the page that DuckDuckGo shows to browsers without scripts. */
function duckDuckGo(query: string, limit: number): SearchService {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  return {
    name: DUCKDUCKGO,
    origin: 'html.duckduckgo.com',
    secrets: [],
    ask: async ({ signal, fetchImpl, dnsLookupFn, onServer }) => (
      await openSafePublic(url, { signal, fetchImpl, dnsLookupFn, onAnswer: () => onServer('html.duckduckgo.com') })
    ).response,
    read: (written, status) => {
      const hits = duckDuckGoHits(written, limit);
      if (hits.length === 0 && (status === 202 || ROBOT_PAGE_RE.test(written))) throw new Error(TAKEN_FOR_ROBOT);
      return listed(hits);
    },
    refused: (status, said, written) => {
      if (status === 403 || status === 429 || ROBOT_PAGE_RE.test(written)) return TAKEN_FOR_ROBOT;
      return status === 401 ? `${DUCKDUCKGO} refused the request (HTTP 401${said ? `: ${said}` : ''})` : undefined;
    },
  };
}

/** The names that are asked for below. */
export const SEARCH_KEYS = [
  'BRAVE_API_KEY', 'BRAVE_SEARCH_API_KEY', 'TAVILY_API_KEY', 'EXA_API_KEY', 'FIRECRAWL_API_KEY', 'PERPLEXITY_API_KEY', 'SEARXNG_URL',
] as const;

/** The first service that the person has a key for, in this order. `kind` tells one from another. */
export function searchServiceFor(
  secret: (key: (typeof SEARCH_KEYS)[number]) => string | undefined, query: string, limit: number,
): { readonly kind: string; readonly service: SearchService } {
  const braveKey = secret('BRAVE_API_KEY') ?? secret('BRAVE_SEARCH_API_KEY');
  if (braveKey) return { kind: 'brave', service: brave(braveKey, query, limit) };
  const tavilyKey = secret('TAVILY_API_KEY');
  if (tavilyKey) return { kind: 'tavily', service: tavily(tavilyKey, query, limit) };
  const exaKey = secret('EXA_API_KEY');
  if (exaKey) return { kind: 'exa', service: exa(exaKey, query, limit) };
  const firecrawlKey = secret('FIRECRAWL_API_KEY');
  if (firecrawlKey) return { kind: 'firecrawl', service: firecrawl(firecrawlKey, query, limit) };
  const perplexityKey = secret('PERPLEXITY_API_KEY');
  if (perplexityKey) return { kind: 'perplexity', service: perplexity(perplexityKey, query) };
  const searxngUrl = secret('SEARXNG_URL');
  if (searxngUrl) return { kind: `searxng:${searxngUrl}`, service: searxng(searxngUrl, query, limit) };
  return { kind: 'ddg', service: duckDuckGo(query, limit) };
}

/** Where a server leads on to, without what stands behind its name: that can hold a token. */
function placeOf(resp: Response, from: string): string {
  const location = resp.headers.get('location');
  const base = URL.canParse(from) ? from : `https://${from}`;
  return location && URL.canParse(location, base) ? new URL(location, base).origin : 'another address';
}

/** May take as long as something still comes, however slowly. The error is a sentence with the service's own reason. */
export async function searchWeb({ name, origin, secrets, ask, read, refused }: SearchService, way: WebSearchWay): Promise<Found> {
  try {
    const resp = await requestUntilSilent(name, (signal) => ask({ ...way, signal }), way.signal);
    way.onServer(origin);
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`${name} leads on to ${placeOf(resp, origin)} (HTTP ${resp.status}), and the search is not sent there`);
    }
    if (!resp.ok) {
      const { text } = await readBoundedTextStream(resp, MAX_REASON_BYTES);
      const said = readableErrorBody(text);
      const own = refused?.(resp.status, said, text);
      throw own ? new Error(own) : refusal(name, resp.status, said);
    }
    return read(await readFittingText(resp, `The answer of ${name}`), resp.status);
  } catch (err) {
    if (way.signal.aborted || !(err instanceof Error)) throw err;
    const said = redactKnownValues(err.message, secrets);
    throw said === err.message ? err : new Error(said);
  }
}
