/**
 * The calls outside programs make to MCP servers, and what those bring beside text. A program passes on little of a
 * picture or a file, so what comes through GoodVibes goes into the conversation from here, to the call it belongs to.
 */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { AttachmentRecord, ToolActivitySummary } from '@goodvibes/contracts';
import type { DriverMcpCall } from '@goodvibes/driver-core';
import { readMcpToolResult, toolAttachments, type ToolExecutionContext, type ToolFile } from '@goodvibes/tools-core';

/** A call the program shows and that has not ended. */
interface ShownCall {
  /** What the program calls it. */
  readonly names: readonly string[];
  /** What GoodVibes calls the tool, when a server of GoodVibes has it. */
  readonly tool?: string | undefined;
  readonly input?: unknown;
  readonly result?: unknown;
}

/** A request that has come in at a server of GoodVibes. */
export interface AskedCall {
  /** The call the program shows for it, once that is known. */
  readonly callId: string | undefined;
  /** It has ended, and brought this. */
  readonly end: (files: readonly ToolFile[]) => void;
}

interface OpenRequest {
  readonly tool: string;
  readonly input: unknown;
  callId: string | undefined;
  /** Set once it has ended. */
  files?: readonly ToolFile[];
}

export interface CallsOfTurnSetup {
  /** GoodVibes' name of the tool a program shows under this one. */
  readonly toolNamed: (shownAs: string) => string | undefined;
  readonly keepFile: NonNullable<ToolExecutionContext['keepFile']>;
  readonly addToReply: (files: readonly AttachmentRecord[]) => void;
  readonly onOver: () => void;
}

const isSameInput = (one: unknown, other: unknown): boolean => isDeepStrictEqual(one ?? {}, other ?? {});

/** The tool alone, without its server. */
const plainName = (tool: string): string => tool.split(/:|__/).at(-1)!;

function namesTool(text: string, tool: string): boolean {
  const name = plainName(tool);
  return text.includes(name) || text.includes(name.replace(/[^a-zA-Z0-9_-]/g, '_'));
}

/** OpenCode 2 uses the tools of servers from code, which it shows as one call. */
const runsCode = ({ names }: ShownCall): boolean => names[0] === 'execute';

function fits(shown: ShownCall, request: OpenRequest): boolean {
  if (shown.tool !== undefined) return shown.tool === request.tool;
  if (runsCode(shown)) return namesTool(JSON.stringify(shown.input ?? ''), request.tool);
  return (shown.input !== undefined && isSameInput(shown.input, request.input)) || shown.names.some((name) => namesTool(name, request.tool));
}

/** Whether an answer holds more than text. */
function bringsFiles(result: unknown): boolean {
  const content = result !== null && typeof result === 'object' ? (result as { content?: unknown }).content : undefined;
  return Array.isArray(content) && content.some((entry: unknown) => {
    const { data, resource } = (entry ?? {}) as { data?: unknown; resource?: { blob?: unknown } | null };
    return typeof data === 'string' || typeof resource?.blob === 'string';
  });
}

/** The calls of one reply. */
export class CallsOfTurn {
  private readonly shown = new Map<string, ShownCall>();
  /** The calls whose files are in the conversation or on their way there. */
  private readonly settled = new Set<string>();
  /** Requests of programs that don't say which call they are, until that is found out. */
  private readonly open = new Set<OpenRequest>();
  /** How many files a call has brought so far. */
  private readonly counts = new Map<string, number>();
  private isOver = false;

  constructor(private readonly setup: CallsOfTurnSetup) {}

  /** @param callId what the program itself calls it, for one that says so */
  ask(tool: string, input: unknown, callId: string | undefined): AskedCall {
    const request: OpenRequest = { tool, input, callId };
    const shownFor = callId ?? [...this.shown].find(([id, shown]) => !this.settled.has(id) && shown.tool === tool && isSameInput(shown.input, input))?.[0];
    if (shownFor !== undefined) this.place(request, shownFor);
    else this.open.add(request);
    return {
      get callId() { return request.callId; },
      end: (files) => {
        request.files = files;
        if (request.callId !== undefined) this.add(request.callId, files);
        else if (this.isOver) this.addAlone(request);
      },
    };
  }

  /** The program says what it calls a tool with, or what came back. */
  show(callId: string, { toolName, arguments: input, result }: DriverMcpCall): void {
    const before = this.shown.get(callId);
    const now: ShownCall = {
      names: [toolName],
      tool: this.setup.toolNamed(toolName) ?? before?.tool,
      input: input ?? before?.input,
      result: result ?? before?.result,
    };
    this.shown.set(callId, now);
    if (now.tool === undefined || this.settled.has(callId)) return;
    const request = [...this.open].find(({ tool, input: asked }) => tool === now.tool && isSameInput(asked, now.input));
    if (request) this.place(request, callId);
  }

  /** The program shows a call, which it may say no more of than this. */
  showRow({ callId, toolName, label, status }: ToolActivitySummary): void {
    if (status === 'running' && !this.shown.has(callId)) this.shown.set(callId, { names: [toolName, label] });
  }

  /** The program has the answer to a call, so its requests have ended too. */
  end(callId: string): void {
    const shown = this.shown.get(callId);
    this.shown.delete(callId);
    if (!shown || this.settled.has(callId)) return;
    const ended = [...this.open].filter((request) => request.files !== undefined && fits(shown, request));
    const own = runsCode(shown) ? ended : ended.slice(0, 1);
    for (const request of own) this.place(request, callId);
    this.settled.add(callId);
    const isOfOwnServer = own.length === 0 && shown.tool === undefined && ![...this.open].some(({ files }) => files?.length);
    if (isOfOwnServer && bringsFiles(shown.result)) void this.readAnswer(callId, shown);
  }

  /** The reply is over. What no call could be found for still belongs to it. */
  close(): void {
    this.isOver = true;
    this.setup.onOver();
    this.shown.clear();
    for (const request of this.open) if (request.files) this.addAlone(request);
    this.open.clear();
  }

  private place(request: OpenRequest, callId: string): void {
    request.callId = callId;
    this.open.delete(request);
    this.settled.add(callId);
    if (request.files) this.add(callId, request.files);
  }

  /** A server the program has by itself answers past GoodVibes, so what it brought is only in what the program says. */
  private async readAnswer(callId: string, { names, result }: ShownCall): Promise<void> {
    const { files } = await readMcpToolResult(plainName(names[0]!), result, { keepFile: this.setup.keepFile });
    this.add(callId, files);
  }

  private addAlone({ files = [] }: OpenRequest): void {
    this.add(`mcp-${randomUUID()}`, files);
  }

  private add(callId: string, files: readonly ToolFile[]): void {
    if (files.length === 0) return;
    const before = this.counts.get(callId) ?? 0;
    this.counts.set(callId, before + files.length);
    this.setup.addToReply(toolAttachments(callId, files, before));
  }
}
