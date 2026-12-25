import { overlapsMergedIntervals, type Interval, type RedactionSpan } from './spans.ts';

/**
 * Finds secrets that are known by how they are written: tokens with their issuer's prefix, logins in addresses and the
 * security codes of cards. Each has a part that is always the same. Only that part is looked for in the whole text, which
 * costs little; what has to stand around it is read where it was found.
 */

export function isAsciiAlphaNum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

interface IssuedToken {
  readonly heads: readonly string[];
  readonly pattern: RegExp;
  readonly replacement: string;
  /** It may stand right behind a letter or a digit. */
  readonly anywhere?: true;
}

/** Stands behind the number of a Telegram bot, all others stand at the start. */
const BOT_HEAD = ':AA';
const JWT: IssuedToken = {
  heads: ['eyJ'],
  pattern: /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/y,
  replacement: '[REDACTED_JWT]',
};

const ISSUED_TOKENS: readonly IssuedToken[] = [
  { heads: ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_'], pattern: /gh[pousr]_[A-Za-z0-9]{36,}(?![A-Za-z0-9])/y, replacement: '[REDACTED_GITHUB_TOKEN]' },
  { heads: ['github_pat_'], pattern: /github_pat_[A-Za-z0-9_]{36,}(?![A-Za-z0-9_])/y, replacement: '[REDACTED_GITHUB_TOKEN]' },
  { heads: ['glpat-'], pattern: /glpat-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/y, replacement: '[REDACTED_GITLAB_TOKEN]' },
  { heads: ['xoxb-', 'xoxa-', 'xoxp-', 'xoxr-', 'xoxs-'], pattern: /xox[baprs]-[A-Za-z0-9-]{24,}(?![A-Za-z0-9-])/y, replacement: '[REDACTED_SLACK_TOKEN]' },
  { heads: ['xapp-'], pattern: /xapp-[A-Za-z0-9-]{24,}(?![A-Za-z0-9-])/y, replacement: '[REDACTED_SLACK_TOKEN]' },
  {
    heads: ['https://hooks.slack.com/services/'],
    pattern: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{8,}\/B[A-Z0-9]{8,}\/[A-Za-z0-9]{20,}(?![A-Za-z0-9])/y,
    replacement: '[REDACTED_SLACK_WEBHOOK]',
    anywhere: true,
  },
  { heads: ['AKIA', 'ASIA'], pattern: /A[KS]IA[A-Z0-9]{16}(?![A-Za-z0-9])/y, replacement: '[REDACTED_AWS_KEY]' },
  {
    heads: ['sk_live_', 'sk_test_', 'rk_live_', 'rk_test_'],
    pattern: /[sr]k_(?:live|test)_[A-Za-z0-9]{24,}(?![A-Za-z0-9])/y,
    replacement: '[REDACTED_STRIPE_KEY]',
  },
  { heads: [BOT_HEAD], pattern: /\d{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])/y, replacement: '[REDACTED_TELEGRAM_TOKEN]' },
  { heads: ['SG.'], pattern: /SG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{40,}(?![A-Za-z0-9_-])/y, replacement: '[REDACTED_SENDGRID_KEY]' },
  { heads: ['sk-'], pattern: /sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/y, replacement: '[REDACTED_API_KEY]' },
  { heads: ['key-'], pattern: /key-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/y, replacement: '[REDACTED_API_KEY]' },
  { heads: ['AIza'], pattern: /AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/y, replacement: '[REDACTED_API_KEY]' },
  {
    heads: ['-----BEGIN '],
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|[\s\S]*$)/y,
    replacement: '[REDACTED_PRIVATE_KEY]',
    anywhere: true,
  },
  JWT,
];

const TOKEN_BY_HEAD: ReadonlyMap<string, IssuedToken> = new Map(ISSUED_TOKENS.flatMap((token) => token.heads.map((head) => [head, token] as const)));
const HEAD_RE = new RegExp([...TOKEN_BY_HEAD.keys()].map((head) => head.replaceAll('.', '\\.')).join('|'), 'g');
const TOKEN_CHARS_RE = /[A-Za-z0-9_-]*/y;

/** Whether the start of such a token stands anywhere in a text, so that a closer look is worth it. */
export function mentionsIssuedToken(text: string): boolean {
  HEAD_RE.lastIndex = 0;
  return HEAD_RE.test(text);
}

/** Where the number in front of `:AA` starts, or -1 when it is not as long as a bot's. */
function botNumberStart(text: string, colon: number): number {
  let start = colon;
  while (colon - start <= 10 && isDigit(text.charCodeAt(start - 1))) start -= 1;
  return colon - start >= 8 && colon - start <= 10 ? start : -1;
}

/** Tokens with their issuer's prefix, private keys and JWTs. */
export function collectIssuedTokenSpans(text: string, outSpans: RedactionSpan[]): void {
  /** Up to where a kind of token was looked for already. Another kind may start inside and go on for longer. */
  let doneUntil: Map<IssuedToken, number> | undefined;
  HEAD_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HEAD_RE.exec(text)) !== null) {
    const token = TOKEN_BY_HEAD.get(match[0])!;
    const start = match[0] === BOT_HEAD ? botNumberStart(text, match.index) : match.index;
    if (start === -1 || (!token.anywhere && isAsciiAlphaNum(text.charCodeAt(start - 1)))) continue;
    if (doneUntil !== undefined && start < (doneUntil.get(token) ?? 0)) continue;
    token.pattern.lastIndex = start;
    let end: number;
    if (token.pattern.test(text)) {
      end = token.pattern.lastIndex;
      outSpans.push({ start, end, replacement: token.replacement, priority: 40 });
    } else if (token === JWT) {
      // What comes behind these characters is missing for every other start in them as well.
      TOKEN_CHARS_RE.lastIndex = start;
      TOKEN_CHARS_RE.test(text);
      end = TOKEN_CHARS_RE.lastIndex;
    } else {
      continue;
    }
    (doneUntil ??= new Map()).set(token, end);
  }
}

const URL_SCHEME_RE =
  /\b(?:https?|wss?|ftp|sftp|imap|imaps|smtp|smtps|postgres|postgresql|mysql|redis|rediss|mongodb(?:\+srv)?|amqps?|socks5h?|ldaps?|ssh|nats)$/i;
/** `mongodb+srv` and the character in front of it. */
const MAX_SCHEME_CHARS = 12;
const URL_PASSWORD_RE = /([^:@/\s]{0,128}):[^@/\s]+@/y;
const URL_USERINFO_RE = /([^:@/\s?#\\]{8,})@(?=[^@\s/?#\\])/y;

/** The password of `https://user:password@host`, and the token of `https://token@host` where `isSecretLogin` takes it for one. */
export function collectUrlLoginSpans(text: string, outSpans: RedactionSpan[], isSecretLogin: (scheme: string, login: string) => boolean): void {
  for (let at = text.indexOf('://'); at !== -1; at = text.indexOf('://', at + 3)) {
    const start = at + 3;
    URL_PASSWORD_RE.lastIndex = start;
    const password = URL_PASSWORD_RE.exec(text);
    URL_USERINFO_RE.lastIndex = start;
    const login = password ? null : URL_USERINFO_RE.exec(text);
    if (!password && !login) continue;
    const scheme = URL_SCHEME_RE.exec(text.slice(Math.max(0, at - MAX_SCHEME_CHARS), at))?.[0];
    if (scheme === undefined) continue;
    if (password) {
      outSpans.push({ start: start + password[1]!.length + 1, end: URL_PASSWORD_RE.lastIndex - 1, replacement: '[REDACTED]', priority: 20 });
    } else if (login && isSecretLogin(scheme, login[1]!)) {
      outSpans.push({ start, end: start + login[1]!.length, replacement: '[REDACTED]', priority: 20 });
    }
  }
}

const SECURITY_CODE_RE =
  /((cvv2?|cvc2?|csc|security[\s_-]?code|card[\s_-]?code)\b(?:\\?["'])?\s*[:=]\s*)(?:"\d{3,4}"|\\"\d{3,4}\\"|'\d{3,4}'|\\'\d{3,4}\\'|\d{3,4}(?!\d))/gi;
/** `cardCvv`, `mySecurityCode`: the name as it ends, and what stands in front of that. */
const CAMEL_CODE_RE = /^(?:C(?:vv|VV|vc|VC)2?|Csc|CSC|SecurityCode|CardCode)$/;
const CAMEL_WORDS_RE = /^(?:[a-z][a-z0-9]{0,24}|[A-Z][a-z][a-z0-9]{0,23})(?:[A-Z][a-z][a-z0-9]{0,15}){0,3}$/;
const MAX_CAMEL_CHARS = 76;
const MAX_NAME_CHARS = 49;

function isWordJoin(code: number): boolean {
  return code === 0x5f || code === 0x2d;
}

/** Where a name goes back to from `at`, or -1 when it is longer than `most`. */
function wordStart(text: string, at: number, most: number, joins: boolean): number {
  let start = at;
  while (isAsciiAlphaNum(text.charCodeAt(start - 1)) || (joins && isWordJoin(text.charCodeAt(start - 1)))) {
    if (at - start === most) return -1;
    start -= 1;
  }
  return start;
}

/** The digits behind `cvv:`, `card-security-code=`, `"cardCvv": ` and the like. */
export function collectSecurityCodeSpans(text: string, taken: readonly Interval[], outSpans: RedactionSpan[], lineBound: boolean): void {
  const lastEnd = { joined: 0, camel: 0 };
  SECURITY_CODE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SECURITY_CODE_RE.exec(text)) !== null) {
    const at = match.index;
    if (lineBound && match[1]!.includes('\n')) continue;
    let kind: keyof typeof lastEnd = 'joined';
    let nameStart = at;
    if (isWordJoin(text.charCodeAt(at - 1))) {
      nameStart = wordStart(text, at, MAX_NAME_CHARS, true);
    } else if (isAsciiAlphaNum(text.charCodeAt(at - 1))) {
      kind = 'camel';
      nameStart = CAMEL_CODE_RE.test(match[2]!) ? wordStart(text, at, MAX_CAMEL_CHARS, false) : -1;
      if (nameStart !== -1 && !CAMEL_WORDS_RE.test(text.slice(nameStart, at))) nameStart = -1;
    }
    if (nameStart === -1 || nameStart < lastEnd[kind]) continue;
    let keyStart = nameStart;
    if (keyStart > lastEnd[kind] && (text[keyStart - 1] === '"' || text[keyStart - 1] === "'")) {
      keyStart -= 1;
      if (keyStart > lastEnd[kind] && text[keyStart - 1] === '\\') keyStart -= 1;
    }
    const start = at + match[1]!.length;
    const end = SECURITY_CODE_RE.lastIndex;
    lastEnd[kind] = end;
    if (!overlapsMergedIntervals(keyStart, start, taken)) outSpans.push({ start, end, replacement: '[REDACTED_CVV]', priority: 70 });
  }
}
