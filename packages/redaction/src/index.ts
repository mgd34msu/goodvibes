/**
 * Clean 3-tier redactor for GoodVibes Next:
 *
 *  1. `local`     — Masks verified credentials and payment card material ONLY.
 *                   NEVER hides the owner's `/home/<user>` path or username, and
 *                   NEVER collapses normal truncated code/JSON into `[REDACTED]`.
 *  2. `export`    — Everything in `local` PLUS owner-profile fields and home-dir /
 *                   OS-username anonymization for text leaving the owner's machine.
 *  3. `telemetry` — Metadata and counters only; withholds all free-text fields
 *                   (`prompt`, `response`, `content`, `stdout`, `args`, etc.) as
 *                   `[REDACTED_TEXT]`.
 */

export type RedactionTier = 'local' | 'export' | 'telemetry';

export interface ExportRedactionContext {
  readonly homeDirectory?: string | undefined;
  readonly userName?: string | undefined;
  readonly profileValues?: readonly string[] | undefined;
  readonly secretValues?: readonly string[] | undefined;
}

const ISSUER_PATTERNS: ReadonlyArray<{ readonly pattern: RegExp; readonly replacement: string }> = [
  { pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/g, replacement: '[REDACTED_GITHUB_TOKEN]' },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{36,}\b/g, replacement: '[REDACTED_GITHUB_TOKEN]' },
  { pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/g, replacement: '[REDACTED_GITLAB_TOKEN]' },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{24,}\b/g, replacement: '[REDACTED_SLACK_TOKEN]' },
  { pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, replacement: '[REDACTED_AWS_KEY]' },
  { pattern: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g, replacement: '[REDACTED_API_KEY]' },
  { pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g, replacement: '[REDACTED_API_KEY]' },
  { pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|[\s\S]*$)/g, replacement: '[REDACTED_PRIVATE_KEY]' },
  { pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replacement: '[REDACTED_JWT]' },
];

const BEARER_RE = /\b(Bearer\s+)([A-Za-z0-9._~+/-]{16,}=*)/gi;

const SECRET_KEY_TOKENS: ReadonlySet<string> = new Set([
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'bearertoken', 'authtoken',
  'apikey', 'secret', 'secretkey', 'clientsecret', 'password', 'passwd', 'passphrase',
  'privatekey', 'signingkey', 'authorization', 'cookie', 'setcookie', 'credential',
  'credentials', 'cvv', 'cvc', 'csc', 'pan', 'cardnumber', 'securitycode',
]);

const CARD_PARENT_TOKENS: ReadonlySet<string> = new Set([
  'card', 'cards', 'paymentcard', 'paymentcards', 'creditcard', 'creditcards',
  'debitcard', 'debitcards', 'cardmaterial',
]);

const CARD_LEAF_TOKENS: ReadonlySet<string> = new Set([
  'number', 'pan', 'expiry', 'expirymonth', 'expiryyear', 'expmonth', 'expyear',
  'cvv', 'cvc', 'csc', 'securitycode', 'cardholdername', 'ccname',
]);

const PROFILE_KEY_TOKENS: ReadonlySet<string> = new Set([
  'email', 'emailaddress', 'phone', 'phonenumber', 'address', 'homeaddress',
  'shippingaddress', 'billingaddress', 'ssn', 'socialsecuritynumber', 'dateofbirth', 'dob',
]);

const TELEMETRY_FREE_TEXT_TOKENS: ReadonlySet<string> = new Set([
  'prompt', 'response', 'content', 'body', 'text', 'stdout', 'stderr', 'output',
  'command', 'cmd', 'args', 'arguments', 'toolinput', 'preview', 'message', 'messages',
  'summary', 'detail', 'title', 'task', 'query', 'path', 'filepath',
]);

const SIBLING_KEY_TOKENS: ReadonlySet<string> = new Set([
  'key', 'name', 'field', 'header', 'env', 'var', 'setting', 'configkey', 'secretkey', 'credentialkey',
]);

const SIBLING_VALUE_TOKENS: ReadonlySet<string> = new Set([
  'value', 'val', 'data', 'raw', 'text', 'content', 'newvalue', 'oldvalue', 'previousvalue', 'rawvalue',
]);

function normalizeToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function luhnValid(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function matchesPaymentCardIin(digits: string): boolean {
  const len = digits.length;
  // Visa: 4xxx (13, 16, or 19 digits)
  if (digits.startsWith('4') && (len === 13 || len === 16 || len === 19)) return true;
  // Mastercard: 51-55 or 2221-2720 (16 digits)
  if (len === 16) {
    const p2 = Number.parseInt(digits.slice(0, 2), 10);
    const p4 = Number.parseInt(digits.slice(0, 4), 10);
    if ((p2 >= 51 && p2 <= 55) || (p4 >= 2221 && p4 <= 2720)) return true;
  }
  // Amex: 34 or 37 (15 digits)
  if (len === 15 && (digits.startsWith('34') || digits.startsWith('37'))) return true;
  // Discover: 6011, 65, 644-649 (16 or 19 digits)
  if ((len === 16 || len === 19) && (digits.startsWith('6011') || digits.startsWith('65') || /^64[4-9]/.test(digits))) return true;
  // JCB: 3528-3589 (16-19 digits)
  if (len >= 16 && len <= 19) {
    const p4 = Number.parseInt(digits.slice(0, 4), 10);
    if (p4 >= 3528 && p4 <= 3589) return true;
  }
  // Diners Club: 300-305, 36, 38 (14-16 digits)
  if (len >= 14 && len <= 16 && (/^30[0-5]/.test(digits) || digits.startsWith('36') || digits.startsWith('38'))) return true;
  // UnionPay: 62 (16-19 digits)
  if (len >= 16 && len <= 19 && digits.startsWith('62')) return true;
  return false;
}

function redactPaymentCards(text: string): string {
  return text.replace(/\b(?:\d[ -]?){13,19}\b/g, (match) => {
    const digits = match.replace(/[ -]/g, '');
    return matchesPaymentCardIin(digits) && luhnValid(digits) ? '[REDACTED_CARD]' : match;
  });
}

function isPlainEnglishWord(token: string): boolean {
  return /^[A-Za-z][a-z]{1,18}$/.test(token) && /[aeiouy]/i.test(token);
}

/** Mask verified credentials and payment cards in plain text without ever throwing on truncated quotes. */
export function redactLocalText(text: string, secretValues: readonly string[] = []): string {
  if (text.length === 0) return text;
  let out = text;
  if (secretValues.length > 0) {
    const sortedSecrets = [...secretValues].filter((s) => s.length >= 6).sort((a, b) => b.length - a.length);
    for (const secret of sortedSecrets) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  for (const { pattern, replacement } of ISSUER_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  out = out.replace(BEARER_RE, (full, prefix: string, token: string) =>
    isPlainEnglishWord(token) ? full : `${prefix}[REDACTED_TOKEN]`,
  );
  // Explicit credential-named inline assignments (idempotent on all [REDACTED_*] tokens, handles bare api_key=... and JSON-quoted "api_key": "...")
  out = out.replace(
    /((?:["'])?\b(?:api[_-]?key|password|passwd|passphrase|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|secret[_-]?key)\b(?:["'])?\s*[:=]\s*)(?:\[REDACTED(?:_[A-Z]+)*\][^\s,;}\]]*|"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}\]]+)/gi,
    '$1[REDACTED]',
  );
  // Inline payment card security codes (CVV/CVC/CSC/security code)
  out = out.replace(
    /((?:["'])?\b(?:cvv2?|cvc2?|csc|security[\s_-]?code|card[\s_-]?code)\b(?:["'])?\s*[:=]\s*)(?:"\d{3,4}"|'\d{3,4}'|\d{3,4}(?!\d))/gi,
    '$1[REDACTED_CVV]',
  );
  out = redactPaymentCards(out);
  return out;
}

/** Mask credentials/cards PLUS owner identity (home directory, username, profile values) for outbound export. */
export function redactExportText(text: string, ctx: ExportRedactionContext = {}): string {
  let out = redactLocalText(text, ctx.secretValues);
  // Mask longer/specific profile values (e.g. email addresses) BEFORE shorter username tokens, case-insensitively.
  if (ctx.profileValues) {
    const sorted = [...ctx.profileValues].filter((v) => v.length >= 2).sort((a, b) => b.length - a.length);
    for (const val of sorted) {
      const escaped = escapeRegExp(val);
      const re = val.length <= 4
        ? new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'gi')
        : new RegExp(escaped, 'gi');
      out = out.replace(re, '[REDACTED_PROFILE]');
    }
  }
  if (ctx.homeDirectory) {
    const home = ctx.homeDirectory.replace(/[\\/]+$/, '');
    const sep = Math.max(home.lastIndexOf('/'), home.lastIndexOf('\\'));
    if (sep >= 0 && sep < home.length - 1) {
      const replacement = `${home.slice(0, sep + 1)}[REDACTED]`;
      out = out.replace(new RegExp(`${escapeRegExp(home)}(?![A-Za-z0-9_-])`, 'g'), replacement);
    }
  }
  if (ctx.userName && ctx.userName.trim().length > 0) {
    const u = ctx.userName.trim();
    out = out.replace(new RegExp(`(?<![A-Za-z0-9_.-])${escapeRegExp(u)}(?![A-Za-z0-9_-])`, 'g'), '[REDACTED]');
  }
  return out;
}

function classifyKey(
  key: string,
  pathPrefix: readonly string[],
  tier: RedactionTier,
): 'secret' | 'profile' | 'telemetry-text' | undefined {
  const segs = [...pathPrefix, ...key.split(/[.\[\]\/:]+/).filter(Boolean)].map(normalizeToken).filter(Boolean);
  const leaf = segs.at(-1);
  if (leaf && SECRET_KEY_TOKENS.has(leaf)) return 'secret';
  if (leaf && CARD_LEAF_TOKENS.has(leaf)) {
    for (let i = 0; i < segs.length - 1; i += 1) {
      if (CARD_PARENT_TOKENS.has(segs[i]!)) return 'secret';
    }
  }
  const flat = normalizeToken(key);
  if (SECRET_KEY_TOKENS.has(flat)) return 'secret';
  if (tier !== 'local' && leaf && PROFILE_KEY_TOKENS.has(leaf)) return 'profile';
  if (tier === 'telemetry' && leaf && TELEMETRY_FREE_TEXT_TOKENS.has(leaf)) return 'telemetry-text';
  return undefined;
}

/** Structurally redact any JSON-compatible value according to tier (`local`, `export`, `telemetry`). */
export function redactValue(
  value: unknown,
  tier: RedactionTier,
  ctx: ExportRedactionContext = {},
  depth = 0,
  pathPrefix: readonly string[] = [],
): unknown {
  if (typeof value === 'string') {
    if (tier === 'telemetry') {
      const leaf = pathPrefix.at(-1);
      if (pathPrefix.length === 0 || (leaf && TELEMETRY_FREE_TEXT_TOKENS.has(normalizeToken(leaf)))) {
        return '[REDACTED_TEXT]';
      }
      return redactExportText(value, ctx);
    }
    const trimmed = value.trim();
    if (depth < 4 && value.length <= 65_536 && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        return JSON.stringify(redactValue(parsed, tier, ctx, depth + 1, pathPrefix));
      } catch {
        // Not valid JSON; treat as ordinary text.
      }
    }
    return tier === 'export' ? redactExportText(value, ctx) : redactLocalText(value, ctx.secretValues);
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (depth >= 8) return '[...]';
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, tier, ctx, depth + 1, pathPrefix));
  }
  if (typeof value !== 'object') return '[REDACTED]';

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  let siblingSecret = false;
  let siblingProfile = false;
  const siblingPrefixes: string[][] = [];
  for (const k of keys) {
    const norm = normalizeToken(k);
    const v = record[k];
    if (norm === 'secret' && v === true) {
      siblingSecret = true;
      break;
    }
    if (typeof v === 'string' && SIBLING_KEY_TOKENS.has(norm)) {
      const kind = classifyKey(v, pathPrefix, tier);
      if (kind === 'secret') {
        siblingSecret = true;
        break;
      }
      if (kind === 'profile') siblingProfile = true;
      const parts = v.split(/[.\[\]\/:]+/).filter(Boolean);
      if (parts.length > 0 && siblingPrefixes.length < 4) siblingPrefixes.push(parts);
    }
  }

  const out = Object.create(null) as Record<string, unknown>;
  for (const k of keys) {
    const v = record[k];
    const safeKey = tier !== 'local' ? redactExportText(k, ctx) : redactLocalText(k, ctx.secretValues);
    const keyRedacted = safeKey !== k;
    const norm = normalizeToken(k);
    const isSiblingVal = SIBLING_VALUE_TOKENS.has(norm);
    const directKind = classifyKey(k, pathPrefix, tier);

    let safeVal: unknown;
    if (keyRedacted || directKind === 'secret' || (siblingSecret && isSiblingVal)) {
      safeVal = '[REDACTED]';
    } else if (directKind === 'profile' || (siblingProfile && isSiblingVal)) {
      safeVal = '[REDACTED_PROFILE]';
    } else if (directKind === 'telemetry-text') {
      safeVal = '[REDACTED_TEXT]';
    } else {
      const nextPrefix = isSiblingVal && siblingPrefixes.length > 0
        ? [...pathPrefix, ...siblingPrefixes[0]!]
        : [...pathPrefix, ...k.split(/[.\[\]\/:]+/).filter(Boolean)];
      safeVal = redactValue(v, tier, ctx, depth + 1, nextPrefix);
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
