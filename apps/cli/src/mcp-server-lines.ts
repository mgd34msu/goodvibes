/** MCP servers in words: the lists of them, and what came of a start, however long that takes. */
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import {
  isMcpServerConnected,
  mcpLeftOutToolsLine,
  mcpServerAfterCallsLine,
  mcpServerNextLine,
  mcpServerSignInLine,
  mcpServerStateLabel,
  toolCountText,
  type McpServerSignIn,
  type McpServerStanding,
} from '@goodvibes/contracts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

export interface ListedMcpServer extends McpServerStanding {
  readonly id: string;
  readonly transport: string;
  readonly project?: string | undefined;
  readonly toolCount: number;
  readonly lastError?: string | undefined;
}

export function mcpServerListText(servers: readonly ListedMcpServer[]): string {
  if (servers.length === 0) return 'No MCP server is added yet.\n';
  const lines = servers.flatMap((s) => {
    const next = mcpServerNextLine(s);
    const leftOut = mcpLeftOutToolsLine(s.leftOutTools);
    return [
      `  ${sanitizeDisplayText(s.id)} (${s.transport === 'stdio' ? 'program' : 'address'}) [${mcpServerStateLabel(s)}] · ${toolCountText(s.toolCount)} · ${sanitizeDisplayText(s.project ?? 'all projects')}`,
      ...(s.lastError && !s.isStarting ? [`    error: ${sanitizeDisplayText(s.lastError)}`] : []),
      ...(next ? [`    ${next}`] : []),
      ...(leftOut ? [`    ${sanitizeDisplayText(leftOut)}`] : []),
    ];
  });
  return `MCP servers (${servers.length}):\n${lines.join('\n')}\n`;
}

/** What removing a server answers. */
export interface McpRemoval {
  readonly removed?: boolean | undefined;
  readonly afterCalls?: boolean | undefined;
}

export function mcpRemovalText(id: string, { removed, afterCalls }: McpRemoval): string {
  const name = `MCP server "${sanitizeDisplayText(id)}"`;
  if (removed === false) return `There is no ${name}.\n`;
  return afterCalls ? `${name}: ${mcpServerAfterCallsLine('remove')}\n` : `The ${name} is removed.\n`;
}

/** What loading the `.mcp.json` of a project answers. */
export interface McpImport {
  readonly imported: readonly string[];
  readonly warnings: readonly string[];
}

export function mcpImportText({ imported, warnings }: McpImport): string {
  return [
    imported.length > 0
      ? `Saved ${imported.length} MCP server${imported.length === 1 ? '' : 's'} from .mcp.json: ${imported.map(sanitizeDisplayText).join(', ')}. Starting…`
      : warnings.length > 0 ? 'No MCP server was loaded from .mcp.json.' : 'There is no new MCP server in .mcp.json.',
    ...warnings.map((warning) => `  ${sanitizeDisplayText(warning)}`),
  ].join('\n');
}

const LOOK_AGAIN_MS = 300;

/** Says of each server what came of its start, as soon as that is known. Returns whether none of them failed. */
export async function tellMcpServerStarts(client: GoodVibesClient, ids: readonly string[], out: (text: string) => void): Promise<boolean> {
  const waiting = new Set(ids);
  let allWell = true;
  while (waiting.size > 0) {
    const { servers } = await client.call<{ readonly servers: readonly ListedMcpServer[] }>('mcp.servers.list', {});
    for (const id of waiting) {
      const server = servers.find((one) => one.id === id);
      if (server?.isStarting) continue;
      waiting.delete(id);
      const { text, isWell } = startOutcome(id, server);
      allWell &&= isWell;
      out(`${text}\n`);
    }
    if (waiting.size > 0) await new Promise<void>((resolve) => setTimeout(resolve, LOOK_AGAIN_MS));
  }
  return allWell;
}

function startOutcome(id: string, server: ListedMcpServer | undefined): { readonly text: string; readonly isWell: boolean } {
  const name = sanitizeDisplayText(id);
  if (!server) return { text: `MCP server "${name}" was removed before it had started.`, isWell: false };
  const { needsKey, needsSignIn, afterCalls, lastError } = server;
  if (isMcpServerConnected(server)) {
    const text = mcpServerAfterCallsLine(afterCalls);
    if (text) return { text: `MCP server "${name}": ${text}`, isWell: true };
    const leftOut = mcpLeftOutToolsLine(server.leftOutTools);
    return {
      text: [`Connected MCP server "${name}" (${toolCountText(server.toolCount)}).`, ...(leftOut ? [`  ${sanitizeDisplayText(leftOut)}`] : [])].join('\n'),
      isWell: true,
    };
  }
  if (needsKey || needsSignIn) return { text: [`MCP server "${name}": ${mcpServerSignInLine(server)}`, ...accessHints(name, server)].join('\n'), isWell: true };
  return {
    text: [
      `MCP server "${name}" did not start${lastError ? `: ${sanitizeDisplayText(lastError)}` : '.'}`,
      `  Try again: goodvibes mcp reconnect ${name}`,
      `  Remove it: goodvibes mcp remove ${name}`,
    ].join('\n'),
    isWell: false,
  };
}

/** How a server that wants a key or a sign-in gets it. */
export function accessHints(name: string, { needsKey, needsSignIn }: McpServerSignIn): readonly string[] {
  return [
    ...(needsKey ? [`  Give it a key: goodvibes mcp change ${name} --key`] : []),
    ...(needsSignIn ? [`  Sign in:       goodvibes mcp oauth ${name}`] : []),
  ];
}
