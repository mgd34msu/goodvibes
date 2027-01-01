/**
 * The models for agents. The user chooses them, with a word on what each is good for, and the chat that starts an agent
 * names the one that suits the task. An agent for which none is named gets the first that can be used on the computer it
 * works on. Each has a setting of its own, so what two computers of a group change at the same time doesn't replace each other.
 */
import {
  acpSelection,
  AGENT_MODEL_SETTINGS,
  agentModelSetting,
  arrangeModels,
  DRIVER_IDS,
  isSameAgentModel,
  storedAgentModels,
  type AgentModel,
  type DriverId,
  type ListedAgentModel,
  type StoredAgentModel,
} from '@goodvibes/contracts';
import { assertDriverModelCompatible, orAborted } from '@goodvibes/driver-core';
import type { ModelCatalogRecord } from '@goodvibes/driver-native';
import { AssistantAbility } from './assistant-availability.ts';
import type { DaemonContext } from './daemon-context.ts';
import { pinnedModels } from './pinned-models.ts';

type Daemon = Pick<
  DaemonContext,
  | 'assertDriverAllowedByManagedPolicy' | 'execution' | 'harnessProviderService' | 'modelChoices' | 'nativeDriver' | 'notifySettingChanged' | 'pluginHost'
  | 'programAccounts' | 'registry' | 'sink' | 'syncClusterSetting'
>;

/** What an agent begins with. What is missing is as in a new chat. */
export interface ForAgent {
  readonly driverId?: DriverId | undefined;
  readonly model?: string | undefined;
  /** Why it has none of those the user has chosen for agents. */
  readonly whyDefault?: string | undefined;
}

/** A model an agent can have here. */
export interface UsableModel extends AgentModel {
  readonly name?: string | undefined;
}

export const isOfAgentModels = (setting: string): boolean => setting.startsWith(AGENT_MODEL_SETTINGS);

const sameText = (a: string | undefined, b: string): boolean => a?.toLowerCase() === b.toLowerCase();

/** For a computer that joins a group: those that the group doesn't have go along. */
export function bringAgentModels({ sink, syncClusterSetting }: Pick<Daemon, 'sink' | 'syncClusterSetting'>, hasInGroup: (setting: string) => boolean): void {
  for (const [name, value] of sink.settingsBelow(AGENT_MODEL_SETTINGS)) {
    const setting = AGENT_MODEL_SETTINGS + name;
    if (!hasInGroup(setting)) syncClusterSetting(setting, value);
  }
}

export class AgentModels {
  private readonly ability: AssistantAbility;

  constructor(private readonly daemon: Daemon) {
    this.ability = new AssistantAbility(daemon);
  }

  /** In the order in which they were added. */
  all(): readonly AgentModel[] {
    return this.stored().map(({ entry }) => entry);
  }

  private stored(): readonly StoredAgentModel[] {
    return storedAgentModels(this.daemon.sink.settingsBelow(AGENT_MODEL_SETTINGS));
  }

  /** One that is there already stays in its place, and gets this note. */
  add(model: AgentModel): void {
    const stored = this.stored();
    const note = model.note?.trim();
    // Later than all that is there, also when the clock of another computer of the group is ahead.
    const at = stored.find(({ entry }) => isSameAgentModel(entry, model))?.at ?? Math.max(Date.now(), (stored.at(-1)?.at ?? 0) + 1);
    this.keep(agentModelSetting(model), { at, ...(note ? { note } : {}) });
  }

  remove(model: AgentModel): void {
    this.keep(agentModelSetting(model), undefined);
  }

  private keep(key: string, value: unknown): void {
    const { sink, notifySettingChanged, syncClusterSetting } = this.daemon;
    if (value !== undefined) sink.setSetting(key, value);
    else if (!sink.deleteSetting(key)) return;
    notifySettingChanged(key, value);
    syncClusterSetting(key, value);
  }

  async listed(): Promise<readonly ListedAgentModel[]> {
    return Promise.all(this.all().map(async (entry): Promise<ListedAgentModel> => {
      const name = this.nameOf(entry);
      return { ...entry, ...(name === undefined ? {} : { name }), canBeUsed: await this.canBeUsed(entry) };
    }));
  }

  /** Those of GoodVibes' own agent go by their id everywhere, for it says which provider they are of. */
  private nameOf({ driverId, model }: AgentModel): string | undefined {
    const { acpAgentId, model: its } = driverId === 'acp' ? acpSelection(model) : { acpAgentId: undefined, model };
    return model === undefined || its === undefined || driverId === 'native' ? undefined : this.daemon.modelChoices.nameOf({ driverId, acpAgentId }, model);
  }

  /** Whether an agent on this computer can have it. Nothing is started and nothing is sent for it. */
  async canBeUsed({ driverId, model }: AgentModel): Promise<boolean> {
    try {
      this.daemon.assertDriverAllowedByManagedPolicy(driverId);
    } catch {
      return false;
    }
    return this.ability.canUse({ driverId, ...(driverId === 'acp' ? { acpAgentId: acpSelection(model).acpAgentId } : {}) }, model);
  }

  /** What an agent on this computer begins with, for which this was named. */
  async forAgent({ driverId, model }: Pick<ForAgent, 'driverId' | 'model'>): Promise<ForAgent> {
    if (driverId !== undefined || model !== undefined) return { driverId, model };
    const chosen = this.all();
    for (const { driverId: program, model: its } of chosen) {
      if (await this.canBeUsed({ driverId: program, model: its })) return { driverId: program, model: its };
    }
    return chosen.length === 0 ? {} : { whyDefault: 'None of the models for agents can be used on this computer, so it has the default model.' };
  }

  /** The model that is meant when a chat names only the program. Undefined for the one that new chats with it have. */
  modelFor(program: string): string | undefined {
    return this.all().find(({ driverId }) => driverId === program)?.model;
  }

  /** The program for a model that was named alone. Undefined for the one that new chats have. */
  programFor(model: string): DriverId | undefined {
    const chosen = this.all().find((entry) => sameText(entry.model, model));
    if (chosen) return chosen.driverId;
    try {
      assertDriverModelCompatible(this.daemon.sink.getSetting<DriverId>('drivers.default', 'native'), model);
      return undefined;
    } catch {
      return 'native';
    }
  }

  /** All that an agent can have here: the models of the programs, and after them those of GoodVibes' own agent. */
  async usable(signal?: AbortSignal): Promise<readonly UsableModel[]> {
    const programs = DRIVER_IDS.filter((id) => id !== 'native');
    const [own, ...ofPrograms] = await Promise.all([this.ownModels(), ...programs.map((driverId) => this.modelsOf(driverId, signal))]);
    return [...ofPrograms.flat(), ...own];
  }

  /** Pinned ones and those chosen last first, then the newest. */
  private async ownModels(): Promise<readonly UsableModel[]> {
    const { registry, sink } = this.daemon;
    if (!(await this.canBeUsed({ driverId: 'native' }))) return [];
    const answer = await registry.invoke('models.catalog', {});
    if (!answer.ok) throw new Error(answer.message);
    const { models } = answer.result as { readonly models: readonly ModelCatalogRecord[] };
    const { pinned, recent } = pinnedModels(sink);
    const first = [...new Set([...pinned, ...recent])];
    const rank = ({ id }: ModelCatalogRecord): number => (first.includes(id) ? first.indexOf(id) : first.length);
    return models.filter(({ available }) => available)
      .sort((a, b) => rank(a) - rank(b) || (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '') || a.id.localeCompare(b.id))
      .map(({ id, displayName }) => ({ driverId: 'native', model: id, name: displayName }));
  }

  /** What it can have beside them is the model that new chats with the program have. */
  private async modelsOf(driverId: DriverId, signal: AbortSignal | undefined): Promise<readonly UsableModel[]> {
    const { execution, harnessProviderService, programAccounts } = this.daemon;
    if (driverId === 'acp') {
      const agents = await Promise.all((execution?.acpRegistry.listAgents() ?? []).map(async ({ acpAgentId, displayName }): Promise<readonly UsableModel[]> => {
        const agent: UsableModel = { driverId, model: `acp:${acpAgentId}`, name: displayName };
        if (!(await this.canBeUsed(agent))) return [];
        // They are not started for it.
        const { models } = harnessProviderService.savedModels(driverId, { acpAgentId });
        return [agent, ...arrangeModels(models, programAccounts.models({ driverId, acpAgentId })).map(({ id, displayName: name }) => ({ driverId, model: `acp:${acpAgentId}/${id}`, name }))];
      }));
      return agents.flat();
    }
    if (!(await this.canBeUsed({ driverId }))) return [];
    const saved = harnessProviderService.savedModels(driverId);
    const { models } = saved.models.length > 0 ? saved : await orAborted(harnessProviderService.getModels(driverId), signal);
    return [{ driverId }, ...arrangeModels(models, programAccounts.models({ driverId })).map(({ id, displayName }) => ({ driverId, model: id, name: displayName }))];
  }
}
