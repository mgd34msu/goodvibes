/**
 * Shared deterministic provider & model ranking used by both WebUI and CLI/TUI
 * pickers so ordering is identical across surfaces:
 * Configured > Subscription > Pinned/Recent > Exact/Prefix Match > Newest > Alphabetical.
 */

export interface RankableProvider {
  readonly id: string;
  readonly displayName?: string | undefined;
  readonly configured?: boolean | undefined;
  readonly subscriptionProvider?: boolean | undefined;
}

export interface RankableModel {
  readonly id: string;
  readonly name?: string | undefined;
  readonly provider?: string | undefined;
  readonly configured?: boolean | undefined;
  readonly subscriptionProvider?: boolean | undefined;
  readonly pinned?: boolean | undefined;
  readonly recentRank?: number | undefined;
  /** When it came out (`YYYY-MM-DD`), as models.dev has it. */
  readonly releaseDate?: string | undefined;
}

export interface ModelRankOptions {
  readonly query?: string | undefined;
  readonly pinnedIds?: ReadonlySet<string> | undefined;
  readonly recentOrder?: readonly string[] | undefined;
}

/** `GPT-5`, `gpt_5` and `gpt 5` are the same words. */
const wordsOf = (text: string): string => text.toLowerCase().replace(/[\s._-]+/g, ' ').trim();

function queryMatchScore(needle: string, id: string, label: string): number {
  const typed = wordsOf(needle);
  if (!typed) return 0;
  const texts = [wordsOf(id), wordsOf(label)];
  if (texts.includes(typed)) return 40;
  if (texts.some((text) => text.startsWith(typed))) return 25;
  return texts.some((text) => text.includes(typed)) ? 10 : 0;
}

/** Whether what was typed means this model: a part of one of its names, or of its whole ID once there is a "/" in it. */
export function isModelMeant(typed: string, { id, provider, names }: { readonly id: string; readonly provider: string; readonly names: readonly string[] }): boolean {
  const words = wordsOf(typed);
  return typed.includes('/') ? wordsOf(`${provider}/${id}`).includes(words) : names.some((name) => wordsOf(name).includes(words));
}

/**
 * Deterministic provider comparator:
 * Configured (+100) > Subscription (+50) > Query match (+40/+25/+10) > Alphabetical.
 */
export function rankProviders<T extends RankableProvider>(
  providers: readonly T[],
  query = '',
): T[] {
  const needle = query.trim();
  const scoreOf = (p: T): number => {
    let score = 0;
    if (p.configured) score += 100;
    if (p.subscriptionProvider) score += 50;
    score += queryMatchScore(needle, p.id, p.displayName ?? p.id);
    return score;
  };
  return providers.map((provider) => ({ provider, score: scoreOf(provider) })).sort(({ provider: a, score: ofA }, { provider: b, score: ofB }) =>
    ofB - ofA || (a.displayName ?? a.id).localeCompare(b.displayName ?? b.id) || a.id.localeCompare(b.id)).map(({ provider }) => provider);
}

/**
 * Deterministic model comparator:
 * Configured (+1000) > Subscription (+500) > Pinned (+300) > Recent (+100..+200) >
 * Query exact/prefix/substring (+40/+25/+10) > Newest > Alphabetical.
 */
export function rankModels<T extends RankableModel>(
  models: readonly T[],
  options: ModelRankOptions = {},
): T[] {
  const needle = (options.query ?? '').trim();
  const pinnedIds = options.pinnedIds;
  const recentIndex = new Map<string, number>();
  if (options.recentOrder) {
    options.recentOrder.forEach((id, idx) => {
      if (!recentIndex.has(id)) recentIndex.set(id, idx);
    });
  }
  const scoreOf = (m: T): number => {
    let score = 0;
    if (m.configured) score += 1000;
    if (m.subscriptionProvider) score += 500;
    if (m.pinned || pinnedIds?.has(m.id)) score += 300;
    const recIdx = m.recentRank ?? recentIndex.get(m.id);
    if (recIdx !== undefined && recIdx >= 0) {
      score += Math.max(100, 200 - recIdx);
    }
    score += queryMatchScore(needle, m.id, m.name ?? m.id);
    return score;
  };
  return models.map((model) => ({ model, score: scoreOf(model) })).sort(({ model: a, score: ofA }, { model: b, score: ofB }) =>
    ofB - ofA
      || (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '')
      || (a.name ?? a.id).localeCompare(b.name ?? b.id)
      || a.id.localeCompare(b.id)).map(({ model }) => model);
}
