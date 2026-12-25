/**
 * Google's sign-in page as `agy` opens it. `agy` is given a helper instead of a browser, which only says
 * which page it was asked for, so that GoodVibes can show the page where the user is.
 */
import { delimiter } from 'node:path';
import { runCommand } from '@goodvibes/driver-core';
import { AntigravityError } from './error.ts';
import { askLocalPort } from './local-port.ts';

const MARKER = 'goodvibes-sign-in-page';
const HELPER_LIMIT_MS = 30_000;
const DELIVERY_LIMIT_MS = 10_000;
const MAX_ADDRESS_CHARS = 16_384;

/**
 * Writes the address to stderr and always succeeds: `agy` looks for another browser when it does not.
 * `%s` stands for the address, and a `:` (on Windows `;`) would begin another command.
 */
const HELPER: readonly string[] = process.platform === 'win32'
  ? [
      process.execPath.replaceAll('\\', '/'),
      '-e',
      `try { console.error("${MARKER} " + process.argv.at(-1)) } catch {}`,
      '%s',
    ]
  : ['/bin/sh', '-c', `trap "" PIPE; echo "${MARKER} $1" >&2; exit 0`, 'sh', '%s'];

/** The value of `BROWSER`, which is split like the line of a shell. */
export const ANTIGRAVITY_BROWSER_COMMAND = HELPER
  .map((part) => (/^[\w%/-]+$/.test(part) ? part : `'${part.replaceAll("'", `'"'"'`)}'`))
  .join(' ');

async function checkHelper(env: Readonly<Record<string, string>>, cwd: string): Promise<void> {
  const unusable = 'GoodVibes cannot keep Antigravity from opening a browser on this machine, so it does not start it.';
  if (ANTIGRAVITY_BROWSER_COMMAND.includes(delimiter)) throw new AntigravityError(unusable);
  const address = 'https://localhost/?check=1&for=sign-in';
  const [program, ...args] = HELPER.map((part) => part.replace('%s', address));
  const result = await runCommand([program!, ...args], { env, cwd, timeoutMs: HELPER_LIMIT_MS }).catch((err: unknown) => {
    const code = err instanceof Error && 'code' in err ? String(err.code) : '';
    throw new AntigravityError(['EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM'].includes(code)
      ? 'This machine has no room for another program right now. Try again in a moment.'
      : unusable);
  });
  if (result.stopped) {
    throw new AntigravityError(`The small helper program for Antigravity's sign-in did not finish within ${HELPER_LIMIT_MS / 1_000} seconds. Try again when this machine is less busy.`);
  }
  const saidOnlyThePage = result.stdout.trim() === '' && result.stderr.trim() === `${MARKER} ${address}`;
  if (result.exitCode !== 0 || !saidOnlyThePage) throw new AntigravityError(unusable);
}

let helperCheck: Promise<void> | undefined;

/** Throws when `agy` would open a browser by itself. A helper that has worked once is not tried again. */
export function checkAntigravityBrowserHelper(env: Readonly<Record<string, string>>, cwd: string): Promise<void> {
  if (!helperCheck) {
    const check = checkHelper(env, cwd);
    helperCheck = check;
    check.catch(() => { if (helperCheck === check) helperCheck = undefined; });
  }
  return helperCheck;
}

export interface AntigravitySignInLink {
  readonly url: string;
  readonly redirectUri: string;
  readonly state: string;
}

/** Where Google sends the user back to: a port `agy` listens on, or a page that shows a code. */
type SignInKind = 'loopback' | 'code';

const PAGES: Readonly<Record<SignInKind, string>> = {
  loopback: 'https://accounts.google.com/o/oauth2/v2/auth?',
  code: 'https://accounts.google.com/o/oauth2/auth?',
};

function returnsTo(kind: SignInKind, redirectUri: string): boolean {
  if (kind === 'code') return redirectUri === 'https://antigravity.google/oauth-callback';
  const port = Number(/^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})\/$/.exec(redirectUri)?.[1]);
  return port >= 1_024 && port <= 65_535;
}

/** The one value a query has under a name. */
function only(query: URLSearchParams, name: string): string | undefined {
  const values = query.getAll(name);
  return values.length === 1 ? values[0] : undefined;
}

/** The sign-in page in `value`, or nothing when it is not Google's or would not lead back to `agy`. */
export function parseAntigravitySignInLink(value: string, kind: SignInKind): AntigravitySignInLink | undefined {
  if (value.length > MAX_ADDRESS_CHARS || !value.startsWith(PAGES[kind]) || /[\s#]/.test(value) || !URL.canParse(value)) return undefined;
  const query = new URL(value).searchParams;
  const state = only(query, 'state');
  const redirectUri = only(query, 'redirect_uri');
  if (only(query, 'response_type') !== 'code' || !state || !/^\S{1,512}$/.test(state)) return undefined;
  return redirectUri && returnsTo(kind, redirectUri) ? { url: value, redirectUri, state } : undefined;
}

const PRINTED = 'Open the following link to authenticate the ACP server: ';

/** The sign-in page `agy acp` names in a line. Anybody may write to stderr, so only stdout is held to its word. */
export function antigravitySignInLine(line: string, from: 'stdout' | 'stderr'): string | undefined {
  const start = [PRINTED, ...(from === 'stderr' ? [`${MARKER} `] : [])].find((words) => line.startsWith(words));
  if (start === undefined) return undefined;
  const link = parseAntigravitySignInLink(line.slice(start.length).trim(), 'loopback');
  if (!link && from === 'stdout') {
    throw new AntigravityError('Antigravity named a sign-in page that is not one of Google\'s, so GoodVibes does not open it.');
  }
  return link?.url;
}

const MAX_CODE_CHARS = 2_048;

/** Whether the pasted address is the page on which Google shows the code of this very sign-in. */
function showsCodeOf({ redirectUri, state }: AntigravitySignInLink, address: URL): boolean {
  if (address.origin + address.pathname !== redirectUri) return false;
  const query = address.searchParams;
  return only(query, 'state') === state && Boolean(only(query, 'code'));
}

/** The line to type into `agy acp --login` for what the user pasted; nothing when that is no answer to its page. */
export function lineForAntigravityLogin(link: AntigravitySignInLink, pasted: string): string | undefined {
  const answer = pasted.trim();
  if (answer.length > MAX_ADDRESS_CHARS) return undefined;
  if (URL.canParse(answer)) {
    const address = new URL(answer);
    return showsCodeOf(link, address) ? address.href : undefined;
  }
  // Google's codes are made of these characters. Anything else could be a line of its own for the program.
  const isCode = answer.length <= MAX_CODE_CHARS && /^[\w~./-]+$/.test(answer);
  return isCode ? answer : undefined;
}

/** The address the browser ended on, when it is the answer to this sign-in. Throws with what is wrong with it. */
export function antigravityReturnAddress(link: AntigravitySignInLink, pasted: string): URL {
  const text = pasted.trim();
  if (text.length > MAX_ADDRESS_CHARS) throw new AntigravityError('That is too long for the address this sign-in ends on.');
  if (!URL.canParse(text)) throw new AntigravityError('That is not an address. Copy the whole line from the address bar of your browser.');
  const address = new URL(text);
  const query = address.searchParams;
  if (`${address.origin}${address.pathname}` !== link.redirectUri || address.username || address.password || address.hash) {
    throw new AntigravityError(`That is not the page this sign-in ends on. Its address begins with ${link.redirectUri}`);
  }
  if (only(query, 'state') !== link.state) {
    throw new AntigravityError('That address belongs to another sign-in. Open the page shown here and copy the address you end on.');
  }
  const answers = [...query.getAll('code'), ...query.getAll('error')];
  if (answers.length !== 1 || !answers[0]) {
    throw new AntigravityError('Google\'s answer is missing from that address. Copy it again, from its beginning to its end.');
  }
  if (query.has('iss') && only(query, 'iss') !== 'https://accounts.google.com') {
    throw new AntigravityError('That address does not come from Google.');
  }
  return address;
}

/** Hand Google's answer to the `agy` that waits for it, as the user's browser would on this machine. */
export async function deliverAntigravityReturn(address: URL, signal: AbortSignal): Promise<boolean> {
  try {
    const { status } = await askLocalPort(
      Number(address.port),
      { method: 'GET', path: `${address.pathname}${address.search}` },
      AbortSignal.any([signal, AbortSignal.timeout(DELIVERY_LIMIT_MS)]),
    );
    return status >= 200 && status < 300;
  } catch {
    return false;
  }
}
