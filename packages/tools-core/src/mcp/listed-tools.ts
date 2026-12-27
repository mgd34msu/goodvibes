/** What a server answers to `tools/list`: the tools that can be used, and those that can't, each with its reason. */
import type { McpLeftOutTool } from '@goodvibes/contracts';
import { isNestedTooDeeply, whyNotAToolName } from './tool-pinning.ts';

export interface RawMcpTool {
  readonly name: string;
  readonly description?: string | undefined;
  readonly inputSchema?: Record<string, unknown> | undefined;
  readonly annotations?: unknown;
  readonly outputSchema?: unknown;
  readonly title?: string | undefined;
  readonly _meta?: unknown;
}

/** The tools of a server, how many of them its first page holds, and those that can't be used. */
export interface ToolList {
  readonly tools: readonly RawMcpTool[];
  readonly onFirstPage: number;
  readonly leftOut: readonly McpLeftOutTool[];
}

/** Far more than any server has; only one whose list never ends gets there. */
const MAX_LISTED_TOOLS = 10_000;

/** So much of a name that is too long is enough to find the tool. */
const SHOWN_OF_NAME = 60;

const isPlainJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function toolsOnPage(page: unknown): readonly unknown[] {
  const listed = isPlainJsonObject(page) ? page['tools'] : undefined;
  return Array.isArray(listed) ? listed : [];
}

const shownName = (name: string): string =>
  (name.length > SHOWN_OF_NAME ? `${name.slice(0, SHOWN_OF_NAME)}…` : name)
    .replace(/[\x00-\x1f\x7f-\x9f]/g, (sign) => `\\x${sign.charCodeAt(0).toString(16).padStart(2, '0')}`);

/** The tool, or why it can't be used. Servers in Python send `null` for what they leave open. */
function readTool(item: unknown): RawMcpTool | McpLeftOutTool {
  if (!isPlainJsonObject(item)) return {};
  const { name, description, inputSchema, annotations, outputSchema, title, _meta } = item;
  if (typeof name !== 'string' || name.length === 0) return {};
  const leftOut = (why: string): McpLeftOutTool => ({ name: shownName(name), why });
  const whyNotName = whyNotAToolName(name);
  if (whyNotName !== undefined) return leftOut(whyNotName);
  if (description != null && typeof description !== 'string') return leftOut('a description that is not a text');
  if (inputSchema != null && !isPlainJsonObject(inputSchema)) return leftOut("a description of its input that can't be read");
  const tool: RawMcpTool = {
    name,
    ...(typeof description === 'string' ? { description } : {}),
    ...(isPlainJsonObject(inputSchema) ? { inputSchema } : {}),
    ...(isPlainJsonObject(annotations) ? { annotations } : {}),
    ...(isPlainJsonObject(outputSchema) ? { outputSchema } : {}),
    ...(typeof title === 'string' ? { title } : {}),
    ...(isPlainJsonObject(_meta) ? { _meta } : {}),
  };
  return isNestedTooDeeply(tool) ? leftOut('a description nested too deeply') : tool;
}

const isUsable = (tool: RawMcpTool | McpLeftOutTool): tool is RawMcpTool => tool.name !== undefined && !('why' in tool);

export async function readToolList(serverId: string, request: (method: string, params: unknown) => Promise<unknown>): Promise<ToolList> {
  const tools: RawMcpTool[] = [];
  const leftOut: McpLeftOutTool[] = [];
  const namesBefore = new Set<string>();
  const cursors = new Set<string>();
  let onFirstPage: number | undefined;
  let page = await request('tools/list', {});
  for (;;) {
    const namesHere = new Set<string>();
    for (const tool of toolsOnPage(page).map(readTool)) {
      // A server that does not know of pages can answer with the first one again and again.
      if (tool.name !== undefined && namesBefore.has(tool.name)) continue;
      if (!isUsable(tool)) leftOut.push(tool);
      else if (namesHere.has(tool.name)) leftOut.push({ name: tool.name, why: 'the same name as another one' });
      else tools.push(tool);
      if (tool.name !== undefined) namesHere.add(tool.name);
    }
    for (const name of namesHere) namesBefore.add(name);
    onFirstPage ??= tools.length;
    const cursor = isPlainJsonObject(page) ? page['nextCursor'] : undefined;
    if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) return { tools, onFirstPage, leftOut };
    cursors.add(cursor);
    if (tools.length + leftOut.length > MAX_LISTED_TOOLS || cursors.size > MAX_LISTED_TOOLS) {
      throw new Error(`MCP server "${serverId}" lists tools without end`);
    }
    page = await request('tools/list', { cursor });
  }
}
