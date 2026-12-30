/** Which skills and plugins a reply used, told by its calls. */
import { skillOfCall } from '@goodvibes/contracts';

export interface CalledTool {
  readonly toolName: string;
  readonly label: string;
}

export interface ToolsUsed {
  readonly skills: ReadonlySet<string>;
  /** How often tools of each plugin or MCP server were called. */
  readonly plugins: ReadonlyMap<string, number>;
}

/** The server GoodVibes gives its own tools to outside programs with, which is no plugin. */
const OWN_SERVER = /^goodvibes(?:-tools)?$/u;

/** The MCP server a call goes to, as GoodVibes, Claude Code and Codex name it. */
export function serverOfCall({ toolName, label }: CalledTool): string | undefined {
  const server = (toolName === 'mcpToolCall' ? /^MCP ([^:]+):/u.exec(label) : /^mcp:([^:]+):|^mcp__(.+?)__/u.exec(toolName))?.slice(1).find(Boolean);
  return server === undefined || OWN_SERVER.test(server) ? undefined : server;
}

export function toolsUsed(calls: Iterable<CalledTool>, pluginOf: (call: CalledTool) => string | undefined): ToolsUsed {
  const skills = new Set<string>();
  const plugins = new Map<string, number>();
  for (const call of calls) {
    const skill = skillOfCall(call);
    if (skill !== undefined) skills.add(skill);
    const plugin = pluginOf(call);
    if (plugin !== undefined) plugins.set(plugin, (plugins.get(plugin) ?? 0) + 1);
  }
  return { skills, plugins };
}
