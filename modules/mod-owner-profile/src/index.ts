import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { homedir, userInfo } from 'node:os';
import { z } from 'zod';
import {
  type AssistantPicture, AssistantPictureSchema, chatsOf, defineModule, type GoodVibesModule, isTimeZone, linkAddress, MOD_OWNER_PROFILE_DDL,
  type ModuleContext, type SharedListHandle, type ShareList, textPiece, userTimeZone,
} from '@goodvibes/contracts';
import { CALL_LIMIT_MS, withCallLimit, type JudgmentPort } from '@goodvibes/judgment';
import { redactExportText } from '@goodvibes/redaction';
import { postalAddressBattery, profilePersonLineBattery } from './batteries.ts';
import { sharedProfile, type OwnerPicture, type ProfileFields, type SharedNote } from './shared-profile.ts';

export * from './batteries.ts';

export type OwnerNoteSection = 'preferences' | 'relationships' | 'routines' | 'work' | 'addresses' | 'general';
export type OwnerDisclosurePolicy = 'open' | 'closed';

export interface OwnerProfile {
  readonly displayName?: string | undefined;
  readonly email?: string | undefined;
  readonly phone?: string | undefined;
  /** As the owner wrote it. It can be words such as "Berlin in summer, Lisbon in winter", which only the agent understands. */
  readonly timezone?: string | undefined;
  readonly aliases: readonly string[];
  /** A few words about themselves. */
  readonly bio?: string | undefined;
  /** The addresses of their pages elsewhere. */
  readonly links: readonly string[];
  /** The id of the picture, another one for each. */
  readonly picture?: string | undefined;
  readonly updatedAt: number;
}

type ProfileChange = Omit<ProfileFields | Parameters<OwnerProfileStore['update']>[0], 'links' | 'picture'> & {
  readonly links?: readonly string[] | undefined;
  readonly picture?: OwnerPicture | null | undefined;
};

/** The profile as the apps show it. */
export interface ShownOwnerProfile extends OwnerProfile {
  /** The time zone that schedules, dates and spending limits go by, when none can be read from `timezone`. */
  readonly clockZone?: string | undefined;
}

const shownProfile = (profile: OwnerProfile): ShownOwnerProfile =>
  profile.timezone !== undefined && !isTimeZone(profile.timezone) ? { ...profile, clockZone: userTimeZone(profile.timezone) } : profile;

export interface OwnerProfileNote {
  readonly id: string;
  readonly section: OwnerNoteSection;
  readonly text: string;
  readonly disclosure: OwnerDisclosurePolicy;
  readonly provenance?: string | undefined;
  readonly deletedAt?: number | undefined;
  readonly createdAt: number;
}

interface NoteRow {
  readonly id: string;
  readonly section: string;
  readonly text: string;
  readonly disclosure: string;
  readonly provenance: string | null;
  readonly deleted_at: number | null;
  readonly created_at: number;
}

interface NoteFilter {
  readonly section?: OwnerNoteSection | undefined;
  /** Only those the agent is told, or only those it isn't. */
  readonly disclosure?: OwnerDisclosurePolicy | undefined;
  readonly includeDeleted?: boolean | undefined;
}

const NOTES_PER_CALL = 200;
const MOST_NOTES_PER_CALL = 1_000;
/** What the notes may take of the agent's instructions, in bytes. They hold all notes of a person many times over. */
const MOST_BYTES_TOLD = 100_000;
/** The same for a model that reads very little at once. */
const LEAST_BYTES_TOLD = 8_000;
/** Of a longer note the agent gets the beginning at first, when not all of them have room whole. */
const LONG_NOTE_CHARS = 2_000;
const TOOL_ANSWER_CHARS = 40_000;
const NOTES_TOOL = 'owner_notes_list';

const asNote = (row: NoteRow): OwnerProfileNote => ({
  id: row.id,
  section: row.section as OwnerNoteSection,
  text: row.text,
  disclosure: row.disclosure as OwnerDisclosurePolicy,
  ...(row.provenance ? { provenance: row.provenance } : {}),
  ...(row.deleted_at !== null ? { deletedAt: row.deleted_at } : {}),
  createdAt: row.created_at,
});

const asLine = (section: string, text: string): string => `[${section}] ${text}`;
/** What a line has beside the section and the text, with the line break. */
const LINE_FRAME_BYTES = 4;
/** The beginning of a long note, with how the agent reads the rest: with its tool, or in the file that holds all notes. */
const asShortLine = ({ id, section, text }: OwnerProfileNote, file?: string): string =>
  asLine(section, textPiece(text, 0, LONG_NOTE_CHARS, (next) => (
    file === undefined ? `The rest: \`${NOTES_TOOL}\` with id ${id} and offset ${next}.` : `The whole note is in ${file}.`
  )));

const bytesOf = (notes: readonly { readonly bytes: number }[]): number => notes.reduce((sum, { bytes }) => sum + bytes, 0);

function whereOf({ section, disclosure, includeDeleted }: NoteFilter): { readonly where: string; readonly values: string[] } {
  const parts = [
    ...(includeDeleted ? [] : ['deleted_at IS NULL']),
    ...(section ? ['section = ?'] : []),
    ...(disclosure ? ['disclosure = ?'] : []),
  ];
  return {
    where: parts.length > 0 ? `WHERE ${parts.join(' AND ')}` : '',
    values: [...(section ? [section] : []), ...(disclosure ? [disclosure] : [])],
  };
}

const POSTAL_ADDRESS_RE = /\b\d{1,6}(?:\s+[A-Za-z0-9.'-]{1,40}){1,6}\s+(?:st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|ct|court|way|pl|place|pkwy|parkway|cir|circle|hwy|highway|terrace)\b/i;
const PO_BOX_RE = /\b(?:P\.?\s*O\.?\s*Box|Postfach|Bo[îi]te\s+Postale|Apartado\s+Postal)\s+\d{1,12}\b/i;
const INTL_STREET_PREFIX_RE = /\b(?:rue|avenue|boulevard|calle|carrer|via|viale|piazza|corso|avenida|travessa|rua|ul\.|ulica)\s+(?:de(?:l|la|s)?\s+|du\s+|d['’])?[A-Za-zÀ-ÿ0-9.'-]{2,40}(?:\s+[A-Za-zÀ-ÿ0-9.'-]{1,30}){0,4}[,\s]+\d{1,5}[A-Za-z]?\b|\b\d{1,5}[A-Za-z]?[,\s]+(?:rue|avenue|boulevard|calle|carrer|via|viale|piazza|corso|avenida|rua)\s+[A-Za-zÀ-ÿ0-9.'-]{2,40}\b/i;
const INTL_STREET_SUFFIX_RE = /\b[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'-]{2,40}(?:stra(?:ß|ss)e|gasse|platz|weg|allee|straat|laan|gatan|gränd|veien|gate|dori|chome)\s+\d{1,5}[A-Za-z]?\b/i;
const UK_POSTCODE_RE = /\b(?:[A-PR-UWYZ][A-HK-Y]?\d[A-Z\d]?)\s+\d[ABD-HJLNP-UW-Z]{2}\b/;
const CA_POSTCODE_RE = /\b[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z]\s+\d[ABCEGHJ-NPRSTV-Z]\d\b/;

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
  const text = markdown.replace(/\r\n?/g, '\n');
  if (!text.trim()) {
    return '';
  }
  if (options?.includeIdentity === true) {
    return text.trim();
  }

  const identityValues = options?.identityValues ?? [];
  const rawLines = text.split('\n');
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
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  /** Verify a caller-supplied sessionId is a real, active session (falls back to DB `sessions` table when present). */
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  /** Optional trusted caller session resolver (e.g. continuation-scoped or active-turn session) that cannot be spoofed via params. */
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
  readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
}

export class OwnerProfileStore {
  /** Called when the profile or a note changes. */
  onListChanged: (() => void) | undefined;
  /** Which chats may change the profile, and whose agent may read the notes with its tool. */
  readonly chats: ReturnType<typeof chatsOf>;

  constructor(
    private readonly db: Database,
    private readonly options?: OwnerProfileStoreOptions,
  ) {
    this.db.exec(MOD_OWNER_PROFILE_DDL);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_owner_profile_notes (
        id TEXT PRIMARY KEY,
        section TEXT NOT NULL,
        text TEXT NOT NULL,
        disclosure TEXT NOT NULL DEFAULT 'closed',
        provenance TEXT,
        deleted_at INTEGER,
        created_at INTEGER NOT NULL
      );
    `);
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_owner_notes_section ON mod_owner_profile_notes(section, created_at DESC)');
    // What is on the profile beside the details above. The picture lies apart from its id, which is read far more often.
    this.db.exec('CREATE TABLE IF NOT EXISTS mod_owner_profile_page (name TEXT PRIMARY KEY, value_json TEXT NOT NULL) WITHOUT ROWID');
    this.chats = chatsOf({
      ...options,
      // Without a chat it is the owner who writes.
      isNonOwnerSession: (id) => id !== '' && options?.isNonOwnerSession?.(id) === true,
      isKnownSession: (id) => this.isKnown(id),
    }, 'your profile');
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

  private isKnown(sessionId: string): boolean {
    if (this.options?.isKnownSession) return this.options.isKnownSession(sessionId);
    if (!this.hasSessionsTable()) return true;
    try {
      const row = this.db.query<{ status: string }, [string]>(
        'SELECT status FROM sessions WHERE id = ?',
      ).get(sessionId);
      return row !== null && row.status !== 'closed';
    } catch {
      return false;
    }
  }

  /** Change the given fields only: a field left out keeps its stored value, an empty one is cleared. */
  update(input: {
    readonly displayName?: string | undefined;
    readonly email?: string | undefined;
    readonly phone?: string | undefined;
    readonly timezone?: string | undefined;
    readonly aliases?: readonly string[] | undefined;
    readonly bio?: string | undefined;
    readonly links?: readonly string[] | undefined;
    readonly sessionId?: string | undefined;
  }): OwnerProfile {
    this.chats.ofCall(input.sessionId);
    const links = input.links?.filter((link) => link.trim() !== '').map((link) => {
      const address = linkAddress(link);
      if (address === undefined) throw new Error(`"${link.trim()}" is no web address. Write one like github.com/name.`);
      return address;
    });
    const profile = this.fill({ ...input, links });
    this.onListChanged?.();
    return profile;
  }

  picture(): OwnerPicture | undefined {
    const id = this.onPage<string>('pictureId');
    const picture = id === undefined ? undefined : this.onPage<AssistantPicture>('picture');
    return id !== undefined && picture ? { id, ...picture } : undefined;
  }

  /** `null` takes it away. */
  setPicture(picture: AssistantPicture | null): OwnerProfile {
    const profile = this.fill({ picture: picture && { id: randomUUID(), type: picture.type, base64: picture.base64 } });
    this.onListChanged?.();
    return profile;
  }

  private onPage<T>(name: string): T | undefined {
    const row = this.db.query<{ value: string }, [string]>('SELECT value_json AS value FROM mod_owner_profile_page WHERE name = ?').get(name);
    return row ? JSON.parse(row.value) as T : undefined;
  }

  /** `undefined` takes it away. */
  private putOnPage(name: string, value: unknown): void {
    if (value === undefined) this.db.query('DELETE FROM mod_owner_profile_page WHERE name = ?').run(name);
    else this.db.query('INSERT OR REPLACE INTO mod_owner_profile_page (name, value_json) VALUES (?, ?)').run(name, JSON.stringify(value));
  }

  /** The same for what comes from another machine of the group. */
  fill(input: ProfileChange): OwnerProfile {
    return this.db.transaction(() => this.change(input))();
  }

  private change(input: ProfileChange): OwnerProfile {
    if (input.bio !== undefined) this.putOnPage('bio', input.bio.trim() || undefined);
    if (input.links !== undefined) this.putOnPage('links', input.links.length > 0 ? [...new Set(input.links)] : undefined);
    if (input.picture !== undefined) {
      this.putOnPage('pictureId', input.picture?.id);
      this.putOnPage('picture', input.picture ? { type: input.picture.type, base64: input.picture.base64 } : undefined);
    }
    const stored = this.get();
    const field = (value: string | undefined, kept: string | undefined): string | undefined =>
      value === undefined ? kept : (value.trim() || undefined);
    const displayName = field(input.displayName, stored?.displayName);
    const email = field(input.email, stored?.email);
    const phone = field(input.phone, stored?.phone);
    const timezone = field(input.timezone, stored?.timezone);
    const aliases = input.aliases === undefined
      ? [...(stored?.aliases ?? [])]
      : [...new Set(input.aliases.map((a) => a.trim()).filter(Boolean))];
    const updatedAt = Date.now();
    // The column of the name takes no NULL, so an empty text stands for no name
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
    `).run(displayName ?? '', email ?? null, phone ?? null, timezone ?? null, JSON.stringify(aliases), updatedAt);
    return this.get()!;
  }

  get(): OwnerProfile | null {
    const r = this.db.query<
      { display_name: string; email: string | null; phone: string | null; timezone: string | null; aliases_json: string; updated_at: number },
      []
    >('SELECT * FROM mod_owner_profile WHERE id = 1').get();
    if (!r) return null;
    const bio = this.onPage<string>('bio');
    const picture = this.onPage<string>('pictureId');
    return {
      ...(bio !== undefined ? { bio } : {}),
      links: this.onPage<string[]>('links') ?? [],
      ...(picture !== undefined ? { picture } : {}),
      ...(r.display_name ? { displayName: r.display_name } : {}),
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
    return [...(p.displayName ? [p.displayName] : []), ...p.aliases].filter(Boolean);
  }

  addNote(input: {
    readonly section: OwnerNoteSection;
    readonly text: string;
    readonly disclosure?: OwnerDisclosurePolicy | undefined;
    readonly provenance?: string | undefined;
    readonly sessionId?: string | undefined;
  }): OwnerProfileNote {
    this.chats.ofCall(input.sessionId);
    const id = `onote_${randomUUID().slice(0, 10)}`;
    const text = input.text.trim();
    if (!text) throw new Error('Owner note text cannot be empty');
    const isAddress = input.section === 'addresses' || isPostalAddressText(text);
    const defaultDisclosure: OwnerDisclosurePolicy = input.section === 'preferences' ? 'open' : 'closed';
    // Postal addresses and `addresses` section notes are ALWAYS forced to `closed` disclosure (cannot be overridden to `open`).
    // All non-preference sections (`relationships`, `routines`, `work`, `general`, `addresses`) default to `closed`.
    const disclosure: OwnerDisclosurePolicy = isAddress ? 'closed' : (input.disclosure ?? defaultDisclosure);
    const provenance = input.provenance?.trim();
    const createdAt = Date.now();
    this.db.query(
      'INSERT INTO mod_owner_profile_notes (id, section, text, disclosure, provenance, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, input.section, text, disclosure, provenance ?? null, createdAt);
    this.onListChanged?.();
    return { id, section: input.section, text, disclosure, ...(provenance ? { provenance } : {}), createdAt };
  }

  /** One page of the notes, the newest first, and how many there are in all. */
  pageOfNotes(
    { limit = NOTES_PER_CALL, offset = 0, ...which }: NoteFilter & { readonly limit?: number | undefined; readonly offset?: number | undefined } = {},
  ): { readonly notes: readonly OwnerProfileNote[]; readonly total: number } {
    const { where, values } = whereOf(which);
    const total = this.db.query<{ c: number }, string[]>(`SELECT COUNT(*) AS c FROM mod_owner_profile_notes ${where}`).get(...values)?.c ?? 0;
    // Sorted without the texts, which can be long
    const rows = this.db.query<NoteRow, (string | number)[]>(
      `SELECT * FROM mod_owner_profile_notes
       WHERE rowid IN (SELECT rowid FROM mod_owner_profile_notes ${where} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?)
       ORDER BY created_at DESC, rowid DESC`,
    ).all(...values, limit, offset);
    return { notes: rows.map(asNote), total };
  }

  /** A note the agent is told, by its id. */
  openNote(id: string): OwnerProfileNote | undefined {
    const row = this.db.query<NoteRow, [string]>(
      "SELECT * FROM mod_owner_profile_notes WHERE id = ? AND deleted_at IS NULL AND disclosure = 'open'",
    ).get(id);
    return row ? asNote(row) : undefined;
  }

  /** How long each of the notes is, the newest first. */
  private lengthsOf(which: NoteFilter): readonly { readonly chars: number; readonly bytes: number }[] {
    const { where, values } = whereOf(which);
    return this.db.query<{ chars: number; bytes: number }, string[]>(
      `SELECT LENGTH(text) AS chars, LENGTH(section) + LENGTH(CAST(text AS BLOB)) + ${LINE_FRAME_BYTES} AS bytes
       FROM mod_owner_profile_notes ${where} ORDER BY created_at DESC, rowid DESC`,
    ).all(...values);
  }

  /** What the notes may take of the instructions of a model that reads `window` tokens at once: with a byte for each, about a quarter of that. */
  bytesToldTo(window = MOST_BYTES_TOLD): number {
    return Math.max(LEAST_BYTES_TOLD, Math.min(MOST_BYTES_TOLD, window));
  }

  /** Whether every note the agent is told stands whole in its instructions, without `room` whatever its model. */
  hasRoomForAll(room = LEAST_BYTES_TOLD): boolean {
    return bytesOf(this.lengthsOf({ disclosure: 'open' })) <= room;
  }

  /**
   * The notes as lines, the newest first. When they take more than `room` bytes, what is left out is named, and how the
   * agent reads it: with its tool, or in `file`.
   */
  private noteLines(which: NoteFilter, room: number, file?: string): string[] {
    const lengths = this.lengthsOf(which);
    const areWhole = bytesOf(lengths) <= room;
    let left = room;
    const firstWithoutRoom = areWhole ? -1 : lengths.findIndex(({ chars, bytes }) => {
      left -= bytes * Math.min(1, LONG_NOTE_CHARS / Math.max(1, chars));
      return left < 0;
    });
    const told = firstWithoutRoom < 0 ? lengths.length : firstWithoutRoom;
    const lines = this.pageOfNotes({ ...which, limit: told }).notes.map((note) => (areWhole ? asLine(note.section, note.text) : asShortLine(note, file)));
    if (told === lengths.length) return lines;
    return [
      ...lines,
      `[These are the newest ${told} of ${lengths.length} notes about the user. The others count just as much: unless you know them already, `
        + `read them ${file === undefined ? `with \`${NOTES_TOOL}\` from offset ${told} on` : `in ${file}`} before you answer.]`,
    ];
  }

  /**
   * Undoes the last change of the notes: one that was added or brought back last is deleted, one that was deleted last is
   * back. With an id that note is deleted. The answer has the note as it is now.
   */
  undoNote(noteId?: string, sessionId?: string): { readonly undoneId: string | null; readonly note?: OwnerProfileNote | undefined } {
    this.chats.ofCall(sessionId);
    const change = this.db.transaction(() => {
      const last = noteId === undefined ? this.lastChange() : { id: noteId, isGone: false };
      if (!last || !(last.isGone ? this.bringBack(last.id) : this.deleteNote(last.id))) return undefined;
      return this.db.query<NoteRow, [string]>('SELECT * FROM mod_owner_profile_notes WHERE id = ?').get(last.id) ?? undefined;
    })();
    if (!change) return { undoneId: null };
    this.onListChanged?.();
    return { undoneId: change.id, note: asNote(change) };
  }

  /** The note that was added, deleted or brought back last. */
  private lastChange(): { readonly id: string; readonly isGone: boolean } | undefined {
    type Change = { readonly id: string; readonly at: number };
    const added = this.db.query<Change, []>(
      'SELECT id, created_at AS at FROM mod_owner_profile_notes WHERE deleted_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1',
    ).get();
    const deleted = this.db.query<Change, []>(
      'SELECT id, deleted_at AS at FROM mod_owner_profile_notes WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, rowid DESC LIMIT 1',
    ).get();
    const back = this.onPage<Change>('noteBroughtBack');
    const isBackHere = back !== undefined
      && this.db.query('SELECT 1 FROM mod_owner_profile_notes WHERE id = ? AND deleted_at IS NULL').get(back.id) !== null;
    const here = isBackHere && back.at >= (added?.at ?? 0) ? back : added;
    if (deleted && deleted.at >= (here?.at ?? 0)) return { id: deleted.id, isGone: true };
    return here ? { id: here.id, isGone: false } : undefined;
  }

  private bringBack(id: string): boolean {
    this.putOnPage('noteBroughtBack', { id, at: Date.now() });
    return this.db.query('UPDATE mod_owner_profile_notes SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL').run(id).changes > 0;
  }

  deleteNote(id: string): boolean {
    return this.db.query('UPDATE mod_owner_profile_notes SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').run(Date.now(), id).changes > 0;
  }

  /** The notes for the other machines of the group, or the one with this id. */
  sharedNotes(id?: string): Map<string, SharedNote> {
    const rows = id === undefined
      ? this.db.query<NoteRow, []>('SELECT * FROM mod_owner_profile_notes WHERE deleted_at IS NULL').all()
      : this.db.query<NoteRow, [string]>('SELECT * FROM mod_owner_profile_notes WHERE deleted_at IS NULL AND id = ?').all(id);
    return new Map(rows.map(asNote).map(({ id: own, deletedAt: _deletedAt, ...note }) => [own, note]));
  }

  /** One that was written on another machine of the group. */
  keepNote(id: string, { section, text, disclosure, provenance, createdAt }: SharedNote): void {
    this.db.query('INSERT OR REPLACE INTO mod_owner_profile_notes (id, section, text, disclosure, provenance, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, section, text, disclosure, provenance ?? null, createdAt);
  }

  /**
   * Build a prompt context block respecting `open` vs `closed` disclosure:
   * - When `disclosure === 'closed'` (including non-owner sessions),
   *   withholds ALL personal owner profile fields (`timezone`, identity, preference notes,
   *   and closed notes) and returns an empty string, even if `includeIdentity` or
   *   `includeClosedNotes` is passed.
   * - When `disclosure === 'open'` (default on owner turns), emits ONLY open-tier
   *   fields (`timezone` and `open` preference notes) — NEVER bulk-injecting closed-tier
   *   contact PII (`displayName`, `email`, `phone`) or closed notes unless explicitly
   *   requested via `includeIdentity: true` / `includeClosedNotes: true` for direct admin
   *   inspection.
   * - `noteBytes` is for the agent's instructions: what the notes may take of them. Without it all are there, whole.
   *   An outside program doesn't have the tool for the others, so it gets the name of the file that holds them all.
   */
  buildOwnerContextBlock(options?: {
    readonly disclosure?: OwnerDisclosurePolicy | undefined;
    readonly includeClosedNotes?: boolean | undefined;
    readonly includeIdentity?: boolean | undefined;
    readonly noteBytes?: number | undefined;
    readonly notesFile?: string | undefined;
  }): string {
    const policy = options?.disclosure ?? 'open';
    if (policy === 'closed') {
      return '';
    }
    const includeIdentity = Boolean(options?.includeIdentity);
    const profile = this.get();
    const lines: string[] = [];
    if (profile) {
      if (includeIdentity && profile.displayName) {
        lines.push(`Owner: ${profile.displayName}`);
      }
      if (profile.timezone) lines.push(`Timezone: ${profile.timezone}`);
      if (includeIdentity) {
        if (profile.email) lines.push(`Email: ${profile.email}`);
        if (profile.phone) lines.push(`Phone: ${profile.phone}`);
      }
    }
    lines.push(...this.noteLines(options?.includeClosedNotes ? {} : { disclosure: 'open' }, options?.noteBytes ?? Infinity, options?.notesFile));
    return lines.join('\n');
  }

  private isSessionReadRestricted(sessionId?: string): { readonly blankOrMismatch: boolean; readonly restricted: boolean } {
    const normalized = normalizeSessionId(sessionId);
    if (sessionId !== undefined && normalized === undefined) {
      return { blankOrMismatch: true, restricted: true };
    }
    const callerSessionId = normalizeSessionId(this.options?.resolveCallerSessionId?.());
    if (callerSessionId !== undefined && normalized !== undefined && normalized !== callerSessionId) {
      return { blankOrMismatch: true, restricted: true };
    }
    const effectiveSessionId = normalized ?? callerSessionId;
    if (!effectiveSessionId) {
      return { blankOrMismatch: false, restricted: false };
    }
    return {
      blankOrMismatch: false,
      restricted: Boolean(this.options?.isNonOwnerSession?.(effectiveSessionId)) || !this.isKnown(effectiveSessionId),
    };
  }

  /**
   * Session-aware owner context block that dynamically downgrades to `closed` disclosure
   * whenever `sessionId` is non-owner, unknown or closed.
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
    const { restricted } = state;
    return this.buildOwnerContextBlock({
      disclosure: restricted ? 'closed' : (options?.disclosure ?? 'open'),
      includeClosedNotes: restricted ? false : options?.includeClosedNotes,
      includeIdentity: restricted ? false : options?.includeIdentity,
    });
  }

  /**
   * Session-aware sanitizer for legacy `owner.profileMarkdown`:
   * enforces `closed` disclosure on non-owner, unknown or closed sessions and strips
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
    const { restricted } = state;
    const effectiveDisclosure: OwnerDisclosurePolicy = restricted ? 'closed' : (options?.disclosure ?? 'open');
    const profile = this.get();
    const identityValues = profile
      ? [
          ...this.ownerNames(),
          ...(profile.email ? [profile.email] : []),
          ...(profile.phone ? [profile.phone] : []),
        ]
      : [];
    return sanitizeLegacyProfileMarkdown(markdown, effectiveDisclosure, {
      includeIdentity: restricted ? false : options?.includeIdentity,
      identityValues,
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
    this.chats.ofCall(input.sessionId);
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
    let isPostalAddress = isPostalAddressText(text);
    let postalAddressUncertain = false;
    let isProfileFact = text.trim().length >= 8;
    const port = this.options?.judgmentPort?.();
    if (port) {
      const [fact, address] = await Promise.all([
        withCallLimit(port, CALL_LIMIT_MS, options?.signal, (signal) =>
          profilePersonLineBattery.run(port, { line: text }, { site: 'mod-owner-profile.person-line', signal })).catch(() => undefined),
        withCallLimit(port, CALL_LIMIT_MS, options?.signal, (signal) =>
          postalAddressBattery.run(port, { text }, { site: 'mod-owner-profile.postal-address', signal })).catch(() => undefined),
      ]);
      if (fact?.readings.is_profile_fact.outcome === 'act') {
        isProfileFact = fact.readings.is_profile_fact.verdict === 'yes';
      }
      if (address?.readings.is_postal_address.outcome === 'act') {
        isPostalAddress ||= address.readings.is_postal_address.verdict === 'yes';
      } else {
        // Without a sure answer it counts as one, so that no address is told.
        postalAddressUncertain = true;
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
    const base = p ? [...(p.displayName ? [p.displayName] : []), ...(p.email ? [p.email] : []), ...(p.phone ? [p.phone] : []), ...p.aliases] : [];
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
    return redactExportText(text, {
      homeDirectory: homedir(),
      ...(osUser ? { userName: osUser } : {}),
      profileValues: this.exportMaskValues(),
    });
  }
}

/** How the agent reads the notes that have no room in its instructions. It never gets one that it isn't told. */
function registerNotesTool(ctx: ModuleContext, getStore: () => OwnerProfileStore): void {
  ctx.registerTool?.({
    name: NOTES_TOOL,
    description: 'The notes about the user, the newest first. Your instructions hold them as far as there is room, and say when there are more. '
      + 'The answer says how many there are; offset goes on after those already seen. id reads one note whole.',
    riskClass: 'read',
    inputSchema: z.object({
      offset: z.number().int().nonnegative().optional(),
      id: z.string().optional().describe('Read this note instead; offset then counts its characters'),
    }),
    // It is offered when it has something to add
    whyWithheld: (_sessionId, input) => (input === undefined && getStore().hasRoomForAll() ? 'Your instructions hold every note about the user.' : undefined),
    activityLabel: (input) => ((input as { readonly id?: unknown } | undefined)?.id ? 'Reading a note about you' : 'Reading the notes about you'),
    execute: async (input, toolCtx) => {
      const store = getStore();
      const { refusal } = store.chats.ofTool(toolCtx?.sessionId);
      if (refusal !== undefined) return { output: refusal, isError: true };
      const { offset = 0, ...asked } = input as { readonly offset?: number; readonly id?: string };
      const id = asked.id?.trim();
      if (id) {
        const note = store.openNote(id);
        if (!note) return { output: `There is no note with the id ${id}.`, isError: true };
        return { output: asLine(note.section, textPiece(note.text, offset, TOOL_ANSWER_CHARS)) };
      }
      const { notes, total } = store.pageOfNotes({ disclosure: 'open', limit: MOST_NOTES_PER_CALL, offset });
      if (notes.length === 0) return { output: total === 0 ? 'There are no notes about the user.' : `No more notes, there are ${total}.` };
      const lines: string[] = [];
      let room = TOOL_ANSWER_CHARS;
      for (const note of notes) {
        const line = `- ${asShortLine(note)}`;
        room -= line.length + 1;
        if (room < 0 && lines.length > 0) break;
        lines.push(line);
      }
      const next = offset + lines.length;
      return {
        output: `Notes ${offset + 1}-${next} of ${total}, the newest first.${next < total ? ` The next ones: offset ${next}.` : ''}\n\n${lines.join('\n')}`,
        detail: `${offset + 1}-${next} of ${total} notes`,
      };
    },
  });
}

export function createOwnerProfileModule(
  db: Database,
  onStoreReady?: (store: OwnerProfileStore | null) => void,
  options?: OwnerProfileStoreOptions & {
    /** For what the other machines of the group are to have too. */
    readonly shareList?: ShareList | undefined;
  },
): GoodVibesModule {
  let store: OwnerProfileStore | null = null;
  let shared: readonly SharedListHandle[] = [];
  const getStore = (): OwnerProfileStore => {
    if (!store) store = new OwnerProfileStore(db, options);
    return store;
  };
  return defineModule({
    manifest: {
      id: 'mod-owner-profile',
      name: 'Owner Profile & Export Masking',
      version: '4.7.1',
      kind: 'tool-pack',
      description: 'Store operator identity, sectioned notes with undo & open/closed disclosure, untrusted-turn write guard, and export masking',
      capabilities: ['owner.get', 'owner.update', 'owner.picture', 'owner.setPicture', 'owner.notes.add', 'owner.notes.list', 'owner.notes.classify', 'owner.undo', 'owner.contextBlock', 'owner.anonymize'],
    },
    setup(ctx) {
      const ns = ctx.getStorageNamespace?.();
      ns?.registerOwnedTables(['mod_owner_profile', 'mod_owner_profile_notes', 'mod_owner_profile_page']);
      const { shareList } = options ?? {};
      shared = shareList ? sharedProfile(getStore, () => ctx.listChanged?.('owner')).map((list) => shareList(list)) : [];
      getStore().onListChanged = () => {
        ctx.listChanged?.('owner');
        for (const list of shared) list.changed();
      };
      onStoreReady?.(getStore());
      ctx.registerRpc({
        method: 'owner.get',
        riskClass: 'admin',
        description: 'Read owner profile',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          const profile = getStore().get();
          return { profile: profile && shownProfile(profile) };
        },
      });
      ctx.registerRpc({
        method: 'owner.update',
        riskClass: 'admin',
        description: 'Change the given owner profile fields; fields left out keep their stored value, empty ones are cleared',
        inputSchema: z.object({
          displayName: z.string().optional(),
          email: z.string().optional(),
          phone: z.string().optional(),
          timezone: z.string().optional(),
          aliases: z.array(z.string()).optional(),
          bio: z.string().optional(),
          links: z.array(z.string()).optional(),
          sessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => shownProfile(getStore().update(p)),
      });
      ctx.registerRpc({
        method: 'owner.picture',
        riskClass: 'admin',
        description: 'The picture on the owner profile, or null when there is none',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          const picture = getStore().picture();
          return picture ? { type: picture.type, base64: picture.base64 } : null;
        },
      });
      ctx.registerRpc({
        method: 'owner.setPicture',
        riskClass: 'admin',
        description: 'Put a picture on the owner profile, or take it away with null',
        inputSchema: z.object({ picture: AssistantPictureSchema.nullable() }),
        handler: async ({ picture }) => shownProfile(getStore().setPicture(picture)),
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
        description: 'List owner profile notes page by page, the newest first, with how many there are',
        inputSchema: z.object({
          section: z.enum(['preferences', 'relationships', 'routines', 'work', 'addresses', 'general']).optional(),
          includeDeleted: z.boolean().optional(),
          limit: z.number().int().positive().max(MOST_NOTES_PER_CALL).optional(),
          offset: z.number().int().nonnegative().optional(),
        }).optional(),
        handler: async (p) => getStore().pageOfNotes(p),
      });
      ctx.registerRpc({
        method: 'owner.undo',
        riskClass: 'admin',
        description: 'Undo the last change of the owner profile notes: one that was added last is deleted, one that was deleted last is back. With noteId that note is deleted. The answer has the note as it is now',
        inputSchema: z.object({ noteId: z.string().trim().min(1).optional(), sessionId: z.string().trim().min(1).optional() }).optional(),
        handler: async (p) => getStore().undoNote(p?.noteId, p?.sessionId),
      });
      ctx.registerRpc({
        method: 'owner.contextBlock',
        riskClass: 'admin',
        description: 'Build an owner prompt context block respecting open/closed disclosure',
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
      registerNotesTool(ctx, getStore);
    },
    dispose() {
      for (const list of shared) list.stop();
      shared = [];
      onStoreReady?.(null);
      store = null;
    },
  });
}
