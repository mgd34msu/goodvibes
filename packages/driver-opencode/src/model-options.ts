/** What can be set for a model of OpenCode: the variant it runs in, and the agent that answers. */
import type { ModelChoice } from '@goodvibes/contracts';
import {
  chosenValue,
  usableChoice,
  type DriverChoice,
  type DriverModelInfo,
  type DriverModelList,
  type ModelOption,
  type OptionValue,
} from '@goodvibes/driver-core';
import { readBoundedJsonStrict } from '@goodvibes/sandbox';
import { LEFT_TO_OPENCODE, listOpenCodeModels, refusalOf, requestOpenCode, type OpenCodeServer } from './session-controls.ts';

const AGENT_OPTION = 'agent';
const MAX_AGENTS_JSON_BYTES = 1024 * 1024;

/** The agents of OpenCode 1 that can answer a conversation. `plan` is not among them: it belongs to Off. */
export async function readAgentOption(server: OpenCodeServer): Promise<readonly ModelOption[]> {
  const response = await requestOpenCode(server, 'GET', '/agent');
  if (!response.ok) throw new Error(`OpenCode did not list its agents (${await refusalOf(response)}).`);
  const agents = await readBoundedJsonStrict(response, MAX_AGENTS_JSON_BYTES, 'OpenCode');
  const names: string[] = [];
  const choices = (Array.isArray(agents) ? agents : []).flatMap((entry: unknown): ModelChoice[] => {
    if (entry === null || typeof entry !== 'object') return [];
    const { name, description, mode, hidden }: { name?: unknown; description?: unknown; mode?: unknown; hidden?: unknown } = entry;
    if (typeof name !== 'string' || !name || (mode !== 'primary' && mode !== 'all') || hidden === true) return [];
    names.push(name);
    if (name === 'plan') return [];
    return [{
      id: name,
      name: `${name.charAt(0).toUpperCase()}${name.slice(1)}`,
      ...(typeof description === 'string' && description ? { description } : {}),
      fromLevel: 'low',
    }];
  });
  if (choices.length < 2) return [];
  // OpenCode lists the one it takes by itself first.
  const byItself = choices.find(({ id }) => id === names[0])?.id;
  return [{
    id: AGENT_OPTION,
    name: 'Agent',
    description: 'At Off it is always the plan agent.',
    kind: 'choice',
    choices,
    ...(byItself !== undefined ? { default: byItself } : {}),
  }];
}

/** Reads something once, and again when it failed. */
function readOnce<T>(read: () => Promise<T>): () => Promise<T | undefined> {
  let reading: Promise<T | undefined> | undefined;
  return () => {
    reading ??= read().catch(() => {
      reading = undefined;
      return undefined;
    });
    return reading;
  };
}

/** What goes with a message to OpenCode. */
export interface OpenCodeSent {
  /** Undefined leaves it to OpenCode, which goes on with the model of the conversation. */
  readonly model: string | undefined;
  readonly variant: string | undefined;
  readonly agent: string | undefined;
  readonly refused: readonly OptionValue[];
  /** The default is to answer again, and OpenCode doesn't say which model that is. */
  readonly isDefaultUnknown: boolean;
}

export const NO_DEFAULT_NOTE = 'OpenCode does not say which model is its default, so it goes on with the one it used last in this chat.';

/** What the user has set in a conversation, as far as its server has it. */
export class OpenCodeChoices {
  private readonly models: () => Promise<readonly DriverModelInfo[] | undefined>;
  private readonly agents: () => Promise<readonly ModelOption[] | undefined>;
  /** By the agent that answers, which can have a model of its own. */
  private readonly defaults = new Map<string | undefined, () => Promise<string | null | undefined>>();

  constructor(
    private chosen: DriverChoice,
    private readonly server: {
      readonly models: () => Promise<readonly DriverModelInfo[]>;
      readonly agents: () => Promise<readonly ModelOption[]>;
      readonly defaultModel: (agent: string | undefined) => Promise<string | undefined>;
    },
  ) {
    this.models = readOnce(server.models);
    this.agents = readOnce(server.agents);
  }

  set(chosen: DriverChoice): void {
    this.chosen = chosen;
  }

  /**
   * The server is only asked for lists when something was chosen, and for its default model when a level is to go with that, or
   * when another one was set in the conversation (`hadModel`) and OpenCode would go on with it.
   */
  async of(chosenModel: string | undefined, { hadModel, isReadOnly = false }: { readonly hadModel: boolean; readonly isReadOnly?: boolean }): Promise<OpenCodeSent> {
    const { reasoningEffort, options = [] } = this.chosen;
    const wanted = chosenValue(options, AGENT_OPTION);
    const agents = wanted === undefined ? undefined : await this.agents();
    const isAgentGone = agents !== undefined && usableChoice({ options }, agents).refused.length > 0;
    // Off is always the plan agent, whichever the user picked.
    const agent = isReadOnly ? 'plan' : typeof wanted === 'string' && !isAgentGone ? wanted : undefined;
    const hasLevel = Boolean(reasoningEffort) && reasoningEffort !== 'none' && reasoningEffort !== LEFT_TO_OPENCODE;
    const found = chosenModel ?? (hasLevel || hadModel ? await this.defaultModel(agent) : undefined);
    const model = found ?? undefined;
    const models = hasLevel && found !== undefined ? await this.models() : undefined;
    // A level of a model that isn't in the list counts as refused: nobody knows whether it has it. What could not be read now
    // refuses nothing, and the level goes along as it is.
    const level = hasLevel ? usableChoice({ reasoningEffort }, models && (models.find(({ id }) => id === model)?.options ?? [])) : undefined;
    return {
      model,
      variant: level?.effort,
      agent,
      refused: [
        ...(level?.refused ?? []),
        ...options.filter(({ id }) => id === AGENT_OPTION && isAgentGone),
      ],
      isDefaultUnknown: hadModel && model === undefined,
    };
  }

  /** Null when OpenCode names none, and undefined when that could not be read. */
  private defaultModel(agent: string | undefined): Promise<string | null | undefined> {
    const read = this.defaults.get(agent) ?? readOnce(async () => (await this.server.defaultModel(agent)) ?? null);
    this.defaults.set(agent, read);
    return read();
  }
}

/** The models of OpenCode 1 with all that can be set for each, and for the one it takes by itself. */
export async function readOpenCodeOffer(server: OpenCodeServer): Promise<DriverModelList> {
  const [models, agents] = await Promise.all([listOpenCodeModels(server), readAgentOption(server).catch(() => [])]);
  return {
    models: models.map((model) => ({ ...model, options: [...(model.options ?? []), ...agents] })),
    // A variant goes with a named model only.
    options: agents,
  };
}
