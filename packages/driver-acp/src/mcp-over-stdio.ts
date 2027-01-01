/**
 * MCP servers for an agent that takes none over HTTP. Every agent can start a server as a program, so it gets a small one of
 * GoodVibes' own, which hands each message to the server and writes down what comes back.
 */
import type { DriverMcpServerSpec } from '@goodvibes/driver-core';
import { LEAVING_BUN_ARGS, throughOwnBun } from '@goodvibes/sandbox';

/** The address and its headers come as variables: other users of the computer can read the arguments of a program. */
const PROGRAM = String.raw`
const { MCP_SERVER_URL: url = '', MCP_SERVER_HEADERS: headers = '{}' } = process.env;
// A proxy does not find its way to this computer.
if (['127.0.0.1', '[::1]', 'localhost'].includes(new URL(url).hostname)) process.env.NO_PROXY = process.env.no_proxy = '*';

const say = (text) => {
  const line = text.replace(/[\r\n]+/g, ' ').trim();
  if (line) process.stdout.write(line + '\n');
};

async function* linesOf(stream) {
  const decoder = new TextDecoder();
  let parts = [];
  for await (const piece of stream) {
    const [first, ...others] = decoder.decode(piece, { stream: true }).split('\n');
    parts.push(first);
    for (const next of others) {
      yield parts.join('');
      parts = [next];
    }
  }
  yield parts.join('');
}

async function* answersOf(response) {
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    yield await response.text();
    return;
  }
  let data = [];
  for await (const line of linesOf(response.body ?? [])) {
    if (line.startsWith('data:')) data.push(line.slice(5));
    else if (line.trim() === '' && data.length > 0) {
      yield data.join('\n');
      data = [];
    }
  }
}

const read = (text) => {
  try {
    return JSON.parse(text) ?? {};
  } catch {
    return {};
  }
};

async function pass(text) {
  const { id, method } = read(text);
  let isAnswered = id === undefined || method === undefined;
  const fail = (message) => {
    if (!isAnswered) say(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message } }));
  };
  try {
    const response = await fetch(url, {
      method: 'POST',
      timeout: false,
      headers: { ...JSON.parse(headers), 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: text,
    });
    for await (const answer of answersOf(response)) {
      const said = read(answer);
      if (said.jsonrpc !== undefined) {
        say(answer);
        if (said.id === id && said.method === undefined) isAnswered = true;
      } else if (!response.ok) {
        fail(said.message ?? 'The MCP server answered with HTTP ' + response.status + '.');
        return;
      }
    }
    fail('The MCP server did not answer.');
  } catch (err) {
    fail('The MCP server could not be reached: ' + (err?.message ?? err));
  }
}

for await (const line of linesOf(process.stdin)) if (line.trim()) void pass(line);
process.exit(0);
`;

/** The server as a program to start. */
export function serverOverStdio({ url, headers }: DriverMcpServerSpec): { readonly command: readonly string[]; readonly env: Readonly<Record<string, string>> } {
  return {
    command: throughOwnBun(['bun', ...LEAVING_BUN_ARGS, '-e', PROGRAM], process.execPath),
    env: { MCP_SERVER_URL: url ?? '', MCP_SERVER_HEADERS: JSON.stringify(headers ?? {}) },
  };
}

export const withoutServersNote = (agent: string, servers: readonly string[]): string =>
  `${agent} takes no MCP servers from GoodVibes, so it works without these here: ${servers.join(', ')}.`;
