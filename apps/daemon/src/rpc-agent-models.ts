/** The models for agents, for the settings and for the chats: what the agent is told of them, and its own tools for them. Also the call that brings in what an agent has done. */
import { z } from 'zod';
import {
  DRIVER_IDS,
  DriverIdSchema,
  isSameAgentModel,
  MAX_AGENT_MODEL_NOTE_CHARS,
  PROGRAM_NAMES,
  type AgentModel,
  type DriverId,
  type ModuleContext,
} from '@goodvibes/contracts';
import type { CoreToolDefinition } from '@goodvibes/tools-core';
import { bringIn } from './agent-copies.ts';
import type { UsableModel } from './agent-models.ts';
import type { DaemonContext } from './daemon-context.ts';

/** So many models a list names at once. */
const MAX_SHOWN = 60;
/** Of those with a name like the one that was asked for. */
const MAX_LIKE_IT = 12;

/** What the tools need of them, here or in the GoodVibes that runs. */
export interface ModelsForTools {
  readonly all: () => readonly AgentModel[] | Promise<readonly AgentModel[]>;
  readonly usable: (signal?: AbortSignal) => Promise<readonly UsableModel[]>;
  readonly add: (model: AgentModel) => void | Promise<void>;
  readonly remove: (model: AgentModel) => void | Promise<void>;
}

const ModelSchema = z.string().trim().min(1).max(256);
const NoteSchema = z.string().trim().max(MAX_AGENT_MODEL_NOTE_CHARS);
const EntrySchema = z.object({ driverId: DriverIdSchema, model: ModelSchema.optional(), note: NoteSchema.optional() });

export function registerAgentModelRpcs(ctx: ModuleContext, { agentModels }: Pick<DaemonContext, 'agentModels'>): void {
  ctx.registerRpc({
    method: 'agents.models',
    riskClass: 'read',
    description: 'The models the user has chosen for agents, in the order in which they were added, and when asked for also all that agents can have here',
    inputSchema: z.object({ withUsable: z.boolean().optional() }).optional(),
    handler: async (asked, call) => ({
      models: await agentModels.listed(),
      ...(asked?.withUsable ? { usable: await agentModels.usable(call?.signal) } : {}),
    }),
  });

  ctx.registerRpc({
    method: 'agents.changeModels',
    riskClass: 'write',
    description: 'Add a model for agents or remove one. One that is there already gets another note on what it is good for',
    inputSchema: z.object({ add: EntrySchema.optional(), remove: EntrySchema.omit({ note: true }).optional() })
      .refine(({ add, remove }) => add !== undefined || remove !== undefined, 'Say what is to be added or removed'),
    handler: async ({ add, remove }) => {
      if (remove) agentModels.remove(remove);
      if (add) agentModels.add(add);
      return { models: await agentModels.listed() };
    },
  });
}

export function registerAgentCopyRpcs(ctx: ModuleContext, daemon: Parameters<typeof bringIn>[0]): void {
  ctx.registerRpc({
    method: 'agents.bringIn',
    riskClass: 'write',
    description: 'Bring what an agent has changed in its copy of the project into the folder of the project, as changes that are not committed',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      /** Whose files count where the project and the agent have both changed the same place. */
      conflicts: z.enum(['project', 'agent']).optional(),
    }),
    handler: ({ sessionId, conflicts }) => bringIn(daemon, sessionId, conflicts),
  });
}

/** One of them, as the tools take it. */
function described({ driverId, model, name, note }: UsableModel): string {
  const what = model === undefined ? `driverId ${driverId}: the model that new chats with ${PROGRAM_NAMES[driverId]} have` : `driverId ${driverId}, model ${model}`;
  return `- ${what}${name !== undefined && name !== model ? ` (${name})` : ''}${note === undefined ? '' : `. The user says: ${note}`}`;
}

/** For whoever starts agents: which models the user wants for them. Empty when none are chosen. */
export function toldOfAgentModels(chosen: readonly AgentModel[]): string {
  if (chosen.length === 0) return '';
  return [
    'The user has chosen these models for agents. Name the one that suits the task best with `driverId` and `model`; another one only when the user asks for it:',
    ...chosen.map(described),
  ].join('\n');
}

const wordsOf = (text: string): readonly string[] => text.toLowerCase().split(/[^\p{L}\p{N}.]+/u).filter(Boolean);

/** Those with all the words of the question in their names, or in that of their program. */
function found(all: readonly UsableModel[], query: string): readonly UsableModel[] {
  const wanted = wordsOf(query);
  return all.filter(({ driverId, model = '', name = '' }) => {
    const text = [PROGRAM_NAMES[driverId], driverId, model, name].join(' ').toLowerCase();
    return wanted.every((word) => text.includes(word));
  });
}

/** The model that is meant by a name, as it stands in the lists or as the user says it. */
function modelMeant(
  all: readonly UsableModel[],
  { driverId, model }: { readonly driverId?: DriverId | undefined; readonly model?: string | undefined },
): AgentModel | { readonly problem: string } {
  const ofProgram = driverId === undefined ? all : all.filter((one) => one.driverId === driverId);
  if (driverId !== undefined && ofProgram.length === 0) return { problem: `${PROGRAM_NAMES[driverId]} can't be used here.` };
  if (model === undefined) return driverId === undefined ? { problem: 'Say which model with "model", or which program with "driverId".' } : { driverId };
  const meant = model.toLowerCase();
  const byId = ofProgram.filter((one) => one.model?.toLowerCase() === meant);
  const byName = ofProgram.filter((one) => [one.model?.slice(one.model.indexOf('/') + 1), one.name].some((name) => name?.toLowerCase() === meant));
  const like = [byId, byName, found(ofProgram, model)].find((some) => some.length > 0) ?? [];
  const [only] = like;
  if (only && like.length === 1) return { driverId: only.driverId, model: only.model };
  // A program that gives no list of its models takes the name as it is.
  if (driverId !== undefined && ofProgram.every((one) => one.model === undefined)) return { driverId, model };
  return {
    problem: only === undefined
      ? `There is no model "${model}" that can be used here. agent_models lists those there are.`
      : [`Several models are called like "${model}". Say which one with "driverId" and "model":`, ...like.slice(0, MAX_LIKE_IT).map(described), ...(like.length > MAX_LIKE_IT ? [`and ${like.length - MAX_LIKE_IT} more`] : [])].join('\n'),
  };
}

/** The agent's own way to the models for agents. */
export function agentModelTools(agentModels: ModelsForTools): readonly CoreToolDefinition[] {
  const listTool: CoreToolDefinition<{ query?: string | undefined }> = {
    name: 'agent_models',
    riskClass: 'read',
    description: 'List the models that agents started with `delegate` can have: those the user has chosen for agents, and all others that can be used here, of every provider and program.',
    inputSchema: z.object({ query: z.string().trim().min(1).optional().describe('Only those with these words in the name of the model, its provider or its program') }),
    describeActivity: ({ query }) => ({ label: 'Looking up the models for agents', ...(query ? { detail: query } : {}) }),
    async execute({ query }, ctx) {
      const [chosen, all] = await Promise.all([agentModels.all(), agentModels.usable(ctx.signal)]);
      const others = (query === undefined ? all : found(all, query)).filter((one) => !chosen.some((entry) => isSameAgentModel(entry, one)));
      return {
        ok: true,
        output: [
          chosen.length === 0
            ? 'The user has chosen no models for agents. One for which none is named has the default model.'
            : 'The user has chosen for agents (one for which none is named has the first of them that can be used):',
          ...chosen.map(described),
          '',
          others.length === 0 ? (query === undefined ? 'There are no others that can be used here.' : `No other one is called like "${query}".`) : 'Others that can be used here:',
          ...others.slice(0, MAX_SHOWN).map(described),
          ...(others.length > MAX_SHOWN ? [`and ${others.length - MAX_SHOWN} more. "query" finds them by the name of the model, its provider or its program.`] : []),
        ].join('\n'),
        summary: others.length === 1 ? '1 model' : `${others.length} models`,
      };
    },
  };

  const ChangeSchema = z.object({
    action: z.enum(['add', 'remove']).describe('`add` also changes the note of one that is there'),
    driverId: z.enum(DRIVER_IDS).optional().describe('What answers with it: native is GoodVibes itself. Leave out when the model is of only one'),
    model: ModelSchema.optional().describe('As agent_models lists it, or as the user calls it. Without it: the model that new chats with this program have'),
    note: NoteSchema.optional().describe('What it is good for, in a few words. Whoever starts an agent reads it and chooses by it'),
  });
  const changeTool: CoreToolDefinition<z.infer<typeof ChangeSchema>> = {
    name: 'agent_models_change',
    riskClass: 'write',
    description: 'Change which models agents have, when the user says so, such as "use this one for design work from now on". It counts for all chats, and the user finds the list in the settings.',
    inputSchema: ChangeSchema,
    describeActivity: ({ action, driverId, model }) => ({
      label: `${action === 'remove' ? 'Removing' : 'Setting'} the model ${model ?? (driverId ? `of ${PROGRAM_NAMES[driverId]}` : '')} for agents`,
    }),
    async execute({ action, driverId, model, note }, ctx) {
      const chosen = await agentModels.all();
      const meant = modelMeant(action === 'remove' ? chosen : await agentModels.usable(ctx.signal), { driverId, model });
      if ('problem' in meant || (action === 'remove' && !chosen.some((entry) => isSameAgentModel(entry, meant)))) {
        const error = action === 'remove' ? ['That is none of the models for agents. These are:', ...chosen.map(described)].join('\n') : 'problem' in meant ? meant.problem : '';
        return { ok: false, output: '', error };
      }
      if (action === 'remove') await agentModels.remove(meant);
      else await agentModels.add({ ...meant, note: note ?? chosen.find((entry) => isSameAgentModel(entry, meant))?.note });
      const now = await agentModels.all();
      return {
        ok: true,
        output: [now.length === 0 ? 'No models are chosen for agents any more. They have the default model.' : 'The models for agents are now:', ...now.map(described)].join('\n'),
        summary: action === 'remove' ? 'Removed' : 'Set',
      };
    },
  };
  return [listTool as CoreToolDefinition, changeTool as CoreToolDefinition];
}
