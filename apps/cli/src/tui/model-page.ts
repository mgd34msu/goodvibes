/** The page of a screen on which a model of a program is chosen: found by what is typed, or typed in full. */
import {
  groupProgramModels, lastProgramModels, loadProgramModels, whyNotDone, whyNotLoaded, type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import { acpModel, acpSelection, findProgramModel, programKey, type ProgramModels, type ProgramRef } from '@goodvibes/contracts';
import { KeptRows } from './page-components.ts';
import type { View } from './pages.ts';

interface ModelToChoose {
  /** As a chat with this program would name it; missing for what holds without a choice. */
  readonly model: string | undefined;
  readonly name: string;
  readonly detail?: string | undefined;
}

export interface ModelChoice {
  readonly program: ProgramRef;
  readonly title: string;
  readonly search: string;
  /** What holds without a choice, in words. Missing where that can't be chosen, always for the same screen. */
  readonly unset?: string | undefined;
  /** `null` marks none of them as the one that is chosen. */
  readonly chosen: string | undefined | null;
  readonly choose: (model: string | undefined) => void;
}

export class ModelPages {
  /** Of GoodVibes' own agent. */
  private own: readonly ModelToChoose[] | undefined;
  private readonly lists = new Map<string, ProgramModels>();
  private readonly entries = new Map<string, readonly ModelToChoose[]>();
  private readonly problems = new Map<string, string>();
  private readonly rows = new KeptRows<ModelToChoose>();

  /** `keepingRows` changes what the screen shows. */
  constructor(private readonly call: ProgramRpcCall, private readonly keepingRows: (change: () => void) => void) {}

  listOf({ driverId, acpAgentId }: ProgramRef): ProgramModels | undefined {
    return this.lists.get(programKey(driverId, acpAgentId));
  }

  problemOf({ driverId, acpAgentId }: ProgramRef): string | undefined {
    return this.problems.get(programKey(driverId, acpAgentId));
  }

  nameOf(program: ProgramRef, model: string): string {
    return findProgramModel(this.listOf(program)?.models ?? [], model)?.displayName ?? (program.driverId === 'acp' ? acpSelection(model).model : undefined) ?? model;
  }

  private take(key: string, list: ProgramModels): void {
    this.lists.set(key, list);
    this.entries.delete(key);
    if (list.problem) this.problems.set(key, list.problem.message);
    else this.problems.delete(key);
  }

  /** The list a program gave last, which is enough for the name of a model. With `isAsking` the program is asked when it never gave one. */
  async loadLast(program: ProgramRef, isAsking = false): Promise<void> {
    if (program.driverId === 'native') return;
    const key = programKey(program.driverId, program.acpAgentId);
    try {
      const list = isAsking ? await lastProgramModels(this.call, program) : await this.call('drivers.models', { ...program, saved: true }) as ProgramModels;
      this.keepingRows(() => this.take(key, list));
    } catch (err) {
      if (isAsking) this.keepingRows(() => this.problems.set(key, whyNotLoaded(err)));
    }
  }

  async load(program: ProgramRef): Promise<void> {
    const key = programKey(program.driverId, program.acpAgentId);
    try {
      if (program.driverId !== 'native') {
        await loadProgramModels(this.call, program, (list) => this.keepingRows(() => this.take(key, list)));
        return;
      }
      const { models } = await this.call('models.catalog', { waitForPlugins: false }) as { readonly models: ReadonlyArray<{ readonly id: string; readonly available: boolean }> };
      this.keepingRows(() => {
        this.own = models.filter(({ available }) => available).map(({ id }) => ({ model: id, name: id }));
        this.entries.delete(key);
        this.problems.delete(key);
      });
    } catch (err) {
      this.keepingRows(() => this.problems.set(key, whyNotLoaded(err)));
    }
  }

  private toChoose(key: string, { driverId, acpAgentId }: ProgramRef, unset: string | undefined): readonly ModelToChoose[] {
    const known = this.entries.get(key);
    if (known) return known;
    const models = driverId === 'native' ? this.own ?? [] : groupProgramModels(this.lists.get(key)?.models ?? []).flatMap((group) => group.models.map((listed) => ({
      model: acpAgentId ? acpModel(acpAgentId, listed.id) : listed.id,
      name: listed.displayName,
      detail: group.name ?? (listed.id === listed.displayName ? undefined : listed.id),
    })));
    const all = [...(unset === undefined ? [] : [{ model: undefined, name: unset }]), ...models];
    this.entries.set(key, all);
    return all;
  }

  view({ program, title, search, unset, chosen, choose }: ModelChoice): View<unknown> {
    const { driverId, acpAgentId } = program;
    const key = programKey(driverId, acpAgentId);
    const problem = this.problems.get(key);
    const typed = search.trim();
    const isLoaded = this.lists.has(key) || (this.own !== undefined && driverId === 'native');
    const found = this.toChoose(key, program, unset).filter(({ name, model = '', detail = '' }) => [name, model, detail].some((text) => text.toLowerCase().includes(typed.toLowerCase())));
    const isTyped = typed !== '' && !found.some(({ name, model }) => name === typed || model === typed);
    return {
      title,
      lines: [
        ...(problem ? [{ text: whyNotDone('The models could not be loaded', problem), isWarning: true }] : isLoaded ? [] : [{ text: 'Loading…' }]),
      ],
      search,
      rows: [
        ...this.rows.of(found, `${key} ${chosen}`, ({ model, name, detail }) => ({
          id: `model:${model ?? ''}`,
          label: name,
          detail,
          right: model === chosen ? '✓' : undefined,
          run: () => choose(model),
        })),
        ...(isTyped ? [{ id: 'typed', label: `Use "${typed}"`, run: () => choose(acpAgentId ? acpModel(acpAgentId, typed) : typed) }] : []),
      ],
    };
  }
}
