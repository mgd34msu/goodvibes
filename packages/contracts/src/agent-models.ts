/**
 * The models the user has chosen for agents, so that these can have others than the chat that starts them. Without zod, so
 * the web app's first load stays small.
 */
import { DRIVER_IDS, type DriverId } from './programs.ts';

export interface AgentModel {
  readonly driverId: DriverId;
  /** As a chat of this program names it. Missing for the one that new chats with it have. */
  readonly model?: string | undefined;
  /** What it is good for, in the user's words. */
  readonly note?: string | undefined;
}

export interface ListedAgentModel extends AgentModel {
  /** What the model is called. Missing as long as the program hasn't said it, and where no model is named. */
  readonly name?: string | undefined;
  /** Whether an agent can have it on this computer. */
  readonly canBeUsed: boolean;
}

export const MAX_AGENT_MODEL_NOTE_CHARS = 300;

export const isSameAgentModel = (a: AgentModel, b: AgentModel): boolean => a.driverId === b.driverId && a.model === b.model;

/** Each of them has a setting of its own, whose name begins with this. */
export const AGENT_MODEL_SETTINGS = 'agents.models.';

export const agentModelSetting = ({ driverId, model }: AgentModel): string => `${AGENT_MODEL_SETTINGS}${driverId}${model === undefined ? '' : `/${model}`}`;

export interface StoredAgentModel {
  readonly entry: AgentModel;
  /** When it was added. */
  readonly at: number;
}

/** What these settings say, in the order in which they were added. @param settings their names without the common beginning, and what they hold */
export function storedAgentModels(settings: Iterable<readonly [string, unknown]>): readonly StoredAgentModel[] {
  return [...settings].flatMap(([name, value]): StoredAgentModel[] => {
    const slash = name.indexOf('/');
    const program = slash < 0 ? name : name.slice(0, slash);
    const driverId = DRIVER_IDS.find((id) => id === program);
    if (driverId === undefined) return [];
    const { at, note } = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
    return [{
      entry: { driverId, ...(slash < 0 ? {} : { model: name.slice(slash + 1) }), ...(typeof note === 'string' && note !== '' ? { note } : {}) },
      at: typeof at === 'number' ? at : 0,
    }];
  }).sort((a, b) => a.at - b.at || agentModelSetting(a.entry).localeCompare(agentModelSetting(b.entry)));
}
