import { types as utilTypes } from 'node:util';
import { openEscapeIn, redactPayloadBearingAnsiEscapes, stripAnsiSequences } from './ansi.ts';
import { collectAssignmentSpans } from './assignments.ts';
import { collectPaymentCardSpans } from './card-numbers.ts';
import { collectCommandSpans } from './commands.ts';
import { isSecretContent, nameStrength } from './credential-names.ts';
import { isLongNumber, parseJsonExactly } from './exact-json.ts';
import { collectFieldSpans } from './fields.ts';
import { collectIssuedTokenSpans, collectSecurityCodeSpans, collectUrlLoginSpans, isAsciiAlphaNum } from './known-token-formats.ts';
import { Identity } from './identity.ts';
import { findKnownValues, readableAddress } from './known-values.ts';
import { hidePasswordsInList, markShellText, ShellText } from './lists.ts';
import { collectAnswerSpans, collectPairSpans } from './quoted-pairs.ts';
import { strengthOfOption } from './password-options.ts';
import { headerReferenceEnd, isEmptyContent } from './references.ts';
import { readSentence } from './sentences.ts';
import { ShellCode } from './shell-code.ts';
import { collectShellSpans, collectShellSpansInLines, endBeforeCode } from './shell-passwords.ts';
import { applySpans, mergeSpanIntervals, mergeSpans, overlapsMergedIntervals, type Interval, type RedactionSpan } from './spans.ts';
import { collectStatementSpans } from './statements.ts';
import { TextCleaner } from './text-cleaner.ts';
import { HEADER_END_RE, TextScan } from './text-scan.ts';

/**
 * What is taken out of a text, and where. The conversation, everything an agent's model gets and everything
 * an agent writes stay as they are: secrets are hidden in logs, and from the decision model.
 *
 *  1. `local`     — Masks verified credentials and payment card material ONLY.
 *                   NEVER hides the owner's `/home/<user>` path or username, and
 *                   NEVER collapses normal truncated code/JSON into `[REDACTED]`.
 *  2. `export`    — Takes out who the owner is, for sessions leaving the owner's machine: the home
 *                   folder, the user name and the profile. Credentials stay readable.
 *  3. `log`       — `local` and `export` together, and passwords on command lines and in named
 *                   fields, for traces and support bundles.
 *  4. `telemetry` — Fail-closed strict allowlist: ONLY explicitly allowlisted metadata
 *                   keys pass string values (still cleaned as a log); all undeclared
 *                   string fields are withheld as `[REDACTED_TEXT]`.
 *  5. `model`     — `local`, and passwords on command lines and in named fields, for the actions the
 *                   decision model is asked about. What a shell runs stays in its sight.
 */

export type RedactionTier = 'local' | 'export' | 'log' | 'telemetry' | 'model';

export interface ExportRedactionContext {
  readonly homeDirectory?: string | undefined;
  readonly userName?: string | undefined;
  readonly profileValues?: readonly string[] | undefined;
  readonly secretValues?: readonly string[] | undefined;
}

const BEARER_SCAN_RE = /\b(Bearer\s+)((?=[A-Za-z0-9._~+/:=-]{8,})[A-Za-z0-9._~+/-](?:[A-Za-z0-9._~+/:=-]*[A-Za-z0-9._~+/-])?(?:=+(?![A-Za-z0-9_~+/:=-]))?)/gi;
const BASIC_SCAN_RE = /\b(Basic\s+)((?=[A-Za-z0-9+/=]{4,})[A-Za-z0-9+/]+(?:=+(?![A-Za-z0-9+/=-]))?)/gi;
const TRAILING_AUTH_SCHEME_RE = /(?<![A-Za-z0-9_])(?:Bearer|Basic)$/i;
const TRAILING_CREDENTIAL_KEY_DELIM_RE =
  /(?:(?<![A-Za-z0-9_-])(?:[A-Za-z0-9_-]{0,48}[_-])?)(?:(?:proxy[_-])?authorization|(?:set[_-])?cookie|api[_-]?key|password|passwd|passphrase|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|secret[_-]?key|signing[_-]?key|credentials?|secret|token|cvv2?|cvc2?|csc|security[\s_-]?code|card[\s_-]?code)$/i;
const TRAILING_CREDENTIAL_KEY_CAMEL_RE =
  /(?<![A-Za-z0-9])(?:[a-z][a-z0-9]{0,24}|[A-Z][a-z][a-z0-9]{0,23})(?:[A-Z][a-z][a-z0-9]{0,15}){0,3}(?=[A-Z])(?:Authorization|ProxyAuthorization|Cookie|SetCookie|ApiKey|APIKey|Password|Passwd|Passphrase|ClientSecret|AccessToken|RefreshToken|AuthToken|PrivateKey|SecretKey|SigningKey|Credentials?|Secret|Token|Cvv2?|CVV2?|Cvc2?|CVC2?|Csc|CSC|SecurityCode|CardCode)$/;
const KNOWN_AUTH_HEADER_KEY_RE = /^(?:(?:proxy[_-])?authorization|(?:set[_-])?cookie)$/i;
const TRAILING_KEY_CONTINUATION_RE = /^([_-][A-Za-z0-9_-]{1,64}|\s+code)(?=\s*[:=])/i;
/** The value is the rest of the line. */
const COOKIE_HEADER_RE = /\b(?:set-)?cookie\s*:\s*(?=\S)/gi;
const AUTH_HEADER_RE = /\b(?:proxy-)?authorization\s*:\s*(?=\S)/gi;

/** Maximum lookback window needed for TRAILING_CREDENTIAL_KEY_* / TRAILING_AUTH_SCHEME_RE (max match length <= 95). */
const MAX_CRED_KEY_LOOKBACK = 128;

function matchTrailingCredentialKey(value: string): RegExpExecArray | null {
  const delimMatch = TRAILING_CREDENTIAL_KEY_DELIM_RE.exec(value);
  const camelMatch = TRAILING_CREDENTIAL_KEY_CAMEL_RE.exec(value);
  if (delimMatch && camelMatch) {
    return delimMatch.index <= camelMatch.index ? delimMatch : camelMatch;
  }
  return delimMatch ?? camelMatch;
}

function isPlainCredentialKey(key: string): boolean {
  return !/\d/.test(key.replace(/(?:cvv|cvc)2$/i, ''));
}

function isPlainWordAssignment(token: string): boolean {
  if (token.length > 24) return false;
  if (!token.includes('=')) return false;
  if (token.includes(':')) return false;
  const trimmed = token.replace(/=+$/, '');
  if (!trimmed.includes('=')) return false;
  const parts = trimmed.split('=');
  if (parts.length !== 2) return false;
  const [lhs, rhs] = parts;
  return Boolean(
    lhs && rhs
    && lhs.length < 8
    && rhs.length < 8
    && isPlainEnglishWord(lhs)
    && isPlainEnglishWord(rhs),
  );
}

function matchTrailingCredentialKeyInSlice(
  token: string,
  endIdx: number,
): { readonly key: string; readonly index: number } | null {
  const winStart = Math.max(0, endIdx - MAX_CRED_KEY_LOOKBACK);
  const windowStr = winStart === 0 && endIdx === token.length ? token : token.slice(winStart, endIdx);
  const m = matchTrailingCredentialKey(windowStr);
  if (!m) return null;
  // If we sliced mid-token and the match anchored at index 0 of the artificial window,
  // verify the lookbehind against the actual preceding character.
  if (winStart > 0 && m.index === 0) {
    const prevCh = token[winStart - 1]!;
    if (/[A-Za-z0-9_-]/.test(prevCh)) return null;
  }
  return { key: m[0], index: winStart + m.index };
}

function matchTrailingAuthSchemeInSlice(
  token: string,
  endIdx: number,
): { readonly key: string; readonly index: number } | null {
  const winStart = Math.max(0, endIdx - 16);
  const windowStr = winStart === 0 && endIdx === token.length ? token : token.slice(winStart, endIdx);
  const m = TRAILING_AUTH_SCHEME_RE.exec(windowStr);
  if (!m) return null;
  if (winStart > 0 && m.index === 0) {
    const prevCh = token[winStart - 1]!;
    if (/[A-Za-z0-9_]/.test(prevCh)) return null;
  }
  return { key: m[0], index: winStart + m.index };
}

function collectAuthSchemeSpans(
  text: string,
  schemeRe: RegExp,
  minLength: number,
  outSpans: RedactionSpan[],
): void {
  schemeRe.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = schemeRe.exec(text)) !== null) {
    const full = match[0];
    const prefix = match[1]!;
    const token = match[2]!;
    const start = match.index;
    const end = start + full.length;
    let trailing: { readonly key: string; readonly index: number } | null = null;
    // Check internal `:` or `=` separators left-to-right in O(N) time using bounded lookback windows
    // (e.g. `Bearer ab/password=secret` or `Bearer tok/card_cvv=123`).
    for (let i = 1; i < token.length; i += 1) {
      const ch = token.charCodeAt(i);
      if (ch !== 0x3d && ch !== 0x3a) continue; // '=' or ':'
      // All credential keys and auth schemes end in ASCII alphanumeric chars; skip runs like `====` or `:::`
      if (!isAsciiAlphaNum(token.charCodeAt(i - 1))) continue;
      const isEq = ch === 0x3d;
      const credMatch = matchTrailingCredentialKeyInSlice(token, i);
      if (credMatch) {
        const allowFullRewind = isEq
          || KNOWN_AUTH_HEADER_KEY_RE.test(credMatch.key)
          || isPlainCredentialKey(credMatch.key);
        if (credMatch.index > 0 || allowFullRewind) {
          trailing = credMatch;
          break;
        }
      }
      if (isEq) {
        const authMatch = matchTrailingAuthSchemeInSlice(token, i);
        if (authMatch) {
          trailing = authMatch;
          break;
        }
      }
    }
    if (!trailing) {
      trailing = matchTrailingAuthSchemeInSlice(token, token.length);
    }
    if (!trailing) {
      let credTrailing: { readonly key: string; readonly index: number } | null = null;
      // Bounded slice after `end` avoids copying the entire remainder of large strings
      let afterStart = end;
      while (afterStart < text.length && /\s/.test(text[afterStart]!)) afterStart += 1;
      const nextNonWs = afterStart < text.length ? text[afterStart] : undefined;
      let isEqAfter = false;
      if (nextNonWs === ':' || nextNonWs === '=') {
        credTrailing = matchTrailingCredentialKeyInSlice(token, token.length);
        isEqAfter = nextNonWs === '=';
      } else {
        const afterPreview = text.slice(end, end + 128);
        const cont = TRAILING_KEY_CONTINUATION_RE.exec(afterPreview);
        if (cont) {
          const contStr = cont[1]!;
          const tailWinStart = Math.max(0, token.length - MAX_CRED_KEY_LOOKBACK);
          const combinedTail = token.slice(tailWinStart) + contStr;
          const combinedMatch = matchTrailingCredentialKey(combinedTail);
          if (combinedMatch && tailWinStart + combinedMatch.index < token.length) {
            if (!(tailWinStart > 0 && combinedMatch.index === 0 && /[A-Za-z0-9_-]/.test(token[tailWinStart - 1]!))) {
              credTrailing = { key: combinedMatch[0], index: tailWinStart + combinedMatch.index };
              let afterCont = end + contStr.length;
              while (afterCont < text.length && /\s/.test(text[afterCont]!)) afterCont += 1;
              isEqAfter = text[afterCont] === '=';
            }
          }
        }
      }
      if (credTrailing) {
        const allowFullRewind = isEqAfter
          || KNOWN_AUTH_HEADER_KEY_RE.test(credTrailing.key)
          || isPlainCredentialKey(credTrailing.key);
        if (credTrailing.index > 0 || allowFullRewind) {
          trailing = credTrailing;
        }
      }
    }
    if (trailing) {
      // Token ended with another scheme keyword or adjacent credential/header key (e.g. `Bearer ab/Basic <secret>` or `Bearer ab/password=<secret>`):
      // rewind before that keyword so subsequent scheme/header/assignment redactors redact the adjacent credential cleanly!
      const rewindPos = start + prefix.length + trailing.index;
      const beforeTrailing = token.slice(0, trailing.index);
      if (beforeTrailing.length >= minLength && !isPlainEnglishWord(beforeTrailing) && !isPlainWordAssignment(beforeTrailing)) {
        outSpans.push({ start: start + prefix.length, end: rewindPos, replacement: '[REDACTED_TOKEN]', priority: 30 });
      }
      schemeRe.lastIndex = rewindPos;
      continue;
    }
    if (token.length >= minLength && !isPlainEnglishWord(token) && !isPlainWordAssignment(token)) {
      outSpans.push({ start: start + prefix.length, end, replacement: '[REDACTED_TOKEN]', priority: 30 });
    }
  }
}

const SECRET_KEY_TOKENS: ReadonlySet<string> = new Set([
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'bearertoken', 'authtoken',
  'apikey', 'secret', 'secretkey', 'clientsecret', 'password', 'passwd', 'passphrase',
  'privatekey', 'signingkey', 'authorization', 'cookie', 'setcookie', 'credential',
  'credentials', 'cvv', 'cvv2', 'cvc', 'cvc2', 'csc', 'pan', 'cardnumber', 'securitycode', 'cardcode',
]);

const CARD_PARENT_TOKENS: ReadonlySet<string> = new Set([
  'card', 'cards', 'paymentcard', 'paymentcards', 'creditcard', 'creditcards',
  'debitcard', 'debitcards', 'cardmaterial',
]);

const CARD_LEAF_TOKENS: ReadonlySet<string> = new Set([
  'number', 'pan', 'expiry', 'expirymonth', 'expiryyear', 'expmonth', 'expyear',
  'cvv', 'cvv2', 'cvc', 'cvc2', 'csc', 'securitycode', 'cardcode', 'cardholdername', 'ccname',
]);

const PROFILE_KEY_TOKENS: ReadonlySet<string> = new Set([
  'email', 'emailaddress', 'phone', 'phonenumber', 'address', 'homeaddress',
  'shippingaddress', 'billingaddress', 'ssn', 'socialsecuritynumber', 'dateofbirth', 'dob',
]);

/**
 * Fail-closed allowlist of safe metadata field names permitted to carry short string scalars
 * in `telemetry` tier. Every undeclared string field is withheld as `[REDACTED_TEXT]`.
 */
const TELEMETRY_ALLOWED_STRING_KEYS: ReadonlySet<string> = new Set([
  'id', 'sessionid', 'turnid', 'eventid', 'runid', 'stepid', 'nodeid', 'driverid', 'driver',
  'provider', 'providerid', 'model', 'modelid', 'kind', 'type', 'status', 'state', 'phase',
  'action', 'decision', 'riskclass', 'autonomylevel', 'permissionmode', 'hitlprofile',
  'tier', 'scope', 'code', 'stopreason', 'battery', 'batteryid', 'site', 'version',
  'platform', 'arch', 'source', 'surface', 'channel', 'role', 'category', 'severity',
  'toolname', 'method', 'protocol', 'transport', 'currency', 'unit', 'outcome',
  'eventtype', 'metric', 'name',
]);

const TELEMETRY_ALLOWED_SCALAR_KEYS: ReadonlySet<string> = new Set([
  'ok', 'success', 'enabled', 'disabled', 'active', 'count', 'total', 'bytes',
  'tokens', 'inputtokens', 'outputtokens', 'costusd', 'durationms', 'latencyms',
  'exitcode', 'httpstatus', 'retrycount', 'when', 'timestamp', 'at',
  'createdat', 'updatedat', 'startedat', 'finishedat',
]);

const TELEMETRY_ALLOWED_CONTAINER_KEYS: ReadonlySet<string> = new Set([
  'meta', 'metadata', 'usage', 'metrics', 'stats', 'counts', 'timings', 'latency',
  'err', 'error', 'result', 'summary', 'windows', 'tags', 'capabilities', 'limits',
]);

function isSafeTelemetryKeyName(key: string): boolean {
  const norm = normalizeToken(key);
  return TELEMETRY_ALLOWED_STRING_KEYS.has(norm)
    || TELEMETRY_ALLOWED_SCALAR_KEYS.has(norm)
    || TELEMETRY_ALLOWED_CONTAINER_KEYS.has(norm);
}

const SIBLING_KEY_TOKENS: ReadonlySet<string> = new Set([
  'key', 'name', 'field', 'header', 'env', 'var', 'setting', 'configkey', 'secretkey', 'credentialkey',
]);

/** `{ option: '--password', value: '...' }` */
const OPTION_KEY_TOKENS: ReadonlySet<string> = new Set(['option', 'flag', 'arg', 'argument', 'param', 'parameter', 'property', 'variable']);

const SIBLING_VALUE_TOKENS: ReadonlySet<string> = new Set([
  'value', 'val', 'data', 'raw', 'text', 'content', 'newvalue', 'oldvalue', 'previousvalue', 'rawvalue',
]);

/** A log, a trace or a report gets no more of one value than this. */
const MAX_LOGGED_VALUES = 10_000;
const MAX_LOGGED_DEPTH = 8;
/** Everything else is cleaned whole. No real value is nested deeper than this, and for so much the stack has room. */
const MAX_DEPTH = 1_000;

function normalizeToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isPlainEnglishWord(token: string): boolean {
  // Never exempt >=8-char hex tokens (e.g. `deadbeefcafebabe`) as plain English words
  if (token.length >= 8 && /^[a-f0-9]+$/i.test(token)) return false;
  return /^[A-Za-z][a-z]{1,18}$/.test(token) && /[aeiouy]/i.test(token);
}

function shouldRedactSingleUrlUserinfo(scheme: string, userinfo: string): boolean {
  if (userinfo.startsWith('[REDACTED')) return false;
  if (isPlainEnglishWord(userinfo)) return false;
  const lowerScheme = scheme.toLowerCase();
  if (lowerScheme === 'ssh' || lowerScheme === 'sftp') {
    // Preserve ordinary lowercase Unix usernames on ssh/sftp unless token-shaped (hex >= 8 or mixed/long)
    if (/^[a-z][a-z0-9._-]{0,15}$/.test(userinfo) && !/^[a-f0-9]{8,}$/.test(userinfo)) {
      return false;
    }
  }
  return true;
}

/**
 * What a text is looked through for. In a log and for the decision model, passwords on command lines and in named fields are
 * hidden as well. `command`: for the decision model, and all of the text is a command.
 */
type Reading = 'text' | 'log' | 'model' | 'command';

const ONLY_QUOTES_RE = /^["'`\\]*$/;

function findSecretSpans(text: string, secretValues: readonly string[], reading: Reading): readonly RedactionSpan[] {
  // Compute exact-secret spans AND all pattern-redactor spans against the ORIGINAL `text`,
  // then merge overlapping/contained spans in a single pass so short exact secrets (e.g. "test",
  // "pass", "http", "3782") can NEVER splice `[REDACTED]` into the middle of tokens, keywords,
  // URL schemes, or payment cards and defeat downstream pattern redactors.
  const exactSpans = findKnownValues(text, secretValues);

  const patternSpans: RedactionSpan[] = [];
  const scan = new TextScan(text, reading === 'log');
  const code = reading === 'model' || reading === 'command' ? new ShellCode(scan) : undefined;
  /** Adds what `collect` finds. In a command, each value ends where something begins that a shell runs. */
  const add = (isWord: boolean, collect: (outSpans: RedactionSpan[]) => void): void => {
    if (!code) return collect(patternSpans);
    const found: RedactionSpan[] = [];
    collect(found);
    for (const span of found) {
      const start = span.start + (span.quotePrefix === '`' ? 0 : span.quotePrefix?.length ?? 0);
      let { end } = span;
      if (reading === 'command') end = isWord ? code.endOfWord(start, end) : code.endOfText(start, end);
      else if (isWord && span.quotePrefix === undefined) end = scan.endInQuotes(start, start, end);
      const hidden = endSpanAt(text, span, end);
      if (hidden) patternSpans.push(hidden);
    }
  };
  // 1. Embedded URL passwords (`user:pass@`) and single-token URL credentials (`<pat>@`)
  add(false, (out) => collectUrlLoginSpans(text, out, shouldRedactSingleUrlUserinfo));

  // 2. Issuer-prefixed credentials, PEM private keys, and JWTs
  collectIssuedTokenSpans(text, patternSpans);

  // 3. Bearer / Basic auth scheme runs
  collectAuthSchemeSpans(text, BEARER_SCAN_RE, 8, patternSpans);
  collectAuthSchemeSpans(text, BASIC_SCAN_RE, 4, patternSpans);

  // Snapshot pattern value intervals before key-based redactors so a token consumed by an
  // earlier pattern (e.g. `Bearer a1b2c3d4_token: invalid`) is not re-parsed as a credential key.
  const preKeyIntervals = mergeSpanIntervals(patternSpans);

  // 4. Authorization / Cookie headers
  const endOfHeader = (nameStart: number, start: number, lineEnd: number): number => {
    if (reading === 'text') return lineEnd;
    const end = quotedHeaderEnd(text, nameStart, start, lineEnd);
    if (!code || reading !== 'command') return end;
    const endBeforeCode = code.endOfHeader(nameStart, start, end);
    return ONLY_QUOTES_RE.test(text.slice(start, endBeforeCode)) ? start : endBeforeCode;
  };
  collectHeaderSpans(scan, AUTH_HEADER_RE, '[REDACTED_AUTH]', preKeyIntervals, endOfHeader, patternSpans);
  collectHeaderSpans(scan, COOKIE_HEADER_RE, '[REDACTED_COOKIE]', preKeyIntervals, endOfHeader, patternSpans);

  // 5. Explicit credential-named inline assignments (linear O(N), uncapped closed & truncated multiline quotes)
  add(true, (out) => collectAssignmentSpans(scan, preKeyIntervals, out));
  // Where the name is not joined to the value: `<password>...</password>`, `mysql -p...`, `IDENTIFIED BY '...'`
  if (reading !== 'text') {
    add(false, (out) => {
      collectFieldSpans(scan, out);
      collectStatementSpans(scan, out);
      collectPairSpans(text, out);
      collectAnswerSpans(text, out);
    });
    collectCommandSpans(scan, patternSpans, code);
    if (reading !== 'command') collectShellSpansInLines(text, patternSpans);
  }

  // 6. Inline payment card security codes (CVV/CVC/CSC/security code)
  collectSecurityCodeSpans(text, preKeyIntervals, patternSpans);

  // 7. Luhn + IIN payment cards
  collectPaymentCardSpans(text, patternSpans);

  if (reading !== 'command') return mergeSpans(text, [...exactSpans, ...patternSpans]);
  const inWords: RedactionSpan[] = [];
  const running = collectShellSpans(text, inWords);
  const upToCode = patternSpans.flatMap((span) => endSpanAt(text, span, endBeforeCode(running, span.start, span.end)) ?? []);
  return mergeSpans(text, [...exactSpans, ...upToCode, ...inWords]);
}

/** The part of a span in front of `end`, or nothing when only quotes are left. */
function endSpanAt(text: string, span: RedactionSpan, end: number): RedactionSpan | undefined {
  if (end >= span.end || (span.quotePrefix !== undefined && text.slice(end, span.end) === span.quotePrefix)) return span;
  if (ONLY_QUOTES_RE.test(text.slice(span.start, end))) return undefined;
  return { ...span, end, ...(span.quotePrefix === undefined ? {} : { replacement: `${span.quotePrefix}[REDACTED]` }) };
}

function hideSecretsIn(text: string, secretValues: readonly string[], reading: Reading): string {
  return text.length === 0 ? text : applySpans(text, findSecretSpans(text, secretValues, reading));
}

/** Hides the rest of an `Authorization:` or `Cookie:` line, unless it holds only a reference or a placeholder. */
function collectHeaderSpans(
  scan: TextScan,
  headerRe: RegExp,
  replacement: string,
  preKeyIntervals: readonly Interval[],
  endOfHeader: (nameStart: number, start: number, lineEnd: number) => number,
  outSpans: RedactionSpan[],
): void {
  const { text } = scan;
  headerRe.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = headerRe.exec(text)) !== null) {
    const prefix = match[0];
    const keyStart = match.index;
    const start = keyStart + prefix.length;
    const end = endOfHeader(keyStart, start, scan.next(HEADER_END_RE, start));
    headerRe.lastIndex = end;
    if (end === start || overlapsMergedIntervals(keyStart, start, preKeyIntervals)) continue;
    // Hidden before: another mark would say nothing more
    if (scan.isLog && /^\s*\[REDACTED\w*\]\s*$/.test(text.slice(start, end))) continue;
    const name = /^[A-Za-z-]+/.exec(prefix)![0];
    const site = { text, scan, name, nameStart: keyStart, delimiter: ':', tight: prefix.length === name.length + 1 } as const;
    // `Missing cookie: check your browser settings`
    const sentence = scan.isLog || text.slice(start, end).includes('=') ? undefined : readSentence(scan, name, keyStart, start);
    if ((sentence && !sentence.value) || isQuotedCode(text, start, end) || headerReferenceEnd(site, start, end) !== -1) {
      headerRe.lastIndex = start;
      continue;
    }
    outSpans.push({ start, end, replacement, priority: 65 });
  }
}

/** `curl -H "Cookie: sid=1; theme=dark" https://...`: with a quote right in front of its name, a header ends where that is closed. */
function quotedHeaderEnd(text: string, keyStart: number, start: number, lineEnd: number): number {
  const quote = /\\?["'`]$/.exec(text.slice(Math.max(0, keyStart - 2), keyStart))?.[0];
  if (quote === undefined) return lineEnd;
  let at = text.indexOf(quote, start);
  while (at !== -1 && at < lineEnd && text[at - 1] === '\\') at = text.indexOf(quote, at + 1);
  // `"Authorization: Digest username="dan", response="..."` has quotes of its own
  if (at <= start || at >= lineEnd || text[at - 1] === '=') return lineEnd;
  return /^(?:[\s,;)\]}>"'`\\]|$)/.test(text.slice(at + quote.length, at + quote.length + 1)) ? at : lineEnd;
}

/** `Authorization: "Bearer " + token`: a value in quotes that ends as code does is looked at as an assignment. */
function isQuotedCode(text: string, start: number, end: number): boolean {
  const quote = text[start];
  if (quote !== '"' && quote !== "'" && quote !== '`') return false;
  let close = start + 1;
  while (close < end && text[close] !== quote) close += text[close] === '\\' ? 2 : 1;
  return close < end && /^\s*(?:$|[,)}\]+?|]|\.\s|\/\/|;\s*(?:$|\/\/))/.test(text.slice(close + 1, end));
}

/** Mask only card numbers and their security codes, for what a person writes themselves and is kept as written. */
export function redactPaymentCards(text: string): string {
  const spans: RedactionSpan[] = [];
  collectSecurityCodeSpans(text, [], spans);
  collectPaymentCardSpans(text, spans);
  return applySpans(text, mergeSpans(text, spans));
}

/** Mask verified credentials and payment cards in plain text without ever throwing on truncated quotes. */
export function redactLocalText(text: string, secretValues: readonly string[] = []): string {
  return hideSecrets(text, secretValues, 'text');
}

function hideSecrets(text: string, secretValues: readonly string[], reading: Reading): string {
  if (text.length === 0) return text;
  if (!text.includes('\x1b')) {
    return hideSecretsIn(text, secretValues, reading);
  }
  // Inspect the ANSI-stripped ORIGINAL text first so colorized assignments & JSON (`jq -C`, `bat`,
  // `rich`, `pino-pretty`, `grep --color=always`) never let ANSI escape sequences detach keys from
  // their values or break quoted strings, while preserving benign colored text untouched.
  const stripped = stripAnsiSequences(text);
  const redactedStripped = hideSecretsIn(stripped, secretValues, reading);
  if (redactedStripped !== stripped) {
    return redactedStripped;
  }
  let out = redactPayloadBearingAnsiEscapes(text, (payload) => hideSecretsIn(payload, secretValues, reading));
  const hasAnsiSecretValue = secretValues.some((s) => s.length >= 4 && s.includes('\x1b'));
  if (hasAnsiSecretValue) {
    out = hideSecretsIn(out, secretValues, reading);
  }
  return out;
}

/**
 * Mask credentials, cards and passwords on command lines and in named fields, for what the decision model is asked about.
 * `isCommand`: a shell runs the text, so whatever runs in place of a password (`password="$(...)"`) has to stay.
 */
export function redactForModel(text: string, secretValues: readonly string[] = [], isCommand = false): string {
  return hideSecrets(text, secretValues, isCommand ? 'command' : 'model');
}

/** Mask credentials, cards and who the owner is, for logs, traces and support bundles. */
export function redactLogText(text: string, ctx: ExportRedactionContext = {}): string {
  return redactExportText(hideSecrets(text, ctx.secretValues ?? [], 'log'), ctx);
}

/** Mask who the owner is (home directory, username, profile values) for outbound export. */
export function redactExportText(text: string, ctx: ExportRedactionContext = {}): string {
  return hideIdentity(text, Identity.of(ctx), ctx);
}

function hideIdentity(text: string, identity: Identity, ctx: ExportRedactionContext): string {
  const hideIn = (part: string): string => applySpans(part, identity.find(part));
  if (!text.includes('\x1b')) {
    return hideIn(text);
  }
  const stripped = stripAnsiSequences(text);
  const redactedStripped = hideIn(stripped);
  if (redactedStripped !== stripped) {
    return redactedStripped;
  }
  const out = redactPayloadBearingAnsiEscapes(text, hideIn);
  return hasAnsiExportValue(ctx) ? hideIn(out) : out;
}

const hasAnsiExportValue = ({ homeDirectory, userName, profileValues = [] }: ExportRedactionContext): boolean =>
  [homeDirectory, userName, ...profileValues].some((value) => value?.includes('\x1b'));

/** So much of a text `redactExportInSteps` goes through in one step, which takes a few milliseconds. */
export const REDACTION_STEP_CHARS = 64 * 1024;

/** `redactExportText` for a text that may be very long: something else can be done after each step. */
export function* redactExportInSteps(text: string, ctx: ExportRedactionContext = {}): Generator<void, string> {
  if (text.length <= REDACTION_STEP_CHARS || hasAnsiExportValue(ctx)) return redactExportText(text, ctx);
  const cleaner = new TextCleaner();
  let cleaned = '';
  for (let at = 0; at < text.length; at += REDACTION_STEP_CHARS) {
    cleaned += cleaner.next(text.slice(at, at + REDACTION_STEP_CHARS), ctx);
    yield;
  }
  cleaned += cleaner.rest(ctx);
  if (cleaner.hasHidden || !text.includes('\x1b')) return cleaned;
  // Nothing is hidden in what can be read, so the escape sequences stay, without what is hidden inside them.
  let out = '';
  for (let at = 0; at < text.length;) {
    const piece = text.slice(at, at + REDACTION_STEP_CHARS);
    const end = at + piece.length === text.length ? piece.length : openEscapeIn(piece);
    out += redactPayloadBearingAnsiEscapes(piece.slice(0, end), (payload) => redactExportText(payload, ctx));
    at += end;
    yield;
  }
  return out;
}

function redactTextOfTier(text: string, tier: RedactionTier, ctx: ExportRedactionContext, { identity }: RedactionBudget): string {
  if (tier === 'local') return redactLocalText(text, ctx.secretValues);
  if (tier === 'model') return redactForModel(text, ctx.secretValues);
  return tier === 'export' ? hideIdentity(text, identity, ctx) : redactLogText(text, ctx);
}

function splitKeyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .split(/[\s.\[\]\/:_-]+/)
    .map((part) => part.toLowerCase().replace(/[^a-z0-9]/g, ''))
    .filter(Boolean);
}

/** `DB_PASS` of `env.DB_PASS`. */
function leafName(key: string): string {
  return key.split(/[.[\]/:\s]+/).filter(Boolean).at(-1) ?? '';
}

/** Whether a value is secret by its look, where its name alone does not tell for certain. */
function isLikelySecret(key: string, value: unknown): boolean {
  if (typeof value !== 'string' || value === '') return false;
  const name = leafName(key);
  const strength = nameStrength(name);
  return strength !== undefined && !isEmptyContent(value) && isSecretContent(strength, name, value);
}

function classifyKey(
  key: string,
  pathPrefix: readonly string[],
  tier: RedactionTier,
): 'secret' | 'profile' | 'telemetry-text' | undefined {
  const segs = [...pathPrefix, ...key.split(/[.\[\]\/:]+/).filter(Boolean)].map(normalizeToken).filter(Boolean);
  const leaf = segs.at(-1);
  const words = splitKeyWords(key);
  const lastWord = words.at(-1);
  const lastTwoWords = words.length >= 2 ? `${words[words.length - 2]!}${lastWord!}` : undefined;
  if (tier !== 'export') {
    if (leaf && SECRET_KEY_TOKENS.has(leaf)) return 'secret';
    if (lastWord && SECRET_KEY_TOKENS.has(lastWord)) return 'secret';
    if (lastTwoWords && SECRET_KEY_TOKENS.has(lastTwoWords)) return 'secret';
    if ((leaf && CARD_LEAF_TOKENS.has(leaf)) || (lastWord && CARD_LEAF_TOKENS.has(lastWord)) || (lastTwoWords && CARD_LEAF_TOKENS.has(lastTwoWords))) {
      const parentWords = [...pathPrefix.flatMap(splitKeyWords), ...words.slice(0, -1)];
      for (let i = 0; i < segs.length - 1; i += 1) {
        if (CARD_PARENT_TOKENS.has(segs[i]!)) return 'secret';
      }
      for (const pw of parentWords) {
        if (CARD_PARENT_TOKENS.has(pw)) return 'secret';
      }
    }
    const flat = normalizeToken(key);
    if (SECRET_KEY_TOKENS.has(flat) || nameStrength(leafName(key)) === 'always') return 'secret';
  }
  if (tier !== 'local' && tier !== 'model' && ((leaf && PROFILE_KEY_TOKENS.has(leaf)) || (lastWord && PROFILE_KEY_TOKENS.has(lastWord)) || (lastTwoWords && PROFILE_KEY_TOKENS.has(lastTwoWords)))) {
    return 'profile';
  }
  if (tier === 'telemetry' && (!leaf || !TELEMETRY_ALLOWED_STRING_KEYS.has(leaf))) return 'telemetry-text';
  return undefined;
}

function isNamedLikeSecret(name: string, value: string): boolean {
  return classifyKey(name, [], 'local') === 'secret' || isLikelySecret(name, value);
}

/** The password and the keys in an address like `postgres://user:…@host/db?api_key=…`, as they are written and as they are read. */
export function secretValuesInAddress(address: string): string[] {
  if (!address.includes('://') || !URL.canParse(address)) return [];
  const { protocol, username, password, searchParams } = new URL(address);
  // On the web a name without a password is a key; the user name of a database is none.
  const isKey = !password && /^https?:$/.test(protocol) && shouldRedactSingleUrlUserinfo(protocol.slice(0, -1), username);
  return [
    ...(password ? [password, new URLSearchParams(`p=${password.replaceAll('+', '%2B')}`).get('p') ?? ''] : []),
    ...(isKey ? [username] : []),
    ...[...searchParams].flatMap(([name, value]) => (isNamedLikeSecret(name, value) ? [value, encodeURIComponent(value)] : [])),
  ].filter(Boolean);
}

/**
 * The keys among the headers, variables, arguments and address that a service or program is called with, for
 * `redactKnownValues` to hide in what it answers.
 */
export function secretValuesIn(named: Readonly<Record<string, string | undefined>>, address?: string): string[] {
  const out = Object.entries(named).flatMap(([name, value = '']) =>
    isNamedLikeSecret(name, value) ? [value, value.replace(/^(?:Bearer|Basic|Token|ApiKey)\s+/i, '')] : secretValuesInAddress(value));
  if (address !== undefined && URL.canParse(address)) out.push(...secretValuesInAddress(address), new URL(address).search.slice(1));
  return out.filter(Boolean);
}

/**
 * What stands in the list of known values of a log for the address of a server, whose name is no secret. The name stays
 * readable wherever the address stands in a text; its login, its path and what follows are hidden, and the keys in it everywhere.
 */
export const knownValuesOfAddress = (address: string): string[] =>
  [...new Set([...readableAddress(address), ...secretValuesInAddress(address.trim())])];

function isBinaryLike(value: object): boolean {
  return ArrayBuffer.isView(value) || value instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer);
}

function tryUnboxPrimitive(value: object): { readonly unboxed: true; readonly primitive: string | number | boolean } | { readonly unboxed: false } {
  try {
    if (utilTypes.isStringObject(value)) {
      return { unboxed: true, primitive: String.prototype.valueOf.call(value) };
    }
    if (utilTypes.isNumberObject(value)) {
      return { unboxed: true, primitive: Number.prototype.valueOf.call(value) };
    }
    if (utilTypes.isBooleanObject(value)) {
      return { unboxed: true, primitive: Boolean.prototype.valueOf.call(value) };
    }
  } catch {
    return { unboxed: false };
  }
  return { unboxed: false };
}

function allocateUniqueOutputKey(
  target: Record<string, unknown>,
  baseKey: string,
  nextSuffixByBase: Map<string, number>,
): string {
  if (!Object.prototype.hasOwnProperty.call(target, baseKey)) return baseKey;
  let idx = nextSuffixByBase.get(baseKey) ?? 2;
  while (Object.prototype.hasOwnProperty.call(target, `${baseKey}_${idx}`)) idx += 1;
  nextSuffixByBase.set(baseKey, idx + 1);
  return `${baseKey}_${idx}`;
}

function readOwnSafeDataProperty(record: object, key: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    const desc = Object.getOwnPropertyDescriptor(record, key);
    if (!desc) return { ok: false };
    if (!('value' in desc) || desc.get !== undefined || desc.set !== undefined) return { ok: false };
    return { ok: true, value: desc.value };
  } catch {
    return { ok: false };
  }
}

function readSafeErrorName(err: Error): { readonly ok: boolean; readonly value: unknown } {
  const ownDesc = readOwnSafeDataProperty(err, 'name');
  if (ownDesc.ok) return ownDesc;
  // If the Error instance defines an own getter/accessor for 'name', fail closed instead of invoking it!
  if (Object.prototype.hasOwnProperty.call(err, 'name')) return { ok: false, value: undefined };
  try {
    let proto: object | null = Object.getPrototypeOf(err) as object | null;
    let hops = 0;
    while (proto !== null && hops < 16) {
      hops += 1;
      if (utilTypes.isProxy(proto)) return { ok: false, value: undefined };
      const desc = readOwnSafeDataProperty(proto, 'name');
      if (desc.ok && typeof desc.value === 'string') return desc;
      proto = Object.getPrototypeOf(proto) as object | null;
    }
  } catch {
    return { ok: false, value: undefined };
  }
  return { ok: true, value: Error.prototype.name };
}

interface RedactionBudget {
  nodes: number;
  readonly maxNodes: number;
  readonly maxDepth: number;
  /** Something in it was nested deeper than that, and is left out. */
  isCut: boolean;
  readonly seen: WeakSet<object>;
  readonly identity: Identity;
  /** The names of fields looked at so far, for an export: there a name says the same wherever it stands. */
  readonly names: Map<string, FieldName>;
}

interface FieldName {
  /** The name itself, cleaned. */
  readonly safe: string;
  readonly norm: string;
  readonly kind: ReturnType<typeof classifyKey>;
}

const isForLogs = (tier: RedactionTier): boolean => tier === 'log' || tier === 'telemetry';
/** Whether passwords are hidden that only the words in front of them show as such. */
const readsCommands = (tier: RedactionTier): boolean => tier === 'log' || tier === 'model';

/** Fields that hold what a shell runs. */
const SHELL_TEXT_KEYS: ReadonlySet<string> = new Set(['command', 'cmd', 'commandline', 'shellcommand', 'bash', 'shell']);

/** The program that the lists in an object are for: `{ command: 'curl', args: [...] }`. */
function programIn(value: object): string | undefined {
  for (const key of ['command', 'cmd', 'program', 'executable', 'file', 'bin', 'binary', 'name']) {
    const field = readOwnSafeDataProperty(value, key);
    if (field.ok && typeof field.value === 'string') return field.value;
  }
  return undefined;
}

const budgetOf = (tier: RedactionTier, ctx: ExportRedactionContext): RedactionBudget => ({
  nodes: 0,
  maxNodes: isForLogs(tier) ? MAX_LOGGED_VALUES : Infinity,
  maxDepth: isForLogs(tier) ? MAX_LOGGED_DEPTH : MAX_DEPTH,
  isCut: false,
  seen: new WeakSet<object>(),
  identity: Identity.of(ctx),
  names: new Map(),
});

function readFieldName(name: string, tier: RedactionTier, ctx: ExportRedactionContext, pathPrefix: readonly string[], budget: RedactionBudget): FieldName {
  const known = budget.names.get(name);
  if (known) return known;
  const read = { safe: redactTextOfTier(name, tier, ctx, budget), norm: normalizeToken(name), kind: classifyKey(name, pathPrefix, tier) };
  if (tier === 'export') budget.names.set(name, read);
  return read;
}

/** Cleans what stands at a place of an array or an object. */
type CleanInner = (inner: unknown, pathPrefix: readonly string[], place: string | number) => unknown;

/** Stands for an array or an object of which each part has to be cleaned. */
const HAS_PARTS = Symbol('has parts');

function redactValueInternal(
  value: unknown,
  tier: RedactionTier,
  ctx: ExportRedactionContext,
  depth: number,
  pathPrefix: readonly string[],
  budget: RedactionBudget,
): unknown {
  const cleaned = redactSingle(value, tier, ctx, depth, pathPrefix, budget);
  if (cleaned !== HAS_PARTS) return cleaned;
  const holder = value as object;
  if (budget.seen.has(holder)) return '[CIRCULAR]';
  budget.seen.add(holder);
  try {
    return redactParts(holder, tier, ctx, pathPrefix, budget, (inner, prefix) => redactValueInternal(inner, tier, ctx, depth + 1, prefix, budget));
  } finally {
    budget.seen.delete(holder);
  }
}

/** How far the first line in an array or an object is indented. */
const INDENT_RE = /^[{[]\r?\n([ \t]+)/;

/** Whether a text says the same as some JSON that was written without blanks. */
function isJsonOf(text: string, json: string): boolean {
  try {
    return JSON.stringify(parseJsonExactly(text.trim())) === json;
  } catch {
    return false;
  }
}

/** Everything but what an array or an object holds. */
function redactSingle(
  value: unknown,
  tier: RedactionTier,
  ctx: ExportRedactionContext,
  depth: number,
  pathPrefix: readonly string[],
  budget: RedactionBudget,
): unknown {
  budget.nodes += 1;
  if (budget.nodes > budget.maxNodes) return '[REDACTED_TRUNCATED]';

  if (typeof value === 'string') {
    // Telemetry tier is fail-closed BEFORE any JSON parsing: undeclared/top-level strings are withheld immediately
    if (tier === 'telemetry') {
      const leaf = pathPrefix.at(-1);
      if (pathPrefix.length === 0 || !leaf || !TELEMETRY_ALLOWED_STRING_KEYS.has(normalizeToken(leaf))) {
        return '[REDACTED_TEXT]';
      }
      const trimmed = value.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        return '[REDACTED_TEXT]';
      }
      return redactLogText(value, ctx);
    }
    const trimmed = value.trim();
    if (depth < 4 && value.length <= 65_536 && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
      const wasCut = budget.isCut;
      budget.isCut = false;
      try {
        const parsed = parseJsonExactly(trimmed);
        const safe = redactValueInternal(parsed, tier, ctx, depth + 1, pathPrefix, budget);
        const cleaned = JSON.stringify(safe);
        // With nothing to take out, or when it couldn't be gone through whole, it is cleaned as the text that was written.
        if (isForLogs(tier) || (!budget.isCut && cleaned !== JSON.stringify(parsed))) {
          if (tier !== 'export') return cleaned;
          const written = redactTextOfTier(value, tier, ctx, budget);
          // Anew only when something would stay readable in the text, such as a field of the profile.
          return isJsonOf(written, cleaned) ? written : value.replace(trimmed, () => JSON.stringify(safe, null, INDENT_RE.exec(trimmed)?.[1]));
        }
      } catch {
        // Not valid JSON; treat as ordinary text.
      } finally {
        budget.isCut = wasCut;
      }
    }
    return redactTextOfTier(value, tier, ctx, budget);
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || isLongNumber(value)) return value;
  if (typeof value === 'undefined') return undefined;
  if (depth >= budget.maxDepth) {
    budget.isCut = true;
    return '[...]';
  }
  if (typeof value !== 'object') return '[REDACTED]';

  // Fail closed on Proxy objects (arbitrary traps)
  if (utilTypes.isProxy(value)) return '[REDACTED]';

  if (value instanceof ShellText) {
    const shown = redactForModel(value.text, ctx.secretValues, true);
    return tier === 'model' ? shown : redactLogText(shown, ctx);
  }

  // Fail closed on binary buffers (never dump byte indices!)
  if (isBinaryLike(value)) return '[REDACTED_BINARY]';

  // Unbox boxed primitives (`new String(...)`, `new Number(...)`, `new Boolean(...)`)
  const unboxed = tryUnboxPrimitive(value);
  if (unboxed.unboxed) {
    return redactValueInternal(unboxed.primitive, tier, ctx, depth, pathPrefix, budget);
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? '[INVALID_DATE]' : value.toISOString();
  }

  if (value instanceof Error) {
    const errOut = Object.create(null) as Record<string, unknown>;
    const readErrorField = (prop: 'name' | 'message' | 'stack', fallback?: unknown): { readonly ok: boolean; readonly value: unknown } => {
      const ownDesc = readOwnSafeDataProperty(value, prop);
      if (ownDesc.ok) return ownDesc;
      // If the Error subclass defines an own getter/accessor for this property, fail closed instead of invoking it!
      if (Object.prototype.hasOwnProperty.call(value, prop)) return { ok: false, value: undefined };
      return { ok: true, value: fallback };
    };
    const nameField = readSafeErrorName(value);
    const msgField = readErrorField('message', '');
    const stackField = readErrorField('stack', undefined);
    errOut['name'] = !nameField.ok
      ? '[REDACTED]'
      : typeof nameField.value === 'string'
        ? redactValueInternal(nameField.value, tier, ctx, depth + 1, [...pathPrefix, 'name'], budget)
        : 'Error';
    errOut['message'] = !msgField.ok
      ? '[REDACTED]'
      : typeof msgField.value === 'string'
        ? (tier === 'telemetry' ? '[REDACTED_TEXT]' : redactTextOfTier(msgField.value, tier, ctx, budget))
        : '[REDACTED]';
    if (stackField.ok && typeof stackField.value === 'string' && tier !== 'telemetry') {
      errOut['stack'] = redactTextOfTier(stackField.value, tier, ctx, budget);
    }
    return errOut;
  }

  return HAS_PARTS;
}

/** An array or an object with each part cleaned by `cleanInner`, but for what its name already hides. */
function redactParts(
  value: object,
  tier: RedactionTier,
  ctx: ExportRedactionContext,
  pathPrefix: readonly string[],
  budget: RedactionBudget,
  cleanInner: CleanInner,
): unknown {
  if (Array.isArray(value)) {
    const remaining = budget.maxNodes - budget.nodes;
    if (remaining <= 0 || value.length > remaining) {
      budget.nodes = budget.maxNodes + 1;
      return '[REDACTED_TRUNCATED]';
    }
    const nextPrefix = tier === 'telemetry' ? [...pathPrefix, '[]'] : pathPrefix;
    const entries = readsCommands(tier) ? hidePasswordsInList(markShellText(value), { isSecret: isNamedLikeSecret }) : value;
    const arrOut: unknown[] = [];
    const setSafeIndex = (idx: number, elem: unknown): void => {
      Object.defineProperty(arrOut, idx, {
        value: elem,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    };
    for (let i = 0; i < entries.length; i += 1) {
      if (budget.nodes >= budget.maxNodes) {
        setSafeIndex(arrOut.length, '[REDACTED_TRUNCATED]');
        break;
      }
      let desc: PropertyDescriptor | undefined;
      try {
        desc = Object.getOwnPropertyDescriptor(entries, i);
      } catch {
        budget.nodes += 1;
        setSafeIndex(arrOut.length, '[REDACTED]');
        continue;
      }
      if (!desc) {
        // Sparse hole: skip prototype lookup so inherited getters/values are never read.
        budget.nodes += 1;
        setSafeIndex(arrOut.length, undefined);
        continue;
      }
      if (!('value' in desc) || desc.get !== undefined || desc.set !== undefined) {
        // Own accessor at array index: fail closed without invoking getter.
        budget.nodes += 1;
        setSafeIndex(arrOut.length, '[REDACTED]');
        continue;
      }
      setSafeIndex(arrOut.length, cleanInner(desc.value, nextPrefix, arrOut.length));
    }
    return arrOut;
  }

  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return '[REDACTED]';
  }
  const remainingKeys = budget.maxNodes - budget.nodes;
  if (remainingKeys <= 0 || keys.length > remainingKeys) {
    budget.nodes = budget.maxNodes + 1;
    return '[REDACTED_TRUNCATED]';
  }

  let siblingSecret = false;
  let siblingProfile = false;
  const siblingNames: string[] = [];
  const siblingPrefixes: string[][] = [];
  for (const k of keys) {
    const norm = budget.names.get(k)?.norm ?? normalizeToken(k);
    const prop = readOwnSafeDataProperty(value, k);
    if (!prop.ok) continue;
    const v = prop.value;
    if (tier !== 'export' && norm === 'secret' && v === true) {
      siblingSecret = true;
      break;
    }
    if (typeof v === 'string' && (SIBLING_KEY_TOKENS.has(norm) || (readsCommands(tier) && OPTION_KEY_TOKENS.has(norm)))) {
      if (readsCommands(tier) && /^--?[A-Za-z]/.test(v) && strengthOfOption(v.replace(/^-+/, '')) === undefined) continue;
      const kind = classifyKey(v, pathPrefix, tier);
      if (kind === 'secret') {
        siblingSecret = true;
        break;
      }
      if (kind === 'profile') siblingProfile = true;
      siblingNames.push(v);
      const parts = v.split(/[.\[\]\/:]+/).filter(Boolean);
      if (parts.length > 0 && siblingPrefixes.length < 10) siblingPrefixes.push(parts);
    }
  }

  const nextPrefixOf = (key: string, isSiblingVal: boolean): readonly string[] => {
    // For an export the names around a value say nothing about it.
    if (tier === 'export') return pathPrefix;
    return [...pathPrefix, ...(isSiblingVal && siblingPrefixes.length > 0 ? siblingPrefixes.flat() : key.split(/[.\[\]\/:]+/).filter(Boolean))];
  };

  const program = readsCommands(tier) ? programIn(value) : undefined;
  const out = Object.create(null) as Record<string, unknown>;
  const nextSuffixByBase = new Map<string, number>();
  for (const k of keys) {
    if (budget.nodes >= budget.maxNodes) {
      budget.nodes = budget.maxNodes + 1;
      const truncKey = allocateUniqueOutputKey(out, '[REDACTED_TRUNCATED]', nextSuffixByBase);
      Object.defineProperty(out, truncKey, {
        value: '[REDACTED_TRUNCATED]',
        enumerable: true,
        writable: true,
        configurable: true,
      });
      break;
    }
    const prop = readOwnSafeDataProperty(value, k);
    const { safe: rawSafeKey, norm, kind: directKind } = readFieldName(k, tier, ctx, pathPrefix, budget);
    // In telemetry tier, undeclared object keys are withheld as [REDACTED_KEY] so free-text keys cannot smuggle user content
    const telemetryKeyAllowed = tier !== 'telemetry' || isSafeTelemetryKeyName(k);
    const baseSafeKey = telemetryKeyAllowed ? rawSafeKey : '[REDACTED_KEY]';
    const safeKey = allocateUniqueOutputKey(out, baseSafeKey, nextSuffixByBase);
    // In an export only the owner's folder or name was taken out of it, which says nothing about the value.
    const keyRedacted = tier !== 'export' && rawSafeKey !== k;
    const isSiblingVal = SIBLING_VALUE_TOKENS.has(norm);

    let safeVal: unknown;
    if (!prop.ok) {
      budget.nodes += 1;
      safeVal = '[REDACTED]';
    } else {
      const v = prop.value;
      if (
        keyRedacted || directKind === 'secret' || (isSiblingVal && siblingSecret)
        || (tier !== 'export' && (isLikelySecret(k, v) || (isSiblingVal && siblingNames.some((name) => isLikelySecret(name, v)))))
      ) {
        budget.nodes += 1;
        safeVal = '[REDACTED]';
      } else if (directKind === 'profile' || (siblingProfile && isSiblingVal)) {
        budget.nodes += 1;
        safeVal = '[REDACTED_PROFILE]';
      } else if (tier === 'telemetry' && !telemetryKeyAllowed) {
        budget.nodes += 1;
        // Non-allowlisted telemetry keys withhold strings and nested subtrees fail-closed;
        // preserve only safe non-identifying scalar primitives or explicit binary/proxy markers.
        if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
          safeVal = v;
        } else if (typeof v === 'object' && v !== null && utilTypes.isProxy(v)) {
          safeVal = '[REDACTED]';
        } else if (typeof v === 'object' && v !== null && isBinaryLike(v)) {
          safeVal = '[REDACTED_BINARY]';
        } else {
          safeVal = '[REDACTED_TEXT]';
        }
      } else if (directKind === 'telemetry-text' && typeof v === 'string') {
        budget.nodes += 1;
        safeVal = '[REDACTED_TEXT]';
      } else if (tier === 'telemetry' && TELEMETRY_ALLOWED_SCALAR_KEYS.has(norm) && !(typeof v === 'number' || typeof v === 'boolean' || v === null || v === undefined || v instanceof Date)) {
        budget.nodes += 1;
        if (typeof v === 'object' && v !== null && utilTypes.isProxy(v)) {
          safeVal = '[REDACTED]';
        } else if (typeof v === 'object' && v !== null && isBinaryLike(v)) {
          safeVal = '[REDACTED_BINARY]';
        } else {
          safeVal = '[REDACTED_TEXT]';
        }
      } else if (
        tier === 'telemetry'
        && TELEMETRY_ALLOWED_STRING_KEYS.has(norm)
        && !TELEMETRY_ALLOWED_CONTAINER_KEYS.has(norm)
        && !(typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null || v === undefined)
      ) {
        budget.nodes += 1;
        // String-only allowlisted telemetry keys must never accept arrays or objects (prevents `{ status: ['raw prompt'] }` or `{ status: { status: 'leaked' } }`)
        if (typeof v === 'object' && v !== null && utilTypes.isProxy(v)) {
          safeVal = '[REDACTED]';
        } else if (typeof v === 'object' && v !== null && isBinaryLike(v)) {
          safeVal = '[REDACTED_BINARY]';
        } else {
          safeVal = '[REDACTED_TEXT]';
        }
      } else {
        let inner = v;
        if (program !== undefined && Array.isArray(v)) inner = hidePasswordsInList(markShellText(v, program), { isSecret: isNamedLikeSecret, program });
        else if (readsCommands(tier) && typeof v === 'string' && SHELL_TEXT_KEYS.has(norm) && !/^\s*[{[]/.test(v)) inner = new ShellText(v);
        safeVal = cleanInner(inner, nextPrefixOf(k, isSiblingVal), safeKey);
      }
    }

    Object.defineProperty(out, safeKey, {
      value: safeVal,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/**
 * Structurally redact any JSON-compatible value according to tier (`local`, `export`, `log`, `telemetry`). Only a log or
 * telemetry gets no more than the beginning of a very large one.
 */
export function redactValue(
  value: unknown,
  tier: RedactionTier,
  ctx: ExportRedactionContext = {},
  depth = 0,
  pathPrefix: readonly string[] = [],
): unknown {
  return redactValueInternal(value, tier, ctx, depth, pathPrefix, budgetOf(tier, ctx));
}

/** `redactValue` for an export that may be very long: something else can be done after each step. */
export function redactValueInSteps(value: unknown, ctx: ExportRedactionContext = {}): Generator<void, unknown> {
  return redactInSteps(value, ctx, 0, budgetOf('export', ctx));
}

/** Steps are small enough when what is nested deeper is cleaned at once. */
const MAX_STEPPED_DEPTH = 5;

function* redactInSteps(value: unknown, ctx: ExportRedactionContext, depth: number, budget: RedactionBudget): Generator<void, unknown> {
  if (typeof value === 'string' && value.length > REDACTION_STEP_CHARS) return yield* redactExportInSteps(value, ctx);
  if (depth > MAX_STEPPED_DEPTH) return redactValueInternal(value, 'export', ctx, depth, [], budget);
  const cleaned = redactSingle(value, 'export', ctx, depth, [], budget);
  if (cleaned !== HAS_PARTS) return cleaned;
  const holder = value as object;
  if (budget.seen.has(holder)) return '[CIRCULAR]';
  budget.seen.add(holder);
  try {
    const parts: Array<{ readonly inner: unknown; readonly place: string | number }> = [];
    const out = redactParts(holder, 'export', ctx, [], budget, (inner, _prefix, place) => { parts.push({ inner, place }); });
    for (const { inner, place } of parts) {
      Reflect.set(out as object, place, yield* redactInSteps(inner, ctx, depth + 1, budget));
      yield;
    }
    return out;
  } finally {
    budget.seen.delete(holder);
  }
}

export {
  copyExactly,
  fromScriptValue,
  isLongNumber,
  longNumbersAsText,
  numberForJson,
  parseJsonExactly,
  roundLongNumbers,
  toScriptValue,
  type LongNumber,
} from './exact-json.ts';
export { redactKnownValues } from './known-values.ts';
export { dropLinkTracking, readHistoryUrl } from './links.ts';
export { cleanForLog, cleanLogOutput, goOnAfterErrors, hideInLogs, keepLogOffScreen } from './log-output.ts';
export { TextCleaner, type CleanedPlace } from './text-cleaner.ts';
export {
  CardMaterialRedactor,
  digitRuns,
  safeDecodePercent,
  type CardDataHider,
  type CardFieldGuard,
  type DigitGroup,
  type LiveCardFillBinding,
} from './card-redaction.ts';
