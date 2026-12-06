import { executeFetchInput, type FetchOutput } from '../../tools/fetch/index.js';
import type { FetchInput } from '../../tools/fetch/schema.js';
import type {
  WebSearchInstantAnswer,
  WebSearchProvider,
  WebSearchProviderCall,
  WebSearchProviderResponse,
  WebSearchRelatedTopic,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSafeSearch,
  WebSearchTimeRange,
} from '../types.js';

type FetchExecutor = (input: FetchInput) => Promise<FetchOutput>;

const DEFAULT_LITE_ENDPOINT = 'https://lite.duckduckgo.com/lite/';
const DEFAULT_INSTANT_ENDPOINT = 'https://api.duckduckgo.com/';
const DEFAULT_SOURCE = 'goodvibes-platform';
/** The notice DuckDuckGo's lite page shows when a query has no hits. */
const NO_RESULTS_MARKER = /No\s+(?:more\s+)?results/i;

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&#x2F;/gi, '/')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTags(input: string): string {
  if (!input.includes('<')) return decodeHtmlEntities(input);
  let out = '';
  let pos = 0;
  while (pos < input.length) {
    const rawLt = input.indexOf('<', pos);
    if (rawLt === -1) {
      out += input.slice(pos);
      break;
    }
    const gt = input.indexOf('>', rawLt + 1);
    if (gt === -1) {
      out += input.slice(pos);
      break;
    }
    const lt = input.lastIndexOf('<', gt - 1);
    if (lt + 1 < gt) {
      out += input.slice(pos, lt);
      out += ' ';
    } else {
      out += input.slice(pos, gt + 1);
    }
    pos = gt + 1;
  }
  return decodeHtmlEntities(out);
}

function resolveDomain(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

function mapSafeSearch(value: WebSearchSafeSearch | undefined): string | undefined {
  switch (value) {
    case 'strict':
      return '1';
    case 'off':
      return '-2';
    case 'moderate':
      return '-1';
    default:
      return undefined;
  }
}

function mapTimeRange(value: WebSearchTimeRange | undefined): string | undefined {
  switch (value) {
    case 'day':
      return 'd';
    case 'week':
      return 'w';
    case 'month':
      return 'm';
    case 'year':
      return 'y';
    default:
      return undefined;
  }
}

function unwrapDuckDuckGoRedirect(rawHref: string): string {
  try {
    const base = rawHref.startsWith('//') ? `https:${rawHref}` : new URL(rawHref, 'https://duckduckgo.com').toString();
    const url = new URL(base);
    // searchParams.get already percent-decodes; a second decode would alter or break the target URL.
    const wrapped = url.searchParams.get('uddg');
    return wrapped ? wrapped : base;
  } catch {
    return rawHref;
  }
}

function isAsciiWordCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isHtmlSpaceCode(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13) || code === 0xa0;
}

function findAttrValue(attrs: string, attrsLower: string, name: string): string | undefined {
  const needle = `${name}=`;
  let from = 0;
  while (from < attrsLower.length) {
    const idx = attrsLower.indexOf(needle, from);
    if (idx === -1) return undefined;
    from = idx + needle.length;
    if (idx > 0 && isAsciiWordCode(attrsLower.charCodeAt(idx - 1))) continue;
    const quote = attrs[from];
    if (quote !== '"' && quote !== "'") continue;
    const end = attrs.indexOf(quote, from + 1);
    if (end === -1) return undefined;
    return attrs.slice(from + 1, end);
  }
  return undefined;
}

function extractLeadingRank(html: string, lower: string, start: number, limit: number): number | undefined {
  let i = start;
  while (i < limit && isHtmlSpaceCode(html.charCodeAt(i))) i += 1;
  const digitStart = i;
  while (i < limit) {
    const code = html.charCodeAt(i);
    if (code < 48 || code > 57) break;
    i += 1;
  }
  if (i === digitStart || i >= limit || html.charCodeAt(i) !== 46 /* '.' */) return undefined;
  const digitEnd = i;
  i += 1;
  while (i < limit && isHtmlSpaceCode(html.charCodeAt(i))) i += 1;
  if (i + 6 > limit || !lower.startsWith('&nbsp;', i)) return undefined;
  return Number(html.slice(digitStart, digitEnd));
}

function parseOrganicResults(html: string): WebSearchResult[] {
  const lower = html.toLowerCase();
  const matches: Array<{ href: string; titleHtml: string; index: number; endIndex: number }> = [];

  // Single monotonic pass over tags: every interval [pos..gt] is disjoint, so
  // unclosed `<a` tags or missing `</a>` terminators scan in strictly O(n) time.
  let pos = 0;
  while (pos < html.length) {
    const rawLt = html.indexOf('<', pos);
    if (rawLt === -1) break;
    const gt = html.indexOf('>', rawLt + 1);
    if (gt === -1) break;
    const lt = html.lastIndexOf('<', gt - 1);
    pos = gt + 1;

    if (!lower.startsWith('<a', lt)) continue;
    if (lt + 2 < gt && isAsciiWordCode(lower.charCodeAt(lt + 2))) continue;

    const attrs = html.slice(lt + 2, gt);
    const attrsLower = lower.slice(lt + 2, gt);
    if (findAttrValue(attrs, attrsLower, 'class')?.toLowerCase() !== 'result-link') continue;

    const closeIdx = lower.indexOf('</a>', gt + 1);
    if (closeIdx === -1) break;

    matches.push({
      href: findAttrValue(attrs, attrsLower, 'href') ?? '',
      titleHtml: html.slice(gt + 1, closeIdx),
      index: lt,
      endIndex: closeIdx + 4,
    });
    pos = closeIdx + 4;
  }

  const results: WebSearchResult[] = [];
  for (let i = 0; i < matches.length; i++) {
    const current = matches[i]!;
    const prevEnd = i > 0 ? matches[i - 1]!.endIndex : 0;
    const segStart = Math.max(prevEnd, current.index - 200);
    const segEnd = matches[i + 1]?.index ?? html.length;
    let rank: number | undefined;
    let snippet: string | undefined;
    let displayUrl: string | undefined;
    let noMoreCloseTd = false;
    let noMoreCloseSpan = false;

    let segPos = segStart;
    while (segPos < segEnd && (rank === undefined || snippet === undefined || displayUrl === undefined)) {
      const rawLt = html.indexOf('<', segPos);
      if (rawLt === -1 || rawLt >= segEnd) break;
      const gt = html.indexOf('>', rawLt + 1);
      if (gt === -1 || gt >= segEnd) break;
      const lt = html.lastIndexOf('<', gt - 1);
      segPos = gt + 1;

      if (lower.startsWith('<td', lt) && (lt + 3 === gt || !isAsciiWordCode(lower.charCodeAt(lt + 3)))) {
        const attrs = html.slice(lt + 3, gt);
        const attrsLower = lower.slice(lt + 3, gt);
        if (rank === undefined && findAttrValue(attrs, attrsLower, 'valign')?.toLowerCase() === 'top') {
          rank = extractLeadingRank(html, lower, gt + 1, segEnd);
        }
        if (lt >= current.index && snippet === undefined && !noMoreCloseTd && findAttrValue(attrs, attrsLower, 'class')?.toLowerCase() === 'result-snippet') {
          const closeTd = lower.indexOf('</td>', gt + 1);
          if (closeTd === -1 || closeTd >= segEnd) {
            noMoreCloseTd = true;
          } else {
            snippet = stripTags(html.slice(gt + 1, closeTd));
          }
        }
      } else if (lt >= current.index && lower.startsWith('<span', lt) && (lt + 5 === gt || !isAsciiWordCode(lower.charCodeAt(lt + 5)))) {
        if (displayUrl === undefined && !noMoreCloseSpan) {
          const attrs = html.slice(lt + 5, gt);
          const attrsLower = lower.slice(lt + 5, gt);
          if (findAttrValue(attrs, attrsLower, 'class')?.toLowerCase() === 'link-text') {
            const closeSpan = lower.indexOf('</span>', gt + 1);
            if (closeSpan === -1 || closeSpan >= segEnd) {
              noMoreCloseSpan = true;
            } else {
              displayUrl = stripTags(html.slice(gt + 1, closeSpan));
            }
          }
        }
      }
    }

    const resolvedUrl = unwrapDuckDuckGoRedirect(current.href);
    results.push({
      rank: rank ?? results.length + 1,
      url: resolvedUrl,
      title: stripTags(current.titleHtml),
      snippet,
      displayUrl,
      domain: resolveDomain(resolvedUrl),
      type: 'organic',
      providerId: 'duckduckgo',
      metadata: {},
    });
  }

  return results;
}

function flattenRelatedTopics(items: unknown): WebSearchRelatedTopic[] {
  if (!Array.isArray(items)) return [];
  const related: WebSearchRelatedTopic[] = [];
  for (const entry of items) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.Text === 'string' && typeof record.FirstURL === 'string') {
      related.push({ text: record.Text, url: record.FirstURL });
      continue;
    }
    if (Array.isArray(record.Topics)) {
      related.push(...flattenRelatedTopics(record.Topics));
    }
  }
  return related;
}

function parseInstantAnswer(raw: unknown): WebSearchInstantAnswer | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  const answer = typeof record.Answer === 'string' ? record.Answer : undefined;
  const abstract = typeof record.Abstract === 'string' ? record.Abstract : undefined;
  const heading = typeof record.Heading === 'string' ? record.Heading : undefined;
  const url = typeof record.AbstractURL === 'string' ? record.AbstractURL : undefined;
  const source = typeof record.AbstractSource === 'string'
    ? record.AbstractSource
    : typeof record.DefinitionSource === 'string'
      ? record.DefinitionSource
      : undefined;
  const image = typeof record.Image === 'string' && record.Image.length > 0
    ? record.Image.startsWith('http') ? record.Image : `https://duckduckgo.com${record.Image}`
    : undefined;
  const type = typeof record.Type === 'string' ? record.Type : '';
  const related = flattenRelatedTopics(record.RelatedTopics);
  if (!answer && !abstract && !heading && related.length === 0) {
    return undefined;
  }
  return {
    heading,
    answer,
    abstract,
    source,
    url,
    image,
    type,
    related,
    metadata: {},
  };
}

export interface DuckDuckGoProviderOptions {
  readonly fetcher?: FetchExecutor | undefined;
  readonly liteEndpoint?: string | undefined;
  readonly instantEndpoint?: string | undefined;
  readonly source?: string | undefined;
}

export function createDuckDuckGoProvider(options: DuckDuckGoProviderOptions = {}): WebSearchProvider {
  const fetcher = options.fetcher ?? executeFetchInput;
  const liteEndpoint = options.liteEndpoint ?? DEFAULT_LITE_ENDPOINT;
  const instantEndpoint = options.instantEndpoint ?? DEFAULT_INSTANT_ENDPOINT;
  const source = options.source ?? DEFAULT_SOURCE;

  return {
    id: 'duckduckgo',
    label: 'DuckDuckGo',
    capabilities: ['search', 'instant_answer', 'evidence'],
    descriptor() {
      return {
        id: 'duckduckgo',
        label: 'DuckDuckGo',
        capabilities: ['search', 'instant_answer', 'evidence'],
        requiresAuth: false,
        configured: true,
        note: 'Uses lite.duckduckgo.com for organic results and api.duckduckgo.com for instant-answer enrichment.',
      };
    },
    async search(request: WebSearchRequest, call?: WebSearchProviderCall): Promise<WebSearchProviderResponse> {
      const maxResults = Math.max(1, Math.min(25, request.maxResults ?? 10));
      const liteBody: Record<string, string> = {
        q: request.query,
        t: source,
      };
      if (request.region) liteBody.kl = request.region;
      const safe = mapSafeSearch(request.safeSearch);
      if (safe) liteBody.kp = safe;
      const timeRange = mapTimeRange(request.timeRange);
      if (timeRange) liteBody.df = timeRange;

      const input: FetchInput = {
        urls: [
          {
            url: liteEndpoint,
            method: 'POST',
            body_type: 'form',
            body_data: liteBody,
            extract: 'raw',
          },
          ...(request.includeInstantAnswer === false ? [] : [{
            url: instantEndpoint,
            params: {
              q: request.query,
              format: 'json',
              no_html: '1',
              no_redirect: '1',
              skip_disambig: '1',
              t: source,
              ...(request.region ? { kl: request.region } : {}),
            },
            extract: 'json' as const,
          }]),
        ],
        parallel: true,
        verbosity: 'standard',
        sanitize_mode: 'safe-text',
        max_content_length: 250_000,
        ...(request.blockedHosts ? { blocked_hosts: [...request.blockedHosts] } : {}),
      };

      const output = await (options.fetcher ?? call?.fetcher ?? fetcher)(input);
      const lite = output.results?.[0];
      if (!lite || lite.error || typeof lite.content !== 'string') {
        throw new Error(lite?.error ?? 'DuckDuckGo lite search failed');
      }
      const results = parseOrganicResults(lite.content).slice(0, maxResults);
      // A rate-limit or challenge page also parses to zero results; only a page that says so is "no results".
      if (results.length === 0 && !NO_RESULTS_MARKER.test(lite.content)) {
        throw new Error(`DuckDuckGo answered with status ${lite.status ?? 'unknown'} but the page has no results and no "No results" notice, which is how its rate-limit and challenge pages look. Wait a minute before searching again, or pass providerId as another configured provider.`);
      }
      const instantRaw = output.results?.[1]?.content;
      let instantAnswer: WebSearchInstantAnswer | undefined;
      if (typeof instantRaw === 'string') {
        try {
          instantAnswer = parseInstantAnswer(JSON.parse(instantRaw));
        } catch {
          instantAnswer = undefined;
        }
      }
      return {
        results,
        ...(instantAnswer ? { instantAnswer } : {}),
        metadata: {
          organicStatus: lite.status,
          organicResultCount: results.length,
          ...(output.results?.[1]?.status ? { instantStatus: output.results[1].status } : {}),
        },
      };
    },
  };
}
