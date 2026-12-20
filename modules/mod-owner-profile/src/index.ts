import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { homedir, userInfo } from 'node:os';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import type { ExposureTracker } from '@goodvibes/policy';
import { redactExportText, redactLocalText } from '@goodvibes/redaction';
import { postalAddressBattery, profilePersonLineBattery } from './batteries.ts';

export * from './batteries.ts';

export type OwnerNoteSection = 'preferences' | 'relationships' | 'routines' | 'work' | 'addresses' | 'general';
export type OwnerDisclosurePolicy = 'open' | 'closed';

export interface OwnerProfile {
  readonly displayName: string;
  readonly email?: string | undefined;
  readonly phone?: string | undefined;
  readonly timezone?: string | undefined;
  readonly aliases: readonly string[];
  readonly updatedAt: number;
}

export interface OwnerProfileNote {
  readonly id: string;
  readonly section: OwnerNoteSection;
  readonly text: string;
  readonly disclosure: OwnerDisclosurePolicy;
  readonly provenance?: string | undefined;
  readonly deletedAt?: number | undefined;
  readonly createdAt: number;
}

const POSTAL_ADDRESS_RE = /\b\d{1,6}(?:\s+[A-Za-z0-9.'-]{1,40}){1,6}\s+(?:st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|ct|court|way|pl|place|pkwy|parkway|cir|circle|hwy|highway|terrace)\b/i;
const PO_BOX_RE = /\b(?:P\.?\s*O\.?\s*Box|Postfach|Bo[îi]te\s+Postale|Apartado\s+Postal)\s+\d{1,12}\b/i;
const INTL_STREET_PREFIX_RE = /\b(?:rue|avenue|boulevard|calle|carrer|via|viale|piazza|corso|avenida|travessa|rua|ul\.|ulica)\s+(?:de(?:l|la|s)?\s+|du\s+|d['’])?[A-Za-zÀ-ÿ0-9.'-]{2,40}(?:\s+[A-Za-zÀ-ÿ0-9.'-]{1,30}){0,4}[,\s]+\d{1,5}[A-Za-z]?\b|\b\d{1,5}[A-Za-z]?[,\s]+(?:rue|avenue|boulevard|calle|carrer|via|viale|piazza|corso|avenida|rua)\s+[A-Za-zÀ-ÿ0-9.'-]{2,40}\b/i;
const INTL_STREET_SUFFIX_RE = /\b[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'-]{2,40}(?:stra(?:ß|ss)e|gasse|platz|weg|allee|straat|laan|gatan|gränd|veien|gate|dori|chome)\s+\d{1,5}[A-Za-z]?\b/i;
const UK_POSTCODE_RE = /\b(?:[A-PR-UWYZ][A-HK-Y]?\d[A-Z\d]?)\s+\d[ABD-HJLNP-UW-Z]{2}\b/;
const CA_POSTCODE_RE = /\b[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z]\s+\d[ABCEGHJ-NPRSTV-Z]\d\b/;
const NOTE_CLASSIFICATION_TIMEOUT_MS = 10_000;

function isPostalAddressText(text: string): boolean {
  return (
    POSTAL_ADDRESS_RE.test(text)
    || PO_BOX_RE.test(text)
    || INTL_STREET_PREFIX_RE.test(text)
    || INTL_STREET_SUFFIX_RE.test(text)
    || UK_POSTCODE_RE.test(text)
    || CA_POSTCODE_RE.test(text)
  );
}
const INLINE_EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/;
const INLINE_PHONE_RE = /(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}\b|\+\d{1,3}[\s.-]?\d{2,4}[\s.-]?\d{3,4}[\s.-]?\d{3,4}\b/;
const ATX_HEADING_RE = /^[ ]{0,3}(#{1,6})(?:[ \t]+([^\r\n]*))?$/;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})([^\r\n]*)$/;
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;
const SETEXT_UNDERLINE_RE = /^[ ]{0,3}(=+|-+)[ \t]*$/;
const NON_SETEXT_LEADER_RE = /^[ ]{0,3}(?:[-*+][ \t]|\d{1,9}[.)][ \t]|>)/;
const THEMATIC_BREAK_RE = /^[ ]{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const HTML_BLOCK_LEADER_RE = /^[ ]{0,3}</;
const BLOCKQUOTE_PREFIX_RE = /^(?:>[ \t]*)+/;
const SENSITIVE_HEADING_RE = /\b(?:contact|identity|personal|address(?:es)?|shipping|billing|residence|relationships?|family|emergency|credentials?|private|sensitive|legal|accounts?)\b/i;
const IDENTIFYING_KEY_NAMES_SRC =
  '(?:owner|full\\s+name|legal\\s+name|display\\s+name|name|alias(?:es)?|nickname|e-?mail|phone|mobile|cell|tel(?:ephone)?|home\\s+address|mailing\\s+address|shipping\\s+address|billing\\s+address|address|street|residence|birthday|birth\\s*date|dob|date\\s+of\\s+birth|ssn|social\\s+security|passport|driver\'?s?\\s+license|handle|username|github|twitter|x\\s+handle|linkedin|slack|discord|telegram|whatsapp|signal|emergency\\s+contact|spouse|partner|family)';
const IDENTIFYING_KEY_LINE_RE = new RegExp(
  `^(?:>[ \\t]*)*(?:(?:[-*+]|\\d+\\.)[ \\t]*)?(?:(?:\\*{1,2}|_{1,2}|\`)[ \\t]*)?${IDENTIFYING_KEY_NAMES_SRC}(?:[ \\t]*(?:\\*{1,2}|_{1,2}|\`))?[ \\t]*[:=-]`,
  'i',
);
const IDENTIFYING_KEY_CELL_RE = new RegExp(
  `^(?:(?:\\*{1,2}|_{1,2}|\`)[ \\t]*)?${IDENTIFYING_KEY_NAMES_SRC}(?:[ \\t]*(?:\\*{1,2}|_{1,2}|\`))?[ \\t]*:?$`,
  'i',
);

function normalizeSessionId(sessionId: string | undefined): string | undefined {
  if (sessionId === undefined) return undefined;
  const trimmed = sessionId.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseAtxHeading(line: string): { readonly level: number; readonly title: string } | null {
  const match = ATX_HEADING_RE.exec(line);
  if (!match?.[1]) return null;
  const rawTitle = match[2] ?? '';
  const title = rawTitle.replace(/[ \t]+#+[ \t]*$/, '').trim();
  if (!title) return null;
  return { level: match[1].length, title };
}

function parseFenceOpen(line: string): { readonly char: '`' | '~'; readonly length: number; readonly info: string } | null {
  const match = FENCE_OPEN_RE.exec(line);
  if (!match?.[1]) return null;
  const marker = match[1];
  const info = match[2] ?? '';
  const char = marker[0] as '`' | '~';
  if (char === '`' && info.includes('`')) return null;
  return { char, length: marker.length, info };
}

function splitMarkdownTableCells(trimmed: string): string[] | null {
  const stripped = trimmed.replace(BLOCKQUOTE_PREFIX_RE, '').trim();
  if (!stripped.includes('|')) return null;
  let body = stripped;
  if (body.startsWith('|')) body = body.slice(1);
  if (body.endsWith('|') && !body.endsWith('\\|')) body = body.slice(0, -1);
  const cells = body.split(/(?<!\\)\|/).map((c) => c.trim());
  return cells.length >= 1 ? cells : null;
}

function isMarkdownTableSeparatorLine(trimmed: string): boolean {
  const stripped = trimmed.replace(BLOCKQUOTE_PREFIX_RE, '').trim();
  const cells = splitMarkdownTableCells(trimmed);
  if (!cells || cells.length === 0) return false;
  if (cells.length === 1 && !(stripped.startsWith('|') && stripped.endsWith('|'))) return false;
  return cells.every((c) => /^:?-{1,}:?$/.test(c));
}

function isMarkdownTableLine(trimmed: string): boolean {
  const stripped = trimmed.replace(BLOCKQUOTE_PREFIX_RE, '').trim();
  if (!stripped.includes('|')) return false;
  const cells = splitMarkdownTableCells(trimmed);
  return cells !== null && (cells.length >= 2 || (stripped.startsWith('|') && stripped.endsWith('|') && cells.length === 1));
}

function isMarkdownTableSensitiveLine(trimmed: string): boolean {
  if (!isMarkdownTableLine(trimmed)) return false;
  const rawCells = splitMarkdownTableCells(trimmed);
  if (!rawCells) return false;
  const cells = rawCells.filter((c) => c.length > 0 && !/^:?-{1,}:?$/.test(c));
  if (cells.length === 0) return false;
  return cells.some((cell) => IDENTIFYING_KEY_CELL_RE.test(cell) || IDENTIFYING_KEY_LINE_RE.test(cell));
}

function isMarkdownTableSensitiveHeader(trimmed: string, identityValues: readonly string[]): boolean {
  if (isMarkdownTableSensitiveLine(trimmed) || lineContainsSensitivePii(trimmed, identityValues)) {
    return true;
  }
  const rawCells = splitMarkdownTableCells(trimmed);
  if (!rawCells) return false;
  return rawCells.some((cell) => cell.length > 0 && SENSITIVE_HEADING_RE.test(cell));
}

function lineContainsSensitivePii(text: string, identityValues: readonly string[]): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return (
    IDENTIFYING_KEY_LINE_RE.test(trimmed)
    || isMarkdownTableSensitiveLine(trimmed)
    || INLINE_EMAIL_RE.test(trimmed)
    || INLINE_PHONE_RE.test(trimmed)
    || isPostalAddressText(trimmed)
    || lineContainsKnownIdentity(trimmed, identityValues)
  );
}

function isFenceClose(line: string, fence: { readonly char: '`' | '~'; readonly length: number }): boolean {
  const match = FENCE_CLOSE_RE.exec(line);
  if (!match?.[1]) return false;
  return match[1][0] === fence.char && match[1].length >= fence.length;
}

export interface SanitizeLegacyProfileMarkdownOptions {
  /**
   * When `false` (default), strips identifying, contact, address, and personal-detail
   * lines/sections even under `'open'` disclosure. Ignored when `disclosure === 'closed'`.
   */
  readonly includeIdentity?: boolean | undefined;
  /** Optional known owner identity strings (e.g. displayName, aliases, email, phone) to strip when `includeIdentity` is false. */
  readonly identityValues?: readonly string[] | undefined;
  /** Optional extra secret values to redact before returning. */
  readonly secretValues?: readonly string[] | undefined;
}

function lineContainsKnownIdentity(line: string, identityValues: readonly string[]): boolean {
  if (identityValues.length === 0) return false;
  const lowerLine = line.toLowerCase();
  for (const raw of identityValues) {
    const token = raw.trim().toLowerCase();
    if (token.length < 2) continue;
    if (token.length >= 3) {
      if (lowerLine.includes(token)) return true;
    } else {
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`\\b${escaped}\\b`, 'i').test(line)) return true;
    }
  }
  return false;
}

/**
 * Route legacy `owner.profileMarkdown` through `mod-owner-profile`'s open/closed
 * disclosure policy instead of injecting raw markdown directly into prompts:
 * - When `disclosure === 'closed'`, ALWAYS returns `''` (even if `includeIdentity: true`).
 * - When `disclosure === 'open'` and `includeIdentity !== true` (default), strips
 *   identifying contact/PII lines (names, emails, phones, postal addresses, handles,
 *   and sensitive personal/contact sections) while retaining open-tier preferences and
 *   working-style instructions.
 */
export function sanitizeLegacyProfileMarkdown(
  markdown: string,
  disclosure: OwnerDisclosurePolicy,
  options?: SanitizeLegacyProfileMarkdownOptions,
): string {
  if (disclosure === 'closed') {
    return '';
  }
  const redacted = redactLocalText(markdown, options?.secretValues).replace(/\r\n?/g, '\n');
  if (!redacted.trim()) {
    return '';
  }
  if (options?.includeIdentity === true) {
    return redacted.trim();
  }

  const identityValues = options?.identityValues ?? [];
  const rawLines = redacted.split('\n');
  const kept: Array<{ readonly text: string; readonly headingLevel: number | null }> = [];
  let suppressedHeadingLevel: number | null = null;
  let activeFence: { readonly char: '`' | '~'; readonly length: number } | null = null;
  let suppressingSensitiveTable = false;
  let inSafeTable = false;
  let inListOrBlockquote = false;
  let prevLineWasBlank = true;

  const resetTableState = (): void => {
    suppressingSensitiveTable = false;
    inSafeTable = false;
  };

  const evaluateTableLine = (trimmed: string, lineIndex: number): 'suppress' | 'keep' | 'not-table' => {
    if (suppressingSensitiveTable) {
      if (trimmed.length > 0 && isMarkdownTableLine(trimmed)) {
        return 'suppress';
      }
      suppressingSensitiveTable = false;
    }
    if (!trimmed || !isMarkdownTableLine(trimmed)) {
      inSafeTable = false;
      return 'not-table';
    }
    if (!inSafeTable) {
      const nextTrimmed = lineIndex + 1 < rawLines.length ? rawLines[lineIndex + 1]!.trim() : '';
      const hasSeparatorNext = nextTrimmed.length > 0 && isMarkdownTableSeparatorLine(nextTrimmed);
      const headerCells = (splitMarkdownTableCells(trimmed) ?? []).filter((c) => c.length > 0 && !/^:?-{1,}:?$/.test(c));
      const allCellsSensitive =
        headerCells.length >= 2
        && headerCells.every((c) => IDENTIFYING_KEY_CELL_RE.test(c) || IDENTIFYING_KEY_LINE_RE.test(c) || SENSITIVE_HEADING_RE.test(c));
      if (
        (hasSeparatorNext && isMarkdownTableSensitiveHeader(trimmed, identityValues))
        || (!hasSeparatorNext && allCellsSensitive && nextTrimmed.length > 0 && isMarkdownTableLine(nextTrimmed))
      ) {
        suppressingSensitiveTable = true;
        return 'suppress';
      }
      if (hasSeparatorNext) {
        inSafeTable = true;
      }
    }
    return 'keep';
  };

  const handleHeading = (level: number, title: string, renderedText: string): void => {
    resetTableState();
    if (suppressedHeadingLevel !== null && level <= suppressedHeadingLevel) {
      suppressedHeadingLevel = null;
    }
    if (suppressedHeadingLevel !== null) {
      return;
    }
    if (SENSITIVE_HEADING_RE.test(title) || lineContainsSensitivePii(title, identityValues)) {
      suppressedHeadingLevel = level;
      return;
    }
    kept.push({ text: renderedText, headingLevel: level });
  };

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;
    const trimmed = line.trim();

    if (activeFence !== null) {
      const closed = isFenceClose(line, activeFence);
      if (closed) {
        activeFence = null;
        resetTableState();
        inListOrBlockquote = false;
      }
      prevLineWasBlank = false;
      if (suppressedHeadingLevel !== null) {
        continue;
      }
      if (!closed) {
        const tableDecision = evaluateTableLine(trimmed, i);
        if (tableDecision === 'suppress') {
          continue;
        }
        if (trimmed && lineContainsSensitivePii(trimmed, identityValues)) {
          continue;
        }
      }
      kept.push({ text: line, headingLevel: null });
      continue;
    }

    if (!trimmed) {
      resetTableState();
      inListOrBlockquote = false;
      prevLineWasBlank = true;
      if (suppressedHeadingLevel === null) {
        kept.push({ text: '', headingLevel: null });
      }
      continue;
    }

    const openedFence = parseFenceOpen(line);
    if (openedFence !== null) {
      resetTableState();
      inListOrBlockquote = false;
      prevLineWasBlank = false;
      activeFence = openedFence;
      if (suppressedHeadingLevel !== null) {
        continue;
      }
      // Strip PII smuggled inside a code-fence info string while keeping the fence balanced.
      const safeFenceLine = openedFence.info.trim() && (
        SENSITIVE_HEADING_RE.test(openedFence.info)
        || lineContainsSensitivePii(openedFence.info, identityValues)
      )
        ? openedFence.char.repeat(openedFence.length)
        : line;
      kept.push({ text: safeFenceLine, headingLevel: null });
      continue;
    }

    const atxHeading = parseAtxHeading(line);
    if (atxHeading !== null) {
      inListOrBlockquote = false;
      prevLineWasBlank = false;
      handleHeading(atxHeading.level, atxHeading.title, line);
      continue;
    }

    // Thematic breaks (`---`, `***`, `___`) are never Setext heading content lines.
    if (THEMATIC_BREAK_RE.test(line)) {
      resetTableState();
      inListOrBlockquote = false;
      prevLineWasBlank = false;
      if (suppressedHeadingLevel !== null) {
        continue;
      }
      kept.push({ text: line, headingLevel: null });
      continue;
    }

    // Setext heading: only plain paragraph lines outside tables, lists, blockquotes,
    // thematic breaks, and HTML blocks.
    // - Indented lines (`^[ \t]`) can NEVER exit an already-suppressed sensitive section (e.g. list
    //   continuations followed by `---`), while 1-3 space indented sensitive Setext headings outside
    //   lists/tables still trigger suppression (fail-closed).
    // - While inside a suppressed sensitive section, only an unindented line after a blank line
    //   may start a new Setext heading so a horizontal rule `---` under body text cannot reset suppression.
    const isIndented = /^[ \t]/.test(line);
    const isCodeIndented = /^(?: {4}|\t)/.test(line);
    const canBeSetextTitle =
      !suppressingSensitiveTable
      && !inSafeTable
      && !inListOrBlockquote
      && !isMarkdownTableLine(trimmed)
      && !isCodeIndented
      && !NON_SETEXT_LEADER_RE.test(line)
      && !HTML_BLOCK_LEADER_RE.test(line)
      && (
        suppressedHeadingLevel === null
          ? (!isIndented || SENSITIVE_HEADING_RE.test(trimmed) || lineContainsSensitivePii(trimmed, identityValues))
          : (!isIndented && prevLineWasBlank)
      );
    if (canBeSetextTitle && i + 1 < rawLines.length) {
      const nextLine = rawLines[i + 1]!;
      const setextMatch = SETEXT_UNDERLINE_RE.exec(nextLine);
      if (setextMatch?.[1]) {
        const level = setextMatch[1][0] === '=' ? 1 : 2;
        inListOrBlockquote = false;
        prevLineWasBlank = false;
        handleHeading(level, trimmed, `${line}\n${nextLine}`);
        i += 1;
        continue;
      }
    }

    if (NON_SETEXT_LEADER_RE.test(line)) {
      inListOrBlockquote = true;
    }
    prevLineWasBlank = false;

    if (suppressedHeadingLevel !== null) {
      continue;
    }

    const tableDecision = evaluateTableLine(trimmed, i);
    if (tableDecision === 'suppress') {
      continue;
    }

    if (lineContainsSensitivePii(trimmed, identityValues)) {
      continue;
    }

    kept.push({ text: line, headingLevel: null });
  }

  // Drop orphaned headings whose section body became empty after stripping sensitive lines.
  const pruned: string[] = [];
  for (let i = 0; i < kept.length; i += 1) {
    const entry = kept[i]!;
    if (entry.headingLevel !== null) {
      let hasBody = false;
      for (let j = i + 1; j < kept.length; j += 1) {
        const next = kept[j]!;
        if (next.headingLevel !== null && next.headingLevel <= entry.headingLevel) {
          break;
        }
        if (next.headingLevel === null && next.text.trim().length > 0) {
          hasBody = true;
          break;
        }
      }
      if (!hasBody) continue;
    }
    if (entry.text === '' && (pruned.length === 0 || pruned[pruned.length - 1] === '')) {
      continue;
    }
    pruned.push(entry.text);
  }
  while (pruned.length > 0 && pruned[pruned.length - 1] === '') {
    pruned.pop();
  }
  return pruned.join('\n').trim();
}

export interface OwnerProfileStoreOptions {
  readonly exposure?: ExposureTracker | undefined;
  readonly isSessionExposed?: ((sessionId: string) => boolean) | undefined;
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  /** Verify a caller-supplied sessionId is a real, active session (falls back to DB `sessions` table when present). */
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  /** Optional trusted caller session resolver (e.g. continuation-scoped or active-turn session) that cannot be spoofed via params. */
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
  readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
}

export class OwnerProfileStore {
  constructor(
    private readonly db: Database,
    private readonly options?: OwnerProfileStoreOptions,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_owner_profile (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        display_name TEXT NOT NULL,
        email TEXT,
        phone TEXT,
        timezone TEXT,
        aliases_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_owner_profile_notes (
        id TEXT PRIMARY KEY,
        section TEXT NOT NULL,
        text TEXT NOT NULL,
        disclosure TEXT NOT NULL DEFAULT 'closed',
        provenance TEXT,
        deleted_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_owner_notes_section ON mod_owner_profile_notes(section, created_at DESC);
    `);
  }

  private hasSessionsTable(): boolean {
    try {
      const row = this.db.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions' LIMIT 1",
      ).get();
      return row !== null;
    } catch {
      return false;
    }
  }

  private isVerifiedSession(sessionId: string): boolean {
    if (this.options?.isKnownSession) {
      return Boolean(this.options.isKnownSession(sessionId));
    }
    if (this.hasSessionsTable()) {
      try {
        const row = this.db.query<{ status: string }, [string]>(
          'SELECT status FROM sessions WHERE id = ?',
        ).get(sessionId);
        return row !== null && row.status !== 'closed';
      } catch {
        return false;
      }
    }
    return false;
  }

  private isExposedSession(sessionId: string): boolean {
    const normalized = normalizeSessionId(sessionId);
    if (!normalized) return true;
    return Boolean(
      this.options?.exposure?.isExposed(normalized)
      || this.options?.isSessionExposed?.(normalized)
      || this.options?.isNonOwnerSession?.(normalized),
    );
  }

  private assertNotExposed(sessionId?: string): void {
    const normalized = normalizeSessionId(sessionId);
    if (sessionId !== undefined && normalized === undefined) {
      throw new Error('Refused owner profile write with blank sessionId — omit sessionId or specify a valid non-empty sessionId.');
    }
    const callerSessionId = normalizeSessionId(this.options?.resolveCallerSessionId?.());
    if (callerSessionId !== undefined && normalized !== undefined && normalized !== callerSessionId) {
      throw new Error(`Refused owner profile write: sessionId "${normalized}" does not match caller session "${callerSessionId}".`);
    }
    const effectiveSessionId = normalized ?? callerSessionId;
    if (effectiveSessionId) {
      if (this.isExposedSession(effectiveSessionId)) {
        throw new Error(`Refused owner profile write from externally exposed session "${effectiveSessionId}" (prompt-injection protection).`);
      }
      // Prevent forged/arbitrary sessionIds (e.g. `sessionId: "clean"`) from bypassing active untrusted exposure
      // or referencing non-existent/closed sessions.
      const hasSessionVerifier = this.options?.isKnownSession !== undefined || this.hasSessionsTable();
      if (this.options?.exposure?.hasAnyExposed() && !this.isVerifiedSession(effectiveSessionId)) {
        throw new Error(`Refused owner profile write: unverified sessionId "${effectiveSessionId}" cannot bypass active untrusted exposure.`);
      }
      if (hasSessionVerifier && !this.isVerifiedSession(effectiveSessionId)) {
        throw new Error(`Refused owner profile write: unknown or closed sessionId "${effectiveSessionId}".`);
      }
    } else if (this.options?.exposure?.hasAnyExposed()) {
      throw new Error('Refused owner profile write without sessionId while an active session has untrusted exposure — specify a clean sessionId or clear exposure first.');
    }
  }

  private extraSecrets(): readonly string[] | undefined {
    return this.options?.getExtraSecrets?.();
  }

  update(input: {
    readonly displayName: string;
    readonly email?: string | undefined;
    readonly phone?: string | undefined;
    readonly timezone?: string | undefined;
    readonly aliases?: readonly string[] | undefined;
    readonly sessionId?: string | undefined;
  }): OwnerProfile {
    this.assertNotExposed(input.sessionId);
    const extra = this.extraSecrets();
    const displayName = redactLocalText(input.displayName.trim(), extra);
    if (!displayName) throw new Error('displayName cannot be empty');
    const email = input.email?.trim() ? redactLocalText(input.email.trim(), extra) : undefined;
    const phone = input.phone?.trim() ? redactLocalText(input.phone.trim(), extra) : undefined;
    const timezone = input.timezone?.trim() ? redactLocalText(input.timezone.trim(), extra) : undefined;
    const aliases = [...new Set((input.aliases ?? []).map((a) => redactLocalText(a.trim(), extra)).filter(Boolean))];
    const updatedAt = Date.now();
    this.db.query(`
      INSERT INTO mod_owner_profile (id, display_name, email, phone, timezone, aliases_json, updated_at)
      VALUES (1, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        display_name = excluded.display_name,
        email = excluded.email,
        phone = excluded.phone,
        timezone = excluded.timezone,
        aliases_json = excluded.aliases_json,
        updated_at = excluded.updated_at
    `).run(displayName, email ?? null, phone ?? null, timezone ?? null, JSON.stringify(aliases), updatedAt);
    return {
      displayName,
      ...(email !== undefined ? { email } : {}),
      ...(phone !== undefined ? { phone } : {}),
      ...(timezone !== undefined ? { timezone } : {}),
      aliases,
      updatedAt,
    };
  }

  get(): OwnerProfile | null {
    const r = this.db.query<
      { display_name: string; email: string | null; phone: string | null; timezone: string | null; aliases_json: string; updated_at: number },
      []
    >('SELECT * FROM mod_owner_profile WHERE id = 1').get();
    if (!r) return null;
    return {
      displayName: r.display_name,
      ...(r.email ? { email: r.email } : {}),
      ...(r.phone ? { phone: r.phone } : {}),
      ...(r.timezone ? { timezone: r.timezone } : {}),
      aliases: JSON.parse(r.aliases_json) as string[],
      updatedAt: r.updated_at,
    };
  }

  ownerNames(): string[] {
    const p = this.get();
    if (!p) return [];
    return [p.displayName, ...p.aliases].filter(Boolean);
  }

  addNote(input: {
    readonly section: OwnerNoteSection;
    readonly text: string;
    readonly disclosure?: OwnerDisclosurePolicy | undefined;
    readonly provenance?: string | undefined;
    readonly sessionId?: string | undefined;
  }): OwnerProfileNote {
    this.assertNotExposed(input.sessionId);
    const extra = this.extraSecrets();
    const id = `onote_${randomUUID().slice(0, 10)}`;
    const text = redactLocalText(input.text.trim(), extra);
    if (!text) throw new Error('Owner note text cannot be empty');
    const isAddress = input.section === 'addresses' || isPostalAddressText(text);
    const defaultDisclosure: OwnerDisclosurePolicy = input.section === 'preferences' ? 'open' : 'closed';
    // Postal addresses and `addresses` section notes are ALWAYS forced to `closed` disclosure (cannot be overridden to `open`).
    // All non-preference sections (`relationships`, `routines`, `work`, `general`, `addresses`) default to `closed`.
    const disclosure: OwnerDisclosurePolicy = isAddress ? 'closed' : (input.disclosure ?? defaultDisclosure);
    const provenance = input.provenance ? redactLocalText(input.provenance.trim(), extra) : undefined;
    const createdAt = Date.now();
    this.db.query(
      'INSERT INTO mod_owner_profile_notes (id, section, text, disclosure, provenance, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, input.section, text, disclosure, provenance ?? null, createdAt);
    return { id, section: input.section, text, disclosure, ...(provenance ? { provenance } : {}), createdAt };
  }

  listNotes(options?: { readonly section?: OwnerNoteSection | undefined; readonly includeDeleted?: boolean | undefined }): OwnerProfileNote[] {
    const rows = this.db.query<
      { id: string; section: string; text: string; disclosure: string; provenance: string | null; deleted_at: number | null; created_at: number },
      [string | null, string | null]
    >(
      `SELECT * FROM mod_owner_profile_notes
       WHERE (? IS NULL OR section = ?) ${options?.includeDeleted ? '' : 'AND deleted_at IS NULL'}
       ORDER BY created_at DESC, rowid DESC LIMIT 200`,
    ).all(options?.section ?? null, options?.section ?? null);
    return rows.map((r) => ({
      id: r.id,
      section: r.section as OwnerNoteSection,
      text: r.text,
      disclosure: r.disclosure as OwnerDisclosurePolicy,
      ...(r.provenance ? { provenance: r.provenance } : {}),
      ...(r.deleted_at !== null ? { deletedAt: r.deleted_at } : {}),
      createdAt: r.created_at,
    }));
  }

  /** Soft-delete the most recent note (or a specific note by ID) for instant `owner.undo`. */
  undoNote(noteId?: string, sessionId?: string): { readonly undoneId: string | null } {
    this.assertNotExposed(sessionId);
    const targetId = noteId
      ?? this.db.query<{ id: string }, []>(
        'SELECT id FROM mod_owner_profile_notes WHERE deleted_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1',
      ).get()?.id;
    if (!targetId) return { undoneId: null };
    const changed = this.db.query('UPDATE mod_owner_profile_notes SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL')
      .run(Date.now(), targetId).changes;
    return { undoneId: changed > 0 ? targetId : null };
  }

  /**
   * Build a prompt context block respecting `open` vs `closed` disclosure:
   * - When `disclosure === 'closed'` (including externally exposed or non-owner sessions),
   *   withholds ALL personal owner profile fields (`timezone`, identity, preference notes,
   *   and closed notes) and returns an empty string, even if `includeIdentity` or
   *   `includeClosedNotes` is passed.
   * - When `disclosure === 'open'` (default on clean owner turns), emits ONLY open-tier
   *   fields (`timezone` and `open` preference notes) — NEVER bulk-injecting closed-tier
   *   contact PII (`displayName`, `email`, `phone`) or closed notes unless explicitly
   *   requested via `includeIdentity: true` / `includeClosedNotes: true` for direct admin
   *   inspection.
   */
  buildOwnerContextBlock(options?: {
    readonly disclosure?: OwnerDisclosurePolicy | undefined;
    readonly includeClosedNotes?: boolean | undefined;
    readonly includeIdentity?: boolean | undefined;
  }): string {
    const policy = options?.disclosure ?? 'open';
    if (policy === 'closed') {
      return '';
    }
    const includeIdentity = Boolean(options?.includeIdentity);
    const profile = this.get();
    const lines: string[] = [];
    if (profile) {
      if (includeIdentity) {
        lines.push(`Owner: ${profile.displayName}`);
      }
      if (profile.timezone) lines.push(`Timezone: ${profile.timezone}`);
      if (includeIdentity) {
        if (profile.email) lines.push(`Email: ${profile.email}`);
        if (profile.phone) lines.push(`Phone: ${profile.phone}`);
      }
    }
    const notes = this.listNotes();
    for (const n of notes) {
      if (n.disclosure === 'closed' && !options?.includeClosedNotes) {
        continue;
      }
      lines.push(`[${n.section}] ${n.text}`);
    }
    return lines.join('\n');
  }

  private isSessionReadRestricted(sessionId?: string): { readonly blankOrMismatch: boolean; readonly exposed: boolean } {
    const normalized = normalizeSessionId(sessionId);
    if (sessionId !== undefined && normalized === undefined) {
      return { blankOrMismatch: true, exposed: true };
    }
    const callerSessionId = normalizeSessionId(this.options?.resolveCallerSessionId?.());
    if (callerSessionId !== undefined && normalized !== undefined && normalized !== callerSessionId) {
      return { blankOrMismatch: true, exposed: true };
    }
    const effectiveSessionId = normalized ?? callerSessionId;
    if (!effectiveSessionId) {
      return { blankOrMismatch: false, exposed: Boolean(this.options?.exposure?.hasAnyExposed()) };
    }
    if (this.options?.isNonOwnerSession?.(effectiveSessionId) || this.isExposedSession(effectiveSessionId)) {
      return { blankOrMismatch: false, exposed: true };
    }
    const hasSessionVerifier = this.options?.isKnownSession !== undefined || this.hasSessionsTable();
    if (this.options?.exposure?.hasAnyExposed() && !this.isVerifiedSession(effectiveSessionId)) {
      return { blankOrMismatch: false, exposed: true };
    }
    if (hasSessionVerifier && !this.isVerifiedSession(effectiveSessionId)) {
      return { blankOrMismatch: false, exposed: true };
    }
    return { blankOrMismatch: false, exposed: false };
  }

  /**
   * Session-aware owner context block that dynamically downgrades to `closed` disclosure
   * whenever `sessionId` is externally exposed, non-owner, or unverified during active exposure.
   */
  buildContextBlockForSession(
    sessionId?: string,
    options?: {
      readonly disclosure?: OwnerDisclosurePolicy | undefined;
      readonly includeClosedNotes?: boolean | undefined;
      readonly includeIdentity?: boolean | undefined;
    },
  ): string {
    const state = this.isSessionReadRestricted(sessionId);
    if (state.blankOrMismatch) {
      return '';
    }
    const exposed = state.exposed;
    return this.buildOwnerContextBlock({
      disclosure: exposed ? 'closed' : (options?.disclosure ?? 'open'),
      includeClosedNotes: exposed ? false : options?.includeClosedNotes,
      includeIdentity: exposed ? false : options?.includeIdentity,
    });
  }

  /**
   * Session-aware sanitizer for legacy `owner.profileMarkdown`:
   * enforces `closed` disclosure on non-owner, unverified, or externally exposed sessions and strips
   * stored owner identity strings + identifying contact lines unless `includeIdentity: true`.
   */
  sanitizeLegacyProfileMarkdownForSession(
    markdown: string,
    sessionId?: string,
    options?: {
      readonly disclosure?: OwnerDisclosurePolicy | undefined;
      readonly includeIdentity?: boolean | undefined;
    },
  ): string {
    const state = this.isSessionReadRestricted(sessionId);
    if (state.blankOrMismatch) {
      return '';
    }
    const exposed = state.exposed;
    const effectiveDisclosure: OwnerDisclosurePolicy = exposed ? 'closed' : (options?.disclosure ?? 'open');
    const profile = this.get();
    const identityValues = profile
      ? [
          profile.displayName,
          ...profile.aliases,
          ...(profile.email ? [profile.email] : []),
          ...(profile.phone ? [profile.phone] : []),
        ]
      : [];
    return sanitizeLegacyProfileMarkdown(markdown, effectiveDisclosure, {
      includeIdentity: exposed ? false : options?.includeIdentity,
      identityValues,
      secretValues: this.extraSecrets(),
    });
  }

  /**
   * Classify a candidate note with System One batteries (when configured) and add it,
   * forcing `closed` disclosure if either regex or `postalAddressBattery` detects a postal address
   * or if `postalAddressBattery` abstains/fails (fail-closed protection for non-US addresses).
   */
  async addNoteClassified(input: {
    readonly section: OwnerNoteSection;
    readonly text: string;
    readonly disclosure?: OwnerDisclosurePolicy | undefined;
    readonly provenance?: string | undefined;
    readonly sessionId?: string | undefined;
  }): Promise<OwnerProfileNote & { readonly classification?: { readonly isProfileFact: boolean; readonly isPostalAddress: boolean; readonly postalAddressUncertain?: boolean | undefined } | undefined }> {
    this.assertNotExposed(input.sessionId);
    const classification = this.options?.judgmentPort?.()
      ? await this.classifyNoteCandidate(input.text)
      : undefined;
    const effectiveDisclosure: OwnerDisclosurePolicy | undefined =
      classification?.isPostalAddress || classification?.postalAddressUncertain
        ? 'closed'
        : input.disclosure;
    const note = this.addNote({
      ...input,
      ...(effectiveDisclosure !== undefined ? { disclosure: effectiveDisclosure } : {}),
    });
    return {
      ...note,
      ...(classification ? { classification } : {}),
    };
  }

  async classifyNoteCandidate(
    text: string,
    options?: { readonly signal?: AbortSignal | undefined },
  ): Promise<{ readonly isProfileFact: boolean; readonly isPostalAddress: boolean; readonly postalAddressUncertain?: boolean | undefined }> {
    const safeText = redactLocalText(text, this.extraSecrets());
    let isPostalAddress = isPostalAddressText(safeText);
    let postalAddressUncertain = false;
    let isProfileFact = safeText.trim().length >= 8;
    const port = this.options?.judgmentPort?.();
    if (port) {
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new Error('Owner profile note classification timed out')),
        NOTE_CLASSIFICATION_TIMEOUT_MS,
      );
      (timer as unknown as { unref?: () => void }).unref?.();
      const onCallerAbort = (): void => controller.abort(options?.signal?.reason);
      if (options?.signal) {
        if (options.signal.aborted) controller.abort(options.signal.reason);
        else options.signal.addEventListener('abort', onCallerAbort, { once: true });
      }
      try {
        try {
          const p = await profilePersonLineBattery.run(
            port,
            { line: safeText },
            { site: 'mod-owner-profile.person-line', signal: controller.signal },
          );
          if (p.readings.is_profile_fact.outcome === 'act') {
            isProfileFact = p.readings.is_profile_fact.verdict === 'yes';
          }
        } catch { /* fallback to heuristic */ }
        try {
          const a = await postalAddressBattery.run(
            port,
            { text: safeText },
            { site: 'mod-owner-profile.postal-address', signal: controller.signal },
          );
          if (a.readings.is_postal_address.outcome === 'act') {
            isPostalAddress = isPostalAddress || a.readings.is_postal_address.verdict === 'yes';
          } else {
            // Battery abstained/escalated: fail closed so non-US postal addresses cannot leak as `open`.
            postalAddressUncertain = true;
          }
        } catch {
          // Battery failed/timed out: fail closed so non-US postal addresses cannot leak as `open`.
          postalAddressUncertain = true;
        }
      } finally {
        clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onCallerAbort);
      }
    }
    return {
      isProfileFact,
      isPostalAddress,
      ...(postalAddressUncertain ? { postalAddressUncertain: true } : {}),
    };
  }

  exportMaskValues(): string[] {
    const p = this.get();
    const base = p ? [p.displayName, ...(p.email ? [p.email] : []), ...(p.phone ? [p.phone] : []), ...p.aliases] : [];
    const closedNotes = this.db
      .query<{ text: string }, []>(
        "SELECT text FROM mod_owner_profile_notes WHERE deleted_at IS NULL AND disclosure = 'closed'",
      )
      .all()
      .map((r) => r.text);
    return [...new Set([...base, ...closedNotes])].filter((v) => v.length >= 2);
  }

  anonymizeForExport(text: string): string {
    let osUser: string | undefined;
    try { osUser = userInfo().username; } catch { /* ignore */ }
    const extra = this.extraSecrets();
    return redactExportText(text, {
      homeDirectory: homedir(),
      ...(osUser ? { userName: osUser } : {}),
      profileValues: this.exportMaskValues(),
      ...(extra ? { secretValues: extra } : {}),
    });
  }
}

export function createOwnerProfileModule(
  db: Database,
  onStoreReady?: (store: OwnerProfileStore | null) => void,
  options?: OwnerProfileStoreOptions,
): GoodVibesModule {
  let store: OwnerProfileStore | null = null;
  const getStore = (): OwnerProfileStore => {
    if (!store) store = new OwnerProfileStore(db, options);
    return store;
  };
  return defineModule({
    manifest: {
      id: 'mod-owner-profile',
      name: 'Owner Profile & Export Masking',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Store operator identity, sectioned notes with undo & open/closed disclosure, untrusted-turn write guard, and export masking',
      capabilities: ['owner.get', 'owner.update', 'owner.notes.add', 'owner.notes.list', 'owner.notes.classify', 'owner.undo', 'owner.contextBlock', 'owner.anonymize'],
    },
    setup(ctx) {
      onStoreReady?.(getStore());
      ctx.registerRpc({
        method: 'owner.get',
        riskClass: 'admin',
        description: 'Read owner profile',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ profile: getStore().get() }),
      });
      ctx.registerRpc({
        method: 'owner.update',
        riskClass: 'admin',
        description: 'Update owner profile (refuses writes from externally exposed sessions)',
        inputSchema: z.object({
          displayName: z.string().trim().min(1),
          email: z.string().optional(),
          phone: z.string().optional(),
          timezone: z.string().optional(),
          aliases: z.array(z.string()).optional(),
          sessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => getStore().update(p),
      });
      ctx.registerRpc({
        method: 'owner.notes.add',
        riskClass: 'admin',
        description: 'Add a sectioned owner profile note (postal addresses auto-classified as closed disclosure)',
        inputSchema: z.object({
          section: z.enum(['preferences', 'relationships', 'routines', 'work', 'addresses', 'general']).default('general'),
          text: z.string().min(1),
          disclosure: z.enum(['open', 'closed']).optional(),
          provenance: z.string().optional(),
          sessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => getStore().addNoteClassified({ ...p, section: p.section ?? 'general' }),
      });
      ctx.registerRpc({
        method: 'owner.notes.classify',
        riskClass: 'admin',
        description: 'Classify a candidate note using profilePersonLineBattery and postalAddressBattery',
        inputSchema: z.object({ text: z.string().min(1) }),
        handler: async (p) => getStore().classifyNoteCandidate(p.text),
      });
      ctx.registerRpc({
        method: 'owner.notes.list',
        riskClass: 'admin',
        description: 'List active sectioned owner profile notes',
        inputSchema: z.object({
          section: z.enum(['preferences', 'relationships', 'routines', 'work', 'addresses', 'general']).optional(),
          includeDeleted: z.boolean().optional(),
        }).optional(),
        handler: async (p) => ({ notes: getStore().listNotes(p) }),
      });
      ctx.registerRpc({
        method: 'owner.undo',
        riskClass: 'admin',
        description: 'Undo (soft-delete) the most recent owner profile note or a specific note by ID',
        inputSchema: z.object({ noteId: z.string().trim().min(1).optional(), sessionId: z.string().trim().min(1).optional() }).optional(),
        handler: async (p) => getStore().undoNote(p?.noteId, p?.sessionId),
      });
      ctx.registerRpc({
        method: 'owner.contextBlock',
        riskClass: 'admin',
        description: 'Build an owner prompt context block respecting open/closed disclosure and live session exposure',
        inputSchema: z.object({
          disclosure: z.enum(['open', 'closed']).optional(),
          includeClosedNotes: z.boolean().optional(),
          includeIdentity: z.boolean().optional(),
          sessionId: z.string().trim().min(1).optional(),
        }).optional(),
        handler: async (p) => ({
          block: getStore().buildContextBlockForSession(p?.sessionId, {
            disclosure: p?.disclosure,
            includeClosedNotes: p?.includeClosedNotes,
            includeIdentity: p?.includeIdentity,
          }),
        }),
      });
      ctx.registerRpc({
        method: 'owner.anonymize',
        riskClass: 'admin',
        description: 'Anonymize text using export-tier owner profile masking',
        inputSchema: z.object({ text: z.string() }),
        handler: async (p) => ({ anonymized: getStore().anonymizeForExport(p.text) }),
      });
    },
    dispose() {
      onStoreReady?.(null);
      store = null;
    },
  });
}
