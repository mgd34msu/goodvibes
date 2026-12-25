import { createHash } from 'node:crypto';

/**
 * The names tools go to models under. Each provider has rules of its own: letters, digits, `_` and `-` pass everywhere,
 * 64 characters is the shortest limit, and some want no digit or `-` at the front. GoodVibes' own names are freer, like
 * `mcp:<server>:<tool>` in any script. Everything that is stored, shown or asked by name goes by a tool's own name.
 *
 * A name for models follows from the own name alone, so it is the same in every request, session and version, and no two
 * tools share one: `mcp__<server>__<tool>` as long as that can be read in one way only, and otherwise a shortened name
 * with a checksum of the whole one.
 */
const TAKEN_EVERYWHERE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const MCP_NAME = /^mcp:([^:]+):([^:]+)$/;
/** Only a shortened name ends like this. */
const CHECKSUM = /_x[0-9a-f]{20}$/;

function plainName(own: string): string | undefined {
  const [, server, tool] = MCP_NAME.exec(own) ?? [];
  if (server === undefined) return own.startsWith('mcp__') ? undefined : own;
  // The first `__` behind the front ends the server.
  return server.includes('__') || server.endsWith('_') ? undefined : `mcp__${server}__${tool}`;
}

const readable = (part: string, length: number): string => part.replace(/[^A-Za-z0-9-]+/g, '_').slice(0, length);

function shortenedName(own: string): string {
  const [, server, tool] = MCP_NAME.exec(own) ?? [];
  const front = server === undefined || tool === undefined
    ? `tool_${readable(own, 37)}`
    : `mcp__${readable(server, 14)}__${readable(tool, 21)}`;
  return `${front}_x${createHash('sha256').update(own).digest('hex').slice(0, 20)}`;
}

/** The name a model gets for a tool. */
export function nameForModels(own: string): string {
  const plain = plainName(own);
  return plain !== undefined && TAKEN_EVERYWHERE.test(plain) && !CHECKSUM.test(plain) ? plain : shortenedName(own);
}

/** A tool as a model gets it. */
export function toolForModels<T extends { readonly name: string; readonly description: string }>(tool: T): T {
  const name = nameForModels(tool.name);
  if (name === tool.name) return tool;
  return { ...tool, name, ...(CHECKSUM.test(name) ? { description: `Full name: ${tool.name}\n${tool.description}` } : {}) };
}

/** The own name of the tool a model calls. `known` are the own names it can have got. */
export function ownToolName(called: string, known: Iterable<string>): string {
  for (const own of known) if (nameForModels(own) === called) return own;
  // One that is gone still has its name in the answer to the call.
  const [, server, tool] = CHECKSUM.test(called) ? [] : /^mcp__(.+?)__(.+)$/.exec(called) ?? [];
  return server === undefined ? called : `mcp:${server}:${tool}`;
}
