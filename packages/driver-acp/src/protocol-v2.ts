/**
 * Version 2 of the protocol, put into the words of version 1, which the driver works with. Every agent
 * is offered version 2; one that takes it answers a prompt as soon as it has it, tells the end of its
 * reply in a report, sends whole messages as well as pieces, and names some fields differently.
 */
import { lastChars, MAX_TOOL_OUTPUT_KEPT_CHARS } from '@goodvibes/contracts';
import { asRecord, messageChunkText } from './protocol.ts';
import { acpFinalStatus } from './tool-display.ts';

type Json = Readonly<Record<string, unknown>>;

/** The version an agent names does not count: only the fields it uses tell which one it speaks. */
export function speaksVersion2(answer: Json | null): boolean {
  return asRecord(answer?.['info']) !== null;
}

/** Version 2 marks what is supported with an object, and leaves out the rest. */
function has(group: Json | null, what: string): boolean {
  return (group?.[what] ?? undefined) !== undefined;
}

/** The answer to the opening message. */
export function answerFromVersion2(answer: Json): Record<string, unknown> {
  const capabilities = asRecord(answer['capabilities']);
  const session = asRecord(capabilities?.['session']);
  const prompt = asRecord(session?.['prompt']);
  const mcp = asRecord(session?.['mcp']);
  const methods = Array.isArray(answer['authMethods']) ? answer['authMethods'] : [];
  return {
    ...answer,
    agentInfo: answer['info'],
    agentCapabilities: {
      ...capabilities,
      promptCapabilities: { image: has(prompt, 'image'), audio: has(prompt, 'audio'), embeddedContext: has(prompt, 'embeddedContext') },
      mcpCapabilities: { http: has(mcp, 'http'), stdio: has(mcp, 'stdio') },
      // An agent that has sessions can reopen them.
      sessionCapabilities: session ? { ...session, resume: {} } : {},
    },
    authMethods: methods.map((method) => {
      const { methodId, ...rest } = asRecord(method) ?? {};
      return { id: methodId, ...rest };
    }),
  };
}

/** The answer to a request that sets a session up or changes it, or a report of its options. */
export function setupFromVersion2(answer: unknown): unknown {
  const setup = asRecord(answer);
  if (!Array.isArray(setup?.['configOptions'])) return answer;
  return {
    ...setup,
    configOptions: setup['configOptions'].map((option) => {
      const { configId, ...rest } = asRecord(option) ?? {};
      return { id: configId, ...rest };
    }),
  };
}

/** A request to the agent. `findProgram` gives the full path of an MCP server's program, which version 2 wants. */
export function requestToVersion2(
  method: string,
  params: Json,
  findProgram: (name: string) => string,
): { readonly method: string; readonly params: Json } {
  if (method === 'authenticate') return { method: 'auth/login', params };
  if (method === 'logout') return { method: 'auth/logout', params };
  if (method === 'session/set_config_option') return { method, params: { type: 'id', ...params } };
  if (!Array.isArray(params['mcpServers'])) return { method, params };
  return {
    method,
    params: {
      ...params,
      mcpServers: params['mcpServers'].map((entry) => {
        const server = asRecord(entry) ?? {};
        return typeof server['command'] === 'string'
          ? { ...server, type: 'stdio', command: findProgram(server['command']) }
          : server;
      }),
    },
  };
}

/** A permission request: what it is about stands apart from what the user is asked. */
export function permissionFromVersion2(params: Json): Json {
  const subject = asRecord(params['subject']);
  const call = asRecord(subject?.['toolCall']) ?? (subject?.['toolCallId'] ? { toolCallId: subject['toolCallId'] } : {});
  const asked = [params['title'], ...(subject ? [] : [params['description']])].filter((part) => typeof part === 'string' && part).join('\n');
  return { ...params, toolCall: { ...call, title: asRecord(call)?.['title'] ?? asked } };
}

/** How a reply ended, or undefined when the report says that the agent works. */
export function endFromVersion2(update: Json): { readonly stopReason: string | undefined; readonly error?: Error } | undefined {
  if (update['state'] !== 'idle') return undefined;
  const stopReason = typeof update['stopReason'] === 'string' ? update['stopReason'] : undefined;
  if (stopReason !== 'error') return { stopReason };
  const said = asRecord(update['error'])?.['message'];
  return { stopReason, error: new Error(typeof said === 'string' && said ? said : 'The agent ended the reply with an error it does not explain.') };
}

const PIECES: Readonly<Record<string, string>> = {
  user_message: 'user_message_chunk',
  agent_message: 'agent_message_chunk',
  agent_thought: 'agent_thought_chunk',
};

/** The reports of one session. What later ones build on is kept until the next prompt. */
export class ReportsFromVersion2 {
  /** What has been shown of each message. */
  private readonly messages = new Map<string, string>();
  private lastMessage: string | undefined;
  private readonly contents = new Map<string, unknown[]>();
  private readonly terminals = new Map<string, { text: string; decoder: TextDecoder }>();
  private readonly finished = new Set<string>();

  /** A new prompt goes out. Commands of the turn before may still be running. */
  promptSent(): void {
    this.messages.clear();
    this.lastMessage = undefined;
    for (const callId of this.finished) {
      for (const entry of this.contents.get(callId) ?? []) this.terminals.delete(String(asRecord(entry)?.['terminalId']));
      this.contents.delete(callId);
    }
    this.finished.clear();
  }

  /** The next message is the first one of another reply. */
  replyEnded(): void {
    this.lastMessage = undefined;
  }

  /** The report in version 1's words, or nothing when it is only of use later. */
  translate(update: Json): Json | undefined {
    const kind = String(update['sessionUpdate']);
    switch (kind) {
      case 'user_message':
      case 'agent_message':
      case 'agent_thought':
        return this.wholeMessage(PIECES[kind]!, update);
      case 'agent_message_chunk':
      case 'agent_thought_chunk':
        return this.piece(kind, String(update['messageId']), messageChunkText(update));
      case 'tool_call_update':
        return this.toolCall(update);
      case 'tool_call_content_chunk': {
        const callId = String(update['toolCallId']);
        this.contents.set(callId, [...this.contents.get(callId) ?? [], update['content']]);
        return { sessionUpdate: 'tool_call_update', toolCallId: callId, content: this.shownContent(callId) };
      }
      case 'terminal_update':
      case 'terminal_output_chunk':
        this.terminal(update);
        return undefined;
      case 'plan_update': {
        const plan = asRecord(update['plan']);
        return plan?.['type'] === 'items' ? { sessionUpdate: 'plan', entries: plan['entries'] } : undefined;
      }
      case 'config_option_update':
        return asRecord(setupFromVersion2(update)) ?? update;
      default:
        return update;
    }
  }

  private piece(kind: string, messageId: string, text: string): Json {
    const message = `${kind} ${messageId}`;
    const known = this.messages.get(message);
    const isNewParagraph = kind === 'agent_message_chunk' && known === undefined && this.lastMessage !== undefined && text !== '';
    this.messages.set(message, `${known ?? ''}${text}`);
    if (kind === 'agent_message_chunk') this.lastMessage = message;
    return { sessionUpdate: kind, content: { type: 'text', text: isNewParagraph ? `\n\n${text}` : text } };
  }

  /** What was shown cannot be taken back: a message that was corrected is shown again as a whole. */
  private wholeMessage(kind: string, update: Json): Json | undefined {
    if (kind === 'user_message_chunk') return { sessionUpdate: kind };
    if (!Array.isArray(update['content'])) return undefined;
    const messageId = String(update['messageId']);
    const text = messageChunkText(update);
    const known = this.messages.get(`${kind} ${messageId}`) ?? '';
    if (text === known) return undefined;
    const shown = this.piece(kind, messageId, text.startsWith(known) ? text.slice(known.length) : `\n\n${text}`);
    this.messages.set(`${kind} ${messageId}`, text);
    return shown;
  }

  private toolCall(update: Json): Json {
    const callId = String(update['toolCallId']);
    const { content, ...rest } = update;
    if (acpFinalStatus(String(update['status']))) this.finished.add(callId);
    if (Array.isArray(content)) this.contents.set(callId, [...content]);
    else if (content === null) this.contents.delete(callId);
    return this.contents.has(callId) ? { ...rest, content: this.shownContent(callId) } : rest;
  }

  /** A command's output stands in a terminal of its own, which the call only names. */
  private shownContent(callId: string): readonly unknown[] {
    return (this.contents.get(callId) ?? []).map((entry) => {
      const item = asRecord(entry);
      if (item?.['type'] !== 'terminal') return entry;
      return { type: 'content', content: { type: 'text', text: this.terminals.get(String(item['terminalId']))?.text ?? '' } };
    });
  }

  private terminal(update: Json): void {
    const id = String(update['terminalId']);
    const isPiece = update['sessionUpdate'] === 'terminal_output_chunk';
    const output = isPiece ? update : update['output'];
    if (output === undefined) return;
    const data = asRecord(output)?.['data'];
    const known = isPiece ? this.terminals.get(id) : undefined;
    const terminal = known ?? { text: '', decoder: new TextDecoder() };
    // A character can lie in two pieces.
    const said = typeof data === 'string' ? terminal.decoder.decode(Buffer.from(data, 'base64'), { stream: true }) : '';
    terminal.text = lastChars(`${terminal.text}${said}`, MAX_TOOL_OUTPUT_KEPT_CHARS);
    this.terminals.set(id, terminal);
  }
}
