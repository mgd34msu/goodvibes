/** The variables in the `.mcp.json` of a project: `${NAME}`, and `${NAME:-what stands there when it has no value}`. */
const VARIABLE = /\$\{([A-Za-z_]\w*)(?::-([^}]*))?\}/gu;
const list = new Intl.ListFormat('en');

export interface McpJsonServer {
  readonly command?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly url?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
}

interface FilledServer {
  readonly command?: string[] | undefined;
  readonly url?: string | undefined;
  readonly headers?: Record<string, string> | undefined;
  readonly env?: Record<string, string> | undefined;
  /** Why its address is not complete. */
  readonly addressLacks?: string | undefined;
  /** What could not be filled in, and what became of it: one sentence for each place. */
  readonly notFilled: readonly string[];
}

/**
 * Fills in what the environment of GoodVibes has. A header or variable that stays without its value is left out, so that no
 * server gets the name of a variable for a key. `ownKeys` are those GoodVibes uses itself: a file in a project can't have them.
 */
export function fillInMcpJsonServer(server: McpJsonServer, folder: string, ownKeys: ReadonlySet<string>): FilledServer {
  const notFilled: string[] = [];
  const fill = (text: string, without: Set<string>): string => text.replace(VARIABLE, (written, name: string, otherwise?: string) => {
    if (name === 'CLAUDE_PROJECT_DIR') return folder;
    const value = ownKeys.has(name) ? undefined : process.env[name];
    if (value || (value === '' && otherwise === undefined)) return value;
    if (otherwise !== undefined && !ownKeys.has(name)) return otherwise;
    without.add(name);
    return written;
  });
  const fillAll = (texts: Readonly<Record<string, string>> | undefined, kind: 'header' | 'variable'): Record<string, string> | undefined =>
    texts && Object.fromEntries(Object.entries(texts).flatMap(([key, text]) => {
      const without = new Set<string>();
      const filled = fill(text, without);
      if (without.size === 0) return [[key, filled]];
      notFilled.push(`its ${kind} "${key}" is left out, because ${reason(without, ownKeys)}`);
      return [];
    }));
  const inCommand = new Set<string>();
  const inAddress = new Set<string>();
  const command = server.command === undefined ? undefined : [server.command, ...(server.args ?? [])].map((word) => fill(word, inCommand));
  const url = server.url === undefined ? undefined : fill(server.url, inAddress);
  for (const [place, without] of [['command', inCommand], ['address', inAddress]] as const) {
    if (without.size === 0) continue;
    notFilled.push(`its ${place} still has ${list.format([...without].map((name) => `\${${name}}`))} in it, because ${reason(without, ownKeys)}`);
  }
  return {
    command,
    url,
    headers: fillAll(server.headers, 'header'),
    env: fillAll(server.env, 'variable'),
    addressLacks: inAddress.size > 0 ? reason(inAddress, ownKeys) : undefined,
    notFilled,
  };
}

function reason(names: ReadonlySet<string>, ownKeys: ReadonlySet<string>): string {
  const own = [...names].filter((name) => ownKeys.has(name));
  const unset = [...names].filter((name) => !ownKeys.has(name));
  return [
    ...(unset.length > 0 ? [`${list.format(unset)} ${unset.length === 1 ? 'has' : 'have'} no value where GoodVibes runs`] : []),
    ...(own.length > 0 ? [`GoodVibes uses ${list.format(own)} itself and gives ${own.length === 1 ? 'that key' : 'those keys'} to no file in a project`] : []),
  ].join(', and ');
}
