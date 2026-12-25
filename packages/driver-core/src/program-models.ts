import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { DriverIdSchema, type DriverId, type ProgramModel } from '@goodvibes/contracts';

/** What a program answers when it is asked for its models. */
export interface DriverModelList {
  readonly models: readonly ProgramModel[];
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
  return listed.get(driverId)?.has(model) === true;
}

/**
 * The list a running session reports, over the one known before. A session names the thinking levels
 * of the model it runs on, or that it has none; the others keep theirs.
 */
export function mergeSessionModels(known: readonly ProgramModel[], reported: readonly ProgramModel[]): readonly ProgramModel[] {
  const before = new Map(known.map((m) => [m.id, m]));
  return reported.map((model) => {
    const earlier = before.get(model.id);
    const levels = model.effortLevels ?? earlier?.effortLevels ?? [];
    const defaultEffort = model.defaultEffort ?? earlier?.defaultEffort;
    return {
      ...model,
      effortLevels: levels.length > 0 ? levels : undefined,
      defaultEffort: defaultEffort && levels.includes(defaultEffort) ? defaultEffort : undefined,
    };
  });
}

export interface SavedModelList extends DriverModelList {
  readonly driverId: DriverId;
  readonly checkedAt: number;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** A stored list, without whatever in it is no model. */
export function readStoredModels(raw: unknown): readonly ProgramModel[] {
  return (Array.isArray(raw) ? raw : []).flatMap((entry): ProgramModel[] => {
    const r = asRecord(entry);
    if (typeof r?.['id'] !== 'string' || !r['id']) return [];
    const text = (key: string): string | undefined => (typeof r[key] === 'string' ? r[key] : undefined);
    const levels = Array.isArray(r['effortLevels'])
      ? r['effortLevels'].filter((l): l is string => typeof l === 'string')
      : undefined;
    return [{
      id: r['id'],
      displayName: text('displayName') ?? r['id'],
      answersAs: text('answersAs'),
      providerId: text('providerId'),
      providerName: text('providerName'),
      effortLevels: levels,
      defaultEffort: text('defaultEffort'),
      effortCap: text('effortCap'),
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
      if (!driverId.success || models.length === 0 || typeof r?.['checkedAt'] !== 'number') continue;
      this.lists.set(key, {
        driverId: driverId.data,
        models,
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
