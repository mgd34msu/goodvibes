/**
 * All tools together take more of a request than most conversations need. A model that can get tools on the way begins with
 * those for files, commands, the web and agents, and with `find_tools`, which has a line about each of the others. What is
 * loaded with it is added where the conversation stands, so what the provider keeps of everything before stays good.
 */
import { firstChars } from '@goodvibes/contracts';
import { modelKey } from '@goodvibes/driver-core/price-list';
import { getToolJsonSchema, nameForModels, toolForModels, type CoreToolDefinition } from '@goodvibes/tools-core';
import { z } from 'zod';
import { ProviderHttpError } from './retry.ts';
import type { WireMessage } from './wire-shared.ts';

export const FIND_TOOLS = 'find_tools';

const AT_ONCE: ReadonlySet<string> = new Set([
  FIND_TOOLS, 'read', 'write', 'edit', 'multi_edit', 'glob', 'grep', 'exec', 'bg_exec', 'todo', 'fetch', 'web_search',
  'delegate', 'delegate_wait', 'delegate_manage', 'delegate_bring',
]);

/** Fewer others are not worth a step of their own. */
const WORTH_IT = 10;
/** So many at most are loaded for words that no tool is called by. */
const MOST_FOUND = 10;
const LONGEST_LINE = 100;

const isFinder = ({ name }: Pick<CoreToolDefinition, 'name'>): boolean => name === FIND_TOOLS;

/** What the name of a model has to begin with. */
const CLAUDE_RE = /^claude-(?:(?:opus|sonnet|haiku)-4-(?:[5-9]|\d\d)(?!\d)|(?:opus|sonnet|haiku|fable|mythos)-(?:[5-9]|\d\d)(?!\d)|mythos-preview)/;
const isGptFrom54 = (name: string): boolean => {
  const [, major = '0', minor = '0'] = /^gpt-(\d+)(?:-(\d{1,2})(?=-|$))?/.exec(name) ?? [];
  return Number(major) * 100 + Number(minor) >= 504;
};

/** Whether a model can get tools in the middle of a conversation: Claude from 4.5 and GPT from 5.4 on, at their own providers. */
export function takesToolsOnDemand(provider: string, model: string): boolean {
  const name = modelKey(model);
  switch (provider) {
    case 'anthropic':
    case 'anthropic-vertex':
    case 'amazon-bedrock':
      return CLAUDE_RE.test(name);
    case 'openai':
    case 'openai-codex':
      return isGptFrom54(name);
    default:
      return false;
  }
}

/** The models that did not take them after all, with the address they were asked at. */
const REFUSED = new Set<string>();
const at = (baseUrl: string, model: string): string => `${baseUrl} ${modelKey(model)}`;

export function forgetRefusalsOfTools(): void {
  REFUSED.clear();
}

export const refusesToolsOnDemand = (baseUrl: string, model: string): boolean => REFUSED.has(at(baseUrl, model));

/** Whether a request is refused because of them. With all tools in it from the beginning it is taken. */
export function noteRefusalOfTools(refusal: unknown, baseUrl: string, model: string): boolean {
  if (!(refusal instanceof ProviderHttpError) || ![400, 404, 422].includes(refusal.statusCode)) return false;
  if (!/defer_loading|tool[_ ]reference|additional_tools/i.test(`${refusal.message} ${refusal.body}`)) return false;
  REFUSED.add(at(baseUrl, model));
  return true;
}

export const withoutFinder = (tools: readonly CoreToolDefinition[]): CoreToolDefinition[] => tools.filter((tool) => !isFinder(tool));

/** Which tools of a request the model has from the beginning. The others wait only where the list has `find_tools`. */
export function splitTools(tools: readonly CoreToolDefinition[]): { readonly atOnce: readonly CoreToolDefinition[]; readonly onDemand: readonly CoreToolDefinition[] } {
  if (!tools.some(isFinder)) return { atOnce: tools, onDemand: [] };
  return { atOnce: tools.filter(({ name }) => AT_ONCE.has(name)), onDemand: tools.filter(({ name }) => !AT_ONCE.has(name)) };
}

const LOADED = 'You can call these tools from now on: ';

/** The tools an answer of `find_tools` names; `undefined` when it has found none. */
export function loadedNames(content: string): string[] | undefined {
  if (!content.startsWith(LOADED)) return undefined;
  const [names = ''] = content.slice(LOADED.length).split('\n', 1);
  return names.replace(/\.$/, '').split(', ');
}

type Answer = Pick<WireMessage, 'role' | 'toolName' | 'content' | 'isError'>;

/** Which of these tools each answer of `find_tools` is the first to load. */
export function loadedIn<M extends Answer>(messages: readonly M[], onDemand: readonly CoreToolDefinition[]): Map<M, CoreToolDefinition[]> {
  const loaded = new Map<M, CoreToolDefinition[]>();
  const waiting = new Map(onDemand.map((tool) => [tool.name, tool]));
  for (const message of waiting.size === 0 ? [] : messages) {
    if (message.role !== 'tool' || message.toolName !== FIND_TOOLS || message.isError) continue;
    const tools = (loadedNames(message.content) ?? []).flatMap((name) => {
      const tool = waiting.get(name);
      waiting.delete(name);
      return tool ?? [];
    });
    if (tools.length > 0) loaded.set(message, tools);
  }
  return loaded;
}

/** The tools whose descriptions the model reads with this conversation. */
export function toolsInContext(tools: readonly CoreToolDefinition[], messages: readonly Answer[], isOnDemand: boolean): readonly CoreToolDefinition[] {
  if (!isOnDemand) return withoutFinder(tools);
  const { atOnce, onDemand } = splitTools(tools.map(toolForModels));
  return [...atOnce, ...[...loadedIn(messages, onDemand).values()].flat()];
}

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** The tools meant by names, or else those that fit the words best. */
function findTools(asked: string, tools: readonly CoreToolDefinition[]): CoreToolDefinition[] {
  const byName = new Map(tools.flatMap((tool) => [[tool.name.toLowerCase(), tool], [nameForModels(tool.name).toLowerCase(), tool]] as const));
  const found = new Set<CoreToolDefinition>();
  for (const part of asked.toLowerCase().split(/[,;\n]+/).map((text) => text.replace(/[`"'()[\]]/g, '').trim()).filter(Boolean)) {
    const named = (byName.has(part) ? [part] : part.split(/\s+/)).map((name) => byName.get(name));
    if (named.every((tool) => tool !== undefined)) {
      for (const tool of named) found.add(tool);
      continue;
    }
    const words = [...new Set(wordsOf(part))];
    const texts = tools.filter(({ name }) => !AT_ONCE.has(name)).map((tool) => ({
      tool,
      name: wordsOf(tool.name.replaceAll('_', ' ')),
      about: new Set(wordsOf(`${tool.description} ${Object.keys(getToolJsonSchema(tool).properties ?? {}).join(' ').replaceAll('_', ' ')}`)),
    }));
    const fits = texts.map(() => 0);
    for (const word of words) {
      const isLike = (other: string): boolean => other === word || (word.length > 3 && other.startsWith(word)) || (other.length > 3 && word.startsWith(other));
      const hits = texts.map(({ name, about }) => (name.some(isLike) ? 3 : about.has(word) ? 1 : 0));
      // A word that many tools have says little.
      const weight = Math.log(1 + texts.length / Math.max(1, hits.filter((hit) => hit > 0).length));
      for (const [i, hit] of hits.entries()) fits[i]! += hit * weight;
    }
    const best = Math.max(0, ...fits);
    const ranked = texts.map(({ tool }, i) => ({ tool, fit: fits[i]! })).filter(({ fit }) => fit > 0 && fit >= best / 2).sort((a, b) => b.fit - a.fit);
    for (const { tool } of ranked.slice(0, MOST_FOUND)) found.add(tool);
  }
  return [...found];
}

/** What a tool is for, in the first sentence of its description. */
export function sentenceAbout({ description }: CoreToolDefinition): string {
  const [sentence = ''] = description.replace(/\s+/g, ' ').trim().split(/(?<=[.!?]) /, 1);
  return sentence.length > LONGEST_LINE ? `${firstChars(sentence, LONGEST_LINE - 1)}…` : sentence;
}

/** A line about it, with the name models get. */
const lineAbout = (tool: CoreToolDefinition): string => `- ${nameForModels(tool.name)}: ${sentenceAbout(tool)}`;

/** `listed` are the tools its description names, and `live` those there are when it is called. */
export function finderFor(listed: readonly CoreToolDefinition[], live: () => readonly CoreToolDefinition[]): CoreToolDefinition {
  const lines = listed.filter(({ name }) => !AT_ONCE.has(name)).map(lineAbout).sort();
  const tool: CoreToolDefinition<{ tools: string }> = {
    name: FIND_TOOLS,
    riskClass: 'read',
    description: 'Loads more of your tools. You have all of those below, but only see what they take once they are loaded. Load one before you first call it, '
      + `also when your instructions name it; several at once save time. From then on it is called like any other tool.\n${lines.join('\n')}`,
    inputSchema: z.object({
      tools: z.string().trim().min(1).describe('Names from the list, with commas between them'),
    }),
    describeActivity: ({ tools }) => ({ label: `Loading tools: ${firstChars(tools, 160)}`, detail: tools }),
    execute: async ({ tools }) => {
      const found = findTools(tools, live()).map(({ name }) => nameForModels(name));
      return found.length > 0
        ? { ok: true, output: `${LOADED}${found.join(', ')}.`, summary: found.join(', ') }
        : { ok: false, output: '', error: `No tool fits "${tools}". Use a name from the list of ${FIND_TOOLS}.` };
    },
  };
  return tool as CoreToolDefinition;
}

/** The tools of a session with `find_tools` among them, when there are enough for it. */
export function withFinder(tools: readonly CoreToolDefinition[], live: () => readonly CoreToolDefinition[]): CoreToolDefinition[] {
  return tools.filter(({ name }) => !AT_ONCE.has(name)).length < WORTH_IT ? [...tools] : [...tools, finderFor(tools, live)];
}
