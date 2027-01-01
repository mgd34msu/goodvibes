/** What a typed answer to a question has to be, said to the person and checked in one place for the apps and the service. */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

/** The formats of a text in a form of an MCP server, with what the person is told to type. */
export const TEXT_FORMATS = {
  email: 'An email address',
  uri: 'An address such as https://example.com',
  uuid: 'A UUID',
  date: 'A date such as 2026-12-31',
  'date-time': 'A date and time such as 2026-12-31T18:00:00Z',
  ipv4: 'An IPv4 address',
  ipv6: 'An IPv6 address',
} as const;
export type TextFormat = keyof typeof TEXT_FORMATS;

export const isTextFormat = (value: unknown): value is TextFormat => typeof value === 'string' && Object.hasOwn(TEXT_FORMATS, value);

export interface TypedAnswer {
  /** Any text without it. */
  readonly kind?: 'number' | 'integer' | TextFormat | undefined;
  /** Of a number, or how many characters a text has. */
  readonly least?: number | undefined;
  readonly most?: number | undefined;
  readonly above?: number | undefined;
  readonly below?: number | undefined;
  readonly multipleOf?: number | undefined;
  /** A regular expression a text has to fit. The service checks it: one of a server could keep an app busy forever. */
  readonly pattern?: string | undefined;
}

function isEmail(val: string): boolean {
  if (val.length === 0 || val.length > 254 || /\s/.test(val)) return false;
  const at = val.indexOf('@');
  if (at <= 0 || at !== val.lastIndexOf('@')) return false;
  const domain = val.slice(at + 1);
  if (at > 64 || domain.length < 3) return false;
  const dot = domain.indexOf('.');
  return dot > 0 && dot !== domain.length - 1 && !domain.endsWith('.');
}

function isRealDate([, year, month, day]: RegExpExecArray): boolean {
  const [y, m, d] = [Number(year), Number(month), Number(day)];
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

export function matchesFormat(val: string, format: TextFormat): boolean {
  switch (format) {
    case 'email':
      return isEmail(val);
    case 'uuid':
      return UUID_RE.test(val);
    case 'date': {
      const found = DATE_RE.exec(val);
      return found !== null && isRealDate(found);
    }
    case 'date-time': {
      const found = DATETIME_RE.exec(val);
      return found !== null && isRealDate(found) && !Number.isNaN(Date.parse(val));
    }
    case 'uri':
      return URL.canParse(val);
    case 'ipv4':
      return IPV4_RE.test(val);
    case 'ipv6':
      return /^[\da-f:.]+$/i.test(val) && URL.canParse(`http://[${val}]/`);
  }
}

function countDecimalPlaces(n: number): number {
  const s = n.toString().toLowerCase();
  const [mantissa, expPart] = s.split('e');
  const dotIdx = mantissa!.indexOf('.');
  const fracLen = dotIdx >= 0 ? mantissa!.length - dotIdx - 1 : 0;
  const exp = expPart ? Number.parseInt(expPart, 10) : 0;
  return Math.max(0, fracLen - exp);
}

export function isMultipleOf(value: number, divisor: number): boolean {
  if (!Number.isFinite(value) || !Number.isFinite(divisor) || divisor <= 0) return false;
  if (value === 0) return true;
  if (Number.isSafeInteger(value) && Number.isSafeInteger(divisor)) {
    return value % divisor === 0;
  }
  const decimals = Math.max(countDecimalPlaces(value), countDecimalPlaces(divisor));
  if (decimals <= 12) {
    const scale = 10 ** decimals;
    const scaledVal = value * scale;
    const scaledDiv = divisor * scale;
    if (
      Math.abs(scaledVal) <= Number.MAX_SAFE_INTEGER
      && Math.abs(scaledDiv) <= Number.MAX_SAFE_INTEGER
      && Math.abs(scaledVal - Math.round(scaledVal)) <= 1e-6
      && Math.abs(scaledDiv - Math.round(scaledDiv)) <= 1e-6
    ) {
      const intDiv = Math.round(scaledDiv);
      return intDiv > 0 && Math.round(scaledVal) % intDiv === 0;
    }
  }
  const ratio = value / divisor;
  if (!Number.isFinite(ratio)) return false;
  const nearest = Math.round(ratio);
  if (nearest === 0) return false;
  const remainder = Math.abs(value - nearest * divisor);
  return remainder <= Number.EPSILON * 64 * Math.abs(value);
}

/** The text as the program gets it: a number, or a text, which stands without the spaces around it when it has a format. */
export function typedValue({ kind }: TypedAnswer, text: string): string | number {
  if (kind === undefined) return text;
  const typed = text.trim();
  return kind === 'number' || kind === 'integer' ? (typed === '' ? Number.NaN : Number(typed)) : typed;
}

export function isTypedAnswer(wanted: TypedAnswer, text: string): boolean {
  const { kind, least = -Infinity, most = Infinity, above = -Infinity, below = Infinity, multipleOf } = wanted;
  const value = typedValue(wanted, text);
  if (typeof value === 'string') {
    const { length } = [...value];
    return length >= least && length <= most && (!isTextFormat(kind) || matchesFormat(value, kind));
  }
  // Past the safe integers the program would get another number than the one typed.
  if (kind === 'integer' ? !Number.isSafeInteger(value) : !Number.isFinite(value)) return false;
  return value >= least && value <= most && value > above && value < below && (multipleOf === undefined || isMultipleOf(value, multipleOf));
}

/** What to type, as a sentence; nothing when any text will do. */
export function typedAnswerText({ kind, least, most, above, below, multipleOf, pattern }: TypedAnswer): string | undefined {
  const isNumber = kind === 'number' || kind === 'integer';
  const what = kind === 'integer' ? 'a whole number' : kind === 'number' ? 'a number' : kind && TEXT_FORMATS[kind];
  const limit = (words: string, bound: number | undefined): string[] => (bound === undefined ? [] : [`${words} ${bound}`]);
  const isRange = least !== undefined && most !== undefined;
  const range = isRange && least !== most ? [`${least} to ${most}`] : isRange ? [`exactly ${least}`] : [...limit('at least', least), ...limit('at most', most)];
  const parts = isNumber
    ? [
        isRange && least !== most ? `${what} from ${range[0]}` : [what, ...range].join(', '),
        ...limit('more than', above), ...limit('less than', below), ...limit('a multiple of', multipleOf),
      ]
    : [
        ...(what ? [what] : []), ...range.map((length) => `${length} ${(most ?? least) === 1 ? 'character' : 'characters'}`),
        ...(pattern ? [`fitting the pattern "${pattern}"`] : []),
      ];
  if (parts.length === 0) return undefined;
  const sentence = `${parts.join(', ')}.`;
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}`;
}
