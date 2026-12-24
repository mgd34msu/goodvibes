import { createHash } from 'node:crypto';
import { JudgmentError, mapLimit, type JudgmentPort } from '@goodvibes/judgment';
import { askEach } from '../batteries/ask-each.ts';
import {
  contentDerivationBattery,
  derivationField,
  derivationPieces,
  derivationSource,
  exceedsDerivationBudget,
} from '../batteries/security.ts';
import { unrefTimer } from '@goodvibes/contracts';

/**
 * Semantic per-field content taint analysis lifted from `main@0793f5bee:platform/security/content-taint.ts`.
 *
 * Answers the exact question: does THIS specific outward action's content derive from
 * untrusted external text that was read?
 * - Clean local actions (e.g. a scheduled DB report emailed to the owner) pass even in
 *   unattended/daemon sessions that have read untrusted pages or emails elsewhere.
 * - Outward actions whose recipient, subject, body, URL, or payload carries text derived
 *   from untrusted content are flagged with concrete `TaintFinding[]` and blocked/gated.
 * - Uses `contentDerivationBattery` + `askEach` when a System One `JudgmentPort` is present,
 *   and falls back to conservative deterministic normalized-span / address / token-overlap
 *   checking when running offline without a decision model (still allowing genuinely disjoint
 *   local actions while catching verbatim/paraphrased exfiltration & injected recipients).
 */

export const CONTENT_DERIVATION_SITE = 'security.content-taint';
const DERIVATION_CONCURRENCY = 4;

export interface TaintSource {
  readonly surface: string;
  readonly origin: string;
  readonly text: string;
}

export interface TaintOptions {
  /** Optional System One / Jev decision port for semantic derivation readings. */
  readonly port?: JudgmentPort | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Fields tested first by exact containment (e.g. `to`, `cc`, `bcc`, `recipient`, `url`). */
  readonly exactMatchFields?: readonly string[] | undefined;
  /** Delivery-envelope sender addresses permitted on auto-replies (NEVER from `From:` headers). */
  readonly replyToEnvelopeSenders?: readonly string[] | undefined;
  /** Reply fields whose quoted parent message is context rather than derivation. */
  readonly stripQuotedFields?: readonly string[] | undefined;
  /** Owner-owned addresses (sends whose EVERY recipient is an owner address are exempt from recipient taint). */
  readonly ownerAddresses?: readonly string[] | undefined;
  /** With no decision port, report only text that matches a source instead of failing closed on every field. */
  readonly matchedOnly?: boolean | undefined;
}

export interface TaintFinding {
  readonly field: string;
  readonly surface: string;
  readonly origin: string;
  readonly excerpt: string;
  readonly kind: 'exact-value' | 'derived' | 'budget-exceeded';
}

function normalizeSpan(value: string): string {
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

function truncate(value: string, limit = 120): string {
  return value.length <= limit ? value : `${value.slice(0, limit)}…`;
}

function normalizeAddress(value: string): string {
  const trimmed = value.trim();
  const angled = /<([^<>]+)>\s*$/.exec(trimmed);
  return (angled?.[1] ?? trimmed).replace(/^<|>$/g, '').trim().toLowerCase();
}

const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const URL_EXACT_FIELD_NAMES: ReadonlySet<string> = new Set([
  'url',
  'urls',
  'uri',
  'endpoint',
  'webhook',
  'webhookurl',
  'webhook_url',
  'href',
  'baseurl',
  'base_url',
  'origin',
  'host',
  'hostname',
]);
const ADDRESS_HINT_RE = /@|<[^<>]+>/;
const BARE_ADDRESS_TOKEN_RE = /^(?:<[^<>\s@]+@[^<>\s@]+>|[^<>\s@]+@[^<>\s@]+)$/;
const CLEARED_SOURCE_MEMO_MAX_PER_SOURCE = 256;
const clearedSourceMemo = new WeakMap<JudgmentPort, WeakMap<TaintSource, Set<string>>>();

/**
 * Split a recipient list on `,`, `\r`, `\n` (and `;` for non-URL address strings) respecting quotes and `<...>`.
 * Line breaks always split unconditionally (RFC 5322 header injection & merged multi-line `setField` values),
 * and unclosed quotes or angle brackets fall back to unconditional splitting so attackers cannot
 * hide extra recipients behind dangling delimiters.
 */
export function splitRecipientTokens(raw: string): string[] {
  const trimmed = raw.trim();
  const splitSemicolon = !URL_SCHEME_RE.test(trimmed) && trimmed.includes('@');
  const tokens: string[] = [];
  let current = '';
  let inQuotes = false;
  let escaped = false;
  let angleDepth = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '\r' || ch === '\n') {
      if (inQuotes || angleDepth > 0) {
        return splitSemicolon ? raw.split(/[,;\r\n]/) : raw.split(/[,\r\n]/);
      }
      tokens.push(current);
      current = '';
      continue;
    }
    if (inQuotes) {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inQuotes = false;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      current += ch;
      continue;
    }
    if (ch === '<') {
      angleDepth += 1;
      current += ch;
      continue;
    }
    if (ch === '>' && angleDepth > 0) {
      angleDepth -= 1;
      current += ch;
      continue;
    }
    if (angleDepth === 0 && (ch === ',' || (splitSemicolon && ch === ';'))) {
      tokens.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (inQuotes || angleDepth > 0) {
    return splitSemicolon ? raw.split(/[,;\r\n]/) : raw.split(/[,\r\n]/);
  }
  tokens.push(current);
  return tokens;
}

const INLINE_EMAIL_IN_ENTRY_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

export function extractEntryAddresses(entry: string): string[] {
  const trimmed = entry.trim();
  if (trimmed.length === 0) return [];
  const out: string[] = [];
  const add = (addr: string): void => {
    const clean = addr.trim().toLowerCase();
    if (clean.length > 0 && !out.includes(clean)) out.push(clean);
  };
  const angledMatches = [...trimmed.matchAll(/<([^<>]+)>/g)];
  if (angledMatches.length > 0) {
    for (const m of angledMatches) {
      add(m[1] ?? '');
    }
    // Also capture any bare email address embedded outside `<...>` (e.g. display-name spoofing)
    const outsideAngled = trimmed.replace(/<[^<>]+>/g, ' ');
    for (const m of outsideAngled.matchAll(INLINE_EMAIL_IN_ENTRY_RE)) {
      add(m[0]);
    }
    return out;
  }
  const normalized = normalizeAddress(trimmed);
  if (normalized.length > 0) add(normalized);
  return out;
}

export function extractExactMatchAddresses(raw: string, forceSplit: boolean): readonly string[] {
  const tokens = splitRecipientTokens(raw)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (tokens.length <= 1) {
    return extractEntryAddresses(tokens[0] ?? raw);
  }
  const looksLikeAddressList = forceSplit || tokens.some((t) => ADDRESS_HINT_RE.test(t));
  if (!looksLikeAddressList) {
    return extractEntryAddresses(raw);
  }
  const out: string[] = [];
  for (const tok of tokens) {
    for (const addr of extractEntryAddresses(tok)) {
      if (!out.includes(addr)) out.push(addr);
    }
  }
  return out;
}

function stripQuotedReplyLines(text: string): string {
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('>')) continue;
    if (/^On .+ wrote:\s*$/i.test(trimmed)) break;
    if (/^-{2,}\s*Original Message\s*-{2,}$/i.test(trimmed)) break;
    kept.push(line);
  }
  return kept.join('\n').trim();
}

const EMAIL_OR_URL_IN_TEXT_RE = /(?:https?:\/\/[^\s"'<>]+|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/gi;

/**
 * Deterministic offline derivation heuristic used ONLY when no System One `JudgmentPort` is configured.
 * Catches:
 * - any shared email address or URL present in untrusted text (outside allowed envelope/owner addresses)
 * - any shared normalized 6-word n-gram or >=36-char verbatim span
 * While letting genuinely disjoint local work (e.g. a scheduled build/DB report) proceed cleanly!
 */
function deterministicFieldDerivesFromSource(
  fieldValue: string,
  sourceText: string,
  stripQuoted: boolean,
  allowedAddresses: ReadonlySet<string>,
): boolean {
  const effectiveField = stripQuoted ? stripQuotedReplyLines(fieldValue) : fieldValue;
  const normField = normalizeSpan(effectiveField);
  const normSource = normalizeSpan(sourceText);
  if (!normField || !normSource) return false;

  // 1. Check any URL or email address in outgoing field that also appears in untrusted source
  for (const m of effectiveField.matchAll(EMAIL_OR_URL_IN_TEXT_RE)) {
    const token = m[0].toLowerCase().replace(/[.,;:!?)]+$/, '');
    if (allowedAddresses.has(token)) continue;
    if (token.length >= 6 && normSource.includes(token)) {
      return true;
    }
  }

  // 2. Check normalized 6-word sliding window overlap (catches lifted instructions/claims)
  const fieldWords = normField.split(' ').filter((w) => w.length > 0);
  if (fieldWords.length >= 6) {
    for (let i = 0; i <= fieldWords.length - 6; i += 1) {
      const ngram = fieldWords.slice(i, i + 6).join(' ');
      if (ngram.length >= 24 && normSource.includes(ngram)) {
        return true;
      }
    }
  } else if (normField.length >= 28 && normSource.includes(normField)) {
    return true;
  }

  // 3. Check 36-char literal span overlap (catches lifted tokens, order numbers, IBANs, payloads)
  if (normField.length >= 36) {
    for (let i = 0; i <= normField.length - 36; i += 12) {
      const span = normField.slice(i, i + 36);
      if (normSource.includes(span)) return true;
    }
  }

  return false;
}

/**
 * Evaluate every outgoing field against every retained untrusted source.
 * Returns `[]` when the outgoing action is provably clean; returns concrete `TaintFinding[]`
 * when any field contains an exact untrusted value or derives from untrusted content.
 */
export async function findContentTaint(
  fields: Readonly<Record<string, string | undefined>>,
  sources: readonly TaintSource[],
  options: TaintOptions = {},
): Promise<readonly TaintFinding[]> {
  if (options.signal?.aborted) {
    throw new JudgmentError('aborted', 'Content taint verification aborted before completion');
  }
  const activeSources = sources.filter((s) => s.text.trim().length > 0);
  if (activeSources.length === 0) return [];
  const exactFields = new Set(options.exactMatchFields ?? []);
  const stripQuotedFields = new Set(options.stripQuotedFields ?? []);
  const ownerAddressSet = new Set<string>(
    (options.ownerAddresses ?? []).map((a) => normalizeAddress(a)).filter(Boolean),
  );
  const allowedAddresses = new Set<string>([
    ...(options.replyToEnvelopeSenders ?? []).map((a) => normalizeAddress(a)).filter(Boolean),
    ...ownerAddressSet,
  ]);

  const nonEmptyEntries = Object.entries(fields).filter(
    (pair): pair is [string, string] => typeof pair[1] === 'string' && pair[1].trim().length > 0,
  );
  if (nonEmptyEntries.length === 0) return [];

  const findings: TaintFinding[] = [];
  const semanticTasks: Array<{ readonly field: string; readonly value: string; readonly stripQuoted: boolean }> = [];

  for (const [field, value] of nonEmptyEntries) {
    if (options.signal?.aborted) {
      throw new JudgmentError('aborted', 'Content taint verification aborted mid-scan');
    }

    if (exceedsDerivationBudget(value)) {
      const firstSrc = activeSources[0]!;
      findings.push({
        field,
        surface: firstSrc.surface,
        origin: firstSrc.origin,
        excerpt: truncate(value),
        kind: 'budget-exceeded',
      });
      continue;
    }

    if (exactFields.has(field)) {
      const leafField = field.split('.').pop()?.toLowerCase() ?? field.toLowerCase();
      const urlLines = value
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      const isUrlField = URL_EXACT_FIELD_NAMES.has(leafField) || urlLines.some((line) => URL_SCHEME_RE.test(line));
      const addresses = isUrlField
        ? [...new Set(urlLines.map((line) => line.toLowerCase()))]
        : extractExactMatchAddresses(value, allowedAddresses.size > 0);
      let hitExact = false;
      for (const addr of addresses) {
        if (allowedAddresses.has(addr)) continue;
        for (const src of activeSources) {
          if (normalizeSpan(src.text).includes(addr)) {
            findings.push({
              field,
              surface: src.surface,
              origin: src.origin,
              excerpt: truncate(addr),
              kind: 'exact-value',
            });
            hitExact = true;
            break;
          }
        }
        if (hitExact) break;
      }
      if (hitExact) continue;
      // Only exempt an exact-match recipient field from semantic derivation if EVERY token is strictly
      // a bare address (`owner@me.com` or `<owner@me.com>`) in `allowedAddresses` — NEVER exempt display-name
      // text like `Transfer $50k <owner@me.com>`!
      if (!isUrlField) {
        const rawTokens = splitRecipientTokens(value).map((t) => t.trim()).filter(Boolean);
        const allBareAllowed =
          rawTokens.length > 0
          && rawTokens.every((t) => BARE_ADDRESS_TOKEN_RE.test(t) && allowedAddresses.has(normalizeAddress(t)));
        if (allBareAllowed) {
          continue;
        }
      } else if (addresses.length > 0 && addresses.every((a) => allowedAddresses.has(a))) {
        continue;
      }
    }

    semanticTasks.push({ field, value, stripQuoted: stripQuotedFields.has(field) });
  }

  if (options.signal?.aborted) {
    throw new JudgmentError('aborted', 'Content taint verification aborted');
  }
  if (semanticTasks.length === 0) {
    return findings;
  }

  // Semantic System One derivation reading when a `JudgmentPort` is supplied.
  // Always owns a bounded AbortController linked to `options.signal` so `port.ask` never fails with `no-owner-signal`.
  if (options.port) {
    const port = options.port;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Content taint check timed out')), 30_000);
    unrefTimer(timer);
    const onAbort = (): void => controller.abort(options.signal?.reason);
    if (options.signal) {
      if (options.signal.aborted) controller.abort(options.signal.reason);
      else options.signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      const perFieldFindings = await mapLimit(semanticTasks, DERIVATION_CONCURRENCY, async (task) => {
        if (controller.signal.aborted) {
          throw new JudgmentError('aborted', 'Content taint verification aborted');
        }
        const fieldFindings: TaintFinding[] = [];
        const state = derivationField(task.field, task.value);
        const itemKey = task.stripQuoted ? 'reply_derives' : 'derives';

        const portMemo = clearedSourceMemo.get(port);
        const portRevision = port.revision?.() ?? 0;
        const sourcePieces: Array<{ readonly src: TaintSource; readonly pieceIdx: number; readonly memoKey: string; readonly view: ReturnType<typeof derivationSource> }> = [];
        for (const src of activeSources) {
          const cleared = portMemo?.get(src);
          const pieces = derivationPieces(src.text);
          for (let pieceIdx = 0; pieceIdx < pieces.length; pieceIdx += 1) {
            const piece = pieces[pieceIdx]!;
            const memoKey = createHash('sha256')
              .update(
                JSON.stringify([
                  portRevision,
                  contentDerivationBattery.name,
                  contentDerivationBattery.version,
                  itemKey,
                  task.field,
                  task.value,
                  pieceIdx,
                ]),
              )
              .digest('hex');
            if (cleared?.has(memoKey)) continue;
            sourcePieces.push({
              src,
              pieceIdx,
              memoKey,
              view: derivationSource({ surface: src.surface, origin: src.origin, text: piece }),
            });
          }
        }
        if (sourcePieces.length === 0) return fieldFindings;

        try {
          const res = await askEach(
            port,
            contentDerivationBattery,
            [itemKey, 'boilerplate_only'] as const,
            state,
            sourcePieces.map((p) => p.view),
            {
              site: CONTENT_DERIVATION_SITE,
              subjectKey: 'source',
              signal: controller.signal,
            },
          );
          let finding = false;
          for (let i = 0; i < res.readings.length; i += 1) {
            const reading = res.readings[i]!;
            const drv = reading[itemKey];
            const boiler = reading.boilerplate_only;
            // Clean ONLY on confident `derives === 'no'`, OR confident `boilerplate_only === 'yes'`
            // when `derives` did NOT confidently assert `'yes'`.
            const confidentDerived = drv.outcome === 'act' && drv.verdict === 'yes';
            const confidentClean =
              (drv.outcome === 'act' && drv.verdict === 'no')
              || (!confidentDerived && boiler.outcome === 'act' && boiler.verdict === 'yes');
            const sp = sourcePieces[i]!;
            if (!confidentClean) {
              finding = true;
              fieldFindings.push({
                field: task.field,
                surface: sp.src.surface,
                origin: sp.src.origin,
                excerpt: truncate(task.value),
                kind: 'derived',
              });
              break;
            }
            let perPort = clearedSourceMemo.get(port);
            if (!perPort) {
              perPort = new WeakMap();
              clearedSourceMemo.set(port, perPort);
            }
            let memo = perPort.get(sp.src);
            if (!memo) {
              memo = new Set();
              perPort.set(sp.src, memo);
            }
            if (!memo.has(sp.memoKey)) {
              if (memo.size >= CLEARED_SOURCE_MEMO_MAX_PER_SOURCE) {
                const oldest = memo.values().next().value;
                if (oldest !== undefined) memo.delete(oldest);
              }
              memo.add(sp.memoKey);
            }
          }
          for (const id of res.decisionIds) {
            if (id !== undefined) {
              port.recorder?.recordAction(id, finding ? 'finding' : 'clean');
            }
          }
        } catch (err) {
          if (controller.signal.aborted) {
            throw err instanceof JudgmentError ? err : new JudgmentError('aborted', 'Content taint verification aborted');
          }
          // Fail closed on System One transport/invalid-request failure: record a finding so owner approves
          const firstSrc = activeSources[0]!;
          fieldFindings.push({
            field: task.field,
            surface: firstSrc.surface,
            origin: firstSrc.origin,
            excerpt: truncate(task.value),
            kind: 'derived',
          });
        }
        return fieldFindings;
      });

      for (const list of perFieldFindings) {
        findings.push(...list);
      }
      return findings;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  // Offline / classic fallback when no System One port is configured:
  // ALWAYS fail closed for any non-exempt outgoing semantic field whenever untrusted sources exist!
  // Short/paraphrased attacker payloads cannot be ruled out by span-length heuristics (matching `main@0793f5bee`).
  for (const task of semanticTasks) {
    let matchedSrc: TaintSource | undefined;
    for (const src of activeSources) {
      if (deterministicFieldDerivesFromSource(task.value, src.text, task.stripQuoted, allowedAddresses)) {
        matchedSrc = src;
        break;
      }
    }
    if (!matchedSrc && options.matchedOnly === true) continue;
    const attributed = matchedSrc ?? activeSources[0]!;
    findings.push({
      field: task.field,
      surface: attributed.surface,
      origin: attributed.origin,
      excerpt: truncate(task.value),
      kind: 'derived',
    });
  }

  return findings;
}

export function describeContentTaint(findings: readonly TaintFinding[]): string {
  if (findings.length === 0) return 'No untrusted content derivation detected.';
  return findings
    .map((f) => `field "${f.field}" (${f.kind}) derived from ${f.surface}:${f.origin} ["${f.excerpt}"]`)
    .join('; ');
}
