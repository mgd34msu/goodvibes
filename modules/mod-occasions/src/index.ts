import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule, MOD_OCCASIONS_DDL, unrefTimer } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { runSchemaMigrations, type SchemaMigrationSpec } from '@goodvibes/kernel';
import { redactLocalText } from '@goodvibes/redaction';

const MOD_OCCASIONS_V1_DDL = `
  ${MOD_OCCASIONS_DDL}
  CREATE TABLE IF NOT EXISTS mod_occasion_plans (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    start_iso TEXT NOT NULL,
    end_iso TEXT,
    destination TEXT,
    notes TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mod_occasion_acks (
    occasion_id TEXT NOT NULL,
    year INTEGER NOT NULL,
    acked_at INTEGER NOT NULL,
    note TEXT,
    PRIMARY KEY (occasion_id, year)
  );
  CREATE TABLE IF NOT EXISTS mod_occasion_dispatches (
    occasion_id TEXT NOT NULL,
    year INTEGER NOT NULL,
    stage TEXT NOT NULL,
    dispatched_at INTEGER NOT NULL,
    PRIMARY KEY (occasion_id, year, stage)
  );
  CREATE TABLE IF NOT EXISTS mod_occasion_gifts (
    id TEXT PRIMARY KEY,
    occasion_id TEXT NOT NULL,
    year INTEGER NOT NULL,
    item TEXT NOT NULL,
    price_usd REAL,
    notes TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_occasion_gifts_occ ON mod_occasion_gifts(occasion_id, year DESC);
`;

/**
 * Up to 4.3.0 any title that mentioned the owner counted as the owner's own date, and never got a reminder.
 * Here they are only marked: the owner's names belong to another module and are not known yet (`judgeMarkedDates`).
 */
const MOD_OCCASIONS_V2_SQL = `
  CREATE TABLE IF NOT EXISTS mod_occasion_rejudgments (occasion_id TEXT PRIMARY KEY);
  INSERT OR IGNORE INTO mod_occasion_rejudgments (occasion_id)
    SELECT id FROM mod_occasions WHERE subject_attribution = 'owner';
`;

/**
 * The dates where the user said whose they are; a new title doesn't change that. 4.3.0 didn't write down who said it:
 * what it can't have had from the title came from the user or from the decision model, and stays. That is every 'other';
 * the 'owner' ones are sorted out in `judgeMarkedDates`.
 */
const MOD_OCCASIONS_V3_SQL = `
  CREATE TABLE IF NOT EXISTS mod_occasion_set_subjects (occasion_id TEXT PRIMARY KEY);
  INSERT OR IGNORE INTO mod_occasion_set_subjects (occasion_id)
    SELECT id FROM mod_occasions WHERE subject_attribution = 'other';
`;

const MOD_OCCASIONS_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_occasions_v1_baseline',
    checksumSource: `${MOD_OCCASIONS_V1_DDL}\n-- additive-v1:action_kind,subject_attribution,recipient_name`,
    up(db: Database): void {
      db.exec(MOD_OCCASIONS_V1_DDL);
      const cols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_occasions)').all().map((c) => c.name));
      if (!cols.has('action_kind')) db.exec("ALTER TABLE mod_occasions ADD COLUMN action_kind TEXT NOT NULL DEFAULT 'remember-only'");
      if (!cols.has('subject_attribution')) db.exec("ALTER TABLE mod_occasions ADD COLUMN subject_attribution TEXT NOT NULL DEFAULT 'unattributed'");
      if (!cols.has('recipient_name')) db.exec('ALTER TABLE mod_occasions ADD COLUMN recipient_name TEXT');
    },
  },
  {
    version: 2,
    name: 'mod_occasions_v2_judge_the_owners_dates_again',
    checksumSource: MOD_OCCASIONS_V2_SQL,
    up(db: Database): void {
      db.exec(MOD_OCCASIONS_V2_SQL);
    },
  },
  {
    version: 3,
    name: 'mod_occasions_v3_remember_who_set_the_subject',
    checksumSource: MOD_OCCASIONS_V3_SQL,
    up(db: Database): void {
      db.exec(MOD_OCCASIONS_V3_SQL);
    },
  },
];
import { occasionInterestBattery, occasionSubjectBattery } from './batteries.ts';

export * from './batteries.ts';

export type OccasionActionKind = 'gift-giving' | 'remember-only' | 'neither';
export type OccasionSubjectAttribution = 'owner' | 'other' | 'unattributed';

export interface OccasionRecord {
  readonly id: string;
  readonly title: string;
  readonly kind: 'birthday' | 'anniversary' | 'holiday' | 'other';
  readonly month: number; // 1-12
  readonly day: number;   // 1-31
  readonly year?: number | undefined;
  readonly notes?: string | undefined;
  readonly actionKind: OccasionActionKind;
  readonly subjectAttribution: OccasionSubjectAttribution;
  readonly recipientName?: string | undefined;
}

export interface AmbientPlanRecord {
  readonly id: string;
  readonly title: string;
  readonly startIso: string;
  readonly endIso?: string | undefined;
  readonly destination?: string | undefined;
  readonly notes?: string | undefined;
  readonly createdAt: number;
}

export interface OccasionGiftRecord {
  readonly id: string;
  readonly occasionId: string;
  readonly year: number;
  readonly item: string;
  readonly priceUsd?: number | undefined;
  readonly notes?: string | undefined;
  readonly createdAt: number;
}

const MAX_DAYS_PER_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function occasionUtcForYear(year: number, month: number, day: number): number {
  const effectiveDay = month === 2 && day === 29 && !isLeapYear(year) ? 28 : day;
  return Date.UTC(year, month - 1, effectiveDay);
}

function isValidIanaTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function resolveCalendarDateInTimeZone(
  date: Date,
  rawTimeZone?: string,
): { readonly year: number; readonly month: number; readonly day: number } {
  const tz = rawTimeZone?.trim();
  if (!tz || tz.toUpperCase() === 'UTC' || !isValidIanaTimeZone(tz)) {
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
    };
  }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  let year = date.getUTCFullYear();
  let month = date.getUTCMonth() + 1;
  let day = date.getUTCDate();
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
  }
  return { year, month, day };
}

/** Words that may stand beside the owner's name in the title of the owner's own date ("Dan's 40th birthday party"). */
const OWN_DATE_WORDS: ReadonlySet<string> = new Set([
  'birthday', 'birthdate', 'bday', 'b', 'day', 'name', 'anniversary', 'wedding', 'work', 'graduation', 'retirement',
  'party', 'celebration', 'happy', 'of', 'the',
]);

function titleWords(text: string): string[] {
  return text.normalize('NFC').toLowerCase().replace(/['’]s(?![\p{L}\p{M}\p{N}])/gu, ' ').match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

/**
 * A date is the owner's own only when the title names nobody and nothing else: "Dan's birthday" is Dan's,
 * "Dan's wife's birthday", "Dan and Maria's anniversary" and "Dan Brown's birthday" are not.
 */
function inferSubjectAttribution(title: string, ownerNames: readonly string[]): OccasionSubjectAttribution {
  if (/\bmy\s+(birthday|anniversary)\b/.test(title.toLowerCase())) return 'owner';
  const names = ownerNames
    .map(titleWords)
    .filter((name) => name.join('').length >= 2)
    .sort((a, b) => b.length - a.length);
  const words = titleWords(title);
  let named = false;
  for (let i = 0; i < words.length;) {
    const name = names.find((n) => n.every((part, k) => words[i + k] === part));
    if (name) {
      named = true;
      i += name.length;
    } else if (OWN_DATE_WORDS.has(words[i]!) || /^\d+(?:st|nd|rd|th)?$/.test(words[i]!)) {
      i += 1;
    } else {
      return 'unattributed';
    }
  }
  return named ? 'owner' : 'unattributed';
}

/** Whether the title has one of the owner's names in it, as 4.3.0 looked for them. */
function mentionsOwner(title: string, ownerNames: readonly string[]): boolean {
  const lower = title.toLowerCase();
  return ownerNames
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length >= 2)
    .some((name) => new RegExp(`(?:^|[^a-z0-9])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`).test(lower));
}

export type OccasionCadenceStage = 'plan_gift' | 'order_gift' | 'final_reminder' | 'day_of' | 'heads_up' | 'none';

function defaultActionKindForKind(kind?: OccasionRecord['kind']): OccasionActionKind {
  if (kind === 'birthday' || kind === 'anniversary') return 'gift-giving';
  if (kind === 'holiday') return 'neither';
  return 'remember-only';
}

export function resolveOccasionCadenceStage(actionKind: OccasionActionKind, daysUntil: number): OccasionCadenceStage {
  if (actionKind === 'neither' || daysUntil < 0) return 'none';
  if (daysUntil === 0) return 'day_of';
  if (actionKind === 'gift-giving') {
    if (daysUntil <= 3) return 'final_reminder';
    if (daysUntil <= 7) return 'order_gift';
    if (daysUntil <= 14) return 'plan_gift';
    return 'none';
  }
  return daysUntil <= 3 ? 'heads_up' : 'none';
}

const MAX_TIMER_INTERVAL_MS = 2_147_483_647;
const DEFAULT_TICKER_INTERVAL_MS = 3_600_000;
const DEFAULT_CLASSIFY_TIMEOUT_MS = 15_000;

function normalizeSessionId(sessionId?: string): string | undefined {
  if (sessionId === undefined) return undefined;
  const trimmed = sessionId.trim();
  if (!trimmed) {
    throw new Error('sessionId cannot be empty or whitespace-only.');
  }
  return trimmed;
}

const STRICT_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:([Zz])|([+-])(\d{2}):?(\d{2}))?)?$/;
const DEFAULT_ON_DUE_TIMEOUT_MS = 30_000;
const MAX_ON_DUE_TIMEOUT_MS = 300_000;

function parseStrictIsoTimestamp(raw: string, label: string): { readonly ms: number; readonly iso: string } {
  const trimmed = raw.trim();
  const m = STRICT_ISO_RE.exec(trimmed);
  if (!m) {
    throw new Error(`Invalid ${label} timestamp: "${raw}"`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const maxDay = month === 2 ? (isLeapYear(year) ? 29 : 28) : MAX_DAYS_PER_MONTH[month];
  if (!maxDay || day < 1 || day > maxDay) {
    throw new Error(`Invalid ${label} calendar date: "${raw}"`);
  }
  if (m[4] !== undefined) {
    const hour = Number(m[4]);
    const minute = Number(m[5]);
    const second = m[6] !== undefined ? Number(m[6]) : 0;
    if (hour > 23 || minute > 59 || second > 59) {
      throw new Error(`Invalid ${label} time: "${raw}"`);
    }
    if (m[9] !== undefined) {
      const tzHour = Number(m[10]);
      const tzMin = Number(m[11]);
      if (tzHour > 23 || tzMin > 59) {
        throw new Error(`Invalid ${label} timezone offset: "${raw}"`);
      }
    }
  }
  let normalized = trimmed.includes(' ') ? trimmed.replace(' ', 'T') : trimmed;
  // Unify UTC handling: date-only strings parse as UTC midnight, so naive datetimes (no Z or ±HH:MM offset)
  // must also be interpreted deterministically in UTC rather than host-local time.
  if (m[4] === undefined) {
    normalized = `${normalized}T00:00:00.000Z`;
  } else if (m[8] === undefined && m[9] === undefined) {
    normalized = `${normalized}Z`;
  }
  const ms = Date.parse(normalized);
  if (Number.isNaN(ms)) {
    throw new Error(`Invalid ${label} timestamp: "${raw}"`);
  }
  return { ms, iso: new Date(ms).toISOString() };
}

function isValidStrictIso(raw: string): boolean {
  try {
    parseStrictIsoTimestamp(raw, 'ISO date');
    return true;
  } catch {
    return false;
  }
}

export class OccasionStore {
  private ticker: ReturnType<typeof setInterval> | null = null;
  private tickerInFlight = false;
  private tickerGen = 0;
  private activeOnDueTimeout: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private markedDatesJudged = false;
  private readonly disposeController = new AbortController();

  constructor(
    private readonly db: Database,
    private readonly options?: {
      readonly getOwnerNames?: (() => readonly string[]) | undefined;
      readonly getTimeZone?: (() => string | undefined) | undefined;
      readonly getOwnerTimezone?: (() => string | undefined) | undefined;
      readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
      readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
      readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
      readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
      readonly getExtraSecrets?: (() => readonly string[]) | undefined;
    },
  ) {
    runSchemaMigrations(this.db, 'mod-occasions', MOD_OCCASIONS_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('OccasionStore disposed');
    }
  }

  /** Releases the dates that 4.3.0 took for the owner's own although they only mention the owner. Runs once, when the names are known. */
  private judgeMarkedDates(): void {
    if (this.markedDatesJudged || this.disposed) return;
    const ownerNames = this.options?.getOwnerNames?.() ?? [];
    if (ownerNames.length === 0) return;
    const marked = this.db.query<{ id: string; title: string }, []>(
      'SELECT o.id, o.title FROM mod_occasion_rejudgments r JOIN mod_occasions o ON o.id = r.occasion_id',
    ).all();
    if (marked.length > 0) {
      this.db.transaction(() => {
        const release = this.db.query("UPDATE mod_occasions SET subject_attribution = 'unattributed' WHERE id = ?");
        for (const { id, title } of marked) {
          if (inferSubjectAttribution(title, ownerNames) === 'owner') continue;
          if (mentionsOwner(title, ownerNames)) release.run(id);
          // 4.3.0 didn't have it from the title, so the user or the decision model said it
          else this.rememberSubjectSet(id);
        }
        this.db.exec('DELETE FROM mod_occasion_rejudgments');
      })();
    }
    this.markedDatesJudged = true;
  }

  /** Whether the user said whose date it is, and not the title or the decision model. */
  private isSubjectSet(id: string): boolean {
    return this.db.query('SELECT 1 FROM mod_occasion_set_subjects WHERE occasion_id = ?').get(id) !== null;
  }

  private rememberSubjectSet(id: string): void {
    this.db.query('INSERT OR IGNORE INTO mod_occasion_set_subjects (occasion_id) VALUES (?)').run(id);
    this.db.query('DELETE FROM mod_occasion_rejudgments WHERE occasion_id = ?').run(id);
  }

  hasSessionsTable(): boolean {
    try {
      const row = this.db.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions' LIMIT 1",
      ).get();
      return row !== null;
    } catch {
      return false;
    }
  }

  hasSessionVerifier(): boolean {
    return this.options?.isKnownSession !== undefined || this.hasSessionsTable();
  }

  isVerifiedSession(sessionId: string): boolean {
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

  private assertWritable(sessionId?: string): void {
    const normalized = normalizeSessionId(sessionId);
    if (sessionId !== undefined && normalized === undefined) {
      throw new Error('sessionId cannot be empty or whitespace-only.');
    }
    const callerSessionId = normalizeSessionId(this.options?.resolveCallerSessionId?.());
    if (callerSessionId !== undefined && normalized !== undefined && normalized !== callerSessionId) {
      throw new Error(`Refused occasion write: sessionId "${normalized}" does not match caller session "${callerSessionId}".`);
    }
    const effectiveSessionId = normalized ?? callerSessionId;
    if (effectiveSessionId) {
      if (this.options?.isNonOwnerSession?.(effectiveSessionId)) {
        throw new Error(`Refused occasion write from non-owner session "${effectiveSessionId}" (prompt-injection protection).`);
      }
      if (this.hasSessionVerifier() && !this.isVerifiedSession(effectiveSessionId)) {
        throw new Error(`Refused occasion write: unknown or closed sessionId "${effectiveSessionId}".`);
      }
      return;
    }
    if (this.options?.isNonOwnerSession?.('')) {
      throw new Error('Refused occasion write without sessionId: non-owner / fail-closed session policy active.');
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopTicker();
    this.disposeController.abort(new Error('OccasionStore disposed'));
  }

  private extraSecrets(): readonly string[] | undefined {
    return this.options?.getExtraSecrets?.();
  }

  /** `input.subjectAttribution` is what the user said; `judged` is what the decision model says. */
  save(input: {
    readonly title: string;
    readonly kind?: OccasionRecord['kind'] | undefined;
    readonly month: number;
    readonly day: number;
    readonly year?: number | undefined;
    readonly notes?: string | undefined;
    readonly actionKind?: OccasionActionKind | undefined;
    readonly subjectAttribution?: OccasionSubjectAttribution | undefined;
    readonly recipientName?: string | undefined;
    readonly sessionId?: string | undefined;
  }, judged?: OccasionSubjectAttribution): OccasionRecord {
    this.assertNotDisposed();
    this.assertWritable(input.sessionId);
    if (!Number.isInteger(input.month) || !Number.isInteger(input.day)) {
      throw new Error(`Invalid month/day: ${input.month}/${input.day}`);
    }
    const maxDay = MAX_DAYS_PER_MONTH[input.month];
    if (!maxDay || input.day < 1 || input.day > maxDay) {
      throw new Error(`Invalid month/day: ${input.month}/${input.day}`);
    }
    if (input.year !== undefined) {
      if (!Number.isInteger(input.year) || input.year < 1900 || input.year > 2100) {
        throw new Error(`Invalid year: ${input.year}`);
      }
      if (input.month === 2 && input.day === 29 && !isLeapYear(input.year)) {
        throw new Error(`February 29 does not exist in non-leap year ${input.year}`);
      }
    }
    const extra = this.extraSecrets();
    const title = redactLocalText(input.title.trim(), extra);
    if (!title) throw new Error('Occasion title cannot be empty');
    const id = `occ_${randomUUID().slice(0, 10)}`;
    const kind = input.kind ?? 'other';
    const notes = input.notes !== undefined ? redactLocalText(input.notes, extra) : undefined;
    const ownerNames = this.options?.getOwnerNames?.() ?? [];
    const subjectAttribution = input.subjectAttribution ?? judged ?? inferSubjectAttribution(title, ownerNames);
    const actionKind: OccasionActionKind = input.actionKind ?? defaultActionKindForKind(kind);
    const recipientName = input.recipientName?.trim() ? redactLocalText(input.recipientName.trim(), extra) : undefined;

    this.db.transaction(() => {
      this.db.query(
        'INSERT INTO mod_occasions (id, title, kind, month, day, year, notes, action_kind, subject_attribution, recipient_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(id, title, kind, input.month, input.day, input.year ?? null, notes ?? null, actionKind, subjectAttribution, recipientName ?? null);
      if (input.subjectAttribution !== undefined) this.rememberSubjectSet(id);
    })();

    return {
      id,
      title,
      kind,
      month: input.month,
      day: input.day,
      ...(input.year !== undefined ? { year: input.year } : {}),
      ...(notes !== undefined ? { notes } : {}),
      actionKind,
      subjectAttribution,
      ...(recipientName ? { recipientName } : {}),
    };
  }

  get(id: string): OccasionRecord | null {
    const r = this.db.query<
      {
        id: string; title: string; kind: string; month: number; day: number; year: number | null; notes: string | null;
        action_kind: string | null; subject_attribution: string | null; recipient_name: string | null;
      },
      [string]
    >('SELECT * FROM mod_occasions WHERE id = ?').get(id);
    if (!r) return null;
    return {
      id: r.id,
      title: r.title,
      kind: r.kind as OccasionRecord['kind'],
      month: r.month,
      day: r.day,
      ...(r.year !== null ? { year: r.year } : {}),
      ...(r.notes !== null ? { notes: r.notes } : {}),
      actionKind: (r.action_kind as OccasionActionKind | null) ?? 'remember-only',
      subjectAttribution: (r.subject_attribution as OccasionSubjectAttribution | null) ?? 'unattributed',
      ...(r.recipient_name ? { recipientName: r.recipient_name } : {}),
    };
  }

  /** `patch.subjectAttribution` is what the user said; `judged` is what the decision model says about the new title. */
  edit(
    id: string,
    patch: {
      readonly title?: string | undefined;
      readonly kind?: OccasionRecord['kind'] | undefined;
      readonly month?: number | undefined;
      readonly day?: number | undefined;
      readonly year?: number | undefined;
      readonly notes?: string | undefined;
      readonly actionKind?: OccasionActionKind | undefined;
      readonly subjectAttribution?: OccasionSubjectAttribution | undefined;
      readonly recipientName?: string | undefined;
      readonly sessionId?: string | undefined;
    },
    judged?: OccasionSubjectAttribution,
  ): OccasionRecord {
    this.assertNotDisposed();
    this.assertWritable(patch.sessionId);
    this.judgeMarkedDates();
    const existing = this.get(id);
    if (!existing) throw new Error(`Unknown occasion: ${id}`);
    const month = patch.month ?? existing.month;
    const day = patch.day ?? existing.day;
    const year = patch.year !== undefined ? patch.year : existing.year;
    if (!Number.isInteger(month) || !Number.isInteger(day)) throw new Error(`Invalid month/day: ${month}/${day}`);
    const maxDay = MAX_DAYS_PER_MONTH[month];
    if (!maxDay || day < 1 || day > maxDay) throw new Error(`Invalid month/day: ${month}/${day}`);
    if (year !== undefined) {
      if (!Number.isInteger(year) || year < 1900 || year > 2100) throw new Error(`Invalid year: ${year}`);
      if (month === 2 && day === 29 && !isLeapYear(year)) throw new Error(`February 29 does not exist in non-leap year ${year}`);
    }
    const extra = this.extraSecrets();
    const title = patch.title !== undefined ? redactLocalText(patch.title.trim(), extra) : existing.title;
    if (!title) throw new Error('Occasion title cannot be empty');
    const kind = patch.kind ?? existing.kind;
    const notes = patch.notes !== undefined ? redactLocalText(patch.notes, extra) : existing.notes;
    const actionKind = patch.actionKind ?? existing.actionKind;
    // A new title can make it somebody else's date: "Dan's birthday" becomes "Dan's wife's birthday"
    const subjectAttribution = patch.subjectAttribution
      ?? (title === existing.title || this.isSubjectSet(id)
        ? existing.subjectAttribution
        : judged ?? inferSubjectAttribution(title, this.options?.getOwnerNames?.() ?? []));
    const recipientName = patch.recipientName !== undefined ? (redactLocalText(patch.recipientName.trim(), extra) || undefined) : existing.recipientName;
    // Reminders start over only where one is due now and wasn't before: 'other' and 'unattributed' dates both have them
    const cadenceChanged = month !== existing.month
      || day !== existing.day
      || actionKind !== existing.actionKind
      || (subjectAttribution === 'owner') !== (existing.subjectAttribution === 'owner')
      || kind !== existing.kind;
    this.db.transaction(() => {
      this.db.query(
        `UPDATE mod_occasions
         SET title = ?, kind = ?, month = ?, day = ?, year = ?, notes = ?, action_kind = ?, subject_attribution = ?, recipient_name = ?
         WHERE id = ?`,
      ).run(title, kind, month, day, year ?? null, notes ?? null, actionKind, subjectAttribution, recipientName ?? null, id);
      if (patch.subjectAttribution !== undefined) this.rememberSubjectSet(id);
      if (cadenceChanged) {
        this.db.query('DELETE FROM mod_occasion_dispatches WHERE occasion_id = ?').run(id);
      }
    })();
    return this.get(id)!;
  }

  /** Classify with System One batteries when `subjectAttribution` or `actionKind` is omitted, then save. */
  async saveClassified(input: Parameters<OccasionStore['save']>[0]): Promise<OccasionRecord> {
    this.assertNotDisposed();
    this.assertWritable(input.sessionId);
    if ((input.subjectAttribution === undefined || input.actionKind === undefined) && this.options?.judgmentPort?.()) {
      const classified = await this.classifyOccasion(input.title, input.notes ?? '', input.kind);
      this.assertNotDisposed();
      return this.save({ ...input, actionKind: input.actionKind ?? classified.actionKind }, classified.subjectAttribution);
    }
    return this.save(input);
  }

  /** Edits an occasion. The decision model, where one is set, judges a new title like that of a new occasion. */
  async editClassified(id: string, patch: Parameters<OccasionStore['edit']>[1]): Promise<OccasionRecord> {
    this.assertNotDisposed();
    this.assertWritable(patch.sessionId);
    this.judgeMarkedDates();
    const existing = this.get(id);
    const title = patch.title?.trim();
    const port = this.options?.judgmentPort?.();
    if (!port || !existing || !title || title === existing.title || patch.subjectAttribution !== undefined || this.isSubjectSet(id)) {
      return this.edit(id, patch);
    }
    const judged = await this.judgeSubject(port, title, patch.notes ?? existing.notes ?? '', this.classifySignal());
    return this.edit(id, patch, judged);
  }

  list(): OccasionRecord[] {
    this.judgeMarkedDates();
    return this.db.query<
      {
        id: string; title: string; kind: string; month: number; day: number; year: number | null; notes: string | null;
        action_kind: string | null; subject_attribution: string | null; recipient_name: string | null;
      },
      []
    >('SELECT * FROM mod_occasions ORDER BY month ASC, day ASC').all().map((r) => ({
      id: r.id,
      title: r.title,
      kind: r.kind as OccasionRecord['kind'],
      month: r.month,
      day: r.day,
      ...(r.year !== null ? { year: r.year } : {}),
      ...(r.notes !== null ? { notes: r.notes } : {}),
      actionKind: (r.action_kind as OccasionActionKind | null) ?? 'remember-only',
      subjectAttribution: (r.subject_attribution as OccasionSubjectAttribution | null) ?? 'unattributed',
      ...(r.recipient_name ? { recipientName: r.recipient_name } : {}),
    }));
  }

  upcoming(
    withinDays = 30,
    fromDate = new Date(),
    timezone?: string,
  ): Array<OccasionRecord & { readonly daysUntil: number; readonly targetYear: number }> {
    if (Number.isNaN(fromDate.getTime())) throw new Error('Invalid date');
    if (!Number.isFinite(withinDays) || withinDays < 0) throw new Error('withinDays must be a non-negative finite number');
    const cappedDays = Math.min(366, Math.floor(withinDays));
    const effectiveTz = timezone ?? this.options?.getTimeZone?.() ?? this.options?.getOwnerTimezone?.();
    const today = resolveCalendarDateInTimeZone(fromDate, effectiveTz);
    const baseUtc = Date.UTC(today.year, today.month - 1, today.day);
    const year = today.year;
    return this.list()
      .map((o) => {
        let targetYear = year;
        let target = occasionUtcForYear(year, o.month, o.day);
        if (target < baseUtc) {
          targetYear = year + 1;
          target = occasionUtcForYear(targetYear, o.month, o.day);
        }
        const daysUntil = Math.round((target - baseUtc) / 86_400_000);
        return { ...o, daysUntil, targetYear };
      })
      .filter((o) => o.daysUntil >= 0 && o.daysUntil <= cappedDays)
      .sort((a, b) => a.daysUntil - b.daysUntil);
  }

  acknowledge(occasionId: string, year: number, note?: string, sessionId?: string): { readonly ok: boolean } {
    this.assertNotDisposed();
    this.assertWritable(sessionId);
    if (!this.get(occasionId)) {
      throw new Error(`Unknown occasion: ${occasionId}`);
    }
    this.db.query(
      'INSERT OR REPLACE INTO mod_occasion_acks (occasion_id, year, acked_at, note) VALUES (?, ?, ?, ?)',
    ).run(occasionId, year, Date.now(), note ? redactLocalText(note, this.extraSecrets()) : null);
    return { ok: true };
  }

  isAcknowledged(occasionId: string, year: number): boolean {
    return Boolean(
      this.db.query<{ occasion_id: string }, [string, number]>(
        'SELECT occasion_id FROM mod_occasion_acks WHERE occasion_id = ? AND year = ?',
      ).get(occasionId, year),
    );
  }

  isStageDispatched(occasionId: string, year: number, stage: OccasionCadenceStage): boolean {
    return Boolean(
      this.db.query<{ occasion_id: string }, [string, number, string]>(
        'SELECT occasion_id FROM mod_occasion_dispatches WHERE occasion_id = ? AND year = ? AND stage = ?',
      ).get(occasionId, year, stage),
    );
  }

  markStagesDispatched(
    items: ReadonlyArray<{ readonly id: string; readonly targetYear: number; readonly cadenceStage: OccasionCadenceStage }>,
    at = Date.now(),
  ): void {
    if (this.disposed || items.length === 0) return;
    this.db.transaction(() => {
      const stmt = this.db.query(
        'INSERT OR REPLACE INTO mod_occasion_dispatches (occasion_id, year, stage, dispatched_at) VALUES (?, ?, ?, ?)',
      );
      for (const item of items) {
        stmt.run(item.id, item.targetYear, item.cadenceStage, at);
      }
    })();
  }

  /**
   * Sweep actionable upcoming occasions, suppressing:
   * - Owner's own milestones (`subjectAttribution === 'owner'` or matching `ownerNames`)
   * - Informational `actionKind === 'neither'` dates
   * - Already acknowledged occurrences for `targetYear`
   */
  sweepDue(
    withinDays = 14,
    fromDate = new Date(),
    timezone?: string,
  ): Array<OccasionRecord & { readonly daysUntil: number; readonly targetYear: number; readonly cadenceStage: OccasionCadenceStage }> {
    const ownerNames = this.options?.getOwnerNames?.() ?? [];
    return this.upcoming(withinDays, fromDate, timezone)
      .filter((occ) => {
        if (occ.actionKind === 'neither') return false;
        if (occ.subjectAttribution === 'owner') return false;
        if (occ.subjectAttribution === 'unattributed' && inferSubjectAttribution(occ.title, ownerNames) === 'owner') return false;
        if (this.isAcknowledged(occ.id, occ.targetYear)) return false;
        return true;
      })
      .map((occ) => ({
        ...occ,
        cadenceStage: resolveOccasionCadenceStage(occ.actionKind, occ.daysUntil),
      }))
      .filter((occ) => occ.cadenceStage !== 'none');
  }

  private markStagesDispatchedIfUnchanged(
    items: ReadonlyArray<OccasionRecord & { readonly targetYear: number; readonly cadenceStage: OccasionCadenceStage }>,
    at = Date.now(),
  ): void {
    if (this.disposed || items.length === 0) return;
    this.db.transaction(() => {
      const selectStmt = this.db.query<
        { kind: string; month: number; day: number; action_kind: string | null; subject_attribution: string | null },
        [string]
      >('SELECT kind, month, day, action_kind, subject_attribution FROM mod_occasions WHERE id = ?');
      const insertStmt = this.db.query(
        'INSERT OR REPLACE INTO mod_occasion_dispatches (occasion_id, year, stage, dispatched_at) VALUES (?, ?, ?, ?)',
      );
      for (const item of items) {
        const current = selectStmt.get(item.id);
        if (!current) continue;
        const currentActionKind = (current.action_kind as OccasionActionKind | null) ?? 'remember-only';
        const currentSubject = (current.subject_attribution as OccasionSubjectAttribution | null) ?? 'unattributed';
        if (
          current.kind !== item.kind
          || current.month !== item.month
          || current.day !== item.day
          || currentActionKind !== item.actionKind
          || currentSubject !== item.subjectAttribution
        ) {
          continue;
        }
        insertStmt.run(item.id, item.targetYear, item.cadenceStage, at);
      }
    })();
  }

  startTicker(
    intervalMs: number,
    onDue: (due: ReadonlyArray<OccasionRecord & { readonly daysUntil: number; readonly targetYear: number; readonly cadenceStage: OccasionCadenceStage }>) => Promise<void> | void,
    withinDays = 14,
    onDueTimeoutMs = DEFAULT_ON_DUE_TIMEOUT_MS,
  ): void {
    if (!Number.isFinite(withinDays) || withinDays < 0) {
      throw new Error('withinDays must be a non-negative finite number');
    }
    const safeWithinDays = Math.min(366, Math.floor(withinDays));
    const safeOnDueTimeoutMs = Number.isFinite(onDueTimeoutMs)
      ? Math.max(1_000, Math.min(MAX_ON_DUE_TIMEOUT_MS, Math.floor(onDueTimeoutMs)))
      : DEFAULT_ON_DUE_TIMEOUT_MS;
    this.stopTicker();
    if (this.disposed) return;
    const gen = this.tickerGen;
    const normalized = Number.isFinite(intervalMs)
      ? Math.floor(intervalMs)
      : (intervalMs === Number.POSITIVE_INFINITY ? MAX_TIMER_INTERVAL_MS : DEFAULT_TICKER_INTERVAL_MS);
    const clamped = Math.max(60_000, Math.min(MAX_TIMER_INTERVAL_MS, normalized));
    this.ticker = setInterval(() => {
      if (this.disposed || this.tickerInFlight || gen !== this.tickerGen) return;
      try {
        const due = this.sweepDue(safeWithinDays).filter(
          (occ) => !this.isStageDispatched(occ.id, occ.targetYear, occ.cadenceStage),
        );
        if (due.length > 0 && !this.disposed) {
          this.tickerInFlight = true;
          let timer: ReturnType<typeof setTimeout> | null = null;
          const timeoutPromise = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              reject(new Error(`Occasions onDue callback timed out after ${safeOnDueTimeoutMs}ms`));
            }, safeOnDueTimeoutMs);
            unrefTimer(timer);
            this.activeOnDueTimeout = timer;
          });
          void Promise.race([
            Promise.resolve().then(() => onDue(due)),
            timeoutPromise,
          ])
            .then(() => {
              if (!this.disposed && gen === this.tickerGen) {
                this.markStagesDispatchedIfUnchanged(due);
              }
            })
            .catch(() => {
              // Do not mark dispatched on handler error or timeout so the stage retries on a subsequent tick
            })
            .finally(() => {
              if (timer) {
                clearTimeout(timer);
                if (this.activeOnDueTimeout === timer) {
                  this.activeOnDueTimeout = null;
                }
              }
              if (gen === this.tickerGen) {
                this.tickerInFlight = false;
              }
            });
        }
      } catch {
        // Isolate transient SQLite or close errors inside background ticker
      }
    }, clamped);
    unrefTimer(this.ticker);
  }

  stopTicker(): void {
    this.tickerGen += 1;
    this.tickerInFlight = false;
    if (this.activeOnDueTimeout) {
      clearTimeout(this.activeOnDueTimeout);
      this.activeOnDueTimeout = null;
    }
    if (this.ticker) {
      clearInterval(this.ticker);
      this.ticker = null;
    }
  }

  recordGift(input: {
    readonly occasionId: string;
    readonly year: number;
    readonly item: string;
    readonly priceUsd?: number | undefined;
    readonly notes?: string | undefined;
    readonly sessionId?: string | undefined;
  }): OccasionGiftRecord {
    this.assertNotDisposed();
    this.assertWritable(input.sessionId);
    if (!this.get(input.occasionId)) {
      throw new Error(`Unknown occasion: ${input.occasionId}`);
    }
    const extra = this.extraSecrets();
    const id = `gift_${randomUUID().slice(0, 10)}`;
    const item = redactLocalText(input.item.trim(), extra);
    if (!item) throw new Error('Gift item cannot be empty');
    const notes = input.notes ? redactLocalText(input.notes, extra) : undefined;
    const createdAt = Date.now();
    this.db.query(
      'INSERT INTO mod_occasion_gifts (id, occasion_id, year, item, price_usd, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(id, input.occasionId, input.year, item, input.priceUsd ?? null, notes ?? null, createdAt);
    return {
      id,
      occasionId: input.occasionId,
      year: input.year,
      item,
      ...(input.priceUsd !== undefined ? { priceUsd: input.priceUsd } : {}),
      ...(notes ? { notes } : {}),
      createdAt,
    };
  }

  listGifts(occasionId: string): OccasionGiftRecord[] {
    return this.db.query<
      { id: string; occasion_id: string; year: number; item: string; price_usd: number | null; notes: string | null; created_at: number },
      [string]
    >('SELECT * FROM mod_occasion_gifts WHERE occasion_id = ? ORDER BY year DESC, created_at DESC').all(occasionId).map((r) => ({
      id: r.id,
      occasionId: r.occasion_id,
      year: r.year,
      item: r.item,
      ...(r.price_usd !== null ? { priceUsd: r.price_usd } : {}),
      ...(r.notes ? { notes: r.notes } : {}),
      createdAt: r.created_at,
    }));
  }

  savePlan(input: {
    readonly title: string;
    readonly startIso: string;
    readonly endIso?: string | undefined;
    readonly destination?: string | undefined;
    readonly notes?: string | undefined;
    readonly sessionId?: string | undefined;
  }): AmbientPlanRecord {
    this.assertNotDisposed();
    this.assertWritable(input.sessionId);
    const { ms: startMs, iso: canonicalStartIso } = parseStrictIsoTimestamp(input.startIso, 'plan startIso');
    let canonicalEndIso: string | undefined;
    if (input.endIso !== undefined) {
      const { ms: endMs, iso: endIso } = parseStrictIsoTimestamp(input.endIso, 'plan endIso');
      if (endMs < startMs) {
        throw new Error('Plan endIso cannot precede startIso');
      }
      canonicalEndIso = endIso;
    }
    const extra = this.extraSecrets();
    const id = `plan_${randomUUID().slice(0, 10)}`;
    const title = redactLocalText(input.title.trim(), extra);
    if (!title) throw new Error('Plan title cannot be empty');
    const destination = input.destination ? redactLocalText(input.destination.trim(), extra) : undefined;
    const notes = input.notes ? redactLocalText(input.notes, extra) : undefined;
    const createdAt = Date.now();
    this.db.query(
      'INSERT INTO mod_occasion_plans (id, title, start_iso, end_iso, destination, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(id, title, canonicalStartIso, canonicalEndIso ?? null, destination ?? null, notes ?? null, createdAt);
    return {
      id,
      title,
      startIso: canonicalStartIso,
      ...(canonicalEndIso !== undefined ? { endIso: canonicalEndIso } : {}),
      ...(destination ? { destination } : {}),
      ...(notes ? { notes } : {}),
      createdAt,
    };
  }

  deletePlan(id: string, sessionId?: string): boolean {
    this.assertNotDisposed();
    this.assertWritable(sessionId);
    return this.db.query('DELETE FROM mod_occasion_plans WHERE id = ?').run(id).changes > 0;
  }

  listPlans(): AmbientPlanRecord[] {
    return this.db.query<
      { id: string; title: string; start_iso: string; end_iso: string | null; destination: string | null; notes: string | null; created_at: number },
      []
    >('SELECT * FROM mod_occasion_plans ORDER BY start_iso ASC').all().map((r) => ({
      id: r.id,
      title: r.title,
      startIso: r.start_iso,
      ...(r.end_iso ? { endIso: r.end_iso } : {}),
      ...(r.destination ? { destination: r.destination } : {}),
      ...(r.notes ? { notes: r.notes } : {}),
      createdAt: r.created_at,
    }));
  }

  async classifyOccasion(
    title: string,
    notes = '',
    kind?: OccasionRecord['kind'],
    opts?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined },
  ): Promise<{
    readonly subjectAttribution: OccasionSubjectAttribution;
    readonly actionKind: OccasionActionKind;
  }> {
    this.assertNotDisposed();
    let subjectAttribution = inferSubjectAttribution(title, this.options?.getOwnerNames?.() ?? []);
    let actionKind: OccasionActionKind = defaultActionKindForKind(kind);
    const port = this.options?.judgmentPort?.();
    if (port) {
      const combinedSignal = this.classifySignal(opts);
      subjectAttribution = await this.judgeSubject(port, title, notes, combinedSignal);
      this.assertNotDisposed();
      const extra = this.extraSecrets();
      const safeTitle = redactLocalText(title, extra);
      const safeNotes = redactLocalText(notes, extra);
      if (!combinedSignal.aborted) {
        try {
          const i = await occasionInterestBattery.run(
            port,
            { title: safeTitle, notes: safeNotes },
            { site: 'mod-occasions.interest', signal: combinedSignal },
          );
          if (i.readings.action_kind.outcome === 'act') actionKind = i.readings.action_kind.choice;
        } catch { /* fallback to deterministic */ }
      }
      this.assertNotDisposed();
    }
    return { subjectAttribution, actionKind };
  }

  private classifySignal(opts?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }): AbortSignal {
    const rawTimeout = opts?.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs)
      ? Math.floor(opts.timeoutMs)
      : DEFAULT_CLASSIFY_TIMEOUT_MS;
    const timeoutMs = Math.max(100, Math.min(60_000, rawTimeout));
    const signals: AbortSignal[] = [this.disposeController.signal, AbortSignal.timeout(timeoutMs)];
    if (opts?.signal) signals.push(opts.signal);
    return AbortSignal.any(signals);
  }

  /** Whose date it is by the decision model, and by the title alone where the model isn't sure or gives no answer. */
  private async judgeSubject(
    port: JudgmentPort,
    title: string,
    notes: string,
    signal: AbortSignal,
  ): Promise<OccasionSubjectAttribution> {
    const ownerNames = this.options?.getOwnerNames?.() ?? [];
    if (!signal.aborted) {
      const extra = this.extraSecrets();
      try {
        const { readings: { subject } } = await occasionSubjectBattery.run(
          port,
          {
            ownerNames: ownerNames.map((n) => redactLocalText(n, extra)),
            title: redactLocalText(title, extra),
            notes: redactLocalText(notes, extra),
          },
          { site: 'mod-occasions.subject', signal },
        );
        if (subject.outcome === 'act') return subject.choice;
      } catch { /* fallback to deterministic */ }
    }
    return inferSubjectAttribution(title, ownerNames);
  }

  delete(id: string, sessionId?: string): boolean {
    this.assertNotDisposed();
    this.assertWritable(sessionId);
    const runTx = this.db.transaction((): boolean => {
      const deleted = this.db.query('DELETE FROM mod_occasions WHERE id = ?').run(id).changes > 0;
      if (deleted) {
        this.db.query('DELETE FROM mod_occasion_acks WHERE occasion_id = ?').run(id);
        this.db.query('DELETE FROM mod_occasion_dispatches WHERE occasion_id = ?').run(id);
        this.db.query('DELETE FROM mod_occasion_gifts WHERE occasion_id = ?').run(id);
        this.db.query('DELETE FROM mod_occasion_set_subjects WHERE occasion_id = ?').run(id);
      }
      return deleted;
    });
    return runTx.immediate();
  }
}

export function createOccasionsModule(
  db: Database,
  options?: {
    readonly getOwnerNames?: (() => readonly string[]) | undefined;
    readonly getTimeZone?: (() => string | undefined) | undefined;
    readonly getOwnerTimezone?: (() => string | undefined) | undefined;
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
    readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
    readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
    readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
    readonly getExtraSecrets?: (() => readonly string[]) | undefined;
    readonly tickerIntervalMs?: number | undefined;
    readonly tickerWithinDays?: number | undefined;
    readonly onDue?: ((due: ReadonlyArray<OccasionRecord & { readonly daysUntil: number; readonly targetYear: number; readonly cadenceStage: OccasionCadenceStage }>) => Promise<void> | void) | undefined;
  },
): GoodVibesModule {
  let store: OccasionStore | null = null;
  let disposed = false;
  let generation = 0;
  return defineModule({
    manifest: {
      id: 'mod-occasions',
      name: 'Important Dates & Occasions',
      version: '4.3.0',
      kind: 'tool-pack',
      description: 'Track birthdays, anniversaries, gift history, ambient travel plans, owner-subject attribution, and per-year acks',
      capabilities: [
        'occasions.save', 'occasions.edit', 'occasions.classify', 'occasions.list', 'occasions.upcoming', 'occasions.sweepDue',
        'occasions.ack', 'occasions.gifts.add', 'occasions.gifts.list',
        'occasions.plans.save', 'occasions.plans.list', 'occasions.plans.delete', 'occasions.delete',
      ],
    },
    setup(ctx) {
      const storageNs = ctx.getStorageNamespace?.();
      storageNs?.registerOwnedTables([
        'mod_occasions',
        'mod_occasion_plans',
        'mod_occasion_acks',
        'mod_occasion_dispatches',
        'mod_occasion_gifts',
        'mod_occasion_rejudgments',
        'mod_occasion_set_subjects',
      ]);
      disposed = false;
      generation += 1;
      const gen = generation;
      store?.dispose();
      const st = new OccasionStore(db, options);
      store = st;
      const assertActive = (): OccasionStore => {
        if (disposed || gen !== generation || store !== st) {
          throw new Error('Occasions module disposed');
        }
        return st;
      };
      if (
        typeof options?.tickerIntervalMs === 'number'
        && Number.isFinite(options.tickerIntervalMs)
        && options.tickerIntervalMs > 0
        && options.onDue
      ) {
        st.startTicker(options.tickerIntervalMs, options.onDue, options.tickerWithinDays ?? 14);
      }
      const assertOwnerSession = (method: string, sessionId?: string): string | undefined => {
        const normalized = normalizeSessionId(sessionId);
        if (sessionId !== undefined && normalized === undefined) {
          throw new Error('sessionId cannot be empty or whitespace-only.');
        }
        const callerSessionId = normalizeSessionId(options?.resolveCallerSessionId?.());
        if (callerSessionId !== undefined && normalized !== undefined && normalized !== callerSessionId) {
          throw new Error(
            `Refused ${method}: sessionId "${normalized}" does not match caller session "${callerSessionId}".`,
          );
        }
        const effectiveSessionId = normalized ?? callerSessionId;
        if (options?.isNonOwnerSession?.(effectiveSessionId ?? '')) {
          throw new Error(
            `Refused ${method}: non-owner / peer-exposed session "${effectiveSessionId ?? '(unattributed)'}" cannot access private owner occasions.`,
          );
        }
        const active = assertActive();
        if (effectiveSessionId && active.hasSessionVerifier() && !active.isVerifiedSession(effectiveSessionId)) {
          throw new Error(`Refused ${method}: unknown or closed sessionId "${effectiveSessionId}".`);
        }
        return effectiveSessionId;
      };
      ctx.registerRpc({
        method: 'occasions.save',
        riskClass: 'admin',
        description: 'Save a recurring date or occasion (auto-classifies subject & interest via System One when configured)',
        inputSchema: z.object({
          title: z.string().trim().min(1).max(512),
          kind: z.enum(['birthday', 'anniversary', 'holiday', 'other']).optional(),
          month: z.number().int().min(1).max(12),
          day: z.number().int().min(1).max(31),
          year: z.number().int().min(1900).max(2100).optional(),
          notes: z.string().max(16_384).optional(),
          actionKind: z.enum(['gift-giving', 'remember-only', 'neither']).optional(),
          subjectAttribution: z.enum(['owner', 'other', 'unattributed']).optional(),
          recipientName: z.string().max(512).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const active = assertActive();
          const sessionId = assertOwnerSession('occasions.save', p.sessionId);
          const saved = await active.saveClassified({ ...p, ...(sessionId !== undefined ? { sessionId } : {}) });
          assertActive();
          return saved;
        },
      });
      ctx.registerRpc({
        method: 'occasions.edit',
        riskClass: 'admin',
        description: 'Edit an existing recurring date or occasion',
        inputSchema: z.object({
          id: z.string().min(1).max(128),
          title: z.string().trim().min(1).max(512).optional(),
          kind: z.enum(['birthday', 'anniversary', 'holiday', 'other']).optional(),
          month: z.number().int().min(1).max(12).optional(),
          day: z.number().int().min(1).max(31).optional(),
          year: z.number().int().min(1900).max(2100).optional(),
          notes: z.string().max(16_384).optional(),
          actionKind: z.enum(['gift-giving', 'remember-only', 'neither']).optional(),
          subjectAttribution: z.enum(['owner', 'other', 'unattributed']).optional(),
          recipientName: z.string().max(512).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const active = assertActive();
          const sessionId = assertOwnerSession('occasions.edit', p.sessionId);
          const { id, ...patch } = p;
          const edited = await active.editClassified(id, { ...patch, ...(sessionId !== undefined ? { sessionId } : {}) });
          assertActive();
          return edited;
        },
      });
      ctx.registerRpc({
        method: 'occasions.classify',
        riskClass: 'admin',
        description: 'Classify an occasion subject attribution and gift/remember interest',
        inputSchema: z.object({
          title: z.string().min(1).max(512),
          notes: z.string().max(16_384).optional(),
          kind: z.enum(['birthday', 'anniversary', 'holiday', 'other']).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const active = assertActive();
          assertOwnerSession('occasions.classify', p.sessionId);
          const classified = await active.classifyOccasion(p.title, p.notes ?? '', p.kind);
          assertActive();
          return classified;
        },
      });
      ctx.registerRpc({
        method: 'occasions.list',
        riskClass: 'admin',
        description: 'List all occasions',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).max(256).optional() }).optional(),
        handler: async (p) => {
          const active = assertActive();
          assertOwnerSession('occasions.list', p?.sessionId);
          return { occasions: active.list() };
        },
      });
      ctx.registerRpc({
        method: 'occasions.upcoming',
        riskClass: 'admin',
        description: 'List upcoming occasions within N days',
        inputSchema: z.object({
          withinDays: z.number().int().min(0).max(366).optional(),
          fromIso: z.string().trim().max(128).refine(isValidStrictIso, 'Invalid ISO date').optional(),
          timezone: z.string().trim().min(1).max(128).refine((tz) => isValidIanaTimeZone(tz), 'Invalid IANA timezone').optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }).optional(),
        handler: async (p) => {
          const active = assertActive();
          assertOwnerSession('occasions.upcoming', p?.sessionId);
          const fromDate = p?.fromIso ? new Date(parseStrictIsoTimestamp(p.fromIso, 'fromIso').ms) : new Date();
          return {
            upcoming: active.upcoming(p?.withinDays ?? 30, fromDate, p?.timezone),
          };
        },
      });
      ctx.registerRpc({
        method: 'occasions.sweepDue',
        riskClass: 'admin',
        description: 'Return actionable upcoming occasions (excludes owner own milestones and already acknowledged years)',
        inputSchema: z.object({
          withinDays: z.number().int().min(0).max(366).optional(),
          fromIso: z.string().trim().max(128).refine(isValidStrictIso, 'Invalid ISO date').optional(),
          timezone: z.string().trim().min(1).max(128).refine((tz) => isValidIanaTimeZone(tz), 'Invalid IANA timezone').optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }).optional(),
        handler: async (p) => {
          const active = assertActive();
          assertOwnerSession('occasions.sweepDue', p?.sessionId);
          const fromDate = p?.fromIso ? new Date(parseStrictIsoTimestamp(p.fromIso, 'fromIso').ms) : new Date();
          return {
            due: active.sweepDue(p?.withinDays ?? 14, fromDate, p?.timezone),
          };
        },
      });
      ctx.registerRpc({
        method: 'occasions.ack',
        riskClass: 'admin',
        description: 'Acknowledge an occasion for a given calendar year',
        inputSchema: z.object({
          occasionId: z.string().min(1).max(128),
          year: z.number().int().min(2000).max(2200),
          note: z.string().max(16_384).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const active = assertActive();
          const sessionId = assertOwnerSession('occasions.ack', p.sessionId);
          return active.acknowledge(p.occasionId, p.year, p.note, sessionId);
        },
      });
      ctx.registerRpc({
        method: 'occasions.gifts.add',
        riskClass: 'admin',
        description: 'Record a gift given for an occasion',
        inputSchema: z.object({
          occasionId: z.string().min(1).max(128),
          year: z.number().int().min(2000).max(2200),
          item: z.string().trim().min(1).max(512),
          priceUsd: z.number().nonnegative().optional(),
          notes: z.string().max(16_384).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const active = assertActive();
          const sessionId = assertOwnerSession('occasions.gifts.add', p.sessionId);
          return active.recordGift({ ...p, ...(sessionId !== undefined ? { sessionId } : {}) });
        },
      });
      ctx.registerRpc({
        method: 'occasions.gifts.list',
        riskClass: 'admin',
        description: 'List past gifts recorded for an occasion',
        inputSchema: z.object({
          occasionId: z.string().min(1).max(128),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const active = assertActive();
          assertOwnerSession('occasions.gifts.list', p.sessionId);
          return { gifts: active.listGifts(p.occasionId) };
        },
      });
      ctx.registerRpc({
        method: 'occasions.plans.save',
        riskClass: 'admin',
        description: 'Save an ambient travel or personal event plan',
        inputSchema: z.object({
          title: z.string().trim().min(1).max(512),
          startIso: z.string().trim().min(1).max(128),
          endIso: z.string().trim().min(1).max(128).optional(),
          destination: z.string().max(512).optional(),
          notes: z.string().max(16_384).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const active = assertActive();
          const sessionId = assertOwnerSession('occasions.plans.save', p.sessionId);
          return active.savePlan({ ...p, ...(sessionId !== undefined ? { sessionId } : {}) });
        },
      });
      ctx.registerRpc({
        method: 'occasions.plans.list',
        riskClass: 'admin',
        description: 'List saved travel and personal plans',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).max(256).optional() }).optional(),
        handler: async (p) => {
          const active = assertActive();
          assertOwnerSession('occasions.plans.list', p?.sessionId);
          return { plans: active.listPlans() };
        },
      });
      ctx.registerRpc({
        method: 'occasions.plans.delete',
        riskClass: 'admin',
        description: 'Delete a saved travel or personal plan',
        inputSchema: z.object({
          id: z.string().min(1).max(128),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const active = assertActive();
          const sessionId = assertOwnerSession('occasions.plans.delete', p.sessionId);
          return { deleted: active.deletePlan(p.id, sessionId) };
        },
      });
      ctx.registerRpc({
        method: 'occasions.delete',
        riskClass: 'admin',
        description: 'Delete an occasion',
        inputSchema: z.object({
          id: z.string().min(1).max(128),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const active = assertActive();
          const sessionId = assertOwnerSession('occasions.delete', p.sessionId);
          return { deleted: active.delete(p.id, sessionId) };
        },
      });
      ctx.registerTool?.({
        name: 'occasions_upcoming',
        description: 'List upcoming actionable birthdays, anniversaries, and occasions with gift/remember cadence stages.',
        riskClass: 'read',
        inputSchema: z.object({ withinDays: z.number().int().min(0).max(366).optional() }),
        activityLabel: () => 'Checking upcoming occasions',
        execute: async (input, toolCtx) => {
          const active = assertActive();
          const toolSessionId = toolCtx?.sessionId?.trim() || undefined;
          const callerSessionId = options?.resolveCallerSessionId?.()?.trim() || undefined;
          if (callerSessionId !== undefined && toolSessionId !== undefined && toolSessionId !== callerSessionId) {
            return {
              output: `Refused occasions_upcoming: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`,
              isError: true,
            };
          }
          const effectiveSessionId = toolSessionId ?? callerSessionId;
          if (options?.isNonOwnerSession?.(effectiveSessionId ?? '')) {
            return {
              output: 'Refused occasions_upcoming: non-owner / peer-exposed session cannot read private owner data.',
              isError: true,
            };
          }
          if (effectiveSessionId !== undefined && active.hasSessionVerifier() && !active.isVerifiedSession(effectiveSessionId)) {
            return {
              output: `Refused occasions_upcoming: unknown or closed sessionId "${effectiveSessionId}".`,
              isError: true,
            };
          }
          const p = input as { withinDays?: number };
          const due = active.sweepDue(p.withinDays ?? 14);
          return {
            output: due.map((d) => `- [${d.id}] ${d.title} (${d.month}/${d.day}, in ${d.daysUntil}d, stage: ${d.cadenceStage})`).join('\n') || '(no due occasions)',
            detail: `${due.length} due occasions`,
          };
        },
      });
      ctx.registerTool?.({
        name: 'occasions_save',
        description: 'Save a recurring birthday, anniversary, or important occasion.',
        riskClass: 'write',
        inputSchema: z.object({
          title: z.string().min(1).max(512),
          kind: z.enum(['birthday', 'anniversary', 'holiday', 'other']).optional(),
          month: z.number().int().min(1).max(12),
          day: z.number().int().min(1).max(31),
          notes: z.string().max(16_384).optional(),
        }),
        activityLabel: (i) => redactLocalText(`Saving occasion ${(i as { title?: string }).title ?? ''}`, options?.getExtraSecrets?.()),
        execute: async (input, toolCtx) => {
          const active = assertActive();
          const toolSessionId = toolCtx?.sessionId?.trim() || undefined;
          const callerSessionId = options?.resolveCallerSessionId?.()?.trim() || undefined;
          if (callerSessionId !== undefined && toolSessionId !== undefined && toolSessionId !== callerSessionId) {
            return {
              output: `Refused occasions_save: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`,
              isError: true,
            };
          }
          const effectiveSessionId = toolSessionId ?? callerSessionId;
          if (options?.isNonOwnerSession?.(effectiveSessionId ?? '')) {
            return {
              output: 'Refused occasions_save: non-owner / peer-exposed session cannot modify private owner occasions.',
              isError: true,
            };
          }
          if (effectiveSessionId !== undefined && active.hasSessionVerifier() && !active.isVerifiedSession(effectiveSessionId)) {
            return {
              output: `Refused occasions_save: unknown or closed sessionId "${effectiveSessionId}".`,
              isError: true,
            };
          }
          const p = input as { title: string; kind?: OccasionRecord['kind']; month: number; day: number; notes?: string };
          const saved = await active.saveClassified({
            ...p,
            ...(effectiveSessionId !== undefined ? { sessionId: effectiveSessionId } : {}),
          });
          assertActive();
          return { output: `Saved occasion ${saved.id}: ${saved.title} (${saved.month}/${saved.day})`, detail: saved.id };
        },
      });
    },
    dispose() {
      disposed = true;
      generation += 1;
      store?.dispose();
      store = null;
    },
  });
}
