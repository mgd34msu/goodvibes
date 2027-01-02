/** Reads from a shop's list of orders whether an order that was sent is missing there. */
import { extractMonetaryMinorValues, formatMinorUnits, stripInvisibleFormatChars, type MinorUnits } from './money.ts';
import { MONTHS } from './month-names.ts';
import { showsAmount } from './order-result.ts';

export interface OrderListReading {
  readonly isMissing: boolean;
  readonly reason: string;
}

export const ORDER_IS_MISSING: OrderListReading = { isMissing: true, reason: 'The order is not in the shop\'s list of orders.' };

// A list of orders says so at the end of its address. Any other address that speaks of orders is that of one order, of help or of goods made to order.
const LIST_PATH_RE =
  /(?:^|[/_-])(?:my|your)?(?:orders|purchases|orders?[/_-]?history|order[/_-]?list|purchases?[/_-]?history|bestellungen|commandes|pedidos|compras|ordini|acquisti|bestellingen|encomendas)(?:[/_-](?:all|list|history|overview|recent|past|index|view))?(?:\.\w+)?\/?$/i;
const ABOUT_ORDERS_PATH_RE = /order|purchase|bestell|commande|pedido|compra|ordin[ei]|acquist|encomenda/i;
const LIST_HEADING_RE =
  /\b(?:your|my|recent|past|previous|all|no)\s+(?:orders|purchases)\b|\b(?:order|purchase)\s+history\b|\b(?:meine|ihre|deine)\s+bestellungen\b|\b(?:mes|vos)\s+commandes\b|\b(?:mis|tus)\s+(?:pedidos|compras)\b|\bi\s+(?:miei|tuoi)\s+ordini\b/i;
const SIGN_IN_RE = /\b(?:sign|log)[\s-]?in\b|\bpassword\b|\banmelden\b|\bpasswort\b|\bmot de passe\b|\bcontraseña\b/i;
const SIGN_OUT_RE = /\b(?:sign|log)[\s-]?(?:out|off)\b|\babmelden\b|\bdéconnexion\b|\bcerrar\s+sesión\b|\bafmelden\b|\buitloggen\b/i;

/** That there are none at all, which a part of the list or a search says with more words. */
const NO_ORDERS_RES: readonly RegExp[] = [
  /(?:^|\b(?:there\s+are|you\s+have|you've)\s+(?:currently\s+|made\s+|placed\s+)?)(?:no|0)\s+(?:orders|purchases)(?:\s+(?:yet|found|placed|made|to\s+(?:show|display)|here|so\s+far|in\s+your\s+(?:account|history)|in\s+(?:the\s+)?(?:last|past)\s+[\w ]{1,20}))*\s*[.!]?$/im,
  /\b(?:have\s+not|haven't|never)\s+(?:yet\s+)?(?:placed|made|ordered|purchased|bought)\s+(?:any|an|anything)(?:\s+(?:orders?|purchases?))?(?:\s+(?:yet|with\s+us|here|so\s+far|in\s+the\s+(?:last|past)\s+[\w ]{1,20}))*\s*[.!]?$/im,
  /\b(?:orders?|purchases?)\s+(?:(?:history|list)\s+)?(?:is|are)\s+empty\b/i,
  /\bkeine\s+bestellungen(?:\s+(?:vorhanden|gefunden|aufgegeben|getätigt))?\s*[.!]?$|\baucune\s+commande(?:\s+(?:passée|trouvée))?\s*[.!]?$|\b(?:no\s+(?:hay|tienes|has\s+realizado)\s+(?:ningún\s+)?pedidos?|nessun\s+ordine(?:\s+(?:trovato|effettuato))?|geen\s+bestellingen(?:\s+gevonden)?|nenhum\s+pedido(?:\s+encontrado)?)\s*[.!]?$/im,
];

const DAY_MS = 24 * 60 * 60_000;
/** The shop's day can be another one than that of this computer. */
const OTHER_ZONE_DAYS = 1;
/** So far from its date an order shows its number and its total. */
const LINES_OF_ORDER = 3;

/** What a date is of stands so close before it. */
const LABEL_CHARS = 80;
/** What can stand before a date that is not the one of the order. */
const OTHER_DATE_RE =
  /(?<!\p{L})(?:deliver\w*|arriv\w*|ship(?:ped|s|ping)?|dispatch\w*|expected|estimated|return\w*|refund\w*|due|until|by|geliefert|lieferung|zustellung|versandt|livr\p{L}*|entreg\p{L}*|consegn\p{L}*|spedit\p{L}*|bezorg\p{L}*|geleverd)[^\p{L}]*(?:\p{L}+[^\p{L}]*){0,3}$/iu;

const YEAR_FIRST_RE = /(?<![\d./-])(20\d\d)[-./年]\s*(\d{1,2})[-./月]\s*(\d{1,2})(?!\d)/g;
const IN_NUMBERS_RE = /(?<![\d.,/-])(\d{1,2})[./-](\d{1,2})[./-](20\d\d|\d\d)(?!\d)/g;
const DAY_THEN_MONTH_RE = /(?<![\d.,])(\d{1,2})(?:st|nd|rd|th|er|º)?\.?\s*(?:de\s+|of\s+)?(\p{L}{3,})\.?,?(?:\s+(?:de\s+|del\s+)?(20\d\d)(?!\d))?/giu;
const MONTH_THEN_DAY_RE = /(?<!\p{L})(\p{L}{3,})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?![\d:])(?:,?\s+(20\d\d)(?!\d))?/giu;
const AGO_RE = /\b(\d{1,3}|an?|one)\s+(day|week|month|year)s?\s+ago\b/gi;
const NOW_RE = /\b(?:today|yesterday|just\s+now|\d+\s*(?:minutes?|mins?|hours?|hrs?)\s+ago|heute|gestern|aujourd'hui|hier|hoy|ayer|oggi|ieri|vandaag|gisteren|hoje|ontem)\b/i;
const DAYS_OF = { day: 1, week: 7, month: 30, year: 365 } as const;

interface ShownDate {
  readonly line: number;
  /** The latest day it can be: 3/4/2026 is one of two. */
  readonly to: number;
  /** Written with its year. Without one it can only show that an order is a new one. */
  readonly isWhole: boolean;
}

function dayOf(year: string, month: string | undefined, day: string): number[] {
  const at = month === undefined ? undefined : new Date(Date.UTC(Number(year) + (year.length === 2 ? 2000 : 0), Number(month) - 1, Number(day)));
  return at && at.getUTCMonth() === Number(month) - 1 && at.getUTCDate() === Number(day) ? [at.getTime() / DAY_MS] : [];
}

/** The date of an order in a line. `before` is the line before it, which can say what the date is of. */
function dateIn(line: string, before: string, today: number): Omit<ShownDate, 'line'> | undefined {
  const found: { readonly at: number; readonly days: readonly number[]; readonly isWhole: boolean }[] = [];
  const add = (at: number, days: readonly number[], isWhole = true): void => { if (days.length > 0) found.push({ at, days, isWhole }); };
  const addNamed = (at: number, year: string | undefined, name: string, day: string): void => {
    const month = MONTHS.get(name.toLowerCase());
    if (year !== undefined) return add(at, dayOf(year, month, day));
    const thisYear = new Date(today * DAY_MS).getUTCFullYear();
    const [latest] = [thisYear, thisYear - 1].flatMap((each) => dayOf(String(each), month, day)).filter((each) => each <= today + OTHER_ZONE_DAYS);
    if (latest !== undefined) add(at, [latest], false);
  };
  for (const { index, 1: year, 2: month, 3: day } of line.matchAll(YEAR_FIRST_RE)) add(index, dayOf(year!, month, day!));
  for (const { index, 1: a, 2: b, 3: year } of line.matchAll(IN_NUMBERS_RE)) add(index, [...dayOf(year!, a, b!), ...dayOf(year!, b, a!)]);
  for (const { index, 1: day, 2: name, 3: year } of line.matchAll(DAY_THEN_MONTH_RE)) addNamed(index, year, name!, day!);
  for (const { index, 1: name, 2: day, 3: year } of line.matchAll(MONTH_THEN_DAY_RE)) addNamed(index, year, name!, day!);
  for (const { index, 1: count, 2: unit } of line.matchAll(AGO_RE)) {
    const days = DAYS_OF[unit!.toLowerCase() as keyof typeof DAYS_OF];
    const ago = (Number(count) || 1) * days;
    add(index, [today - ago - days, today - ago]);
  }
  const now = line.split(/\s+/).length <= 5 ? NOW_RE.exec(line) : null;
  if (now) add(now.index, [today - 1, today], false);
  const date = found.sort((a, b) => a.at - b.at).find(({ at }) => {
    const words = line.slice(Math.max(0, at - LABEL_CHARS), at);
    return !OTHER_DATE_RE.test(/[\p{L}\d]/u.test(words) ? words : before.slice(-LABEL_CHARS));
  });
  return date && { to: Math.max(...date.days), isWhole: date.isWhole };
}

const NUMBER = '[A-Z]{0,6}-?\\d[\\d-]{2,30}[A-Z\\d-]{0,30}(?![\\w/]|[.,]\\d)';
const ORDER_WORDS = '(?<!\\p{L})(?:order|bestellung|bestellnummer|commande|pedido|ordine|bestelling|encomenda)(?:\\s+(?:number|no\\.?|nr\\.?|id|n[°º.]?))?';
const ORDER_NUMBER_RE = new RegExp(`${ORDER_WORDS}\\s*[:#]*\\s*#?(${NUMBER})`, 'iu');
const ONLY_NUMBER_RE = new RegExp(`^#?\\s?(${NUMBER})$`, 'iu');
const DATE_OR_YEAR_RE = /^20\d\d(?:-\d\d?-\d\d?)?$/;

const orderNumberIn = (line: string): string | undefined => {
  const number = (ONLY_NUMBER_RE.exec(line) ?? ORDER_NUMBER_RE.exec(line))?.[1];
  return number === undefined || DATE_OR_YEAR_RE.test(number) || number.replace(/\D/g, '').length < 3 ? undefined : number;
};

/** Why the page is not the newest part of the whole list, by its address and by what it says of itself. */
function whyNotWholeList({ url, shown, year }: { readonly url: string; readonly shown: string; readonly year: number }): string | undefined {
  const { pathname = '', searchParams = new URLSearchParams() } = URL.parse(url) ?? {};
  const isList = LIST_PATH_RE.test(pathname) || (!ABOUT_ORDERS_PATH_RE.test(pathname) && LIST_HEADING_RE.test(shown));
  const isOneOrder = [...searchParams].some(([name, value]) => /order|purchase/i.test(name) && !/filter|by|sort|status|state|page|type/i.test(name) && /\d{3}/.test(value));
  if (!isList || isOneOrder) return 'The page does not show the shop\'s list of orders.';
  const isPart = [...searchParams].some(([name, value]) => {
    const years = [...value.matchAll(/(?<!\d)20\d\d(?!\d)/g)].map(([each]) => Number(each));
    return (/^(?:p|pg|paged?|page_?(?:no|num|number)|current_?page)$/i.test(name) && Number(value) > 1)
      || (/^(?:offset|start|start_?index|skip)$/i.test(name) && Number(value) > 0)
      || (/^(?:cursor|after)$/i.test(name) && value !== '')
      || (/^(?:order_?)?(?:status|state|filter)$/i.test(name) && !/^(?:all|any|recent)?$/i.test(value))
      || years.some((each) => each !== year);
  }) || Number(/\bpage\s+(\d{1,6})\s+(?:of|\/)\s*\d/i.exec(shown)?.[1] ?? 1) > 1
    || Number(/(?<![\d-])(\d{1,6})\s*[-–]\s*\d{1,6}\s+of\s+\d/i.exec(shown)?.[1] ?? 1) > 1;
  return isPart ? 'The page does not show all orders with the newest first.' : undefined;
}

/**
 * Reads by its wording whether the shop's list of orders lacks an order of this total, and if not, why. It lacks it only
 * when the page says that there are no orders, or when it shows them with their dates back to the day this one was sent,
 * and each one from about that day shows another total. Anything else leaves it open, since the order would be sent again.
 */
export function readOrderList(
  page: { readonly url: string; readonly title: string; readonly text: string },
  total: MinorUnits,
  currency: string,
  sentAt: number,
  now = Date.now(),
): OrderListReading {
  const open = (reason: string): OrderListReading => ({ isMissing: false, reason });
  const shown = stripInvisibleFormatChars(`${page.title}\n${page.text}`).replaceAll('’', '\'');
  if (/\bloading\b|\bplease\s+wait\b|\bone\s+moment\b/i.test(shown)) return open('The page is still loading.');
  const isSignedOut = SIGN_IN_RE.test(shown) && !SIGN_OUT_RE.test(shown);
  const why = whyNotWholeList({ url: page.url, shown, year: new Date(sentAt).getUTCFullYear() });
  if (why !== undefined) return open(isSignedOut ? 'The page asks to sign in.' : why);
  if (showsAmount(shown, total, currency)) return open(`The page shows ${formatMinorUnits(total, currency)}, so the order may be there.`);

  const today = Math.floor(now / DAY_MS);
  const sentDay = Math.floor(sentAt / DAY_MS);
  // The cells of a table stand in one line.
  const lines = shown.split(/[\n\t]+/).map((line) => line.trim()).filter(Boolean);
  const dates = lines.flatMap((line, i): ShownDate[] => {
    const date = dateIn(line, lines[i - 1] ?? '', today);
    return date ? [{ line: i, ...date }] : [];
  });
  const isNew = ({ to }: ShownDate): boolean => to >= sentDay - OTHER_ZONE_DAYS;
  const orders = dates.filter((date) => date.isWhole || isNew(date));
  const isAmong = (from: number, to: number, is: (line: string) => boolean): boolean => lines.slice(Math.max(0, from), to + 1).some(is);
  const hasTotal = (line: string): boolean => extractMonetaryMinorValues(line, currency).length > 0;
  const isOrder = ({ line }: ShownDate): boolean =>
    isAmong(line - LINES_OF_ORDER, line + LINES_OF_ORDER, (each) => orderNumberIn(each) !== undefined || hasTotal(each));
  if (!orders.some((date) => date.isWhole && date.to <= sentDay && isOrder(date))) {
    if (isSignedOut) return open('The page asks to sign in.');
    return !orders.some(isOrder) && NO_ORDERS_RES.some((re) => re.test(shown))
      ? ORDER_IS_MISSING
      : open('The page does not show orders with their dates back to the day this one was sent.');
  }
  if (new Set(lines.flatMap((line) => orderNumberIn(line) ?? [])).size > orders.length) {
    return open('The page shows orders without their dates, so this one may be among them.');
  }
  // The total of an order stands on one side of its date, on the same one for all of them.
  const showsTotals = orders.every(({ line }, i) => isAmong(line, Math.min(line + LINES_OF_ORDER, (orders[i + 1]?.line ?? Infinity) - 1), hasTotal))
    || orders.every(({ line }, i) => isAmong(Math.max(line - LINES_OF_ORDER, (orders[i - 1]?.line ?? -1) + 1), line, hasTotal));
  return orders.some(isNew) && !showsTotals
    ? open('The page shows an order from about that day without its total, so it may be this one.')
    : ORDER_IS_MISSING;
}
