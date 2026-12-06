import { judgeSome } from '../runtime/judge.js';
import { mapLimit } from '@goodvibes/judgment';
import { assertJudgmentInput, JudgmentInputError } from '../gate/judgment-input.js';
import { ENTITY_ALIAS_SLOTS, entityAlias } from './batteries/entity-alias.js';
import { splitKnowledgePassages } from './passages.js';
import { KnowledgeIngestStoppedError, type KnowledgeIngestStopReason } from './ingest-stopped.js';

/** Names nominated per entity; one request reads them all. */
export const MAX_ENTITY_ALIAS_CANDIDATES = ENTITY_ALIAS_SLOTS.length;
/** Passages that mention the entity, sent with its one request. */
export const MAX_ENTITY_ALIAS_EVIDENCE_BYTES = 2_048;
/** A nominated name longer than this is a phrase, not a name. */
export const MAX_ENTITY_ALIAS_NAME_CHARS = 64;
const PASSAGE_CHARS = 600;
/** Entities read at once, as the neighbouring knowledge readers do. */
const ENTITY_ALIAS_CONCURRENCY = 4;
const SITE = 'knowledge.ingest.entity-alias';

interface EntityIdentity {
  readonly kind: string;
  readonly title: string;
}
interface AliasEvidence {
  readonly title: string;
  readonly summary: string;
  readonly extractionSummary: string;
  readonly excerpt?: string | undefined;
  readonly sections: readonly string[];
}

/** The caller stopped wanting the aliases (aborted or its source moved); nothing is kept. */
export class KnowledgeEntityAliasHoldError extends KnowledgeIngestStoppedError {
  constructor(reason: KnowledgeIngestStopReason = 'changed', detail?: string, options?: { readonly cause?: unknown }) {
    super(reason, detail, options);
    this.name = 'KnowledgeEntityAliasHoldError';
  }
}

function escape(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

const ALIAS_WORDS = String.raw`(?:also\s+)?(?:called|known\s+as|named|nicknamed|abbreviated(?:\s+as)?|short\s+for|stands\s+for|or\s+simply)|aka|a\.k\.a\.`;

const ALIAS_EDGE_CHAR = /[\s"'“”‘’`]/u;

function clean(raw: string): string {
  let start = 0;
  let end = raw.length;
  while (start < end && ALIAS_EDGE_CHAR.test(raw[start]!)) start += 1;
  while (end > start && ALIAS_EDGE_CHAR.test(raw[end - 1]!)) end -= 1;
  const words = raw.slice(start, end).replace(/\s+/g, ' ').split(' ');
  return words.slice(0, 4).join(' ');
}

/**
 * Names a passage states for the entity: `Title (X)`, `X (Title)`, `Title, also
 * called X`, `X, known as Title`, and the title's initials where they occur as a
 * word. Every candidate is a literal span of the evidence.
 */
function nominate(title: string, evidence: string): string[] {
  const t = escape(title);
  const found: string[] = [];
  const patterns = [
    new RegExp(`${t}\\s*\\(\\s*([^()\\n]{1,${MAX_ENTITY_ALIAS_NAME_CHARS}}?)\\s*\\)`, 'giu'),
    new RegExp(`([\\p{L}\\p{N}][\\p{L}\\p{N}\\p{M}._'’-]{0,${MAX_ENTITY_ALIAS_NAME_CHARS + 16}})\\s*\\(\\s*${t}\\s*\\)`, 'giu'),
    new RegExp(`${t}[,]?\\s+(?:is\\s+)?(?:${ALIAS_WORDS})\\s+["“'‘]?([^"”'’,.;:()\\n]{1,${MAX_ENTITY_ALIAS_NAME_CHARS}})`, 'giu'),
    new RegExp(`["“'‘]?([^"”'’,.;:()\\n]{1,${MAX_ENTITY_ALIAS_NAME_CHARS}}?)["”'’]?[,]?\\s+(?:is\\s+)?(?:${ALIAS_WORDS})\\s+${t}\\b`, 'giu'),
  ];
  for (const pattern of patterns) for (const match of evidence.matchAll(pattern)) if (match[1]) found.push(clean(match[1]));
  const words = title.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    const initials = words.map((word) => word[0]!.toUpperCase()).join('');
    if (new RegExp(`(?<![\\p{L}\\p{N}])${escape(initials)}(?![\\p{L}\\p{N}])`, 'u').test(evidence)) found.push(initials);
  }
  const seen = new Set([title.toLowerCase()]);
  const out: string[] = [];
  for (const candidate of found) {
    const key = candidate.toLowerCase();
    if (!candidate || candidate.length > MAX_ENTITY_ALIAS_NAME_CHARS || seen.has(key) || !evidence.includes(candidate)) continue;
    seen.add(key);
    out.push(candidate);
    if (out.length === MAX_ENTITY_ALIAS_CANDIDATES) break;
  }
  return out;
}

/**
 * Aliases for each structured entity a source names. Code nominates candidate
 * names from the passages that mention the entity; an entity with none makes
 * no request; otherwise one request reads all of its candidates, and each
 * confident yes that is a literal span of the passages is kept. An entity whose
 * reading does not settle (unsure, deadline, no decision model) keeps no
 * inferred alias, as does one whose passages hold protected text; the other
 * entities keep theirs and the ingest goes on. At most four are read at once.
 */
export async function readKnowledgeEntityAliases(
  entities: readonly EntityIdentity[],
  input: AliasEvidence,
  signal?: AbortSignal,
  retainGuard?: (assertCurrent: () => void) => void,
  ownerCurrent?: () => void,
): Promise<readonly (readonly string[])[]> {
  const current = () => {
    if (signal?.aborted) throw new KnowledgeEntityAliasHoldError('cancelled');
    // The host's own extraction hold keeps its kind; any other owner failure is this hold, without its detail.
    try { ownerCurrent?.(); } catch (error) { if (error instanceof KnowledgeIngestStoppedError) throw error; throw new KnowledgeEntityAliasHoldError('changed', undefined, { cause: error }); }
  };
  current();
  if (entities.length === 0) return [];
  retainGuard?.(current);
  const passages = splitKnowledgePassages([[input.title, input.summary, input.extractionSummary, input.excerpt, ...input.sections]], PASSAGE_CHARS);
  const encoder = new TextEncoder();
  const requests = entities.map(({ kind, title }) => {
    const lower = title.toLowerCase();
    const chosen: string[] = [];
    let bytes = 0;
    for (const passage of passages) {
      if (!passage.text.toLowerCase().includes(lower)) continue;
      const size = encoder.encode(passage.text).byteLength;
      if (bytes + size > MAX_ENTITY_ALIAS_EVIDENCE_BYTES) continue;
      bytes += size;
      chosen.push(passage.text);
    }
    const evidence = chosen.join('\n');
    return { entity: { kind, title }, evidence, candidates: evidence ? nominate(title, evidence) : [] };
  });
  const aliases = await mapLimit(requests, ENTITY_ALIAS_CONCURRENCY, async (request) => {
    const { entity, evidence, candidates } = request;
    current();
    if (!candidates.length) return [] as readonly string[];
    // Only the passages and names that leave are scanned. An entity whose
    // passages hold protected text sends nothing and keeps no inferred alias.
    try { assertJudgmentInput(request); } catch (error) {
      if (error instanceof JudgmentInputError) return [] as readonly string[];
      throw error;
    }
    const slots = ENTITY_ALIAS_SLOTS.slice(0, candidates.length);
    const outcome = await judgeSome({
      site: SITE, battery: entityAlias, only: slots,
      state: { entity, candidates, evidence },
      ...(signal ? { signal } : {}),
      settle: (readings) => slots.flatMap((slot, index) => {
        const reading = readings[slot];
        const candidate = candidates[index]!;
        return reading?.outcome === 'act' && reading.verdict === 'yes' && evidence.includes(candidate) ? [candidate] : [];
      }),
      fallback: () => [],
      describe: (kept) => kept.length ? `aliases: ${kept.length} of ${candidates.length}` : 'no alias',
    });
    return outcome.value;
  }).catch((error: unknown) => {
    // Only the caller's abort rejects `judge`; report it as this hold.
    if (signal?.aborted) throw new KnowledgeEntityAliasHoldError('cancelled');
    throw error;
  });
  current();
  return aliases;
}
