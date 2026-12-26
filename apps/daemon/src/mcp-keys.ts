/** What a user gives an MCP server so that it lets them in: a key for an address, variables for a local program. */
import type { Database } from 'bun:sqlite';
import { isAtServerOf, type McpNotKept, type McpServerKey, type McpServerVariable } from '@goodvibes/contracts';
import { buildSanitizedEnv } from '@goodvibes/sandbox';
import type { EncryptedSecretsStore } from '@goodvibes/secrets';

/** Where a server is, as it is saved with its headers and variables: its address, or the command of a program. */
export function placeOf({ url, command }: { readonly url?: string | null | undefined; readonly command?: readonly string[] | undefined }): string {
  return url || JSON.stringify(command ?? []);
}

/** Under which names the keys and variables of the saved servers are stored, and where each server is. */
export function mcpKeyPlaces(db: Database): Record<string, string> {
  const rows = db.query<{ id: string; url: string | null; command_json: string | null }, []>('SELECT id, url, command_json FROM mcp_servers').all();
  return Object.fromEntries(rows.flatMap(({ id, url, command_json: command }) => {
    const place = url || command || placeOf({});
    return [[`mcp.${id}.headers`, place], [`mcp.${id}.env`, place]];
  }));
}

/**
 * The saved headers or variables of a server that is at `place`. When the service ended while it saved a new key
 * together with a new address, the key can stand there beside the former address, and is sent to no other than its own.
 */
export function savedValues(
  secrets: EncryptedSecretsStore,
  id: string,
  kind: 'headers' | 'env',
  place: string,
): { readonly values?: Record<string, string> | undefined; readonly isForAnother: boolean } {
  const raw = secrets.get(`mcp.${id}.${kind}`);
  if (!raw) return { isForAnother: false };
  const savedFor = secrets.savedFor(`mcp.${id}.${kind}`);
  if (savedFor !== undefined && savedFor !== place && !isAtServerOf(place, savedFor)) return { isForAnother: true };
  try {
    return { values: JSON.parse(raw) as Record<string, string>, isForAnother: false };
  } catch {
    return { isForAnother: false };
  }
}

export interface McpKeyChange {
  readonly value: string;
  /** The header it is sent in; without one it is sent as `Authorization: Bearer …`. */
  readonly header?: string | undefined;
}

export interface McpVariableChange {
  readonly value: string;
  /** Not a secret: the user sees its value again. */
  readonly isShown?: boolean | undefined;
}

type Values = Readonly<Record<string, string>>;

const HEADER_NAME_RE = /^[\w!#$%&'*+.^`|~-]+$/;
/** The connection sets these itself. */
const OWN_HEADER_RE = /^(?:accept|connection|content-(?:length|type)|host|mcp-(?:method|name|param-.*|protocol-version|session-id)|transfer-encoding)$/i;
const VARIABLE_NAME_RE = /^[A-Za-z_]\w*$/;
/** Headers that hold a key by their name, for servers from an `.mcp.json` or an earlier version. */
const KEY_HEADER_RE = /key|token|secret|auth|passw|credential|cookie/i;
const HAS_SCHEME_RE = /^[A-Za-z][\w-]* +\S/;

export function isAuthorization(header: string | undefined): boolean {
  return header?.toLowerCase() === 'authorization';
}

/** The header that holds the key of a server, if it has one. `saved`: the one the user gave it in. */
export function keyHeaderOf(headers: Values | undefined, saved?: string): string | undefined {
  const names = Object.keys(headers ?? {});
  return (saved ? names.find((name) => name === saved) : undefined) ?? names.find(isAuthorization) ?? names.find((name) => KEY_HEADER_RE.test(name));
}

/** The key as the user sees it: where it is sent, never the key itself. */
export function shownKey(headers: Values | undefined, saved?: string): McpServerKey | undefined {
  const header = keyHeaderOf(headers, saved);
  if (!header) return undefined;
  return isAuthorization(header) && HAS_SCHEME_RE.test(headers?.[header] ?? '') ? {} : { header };
}

/** The headers with another key, or without one; the others stay. A server can have a key in more than one header. */
export function withKey(headers: Values | undefined, saved: string | undefined, key: McpKeyChange | null): { readonly headers: Record<string, string>; readonly header?: string } {
  const old = keyHeaderOf(headers, saved);
  const all = Object.entries(headers ?? {});
  if (!key) return { headers: Object.fromEntries(all.filter(([name]) => name !== old)) };
  const value = key.value.trim();
  if (!value) throw new Error('The key is empty.');
  if (/[\r\n\0]/.test(value)) throw new Error('The key has more than one line.');
  const header = key.header?.trim() || 'Authorization';
  if (!HEADER_NAME_RE.test(header)) throw new Error(`"${header}" is not the name of a header.`);
  if (OWN_HEADER_RE.test(header)) throw new Error(`The header "${header}" is not free for a key.`);
  const sent = key.header?.trim() || HAS_SCHEME_RE.test(value) ? value : `Bearer ${value}`;
  const isIt = (name: string): boolean => name.toLowerCase() === header.toLowerCase();
  // It takes the place of what is in its header; in a header that is new it takes the place of the key there was.
  const isNew = !all.some(([name]) => isIt(name));
  return {
    headers: { ...Object.fromEntries(all.filter(([name]) => !isIt(name) && !(isNew && name === old))), [header]: sent },
    header,
  };
}

/** What of these headers a server at another address does not get. A key that is given anew takes the place of the one there was. */
export function headersNotKept(headers: Values | undefined, saved: string | undefined, hasNewKey: boolean): readonly McpNotKept[] {
  const key = keyHeaderOf(headers, saved);
  const others = Object.keys(headers ?? {}).filter((name) => name !== key);
  return [...(key !== undefined && !hasNewKey ? ['key'] as const : []), ...(others.length > 0 ? ['headers'] as const : [])];
}

/** The headers without what a sign-in is sent in. */
export function withoutAuthorization(headers: Values): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !isAuthorization(name)));
}

/** The names, as they are saved, of the variables that are there and no secret. */
export function shownNames(saved: string | null | undefined, env: Values | undefined): readonly string[] {
  return (saved ? JSON.parse(saved) as readonly string[] : []).filter((name) => env?.[name] !== undefined);
}

/** The variables of a program as the user sees them. */
export function shownVariables(env: Values | undefined, shown: readonly string[]): McpServerVariable[] {
  return Object.entries(env ?? {}).map(([name, value]) => (shown.includes(name) ? { name, value } : { name }));
}

/** The variables with some of them set or removed, and the names of those that are no secret. */
export function withVariables(
  env: Values | undefined,
  shown: readonly string[],
  changes: Readonly<Record<string, McpVariableChange | null>>,
): { readonly env: Record<string, string>; readonly shown: readonly string[] } {
  const next = new Map(Object.entries(env ?? {}));
  const open = new Set(shown);
  for (const [name, change] of Object.entries(changes)) {
    open.delete(name);
    if (!change) {
      next.delete(name);
      continue;
    }
    if (!VARIABLE_NAME_RE.test(name)) throw new Error(`"${name}" is not the name of a variable.`);
    if (buildSanitizedEnv({}, { [name]: change.value })[name] === undefined) {
      throw new Error(`MCP servers do not get the variable "${name}" in GoodVibes: it could change what else the program loads.`);
    }
    if (/^(?:TMPDIR|TEMP|TMP)$/.test(name)) throw new Error(`GoodVibes sets "${name}" itself: each MCP server has a temporary folder of its own.`);
    if (change.value.includes('\0')) throw new Error(`The value of "${name}" can't be given to a program.`);
    next.set(name, change.value);
    if (change.isShown) open.add(name);
  }
  return { env: Object.fromEntries(next), shown: [...open].filter((name) => next.has(name)) };
}
