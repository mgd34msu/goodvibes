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

function queryMatchScore(needle: string, id: string, label: string): number {
  if (!needle) return 0;
  const q = needle.toLowerCase();
  const idLower = id.toLowerCase();
  const labelLower = label.toLowerCase();
  if (idLower === q || labelLower === q) return 40;
  if (idLower.startsWith(q) || labelLower.startsWith(q)) return 25;
  if (idLower.includes(q) || labelLower.includes(q)) return 10;
  return 0;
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
  return [...providers].sort((a, b) => {
    const diff = scoreOf(b) - scoreOf(a);
    if (diff !== 0) return diff;
    return (a.displayName ?? a.id).localeCompare(b.displayName ?? b.id) || a.id.localeCompare(b.id);
  });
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
  return [...models].sort((a, b) => {
    const diff = scoreOf(b) - scoreOf(a);
    if (diff !== 0) return diff;
    return (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '')
      || (a.name ?? a.id).localeCompare(b.name ?? b.id)
      || a.id.localeCompare(b.id);
  });
}
