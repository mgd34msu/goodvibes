/** What `agy` reports of its tools, put right before it is shown. */
import type { AcpReportFilter } from '@goodvibes/driver-acp';

type Fields = Readonly<Record<string, unknown>>;

const fieldsOf = (value: unknown): Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};

/** The first of these fields that holds a text. */
function textIn(fields: Fields, ...names: readonly string[]): string | undefined {
  return names.map((name) => fields[name]).find((value): value is string => typeof value === 'string' && value.trim() !== '');
}

// ---------------------------------------------------------------------------
// The program's tools for working with others, in words for the step list
// ---------------------------------------------------------------------------

/** Says what a call does from its input; `written` gives one field of it, or nothing. */
type Wording = (written: (field: string) => string, input: Fields) => string;

const sentence = (...parts: readonly (string | false)[]): string => parts.filter(Boolean).join(' ');

/** Everybody reads `main`, and `*` stands for every channel. */
const channelNamed = (name: string): string => (name === 'main' || name === '*' ? '' : name && `#${name.replace(/^#/u, '')}`);

const startedHelpers: Wording = (_, input) => {
  // Version 1.5 starts one helper with each call; older ones take a list.
  const { Subagents: several = [input] } = input;
  const roles = (Array.isArray(several) ? several : []).flatMap((helper) => textIn(fieldsOf(helper), 'Role')?.trim() ?? []);
  return roles.length === 0 ? '' : `${roles.length === 1 ? 'Helper' : 'Helpers'}: ${roles.join(', ')}`;
};

const SWARM_ACTIONS: ReadonlyMap<string, Wording> = new Map<string, Wording>([
  ['add', (written, { n, tasks }) => {
    const count = Math.max(1, typeof n === 'number' ? Math.trunc(n) : 1, Array.isArray(tasks) ? tasks.length : 1);
    return sentence('start', count === 1 ? 'a worker' : `${count} workers`, written('name') && `(${written('name')})`);
  }],
  ['kill', (written) => `end ${written('name') || 'a worker'}`],
  ['status', () => 'who is at work'],
  ['models', () => 'which models there are'],
  ['model', (written) => sentence('model', written('model'), written('name') && `for ${written('name')}`)],
  ['title', (written) => sentence('title', written('title'))],
  ['channel', (written) => sentence('channel', channelNamed(written('channel')), written('op'))],
  ['join', (written) => sentence('join', written('swarm'))],
]);

const inSwarm = (what: string | undefined): string => (what ? `Swarm: ${what}` : 'Swarm');

const TEAM_TOOLS: ReadonlyMap<string, Wording> = new Map<string, Wording>([
  ['start_subagent', startedHelpers],
  ['invoke_subagent', startedHelpers],
  ['swarm', (written, input) => inSwarm(SWARM_ACTIONS.get(written('action').toLowerCase())?.(written, input))],
  ['post_message', (written) => inSwarm(`write to ${channelNamed(written('channel')) || 'everybody'}`)],
  ['read_board', (written, { status }) => {
    const channel = channelNamed(written('channel'));
    return inSwarm(status === true ? 'who is at work' : sentence('read the messages', channel && `in ${channel}`));
  }],
  ['swarm_wait', () => inSwarm('wait for messages')],
]);

// ---------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------

type EffectOnHelpers = 'starts' | 'changes';

/** What the reports of a call have said so far; each of them names only what is new. */
interface Call {
  kind?: string;
  /** The program's own tool behind the call. An MCP server can have one that is called the same. */
  tool?: string;
  isServers?: boolean;
  title?: string;
  effect?: EffectOnHelpers;
}

/** A file the agent opens through GoodVibes: its report of the call and its request come in either order. */
interface FileRead {
  readonly path: string;
  callId?: string;
  isHelpers?: boolean;
  /** Whether the agent got the text. */
  isServed?: boolean;
}

/** A helper's calls are named after the conversation the helper has of its own. */
const CALL_OF_A_CONVERSATION = /^([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}):.*\S/iu;

function isHelpersCall(callId: string, sessionId: string): boolean {
  const conversation = CALL_OF_A_CONVERSATION.exec(callId)?.[1];
  return conversation !== undefined && conversation.toLowerCase() !== sessionId.trim().toLowerCase();
}

/** Whether a call starts helpers, or can wake or end them. */
function effectOf({ tool, kind = 'other' }: Call, input: Fields, meta: Fields): EffectOnHelpers | undefined {
  const { swarm } = fieldsOf(meta['antigravity']);
  if (swarm || tool === 'swarm') return (fieldsOf(swarm)['action'] ?? input['action']) === 'add' ? 'starts' : 'changes';
  if (kind !== 'other') return undefined;
  if (tool === 'start_subagent' || tool === 'invoke_subagent') return 'starts';
  return tool === 'send_message' || tool === 'manage_subagents' ? 'changes' : undefined;
}

/**
 * How a call stands. `agy` says that a command is completed also when it failed, and gives the exit code.
 * A helper's reads it leaves open; when anything goes wrong later, it calls them failed for that reason.
 */
function withTrueStatus(sent: Fields, { kind }: Call, read: FileRead | undefined): Fields {
  const { status, rawOutput, ...rest } = sent;
  if (status === 'completed' && kind === 'execute') {
    const { exit_code: older = 0, exitCode = older } = fieldsOf(rawOutput);
    return typeof exitCode === 'number' && exitCode !== 0 ? { ...sent, status: 'failed' } : sent;
  }
  if (!read?.isServed || status === undefined) return sent;
  return status === 'failed' ? { ...rest, status: 'completed' } : { ...sent, status: 'completed' };
}

/** The steps the agent has set itself, in the form in which ACP sends a plan. */
function planOf({ steps }: Fields): Fields | undefined {
  if (!Array.isArray(steps)) return undefined;
  const entries = steps.map(fieldsOf).filter(({ title }) => typeof title === 'string').map((step) => {
    const status = textIn(step, 'status') ?? 'pending';
    return { content: step['title'], priority: 'medium', status: status === 'done' ? 'completed' : status };
  });
  return { sessionUpdate: 'plan', entries };
}

function openedFile({ locations }: Fields, { absolute_path: named }: Fields): string | undefined {
  const { path = named } = fieldsOf(Array.isArray(locations) ? locations[0] : undefined);
  return typeof path === 'string' && path ? path : undefined;
}

const isEnd = (status: unknown): boolean => status === 'completed' || status === 'failed';

export class AntigravityReports implements AcpReportFilter {
  private readonly calls = new Map<string, Call>();
  private reads: FileRead[] = [];

  /** What this call does to the helpers of the conversation. */
  helperCall(callId: string): EffectOnHelpers | undefined {
    return this.calls.get(callId)?.effect;
  }

  promptSent(): void {
    this.reads = [];
  }

  fileRead(path: string, isServed: boolean): Fields | undefined {
    const read = this.readWithout('isServed', path);
    read.isServed = isServed;
    if (!isServed || read.callId === undefined || read.isHelpers) return undefined;
    return { sessionUpdate: 'tool_call_update', toolCallId: read.callId, status: 'completed' };
  }

  report(sent: Fields, sessionId: string): Fields | undefined {
    const what = String(sent['sessionUpdate']);
    if (!what.startsWith('tool_call')) return sent;
    const callId = String(sent['toolCallId'] ?? '');
    const isHelpers = isHelpersCall(callId, sessionId);
    if (what === 'tool_call_content_chunk') return isHelpers ? undefined : sent;

    const call = this.noteCall(callId, sent);
    const report = withTrueStatus(sent, call, this.noteRead(callId, sent, call, isHelpers));
    if (isEnd(sent['status'])) this.reads = this.reads.filter((read) => read.callId !== callId);
    // Later questions about a call are only about the helpers it started or changed.
    if (isHelpers || (isEnd(report['status']) && !call.effect)) this.calls.delete(callId);
    if (isHelpers) return undefined;
    if (call.tool === 'update_steps' && (call.kind ?? 'other') === 'other') return planOf(fieldsOf(sent['rawInput']));

    // A picture that a tool made is only named in what the tool gave back.
    const picture = textIn(fieldsOf(sent['rawOutput']), 'imagePath', 'image_path')?.trim();
    const content = Array.isArray(sent['content']) ? sent['content'] : [];
    return {
      ...report,
      ...(call.title ? { title: call.title } : {}),
      ...(picture ? { content: [...content, { type: 'content', content: { type: 'text', text: `Picture: ${picture}` } }] } : {}),
    };
  }

  private noteCall(callId: string, sent: Fields): Call {
    const call = this.calls.get(callId) ?? {};
    this.calls.set(callId, call);
    const [input, output, meta] = [fieldsOf(sent['rawInput']), fieldsOf(sent['rawOutput']), fieldsOf(sent['_meta'])];
    const kind = textIn(sent, 'kind');
    if (kind) call.kind = kind;
    if (meta['is_mcp_tool_call'] === true) call.isServers = true;
    const tool = /^Run(?:ning)? (\w+)\??$/u.exec(textIn(sent, 'title')?.trim() ?? '')?.[1];
    if (tool && !call.isServers) call.tool = tool;

    // The command can be missing from the input and come with the output.
    const title = call.kind === 'execute'
      ? (textIn(input, 'CommandLine', 'command_line', 'commandLine', 'command') ?? textIn(output, 'commandLine', 'command_line'))?.trim()
      : TEAM_TOOLS.get(call.tool ?? '')?.((field) => textIn(input, field)?.trim() ?? '', input);
    // The input can come with a later report than the first, and be missing again from the ones after it.
    if (title && (!call.title || sent['rawInput'] !== undefined)) call.title = title;
    const effect = call.isServers || call.effect === 'starts' ? undefined : effectOf(call, input, meta);
    if (effect) call.effect = effect;
    return call;
  }

  private noteRead(callId: string, sent: Fields, { tool }: Call, isHelpers: boolean): FileRead | undefined {
    const known = this.reads.find((read) => read.callId === callId);
    const path = known || tool !== 'client_view_file' ? undefined : openedFile(sent, fieldsOf(sent['rawInput']));
    return path === undefined ? known : Object.assign(this.readWithout('callId', path), { callId, isHelpers });
  }

  /** The first read of this file that still lacks its call or its answer, or a new one. */
  private readWithout(missing: 'callId' | 'isServed', path: string): FileRead {
    const known = this.reads.find((read) => read.path === path && read[missing] === undefined);
    if (known) return known;
    const read: FileRead = { path };
    this.reads.push(read);
    return read;
  }
}
