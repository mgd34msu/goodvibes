import { MAKER_LINES, modelKey } from '@goodvibes/driver-core/price-list';

/** What the models.dev list says of a model that a provider offers. */
export interface OfferedModel {
  /** As the provider names it. */
  readonly id: string;
  readonly family?: string | undefined;
  readonly releaseDate?: string | undefined;
  /** `alpha`, `beta` or `deprecated`. */
  readonly status?: string | undefined;
  readonly outputPerMTok?: number | undefined;
  readonly capabilities?: { readonly toolCalling?: boolean | undefined; readonly reasoning?: boolean | undefined } | undefined;
}

interface NamedModel extends OfferedModel {
  readonly name: string;
}

const OFFERED_FIRST = 3;

/** Those that fulfill it, or all when none does. */
function preferring<T>(all: readonly T[], fulfills: (one: T) => boolean): readonly T[] {
  const found = all.filter(fulfills);
  return found.length > 0 ? found : all;
}

/**
 * The models a provider makes itself; of a provider that offers the models of others, those of the first maker of whom
 * it has several.
 */
function mainLine(all: readonly NamedModel[], isProvider: (maker: string) => boolean): readonly NamedModel[] {
  const own = MAKER_LINES.filter(([, makers]) => makers.some(isProvider));
  if (own.length > 0) return preferring(all, ({ name }) => own.some(([line]) => line.test(name)));
  return MAKER_LINES.map(([line]) => all.filter(({ name }) => line.test(name))).find(({ length }) => length > 1) ?? all;
}

/** A special edition of another model, such as `…-highspeed` or `…:free`. */
const isEditionOf = (model: NamedModel, other: NamedModel): boolean =>
  (model.family ?? '').startsWith(other.family ?? '') && model.name.startsWith(other.name) && /^[-:][a-z]/u.test(model.name.slice(other.name.length));

/**
 * The models to offer first: the newest of the provider's main line that take tools and think, without those that cost
 * more than twice as much as the middle one. `isProvider` tells whether a name of the models.dev list is that provider's.
 */
export function suggestModels(offered: readonly OfferedModel[], isProvider: (maker: string) => boolean): string[] {
  const settled = preferring(offered, ({ status }) => status === undefined);
  const withTools = preferring(settled, ({ capabilities }) => capabilities?.toolCalling === true);
  const thinking = preferring(withTools, ({ capabilities }) => capabilities?.reasoning === true);
  const line = mainLine(thinking.map((model) => ({ ...model, name: modelKey(model.id) })), isProvider);
  const plain = preferring(line, (model) => !line.some((other) => isEditionOf(model, other)));
  const costs = plain.flatMap(({ outputPerMTok }) => (outputPerMTok ? [outputPerMTok] : [])).sort((a, b) => a - b);
  const middle = costs[Math.floor(costs.length / 2)] ?? Number.POSITIVE_INFINITY;
  return preferring(plain, ({ outputPerMTok }) => outputPerMTok !== undefined && outputPerMTok <= 2 * middle)
    .toSorted((a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '')
      || (b.outputPerMTok ?? 0) - (a.outputPerMTok ?? 0) || a.id.length - b.id.length || a.id.localeCompare(b.id))
    .slice(0, OFFERED_FIRST)
    .map(({ id }) => id);
}
