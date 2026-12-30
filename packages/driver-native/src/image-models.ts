/** The models that make pictures, out of the models.dev list, and which of them a provider is asked for. */
import { MAKER_LINES, modelKey } from '@goodvibes/driver-core/price-list';

export interface ImageModel {
  /** The provider as GoodVibes names it. */
  readonly provider: string;
  /** As the provider names it. */
  readonly rawId: string;
  readonly releaseDate?: string | undefined;
  /** `alpha`, `beta` or `deprecated`. */
  readonly status?: string | undefined;
}

/** A newer one that the list has, but the provider doesn't know, leaves the next one to be asked. */
const ASKED_OF_EACH = 2;

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

/** Those of a saved list; `undefined` when it has none of these. */
export function savedImageModels(saved: unknown): ImageModel[] | undefined {
  if (!Array.isArray(saved)) return undefined;
  return saved.flatMap((entry: { readonly [K in keyof ImageModel]?: unknown } | null) => {
    const [provider, rawId, releaseDate, status] = [text(entry?.provider), text(entry?.rawId), text(entry?.releaseDate), text(entry?.status)];
    return provider && rawId ? [{ provider, rawId, ...(releaseDate ? { releaseDate } : {}), ...(status ? { status } : {}) }] : [];
  });
}

/** What the maker of a model offers of it, where the list only has it at another provider. */
function madeHere(all: readonly ImageModel[], provider: string, own: readonly ImageModel[]): ImageModel[] {
  const lines = MAKER_LINES.flatMap(([line, makers]) => (makers.includes(provider) ? [line] : []));
  const known = new Set(own.map(({ rawId }) => modelKey(rawId)));
  return all.flatMap((model) => {
    const key = modelKey(model.rawId);
    if (known.has(key) || !lines.some((line) => line.test(key))) return [];
    known.add(key);
    return [{ ...model, provider, rawId: model.rawId.replace(/^.*\//u, '') }];
  });
}

/** The models a provider is asked for pictures with, the best first: the newest that is neither a trial nor on its way out. */
export function imageModelsOf(all: readonly ImageModel[], provider: string): string[] {
  // The sign-in with ChatGPT has the models of OpenAI, but only those that OpenAI's own list has are sure to be there.
  const isSignIn = provider === 'openai-codex';
  const own = all.filter((model) => model.provider === (isSignIn ? 'openai' : provider));
  const offered = isSignIn ? own : [...own, ...madeHere(all, provider, own)];
  return offered
    .toSorted((a, b) => Number(a.status !== undefined) - Number(b.status !== undefined)
      || (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '') || a.rawId.length - b.rawId.length || a.rawId.localeCompare(b.rawId))
    .slice(0, ASKED_OF_EACH)
    .map(({ rawId }) => rawId);
}
