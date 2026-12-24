import { endsSurroundingText } from './assignments.ts';
import {
  isPayloadBearingAnsiIntroducer,
  redactLocalText,
  redactPayloadBearingAnsiEscapes,
  scanAnsiEscapeAt,
  stripAnsiSequences,
  stripAnsiWithMap,
} from './index.ts';

const DEFAULT_MAX_HOLDBACK_CHARS = 4096;
const LOOKBEHIND_CHARS = 256;
const PEM_TAIL_CHARS = 96;
const MAX_PUSH_SLICE_CHARS = 16_384;
/** Fewer characters in common with the start of a known secret say nothing. */
const MIN_SECRET_START_CHARS = 8;

interface AcNode {
  readonly children: Map<number, number>;
  fail: number;
  readonly depth: number;
  exactLen: number;
  matchLen: number;
  maxDescendantLen: number;
}

/**
 * Aho-Corasick automaton over registered exact secrets (length >= 4) that finds
 * all exact matches and the longest active strict-prefix suffixes in O(|text|) time.
 */
class ExactSecretAutomaton {
  private readonly nodes: AcNode[];
  readonly maxSecretLen: number;

  constructor(secrets: readonly string[]) {
    const root: AcNode = {
      children: new Map<number, number>(),
      fail: 0,
      depth: 0,
      exactLen: 0,
      matchLen: 0,
      maxDescendantLen: 0,
    };
    const nodes: AcNode[] = [root];
    let maxLen = 0;

    for (const secret of secrets) {
      if (secret.length < 4) continue;
      if (secret.length > maxLen) maxLen = secret.length;
      let curr = 0;
      for (let i = 0; i < secret.length; i += 1) {
        const code = secret.charCodeAt(i);
        const node = nodes[curr]!;
        let next = node.children.get(code);
        if (next === undefined) {
          next = nodes.length;
          nodes.push({
            children: new Map<number, number>(),
            fail: 0,
            depth: i + 1,
            exactLen: 0,
            matchLen: 0,
            maxDescendantLen: 0,
          });
          node.children.set(code, next);
        }
        curr = next;
      }
      const terminal = nodes[curr]!;
      if (secret.length > terminal.exactLen) {
        terminal.exactLen = secret.length;
        terminal.matchLen = secret.length;
      }
    }

    // BFS to compute failure links and longest match ending at each node
    const order: number[] = [];
    const queue: number[] = [];
    for (const child of root.children.values()) {
      nodes[child]!.fail = 0;
      queue.push(child);
    }
    let head = 0;
    while (head < queue.length) {
      const u = queue[head]!;
      head += 1;
      order.push(u);
      const uNode = nodes[u]!;
      for (const [code, v] of uNode.children.entries()) {
        let f = uNode.fail;
        while (f > 0 && !nodes[f]!.children.has(code)) {
          f = nodes[f]!.fail;
        }
        const failTarget = nodes[f]!.children.get(code) ?? 0;
        const vNode = nodes[v]!;
        vNode.fail = failTarget;
        const failMatch = nodes[failTarget]!.matchLen;
        if (failMatch > vNode.matchLen) {
          vNode.matchLen = failMatch;
        }
        queue.push(v);
      }
    }

    // Bottom-up pass to compute maxDescendantLen (strictly longer secrets below each node)
    const parentOf = new Int32Array(nodes.length);
    parentOf[0] = -1;
    for (let u = 0; u < nodes.length; u += 1) {
      for (const child of nodes[u]!.children.values()) {
        parentOf[child] = u;
      }
    }
    for (let i = order.length - 1; i >= 0; i -= 1) {
      const u = order[i]!;
      const p = parentOf[u]!;
      if (p < 0) continue;
      const uNode = nodes[u]!;
      const pNode = nodes[p]!;
      const bestBelow = Math.max(uNode.exactLen, uNode.maxDescendantLen);
      if (bestBelow > pNode.maxDescendantLen) {
        pNode.maxDescendantLen = bestBelow;
      }
    }

    this.nodes = nodes;
    this.maxSecretLen = maxLen;
  }

  /**
   * Scan `text` for exact secret matches and compute the earliest index in `text`
   * that must be held back because it starts a strict prefix of a registered secret
   * (without splitting any already-complete maximal match).
   */
  analyze(
    text: string,
  ): {
    readonly holdStart: number;
    readonly matches: ReadonlyArray<{ readonly start: number; readonly end: number }>;
  } {
    if (this.maxSecretLen === 0 || text.length === 0) {
      return { holdStart: text.length, matches: [] };
    }
    const matches: Array<{ readonly start: number; readonly end: number }> = [];
    let state = 0;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      while (state > 0 && !this.nodes[state]!.children.has(code)) {
        state = this.nodes[state]!.fail;
      }
      state = this.nodes[state]!.children.get(code) ?? 0;
      const mLen = this.nodes[state]!.matchLen;
      if (mLen > 0) {
        matches.push({ start: i + 1 - mLen, end: i + 1 });
      }
    }

    let holdStart = text.length;
    let v = state;
    while (v > 0) {
      const node = this.nodes[v]!;
      if (node.maxDescendantLen > 0) {
        const prefixStart = text.length - node.depth;
        // Always hold back when a strict prefix of a registered secret is active at the tail,
        // even if a complete match of equal or greater length covers `prefixStart`: a complete
        // match ending at `<= text.length` never covers the unreceived suffix of the overlapping secret.
        let earliestCoveringStart = prefixStart;
        for (let i = matches.length - 1; i >= 0; i -= 1) {
          const m = matches[i]!;
          if (m.end <= prefixStart) break;
          if (m.start <= prefixStart && prefixStart < m.end) {
            if (m.start < earliestCoveringStart) earliestCoveringStart = m.start;
          }
        }
        if (earliestCoveringStart < holdStart) {
          holdStart = earliestCoveringStart;
        }
      }
      v = node.fail;
    }

    return { holdStart, matches };
  }
}

const WORD_BOUNDARY_ISSUER_PREFIXES: readonly string[] = [
  'ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_',
  'github_pat_',
  'glpat-',
  'xoxb-', 'xoxa-', 'xoxp-', 'xoxr-', 'xoxs-', 'xapp-',
  'AKIA', 'ASIA',
  'sk_live_', 'sk_test_', 'rk_live_', 'rk_test_',
  'SG.',
  'sk-',
  'key-',
  'AIza',
  'eyJ',
];

const ANY_BOUNDARY_ISSUER_PREFIXES: readonly string[] = [
  'https://hooks.slack.com/services/',
  '-----BEGIN ',
];

function buildPartialPrefixIndex(prefixes: readonly string[]): {
  readonly set: ReadonlySet<string>;
  readonly maxLen: number;
  readonly lastChars: ReadonlySet<number>;
} {
  const set = new Set<string>();
  const lastChars = new Set<number>();
  let maxLen = 0;
  for (const prefix of prefixes) {
    for (let len = 1; len < prefix.length; len += 1) {
      const sub = prefix.slice(0, len);
      set.add(sub);
      lastChars.add(sub.charCodeAt(sub.length - 1));
      if (len > maxLen) maxLen = len;
    }
  }
  return { set, maxLen, lastChars };
}

const WORD_PARTIAL_PREFIXES = buildPartialPrefixIndex(WORD_BOUNDARY_ISSUER_PREFIXES);
const ANY_PARTIAL_PREFIXES = buildPartialPrefixIndex(ANY_BOUNDARY_ISSUER_PREFIXES);

const ACTIVE_WORD_ISSUER_RE =
  /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]*|github_pat_[A-Za-z0-9_]*|glpat-[A-Za-z0-9_-]*|xox[baprs]-[A-Za-z0-9-]*|xapp-[A-Za-z0-9-]*|(?:AKIA|ASIA)[A-Z0-9]{0,16}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]*|SG\.[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*)?|sk-[A-Za-z0-9_-]*|key-[A-Za-z0-9_-]*|AIza[0-9A-Za-z_-]{0,35}|eyJ[A-Za-z0-9_-]*(?:\.(?:e(?:y(?:J[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*)?)?)?)?)?)$/;

const ACTIVE_SLACK_WEBHOOK_RE = /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]*$/;
const ACTIVE_PEM_HEADER_RE = /-----BEGIN [A-Z0-9 ]{0,64}-{0,4}$/;
const PEM_BEGIN_GLOBAL_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;

const ACTIVE_TELEGRAM_TOKEN_RE = /(?<![A-Za-z0-9])\d{8,10}(:(?:A(?:A[A-Za-z0-9_-]{0,33})?)?)$/;
const LOOKBEHIND_TELEGRAM_ID_RE = /(?:^|[^A-Za-z0-9])\d{8,10}$/;
const LEADING_TELEGRAM_SECRET_RE = /^:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])/;

const ACTIVE_URL_PASSWORD_RE =
  /\b(?:https?|wss?|ftp|sftp|imap|imaps|smtp|smtps|postgres|postgresql|mysql|redis|rediss|mongodb(?:\+srv)?|amqps?|socks5h?|ldaps?|ssh|nats):\/\/[^:@/\s]{0,128}:([^@/\s]+)$/i;

const ACTIVE_URL_SINGLE_USERINFO_RE =
  /\b(?:https?|wss?|ftp|sftp|imap|imaps|smtp|smtps|postgres|postgresql|mysql|redis|rediss|mongodb(?:\+srv)?|amqps?|socks5h?|ldaps?|ssh|nats):\/\/([^:@/\s?#\\]+@?)$/i;

/** `example.com` or `localhost`. */
const PLAIN_HOST_RE = /^(?:localhost|[a-z0-9-]+(?:\.[a-z0-9-]+)+)$/i;

const COMPLETE_URL_SINGLE_USERINFO_RE =
  /\b(?:https?|wss?|ftp|sftp|imap|imaps|smtp|smtps|postgres|postgresql|mysql|redis|rediss|mongodb(?:\+srv)?|amqps?|socks5h?|ldaps?|ssh|nats):\/\/([^:@/\s?#\\]{8,})@(?=[^@\s/?#\\])/i;

const ACTIVE_OVERFLOW_JWT_RE =
  /(?<![A-Za-z0-9])(eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*)?|eyJ[A-Za-z0-9_-]{64,}(?:\.(?:e(?:y(?:J[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*)?)?)?)?)?)$/;

const ACTIVE_OVERFLOW_SENDGRID_RE =
  /(?<![A-Za-z0-9])(SG\.[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]*)?)$/;

const ACTIVE_BEARER_VALUE_RE = /\bBearer\s+([A-Za-z0-9._~+/:=-]+)$/i;
const ACTIVE_BEARER_SPACE_TAIL_RE = /\bBearer(\s+)$/i;
const ACTIVE_BASIC_VALUE_RE = /\bBasic\s+([A-Za-z0-9+/=]+)$/i;
const ACTIVE_BASIC_SPACE_TAIL_RE = /\bBasic(\s+)$/i;

// Strictly linear O(N) on the last line: `[ \t]*:[ \t]*` followed by a mandatory non-space/tab char
// removes the triple-overlapping quantifier ReDoS while matching the exact same header lines.
const ACTIVE_AUTH_COOKIE_LINE_RE =
  /\b((?:(?:proxy-)?authorization|(?:set-)?cookie)[ \t]*:[ \t]*)([^\r\n \t][^\r\n]*)$/i;
const ACTIVE_AUTH_COOKIE_SPACE_TAIL_RE =
  /\b((?:proxy-)?authorization|(?:set-)?cookie)[ \t]*:([ \t]*)$/i;

const ASSIGN_KEY_SRC =
  '(?:\\\\?["\'])?(?:[A-Za-z0-9_-]{0,48}[_-])?(?:api[_-]?key|password|passwd|passphrase|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|secret[_-]?key|signing[_-]?key|(?:set[_-])?cookie|(?:proxy[_-])?authorization|credentials?|secret|token)\\b(?:\\\\?["\'])?';
const ASSIGN_PREFIX_DELIM_SRC = `${ASSIGN_KEY_SRC}\\s*[!?]?[:=]{1,3}[>~]?`;
const ASSIGN_PREFIX_SRC = `${ASSIGN_PREFIX_DELIM_SRC}\\s*`;
const QUOTED_NAME_RE = /["']\s*[:=][:=>~\s]*$/;

const ACTIVE_ASSIGN_DQUOTE_RE = new RegExp(`${ASSIGN_PREFIX_SRC}("(?:\\\\[\\s\\S]|[^"\\\\])*\\\\?)$`, 'i');
const ACTIVE_ASSIGN_SQUOTE_RE = new RegExp(`${ASSIGN_PREFIX_SRC}('(?:\\\\[\\s\\S]|[^'\\\\])*\\\\?)$`, 'i');
const ACTIVE_ASSIGN_TEMPLATE_RE = new RegExp(`${ASSIGN_PREFIX_SRC}(\`(?:\\\\[\\s\\S]|[^\`\\\\\\n])*\\\\?)$`, 'i');
const ACTIVE_ASSIGN_UNQUOTED_RE = new RegExp(`${ASSIGN_PREFIX_SRC}([^\\s,;}\\]"'][^\\s,;}\\]]*)$`, 'i');
const ACTIVE_ASSIGN_SPACE_TAIL_RE = new RegExp(`${ASSIGN_PREFIX_DELIM_SRC}(\\s*)$`, 'i');
const ACTIVE_ASSIGN_PRE_DELIM_SPACE_TAIL_RE = new RegExp(`(${ASSIGN_KEY_SRC})(\\s{64,})$`, 'i');
const QUOTED_ASSIGN_OPEN_RE = new RegExp(`${ASSIGN_PREFIX_SRC}(["'])`, 'gi');
const ESCAPED_QUOTED_ASSIGN_OPEN_RE = new RegExp(`${ASSIGN_PREFIX_SRC}(\\\\["'])`, 'gi');

const CVV_DELIM_KEY_SRC =
  '(?:\\\\?["\'])?(?<![A-Za-z0-9_-])(?:[A-Za-z0-9_-]{0,48}[_-])?(?:cvv2?|cvc2?|csc|security[\\s_-]?code|card[\\s_-]?code)\\b(?:\\\\?["\'])?';
const CVV_CAMEL_KEY_SRC =
  '(?:\\\\?["\'])?(?<![A-Za-z0-9])(?:[a-z][a-z0-9]{0,24}|[A-Z][a-z][a-z0-9]{0,23})(?:[A-Z][a-z][a-z0-9]{0,15}){0,3}(?:Cvv2?|CVV2?|Cvc2?|CVC2?|Csc|CSC|SecurityCode|CardCode)\\b(?:\\\\?["\'])?';
const CVV_DELIM_PREFIX_DELIM_SRC = `${CVV_DELIM_KEY_SRC}\\s*[:=]`;
const CVV_CAMEL_PREFIX_DELIM_SRC = `${CVV_CAMEL_KEY_SRC}\\s*[:=]`;

const ACTIVE_CVV_DELIM_RE = new RegExp(`${CVV_DELIM_PREFIX_DELIM_SRC}\\s*(\\\\"\\d{0,4}\\\\?|\\\\'\\d{0,4}\\\\?|\\\\|"\\d{0,4}|'\\d{0,4}|\\d{1,4})$`, 'i');
const ACTIVE_CVV_CAMEL_RE = new RegExp(`${CVV_CAMEL_PREFIX_DELIM_SRC}\\s*(\\\\"\\d{0,4}\\\\?|\\\\'\\d{0,4}\\\\?|\\\\|"\\d{0,4}|'\\d{0,4}|\\d{1,4})$`);
const ACTIVE_CVV_DELIM_SPACE_TAIL_RE = new RegExp(`${CVV_DELIM_PREFIX_DELIM_SRC}(\\s*)$`, 'i');
const ACTIVE_CVV_CAMEL_SPACE_TAIL_RE = new RegExp(`${CVV_CAMEL_PREFIX_DELIM_SRC}(\\s*)$`);
const ACTIVE_CVV_DELIM_PRE_DELIM_SPACE_TAIL_RE = new RegExp(`${CVV_DELIM_KEY_SRC}(\\s{64,})$`, 'i');
const ACTIVE_CVV_CAMEL_PRE_DELIM_SPACE_TAIL_RE = new RegExp(`${CVV_CAMEL_KEY_SRC}(\\s{64,})$`);

function isAsciiDigitCode(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isCardSeparatorChar(ch: string): boolean {
  return ch === '-' || /\s/.test(ch);
}

/**
 * Scan backwards from the end of `context` across any trailing digit-and-separator run
 * (`[\s-]{1,3}` between digit segments, matching `PAYMENT_CARD_RUN_RE`), and return the
 * earliest segment start index whose suffix has 1..19 digits satisfying `couldBePaymentCardPrefix`.
 */
function findPaymentCardTailHoldStart(context: string): number | null {
  let pos = context.length;
  let trailingSeps = 0;
  while (pos > 0 && isCardSeparatorChar(context[pos - 1]!)) {
    trailingSeps += 1;
    if (trailingSeps > 3) return null;
    pos -= 1;
  }
  if (pos === 0 || !isAsciiDigitCode(context.charCodeAt(pos - 1))) return null;

  let suffixDigits = '';
  let earliestStart: number | null = null;
  while (pos > 0) {
    const segEnd = pos;
    while (pos > 0 && isAsciiDigitCode(context.charCodeAt(pos - 1))) {
      pos -= 1;
    }
    const segLen = segEnd - pos;
    if (segLen === 0) break;
    if (suffixDigits.length + segLen > 19) break;
    suffixDigits = context.slice(pos, segEnd) + suffixDigits;
    if (couldBePaymentCardPrefix(suffixDigits)) {
      earliestStart = pos;
    }
    const sepEnd = pos;
    let sepCount = 0;
    while (pos > 0 && isCardSeparatorChar(context[pos - 1]!)) {
      sepCount += 1;
      pos -= 1;
      if (sepCount > 3) break;
    }
    if (sepCount === 0 || sepCount > 3 || pos === 0 || pos >= sepEnd || !isAsciiDigitCode(context.charCodeAt(pos - 1))) {
      break;
    }
  }
  return earliestStart;
}

/** False when the quote at `valStart` only ends the text the name stands in (`'Password: '`). */
function opensValue(context: string, matchStart: number, valStart: number, quote: string): boolean {
  // What comes after the quote decides it, so at the very end it counts as open.
  if (valStart + quote.length >= context.length || QUOTED_NAME_RE.test(context.slice(matchStart, valStart))) return true;
  const nameStart = matchStart + /^(?:\\?["'])?/.exec(context.slice(matchStart, matchStart + 2))![0].length;
  return !endsSurroundingText(context, nameStart, valStart, quote);
}

/** The quoted value still open at the end of `context`. */
function findActiveQuotedAssign(re: RegExp, context: string): { readonly matchStart: number; readonly value: string } | null {
  const match = re.exec(context);
  if (!match) return null;
  const value = match[1]!;
  return opensValue(context, match.index, context.length - value.length, value[0]!) ? { matchStart: match.index, value } : null;
}

/**
 * Linear O(N) detector for an unclosed backslash-escaped quoted credential assignment
 * (`\"password\":\"...` or `\'password\':\'...`) extending to the end of `context`.
 */
function findActiveEscapedQuotedAssign(
  context: string,
): {
  readonly matchStart: number;
  readonly valStart: number;
  readonly quote: '"' | "'";
  readonly trailingBackslashes: number;
} | null {
  ESCAPED_QUOTED_ASSIGN_OPEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ESCAPED_QUOTED_ASSIGN_OPEN_RE.exec(context)) !== null) {
    const matchStart = match.index;
    const valStart = matchStart + match[0].length - 2;
    const escQuote = match[1]![1] as '"' | "'";
    if (!opensValue(context, matchStart, valStart, match[1]!)) continue;
    let i = valStart + 2;
    let backslashes = 0;
    let closed = false;
    while (i < context.length) {
      const ch = context[i]!;
      if (ch === '\\') {
        backslashes += 1;
        i += 1;
        continue;
      }
      if (ch === escQuote) {
        const k = backslashes;
        backslashes = 0;
        if ((k & 1) === 0 || (k & 3) === 1) {
          closed = true;
          ESCAPED_QUOTED_ASSIGN_OPEN_RE.lastIndex = i + 1;
          break;
        }
        i += 1;
        continue;
      }
      backslashes = 0;
      i += 1;
    }
    if (!closed) {
      return { matchStart, valStart, quote: escQuote, trailingBackslashes: backslashes };
    }
  }
  return null;
}

/**
 * Returns true iff `targetIdxInCtx` lies strictly inside a (closed or unclosed)
 * quoted or backslash-escaped quoted credential assignment in `context`, so embedded
 * `Cookie:`/`Authorization:` lines or PEM headers inside a multiline quoted secret
 * do not prematurely terminate or fragment the surrounding quoted credential redaction.
 */
function isInsideQuotedCredentialAssignment(context: string, targetIdxInCtx: number): boolean {
  if (targetIdxInCtx <= 0) return false;
  QUOTED_ASSIGN_OPEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = QUOTED_ASSIGN_OPEN_RE.exec(context)) !== null) {
    const openQuoteIdx = match.index + match[0].length - 1;
    if (openQuoteIdx >= targetIdxInCtx) break;
    const quote = match[1]!;
    if (!opensValue(context, match.index, openQuoteIdx, quote)) continue;
    let i = openQuoteIdx + 1;
    let closed = false;
    while (i < context.length) {
      const ch = context[i]!;
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) {
        closed = true;
        if (i >= targetIdxInCtx) return true;
        QUOTED_ASSIGN_OPEN_RE.lastIndex = i + 1;
        break;
      }
      i += 1;
    }
    if (!closed) return true;
  }
  ESCAPED_QUOTED_ASSIGN_OPEN_RE.lastIndex = 0;
  while ((match = ESCAPED_QUOTED_ASSIGN_OPEN_RE.exec(context)) !== null) {
    const openQuoteIdx = match.index + match[0].length - 2;
    if (openQuoteIdx >= targetIdxInCtx) break;
    const escQuote = match[1]![1] as '"' | "'";
    if (!opensValue(context, match.index, openQuoteIdx, match[1]!)) continue;
    let i = openQuoteIdx + 2;
    let backslashes = 0;
    let closed = false;
    while (i < context.length) {
      const ch = context[i]!;
      if (ch === '\\') {
        backslashes += 1;
        i += 1;
        continue;
      }
      if (ch === escQuote) {
        const k = backslashes;
        backslashes = 0;
        if ((k & 1) === 0 || (k & 3) === 1) {
          closed = true;
          if (i >= targetIdxInCtx) return true;
          ESCAPED_QUOTED_ASSIGN_OPEN_RE.lastIndex = i + 1;
          break;
        }
        i += 1;
        continue;
      }
      backslashes = 0;
      i += 1;
    }
    if (!closed) return true;
  }
  return false;
}

function sliceLastLine(text: string): { readonly line: string; readonly offset: number } {
  const lastLf = text.lastIndexOf('\n');
  const lastCr = text.lastIndexOf('\r');
  const offset = Math.max(lastLf, lastCr) + 1;
  return { line: offset === 0 ? text : text.slice(offset), offset };
}

function isAlphaNum(code: number): boolean {
  return (
    (code >= 48 && code <= 57) // 0-9
    || (code >= 65 && code <= 90) // A-Z
    || (code >= 97 && code <= 122) // a-z
  );
}

function hasOddTrailingBackslashes(text: string): boolean {
  let count = 0;
  for (let i = text.length - 1; i >= 0 && text.charCodeAt(i) === 92; i -= 1) {
    count += 1;
  }
  return (count & 1) === 1;
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) {
    i += 1;
  }
  return i;
}

/**
 * Returns true iff `digits` could be a valid prefix of a payment card matching
 * `matchesPaymentCardIin` in `@goodvibes/redaction`.
 */
function couldBePaymentCardPrefix(digits: string): boolean {
  const len = digits.length;
  if (len === 0 || len > 19) return false;
  const d0 = digits[0]!;
  if (d0 === '4') return true;
  if (d0 === '5') {
    if (len === 1) return true;
    const p2 = Number.parseInt(digits.slice(0, 2), 10);
    return p2 >= 51 && p2 <= 55 && len <= 16;
  }
  if (d0 === '2') {
    if (len === 1) return true;
    if (len === 2) {
      const p2 = Number.parseInt(digits, 10);
      return p2 >= 22 && p2 <= 27;
    }
    if (len === 3) {
      const p3 = Number.parseInt(digits, 10);
      return p3 >= 222 && p3 <= 272;
    }
    const p4 = Number.parseInt(digits.slice(0, 4), 10);
    return p4 >= 2221 && p4 <= 2720 && len <= 16;
  }
  if (d0 === '3') {
    if (len === 1) return true;
    const p2 = digits.slice(0, 2);
    if (p2 === '34' || p2 === '37') return len <= 15;
    if (p2 === '36' || p2 === '38') return len <= 16;
    if (p2 === '30') {
      if (len === 2) return true;
      const p3 = Number.parseInt(digits.slice(0, 3), 10);
      return p3 >= 300 && p3 <= 305 && len <= 16;
    }
    if (p2 === '35') {
      if (len === 2) return true;
      if (len === 3) {
        const p3 = Number.parseInt(digits, 10);
        return p3 >= 352 && p3 <= 358;
      }
      const p4 = Number.parseInt(digits.slice(0, 4), 10);
      return p4 >= 3528 && p4 <= 3589;
    }
    return false;
  }
  if (d0 === '6') {
    if (len === 1) return true;
    const p2 = digits.slice(0, 2);
    if (p2 === '62' || p2 === '65') return true;
    if (p2 === '64') {
      if (len === 2) return true;
      const d2 = digits[2]!;
      return d2 >= '4' && d2 <= '9';
    }
    if (p2 === '60') {
      if (len === 2) return true;
      if (len === 3) return digits === '601';
      return digits.startsWith('6011');
    }
    return false;
  }
  return false;
}

type SwallowMode =
  | { readonly kind: 'line' }
  | { readonly kind: 'char_class'; readonly test: (ch: string) => boolean }
  | { readonly kind: 'quoted'; readonly quote: '"' | "'" | '`'; escaped: boolean }
  | { readonly kind: 'escaped_quoted'; readonly quote: '"' | "'"; backslashes: number }
  | { readonly kind: 'unquoted_assign' }
  | { readonly kind: 'await_ws_value'; readonly syntheticPrefix: string; readonly horizontalOnly: boolean };

export interface StreamingSecretScrubberOptions {
  /** Static list of registered secret values to scrub across chunk boundaries. */
  readonly secretValues?: readonly string[] | undefined;
  /** Dynamic provider for registered secret values (queried lazily on push/flush). */
  readonly getSecretValues?: (() => readonly string[]) | undefined;
  /**
   * Maximum characters held back for pattern-based secrets before switching to
   * O(1)-memory streaming redaction. Defaults to 4096.
   */
  readonly maxHoldbackChars?: number | undefined;
}

/**
 * Stateful cross-chunk secret scrubber for live delta streams.
 *
 * Combines an Aho-Corasick exact-secret prefix matcher with bounded pattern
 * holdback and O(1)-memory streaming states (PEM blocks, auth/cookie headers,
 * oversized tokens/assignments) so zero raw secret characters ever leak across
 * arbitrary chunk boundaries while normal prose streams with minimal latency.
 */
export class StreamingSecretScrubber {
  private readonly staticSecrets: readonly string[];
  private readonly getSecretValues?: (() => readonly string[]) | undefined;
  private readonly maxHoldbackChars: number;

  private cachedSecretsRef: readonly string[] | null = null;
  private cachedSecretsSnapshot: readonly string[] = [];
  private automaton: ExactSecretAutomaton = new ExactSecretAutomaton([]);

  private pending = '';
  private lookbehind = '';
  private inPemPrivateKey = false;
  private pemTail = '';
  private swallowMode: SwallowMode | null = null;
  private swallowAnsiCarry = '';
  private redactedAny = false;

  /** True if this scrubber has redacted at least one secret during its lifetime. */
  get hasRedacted(): boolean {
    return this.redactedAny;
  }

  constructor(options: StreamingSecretScrubberOptions = {}) {
    this.staticSecrets = options.secretValues ? [...options.secretValues] : [];
    this.getSecretValues = options.getSecretValues;
    this.maxHoldbackChars = Math.max(64, Math.floor(options.maxHoldbackChars ?? DEFAULT_MAX_HOLDBACK_CHARS));
    this.refreshSecrets();
  }

  /** Push the next streamed text chunk and return only the immediately safe, redacted prefix. */
  push(chunk: string): string {
    if (chunk.length === 0) return '';
    const secrets = this.refreshSecrets();
    if (chunk.length <= MAX_PUSH_SLICE_CHARS) {
      return this.pushSlice(chunk, secrets);
    }
    let out = '';
    for (let offset = 0; offset < chunk.length; offset += MAX_PUSH_SLICE_CHARS) {
      out += this.pushSlice(chunk.slice(offset, offset + MAX_PUSH_SLICE_CHARS), secrets);
    }
    return out;
  }

  private pushSlice(chunk: string, secrets: readonly string[]): string {
    let out = '';
    let remaining = chunk;

    // 1. Drain any active O(1)-memory streaming swallow state first
    while (remaining.length > 0 && (this.inPemPrivateKey || this.swallowMode !== null)) {
      if (this.inPemPrivateKey) {
        const res = this.consumePemChunk(remaining);
        remaining = res.after;
        continue;
      }
      if (this.swallowMode !== null) {
        const res = this.consumeSwallowChunk(remaining, secrets);
        out += res.emitted;
        remaining = res.after;
      }
    }

    if (remaining.length === 0) return out;
    this.pending += remaining;

    // 2. Process pending buffer; loop handles multiple PEM/header transitions inside one chunk
    while (this.pending.length > 0) {
      const hasAnsi = this.pending.includes('\x1b') || this.lookbehind.includes('\x1b');
      const pendingAnsi = hasAnsi ? stripAnsiWithMap(this.pending) : null;
      const scanPending = pendingAnsi ? pendingAnsi.stripped : this.pending;
      const scanLookbehind = hasAnsi ? stripAnsiSequences(this.lookbehind) : this.lookbehind;
      const mapStrippedToRaw = (idx: number): number => (
        pendingAnsi ? (pendingAnsi.strippedToRaw[idx] ?? this.pending.length) : idx
      );

      // 2a. Check for an early complete PEM private key header so arbitrarily large PEM keys use O(1) memory,
      // skipping any PEM header embedded inside a multiline quoted credential assignment.
      const scanContext = scanLookbehind + scanPending;
      let standalonePemMatch: RegExpExecArray | null = null;
      PEM_BEGIN_GLOBAL_RE.lastIndex = 0;
      let pemCandidate: RegExpExecArray | null;
      while ((pemCandidate = PEM_BEGIN_GLOBAL_RE.exec(scanPending)) !== null) {
        if (!isInsideQuotedCredentialAssignment(scanContext, scanLookbehind.length + pemCandidate.index)) {
          standalonePemMatch = pemCandidate;
          break;
        }
      }
      if (standalonePemMatch) {
        const pemIdx = standalonePemMatch.index;
        const pemHdrLen = standalonePemMatch[0].length;
        // Ensure no exact registered secret spans across `pemIdx`
        const { matches: exactMatches } = this.automaton.analyze(scanPending);
        const spansPem = exactMatches.some((m) => m.start < pemIdx && m.end > pemIdx);
        if (!spansPem) {
          const rawPemIdx = mapStrippedToRaw(pemIdx);
          const rawPemEnd = mapStrippedToRaw(pemIdx + pemHdrLen);
          if (rawPemIdx > 0) {
            out += this.redactAndAdvanceLookbehind(this.pending.slice(0, rawPemIdx), secrets);
          }
          this.redactedAny = true;
          out += '[REDACTED_PRIVATE_KEY]';
          this.appendLookbehind('[REDACTED_PRIVATE_KEY]');
          const afterHeader = this.pending.slice(rawPemEnd);
          this.pending = '';
          this.inPemPrivateKey = true;
          this.pemTail = '';
          const pemRes = this.consumePemChunk(afterHeader);
          if (this.inPemPrivateKey) {
            break;
          }
          if (pemRes.after.length > 0) {
            this.pending = pemRes.after;
            continue;
          }
          break;
        }
      }

      // 2b. An Auth/Cookie header line is held back until it ends: only then is it known whether it holds a value or
      // a reference (`Authorization: req.headers.authorization`). A very long one is hidden without waiting.
      if (this.pending.length > Math.max(this.maxHoldbackChars, this.automaton.maxSecretLen)) {
        const authHeaderResult = this.tryEnterLineHeaderSwallow(secrets, scanLookbehind, scanPending, mapStrippedToRaw);
        if (authHeaderResult !== null) {
          out += authHeaderResult;
          break;
        }
      }

      // 2c. Compute exact-secret holdback + pattern holdback on ANSI-stripped view
      const { holdStart: exactHoldStart, matches: exactMatches } = this.automaton.analyze(scanPending);
      const patternHoldStart = this.computePatternHoldStart(scanPending, scanLookbehind);
      let strippedHoldStart = Math.min(exactHoldStart, patternHoldStart);

      // Never slice strictly inside a complete exact secret match or right after `@` of a
      // single-token URL userinfo (`scheme://<token>@` before the positive-lookahead host char).
      let adjusted = true;
      while (adjusted && strippedHoldStart > 0) {
        adjusted = false;
        const cutPrefix = scanLookbehind + scanPending.slice(0, strippedHoldStart);
        const urlSingleCut = ACTIVE_URL_SINGLE_USERINFO_RE.exec(cutPrefix);
        if (urlSingleCut && urlSingleCut[1] && urlSingleCut[1].endsWith('@')) {
          const valStartInCtx = cutPrefix.length - urlSingleCut[1].length;
          const holdCtxIdx = valStartInCtx - urlSingleCut.index > LOOKBEHIND_CHARS - 16
            ? urlSingleCut.index
            : valStartInCtx;
          const targetHold = holdCtxIdx > scanLookbehind.length ? holdCtxIdx - scanLookbehind.length : 0;
          if (targetHold < strippedHoldStart) {
            strippedHoldStart = targetHold;
            adjusted = true;
          }
        }
        for (const m of exactMatches) {
          if (m.start < strippedHoldStart && strippedHoldStart < m.end) {
            strippedHoldStart = m.start;
            adjusted = true;
          }
        }
      }

      const rawHoldStart = pendingAnsi
        ? Math.min(pendingAnsi.trailingIncompleteAnsiStart, mapStrippedToRaw(strippedHoldStart))
        : strippedHoldStart;

      if (rawHoldStart > 0) {
        const safePrefix = this.pending.slice(0, rawHoldStart);
        out += this.redactAndAdvanceLookbehind(safePrefix, secrets);
        this.pending = this.pending.slice(rawHoldStart);
      }

      // 2d. Enforce bounded holdback so oversized pattern secrets switch to O(1)-memory swallow mode
      const effectiveLimit = Math.max(this.maxHoldbackChars, this.automaton.maxSecretLen);
      if (this.pending.length > effectiveLimit) {
        const overflowOut = this.handleHoldbackOverflow(secrets, effectiveLimit);
        out += overflowOut;
        if (this.swallowMode !== null || this.pending.length <= effectiveLimit) {
          break;
        }
      } else {
        break;
      }
    }

    return out;
  }

  /** Flush and redact any remaining buffered tail at turn completion, cancellation, or error. */
  flush(): string {
    if (this.inPemPrivateKey) {
      this.inPemPrivateKey = false;
      this.pemTail = '';
      this.pending = '';
      return '';
    }
    if (this.swallowMode !== null) {
      this.swallowMode = null;
      this.swallowAnsiCarry = '';
      this.pending = '';
      return '';
    }
    if (this.pending.length === 0) return '';
    const secrets = this.refreshSecrets();
    const tail = this.pending;
    this.pending = '';
    return this.redactAndAdvanceLookbehind(tail, secrets);
  }

  /**
   * Hand over the held-back text because something else comes next, and go on from there. Held-back text that
   * looks like the start of a secret stays, so its other half cannot follow it in the clear.
   */
  release(): string {
    if (this.pending.length === 0 || this.inPemPrivateKey || this.swallowMode !== null) return '';
    this.refreshSecrets();
    const isAnsi = this.pending.includes('\x1b') || this.lookbehind.includes('\x1b');
    const stripped = isAnsi ? stripAnsiWithMap(this.pending) : null;
    if (stripped && stripped.trailingIncompleteAnsiStart < this.pending.length) return '';
    const pending = stripped ? stripped.stripped : this.pending;
    const holdStart = Math.min(
      this.automaton.analyze(pending).holdStart,
      this.computePatternHoldStart(pending, isAnsi ? stripAnsiSequences(this.lookbehind) : this.lookbehind, true),
    );
    return pending.length - holdStart >= MIN_SECRET_START_CHARS ? '' : this.flush();
  }

  private refreshSecrets(): readonly string[] {
    const raw = this.getSecretValues ? this.getSecretValues() : this.staticSecrets;
    if (raw === this.cachedSecretsRef && this.sameSecretElements(raw, this.cachedSecretsSnapshot)) {
      return this.cachedSecretsSnapshot;
    }
    if (this.sameSecretElements(raw, this.cachedSecretsSnapshot) && this.cachedSecretsRef !== null) {
      this.cachedSecretsRef = raw;
      return this.cachedSecretsSnapshot;
    }
    const filtered = raw.filter((s) => s.length >= 4);
    this.cachedSecretsRef = raw;
    this.cachedSecretsSnapshot = filtered;
    this.automaton = new ExactSecretAutomaton(filtered);
    return filtered;
  }

  private sameSecretElements(a: readonly string[], b: readonly string[]): boolean {
    let aIdx = 0;
    let bIdx = 0;
    while (aIdx < a.length) {
      const s = a[aIdx]!;
      aIdx += 1;
      if (s.length < 4) continue;
      if (bIdx >= b.length || b[bIdx] !== s) return false;
      bIdx += 1;
    }
    return bIdx === b.length;
  }

  private appendLookbehind(rawOrMarker: string): void {
    if (rawOrMarker.length === 0) return;
    // Bound lookbehind strictly by visible (ANSI-stripped) unredacted characters so repeated ANSI
    // escape sequences or short exact-secret redactions overlapping keywords/schemes/headers
    // (`"pass"`, `"http"`, `"Bear"`, `"Auth"`, `"Cook"`) can never blind cross-chunk patterns.
    const visible = rawOrMarker.includes('\x1b') ? stripAnsiSequences(rawOrMarker) : rawOrMarker;
    if (visible.length === 0) return;
    if (visible.length >= LOOKBEHIND_CHARS) {
      this.lookbehind = visible.slice(-LOOKBEHIND_CHARS);
    } else {
      const combined = this.lookbehind + visible;
      this.lookbehind = combined.length > LOOKBEHIND_CHARS ? combined.slice(-LOOKBEHIND_CHARS) : combined;
    }
  }

  private redactAndAdvanceLookbehind(chunk: string, secrets: readonly string[]): string {
    if (chunk.length === 0) return '';
    if (this.lookbehind.length === 0) {
      const redacted = redactLocalText(chunk, secrets);
      if (redacted !== chunk) this.redactedAny = true;
      this.appendLookbehind(chunk);
      return redacted;
    }
    let effectiveChunk = chunk;
    if (LOOKBEHIND_TELEGRAM_ID_RE.test(this.lookbehind) && LEADING_TELEGRAM_SECRET_RE.test(effectiveChunk)) {
      effectiveChunk = effectiveChunk.replace(LEADING_TELEGRAM_SECRET_RE, ':[REDACTED_TELEGRAM_TOKEN]');
      this.redactedAny = true;
    }
    const redactedLookbehind = redactLocalText(this.lookbehind, secrets);
    // If `lookbehind` alone triggers redaction (e.g. an exact secret overlapping a keyword),
    // avoid letting that lookbehind redaction strip benign ANSI escapes from an otherwise clean `effectiveChunk`.
    if (
      effectiveChunk.includes('\x1b')
      && !this.lookbehind.includes('\x1b')
      && redactedLookbehind !== this.lookbehind
    ) {
      const strippedChunk = stripAnsiSequences(effectiveChunk);
      const redactedStrippedCombined = redactLocalText(this.lookbehind + strippedChunk, secrets);
      if (redactedStrippedCombined === redactedLookbehind + strippedChunk) {
        let emitted = redactPayloadBearingAnsiEscapes(effectiveChunk, (payload) => redactLocalText(payload, secrets));
        if (secrets.some((s) => s.length >= 4 && s.includes('\x1b'))) {
          emitted = redactLocalText(emitted, secrets);
        }
        if (emitted !== chunk) this.redactedAny = true;
        this.appendLookbehind(effectiveChunk);
        return emitted;
      }
    }
    const combined = this.lookbehind + effectiveChunk;
    const redactedCombined = redactLocalText(combined, secrets);
    let emitted: string;
    if (redactedCombined.startsWith(redactedLookbehind)) {
      emitted = redactedCombined.slice(redactedLookbehind.length);
      if (emitted !== chunk) this.redactedAny = true;
    } else if (this.lookbehind.includes('\x1b')) {
      // When ANSI sequences were stripped from `combined` due to a secret match, align against
      // the ANSI-stripped lookbehind so previously-emitted colored prefixes are never duplicated.
      const strippedLookbehind = stripAnsiSequences(this.lookbehind);
      const redactedStrippedLookbehind = redactLocalText(strippedLookbehind, secrets);
      if (redactedCombined.startsWith(strippedLookbehind)) {
        emitted = redactedCombined.slice(strippedLookbehind.length);
      } else if (redactedCombined.startsWith(redactedStrippedLookbehind)) {
        emitted = redactedCombined.slice(redactedStrippedLookbehind.length);
      } else {
        const lcp = commonPrefixLength(redactedStrippedLookbehind, redactedCombined);
        emitted = redactedCombined.slice(lcp);
      }
      this.redactedAny = true;
    } else {
      // A redaction overlapped the `lookbehind | effectiveChunk` boundary.
      // Emit from the divergence point in `redactedCombined` so the redacted suffix
      // in `effectiveChunk` is NEVER emitted in plaintext.
      const lcp = commonPrefixLength(redactedLookbehind, redactedCombined);
      emitted = redactedCombined.slice(lcp);
      this.redactedAny = true;
    }
    this.appendLookbehind(effectiveChunk);
    return emitted;
  }

  private consumePemChunk(chunk: string): { readonly after: string } {
    if (chunk.length === 0) return { after: '' };
    const combined = this.pemTail + chunk;
    if (combined.includes('\x1b')) {
      const ansi = stripAnsiWithMap(combined);
      const endMatch = PEM_END_RE.exec(ansi.stripped);
      if (endMatch) {
        const rawAfterIdx = ansi.strippedToRaw[endMatch.index + endMatch[0].length] ?? combined.length;
        this.inPemPrivateKey = false;
        this.pemTail = '';
        return { after: combined.slice(rawAfterIdx) };
      }
      const keepLen = Math.max(PEM_TAIL_CHARS * 2, 256);
      this.pemTail = combined.length > keepLen ? combined.slice(-keepLen) : combined;
      return { after: '' };
    }
    const endMatch = PEM_END_RE.exec(combined);
    if (endMatch) {
      const afterIdx = endMatch.index + endMatch[0].length;
      this.inPemPrivateKey = false;
      this.pemTail = '';
      return { after: combined.slice(afterIdx) };
    }
    this.pemTail = combined.length > PEM_TAIL_CHARS ? combined.slice(-PEM_TAIL_CHARS) : combined;
    return { after: '' };
  }

  private consumeSwallowChunk(chunk: string, secrets: readonly string[]): { readonly emitted: string; readonly after: string } {
    const mode = this.swallowMode;
    if (!mode || chunk.length === 0) return { emitted: '', after: chunk };
    const input = this.swallowAnsiCarry.length > 0 ? this.swallowAnsiCarry + chunk : chunk;
    this.swallowAnsiCarry = '';

    if (mode.kind === 'line') {
      for (let i = 0; i < input.length; i += 1) {
        const ch = input[i]!;
        if (ch === '\r' || ch === '\n') {
          this.swallowMode = null;
          return { emitted: '', after: input.slice(i) };
        }
        if (ch === '\x07' || (ch === '\x1b' && i + 1 < input.length && input.charCodeAt(i + 1) === 0x5c)) {
          this.swallowMode = null;
          this.lookbehind = '';
          return { emitted: '', after: input.slice(i) };
        }
        if (ch === '\x1b' && i + 1 >= input.length) {
          this.swallowAnsiCarry = '\x1b';
          return { emitted: '', after: '' };
        }
      }
      return { emitted: '', after: '' };
    }

    if (mode.kind === 'char_class') {
      let i = 0;
      while (i < input.length) {
        if (input.charCodeAt(i) === 0x1b) {
          if (i + 1 < input.length && input.charCodeAt(i + 1) === 0x5c) {
            // ST (`ESC \`) terminates a payload-bearing escape sequence; never swallow past it.
            this.swallowMode = null;
            return { emitted: '', after: input.slice(i) };
          }
          const scan = scanAnsiEscapeAt(input, i);
          if (scan.kind === 'complete') {
            i = scan.end;
            continue;
          }
          if (scan.kind === 'incomplete') {
            this.swallowAnsiCarry = input.slice(i);
            return { emitted: '', after: '' };
          }
        }
        if (!mode.test(input[i]!)) {
          this.swallowMode = null;
          return { emitted: '', after: input.slice(i) };
        }
        i += 1;
      }
      return { emitted: '', after: '' };
    }

    if (mode.kind === 'unquoted_assign') {
      let i = 0;
      while (i < input.length) {
        if (input.charCodeAt(i) === 0x1b) {
          if (i + 1 < input.length && input.charCodeAt(i + 1) === 0x5c) {
            this.swallowMode = null;
            return { emitted: '', after: input.slice(i) };
          }
          const scan = scanAnsiEscapeAt(input, i);
          if (scan.kind === 'complete') {
            i = scan.end;
            continue;
          }
          if (scan.kind === 'incomplete') {
            this.swallowAnsiCarry = input.slice(i);
            return { emitted: '', after: '' };
          }
        }
        const ch = input[i]!;
        if (/\s/.test(ch) || ch === ',' || ch === ';' || ch === '}' || ch === ']' || ch === '\x07') {
          this.swallowMode = null;
          return { emitted: '', after: input.slice(i) };
        }
        i += 1;
      }
      return { emitted: '', after: '' };
    }

    if (mode.kind === 'await_ws_value') {
      const scrubEmittedWs = (rawWs: string): string => {
        if (!rawWs.includes('\x1b')) return rawWs;
        let scrubbed = redactPayloadBearingAnsiEscapes(rawWs, (payload) => redactLocalText(payload, secrets));
        if (secrets.some((s) => s.length >= 4 && s.includes('\x1b'))) {
          scrubbed = redactLocalText(scrubbed, secrets);
        }
        if (scrubbed !== rawWs) this.redactedAny = true;
        return scrubbed;
      };
      let i = 0;
      while (i < input.length) {
        if (input.charCodeAt(i) === 0x1b) {
          const scan = scanAnsiEscapeAt(input, i);
          if (scan.kind === 'complete') {
            i = scan.end;
            continue;
          }
          if (scan.kind === 'incomplete') {
            const emittedWs = scrubEmittedWs(input.slice(0, i));
            this.swallowAnsiCarry = input.slice(i);
            return { emitted: emittedWs, after: '' };
          }
        }
        const ch = input[i]!;
        const isWs = mode.horizontalOnly ? (ch === ' ' || ch === '\t') : /\s/.test(ch);
        if (!isWs) {
          const emittedWs = scrubEmittedWs(input.slice(0, i));
          this.swallowMode = null;
          if (mode.horizontalOnly && (ch === '\r' || ch === '\n')) {
            this.appendLookbehind(emittedWs);
          } else {
            // Re-arm canonical prefix in lookbehind so the immediately following secret value is redacted
            this.lookbehind = mode.syntheticPrefix;
          }
          return { emitted: emittedWs, after: input.slice(i) };
        }
        i += 1;
      }
      return { emitted: scrubEmittedWs(input), after: '' };
    }

    if (mode.kind === 'escaped_quoted') {
      let i = 0;
      while (i < input.length) {
        if (mode.backslashes === 0 && input.charCodeAt(i) === 0x1b) {
          if (i + 1 < input.length && input.charCodeAt(i + 1) === 0x5c) {
            this.swallowMode = null;
            return { emitted: '', after: input.slice(i) };
          }
          const scan = scanAnsiEscapeAt(input, i);
          if (scan.kind === 'complete') {
            i = scan.end;
            continue;
          }
          if (scan.kind === 'incomplete') {
            this.swallowAnsiCarry = input.slice(i);
            return { emitted: '', after: '' };
          }
        }
        const ch = input[i]!;
        if (ch === '\\') {
          mode.backslashes += 1;
          i += 1;
          continue;
        }
        if (ch === mode.quote) {
          const k = mode.backslashes;
          mode.backslashes = 0;
          if ((k & 1) === 0) {
            this.swallowMode = null;
            return { emitted: '', after: input.slice(i) };
          }
          if ((k & 3) === 1) {
            this.swallowMode = null;
            const closing = `\\${mode.quote}`;
            this.appendLookbehind(closing);
            return { emitted: closing, after: input.slice(i + 1) };
          }
          i += 1;
          continue;
        }
        mode.backslashes = 0;
        i += 1;
      }
      return { emitted: '', after: '' };
    }

    // Quoted assignment value: swallow across newlines until matching unescaped closing quote
    let i = 0;
    while (i < input.length) {
      if (!mode.escaped && input.charCodeAt(i) === 0x1b) {
        if (i + 1 < input.length && input.charCodeAt(i + 1) === 0x5c) {
          this.swallowMode = null;
          return { emitted: '', after: input.slice(i) };
        }
        const scan = scanAnsiEscapeAt(input, i);
        if (scan.kind === 'complete') {
          i = scan.end;
          continue;
        }
        if (scan.kind === 'incomplete') {
          this.swallowAnsiCarry = input.slice(i);
          return { emitted: '', after: '' };
        }
      }
      const ch = input[i]!;
      if (mode.escaped) {
        mode.escaped = false;
        i += 1;
        continue;
      }
      if (ch === '\\') {
        mode.escaped = true;
        i += 1;
        continue;
      }
      if (ch === mode.quote) {
        this.swallowMode = null;
        this.appendLookbehind(mode.quote);
        return { emitted: mode.quote, after: input.slice(i + 1) };
      }
      // A backtick on its own is no template string: what it hides ends with the line.
      if (mode.quote === '`' && ch === '\n') {
        this.swallowMode = null;
        return { emitted: '', after: input.slice(i) };
      }
      i += 1;
    }
    return { emitted: '', after: '' };
  }

  private tryEnterLineHeaderSwallow(
    secrets: readonly string[],
    scanLookbehind: string,
    scanPending: string,
    mapStrippedToRaw: (idx: number) => number,
  ): string | null {
    const context = scanLookbehind + scanPending;
    const { line, offset: lineOffset } = sliceLastLine(context);
    const m = ACTIVE_AUTH_COOKIE_LINE_RE.exec(line);
    if (!m) return null;
    const headerStartInCtx = lineOffset + m.index;
    // Never prematurely exit a surrounding multiline quoted credential assignment on an embedded header line.
    if (isInsideQuotedCredentialAssignment(context, headerStartInCtx)) return null;
    const prefix = m[1]!;
    const value = m[2]!;
    // Only enter streaming line-header mode if the value starts within or extends through `scanPending`
    const valueStartInCtx = context.length - value.length;
    const valueStartInScanPending = valueStartInCtx - scanLookbehind.length;
    if (valueStartInScanPending < 0) return null;
    // Do not intercept if an exact registered secret spans across the header value start
    const { holdStart: exactHold } = this.automaton.analyze(scanPending);
    if (exactHold < valueStartInScanPending) return null;

    const valueStartInRawPending = mapStrippedToRaw(valueStartInScanPending);
    let out = '';
    if (valueStartInRawPending > 0) {
      const beforeVal = this.pending.slice(0, valueStartInRawPending);
      const trailingSpacesMatch = /[ \t]+$/.exec(beforeVal);
      const trailingSpaces = trailingSpacesMatch ? trailingSpacesMatch[0] : '';
      const nonSpaceHead = trailingSpaces.length > 0 ? beforeVal.slice(0, -trailingSpaces.length) : beforeVal;
      if (nonSpaceHead.length > 0) {
        out += this.redactAndAdvanceLookbehind(nonSpaceHead, secrets);
      }
      if (trailingSpaces.length > 0) {
        out += trailingSpaces;
        this.appendLookbehind(trailingSpaces);
      }
    }
    const replacement = /cookie/i.test(prefix) ? '[REDACTED_COOKIE]' : '[REDACTED_AUTH]';
    this.redactedAny = true;
    out += replacement;
    this.appendLookbehind(replacement);
    this.pending = '';
    this.swallowMode = { kind: 'line' };
    this.swallowAnsiCarry = '';
    return out;
  }

  /** With `allowsLinks`, a plain web address does not count as the start of one with a secret in it. */
  private computePatternHoldStart(pending: string, lookbehind: string, allowsLinks = false): number {
    if (pending.length === 0) return 0;
    const context = lookbehind + pending;
    const lbLen = lookbehind.length;
    let holdStart = pending.length;

    const holdFromContext = (ctxIdx: number): void => {
      const pendingIdx = ctxIdx > lbLen ? ctxIdx - lbLen : 0;
      if (pendingIdx < holdStart) {
        holdStart = pendingIdx;
      }
    };

    // 1. Trailing unpaired UTF-16 high surrogate
    const lastCode = pending.charCodeAt(pending.length - 1);
    if (lastCode >= 0xD800 && lastCode <= 0xDBFF) {
      holdStart = Math.min(holdStart, pending.length - 1);
    }

    // 2. Partial fixed prefixes of issuer tokens (alphanumeric boundary, matching redactLocalText)
    if (WORD_PARTIAL_PREFIXES.lastChars.has(lastCode)) {
      const maxCheck = Math.min(WORD_PARTIAL_PREFIXES.maxLen, context.length);
      for (let len = maxCheck; len >= 1; len -= 1) {
        const startIdx = context.length - len;
        if (startIdx > 0 && isAlphaNum(context.charCodeAt(startIdx - 1))) continue;
        if (WORD_PARTIAL_PREFIXES.set.has(context.slice(startIdx))) {
          holdFromContext(startIdx);
          break;
        }
      }
    }

    // 3. Partial fixed prefixes of non-word-boundary issuers (Slack webhook, PEM BEGIN)
    if (ANY_PARTIAL_PREFIXES.lastChars.has(lastCode)) {
      const maxCheck = Math.min(ANY_PARTIAL_PREFIXES.maxLen, context.length);
      for (let len = maxCheck; len >= 1; len -= 1) {
        const startIdx = context.length - len;
        if (ANY_PARTIAL_PREFIXES.set.has(context.slice(startIdx))) {
          holdFromContext(startIdx);
          break;
        }
      }
    }

    // 4. Active issuer token bodies (ghp_, sk-, eyJ, AKIA, AIza, SG., etc.)
    const issuerMatch = ACTIVE_WORD_ISSUER_RE.exec(context);
    if (issuerMatch) {
      holdFromContext(issuerMatch.index);
    }

    const slackMatch = ACTIVE_SLACK_WEBHOOK_RE.exec(context);
    if (slackMatch) {
      holdFromContext(slackMatch.index);
    }

    const pemHdrMatch = ACTIVE_PEM_HEADER_RE.exec(context);
    if (pemHdrMatch) {
      holdFromContext(pemHdrMatch.index);
    }

    // 5. Telegram bot token secret candidate (\d{8,10}:AA...) — hold from `:` so benign trailing numbers never stall
    const tgTok = ACTIVE_TELEGRAM_TOKEN_RE.exec(context);
    if (tgTok && tgTok[1]) {
      holdFromContext(context.length - tgTok[1].length);
    }

    // 6. Payment card candidate (Luhn + IIN prefix across every trailing digit-segment suffix)
    const cardHoldStart = findPaymentCardTailHoldStart(context);
    if (cardHoldStart !== null) {
      holdFromContext(cardHoldStart);
    }

    // Hold from value start when keyword + gap fit safely inside LOOKBEHIND_CHARS;
    // otherwise hold from keyword start so a >240-char whitespace gap cannot flush and evict the keyword.
    const holdValueOrKeyword = (matchStart: number, valStart: number): void => {
      if (valStart - matchStart > LOOKBEHIND_CHARS - 16) {
        holdFromContext(matchStart);
      } else {
        holdFromContext(valStart);
      }
    };
    const holdMatchValueOrKeyword = (match: RegExpExecArray, value: string): void => {
      holdValueOrKeyword(match.index, context.length - value.length);
    };

    // 7. URL credentials password candidate (ONLY password after `:`) & single-token URL userinfo candidate
    const urlPwMatch = ACTIVE_URL_PASSWORD_RE.exec(context);
    if (urlPwMatch && urlPwMatch[1]) {
      holdMatchValueOrKeyword(urlPwMatch, urlPwMatch[1]);
    }
    const urlSingleMatch = ACTIVE_URL_SINGLE_USERINFO_RE.exec(context);
    if (urlSingleMatch && urlSingleMatch[1] && !(allowsLinks && PLAIN_HOST_RE.test(urlSingleMatch[1]))) {
      holdMatchValueOrKeyword(urlSingleMatch, urlSingleMatch[1]);
    }

    // 8. Bearer / Basic auth scheme token & whitespace-tail candidates
    const { line: lastLine, offset: lastLineOffset } = sliceLastLine(context);
    const authSpaceTail = ACTIVE_AUTH_COOKIE_SPACE_TAIL_RE.exec(lastLine);
    if (authSpaceTail && authSpaceTail[2] !== undefined) {
      holdValueOrKeyword(lastLineOffset + authSpaceTail.index, context.length - authSpaceTail[2].length);
    }
    const authLine = ACTIVE_AUTH_COOKIE_LINE_RE.exec(lastLine);
    if (authLine && context.length - authLine[2]!.length >= lbLen) {
      holdMatchValueOrKeyword(authLine, authLine[2]!);
    }
    const bearerSpaceTail = ACTIVE_BEARER_SPACE_TAIL_RE.exec(context);
    if (bearerSpaceTail && bearerSpaceTail[1]) {
      holdMatchValueOrKeyword(bearerSpaceTail, bearerSpaceTail[1]);
    }
    const basicSpaceTail = ACTIVE_BASIC_SPACE_TAIL_RE.exec(context);
    if (basicSpaceTail && basicSpaceTail[1]) {
      holdMatchValueOrKeyword(basicSpaceTail, basicSpaceTail[1]);
    }
    const bearerMatch = ACTIVE_BEARER_VALUE_RE.exec(context);
    if (bearerMatch && bearerMatch[1]) {
      holdMatchValueOrKeyword(bearerMatch, bearerMatch[1]);
    }
    const basicMatch = ACTIVE_BASIC_VALUE_RE.exec(context);
    if (basicMatch && basicMatch[1]) {
      holdMatchValueOrKeyword(basicMatch, basicMatch[1]);
    }

    // 9. Inline credential assignment value & whitespace-tail candidates
    const assignSpaceTail = ACTIVE_ASSIGN_SPACE_TAIL_RE.exec(context);
    if (assignSpaceTail && assignSpaceTail[1] !== undefined) {
      holdMatchValueOrKeyword(assignSpaceTail, assignSpaceTail[1]);
    }
    const assignPreDelimSpaceTail = ACTIVE_ASSIGN_PRE_DELIM_SPACE_TAIL_RE.exec(context);
    if (assignPreDelimSpaceTail && assignPreDelimSpaceTail[2]) {
      holdMatchValueOrKeyword(assignPreDelimSpaceTail, assignPreDelimSpaceTail[2]);
    }
    const escQuotedMatch = findActiveEscapedQuotedAssign(context);
    if (escQuotedMatch) {
      holdValueOrKeyword(escQuotedMatch.matchStart, escQuotedMatch.valStart);
    }
    for (const quotedRe of [ACTIVE_ASSIGN_DQUOTE_RE, ACTIVE_ASSIGN_SQUOTE_RE, ACTIVE_ASSIGN_TEMPLATE_RE]) {
      const quoted = findActiveQuotedAssign(quotedRe, context);
      if (quoted) holdValueOrKeyword(quoted.matchStart, context.length - quoted.value.length);
    }
    const uqMatch = ACTIVE_ASSIGN_UNQUOTED_RE.exec(context);
    if (uqMatch && uqMatch[1]) {
      holdMatchValueOrKeyword(uqMatch, uqMatch[1]);
    }

    // 10. Inline CVV / CVC / CSC value & whitespace-tail candidates
    const cvvDelimPreDelimSpaceTail = ACTIVE_CVV_DELIM_PRE_DELIM_SPACE_TAIL_RE.exec(context);
    if (cvvDelimPreDelimSpaceTail && cvvDelimPreDelimSpaceTail[1]) {
      holdMatchValueOrKeyword(cvvDelimPreDelimSpaceTail, cvvDelimPreDelimSpaceTail[1]);
    }
    const cvvCamelPreDelimSpaceTail = ACTIVE_CVV_CAMEL_PRE_DELIM_SPACE_TAIL_RE.exec(context);
    if (cvvCamelPreDelimSpaceTail && cvvCamelPreDelimSpaceTail[1]) {
      holdMatchValueOrKeyword(cvvCamelPreDelimSpaceTail, cvvCamelPreDelimSpaceTail[1]);
    }
    const cvvDelimSpaceTail = ACTIVE_CVV_DELIM_SPACE_TAIL_RE.exec(context);
    if (cvvDelimSpaceTail && cvvDelimSpaceTail[1] !== undefined) {
      holdMatchValueOrKeyword(cvvDelimSpaceTail, cvvDelimSpaceTail[1]);
    }
    const cvvCamelSpaceTail = ACTIVE_CVV_CAMEL_SPACE_TAIL_RE.exec(context);
    if (cvvCamelSpaceTail && cvvCamelSpaceTail[1] !== undefined) {
      holdMatchValueOrKeyword(cvvCamelSpaceTail, cvvCamelSpaceTail[1]);
    }
    const cvvDelimMatch = ACTIVE_CVV_DELIM_RE.exec(context);
    if (cvvDelimMatch && cvvDelimMatch[1]) {
      holdMatchValueOrKeyword(cvvDelimMatch, cvvDelimMatch[1]);
    }
    const cvvCamelMatch = ACTIVE_CVV_CAMEL_RE.exec(context);
    if (cvvCamelMatch && cvvCamelMatch[1]) {
      holdMatchValueOrKeyword(cvvCamelMatch, cvvCamelMatch[1]);
    }

    return holdStart;
  }

  private handleHoldbackOverflow(secrets: readonly string[], effectiveLimit: number): string {
    const hasAnsi = this.pending.includes('\x1b') || this.lookbehind.includes('\x1b');
    const pendingAnsi = hasAnsi ? stripAnsiWithMap(this.pending) : null;
    const scanPending = pendingAnsi ? pendingAnsi.stripped : this.pending;
    const scanLookbehind = hasAnsi ? stripAnsiSequences(this.lookbehind) : this.lookbehind;
    const context = scanLookbehind + scanPending;
    const lbLen = scanLookbehind.length;

    const flushPrefixBefore = (valStartInCtx: number): string => {
      const scanIdx = valStartInCtx - lbLen;
      if (scanIdx > 0 && scanIdx <= scanPending.length) {
        const rawIdx = pendingAnsi ? (pendingAnsi.strippedToRaw[scanIdx] ?? this.pending.length) : scanIdx;
        if (rawIdx > 0 && rawIdx <= this.pending.length) {
          return this.redactAndAdvanceLookbehind(this.pending.slice(0, rawIdx), secrets);
        }
      }
      return '';
    };

    const trailingIncompleteAnsi = pendingAnsi && pendingAnsi.trailingIncompleteAnsiStart < this.pending.length
      ? this.pending.slice(pendingAnsi.trailingIncompleteAnsiStart)
      : '';

    const enterWhitespaceWait = (
      wsStartInCtx: number,
      syntheticPrefix: string,
      horizontalOnly: boolean,
    ): string => {
      const scanIdx = Math.max(0, wsStartInCtx - lbLen);
      const rawIdx = pendingAnsi ? (pendingAnsi.strippedToRaw[scanIdx] ?? this.pending.length) : scanIdx;
      const pre = rawIdx > 0 && rawIdx <= this.pending.length
        ? this.redactAndAdvanceLookbehind(this.pending.slice(0, rawIdx), secrets)
        : '';
      const incompleteStart = pendingAnsi
        ? Math.max(rawIdx, pendingAnsi.trailingIncompleteAnsiStart)
        : this.pending.length;
      let wsEmit = rawIdx < incompleteStart ? this.pending.slice(rawIdx, incompleteStart) : '';
      const trailingAnsi = incompleteStart < this.pending.length ? this.pending.slice(incompleteStart) : '';
      if (wsEmit.includes('\x1b')) {
        let scrubbed = redactPayloadBearingAnsiEscapes(wsEmit, (payload) => redactLocalText(payload, secrets));
        if (secrets.some((s) => s.length >= 4 && s.includes('\x1b'))) {
          scrubbed = redactLocalText(scrubbed, secrets);
        }
        if (scrubbed !== wsEmit) {
          this.redactedAny = true;
          wsEmit = scrubbed;
        }
      }
      this.pending = '';
      this.swallowMode = { kind: 'await_ws_value', syntheticPrefix, horizontalOnly };
      this.swallowAnsiCarry = trailingAnsi;
      return pre + wsEmit;
    };

    // 0. Oversized whitespace gap after Auth/Cookie header, Bearer/Basic, inline assignment, or CVV
    const { line: overflowLastLine } = sliceLastLine(context);
    const authWs = ACTIVE_AUTH_COOKIE_SPACE_TAIL_RE.exec(overflowLastLine);
    if (authWs && authWs[1] && authWs[2] !== undefined) {
      const syntheticPrefix = /cookie/i.test(authWs[1]) ? 'Cookie: ' : 'Authorization: ';
      return enterWhitespaceWait(context.length - authWs[2].length, syntheticPrefix, true);
    }
    const bearerWs = ACTIVE_BEARER_SPACE_TAIL_RE.exec(context);
    if (bearerWs && bearerWs[1]) {
      return enterWhitespaceWait(context.length - bearerWs[1].length, 'Bearer ', false);
    }
    const basicWs = ACTIVE_BASIC_SPACE_TAIL_RE.exec(context);
    if (basicWs && basicWs[1]) {
      return enterWhitespaceWait(context.length - basicWs[1].length, 'Basic ', false);
    }
    const assignWs = ACTIVE_ASSIGN_SPACE_TAIL_RE.exec(context);
    if (assignWs && assignWs[1] !== undefined) {
      return enterWhitespaceWait(context.length - assignWs[1].length, 'secret=', false);
    }
    const assignPreDelimWs = ACTIVE_ASSIGN_PRE_DELIM_SPACE_TAIL_RE.exec(context);
    if (assignPreDelimWs && assignPreDelimWs[1] && assignPreDelimWs[2]) {
      const key = assignPreDelimWs[1];
      const syntheticPrefix = /^(?:set-)?cookie$/i.test(key)
        ? 'Cookie '
        : /^(?:proxy-)?authorization$/i.test(key)
          ? 'Authorization '
          : 'secret ';
      return enterWhitespaceWait(context.length - assignPreDelimWs[2].length, syntheticPrefix, false);
    }
    const cvvDelimPreDelimWs = ACTIVE_CVV_DELIM_PRE_DELIM_SPACE_TAIL_RE.exec(context);
    if (cvvDelimPreDelimWs && cvvDelimPreDelimWs[1]) {
      return enterWhitespaceWait(context.length - cvvDelimPreDelimWs[1].length, 'cvv ', false);
    }
    const cvvCamelPreDelimWs = ACTIVE_CVV_CAMEL_PRE_DELIM_SPACE_TAIL_RE.exec(context);
    if (cvvCamelPreDelimWs && cvvCamelPreDelimWs[1]) {
      return enterWhitespaceWait(context.length - cvvCamelPreDelimWs[1].length, 'cvv ', false);
    }
    const cvvDelimWs = ACTIVE_CVV_DELIM_SPACE_TAIL_RE.exec(context);
    if (cvvDelimWs && cvvDelimWs[1] !== undefined) {
      return enterWhitespaceWait(context.length - cvvDelimWs[1].length, 'cvv=', false);
    }
    const cvvCamelWs = ACTIVE_CVV_CAMEL_SPACE_TAIL_RE.exec(context);
    if (cvvCamelWs && cvvCamelWs[1] !== undefined) {
      return enterWhitespaceWait(context.length - cvvCamelWs[1].length, 'cvv=', false);
    }

    // 1. Oversized inline quoted/escaped-quoted/unquoted credential assignment
    const escQ = findActiveEscapedQuotedAssign(context);
    if (escQ) {
      const pre = flushPrefixBefore(escQ.valStart);
      const quotePrefix = escQ.quote === '"' ? '\\"' : "\\'";
      const replacement = `${quotePrefix}[REDACTED]`;
      this.redactedAny = true;
      this.appendLookbehind(replacement);
      this.pending = '';
      this.swallowMode = { kind: 'escaped_quoted', quote: escQ.quote, backslashes: escQ.trailingBackslashes };
      this.swallowAnsiCarry = trailingIncompleteAnsi;
      return pre + replacement;
    }
    for (const [quotedRe, quote] of [[ACTIVE_ASSIGN_DQUOTE_RE, '"'], [ACTIVE_ASSIGN_SQUOTE_RE, "'"], [ACTIVE_ASSIGN_TEMPLATE_RE, '`']] as const) {
      const quoted = findActiveQuotedAssign(quotedRe, context);
      if (!quoted) continue;
      const pre = flushPrefixBefore(context.length - quoted.value.length);
      const replacement = `${quote}[REDACTED]`;
      this.redactedAny = true;
      this.appendLookbehind(replacement);
      this.pending = '';
      this.swallowMode = { kind: 'quoted', quote, escaped: hasOddTrailingBackslashes(quoted.value) };
      this.swallowAnsiCarry = trailingIncompleteAnsi;
      return pre + replacement;
    }
    const uq = ACTIVE_ASSIGN_UNQUOTED_RE.exec(context);
    if (uq && uq[1]) {
      const pre = flushPrefixBefore(context.length - uq[1].length);
      const replacement = '[REDACTED]';
      this.redactedAny = true;
      this.appendLookbehind(replacement);
      this.pending = '';
      this.swallowMode = { kind: 'unquoted_assign' };
      this.swallowAnsiCarry = trailingIncompleteAnsi;
      return pre + replacement;
    }

    // 2. Oversized Bearer / Basic token
    const bearer = ACTIVE_BEARER_VALUE_RE.exec(context);
    if (bearer && bearer[1]) {
      const pre = flushPrefixBefore(context.length - bearer[1].length);
      const replacement = '[REDACTED_TOKEN]';
      this.redactedAny = true;
      this.appendLookbehind(replacement);
      this.pending = '';
      this.swallowMode = { kind: 'char_class', test: (ch) => /[A-Za-z0-9._~+/:=-]/.test(ch) };
      this.swallowAnsiCarry = trailingIncompleteAnsi;
      return pre + replacement;
    }
    const basic = ACTIVE_BASIC_VALUE_RE.exec(context);
    if (basic && basic[1]) {
      const pre = flushPrefixBefore(context.length - basic[1].length);
      const replacement = '[REDACTED_TOKEN]';
      this.redactedAny = true;
      this.appendLookbehind(replacement);
      this.pending = '';
      this.swallowMode = { kind: 'char_class', test: (ch) => /[A-Za-z0-9+/=]/.test(ch) };
      this.swallowAnsiCarry = trailingIncompleteAnsi;
      return pre + replacement;
    }

    // 2b. Oversized URL credentials password (`scheme://user:<pw>` before `@`) & single-token URL userinfo (`scheme://<token>@host`)
    const urlPw = ACTIVE_URL_PASSWORD_RE.exec(context);
    if (urlPw && urlPw[1]) {
      const pre = flushPrefixBefore(context.length - urlPw[1].length);
      const replacement = '[REDACTED]';
      this.redactedAny = true;
      this.appendLookbehind(replacement);
      this.pending = '';
      this.swallowMode = { kind: 'char_class', test: (ch) => !/[@/\s\x07\x1b]/.test(ch) };
      this.swallowAnsiCarry = trailingIncompleteAnsi;
      return pre + replacement;
    }
    const urlSingle = ACTIVE_URL_SINGLE_USERINFO_RE.exec(context);
    if (urlSingle && urlSingle[1]) {
      const pre = flushPrefixBefore(context.length - urlSingle[1].length);
      const hasTrailingAt = urlSingle[1].endsWith('@');
      const replacement = hasTrailingAt ? '[REDACTED]@' : '[REDACTED]';
      this.redactedAny = true;
      this.appendLookbehind(replacement);
      if (hasTrailingAt) {
        this.pending = trailingIncompleteAnsi;
        this.swallowAnsiCarry = '';
      } else {
        this.pending = '';
        this.swallowMode = { kind: 'char_class', test: (ch) => !/[:@/\s?#\\\x07\x1b]/.test(ch) };
        this.swallowAnsiCarry = trailingIncompleteAnsi;
      }
      return pre + replacement;
    }
    const completeUrlSingle = COMPLETE_URL_SINGLE_USERINFO_RE.exec(context);
    if (completeUrlSingle && completeUrlSingle[1]) {
      const atEndInCtx = completeUrlSingle.index + completeUrlSingle[0].length;
      const atEndInScanPending = atEndInCtx - lbLen;
      if (atEndInScanPending > 0 && atEndInScanPending <= scanPending.length) {
        const userStartInCtx = atEndInCtx - 1 - completeUrlSingle[1].length;
        const pre = flushPrefixBefore(userStartInCtx);
        const probeWithHostChar = context.slice(completeUrlSingle.index, Math.min(context.length, atEndInCtx + 1));
        const rawAfterAt = pendingAnsi
          ? (pendingAnsi.strippedToRaw[atEndInScanPending] ?? this.pending.length)
          : atEndInScanPending;
        if (redactLocalText(probeWithHostChar, secrets) !== probeWithHostChar) {
          this.redactedAny = true;
          this.appendLookbehind('[REDACTED]@');
          this.pending = this.pending.slice(rawAfterAt);
          return pre + '[REDACTED]@';
        }
        const userStartInScanPending = Math.max(0, userStartInCtx - lbLen);
        const rawUserStart = pendingAnsi
          ? (pendingAnsi.strippedToRaw[userStartInScanPending] ?? 0)
          : userStartInScanPending;
        const rawSlice = this.pending.slice(rawUserStart, rawAfterAt);
        const emitted = this.redactAndAdvanceLookbehind(rawSlice, secrets);
        this.pending = this.pending.slice(rawAfterAt);
        return pre + emitted;
      }
    }

    // 2c. Oversized multi-segment JWT (`eyJ<hdr>.eyJ<payload...>`) or SendGrid key (`SG.<part1...>`)
    // that has exceeded holdback before its trailing delimiter/signature segment arrives
    const overflowJwt = ACTIVE_OVERFLOW_JWT_RE.exec(context);
    if (overflowJwt && overflowJwt[1]) {
      const pre = flushPrefixBefore(context.length - overflowJwt[1].length);
      const replacement = '[REDACTED_JWT]';
      this.redactedAny = true;
      this.appendLookbehind(replacement);
      this.pending = '';
      this.swallowMode = { kind: 'char_class', test: (ch) => /[A-Za-z0-9_.-]/.test(ch) };
      this.swallowAnsiCarry = trailingIncompleteAnsi;
      return pre + replacement;
    }
    const overflowSg = ACTIVE_OVERFLOW_SENDGRID_RE.exec(context);
    if (overflowSg && overflowSg[1]) {
      const pre = flushPrefixBefore(context.length - overflowSg[1].length);
      const replacement = '[REDACTED_SENDGRID_KEY]';
      this.redactedAny = true;
      this.appendLookbehind(replacement);
      this.pending = '';
      this.swallowMode = { kind: 'char_class', test: (ch) => /[A-Za-z0-9_.-]/.test(ch) };
      this.swallowAnsiCarry = trailingIncompleteAnsi;
      return pre + replacement;
    }

    // 3. Oversized issuer token / Slack webhook already matching `redactLocalText`
    // Evaluate on ANSI-stripped `scanPending` so a split trailing ANSI escape (e.g. `\x1b[31`)
    // cannot defeat the full-placeholder check and leak 4,096+ trailing plaintext bytes.
    const redactedScanPending = redactLocalText(scanPending, secrets);
    if (redactedScanPending !== scanPending && /^\[REDACTED(?:_[A-Z]+)*\]$/.test(redactedScanPending)) {
      const isSlack = ACTIVE_SLACK_WEBHOOK_RE.test(context);
      const isJwtOrSg = /^(?:eyJ|SG\.)/.test(scanPending);
      this.redactedAny = true;
      this.appendLookbehind(redactedScanPending);
      this.pending = '';
      this.swallowMode = {
        kind: 'char_class',
        test: isSlack
          ? (ch) => /[A-Za-z0-9/]/.test(ch)
          : isJwtOrSg
            ? (ch) => /[A-Za-z0-9_.-]/.test(ch)
            : (ch) => /[A-Za-z0-9_-]/.test(ch),
      };
      this.swallowAnsiCarry = trailingIncompleteAnsi;
      return redactedScanPending;
    }

    // 3b. If holdback overflowed solely due to ANSI escape padding inside an active secret candidate,
    // compact completed ANSI escapes while preserving any trailing incomplete ESC sequence so padding
    // can never evict held prefix bytes.
    if (pendingAnsi && scanPending.length < this.pending.length) {
      const trailingIncomplete = this.pending.slice(pendingAnsi.trailingIncompleteAnsiStart);
      const compacted = scanPending + trailingIncomplete;
      if (compacted.length <= effectiveLimit) {
        this.pending = compacted;
        return '';
      }
    }

    // 3c. If holdback overflowed on an incomplete payload-bearing escape sequence (OSC/DCS/SOS/PM/APC),
    // flush ONLY up through its 2-byte introducer (`ESC ]`, `ESC P`, etc.) so the payload body is
    // scanned by subsequent iterations instead of blindly slicing raw secret bytes across the overflow cut.
    if (pendingAnsi && pendingAnsi.trailingIncompleteAnsiStart < this.pending.length) {
      const escStart = pendingAnsi.trailingIncompleteAnsiStart;
      if (escStart + 1 < this.pending.length && isPayloadBearingAnsiIntroducer(this.pending.charCodeAt(escStart + 1))) {
        const introEnd = escStart + 2;
        const head = this.pending.slice(0, introEnd);
        this.pending = this.pending.slice(introEnd);
        return this.redactAndAdvanceLookbehind(head, secrets);
      }
    }

    // 4. Fallback: flush the oldest excess prefix beyond `effectiveLimit` through `redactLocalText`
    const flushCount = this.pending.length - effectiveLimit;
    const prefix = this.pending.slice(0, flushCount);
    this.pending = this.pending.slice(flushCount);
    return this.redactAndAdvanceLookbehind(prefix, secrets);
  }
}
