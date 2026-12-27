import type { QuickJSContext, QuickJSHandle } from 'quickjs-emscripten-core';

/** What a plugin or a script of code mode gave where a text belongs: what it threw, printed, logged or shows. */

const isSaid = (text: unknown): text is string => typeof text === 'string' && text.trim() !== '';

/**
 * A copied value as a text: a text as it is, an error by its name, what it says and what else it has, and everything else with
 * all that is in it.
 */
export function textOfValue(value: unknown): string {
  if (typeof value !== 'object' || value === null) return String(value);
  const { name, message } = value as { readonly name?: unknown; readonly message?: unknown };
  if (typeof name !== 'string' || typeof message !== 'string') return JSON.stringify(value);
  const said = [name, message].filter(isSaid).join(': ');
  const more = JSON.stringify({ ...value, name: undefined, message: undefined });
  return more === '{}' ? said : `${said} ${more}`.trimStart();
}

/** What a copied value that was thrown says, or `undefined` when it says nothing. */
function reasonOf(thrown: unknown): string | undefined {
  if (typeof thrown === 'string') return isSaid(thrown) ? thrown : undefined;
  if (thrown === undefined || thrown === null) return undefined;
  if (typeof thrown !== 'object') return String(thrown);
  const { name, message, errors, cause } = thrown as Readonly<Record<string, unknown>>;
  if (isSaid(message)) return message;
  if (typeof name !== 'string' || typeof message !== 'string') return textIn(thrown);
  // An error without a text of its own, such as the one of `Promise.any`, is told by those it came from.
  const reasons = [...(Array.isArray(errors) ? errors : []), cause].flatMap((one: unknown) => reasonOf(one) ?? []);
  if (reasons.length > 0) return reasons.join('; ');
  const more = textIn({ ...thrown, name: undefined, message: undefined, errors: undefined, cause: undefined });
  return more === undefined ? undefined : `${name} ${more}`.trimStart();
}

function textIn(holder: object): string | undefined {
  const text = JSON.stringify(holder);
  return text === '{}' || text === '[]' ? undefined : text;
}

/**
 * What is said about something that a script has thrown. That can be anything: an error, one without a text, an object, or
 * nothing at all. `read` copies a part of it.
 */
export function textOfThrown(ctx: QuickJSContext, thrown: QuickJSHandle, read: (part: QuickJSHandle) => unknown): string {
  if (ctx.typeof(thrown) === 'object' && !ctx.sameValue(thrown, ctx.null)) {
    // Asked for by itself: an object of a class can have it without showing it.
    const messageH = ctx.getProp(thrown, 'message');
    try {
      const message = ctx.typeof(messageH) === 'string' ? read(messageH) : undefined;
      if (isSaid(message)) return message;
    } finally {
      messageH.dispose();
    }
  }
  const copy = read(thrown);
  const reason = reasonOf(copy);
  if (reason !== undefined) return reason;
  const name = typeof copy === 'object' && copy !== null && 'name' in copy ? copy.name : undefined;
  return `No reason was given${isSaid(name) && name !== 'Error' ? ` (${name})` : ''}.`;
}
