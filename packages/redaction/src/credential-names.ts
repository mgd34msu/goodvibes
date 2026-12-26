/**
 * Tells from a name whether what it holds is secret: `DB_PASSWORD`, `apiKey`, `AWS_SECRET_ACCESS_KEY`, `smtp_pass`.
 */

/**
 * - `always`: whatever stands there is a secret.
 * - `text`: the same, but a number or a yes or no is a setting (`TOKEN_DEFAULT=4096`).
 * - `likely`: only what looks like a secret is one, because the name is also used for other things (`cacheKey`, `pass`).
 */
export type NameStrength = 'always' | 'text' | 'likely';

/** Every such name has one of these in it. */
export const NAME_CORE_SRC = 'key|pass|pwd|secret|token|cookie|authorization|credential';

/** Names that end in one of these are a secret's, also without a break before it (`mytoken`). */
const ALWAYS_END_RE =
  /(?:api[_-]?key|passw(?:or)?d|passphrase|private[_-]?key|secret(?:[_-]?access)?[_-]?key|signing[_-]?key|cookie|authorization|credentials?|secret|token)$/i;

/** Words behind the one that counts, which only say which of several secrets it is or how it is written. */
const SUFFIX_WORDS: ReadonlySet<string> = new Set([
  'value', 'val', 'base', 'b', 'hex', 'raw', 'plain', 'plaintext', 'string', 'str', 'old', 'new', 'prev', 'previous', 'next', 'current',
  'default', 'fallback', 'test', 'testing', 'prod', 'production', 'dev', 'development', 'stage', 'staging', 'live', 'sandbox', 'local',
  'primary', 'secondary', 'backup', 'main', 'v', '',
]);

const SECRET_WORDS: ReadonlySet<string> = new Set([
  'secret', 'token', 'password', 'passwd', 'passphrase', 'credential', 'credentials', 'cookie', 'authorization', 'apikey',
]);

/** Keys that lock something or prove who one is. */
const SECRET_KEY_KINDS: ReadonlySet<string> = new Set([
  'access', 'encryption', 'encrypt', 'decryption', 'decrypt', 'cipher', 'aes', 'hmac', 'master', 'shared', 'account', 'admin', 'root', 'jwt', 'auth',
  'seal', 'unseal',
]);

/** Keys that only name something. */
const PLAIN_KEY_KINDS: ReadonlySet<string> = new Set([
  'public', 'pub', 'primary', 'foreign', 'sort', 'partition', 'range', 'cache', 'index', 'map', 'object', 'query', 'group', 'row', 'column', 'unique',
  'storage', 'dedupe', 'dedup', 'idempotency', 'lookup', 'route', 'feature', 'config', 'setting', 'metric', 'json', 'order', 'hot', 'short', 'shortcut',
  'translation', 'message', 'label', 'title', 'react', 'item', 'parent', 'child', 'node', 'tab', 'menu', 'event', 'data', 'state', 'field', 'prop',
  'by', 'on', 'the', 'a', 'any', 'each', 'this', 'last', 'first', 'issue', 'project', 'ticket', 'host', 'known', 's', 'file', 'path', 'type',
]);

/** Whose password it is: `DB_PASS`, `smtpPass`, `user_pwd`. */
const ACCOUNT_SRC =
  'db|database|sql|mysql|mariadb|mssql|pg|postgres|postgresql|redis|mongo|mongodb|oracle|smtp|imap|pop|mail|email|mailer|ftp|sftp|ssh|sudo|user|usr|admin|root|login|account|ldap|proxy|http|https|basic|auth|api|app|service|svc|server|client|wifi|wlan|vpn|wpa|rabbitmq|rabbit|amqp|mqtt|kafka|elastic|elasticsearch|es|keystore|truststore|key|cert|pfx|jwt|registry|docker|nexus|artifactory|npm|git|github|gitlab|backup|encryption|master|zip|archive|router|bind|dn|portal|web|site|host|remote|my';
const ACCOUNT_RE = new RegExp(`^(?:${ACCOUNT_SRC})$`);
const ACCOUNT_PASS_RE = new RegExp(`^(?:${ACCOUNT_SRC})(?:pass|pwd)$`);

export function splitNameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** `undefined` when the name says nothing about a secret (`tokens`, `PASSWORD_FILE`, `compass`). */
export function nameStrength(name: string): NameStrength | undefined {
  if (ALWAYS_END_RE.test(name)) return 'always';
  const words = splitNameWords(name).map((word) => word.replace(/\d+$/, ''));
  let end = words.length;
  while (end > 0 && SUFFIX_WORDS.has(words[end - 1]!)) end -= 1;
  if (end === 0) return undefined;
  const isCaps = /^[A-Z][A-Z0-9_]*$/.test(name);
  const last = words[end - 1]!;
  const before = words[end - 2];
  const sure: NameStrength = end === words.length && !/\d$/.test(name) ? 'always' : isCaps ? 'text' : 'likely';
  if (SECRET_WORDS.has(last)) return sure;
  if (last === 'key') {
    if (words.includes('secret')) return sure;
    if (before === undefined || PLAIN_KEY_KINDS.has(before)) return undefined;
    if (before === 'api' || before === 'private' || before === 'signing') return sure;
    return isCaps && SECRET_KEY_KINDS.has(before) ? 'text' : 'likely';
  }
  if (last === 'pass' || last === 'pwd') {
    if (before !== undefined && ACCOUNT_RE.test(before)) return sure;
    // `PWD` is the folder one is in, and `renderPass` a step of a program.
    return name === 'PWD' || (before !== undefined && !isCaps && !/[_-]/.test(name)) ? undefined : 'likely';
  }
  if (/^(?:access|account|encryption|master|shared)key$/.test(last)) return 'likely';
  return ACCOUNT_PASS_RE.test(last) ? sure : undefined;
}

/** `Secret access key: ...`, `API key: ...`: what stands in front of `key` where a name is written as text. */
export const SPACED_KEY_RE = /(?<![A-Za-z0-9])(?:secret access|access|api|private|secret|master|encryption|account) $/i;

const NO_SECRET_RE = new RegExp([
  '\\s', // several words
  '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$', // the id of something
  '^\\w+:\\/\\/', // an address
  '^(?:~|\\.{1,2})?\\/(?:[\\w.@-]+\\/)*[\\w.@-]*$', // a path
  '^\\d{4}-\\d\\d-\\d\\d', // a date
].join('|'), 'i');
const WORD_SRC = '(?:[A-Za-z]+\\d{0,2}|\\d{1,4}|v\\d{3,})?';
const WORD_RE = new RegExp(`^${WORD_SRC}$`);
/** `abc-def.v2` */
const JOINED_WORDS_RE = new RegExp(`^(?:${WORD_SRC}[-_.:/])+${WORD_SRC}$`);

/** `makeKey(x1)`, `keys[0].id`, `${a}:${b}`, `<code>pass=6</code>` */
const CODE_RE = /^[\w.$?!]+[([]|\$\{|[<>"'`]|&\w+;/;

/** More of a value says nothing new. */
const MAX_TELLING_CHARS = 400;

/** Whether text is random the way keys and generated passwords are, and no name, path, address or number. */
function looksLikeSecret(value: string, name: string): boolean {
  const text = value.slice(0, MAX_TELLING_CHARS).replace(/^(?:base64:|Bearer\s+)/i, '').replace(/^["'`]|["'`]$/g, '');
  if (JOINED_WORDS_RE.test(text) || NO_SECRET_RE.test(text)) return false;
  if (/pass|pwd/i.test(name)) return text.length >= 6 && /[A-Za-z]/.test(text) && /[0-9!@$%^&*?+=~]/.test(text) && !CODE_RE.test(text);
  if (WORD_RE.test(text) || !/[A-Za-z][^A-Za-z]*[A-Za-z]/.test(text) || !/^[\w+/=.:~-]+$/.test(text)) return false;
  return (text.length >= 16 && /\d\D*\d/.test(text)) || (text.length >= 24 && /\d/.test(text) && /[a-z]/.test(text) && /[A-Z]/.test(text));
}

/** What has letters and digits in it and is known: `oauth2`, `sha256`, `RFC7519`, `10:00am`, `30seconds`, `foo@1.2.3`, `dan@example.com`. */
const KNOWN_FORM_RE = new RegExp([
  '^(?:oauth|openid|base|sha|md|hs|rs|es|ps|rfc|iso|aes|rsa|utf|http|error|code|version|node|python|java|step|line|page|port|win|arm|amd|ipv)-?v?\\d{1,6}\\w?$',
  '^ed(?:25519|448)$',
  '^\\d{1,2}(?::\\d\\d){1,2}(?:\\.\\d+)?(?:am|pm|z)?$',
  '^\\d+(?:[.,]\\d+)?-?(?:ms|s|sec|seconds?|min|minutes?|h|hours?|days?|weeks?|months?|years?|x|th|st|nd|rd|px|[kmgt]i?b|bytes?|bits?|chars?|characters?|digits?|letters?)$',
  '^[\\w.+-]+@[\\w-]+(?:\\.[\\w-]+)+$',
  '^[\\w./-]+\\.(?:md|html?)#[\\w-]+$',
].join('|'), 'i');
/** `foo@1.2.3`, `@scope/foo@^2`. */
const PACKAGE_RE = /^(@?[a-z]+(?:\d{1,2}[a-z]?)?(?:[-_./][a-z]*(?:\d{1,2}[a-z]?)?)*)@[~^]?\d+(?:\.[\dx]+){0,2}(?:-[a-z]+[.\d]*)?$/;
/** `$HOME`, `%PATH%`, `%LocalAppData%`. */
const VARIABLE_RE = /^(?:\$[A-Z][A-Z\d_]*|%(?:[A-Z][A-Z\d_]*|[A-Za-z_]+)%)$/;
const SIGN_RE = /[!@#$%^&*?+=~]/g;

/** Whether a word of a sentence is a password or a key: letters, digits and signs mixed as in no word, name, number or address. */
export function standsOutAsSecret(word: string): boolean {
  if (word.length < 5 || JOINED_WORDS_RE.test(word) || NO_SECRET_RE.test(word) || CODE_RE.test(word) || KNOWN_FORM_RE.test(word)) return false;
  if (VARIABLE_RE.test(word)) return false;
  const packageName = PACKAGE_RE.exec(word)?.[1];
  if (packageName !== undefined) return hasRarePairs(packageName);
  if (/^\d{6,}$/.test(word)) return true;
  if (!/[A-Za-z]/.test(word)) return false;
  // `C++` and `docs?` end in a sign and are words, `aBcD^` is none
  if (/\d|[A-Za-z][!@#$%^&*?+=~]+[A-Za-z]|[A-Za-z][!?*+]*[@#$%^&=~]/.test(word) || new Set(word.match(SIGN_RE)).size >= 3) return true;
  const letters = word.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, '');
  return letters.length >= 5 && /^[A-Za-z]+$/.test(letters) && !isMadeOfWords(letters);
}

/**
 * Letters that hardly ever follow each other in a word, counted over the words of a few hundred documents: each group is a
 * letter and those that are rare behind it.
 */
const RARE_PAIRS = new Set((
  'aaehjoq bdfghkmnpqtvwxz cbdfgjmnpqvwxz dhknpqwz ekz fbcdghjknpqsvwxz gbcdjkqvwxz hbcdfghjpqsvwxz ihijquwy jbcdfghijklmnpqrtvwxyz '
  + 'kbcfghjkmpquvwxyz lcghjqrwxz mcfghjknqrtvwxyz nqrwxz ohqz pbfgjknqvwxz qabcdefghijkmnopqrstvwxyz rbhjqxz sgjrvz tjkqvxz uhjkquvwxyz '
  + 'vbcdfghjklmnpqrstvwxyz wbcdfgjkmpqtuvwxyz xbdfghklmnoqrsuvwxyz yabdfhjkqruvwxyz zbcdfghjklmnopqrstuvwxyz'
).split(' ').flatMap((group) => [...group.slice(1)].map((letter) => pairOf(group.charCodeAt(0) - 97, letter.charCodeAt(0) - 97))));

function pairOf(first: number, second: number): number {
  return first * 26 + second;
}

/** Whether text has two pairs of such letters. Where a word begins inside another one (`getById`), any two may meet. */
export function hasRarePairs(text: string): boolean {
  let count = 0;
  let before = -1;
  let wasSmall = false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const isSmall = code >= 97 && code <= 122;
    const letter = isSmall ? code - 97 : code >= 65 && code <= 90 ? code - 65 : -1;
    if (letter !== -1 && before !== -1 && (isSmall || !wasSmall) && RARE_PAIRS.has(pairOf(before, letter))) {
      count += 1;
      if (count === 2) return true;
    }
    before = letter;
    wasSmall = isSmall;
  }
  return false;
}

/** Capitals inside a word of small letters: `parseURL`, `MySQL`. */
const ABBREVIATION_RE =
  /^(?:A[IP]I?|ASCII|AWS|C[DILS]I?|CORS|CPU|CSS|CSV|DB|DNS|DOM|ECMA|E[SU]|GCP|GPU|GRPC|HTML|HTTPS?|I[DOP]|IDE|ISO|J[ST]|JSON|JWT|L[LT]M|MD|MCP|MFA|OIDC|OS|P[RTD]F?|QA|QL|REST|RPC|SDK|SQL|SS[HLO]|TLS|TOML|TS|TTY|U[IX]|UR[IL]|UTF|UUID|VM|VS|XML|YAML|[A-Z])s?$/;

/** Whether letters read like one word or, as in `userId` and `PostgreSQL`, like several. */
function isMadeOfWords(letters: string): boolean {
  if (/[^aeiouy]{6,}/i.test(letters) && /[a-z]/.test(letters)) return false;
  if (hasRarePairs(letters)) return false;
  if (/^[A-Z]?[a-z]+$|^[A-Z]+$/.test(letters)) return letters.length <= 24;
  const parts = letters.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').split(' ');
  const isReadable = (part: string, i: number): boolean => {
    if (part.length === 1) return i === 0 && /[eiosux]/i.test(part);
    if (/^[A-Z]+$/.test(part)) return ABBREVIATION_RE.test(part);
    return /[aeiouy]/i.test(part) || /^(?:[Jj]s|[Tt]s|[Dd]b|[Ff]s|[Vv]m|[Pp]r)$/.test(part);
  };
  return parts.every(isReadable) && (parts.length < 3 || letters.length / parts.length >= 3) && parts.filter((part) => /^[^aeiouyAEIOUYa-z]+$/.test(part)).length < 2;
}

const SETTING_VALUE_RE = /^(?:-?\d{1,7}(?:\.\d+)?|true|false|yes|no|on|off)$/i;

/** Whether what a name holds is hidden, once it is known that something stands there. */
export function isSecretContent(strength: NameStrength, name: string, content: string): boolean {
  // `AUTH_USER_PASS = 0x02`
  if (/^0x[0-9a-f]{1,8}$/i.test(content) && /(?:pass|pwd)$/i.test(name)) return false;
  if (strength === 'always') return true;
  return strength === 'text' ? !SETTING_VALUE_RE.test(content.trim()) : looksLikeSecret(content, name);
}
