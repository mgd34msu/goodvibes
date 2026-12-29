/**
 * Shared structural guard interface matching `mod-browser`'s `CardFieldGuard`.
 * Lives in the core `@goodvibes/redaction` spine so the daemon, `mod-payments`,
 * and `mod-browser` share ONE `CardMaterialRedactor` instance with zero static
 * coupling from `apps/daemon` to opt-in modules.
 */
export interface LiveCardFillBinding {
  readonly windowId: string;
  readonly profileId: string;
}

/** Hides the card data that was known when it was made. */
export interface CardDataHider {
  hide(text: string): string;
  /** The same for a long text, as work in small steps. */
  hideInSteps(text: string): Generator<void, string>;
}

/** The card data to hide, by how it is looked for. */
interface KnownCardData {
  readonly literals: readonly string[];
  /** The digits of card numbers, which can be grouped in any way. */
  readonly longDigits: readonly string[];
  readonly cvvs: readonly string[];
}

const NOTHING_TO_HIDE: CardDataHider = {
  hide: (text) => text,
  *hideInSteps(text) { return text; },
};

export interface CardFieldGuard {
  hasLiveMaterial(sessionId: string, pageId: string): boolean;
  redact(text: string, sessionId?: string, pageId?: string): string;
  hider(sessionId?: string, pageId?: string): CardDataHider;
  containsLiveMaterial(text: string, sessionId?: string, pageId?: string): boolean;
  arm(sessionId: string, pageId: string, secrets: readonly string[]): void;
  disarm(sessionId: string, pageId: string): void;
  disarmSession(sessionId: string): void;
  bindFilledCard?(sessionId: string, pageId: string, binding: LiveCardFillBinding): void;
  clearFilledCardBinding?(sessionId: string, pageId: string): void;
  getFilledCardBinding?(sessionId: string, pageId: string): LiveCardFillBinding | undefined;
  hasLiveCardForDecision?(sessionId: string, pageId: string, windowId: string, profileId: string): boolean;
}

const INVISIBLE_FORMAT_RE = /[\p{Cf}\u00AD]/gu;
const INVISIBLE_FORMAT_TEST_RE = /[\p{Cf}\u00AD]/u;
const INVISIBLE_FORMAT_OPT = '[\\p{Cf}\\u00AD]*';
const PERCENT_SEP_RE = /%(?:25)?(?:20|2[dDbBfFcCeE]|5[fF]|7[cC])/gi;
const MASK_SEP_CHAR = '[\\s\\u00A0.\\-\\u2010-\\u2015\\u2212_+/|,\\u00AD\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u206F\\uFEFF\\p{Cf}]';
const MASK_SEP_ATOM = `(?:%(?:25)?(?:20|2[dDbBfFcCeE]|5[fF]|7[cC])|${MASK_SEP_CHAR})`;
const MASKED_DIGITS_ONLY_RE = new RegExp(`^(?:\\d|${MASK_SEP_ATOM})+$`, 'iu');
const DIGITS_RE = /\d+/g;
const NEXT_GROUP_RE = new RegExp(`${MASK_SEP_ATOM}{1,3}(\\d+)`, 'iuy');

export interface DigitGroup {
  readonly start: number;
  readonly digits: string;
}

/** The numbers in the text, each as its groups of digits: up to three separators may stand between two of them. */
export function* digitRuns(text: string): Generator<readonly DigitGroup[]> {
  // Group by group: one pattern for a whole run finds nothing at all when that has millions of groups.
  DIGITS_RE.lastIndex = 0;
  for (let first = DIGITS_RE.exec(text); first; first = DIGITS_RE.exec(text)) {
    const groups: DigitGroup[] = [{ start: first.index, digits: first[0] }];
    let end = DIGITS_RE.lastIndex;
    for (;;) {
      NEXT_GROUP_RE.lastIndex = end;
      const next = NEXT_GROUP_RE.exec(text);
      if (!next) break;
      end = NEXT_GROUP_RE.lastIndex;
      groups.push({ start: end - next[1]!.length, digits: next[1]! });
    }
    yield groups;
    DIGITS_RE.lastIndex = end;
  }
}

const digitsOf = (run: readonly DigitGroup[]): string => run.map(({ digits }) => digits).join('');

function stripPanDelimitersToDigits(raw: string): string {
  return raw.replace(PERCENT_SEP_RE, '').replace(/[^\d]/g, '');
}

/** So much of a text is searched for one pattern between two looks at the time. */
const CHARS_A_STEP = 64 * 1024;
/** What can be in a match of `flexInvisibleRegex` and `cvvBoundaryRegex` or count beside one, apart from the secret itself. */
const COUNTS_RE = /[\d.,$€£¥₹₩\p{Cf}\p{Cs}]/u;

/** Puts `instead` for each match of the pattern that was made for this secret, in pieces that can't cut a match in two. */
function* withoutSecret(text: string, secret: string, pattern: RegExp, instead: string): Generator<void, string> {
  const parts: string[] = [];
  for (let at = 0; at < text.length;) {
    let end = Math.min(text.length, at + CHARS_A_STEP);
    while (end < text.length && (secret.includes(text[end - 1]!) || COUNTS_RE.test(text[end - 1]!))) {
      end += 1;
      if (end % CHARS_A_STEP === 0) yield;
    }
    parts.push(text.slice(at, end).replace(pattern, instead));
    at = end;
    yield;
  }
  return parts.join('');
}

/** So many numbers of a text are looked at between two looks at the time. */
const RUNS_A_STEP = 256;

/** Hides the given card numbers however their digits are grouped, in small steps. */
function* withoutPans(input: string, longDigitSecrets: readonly string[]): Generator<void, string> {
  if (longDigitSecrets.length === 0) return input;
  const parts: string[] = [];
  let kept = 0;
  let looked = 0;
  for (const run of digitRuns(input)) {
    if ((looked += 1) % RUNS_A_STEP === 0) yield;
    const digits = digitsOf(run);
    if (!longDigitSecrets.some((s) => digits.includes(s))) continue;
    const last = run.at(-1)!;
    parts.push(input.slice(kept, run[0]!.start), '[REDACTED_CARD_FIELD]');
    kept = last.start + last.digits.length;
  }
  return kept === 0 ? input : `${parts.join('')}${input.slice(kept)}`;
}

function safeDecodePercentRun(run: string): string {
  try {
    return decodeURIComponent(run);
  } catch {
    let out = '';
    for (let i = 0; i < run.length; ) {
      let decoded: string | null = null;
      for (const bytes of [4, 3, 2, 1]) {
        const end = i + bytes * 3;
        if (end > run.length) continue;
        try {
          decoded = decodeURIComponent(run.slice(i, end));
          i = end;
          break;
        } catch {
          // try shorter UTF-8 byte sequence
        }
      }
      if (decoded !== null) {
        out += decoded;
      } else {
        out += run.slice(i, i + 3);
        i += 3;
      }
    }
    return out;
  }
}

/**
 * Safely decode valid percent-encoded sequences up to `maxPasses` passes without ever aborting
 * on stray `%` signs (e.g. `"10% off"`) or invalid UTF-8 percent sequences (e.g. `"%FF"`).
 */
export function safeDecodePercent(value: string, maxPasses = 3): string {
  let cur = value;
  for (let i = 0; i < maxPasses; i += 1) {
    if (!/%[0-9a-fA-F]{2}/.test(cur)) break;
    const next = cur.replace(/(?:%[0-9a-fA-F]{2})+/g, safeDecodePercentRun);
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function addPanGroupedVariants(set: Set<string>, digitsOnly: string): void {
  const delims = [' ', '-', '+', '/', '%20', '%2D'] as const;
  for (const delim of delims) {
    set.add(digitsOnly.replace(/(.{4})(?=.)/g, `$1${delim}`));
  }
  if (digitsOnly.length === 15) {
    const parts = [digitsOnly.slice(0, 4), digitsOnly.slice(4, 10), digitsOnly.slice(10, 15)];
    for (const delim of delims) {
      set.add(parts.join(delim));
    }
  }
  if (digitsOnly.length === 14) {
    const parts = [digitsOnly.slice(0, 4), digitsOnly.slice(4, 10), digitsOnly.slice(10, 14)];
    for (const delim of delims) {
      set.add(parts.join(delim));
    }
  }
}

/**
 * Hides the card data that is filled into a page or stored for payments, and nothing else.
 * - Longest-first literal stripping + `digitRuns` mask-separator containment (spaces, NBSP, dots,
 *   ASCII/Unicode dashes, minus sign, underscores, and mixed masks).
 * - Standalone short-digit CVV regex that NEVER corrupts prices like `$41.23` or `742.00`.
 */
export class CardMaterialRedactor implements CardFieldGuard {
  private readonly liveByPage = new Map<string, { readonly sessionId: string; readonly pageId: string; readonly secrets: Set<string> }>();
  private readonly cardFillBindingByPage = new Map<string, LiveCardFillBinding>();
  private storedSecretProviders: Array<() => readonly string[]> = [];

  /** Register a provider for stored card PAN variants so daemon-wide redaction catches stored cards even before checkout fill. */
  registerStoredSecretProvider(provider: () => readonly string[]): () => void {
    this.storedSecretProviders.push(provider);
    return () => {
      this.storedSecretProviders = this.storedSecretProviders.filter((p) => p !== provider);
    };
  }

  private key(sessionId: string, pageId: string): string {
    return `${sessionId}::${pageId}`;
  }

  arm(sessionId: string, pageId: string, secrets: readonly string[]): void {
    const k = this.key(sessionId, pageId);
    const existing = this.liveByPage.get(k);
    const set = existing?.secrets ?? new Set<string>();
    for (const raw of secrets) {
      const trimmed = raw.trim();
      if (trimmed.length < 3) continue;
      set.add(trimmed);
      if (MASKED_DIGITS_ONLY_RE.test(trimmed)) {
        const digitsOnly = stripPanDelimitersToDigits(trimmed);
        if (digitsOnly.length >= 12) {
          set.add(digitsOnly);
          addPanGroupedVariants(set, digitsOnly);
        }
      }
    }
    if (set.size > 0) this.liveByPage.set(k, { sessionId, pageId, secrets: set });
  }

  disarm(sessionId: string, pageId: string): void {
    const k = this.key(sessionId, pageId);
    this.liveByPage.delete(k);
    this.cardFillBindingByPage.delete(k);
  }

  disarmSession(sessionId: string): void {
    const prefix = `${sessionId}::`;
    for (const [k, entry] of [...this.liveByPage.entries()]) {
      if (entry.sessionId === sessionId) this.liveByPage.delete(k);
    }
    for (const k of [...this.cardFillBindingByPage.keys()]) {
      if (k.startsWith(prefix)) this.cardFillBindingByPage.delete(k);
    }
  }

  bindFilledCard(sessionId: string, pageId: string, binding: LiveCardFillBinding): void {
    this.cardFillBindingByPage.set(this.key(sessionId, pageId), binding);
  }

  clearFilledCardBinding(sessionId: string, pageId: string): void {
    this.cardFillBindingByPage.delete(this.key(sessionId, pageId));
  }

  getFilledCardBinding(sessionId: string, pageId: string): LiveCardFillBinding | undefined {
    const k = this.key(sessionId, pageId);
    if (!this.hasLiveMaterial(sessionId, pageId)) return undefined;
    return this.cardFillBindingByPage.get(k);
  }

  hasLiveCardForDecision(sessionId: string, pageId: string, windowId: string, profileId: string): boolean {
    const binding = this.getFilledCardBinding(sessionId, pageId);
    return Boolean(binding && binding.windowId === windowId && binding.profileId === profileId);
  }

  hasLiveMaterial(sessionId: string, pageId: string): boolean {
    const entry = this.liveByPage.get(this.key(sessionId, pageId));
    return Boolean(entry && entry.secrets.size > 0);
  }

  /** Return all currently armed and stored long secret strings (PANs, >= 6 chars) for daemon-wide event/tool redaction. */
  allLiveSecretValues(): string[] {
    const out = new Set<string>();
    for (const entry of this.liveByPage.values()) {
      for (const s of entry.secrets) {
        if (s.length >= 6) out.add(s);
      }
    }
    for (const provider of this.storedSecretProviders) {
      try {
        for (const s of provider()) {
          if (s.length >= 6) out.add(s);
        }
      } catch { /* never let a redaction provider throw */ }
    }
    return [...out];
  }

  private collectSecrets(sessionId?: string, pageId?: string): string[] {
    const out = new Set<string>();
    if (sessionId && pageId) {
      const exact = this.liveByPage.get(this.key(sessionId, pageId));
      if (exact) for (const s of exact.secrets) out.add(s);
    } else if (sessionId) {
      for (const entry of this.liveByPage.values()) {
        if (entry.sessionId === sessionId) for (const s of entry.secrets) out.add(s);
      }
    } else if (pageId) {
      for (const entry of this.liveByPage.values()) {
        if (entry.pageId === pageId) {
          for (const s of entry.secrets) out.add(s);
        } else {
          for (const s of entry.secrets) {
            if (s.length >= 12) out.add(s);
          }
        }
      }
    } else {
      for (const entry of this.liveByPage.values()) {
        for (const s of entry.secrets) out.add(s);
      }
    }
    for (const provider of this.storedSecretProviders) {
      try {
        for (const s of provider()) {
          if (s.length >= 6) out.add(s);
        }
      } catch { /* never let a redaction provider throw */ }
    }
    return [...out].sort((a, b) => b.length - a.length);
  }

  private static escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  private static flexInvisibleRegex(secret: string, flags = 'u'): RegExp {
    const joined = [...secret].map((ch) => CardMaterialRedactor.escapeRegex(ch)).join(INVISIBLE_FORMAT_OPT);
    return new RegExp(joined, flags);
  }

  private static cvvBoundaryRegex(secret: string, flags = 'u'): RegExp {
    const flex = [...secret].map((ch) => CardMaterialRedactor.escapeRegex(ch)).join(INVISIBLE_FORMAT_OPT);
    const mergedFlags = flags.includes('u') ? flags : `${flags}u`;
    return new RegExp(`(?<![\\d$€£¥₹₩]|\\d[.,])${flex}(?!\\d|[.,]\\d)`, mergedFlags);
  }

  containsLiveMaterial(text: string, sessionId?: string, pageId?: string): boolean {
    if (!text) return false;
    const stripped = INVISIBLE_FORMAT_TEST_RE.test(text) ? text.replace(INVISIBLE_FORMAT_RE, '') : text;
    const decodedRaw = safeDecodePercent(stripped);
    const decoded = INVISIBLE_FORMAT_TEST_RE.test(decodedRaw) ? decodedRaw.replace(INVISIBLE_FORMAT_RE, '') : decodedRaw;
    const candidates = [text];
    if (stripped !== text) candidates.push(stripped);
    if (decodedRaw !== stripped && decodedRaw !== text) candidates.push(decodedRaw);
    if (decoded !== decodedRaw && decoded !== stripped && decoded !== text) candidates.push(decoded);
    const longDigitSecrets: string[] = [];
    for (const secret of this.collectSecrets(sessionId, pageId)) {
      if (/^\d{3,4}$/.test(secret)) {
        for (const cand of candidates) {
          if (CardMaterialRedactor.cvvBoundaryRegex(secret).test(cand)) return true;
        }
      } else if (secret.length >= 3) {
        if (candidates.some((cand) => cand.includes(secret))) return true;
        if (MASKED_DIGITS_ONLY_RE.test(secret)) {
          const secretDigits = stripPanDelimitersToDigits(secret);
          if (secretDigits.length >= 12) longDigitSecrets.push(secretDigits);
        }
      }
    }
    if (longDigitSecrets.length > 0) {
      for (const cand of candidates) {
        for (const run of digitRuns(cand)) {
          const digits = digitsOf(run);
          if (digits.length >= 12 && longDigitSecrets.some((s) => digits.includes(s))) {
            return true;
          }
        }
      }
    }
    return false;
  }

  redact(text: string, sessionId?: string, pageId?: string): string {
    if (!text) return text;
    return this.hider(sessionId, pageId).hide(text);
  }

  /** What hides, in any number of texts, the card data that is known now: looking that up takes longer than hiding it in a short one. */
  hider(sessionId?: string, pageId?: string): CardDataHider {
    const longDigits = new Set<string>();
    const literals: string[] = [];
    const cvvs: string[] = [];
    for (const secret of this.collectSecrets(sessionId, pageId)) {
      if (/^\d{3,4}$/.test(secret)) {
        cvvs.push(secret);
      } else if (secret.length >= 3) {
        literals.push(secret);
        if (MASKED_DIGITS_ONLY_RE.test(secret)) {
          const digits = stripPanDelimitersToDigits(secret);
          if (digits.length >= 12) longDigits.add(digits);
        }
      }
    }
    if (literals.length === 0 && cvvs.length === 0) return NOTHING_TO_HIDE;
    const hideInSteps = (text: string): Generator<void, string> => CardMaterialRedactor.hidden(text, { literals, cvvs, longDigits: [...longDigits] });
    return {
      hideInSteps,
      hide: (text) => {
        const steps = hideInSteps(text);
        for (let step = steps.next(); ; step = steps.next()) if (step.done) return step.value;
      },
    };
  }

  private static* hidden(text: string, known: KnownCardData): Generator<void, string> {
    const out = yield* CardMaterialRedactor.hiddenAsWritten(text, known);
    if (!/%[0-9a-fA-F]{2}/.test(out)) return out;
    yield;
    const decoded = safeDecodePercent(out);
    if (decoded === out) return out;
    yield;
    const hiddenInDecoded = yield* CardMaterialRedactor.hiddenAsWritten(decoded, known);
    return hiddenInDecoded === decoded ? out : hiddenInDecoded;
  }

  private static* hiddenAsWritten(text: string, { literals, longDigits, cvvs }: KnownCardData): Generator<void, string> {
    let cur = text;
    const hasInvisible = INVISIBLE_FORMAT_TEST_RE.test(cur);
    for (const secret of literals) {
      cur = cur.split(secret).join('[REDACTED_CARD_FIELD]');
      yield;
      if (!hasInvisible || secret.length > 256) continue;
      cur = yield* withoutSecret(cur, secret, CardMaterialRedactor.flexInvisibleRegex(secret, 'gu'), '[REDACTED_CARD_FIELD]');
    }
    cur = yield* withoutPans(cur, longDigits);
    for (const cvv of cvvs) cur = yield* withoutSecret(cur, cvv, CardMaterialRedactor.cvvBoundaryRegex(cvv, 'gu'), '[REDACTED_CVV]');
    return cur;
  }
}
