import { splitNameWords } from './credential-names.ts';
import type { TextScan } from './text-scan.ts';

/**
 * Tells what stands behind a credential's name: a value that has to be hidden, or something that gives nothing away,
 * such as `config.dbPassword`, `getToken()`, `${TOKEN}`, `{{token}}` or `string`.
 *
 * What is not clearly one of those counts as a value. A settings line (`DB_PASSWORD=...`) is read strictly, because
 * a password there may look like anything, a name included.
 */

/** Longer than this, no code is taken for a reference. */
export const MAX_REFERENCE_CHARS = 400;

export interface ValueSite {
  readonly text: string;
  readonly scan: TextScan;
  /** The whole name, such as `DB_PASSWORD` or `dbPassword`, and where it starts. */
  readonly name: string;
  readonly nameStart: number;
  readonly delimiter: ':' | '=';
  /** `name=value`, with nothing between them. */
  readonly tight: boolean;
  /** `name === value` */
  readonly compared?: boolean;
  /** `${NAME:-value}`: text and never a name. */
  readonly isDefault?: boolean;
}

/** Words that stand for a credential inside a name. */
const CREDENTIAL_WORDS: ReadonlySet<string> = new Set([
  'password', 'passwords', 'passwd', 'pass', 'pwd', 'passphrase', 'secret', 'secrets', 'token', 'tokens', 'key', 'keys', 'apikey',
  'credential', 'credentials', 'creds', 'cred', 'auth', 'authorization', 'cookie', 'cookies', 'jwt', 'bearer',
]);

/** Names of things in code that hold other things. */
const KNOWN_ROOTS: ReadonlySet<string> = new Set([
  'process', 'env', 'environ', 'environment', 'os', 'sys', 'deno', 'bun', 'system', 'window', 'document', 'globals', 'globalthis', 'module', 'exports',
  'config', 'configs', 'cfg', 'conf', 'configuration', 'settings', 'setting', 'options', 'option', 'opts', 'opt', 'defaults', 'constants', 'consts',
  'props', 'params', 'param', 'parameters', 'args', 'argv', 'arguments', 'kwargs', 'flags', 'this', 'self', 'cls', 'super',
  'req', 'request', 'res', 'resp', 'response', 'reply', 'ctx', 'context', 'state', 'event', 'evt', 'form', 'body', 'input', 'inputs', 'payload',
  'headers', 'header', 'query', 'cookies', 'cookie', 'session', 'user', 'account', 'client', 'server', 'service', 'provider', 'app',
  'auth', 'creds', 'credentials', 'credential', 'secrets', 'secret', 'vault', 'store', 'storage', 'localstorage', 'sessionstorage', 'keys', 'tokens',
  'token', 'data', 'result', 'results', 'row', 'record', 'item', 'entry', 'obj', 'value', 'values', 'claims', 'jwt', 'db', 'database', 'conn', 'connection',
  'crypto', 'util', 'utils', 'helper', 'helpers', 'schema', 'model', 'fs', 'json', 'base64', 'buffer', 'string', 'object', 'http', 'axios', 'fetch', 'jest', 'vi',
]);

/** Parts at the end of `a.b` that belong to code and not to a password. */
const KNOWN_PARTS: ReadonlySet<string> = new Set([
  'value', 'values', 'id', 'data', 'text', 'body', 'current', 'name', 'content', 'result', 'headers', 'query', 'params', 'args', 'state',
  'props', 'env', 'config', 'length', 'input', 'output', 'payload', 'user', 'email', 'username', 'hash', 'raw', 'str', 'jwt', 'next', 'default',
]);

/** Names a value is often kept under; only believed where the text around them is code. */
const VALUE_NAMES: ReadonlySet<string> = new Set([
  'value', 'val', 'input', 'data', 'result', 'res', 'response', 'body', 'pw', 'pwd', 'pass', 'hash', 'hashed', 'encrypted', 'decrypted', 'encoded', 'decoded',
  'raw', 'key', 'str', 'text', 'arg', 'args', 'match', 'header', 'headers', 'auth', 'creds', 'cred', 'opts', 'options', 'cfg', 'config', 'env', 'user', 'session',
  'buf', 'buffer', 'bytes', 'line', 'word', 'self', 'this', 'jwt', 'nonce', 'payload', 'claims', 'next', 'current', 'prev', 'previous', 'stored', 'cached',
  'existing', 'parsed', 'fallback', 'provided', 'expected', 'actual', 'random', 'generated', 'default', 'state', 'props', 'params', 'store', 'provider',
]);

/** Functions of one plain word. Any other function needs a longer name, no arguments, or code around it. */
const KNOWN_CALLS: ReadonlySet<string> = new Set([
  'get', 'read', 'load', 'env', 'getenv', 'str', 'string', 'hash', 'encrypt', 'decrypt', 'encode', 'decode', 'parse', 'format', 'require', 'open', 'int',
  'bytes', 'buffer', 'some', 'ok', 'err', 'secret', 'token', 'atob', 'btoa', 'md5', 'file', 'lookup', 'var', 'local', 'param', 'pick', 'random',
  'generate', 'sign', 'verify', 'create', 'make', 'build', 'resolve', 'trim', 'quote', 'config', 'optional', 'password', 'object', 'array', 'fn', 'mock', 'useref', 'usestate',
]);

const NOTHING_WORDS: ReadonlySet<string> = new Set([
  'null', 'undefined', 'none', 'nil', 'true', 'false', 'nan', 'nullptr', 'n/a',
]);

const TYPE_WORD_SRC =
  '(?:string|number|boolean|any|unknown|never|void|object|bigint|symbol|str|int|float|bool|bytes|bytearray|String|Str|Number|Boolean|Bytes|Buffer|Uint8Array|char|varchar|SecretStr|SecretString|Vec<u8>|u8)';
const TYPE_RE = new RegExp(
  `^[&*?]{0,2}(?:'[a-z]+)?(?:(?:Promise|Array|Option|Optional|Record|Map|Set|List|Vec|Result|Partial|Readonly|ReadonlyArray|Box|Arc|Rc|Union|Dict|Sequence|Callable|Awaited|ReturnType|Pick|Omit|Literal|Annotated|SecretBox|Secret)[<\\[]|${TYPE_WORD_SRC}(?:$|[\\[|?>)\`]|\\(\\d+\\)))`,
);

/** `"token":{"type":"string",...}`: what a JSON schema says of a field. */
const SCHEMA_RE = /^\{\\?"(?:type\\?":(?:\\?"(?:string|number|integer|boolean|object|array|null)\\?"|$)|(?:description|title|\$ref|anyOf|oneOf|allOf)\\?":)/;

/** Words before an expression that starts only after the next space. */
const LEADING_WORDS: ReadonlySet<string> = new Set([
  'await', 'new', 'typeof', 'async', 'function', 'void', 'not', 'yield', 'lambda', 'if', 'case', 'match', 'switch', 'fn', 'func', 'keyof', 'readonly',
]);

const ENVIRONMENT_RE =
  /^(?:process\.env|import\.meta\.env|os\.environ|Deno\.env|Bun\.env|std::env|env::var|System\.getenv|System\.getProperty|os\.getenv|os\.Getenv|getenv|ENV|env|environ|\$_(?:ENV|SERVER))(?=[.[(?!:])/;

const SCHEME_RE = /(?:Bearer|Basic|Token|ApiKey|Digest)(?=[^\S\n]|$)[^\S\n]*/iy;

function namesCredential(name: string): boolean {
  return splitNameWords(name).some((word) => CREDENTIAL_WORDS.has(word));
}

/** Digits in a name belong to a known short form (`sha256`, `base64`) or it may be a password that looks like a name. */
const WORDS_ONLY_RE =
  /^(?:base(?:16|32|58|64)|b64|sha\d{1,3}|md5|utf\d{1,2}|x509|s3|ec2|k8s|auth2|v[1-9]|hs256|rs256|pbkdf2|argon2|r2|d1|[A-Za-z_$])+$/i;

/** One name that says that a value or credential is kept under it: `header`, `apiKey`. */
function isValueName(code: string): boolean {
  return WORDS_ONLY_RE.test(code) && (VALUE_NAMES.has(code.toLowerCase()) || namesCredential(code));
}

/** Text in quotes that is a name and not a value: `"DB_PASSWORD"`, `'x-api-key'`, `"hex"`, `"/run/secrets/db"`. */
function isNameLiteral(literal: string): boolean {
  const s = literal.trim();
  if (s.length === 0 || !/[A-Za-z0-9]/.test(s)) return true;
  if (s.length > 80) return false;
  if (/^(?:hex|base64|base64url|utf-?8|utf-?16le|ascii|latin1|binary|sha256|sha512|Bearer|Basic|Token)$/i.test(s)) return true;
  if (/^(?:~|\.{1,2})?(?:\/[a-z._-]{1,32})+$/.test(s)) return true;
  if (/^[A-Z][A-Z_]*$/.test(s)) return s.includes('_') || namesCredential(s);
  return /^[A-Za-z]+(?:[-_.:][A-Za-z]+)*$/.test(s) && namesCredential(s);
}

/** True when each piece of quoted text in `code` is a name. Text that breaks off inside quotes counts as a value. */
function literalsAreNames(code: string): boolean {
  let i = 0;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch !== '"' && ch !== "'" && ch !== '`') {
      i += 1;
      continue;
    }
    const close = code.indexOf(ch, i + 1);
    if (close === -1) return isNameLiteral(code.slice(i + 1).replace(/\\$/, ''));
    if (!isNameLiteral(code.slice(i + 1, close).replace(/\\$/, '')) && !isFilledIn(code.slice(i + 1, close))) return false;
    i = close + 1;
  }
  return true;
}

const MUSTACHE_RE = /\$?\{\{([^{}\n]{1,120})\}\}/y;
const BRACED_VARIABLE_RE = /[$#]\{([^{}\n]{1,200})\}/y;
const SHELL_DEFAULT_RE = /^\w+(?::?[-=+?])(.*)$/;
const SHELL_COMMAND_RE = /\$\([\w./~-]+(?=[\s)])/y;
const PLAIN_VARIABLE_RE =
  /\$(?:env:\w+|[A-Z_][A-Z0-9_]*(?![\w])|[0-9@*#?!](?![\w]))|%\([A-Za-z_]\w*\)[sdr]|%[sdvqr](?![\w])|%[A-Z_]{2,}%|%\{[\w.]+\}|\\\([\w.]+\)/y;
const SMALL_VARIABLE_RE = /\$([a-z_]\w*)(?![\w])/y;
const ANGLE_FIELD_RE = /<(?:[A-Za-z][A-Za-z _.:|/-]{0,60})>|&lt;[A-Za-z][A-Za-z _.:|/-]{0,60}&gt;/y;
const FORMAT_FIELD_RE = /\{([\w.]*)(?:![rsa])?(?::[^{}\n]{0,12})?\}/y;
const BLANKED_RE = /(?:[*•●]{3,}|[xX]{3,}|\.{3,}|…+|(?<!_)_{3,}|-{3,})(?![\w])/y;
const BOUND_NAME_RE = /[:@]([A-Za-z_]\w*)(?![\w])|\?(?=$|[\s,;)"'`])/y;
const YOURS_RE = /your[-_][a-z][a-z_-]*(?![\w])/iy;

function matchAt(re: RegExp, text: string, at: number): RegExpExecArray | null {
  re.lastIndex = at;
  return re.exec(text);
}

/** Where the placeholder that starts at `at` ends, or -1 when none starts there. */
function placeholderEnd(text: string, at: number): number {
  const first = text[at];
  if (first === '{' || first === '$' || first === '#') {
    const mustache = matchAt(MUSTACHE_RE, text, at);
    if (mustache) return literalsAreNames(mustache[1]!) ? MUSTACHE_RE.lastIndex : -1;
    const braced = matchAt(BRACED_VARIABLE_RE, text, at);
    if (braced) {
      const inner = braced[1]!;
      const fallback = SHELL_DEFAULT_RE.exec(inner);
      const plain = fallback ? isFilledIn(fallback[1]!) || inner.includes('?') : literalsAreNames(inner) && /^[!(]*[A-Za-z_$]/.test(inner);
      return plain ? BRACED_VARIABLE_RE.lastIndex : -1;
    }
  }
  switch (first) {
    case '$': {
      if (matchAt(SHELL_COMMAND_RE, text, at)) return SHELL_COMMAND_RE.lastIndex;
      if (matchAt(PLAIN_VARIABLE_RE, text, at)) return PLAIN_VARIABLE_RE.lastIndex;
      // In small letters it has to be named like a credential: `$ecret` may be a password.
      const variable = matchAt(SMALL_VARIABLE_RE, text, at);
      return variable && namesCredential(variable[1]!) && WORDS_ONLY_RE.test(variable[1]!) ? SMALL_VARIABLE_RE.lastIndex : -1;
    }
    case '%':
    case '\\':
      return matchAt(PLAIN_VARIABLE_RE, text, at) ? PLAIN_VARIABLE_RE.lastIndex : -1;
    case '<':
    case '&':
      return matchAt(ANGLE_FIELD_RE, text, at) ? ANGLE_FIELD_RE.lastIndex : -1;
    case '{': {
      const field = matchAt(FORMAT_FIELD_RE, text, at);
      if (!field) return -1;
      const inner = field[1]!;
      return inner === '' || /^\d$/.test(inner) || namesCredential(inner) || inner.includes('.') ? FORMAT_FIELD_RE.lastIndex : -1;
    }
    case ':':
    case '@':
    case '?': {
      const bound = matchAt(BOUND_NAME_RE, text, at);
      return bound && (bound[1] === undefined || (namesCredential(bound[1]) && WORDS_ONLY_RE.test(bound[1]))) ? BOUND_NAME_RE.lastIndex : -1;
    }
    default:
      if (matchAt(YOURS_RE, text, at)) return YOURS_RE.lastIndex;
      return matchAt(BLANKED_RE, text, at) ? BLANKED_RE.lastIndex : -1;
  }
}

const PIECE_NAME_RE = /[\w.-]{1,40}=/y;

/** `gvat_${id}`: what a template string in code puts in front of a part that is filled in. */
const PIECE_PREFIX_RE = /[A-Za-z][A-Za-z.]{0,15}[_:-](?=\$\{)/y;
const COOKIE_SETTING_RE = /;\s*(?:Path=\/[\w/]*|HttpOnly|Secure|SameSite=\w+|Max-Age=\d+|Domain=[\w.-]*)(?=;|$)/iy;

/** True when text holds only placeholders, what joins them, and their names (`sid={{sid}}; user=$USER`), or nothing at all. */
export function isFilledIn(content: string, isTemplate = false): boolean {
  let at = matchAt(SCHEME_RE, content, 0) ? SCHEME_RE.lastIndex : 0;
  while (at < content.length) {
    const end = placeholderEnd(content, at);
    if (end > at) {
      at = end;
      continue;
    }
    if (isTemplate) {
      if (matchAt(COOKIE_SETTING_RE, content, at)) {
        at = COOKIE_SETTING_RE.lastIndex;
        continue;
      }
      if (matchAt(PIECE_PREFIX_RE, content, at)) {
        at = PIECE_PREFIX_RE.lastIndex;
        continue;
      }
    }
    if (/[\s:;,&=|/_.@+-]/.test(content[at]!)) {
      at += 1;
      continue;
    }
    // A name only counts in front of a placeholder: `dGVzdA==` ends in `=` too.
    if (!matchAt(PIECE_NAME_RE, content, at)) return false;
    const valueStart = PIECE_NAME_RE.lastIndex;
    at = placeholderEnd(content, valueStart);
    if (at <= valueStart) return false;
  }
  return true;
}

interface Chain {
  readonly parts: readonly string[];
  readonly called: boolean;
  readonly emptyCall: boolean;
  /** One of the calls is given a placeholder or the name of a value and nothing else: `read($NAME)`, `bearer(header)`. */
  readonly filledIn: boolean;
  readonly indexed: boolean;
  /** Where the chain ends; `code.length` when a bracket was still open. */
  readonly end: number;
}

const IDENT_RE = /[A-Za-z_$][\w$]*/y;
const LINK_RE = /(?:\?\.|!\.|\.|->|::)(?=[A-Za-z_$])/y;

/** Reads `a.b(c)[d].e` from the start of `code`. */
function readChain(code: string, start: number): Chain | undefined {
  const first = matchAt(IDENT_RE, code, start);
  if (!first) return undefined;
  const parts = [first[0]];
  let at = IDENT_RE.lastIndex;
  let called = false;
  let emptyCall = false;
  let filledIn = false;
  let indexed = false;
  while (at < code.length) {
    if (matchAt(LINK_RE, code, at)) {
      const part = matchAt(IDENT_RE, code, LINK_RE.lastIndex);
      if (!part) break;
      parts.push(part[0]);
      at = IDENT_RE.lastIndex;
      continue;
    }
    const optional = code.startsWith('?.', at) ? 2 : code[at] === '!' ? 1 : 0;
    const open = code[at + optional];
    if (open !== '(' && open !== '[') break;
    if (open === '(') called = true;
    else indexed = true;
    let depth = 0;
    let i = at + optional;
    for (; i < code.length; i += 1) {
      const ch = code[i]!;
      if (ch === '(' || ch === '[') depth += 1;
      else if (ch === ')' || ch === ']') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    if (open === '(') {
      const given = code.slice(at + optional + 1, i).trim();
      if (given === '') emptyCall = true;
      else if (placeholderEnd(given, 0) === given.length || isValueName(given)) filledIn = true;
    }
    at = Math.min(code.length, i + 1);
  }
  return { parts, called, emptyCall, filledIn, indexed, end: at };
}

const CODE_START_RE =
  /^\s*(?:(?:export|default|declare|public|private|protected|static|final|readonly|override|async|pub|mut)\s+)*(?:const|let|var|val|final|static|private|public|protected|readonly|return|if|elif|else|for|while|def|fn|func|function|case|assert|type|interface|struct|class|await|yield)\b/;

const MAX_LINE_LOOKBACK_CHARS = 1_000;

/** Where the line starts, or as far back as is looked at. */
function lineStartOf(text: string, at: number): number {
  const from = Math.max(0, at - MAX_LINE_LOOKBACK_CHARS);
  return from + text.slice(from, at).lastIndexOf('\n') + 1;
}

/** How sure it is that the text around a value is code: 2 is sure, 1 is likely, 0 is not known. */
function codeAround(site: ValueSite, valueEnd: number): 0 | 1 | 2 {
  const { text, nameStart } = site;
  const next = text[valueEnd];
  if (next === ';' && !site.tight) return 2;
  const lineStart = lineStartOf(text, nameStart);
  const left = text.slice(Math.max(lineStart, nameStart - 200), nameStart);
  if (CODE_START_RE.test(left)) return 2;
  if (!site.tight && site.delimiter === '=' && left.endsWith('.')) return 2;
  // The end of a call or of a code span in Markdown that began before the value: `connect({ token })`, `` `token: t` ``.
  const value = text.slice(Math.max(nameStart, valueEnd - 400), valueEnd);
  if (/[)`]$/.test(value) && value.split(')').length > value.split('(').length) return 2;
  if (/^\s*["']?$/.test(left)) {
    let end = lineStart - 1;
    while (end > 0 && /\s/.test(text[end - 1]!)) end -= 1;
    if (end > 0 && /[,{([;]/.test(text[end - 1]!)) return next === ',' ? 2 : 1;
  }
  if (next === ',' || next === ';') return 1;
  if (value.endsWith('`') || (/^ {0,2}\}/.test(text.slice(valueEnd, valueEnd + 3)) && /[({][^(){}]*$/.test(left))) return 1;
  return 0;
}

const SETTINGS_LEFT_RE = /^\s*(?:(?:export|set|setx|ENV|ARG|declare(?:\s+-x)?|Environment=)\s*)?["']?[\w.-]*[.-]?$/;

/** `NAME=value` as settings files, shells and command lines have it. */
export function isSettingsLine(site: ValueSite, valueEnd: number): boolean {
  const caps = /^[A-Z][A-Z0-9_]*$/.test(site.name);
  if (!site.tight) return caps && site.delimiter === ':' && codeAround(site, valueEnd) === 0;
  if (site.delimiter === ':') return false;
  if (caps) return true;
  const left = site.text.slice(Math.max(lineStartOf(site.text, site.nameStart), site.nameStart - 200), site.nameStart);
  if (left.endsWith('--')) return true;
  return SETTINGS_LEFT_RE.test(left) && codeAround(site, valueEnd) === 0;
}

const REGEX_PIECES_RE = /\\[A-Za-z.]|\[(?:\^[^\]]*|(?:\\.|.-.|[_-])+)\]?|[()|?*+{}$^\d,:=!/]|\.(?=[*+])/g;

function isPattern(code: string): boolean {
  return /\\[A-Za-z.]|\[\^|\.[*+]|.-.\]/.test(code) && code.replace(REGEX_PIECES_RE, '') === '';
}

/** `raw['private_key']` is `raw.private_key`. */
const NAMED_INDEX_RE = /(?<=[\w)\]])(?:\?\.)?\[(["'])([A-Za-z_]\w*)(?:\1(?:\]|$)|$)/g;

/** True when the unquoted text from `start` to `end` is a reference, a type or other code and holds no value. */
export function isReference(site: ValueSite, start: number, end: number): boolean {
  const { text } = site;
  const code = text.slice(start, end);
  if (code.length === 0 || code.length > MAX_REFERENCE_CHARS) return code.length === 0;
  if (/^[-=*+#|>\\/<(){}[\].,:;?&~^"'`]{1,6}$/.test(code)) return true;
  const bare = code.replace(/[)\]}`'">?!.,:]+$/, '');
  if (NOTHING_WORDS.has(bare.toLowerCase())) return true;
  if (/^-?\d[)\]}]*$/.test(code) && !isSettingsLine(site, end)) return true;

  // Placeholders, also several in a row: `$USER:$PASSWORD`
  const holderEnd = placeholderEnd(text, start);
  if (holderEnd > start && (holderEnd >= end || isFilledIn(text.slice(holderEnd, end).replace(/[)\]}`'">]+$/, '')))) return true;

  if (site.isDefault) return false;

  // `process.env.TOKEN`, `getenv("TOKEN")`: what is asked for by name is always a name.
  if (ENVIRONMENT_RE.test(code)) return literalsAreNames(code.replace(/([[(])(["'`])\w+(?:\2|$)/, '$1'));
  if (site.compared) return /^[(!]*[A-Za-z_$][\w$]*/.test(code) && WORDS_ONLY_RE.test(/[A-Za-z_$][\w$]*/.exec(code)![0]) && literalsAreNames(code);
  const settings = isSettingsLine(site, end);
  if (!settings) {
    if (LEADING_WORDS.has(code)) return true;
    // The arguments of a function: `saveToken: (token: string) => void`
    if (/^\(\w+\??:$/.test(code)) return true;
    if (site.delimiter === ':' && (TYPE_RE.test(code) || SCHEMA_RE.test(code))) return true;
    if (isPattern(code)) return true;
  }
  return isExpression(site, settings ? code : code.replace(NAMED_INDEX_RE, '.$2'), end, settings, 0);
}

function isExpression(site: ValueSite, code: string, end: number, settings: boolean, depth: number): boolean {
  const at = /^(?:[(!&*{]|\.\.\.)*/.exec(code)![0].length;
  const jsx = code.startsWith('{');
  const chain = readChain(code, at);
  if (!chain || !literalsAreNames(code)) return false;
  const rest = code.slice(chain.end);
  if (!/^[)\]}`'">?!.,:]*$/.test(rest)) {
    // `token||fallback`, `a+b`: both sides have to be code.
    const operator = /^[)\]}]*(?:\|\||\?\?|&&|===?|!==?|[+?<>|])/.exec(rest);
    if (!operator || depth > 3 || settings) return false;
    const right = rest.slice(operator[0].length);
    if (/^["'`]/.test(right) || right === '') return isKnownChain(site, chain, end, settings, jsx);
    return isKnownChain(site, chain, end, settings, jsx) && isExpression(site, right, end, settings, depth + 1);
  }
  return isKnownChain(site, chain, end, settings, jsx);
}

function isKnownChain(site: ValueSite, chain: Chain, end: number, settings: boolean, jsx: boolean): boolean {
  const { parts } = chain;
  const root = parts[0]!.replace(/^[$_]+/, '');
  const last = parts[parts.length - 1]!;
  const rootKnown = KNOWN_ROOTS.has(root.toLowerCase()) || parts[0] === '$this';
  const wordsOnly = parts.every((part) => WORDS_ONLY_RE.test(part));

  if (parts.length > 1 || chain.indexed || chain.called) {
    if (settings) return rootKnown && parts.length > 1 && wordsOnly && namesCredential(last);
    if (rootKnown && parts.length > 1) return wordsOnly || namesCredential(last);
    if (!wordsOnly) return false;
    if (chain.called) {
      if (chain.emptyCall || chain.filledIn || parts.length > 1) return true;
      const name = parts[0]!;
      return KNOWN_CALLS.has(name.toLowerCase()) || splitNameWords(name).length > 1 || /\d/.test(name) || codeAround(site, end) === 2;
    }
    if (chain.indexed && parts.length === 1) return rootKnown || namesCredential(root) || codeAround(site, end) === 2;
    if (namesCredential(last) || KNOWN_PARTS.has(last.toLowerCase())) return true;
    return codeAround(site, end) === 2 && !site.tight;
  }

  // One name on its own.
  if (!wordsOnly) return false;
  const name = parts[0]!;
  if (name.startsWith('$')) return /^\$[a-z_]/.test(name) && namesCredential(root);
  if (jsx) return namesCredential(name);
  if (settings) return false;
  const words = splitNameWords(name);
  if (site.tight) {
    // `connect(password=db_password)`: named like what it is given to, inside a call.
    const own = splitNameWords(site.name);
    return own.length > 0 && words[words.length - 1] === own[own.length - 1] && codeAround(site, end) > 0 && isInsideCall(site);
  }
  if (codeAround(site, end) === 0) return false;
  if (namesCredential(name) || VALUE_NAMES.has(name.toLowerCase()) || name.length === 1) return true;
  const lineStart = lineStartOf(site.text, site.nameStart);
  return site.delimiter === '=' && CODE_START_RE.test(site.text.slice(Math.max(lineStart, site.nameStart - 200), site.nameStart));
}

/** Between the brackets of a call, on this line or with one argument on each line. */
function isInsideCall(site: ValueSite): boolean {
  const { text, nameStart } = site;
  const left = text.slice(Math.max(0, nameStart - 600), nameStart);
  let depth = 0;
  for (let i = left.length - 1; i >= 0; i -= 1) {
    const ch = left[i]!;
    if (ch === ')') depth += 1;
    else if (ch === '(') {
      if (depth === 0) return i > 0 && /[\w>\])]/.test(left[i - 1]!);
      depth -= 1;
    } else if (depth === 0 && (ch === '{' || ch === ';')) return false;
  }
  return false;
}

/** True when quoted text gives nothing away: empty, only a scheme (`"Bearer "`), or only placeholders. */
export function isEmptyContent(content: string, isTemplate = false): boolean {
  return content.trim() === '' || isFilledIn(content, isTemplate);
}

/** The first word of a header's value, or more than is taken for a reference. */
const HEADER_PART_RE = new RegExp(`[^\\s,;}\\]]{0,${MAX_REFERENCE_CHARS + 1}}`, 'y');
/** `sid=value`, but not `sid={{sid}}`. */
const COOKIE_PAIR_RE = /[\w-]=(?![=>])[^\s{$<%]/g;

/**
 * The end of a header's value that gives nothing away (`Bearer {{token}}`, `req.headers.authorization`), or -1.
 * `lineEnd` is the end of the header's line.
 */
export function headerReferenceEnd(site: ValueSite, start: number, lineEnd: number): number {
  const { text } = site;
  const scheme = matchAt(SCHEME_RE, text, start);
  if (scheme && SCHEME_RE.lastIndex <= lineEnd) {
    const at = SCHEME_RE.lastIndex;
    if (at >= lineEnd) return -1;
    const end = placeholderEnd(text, at);
    if (end <= at || end > lineEnd) return -1;
    let stop = end;
    while (stop < lineEnd && !/[\s"'`,;)}\]]/.test(text[stop]!)) stop += 1;
    return isFilledIn(text.slice(end, stop)) ? stop : -1;
  }
  matchAt(HEADER_PART_RE, text, start);
  const stop = Math.min(lineEnd, HEADER_PART_RE.lastIndex);
  if (stop === start) return -1;
  if (!isReference(site, start, stop)) return -1;
  // A real header goes on after a first word (`Cookie: value; sid=...`); code ends its line or goes on as code.
  if (placeholderEnd(text, start) > start) return site.scan.next(COOKIE_PAIR_RE, stop) < lineEnd ? -1 : stop;
  return /^[\s,;)}\]]*(?:$|\/\/|[|&?=+:)]|as\b|\}|[A-Za-z_"'][\w"'-]*\??\s*[:(])/.test(text.slice(stop, lineEnd)) ? stop : -1;
}
