import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import {
  DriverIdSchema,
  findOption,
  LARGE_CONTEXT,
  ModelOptionSchema,
  thinkingOption,
  type DriverId,
  type ModelOption,
  type ProgramModel,
} from '@goodvibes/contracts';

/** What a program answers when it is asked for its models. */
export interface DriverModelList {
  readonly models: readonly ProgramModel[];
  /** What can be set while the program's own default model runs. */
  readonly options?: readonly ModelOption[] | undefined;
  /** The account the list is for, when the program names it. */
  readonly account?: string | undefined;
}

/** The program needs a sign-in before it can say which models it has. */
export class ProgramSignInNeededError extends Error {
  override readonly name = 'ProgramSignInNeededError';
}

const listed = new Map<DriverId, Set<string>>();

/** A program always takes what it listed itself. */
export function noteListedModels(driverId: DriverId, models: readonly ProgramModel[]): void {
  const ids = listed.get(driverId) ?? new Set<string>();
  for (const { id } of models) ids.add(id);
  listed.set(driverId, ids);
}

/** Whether the program itself listed this id, so that it goes back to it unchanged. */
export function isListedModel(driverId: DriverId, model: string): boolean {
  const ids = listed.get(driverId);
  return ids !== undefined && (ids.has(model) || ids.has(model.replace(LARGE_CONTEXT, '')));
}

/** Options as a session reports them; what the user set there is left out, so an earlier value of the program's own stays. */
function mergeOptions(known: readonly ModelOption[] | undefined, reported: readonly ModelOption[] | undefined): readonly ModelOption[] | undefined {
  return reported?.map((option): ModelOption => {
    const earlier = findOption(known, option.id);
    if (option.current !== undefined || earlier?.current === undefined) return option;
    if (option.kind === 'switch') return earlier.kind === 'switch' ? { ...option, current: earlier.current } : option;
    return earlier.kind === 'choice' && option.choices.some(({ id }) => id === earlier.current)
      ? { ...option, current: earlier.current }
      : option;
  });
}

/**
 * The list a running session reports, over the one known before. A session names the options of the
 * model it runs on; the others keep theirs.
 */
export function mergeSessionModels(known: readonly ProgramModel[], reported: readonly ProgramModel[]): readonly ProgramModel[] {
  const before = new Map(known.map((m) => [m.id, m]));
  return reported.map((model) => {
    const earlier = before.get(model.id)?.options;
    return { ...model, options: mergeOptions(earlier, model.options) ?? earlier };
  });
}

/** The same for the whole list with what can be set for the program's own default model. */
export function mergeSessionList(known: DriverModelList | undefined, reported: DriverModelList): DriverModelList {
  return {
    models: mergeSessionModels(known?.models ?? [], reported.models),
    options: mergeOptions(known?.options, reported.options) ?? known?.options,
    account: known?.account,
  };
}

export interface SavedModelList extends DriverModelList {
  readonly driverId: DriverId;
  readonly checkedAt: number;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** Stored options, without whatever in them is none; undefined when none were stored. */
export function readStoredOptions(raw: unknown): readonly ModelOption[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.flatMap((entry): ModelOption[] => {
    const option = ModelOptionSchema.safeParse(entry);
    return option.success ? [option.data] : [];
  });
}

/** A list stored before there were options names only the thinking levels. */
function optionsFromLevels(model: Record<string, unknown>): readonly ModelOption[] | undefined {
  const levels = model['effortLevels'];
  if (!Array.isArray(levels)) return undefined;
  const text = (key: string): string | undefined => (typeof model[key] === 'string' ? model[key] : undefined);
  return thinkingOption(levels.filter((level) => typeof level === 'string'), {
    default: text('defaultEffort'),
    cap: text('effortCap'),
  });
}

/** A stored list, without whatever in it is no model. */
export function readStoredModels(raw: unknown): readonly ProgramModel[] {
  return (Array.isArray(raw) ? raw : []).flatMap((entry): ProgramModel[] => {
    const r = asRecord(entry);
    if (typeof r?.['id'] !== 'string' || !r['id']) return [];
    const text = (key: string): string | undefined => (typeof r[key] === 'string' ? r[key] : undefined);
    return [{
      id: r['id'],
      displayName: text('displayName') ?? r['id'],
      providerId: text('providerId'),
      providerName: text('providerName'),
      options: readStoredOptions(r['options']) ?? optionsFromLevels(r),
    }];
  });
}

/** The last list of each program and account, kept so that a picker has it at once. */
export class SavedModelLists {
  private readonly lists = new Map<string, SavedModelList>();

  constructor(private readonly file?: string | undefined) {
    if (!file) return;
    let stored: Record<string, unknown> | null;
    try {
      stored = asRecord(JSON.parse(readFileSync(file, 'utf8')));
    } catch {
      return;
    }
    for (const [key, raw] of Object.entries(stored ?? {})) {
      const r = asRecord(raw);
      const driverId = DriverIdSchema.safeParse(r?.['driverId']);
      const models = readStoredModels(r?.['models']);
      const options = readStoredOptions(r?.['options']);
      if (!driverId.success || (models.length === 0 && !options?.length) || typeof r?.['checkedAt'] !== 'number') continue;
      this.lists.set(key, {
        driverId: driverId.data,
        models,
        options,
        checkedAt: r['checkedAt'],
        account: typeof r['account'] === 'string' ? r['account'] : undefined,
      });
      noteListedModels(driverId.data, models);
    }
  }

  get(key: string): SavedModelList | undefined {
    return this.lists.get(key);
  }

  set(key: string, list: SavedModelList): void {
    this.lists.set(key, list);
    noteListedModels(list.driverId, list.models);
    this.write();
  }

  delete(key: string): void {
    if (this.lists.delete(key)) this.write();
  }

  private write(): void {
    if (!this.file) return;
    const next = `${this.file}.next`;
    try {
      writeFileSync(next, `${JSON.stringify(Object.fromEntries(this.lists))}\n`, { mode: 0o600 });
      renameSync(next, this.file);
    } catch (err) {
      console.warn(`[goodvibes] Could not save the programs' model lists: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
