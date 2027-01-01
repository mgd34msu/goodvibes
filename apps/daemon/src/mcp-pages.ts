/** The pages of MCP tools: which call has one, what the page is told about that call, and what it tells the agent. */
import { tmpdir } from 'node:os';
import type { CallOfPage, McpCallResult, PageOfServer, ToolActivitySummary } from '@goodvibes/contracts';
import { FROM_A_PAGE, FROM_GOODVIBES } from '@goodvibes/contracts/message-notes';
import type { DriverMcpCall } from '@goodvibes/driver-core';
import type { EventSink } from '@goodvibes/kernel';
import { extractMcpToolUiResourceUri, nameForModels, type McpToolInfo } from '@goodvibes/tools-core';
import type { DaemonContext } from './daemon-context.ts';

type Servers = DaemonContext['mcpClients'];
type Fields = Readonly<Record<string, unknown>>;

/** What is kept of a call for its page, beside the output the conversation shows. */
interface KeptCall {
  readonly server: string;
  readonly uri: string;
  readonly tool?: string | undefined;
  readonly arguments?: unknown;
  readonly result?: unknown;
}

const PAGE_IN_TEXT = /\bui:\/\/[A-Za-z0-9._~:/?#@!$&*+,;=%-]+/;

/** Where the calls of a page are made that no chat has opened. GoodVibes' own folder is closed to every tool, and so is one around it to some. */
export const folderWithoutChat = (): string => tmpdir();

/** What rules and hooks call it when a page of a server is shown or loads something. */
export const nameForPagesOf = (server: string): string => `mcp:${server}:show_page`;

const RECORD = '#page';

/** Under this name what is kept for the page lies beside the output of its call. */
export const pageRecordOf = (callId: string): string => `${callId}${RECORD}`;

export const isPageRecord = (name: string): boolean => name.endsWith(RECORD);

const fields = (value: unknown): Fields | undefined =>
  (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined);

function* toolsOf(servers: Servers): Generator<McpToolInfo> {
  for (const { client } of servers.values()) yield* client.getDiscoveredToolInfos();
}

/** Each page of a server once, under the name of the first tool that has it. */
export function pagesOf(tools: readonly McpToolInfo[]): readonly PageOfServer[] {
  const pages = new Map<string, PageOfServer>();
  for (const { uiResourceUri: uri, title, name } of tools) if (uri && !pages.has(uri)) pages.set(uri, { uri, title: title ?? name });
  return [...pages.values()];
}

/** The names a program can show a tool of a server under. */
export function namesOfTool(serverId: string, name: string, qualifiedName = `mcp:${serverId}:${name}`): ReadonlySet<string> {
  const [server, tool] = [serverId, name].map((part) => part.replace(/[^A-Za-z0-9_-]/g, '_'));
  return new Set([
    qualifiedName,
    nameForModels(qualifiedName),
    `mcp__${server}__${tool}`,
    `${server}_${tool}`,
    `${serverId}/${name}`,
    `Tool: ${serverId}/${name}`,
    `${name} (${serverId} MCP Server)`,
  ]);
}

const knownNames = new WeakMap<McpToolInfo, ReadonlySet<string>>();

function namesOf(info: McpToolInfo): ReadonlySet<string> {
  const known = knownNames.get(info) ?? namesOfTool(info.serverId, info.name, info.qualifiedName);
  knownNames.set(info, known);
  return known;
}

/** The tool a program shows under this name. */
export function toolNamed(servers: Servers, name: string): McpToolInfo | undefined {
  for (const tool of toolsOf(servers)) if (namesOf(tool).has(name)) return tool;
  return undefined;
}

function toolWithPage(servers: Servers, uri: string): McpToolInfo | undefined {
  for (const tool of toolsOf(servers)) if (tool.uiResourceUri === uri) return tool;
  return undefined;
}

function pageInText(text: string): string | undefined {
  return extractMcpToolUiResourceUri({ 'ui/resourceUri': PAGE_IN_TEXT.exec(text)?.[0].replace(/[.,;:!?]+$/, '') });
}

/** The page an answer names, for the servers that say it there and not at the tool. */
function pageInAnswer(result: unknown): string | undefined {
  if (typeof result === 'string') return pageInText(result);
  const content = Array.isArray(result) ? result : fields(result)?.['content'];
  if (!Array.isArray(content)) return undefined;
  for (const item of content) {
    const block = fields(item);
    const resource = fields(block?.['resource']) ?? block;
    for (const said of [resource?.['uri'], block?.['text']]) {
      const uri = typeof said === 'string' ? pageInText(said) : undefined;
      if (uri) return uri;
    }
  }
  return undefined;
}

/** The pages the calls of one turn have. */
export class PagesOfTurn {
  private readonly kept = new Map<string, KeptCall>();
  /** Shown before its page was known. */
  private readonly shown = new Map<string, ToolActivitySummary>();

  constructor(
    private readonly servers: Servers,
    private readonly sink: Pick<EventSink, 'addToolOutputs'>,
    private readonly turn: { readonly sessionId: string; readonly turnId: string },
  ) {}

  note(callId: string, { toolName, arguments: input, result }: DriverMcpCall): void {
    const before = this.kept.get(callId);
    const named = result === undefined ? undefined : pageInAnswer(result);
    const tool = toolNamed(this.servers, toolName) ?? (named ? toolWithPage(this.servers, named) : undefined);
    const uri = tool?.uiResourceUri ?? before?.uri ?? named;
    const server = tool?.serverId ?? before?.server;
    if (!uri || !server) return;
    const now: KeptCall = {
      server,
      uri,
      tool: tool?.name ?? before?.tool,
      arguments: input ?? before?.arguments,
      result: result ?? before?.result,
    };
    const text = JSON.stringify(now);
    this.kept.set(callId, now);
    if (before && JSON.stringify(before) === text) return;
    this.sink.addToolOutputs(this.turn.sessionId, [{ turnId: this.turn.turnId, callId: pageRecordOf(callId), text }]);
  }

  /** The row of a call, with its page. */
  withPage(row: ToolActivitySummary): ToolActivitySummary {
    const kept = this.kept.get(row.callId);
    if (kept) return { ...row, page: { server: kept.server, uri: kept.uri } };
    this.shown.set(row.callId, row);
    return row;
  }

  /** The row once more, when only the answer has named the page. */
  lateRow(callId: string): ToolActivitySummary | undefined {
    const row = this.shown.get(callId);
    this.shown.delete(callId);
    return row && this.kept.has(callId) ? this.withPage(row) : undefined;
  }
}

/** What a page wants the agent to know, as text. */
function contextText(context: unknown): string {
  if (typeof context === 'string') return context.trim();
  const given: Fields = Array.isArray(context) ? { content: context } : fields(context) ?? {};
  const { content, structuredContent, ...rest } = given;
  const texts = (Array.isArray(content) ? content : []).flatMap((block) => {
    const text = fields(block)?.['text'];
    return typeof text === 'string' ? [text] : [];
  });
  const values = structuredContent ?? (content === undefined && Object.keys(rest).length > 0 ? rest : undefined);
  if (values !== undefined) texts.push(JSON.stringify(values));
  return texts.join('\n').trim();
}

interface NoteFollower {
  /** The agent has it. */
  told(): void;
  /** It didn't get there after all, and waits for the next message. */
  notTold(): void;
}

/** What pages want the agent to know with the next message. What a page says later takes the place of what it said before. */
export class PageContexts {
  private readonly sessions = new Map<string, Map<string, string>>();
  /** Who wants to know whether the agent has a note, by the note. */
  private readonly followers = new Map<string, NoteFollower>();

  /** The text the agent will get. */
  set(sessionId: string, { server, uri }: { readonly server: string; readonly uri: string }, context: unknown): string {
    const pages = this.sessions.get(sessionId) ?? new Map<string, string>();
    this.sessions.set(sessionId, pages);
    const said = contextText(context);
    const page = `${server} ${uri}`;
    // An empty one takes back what has not been told yet.
    if (said) pages.set(page, `${FROM_A_PAGE}${uri} of the MCP server "${server}", not from the user]\n${said}`);
    else pages.delete(page);
    return said;
  }

  /** The same for something that GoodVibes itself has to say. Without a text it takes back what has not been told yet. */
  note(sessionId: string, about: string, note: { readonly text: string } & NoteFollower | undefined): void {
    const pages = this.sessions.get(sessionId) ?? new Map<string, string>();
    if (note) {
      this.sessions.set(sessionId, pages.set(about, `${FROM_GOODVIBES}, not from the user]\n${note.text}`));
      this.followers.set(`${sessionId}\0${about}`, note);
    } else if (pages.delete(about)) {
      this.followers.delete(`${sessionId}\0${about}`);
    }
  }

  waiting(sessionId: string): ReadonlyMap<string, string> {
    return new Map(this.sessions.get(sessionId));
  }

  told(sessionId: string, given: ReadonlyMap<string, string>): void {
    const pages = this.sessions.get(sessionId);
    for (const [page, text] of given) {
      if (pages?.get(page) !== text) continue;
      pages.delete(page);
      this.followers.get(`${sessionId}\0${page}`)?.told();
    }
    if (pages?.size === 0) this.sessions.delete(sessionId);
  }

  /** They did not reach the agent after all. */
  notTold(sessionId: string, given: ReadonlyMap<string, string>): void {
    if (given.size === 0) return;
    this.sessions.set(sessionId, new Map([...given, ...this.waiting(sessionId)]));
    for (const page of given.keys()) this.followers.get(`${sessionId}\0${page}`)?.notTold();
  }

  forget(sessionId: string): void {
    this.sessions.delete(sessionId);
    for (const key of [...this.followers.keys()]) if (key.startsWith(`${sessionId}\0`)) this.followers.delete(key);
  }
}

function answerOf(kept: KeptCall | undefined, row: ToolActivitySummary, tool: McpToolInfo | undefined, shownText: string | undefined): McpCallResult {
  const { result } = kept ?? {};
  const given = fields(result);
  const isError = row.status === 'error' ? { isError: true } : {};
  const answer: McpCallResult = given && Array.isArray(given['content'])
    ? { ...given, content: given['content'] }
    : Array.isArray(result)
      ? { content: result, ...isError }
      : { content: [{ type: 'text', text: typeof result === 'string' ? result : shownText ?? row.error ?? row.detail ?? '' }], ...isError };
  // A program passes on the text alone; a server that says how its answers are built gives the same there as JSON.
  if (!tool?.isStructured || answer['structuredContent'] !== undefined || answer.content.length !== 1) return answer;
  const text = fields(answer.content[0])?.['text'];
  if (typeof text !== 'string' || !text.trimStart().startsWith('{')) return answer;
  try {
    const structuredContent = fields(JSON.parse(text));
    return structuredContent ? { ...answer, structuredContent } : answer;
  } catch {
    return answer;
  }
}

/** From another computer it may have come without its secrets, and so no longer be whole. */
function readKept(record: string | undefined): KeptCall | undefined {
  if (record === undefined) return undefined;
  try {
    return JSON.parse(record) as KeptCall;
  } catch {
    return undefined;
  }
}

/** What the page of a call is told about it. */
export async function callOfPage(
  { sink, mcpClients, clusterBridges }: Pick<DaemonContext, 'sink' | 'mcpClients' | 'clusterBridges'>,
  { sessionId, turnId, callId }: { readonly sessionId: string; readonly turnId: string; readonly callId: string },
): Promise<CallOfPage> {
  const row = sink.callsOfTurn(sessionId, turnId).find((one) => one.callId === callId);
  if (!row) throw new Error('This tool call is no longer in the conversation.');
  const wanted = [callId, pageRecordOf(callId)];
  const given = await clusterBridges?.toolOutputs(sessionId, turnId, wanted) ?? sink.getToolOutputs(sessionId, turnId, wanted);
  const outputs = new Map(given.map((one) => [one.callId, one.text]));
  const kept = readKept(outputs.get(pageRecordOf(callId)));
  // A row of an earlier version names its page in the text alone.
  const uri = row.page?.uri ?? pageInText(outputs.get(callId) ?? '') ?? pageInText(row.detail ?? '');
  const tool = kept?.tool === undefined
    ? toolNamed(mcpClients, row.toolName) ?? (uri ? toolWithPage(mcpClients, uri) : undefined)
    : mcpClients.get(kept.server)?.client.getDiscoveredToolInfos().find(({ name }) => name === kept.tool);
  const server = row.page?.server ?? tool?.serverId;
  if (!uri || !server) throw new Error('The MCP server of this page is not connected.');
  return {
    server,
    uri,
    ...(tool ? {
      tool: {
        name: tool.name,
        ...(tool.title ? { title: tool.title } : {}),
        ...(tool.description ? { description: tool.description } : {}),
        inputSchema: { type: 'object', ...tool.inputSchema },
      },
    } : {}),
    arguments: fields(kept?.arguments) ?? {},
    status: row.status,
    ...(row.status === 'done' || row.status === 'error' ? { result: answerOf(kept, row, tool, outputs.get(callId)) } : {}),
  };
}
