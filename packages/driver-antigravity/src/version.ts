/** Major, minor and patch number of an `agy`. */
export type AntigravityVersion = readonly [major: number, minor: number, patch: number];

/** The first version whose `agy acp` serves programs that are not on Google's list of editors. */
export const MIN_ANTIGRAVITY_ACP_VERSION: AntigravityVersion = [1, 5, 1];

/** The version in `1.5.30`, `v1.5.30` or `agy_acp_server_1.5.30`, also with words around it. */
export function parseAntigravityVersion(raw: unknown): AntigravityVersion | undefined {
  if (typeof raw !== 'string') return undefined;
  const found = /(?<![\d.])(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?![\d.]*\d)/.exec(raw);
  return found ? [Number(found[1]), Number(found[2]), Number(found[3])] : undefined;
}

/** False for a version nobody knows. */
export function isAntigravityAtLeast(version: AntigravityVersion | undefined, least: AntigravityVersion): boolean {
  if (!version) return false;
  const differs = version.findIndex((part, place) => part !== least[place]);
  return differs < 0 || version[differs]! > least[differs]!;
}
