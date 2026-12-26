/**
 * Ends this browser's sign-ins in the service. While the service can't be reached it is told again and again, also by a page
 * that is loaded later: until then the browser holds a cookie that would sign the next page in.
 */
import { endSignIn, isPairingToken, isWithCookie, newIdempotencyKey, type SignInToEnd } from '@goodvibes/client-runtime';
import { forgetSealed, keepSealed, readSealed, SIGN_OUT } from './relay-pairings.ts';
import { safeGetLocalStorage, safeRemoveLocalStorage, safeSetLocalStorage } from './safe-browser.ts';

const DUE_KEY = 'gv_sign_out_due';
const FIRST_PAUSE_MS = 1_000;
const LONGEST_PAUSE_MS = 30_000;

/** What all tabs still have to end. What has a token is kept encrypted, under its id. */
interface Kept extends Partial<Pick<SignInToEnd, 'base' | 'headers'>> {
  /** The same in every tab for a cookie, which the tabs share. */
  readonly id: string;
}

/** What this tab has to end, with the call that is under way for it. */
const due = new Map<string, { readonly signIn: SignInToEnd; readonly call: AbortController }>();
let canKeep = false;

function allKept(): readonly Kept[] {
  try {
    const kept: unknown = JSON.parse(safeGetLocalStorage(DUE_KEY) ?? '[]');
    return Array.isArray(kept) ? kept as Kept[] : [];
  } catch {
    return [];
  }
}

function keep(kept: readonly Kept[]): void {
  canKeep = kept.length > 0 ? safeSetLocalStorage(DUE_KEY, JSON.stringify(kept)) : safeRemoveLocalStorage(DUE_KEY);
}

/** Another tab was faster. A cookie can belong to a new sign-in by now. */
const isEndedElsewhere = (id: string): boolean => canKeep && !allKept().some((one) => one.id === id);

function isEnded(id: string): void {
  const ended = due.get(id);
  due.delete(id);
  ended?.call.abort();
  if (!isEndedElsewhere(id)) keep(allKept().filter((one) => one.id !== id));
  if (ended?.signIn.token) forgetSealed(SIGN_OUT + id);
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => {
  const goOn = (): void => {
    clearTimeout(timer);
    window.removeEventListener('online', goOn);
    resolve();
  };
  const timer = setTimeout(goOn, ms);
  window.addEventListener('online', goOn);
});

async function untilEnded(id: string, signIn: SignInToEnd, onNotReached: () => void): Promise<void> {
  const call = new AbortController();
  const isOver = (): boolean => due.get(id)?.call !== call;
  due.set(id, { signIn, call });
  for (let ms = FIRST_PAUSE_MS; !await endSignIn(signIn, { signal: call.signal }); ms = Math.min(ms * 2, LONGEST_PAUSE_MS)) {
    if (isOver()) return;
    if (ms === FIRST_PAUSE_MS) onNotReached();
    await pause(ms);
    if (isOver()) return;
    if (isEndedElsewhere(id)) break;
  }
  if (!isOver()) isEnded(id);
}

/** @param onNotReached a service didn't answer. It is told as soon as it does. */
export function endSignIns(
  signIns: readonly SignInToEnd[],
  { withCookie = true, onNotReached }: { readonly withCookie?: boolean | undefined; readonly onNotReached?: (() => void) | undefined } = {},
): void {
  // Several connections of a page can be signed in with the same. The key of the service itself stays good, and one that was
  // made for a program too.
  const tokens = new Map(signIns.filter(({ token }) => isPairingToken(token)).map((signIn) => [JSON.stringify(signIn), signIn]));
  const cookies = new Map((withCookie ? signIns.filter(isWithCookie) : [])
    .map(({ base, headers }) => [JSON.stringify([base, headers]), { base, headers }]));
  const toEnd: readonly (readonly [id: string, signIn: SignInToEnd])[] = [
    ...[...tokens.values()].map((signIn) => [newIdempotencyKey(), signIn] as const),
    ...cookies,
  ];
  if (toEnd.length === 0) return;
  let isSaid = false;
  const sayOnce = (): void => {
    if (!isSaid) onNotReached?.();
    isSaid = true;
  };
  keep([
    ...allKept().filter(({ id }) => !cookies.has(id)),
    ...toEnd.map(([id, { token, base, headers }]): Kept => (token ? { id } : { id, base, ...(headers ? { headers } : {}) })),
  ]);
  for (const [id, signIn] of toEnd) {
    if (signIn.token) void keepSealed(SIGN_OUT + id, signIn);
    void untilEnded(id, signIn, sayOnce);
  }
}

/** For a new sign-in at this page's address, which a late sign-out would end. Answers false while the service can't be reached. */
export async function freeCookie(): Promise<boolean> {
  const cookies = [...due].filter(([, { signIn }]) => !signIn.token);
  await Promise.all(cookies.map(async ([id, { signIn }]) => {
    if (isEndedElsewhere(id) || await endSignIn(signIn)) isEnded(id);
  }));
  return cookies.every(([id]) => !due.has(id));
}

/** Resolves once a new sign-in at one of these addresses is safe from a late sign-out. */
export async function cookieIsFree(bases: readonly string[]): Promise<void> {
  if (!bases.some((base) => isWithCookie({ base }))) return;
  while (!await freeCookie()) await pause(FIRST_PAUSE_MS);
}

/** For a page that starts: goes on with the sign-outs that the pages before it could not finish. */
export async function goOnSigningOut(): Promise<void> {
  for (const { id, base, headers } of allKept()) {
    if (due.has(id)) continue;
    canKeep = true;
    const signIn = base === undefined ? await readSealed(SIGN_OUT + id) as SignInToEnd | undefined : { base, ...(headers ? { headers } : {}) };
    if (signIn) void untilEnded(id, signIn, () => {});
    else isEnded(id);
  }
}
