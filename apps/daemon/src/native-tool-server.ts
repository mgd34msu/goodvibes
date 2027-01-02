/**
 * GoodVibes' own tools for an outside program. The program has tools of its own for files and commands. What only GoodVibes
 * can do it finds at a server that GoodVibes is for it: in every chat agents with any model the user has, and as the
 * assistant also its list, mail, the calendar and purchases.
 */
import type { DriverApprovalRequest, DriverMcpCall } from '@goodvibes/driver-core';
import { parseToolInput, type CoreToolDefinition, type ToolRunOutput } from '@goodvibes/tools-core';
import type { DaemonContext } from './daemon-context.ts';
import { namesOfTool } from './mcp-pages.ts';
import { toldOfAgentModels } from './rpc-agent-models.ts';

/** What GoodVibes is called as a server of a program. */
const NAMES = ['goodvibes', 'goodvibes-tools'] as const;

/** Every program that can work as the assistant has these itself, or something like them. */
const OF_PROGRAMS: ReadonlySet<string> = new Set([
  'read', 'write', 'edit', 'multi_edit', 'undo_edit', 'glob', 'grep', 'exec', 'bg_exec', 'repl', 'python_ptc',
  'codemode', 'codemode_classify', 'todo', 'repo_map',
  'codebase_status', 'codebase_build', 'codebase_search', 'codebase_keep_current',
]);

/** What a program has of them in a chat of the user's. Its own agents only have its own models, and are not seen in GoodVibes. */
const FOR_AGENTS: ReadonlySet<string> = new Set(['delegate', 'delegate_wait', 'delegate_manage', 'delegate_bring', 'agent_models', 'agent_models_change']);

type Tools = Pick<DaemonContext, 'agentModels' | 'mcpClients' | 'tools' | 'live'>;

export interface OwnToolCall {
  readonly sessionId: string;
  readonly toolName: string;
  readonly input: Record<string, unknown>;
  /** The call in the chat that the program shows for it, once that is known. */
  readonly callId?: string | undefined;
  readonly signal: AbortSignal;
  readonly onProgress?: ((said: string, since?: number) => void) | undefined;
}

export type UseOwnTool = (call: OwnToolCall) => Promise<ToolRunOutput>;

/** The name of the server. A server of the user keeps its own. */
export const ownServerName = ({ mcpClients }: Pick<Tools, 'mcpClients'>): string => (mcpClients.has(NAMES[0]) ? NAMES[1] : NAMES[0]);

const isAssistant = ({ live }: Pick<Tools, 'live'>, sessionId: string): boolean => live.assistant?.instructionsFor(sessionId) !== undefined;

/** The tools an outside program gets from GoodVibes in this session. */
export function ownToolsFor(daemon: Pick<Tools, 'tools' | 'live'>, sessionId: string): CoreToolDefinition[] {
  // Those of MCP servers come from the server they belong to.
  const isForIt = isAssistant(daemon, sessionId) ? (name: string) => !OF_PROGRAMS.has(name) && !name.startsWith('mcp:') : (name: string) => FOR_AGENTS.has(name);
  return daemon.tools.listDirectTools(sessionId).filter(({ name }) => isForIt(name));
}

/** What a program is told of them: the assistant's instructions call them by the names they have here. */
export function aboutOwnTools(daemon: Tools, sessionId: string): string {
  const names = ownToolsFor(daemon, sessionId).map(({ name }) => `\`${name}\``);
  if (names.length === 0) return '';
  if (!isAssistant(daemon, sessionId)) {
    const chosen = toldOfAgentModels(daemon.agentModels.all());
    return `The MCP server "${ownServerName(daemon)}" is GoodVibes, the app the user talks to you in. With ${names.join(', ')} it has agents work beside you that can have any model and any program the user has, not only yours, and the user sees them at work. `
      + (chosen ? `Use these rather than subagents of your own.\n${chosen}` : 'Use these when the user wants an agent, or wants something done by another model or program than you.');
  }
  return `The MCP server "${ownServerName(daemon)}" has these tools, and they are what is meant wherever one of them is named here: ${names.join(', ')}. `
    + 'For what they do, use them and nothing of your own: it goes on in GoodVibes, where the user sees it.';
}

/** The tool a program shows, or asks for, under this name. */
export function ownToolShownAs(daemon: Omit<Tools, 'agentModels'>, sessionId: string, shownAs: string): string | undefined {
  const own = ownToolsFor(daemon, sessionId);
  const server = own.length === 0 ? '' : ownServerName(daemon);
  return own.find(({ name }) => namesOfTool(server, name).has(shownAs))?.name;
}

/** What such a call does, in the words GoodVibes has for it; nothing for any other call. */
export function labelOfOwnCall(daemon: Tools, sessionId: string, { toolName, arguments: input }: DriverMcpCall): string | undefined {
  const name = input === undefined ? undefined : ownToolShownAs(daemon, sessionId, toolName);
  const tool = name === undefined ? undefined : daemon.tools.get(name, sessionId);
  const parsed = tool && parseToolInput(tool.inputSchema, input);
  return parsed?.success ? tool?.describeActivity(parsed.data, { sessionId }).label : undefined;
}

/** Whether a program asks for one of them. GoodVibes judges the call itself when it comes in, as it does for its own agent. */
export function isForOwnTool(daemon: Tools, sessionId: string, { toolName, questions }: Pick<DriverApprovalRequest, 'toolName' | 'questions'>): boolean {
  if (questions?.length || ownToolsFor(daemon, sessionId).length === 0) return false;
  // Codex names only the server.
  return toolName === `mcp__${ownServerName(daemon)}` || ownToolShownAs(daemon, sessionId, toolName) !== undefined;
}
