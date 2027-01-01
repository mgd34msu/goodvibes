/**
 * Which catalogs of plugins are shown: what the managed policy says goes first, then what this call names, then what the
 * user has saved. The service and the command line go by the same rules.
 */
import { parseMarketplaceIndex, type GovernedMarketplaceIndex } from './signed-catalog.ts';

export const TRUSTED_PUBLISHERS_SETTING = 'plugins.catalog.trustedPublisherFingerprints';
const REQUIRE_SIGNED_SETTING = 'plugins.catalog.requireSigned';

/** The highest number seen of each catalog, by the key of its publisher and its name. Every publisher chooses their names freely. */
type SeenCatalogs = Readonly<Record<string, number>>;

export interface CatalogRules {
  /** The `lockedSettings` of the managed policy. */
  readonly locked: Readonly<Record<string, unknown>> | undefined;
  readonly requireSigned?: boolean | undefined;
  /** What whoever asks for the catalog names. */
  readonly trustedPublishers?: readonly string[] | undefined;
  readonly minSequence?: number | undefined;
  /** What is saved in the setting. */
  readonly savedPublishers: unknown;
  /** What was kept of earlier catalogs, as it was given back then. */
  readonly seen: unknown;
  readonly nowMs?: number | undefined;
}

const textsIn = (value: unknown): readonly string[] =>
  (Array.isArray(value) ? value.flatMap((one) => (typeof one === 'string' && one.trim() ? [one.trim()] : [])) : []);

function trustedPublishers({ locked, trustedPublishers: named, savedPublishers }: CatalogRules): readonly string[] | undefined {
  if (locked && Object.hasOwn(locked, TRUSTED_PUBLISHERS_SETTING)) return textsIn(locked[TRUSTED_PUBLISHERS_SETTING]);
  if (named !== undefined) return named;
  const saved = textsIn(savedPublishers);
  return saved.length > 0 ? saved : undefined;
}

function seenIn(stored: unknown): SeenCatalogs {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
  return Object.fromEntries(Object.entries(stored).filter((entry): entry is [string, number] => Number.isInteger(entry[1]) && entry[1] >= 1));
}

/** An older catalog than this number is not the newest one. What says that it has a number isn't checked yet. */
function highestSeen(raw: unknown, seen: SeenCatalogs): number {
  if (!raw || typeof raw !== 'object') return 0;
  const { version, catalogId, publisherKeyFingerprint } = raw as Readonly<Record<string, unknown>>;
  if (typeof catalogId !== 'string') return 0;
  const name = catalogId.trim();
  if (version === 2) return typeof publisherKeyFingerprint === 'string' ? seen[`${publisherKeyFingerprint.trim().toLowerCase()}:${name}`] ?? 0 : 0;
  // A catalog that came with a signature before doesn't come without one. Up to 4.7.1 the number was kept under its name alone.
  return Object.keys(seen).some((key) => key === name || key.slice(key.indexOf(':') + 1) === name) ? 1 : 0;
}

/** Reads a catalog by these rules, or throws why it is refused. `seen` is to be kept for the next time, when it is there. */
export function catalogByRules(raw: unknown, rules: CatalogRules): { readonly index: GovernedMarketplaceIndex; readonly seen?: SeenCatalogs } {
  const seen = seenIn(rules.seen);
  const trusted = trustedPublishers(rules);
  const index = parseMarketplaceIndex(raw, {
    requireSigned: rules.locked?.[REQUIRE_SIGNED_SETTING] === true || rules.requireSigned === true,
    ...(trusted ? { trustedPublisherFingerprints: trusted } : {}),
    minSequence: Math.max(highestSeen(raw, seen), rules.minSequence ?? 0),
    ...(rules.nowMs !== undefined ? { nowMs: rules.nowMs } : {}),
  });
  if (index.version !== 2) return { index };
  const key = `${index.publisherKeyFingerprint}:${index.catalogId}`;
  return index.sequence > (seen[key] ?? 0) ? { index, seen: { ...seen, [key]: index.sequence } } : { index };
}
