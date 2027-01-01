/**
 * The tools for a model that takes in too little at once for all of them in full. It calls as many as fit directly, most of
 * them in a short form: a sentence, and what they take without explanations. Only with very little room, or very many tools,
 * it gets the names of the others. What one of those takes it looks up with `describe_tools`, and then uses it through
 * `call_tool`. So the beginning of a request never changes, and what its server has read of a chat stays good. The chat itself
 * holds the calls by the tools' own names: another model can go on with it, and the screens show the tool that ran.
 */
import { getToolJsonSchema, nameForModels, toolForModels, withoutNull, type CoreToolDefinition, type JsonSchemaObject } from '@goodvibes/tools-core';
import { z } from 'zod';
import { estimateTextTokens } from './compaction.ts';
import { FIND_TOOLS, finderFor, loadedNames, sentenceAbout } from './tools-on-demand.ts';
import { asRecord, type ParsedLlmResponse, type WireMessage } from './wire-shared.ts';

const DESCRIBE_TOOLS = 'describe_tools';
const CALL_TOOL = 'call_tool';

/** The part of what a model takes in at once that its tools may have, by an estimate that is rather low for schemas. */
const SHARE = 0.22;
/** So many tokens the names of the others get also where their share is less. */
const LEAST_FOR_NAMES = 600;

/** A model can do nothing without these. They come in full: with the short form of `edit` a small one fails at its first changes. */
const ALWAYS = ['read', 'write', 'edit', 'exec'];
const NEXT = [['grep'], ['glob'], ['web_search'], ['fetch']];
/** After the ones used most, those of one group together. */
const THEN: ReadonlyArray<readonly string[]> = [['todo'], ['delegate', 'delegate_wait', 'delegate_manage', 'delegate_bring'], ['multi_edit'], ['bg_exec']];

export const tokensOfTools = (tools: readonly CoreToolDefinition[]): number =>
  estimateTextTokens(JSON.stringify(tools.map((tool) => [tool.name, tool.description, getToolJsonSchema(tool)])));

export interface FittedTools {
  /** The names of the tools the model calls directly, as models get them. */
  readonly direct: ReadonlySet<string>;
  /** Those of them it gets in the short form. */
  readonly short: ReadonlySet<string>;
  /** `describe_tools`, which names the others, and `call_tool`. Empty when there are no others. */
  readonly helpers: readonly CoreToolDefinition[];
}

const callTool: CoreToolDefinition<{ name: string; arguments: Record<string, unknown> }> = {
  name: CALL_TOOL,
  riskClass: 'read',
  description: `Uses one of the tools that \`${DESCRIBE_TOOLS}\` has described to you.`,
  inputSchema: z.object({
    name: z.string().describe('The name of the tool'),
    arguments: z.record(z.string(), z.unknown()).describe(`What the tool takes, as \`${DESCRIBE_TOOLS}\` has described it`),
  }),
  describeActivity: ({ name }) => ({ label: name }),
  // Its calls are calls of the tool they name by the time one is carried out.
  execute: async () => ({ ok: false, output: '', error: `\`${CALL_TOOL}\` needs the name of a tool and what it takes.` }),
};

/** What explains a field of a schema or narrows it down. */
const EXPLAINS = new Set(['description', 'title', 'default', 'minLength', 'maxLength', 'minimum', 'maximum', 'pattern', 'format']);

/** In these, the keys are names of the tool's own, whatever they are. */
const NAMES = new Set(['properties', 'patternProperties', '$defs', 'definitions']);

function withoutExplanations(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(withoutExplanations);
  const fields = asRecord(schema);
  if (!fields) return schema;
  return Object.fromEntries(Object.entries(fields).flatMap(([key, value]): Array<[string, unknown]> => {
    if (NAMES.has(key)) return [[key, Object.fromEntries(Object.entries(asRecord(value) ?? {}).map(([name, its]) => [name, withoutExplanations(its)]))]];
    return EXPLAINS.has(key) || (key === 'additionalProperties' && typeof value === 'boolean') ? [] : [[key, withoutExplanations(value)]];
  }));
}

/** How GoodVibes, and the servers of MCP tools, say at the beginning of an answer that a call had something wrong in it. */
const SAYS_WRONG_CALL = /^.{0,200}?(?:invalid (?:json )?(?:arguments|params|parameters|input)|validation error)/is;

/** A call that the tool can't take is answered with all it leaves out. */
const shortForm = (tool: CoreToolDefinition): CoreToolDefinition =>
  ({ ...tool, description: sentenceAbout(tool), rawJsonSchema: withoutExplanations(getToolJsonSchema(tool)) as JsonSchemaObject });

function describerOf(others: readonly CoreToolDefinition[], room: number): CoreToolDefinition {
  const names = others.map((tool) => nameForModels(tool.name)).sort();
  let left = Math.max(LEAST_FOR_NAMES, room / 2);
  const shown = names.filter((name) => (left -= estimateTextTokens(`${name}, `)) >= 0);
  const unnamed = names.length - shown.length;
  return {
    ...finderFor([], () => []),
    name: DESCRIBE_TOOLS,
    description: `Shows what more of your tools take. You have all of those below. Look one up before you first use it, also when your instructions name it, then use it with \`${CALL_TOOL}\`.\n`
      + shown.join(', ')
      + (unnamed > 0 ? `\nThere are ${unnamed} more: say in a few words what you need.` : ''),
  };
}

/**
 * Which of the tools a model gets to call directly when they may take `room` tokens, and which of those in the short form, or
 * `undefined` when all of them fit in full. `used` is how often each was called so far.
 */
export function fitTools(all: readonly CoreToolDefinition[], room: number, used: ReadonlyMap<string, number>): FittedTools | undefined {
  if (all.length === 0 || tokensOfTools(all) <= room) return undefined;
  const sizes = new Map(all.map((tool) => [tool.name, {
    whole: tokensOfTools([tool]),
    short: tokensOfTools([shortForm(tool)]),
    name: estimateTextTokens(`${nameForModels(tool.name)}, `),
  }]));
  const sizeOf = (kind: 'whole' | 'short' | 'name', names: Iterable<string>): number =>
    [...names].reduce((sum, name) => sum + sizes.get(name)![kind], 0);
  const mostUsed = [...used].sort(([, a], [, b]) => b - a).map(([name]) => [name]);
  const inOrder = [...NEXT, ...mostUsed, ...THEN, ...all.map(({ name }) => [name])].map((names) => names.filter((name) => sizes.has(name)));

  const always = ALWAYS.filter((name) => sizes.has(name));
  const others = [...sizes.keys()].filter((name) => !always.includes(name));
  const naming = tokensOfTools([describerOf([], 0), callTool as CoreToolDefinition]) + sizeOf('name', others);
  const isVeryLittle = sizeOf('whole', always) + naming > room;
  const direct = new Set(always);
  const short = new Set(isVeryLittle ? always : []);
  let left = room - sizeOf(isVeryLittle ? 'short' : 'whole', always);
  /** The short form of these, in the place of the `named` tokens of their names. */
  const add = (names: readonly string[], named: number): void => {
    const cost = sizeOf('short', names) - named;
    if (cost > left) return;
    for (const name of names) {
      direct.add(name);
      short.add(name);
    }
    left -= cost;
  };
  add(others, 0);
  if (direct.size < sizes.size) {
    left -= naming;
    for (const names of inOrder) {
      const more = names.filter((name) => !direct.has(name));
      add(more, sizeOf('name', more));
    }
  }
  for (const name of inOrder.flat()) {
    const cost = short.has(name) ? sizeOf('whole', [name]) - sizeOf('short', [name]) : Infinity;
    if (cost > left) continue;
    short.delete(name);
    left -= cost;
  }
  const named = all.filter(({ name }) => !direct.has(name));
  return {
    direct: new Set([...direct].map(nameForModels)),
    short: new Set([...short].map(nameForModels)),
    helpers: named.length > 0 ? [describerOf(named, room), callTool as CoreToolDefinition] : [],
  };
}

/** What a session has chosen for each model it used. It stays as it is until the chat is shortened, since with it changes the beginning of every request. */
export class ToolFits {
  private readonly chosen = new Map<string, { readonly window: number; readonly fitted: FittedTools }>();

  constructor(private readonly used: () => ReadonlyMap<string, number>) {}

  /** `window` is what the model takes in at once. */
  of(model: string, window: number, tools: readonly CoreToolDefinition[]): FittedTools | undefined {
    if (tools.length === 0) return undefined;
    const known = this.chosen.get(model);
    // Without `describe_tools`, one that has come since would be out of its reach.
    const isComplete = known && (known.fitted.helpers.length > 0 || tools.every(({ name }) => known.fitted.direct.has(nameForModels(name))));
    if (isComplete && known.window <= window) return known.fitted;
    const fitted = fitTools(tools, window * SHARE, this.used());
    if (fitted) this.chosen.set(model, { window, fitted });
    else this.chosen.delete(model);
    return fitted;
  }

  /** Whether a model has to look some of them up, and so also one that comes later. */
  hasToLookUp(model: string): boolean {
    return (this.chosen.get(model)?.fitted.helpers.length ?? 0) > 0;
  }

  forget(): void {
    this.chosen.clear();
  }
}

/** The tool as the model gets it that calls it directly. */
const formOf = (fitted: FittedTools, tool: CoreToolDefinition): CoreToolDefinition => (fitted.short.has(tool.name) ? shortForm(tool) : tool);

const isDirect = (fitted: FittedTools, name: string): boolean => fitted.direct.has(name) || name === CALL_TOOL;

type Schema = Readonly<Record<string, unknown>>;

const SIMPLE: Readonly<Record<string, unknown>> = { string: '…', number: 1, integer: 1, boolean: true };

/** What goes there, in words. The schema itself stands there only where it has parts of its own. */
function kindOf(given: Schema): string {
  const real = withoutNull(given);
  if (real !== given) return `${kindOf(real)} or null`;
  const { description: _, ...schema } = given;
  if (Array.isArray(schema['enum'])) return `one of ${schema['enum'].map((value) => JSON.stringify(value)).join(', ')}`;
  const type = String(schema['type']);
  if (type in SIMPLE) return type;
  if (Object.keys(schema).length === 0) return 'any value';
  const items = type === 'array' ? asRecord(schema['items']) : undefined;
  return items && (items['enum'] || String(items['type']) in SIMPLE) ? `list, each ${kindOf(items)}` : JSON.stringify(schema);
}

/** `undefined` when nothing in it is needed, so that no example could say what belongs there. */
function sampleOf(given: Schema): unknown {
  const schema = withoutNull(given);
  if (Array.isArray(schema['enum'])) return schema['enum'][0];
  if (schema['type'] === 'array') {
    const one = sampleOf(asRecord(schema['items']) ?? {});
    return one === undefined ? undefined : [one];
  }
  if (schema['type'] === 'object') {
    const needed = neededOf(schema);
    return needed.length === 0 || needed.some(([, sample]) => sample === undefined) ? undefined : Object.fromEntries(needed);
  }
  return SIMPLE[String(schema['type'])] ?? '…';
}

const fieldsOf = (schema: Schema): Array<readonly [name: string, its: Schema, isNeeded: boolean]> => {
  const needed = Array.isArray(schema['required']) ? schema['required'] : [];
  return Object.entries(asRecord(schema['properties']) ?? {}).map(([name, its]) => [name, asRecord(its) ?? {}, needed.includes(name)]);
};

const neededOf = (schema: Schema): Array<readonly [name: string, sample: unknown]> =>
  fieldsOf(schema).flatMap(([name, its, isNeeded]) => (isNeeded ? [[name, sampleOf(its)] as const] : []));

/** A small model copies the form of what it reads. Given a JSON schema, it puts `{"type": "string", …}` where the text belongs. */
function described(tool: CoreToolDefinition, fitted: FittedTools): string {
  const schema = getToolJsonSchema(tool);
  const fields = fieldsOf(schema);
  const needed = neededOf(schema);
  return [
    `## ${tool.name}`,
    tool.description,
    ...(fields.length > 0 ? ['It takes:', ...fields.map(([name, its, isNeeded]) =>
      `- ${name} (${kindOf(its)}${isNeeded ? ', needed' : ''})${typeof its['description'] === 'string' ? `: ${its['description']}` : ''}`)] : []),
    ...(needed.some(([, sample]) => sample === undefined) ? []
      : [fitted.direct.has(tool.name) ? `Call it with: ${JSON.stringify(Object.fromEntries(needed))}`
        : `Call \`${CALL_TOOL}\` with: ${JSON.stringify({ name: tool.name, arguments: Object.fromEntries(needed) })}`]),
  ].join('\n');
}

/** What an answer of `find_tools` says to a model that has `describe_tools`. */
function descriptionsFor(content: string, fitted: FittedTools, byName: ReadonlyMap<string, CoreToolDefinition>): string | undefined {
  const named = loadedNames(content)?.flatMap((name) => byName.get(name) ?? []);
  if (!named) return undefined;
  const isKnown = ({ name }: CoreToolDefinition): boolean => fitted.direct.has(name) && !fitted.short.has(name);
  const known = named.filter(isKnown);
  return [
    ...named.filter((tool) => !isKnown(tool)).map((tool) => described(tool, fitted)),
    ...(known.length > 0 ? [`You call ${known.map(({ name }) => `\`${name}\``).join(', ')} directly.`] : []),
  ].join('\n');
}

const parsed = (json: string): unknown => {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
};

/** The conversation as such a model has had it: with the calls it made through `call_tool`, and the descriptions it has looked up. */
function asFitted(messages: readonly WireMessage[], tools: readonly CoreToolDefinition[], fitted: FittedTools): WireMessage[] {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const shown = new Set<string>();
  return messages.map((message): WireMessage => {
    if (message.toolCalls) {
      return {
        ...message,
        toolCalls: message.toolCalls.map((call) => (call.name === FIND_TOOLS ? { ...call, name: DESCRIBE_TOOLS }
          : isDirect(fitted, call.name) ? call
            : { ...call, name: CALL_TOOL, arguments: JSON.stringify({ name: call.name, arguments: parsed(call.arguments) ?? {} }) })),
      };
    }
    const { toolName, content } = message;
    if (message.role !== 'tool' || toolName === undefined) return message;
    if (toolName === FIND_TOOLS) {
      for (const name of loadedNames(content) ?? []) shown.add(name);
      return { ...message, toolName: DESCRIBE_TOOLS, content: descriptionsFor(content, fitted, byName) ?? content.replaceAll(FIND_TOOLS, DESCRIBE_TOOLS) };
    }
    if (toolName === CALL_TOOL) return { ...message, content: `\`${CALL_TOOL}\` needs the name of a tool and what it takes.` };
    const isCalledDirectly = fitted.direct.has(toolName);
    if (isCalledDirectly && !fitted.short.has(toolName)) return message;
    // It can have called the tool without knowing all about it.
    const tool = message.isError && SAYS_WRONG_CALL.test(content) && !shown.has(toolName) ? byName.get(toolName) : undefined;
    if (tool) shown.add(toolName);
    return { ...message, ...(isCalledDirectly ? {} : { toolName: CALL_TOOL }), ...(tool ? { content: `${content}\n${described(tool, fitted)}` } : {}) };
  });
}

type Call = ParsedLlmResponse['toolCalls'][number];

/** What the tool takes. Small models also write `{"title": {"title": "…"}}` where it takes a text. */
function unwrapped(args: Record<string, unknown>, tool: CoreToolDefinition | undefined): Record<string, unknown> {
  const takes = tool && asRecord(getToolJsonSchema(tool)['properties']);
  return Object.fromEntries(Object.entries(args).map(([key, value]) => {
    const type = withoutNull(asRecord(takes?.[key]) ?? {})['type'];
    const within = type !== undefined && type !== 'object' ? asRecord(value) : undefined;
    return [key, within && key in within ? within[key] : value];
  }));
}

/** The call that is meant. Small models put what the tool takes as a text there, or beside the name. */
function meantCall(call: Call, tools: readonly CoreToolDefinition[]): Call {
  if (call.name === DESCRIBE_TOOLS) return { ...call, name: FIND_TOOLS };
  const withArgs = (name: string, args: Record<string, unknown>): Call => ({ ...call, name, args: unwrapped(args, tools.find((tool) => tool.name === name)) });
  if (call.name !== CALL_TOOL) return withArgs(call.name, call.args);
  const { name, arguments: given, ...beside } = call.args;
  if (typeof name !== 'string' || !name.trim()) return call;
  const args = asRecord(typeof given === 'string' ? parsed(given) : given ?? beside);
  const meant = name.trim() === DESCRIBE_TOOLS ? FIND_TOOLS : name.trim();
  return args ? withArgs(meant, args) : { ...call, name: meant, args: {}, malformedArgs: true };
}

/** Sends a request with the tools that fit. `tools` are all there are, by the names models get. */
export async function callWithFittedTools(
  fitted: FittedTools,
  messages: readonly WireMessage[],
  tools: readonly CoreToolDefinition[],
  call: (messages: readonly WireMessage[], tools: readonly CoreToolDefinition[]) => Promise<ParsedLlmResponse>,
): Promise<ParsedLlmResponse> {
  const answer = await call(asFitted(messages, tools, fitted), [...tools.filter(({ name }) => fitted.direct.has(name)).map((tool) => formOf(fitted, tool)), ...fitted.helpers]);
  return answer.toolCalls.length === 0 ? answer : { ...answer, toolCalls: answer.toolCalls.map((made) => meantCall(made, tools)) };
}

/** The tools whose descriptions such a model reads with this conversation. */
export function fittedInContext(
  fitted: FittedTools,
  tools: readonly CoreToolDefinition[],
  messages: ReadonlyArray<Pick<WireMessage, 'role' | 'toolName' | 'content'>>,
): readonly CoreToolDefinition[] {
  const own = tools.map(toolForModels);
  const lookedUp = messages.flatMap(({ role, toolName, content }) => (role === 'tool' && toolName === FIND_TOOLS ? loadedNames(content) ?? [] : []));
  return [
    ...own.filter(({ name }) => fitted.direct.has(name)).map((tool) => formOf(fitted, tool)),
    ...fitted.helpers,
    ...lookedUp.flatMap((name) => (fitted.direct.has(name) ? [] : own.find((tool) => tool.name === name) ?? [])),
  ];
}
