import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  calendarDayIn,
  chatsOf,
  clockTime,
  defineModule,
  firstChars,
  isTimeZone,
  MOD_OCCASIONS_DDL,
  unrefTimer,
  userTimeZone,
  type CalendarDay,
  type GoodVibesModule,
} from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { ChangeNotice, runSchemaMigrations, runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';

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

/** When the user acknowledged one reminder. `mod_occasion_acks` has those of a whole year. */
const MOD_OCCASIONS_V4_SQL = 'ALTER TABLE mod_occasion_dispatches ADD COLUMN acked_at INTEGER;';

/**
 * The dates whose reminder nobody chose. Of those that were there before, both apps have said that they are brought up, so
 * for them it counts as chosen.
 */
const MOD_OCCASIONS_V5_SQL = 'CREATE TABLE IF NOT EXISTS mod_occasion_unchosen_reminders (occasion_id TEXT PRIMARY KEY);';

const MOD_OCCASIONS_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_occasions_v1_baseline',
    checksumSource: `${MOD_OCCASIONS_V1_DDL}\n-- additive-v1:action_kind,subject_attribution,recipient_name`,
    up(db: Database): void {
      runStatements(db, MOD_OCCASIONS_V1_DDL);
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
      runStatements(db, MOD_OCCASIONS_V2_SQL);
    },
  },
  {
    version: 3,
    name: 'mod_occasions_v3_remember_who_set_the_subject',
    checksumSource: MOD_OCCASIONS_V3_SQL,
    up(db: Database): void {
      runStatements(db, MOD_OCCASIONS_V3_SQL);
    },
  },
  {
    version: 4,
    name: 'mod_occasions_v4_acknowledge_one_reminder',
    checksumSource: MOD_OCCASIONS_V4_SQL,
    up(db: Database): void {
      runStatements(db, MOD_OCCASIONS_V4_SQL);
    },
  },
  {
    version: 5,
    name: 'mod_occasions_v5_whether_the_reminder_was_chosen',
    checksumSource: MOD_OCCASIONS_V5_SQL,
    up(db: Database): void {
      runStatements(db, MOD_OCCASIONS_V5_SQL);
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
  /** Whether somebody chose `actionKind`, and not the kind of the date or the decision model. */
  readonly isReminderChosen: boolean;
  readonly subjectAttribution: OccasionSubjectAttribution;
  /** The user's own birthday or anniversary. It is only brought up when that was chosen. */
  readonly isOwn: boolean;
  readonly recipientName?: string | undefined;
}

interface OccasionRow {
  readonly id: string;
  readonly title: string;
  readonly kind: string;
  readonly month: number;
  readonly day: number;
  readonly year: number | null;
  readonly notes: string | null;
  readonly action_kind: string | null;
  readonly subject_attribution: string | null;
  readonly recipient_name: string | null;
  readonly is_unchosen: number;
}

const SELECT_DATES = `SELECT *, id IN (SELECT occasion_id FROM mod_occasion_unchosen_reminders) AS is_unchosen FROM mod_occasions`;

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

interface GiftRow {
  readonly id: string;
  readonly occasion_id: string;
  readonly year: number;
  readonly item: string;
  readonly price_usd: number | null;
  readonly notes: string | null;
  readonly created_at: number;
}

const giftOf = (r: GiftRow): OccasionGiftRecord => ({
  id: r.id,
  occasionId: r.occasion_id,
  year: r.year,
  item: r.item,
  ...(r.price_usd !== null ? { priceUsd: r.price_usd } : {}),
  ...(r.notes ? { notes: r.notes } : {}),
  createdAt: r.created_at,
});

interface PlanRow {
  readonly id: string;
  readonly title: string;
  readonly start_iso: string;
  readonly end_iso: string | null;
  readonly destination: string | null;
  readonly notes: string | null;
  readonly created_at: number;
}

const planOf = (r: PlanRow): AmbientPlanRecord => ({
  id: r.id,
  title: r.title,
  startIso: r.start_iso,
  ...(r.end_iso ? { endIso: r.end_iso } : {}),
  ...(r.destination ? { destination: r.destination } : {}),
  ...(r.notes ? { notes: r.notes } : {}),
  createdAt: r.created_at,
});

/** A gift can have been given long ago. */
const GiftYearSchema = z.number().int().min(1000).max(9999);
/** What the decision model reads of a date, however much was written. */
const toJudge = (title: string, notes: string) => ({ title: firstChars(title, 512), notes: firstChars(notes, 16_384) });

const SWITCHED_OFF = 'The important dates were switched off meanwhile, or GoodVibes stopped.';
const DELETED_DATE = 'This date was deleted in the meantime. Add it as a new one if you still need it.';
const DELETED_GIFT = 'This gift was deleted in the meantime. Add it as a new one if you still need it.';
const DELETED_PLAN = 'This plan was deleted in the meantime. Add it as a new one if you still need it.';

const MAX_DAYS_PER_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function occasionUtcForYear(year: number, month: number, day: number): number {
  const effectiveDay = month === 2 && day === 29 && !isLeapYear(year) ? 28 : day;
  return Date.UTC(year, month - 1, effectiveDay);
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

const REMINDER_STAGES = ['plan_gift', 'order_gift', 'final_reminder', 'heads_up', 'day_of'] as const;
export type ReminderStage = (typeof REMINDER_STAGES)[number];
export type OccasionCadenceStage = ReminderStage | 'none';

/** One reminder of a date: each stage it goes through in a year has its own. */
export interface ReminderOf {
  readonly occasionId: string;
  readonly year: number;
  readonly stage: ReminderStage;
}

/** A date whose reminder is due. */
export type DueOccasion = OccasionRecord & { readonly daysUntil: number; readonly targetYear: number; readonly cadenceStage: ReminderStage };

/** For those who tell the user of reminders outside the apps. Several of them stand in one text. */
export interface OutsideReminders {
  /** Whether what was said about them at that time still holds, and the user has not acknowledged them in an app. */
  readonly areStillSo: (reminders: string, saidAt: number) => boolean;
  /** The user was told, so they are not brought up again. */
  readonly given: (reminders: string) => void;
}

/** `reminders` stands for them in `OutsideReminders`. */
type OnDue = (due: readonly DueOccasion[], reminders: string) => void;

const reminderName = ({ id, targetYear, cadenceStage }: DueOccasion): string => `${id}/${targetYear}/${cadenceStage}`;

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

/** Where the reminder of a date stands: the stage it is at, or why it has none now. */
type OccasionStanding = ReminderStage | 'later' | 'never' | 'own' | 'acknowledged';

const STANDING_FOR_AGENT: Readonly<Record<OccasionStanding, string>> = {
  plan_gift: 'plan_gift, time to think of a gift',
  order_gift: 'order_gift, time to get the gift',
  final_reminder: 'final_reminder, the last days before it',
  heads_up: 'heads_up, the last days before it',
  day_of: 'day_of, it is today',
  later: 'none yet, too early for a reminder',
  never: 'none, set to have no reminder',
  own: "none, it is the user's own date and they chose no reminder for it",
  acknowledged: 'none any more, the user has acknowledged it',
};

const DAY_AND_MONTH = new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });

/** The first reminder comes this many days before a date. */
const REMINDED_DAYS = 14;
/** The hour from which the reminders of a day are brought up. */
const MORNING = 8;
const MINUTE_MS = 60_000;

const STRICT_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:([Zz])|([+-])(\d{2}):?(\d{2}))?)?$/;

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

/** When a plan begins and ends, as it is stored. */
function planTimes(startIso: string, endIso: string | null | undefined): { readonly start: string; readonly end: string | null } {
  const start = parseStrictIsoTimestamp(startIso, 'plan startIso');
  if (endIso === null || endIso === undefined) return { start: start.iso, end: null };
  const end = parseStrictIsoTimestamp(endIso, 'plan endIso');
  // A last day without a time is that whole day, also when the plan begins at noon of it
  if (end.ms < start.ms && end.iso !== `${start.iso.slice(0, 10)}T00:00:00.000Z`) throw new Error('Plan endIso cannot precede startIso');
  return { start: start.iso, end: end.iso };
}

function isValidStrictIso(raw: string): boolean {
  try {
    parseStrictIsoTimestamp(raw, 'ISO date');
    return true;
  } catch {
    return false;
  }
}

/** Where to count from. A date without an offset is that day in every time zone. */
function parseFrom(raw: string | undefined): Date | CalendarDay {
  if (!raw) return new Date();
  const { ms } = parseStrictIsoTimestamp(raw, 'fromIso');
  const [, year, month, day, , , , , utc, sign] = STRICT_ISO_RE.exec(raw.trim()) ?? [];
  return utc === undefined && sign === undefined ? { year: Number(year), month: Number(month), day: Number(day) } : new Date(ms);
}

/** Such as `2027-01-07`. */
const dayIn = (zone: string, at: number): string => new Date(clockTime(at, zone)).toISOString().slice(0, 10);

export class OccasionStore implements OutsideReminders {
  private nextLook: ReturnType<typeof setTimeout> | undefined;
  /** The day it was at the last look, and the one whose morning is over. */
  private day: string | undefined;
  private morningOf: string | undefined;
  private disposed = false;
  private markedDatesJudged = false;
  private readonly disposeController = new AbortController();
  private readonly notice: ChangeNotice;
  /** Which chats may use the dates. */
  readonly chats: ReturnType<typeof chatsOf>;

  constructor(
    private readonly db: Database,
    private readonly options?: {
      readonly getOwnerNames?: (() => readonly string[]) | undefined;
      readonly getTimeZone?: (() => string | undefined) | undefined;
      readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
      readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
      readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
      readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
      readonly onChanged?: (() => void) | undefined;
    },
  ) {
    runSchemaMigrations(this.db, 'mod-occasions', MOD_OCCASIONS_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
    this.notice = new ChangeNotice(this.options?.onChanged);
    this.chats = chatsOf({ ...options, isKnownSession: options?.isKnownSession ?? ((id) => this.isKnownInDb(id)) }, 'your dates');
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error(SWITCHED_OFF);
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
      this.notice.changed();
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

  private isKnownInDb(sessionId: string): boolean {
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

  dispose(): void {
    this.disposed = true;
    this.notice.end();
    clearTimeout(this.nextLook);
    this.disposeController.abort(new Error(SWITCHED_OFF));
  }

  /** `input` has whose date it is and when it is brought up where the user said so; `judged` is what the decision model says. */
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
  }, judged?: Pick<OccasionRecord, 'subjectAttribution' | 'actionKind'>): OccasionRecord {
    this.assertNotDisposed();
    this.chats.ofCall(input.sessionId);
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
    const title = input.title.trim();
    if (!title) throw new Error('Occasion title cannot be empty');
    const id = `occ_${randomUUID().slice(0, 10)}`;
    const kind = input.kind ?? 'other';
    const notes = input.notes;
    const ownerNames = this.options?.getOwnerNames?.() ?? [];
    const subjectAttribution = input.subjectAttribution ?? judged?.subjectAttribution ?? inferSubjectAttribution(title, ownerNames);
    const actionKind: OccasionActionKind = input.actionKind ?? judged?.actionKind ?? defaultActionKindForKind(kind);
    const recipientName = input.recipientName?.trim() || undefined;

    this.db.transaction(() => {
      this.db.query(
        'INSERT INTO mod_occasions (id, title, kind, month, day, year, notes, action_kind, subject_attribution, recipient_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(id, title, kind, input.month, input.day, input.year ?? null, notes ?? null, actionKind, subjectAttribution, recipientName ?? null);
      if (input.actionKind === undefined) this.db.query('INSERT INTO mod_occasion_unchosen_reminders (occasion_id) VALUES (?)').run(id);
      if (input.subjectAttribution !== undefined) this.rememberSubjectSet(id);
    })();
    this.notice.changed();
    return this.get(id)!;
  }

  get(id: string): OccasionRecord | null {
    const row = this.db.query<OccasionRow, [string]>(`${SELECT_DATES} WHERE id = ?`).get(id);
    return row && this.recordOf(row, this.options?.getOwnerNames?.() ?? []);
  }

  private recordOf(row: OccasionRow, ownerNames: readonly string[]): OccasionRecord {
    const subjectAttribution = (row.subject_attribution as OccasionSubjectAttribution | null) ?? 'unattributed';
    return {
      id: row.id,
      title: row.title,
      kind: row.kind as OccasionRecord['kind'],
      month: row.month,
      day: row.day,
      ...(row.year !== null ? { year: row.year } : {}),
      ...(row.notes !== null ? { notes: row.notes } : {}),
      actionKind: (row.action_kind as OccasionActionKind | null) ?? 'remember-only',
      isReminderChosen: row.is_unchosen === 0,
      subjectAttribution,
      // The user may have entered their name only after the date
      isOwn: subjectAttribution === 'owner' || (subjectAttribution === 'unattributed' && inferSubjectAttribution(row.title, ownerNames) === 'owner'),
      ...(row.recipient_name ? { recipientName: row.recipient_name } : {}),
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
    this.chats.ofCall(patch.sessionId);
    this.judgeMarkedDates();
    const existing = this.get(id);
    if (!existing) throw new Error(DELETED_DATE);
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
    const title = patch.title !== undefined ? patch.title.trim() : existing.title;
    if (!title) throw new Error('Occasion title cannot be empty');
    const kind = patch.kind ?? existing.kind;
    const notes = patch.notes ?? existing.notes;
    const actionKind = patch.actionKind ?? (existing.isReminderChosen || kind === existing.kind ? existing.actionKind : defaultActionKindForKind(kind));
    // A new title can make it somebody else's date: "Dan's birthday" becomes "Dan's wife's birthday"
    const subjectAttribution = patch.subjectAttribution
      ?? (title === existing.title || this.isSubjectSet(id)
        ? existing.subjectAttribution
        : judged ?? inferSubjectAttribution(title, this.options?.getOwnerNames?.() ?? []));
    const recipientName = patch.recipientName !== undefined ? (patch.recipientName.trim() || undefined) : existing.recipientName;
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
      if (patch.actionKind !== undefined) this.db.query('DELETE FROM mod_occasion_unchosen_reminders WHERE occasion_id = ?').run(id);
      if (patch.subjectAttribution !== undefined) this.rememberSubjectSet(id);
      if (cadenceChanged) {
        this.db.query('DELETE FROM mod_occasion_dispatches WHERE occasion_id = ?').run(id);
      }
    })();
    this.notice.changed();
    return this.get(id)!;
  }

  /** Classify with System One batteries when `subjectAttribution` or `actionKind` is omitted, then save. */
  async saveClassified(input: Parameters<OccasionStore['save']>[0]): Promise<OccasionRecord> {
    this.assertNotDisposed();
    this.chats.ofCall(input.sessionId);
    if ((input.subjectAttribution === undefined || input.actionKind === undefined) && this.options?.judgmentPort?.()) {
      const classified = await this.classifyOccasion(input.title, input.notes ?? '', input.kind);
      this.assertNotDisposed();
      return this.save(input, classified);
    }
    return this.save(input);
  }

  /** Edits an occasion. The decision model, where one is set, judges a new title like that of a new occasion. */
  async editClassified(id: string, patch: Parameters<OccasionStore['edit']>[1]): Promise<OccasionRecord> {
    this.assertNotDisposed();
    this.chats.ofCall(patch.sessionId);
    this.judgeMarkedDates();
    const existing = this.get(id);
    const title = patch.title?.trim();
    const port = this.options?.judgmentPort?.();
    if (!port || !existing || !title || title === existing.title || patch.subjectAttribution !== undefined || this.isSubjectSet(id)) {
      return this.edit(id, patch);
    }
    const judged = await this.judgeSubject(port, title, patch.notes ?? existing.notes ?? '');
    return this.edit(id, patch, judged);
  }

  list(): OccasionRecord[] {
    this.judgeMarkedDates();
    const ownerNames = this.options?.getOwnerNames?.() ?? [];
    return this.db.query<OccasionRow, []>(`${SELECT_DATES} ORDER BY month ASC, day ASC`).all()
      .map((row) => this.recordOf(row, ownerNames));
  }

  private timeZone(): string {
    return userTimeZone(this.options?.getTimeZone?.());
  }

  upcoming(
    withinDays = 30,
    from: Date | CalendarDay = new Date(),
    timezone?: string,
  ): Array<OccasionRecord & { readonly daysUntil: number; readonly targetYear: number }> {
    if (from instanceof Date && Number.isNaN(from.getTime())) throw new Error('Invalid date');
    if (!Number.isFinite(withinDays) || withinDays < 0) throw new Error('withinDays must be a non-negative finite number');
    const cappedDays = Math.min(366, Math.floor(withinDays));
    const zone = timezone === undefined ? this.timeZone() : userTimeZone(timezone);
    const today = from instanceof Date ? calendarDayIn(zone, from) : from;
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
    this.chats.ofCall(sessionId);
    if (!this.get(occasionId)) throw new Error(DELETED_DATE);
    this.db.query(
      'INSERT OR REPLACE INTO mod_occasion_acks (occasion_id, year, acked_at, note) VALUES (?, ?, ?, ?)',
    ).run(occasionId, year, Date.now(), note || null);
    this.notice.changed();
    return { ok: true };
  }

  /** The other reminders of that date still come. */
  acknowledgeReminder({ occasionId, year, stage }: ReminderOf, sessionId?: string): { readonly ok: boolean } {
    this.assertNotDisposed();
    this.chats.ofCall(sessionId);
    const now = Date.now();
    this.db.query(`INSERT INTO mod_occasion_dispatches (occasion_id, year, stage, dispatched_at, acked_at)
      SELECT id, ?, ?, ?, ? FROM mod_occasions WHERE id = ?
      ON CONFLICT DO UPDATE SET acked_at = excluded.acked_at`).run(year, stage, now, now, occasionId);
    this.notice.changed();
    return { ok: true };
  }

  isAcknowledged(occasionId: string, year: number): boolean {
    return Boolean(
      this.db.query<{ occasion_id: string }, [string, number]>(
        'SELECT occasion_id FROM mod_occasion_acks WHERE occasion_id = ? AND year = ?',
      ).get(occasionId, year),
    );
  }

  /** How far a reminder has come; null while the user knows nothing of it. */
  private stateOf({ occasionId, year, stage }: ReminderOf): { readonly acked_at: number | null } | null {
    return this.db.query<{ acked_at: number | null }, [string, number, string]>(
      'SELECT acked_at FROM mod_occasion_dispatches WHERE occasion_id = ? AND year = ? AND stage = ?',
    ).get(occasionId, year, stage);
  }

  /** The user was told of these reminders, or an app shows them. */
  noteGiven(reminders: readonly ReminderOf[]): void {
    this.assertNotDisposed();
    this.db.transaction(() => {
      const note = this.db.query(`INSERT OR IGNORE INTO mod_occasion_dispatches (occasion_id, year, stage, dispatched_at)
        SELECT id, ?, ?, ? FROM mod_occasions WHERE id = ?`);
      for (const { occasionId, year, stage } of reminders) note.run(year, stage, Date.now(), occasionId);
    })();
  }

  private standingOf(
    { id, actionKind, isReminderChosen, isOwn, targetYear, daysUntil }: OccasionRecord & { readonly targetYear: number; readonly daysUntil: number },
  ): OccasionStanding {
    if (actionKind === 'neither') return 'never';
    if (isOwn && !isReminderChosen) return 'own';
    if (this.isAcknowledged(id, targetYear)) return 'acknowledged';
    const stage = resolveOccasionCadenceStage(actionKind, daysUntil);
    return stage === 'none' ? 'later' : stage;
  }

  /** The dates of the next days as the agent reads them, one line each. */
  listForAgent(withinDays: number): { readonly output: string; readonly count: number } {
    const dates = this.upcoming(withinDays);
    const lines = dates.map((date) => {
      const { id, title, kind, month, day, notes, targetYear, daysUntil } = date;
      const noted = notes?.trim() ? `\n  Notes: ${notes.trim().replaceAll('\n', '\n  ')}` : '';
      const when = daysUntil === 0 ? 'today' : daysUntil === 1 ? 'tomorrow' : `in ${daysUntil} days`;
      return `- [${id}] ${title} (${kind}), ${DAY_AND_MONTH.format(occasionUtcForYear(targetYear, month, day))}, ${when}. Reminder: ${STANDING_FOR_AGENT[this.standingOf(date)]}${noted}`;
    });
    return { output: lines.join('\n') || `(no dates in the next ${withinDays} days)`, count: dates.length };
  }

  /** The dates whose reminder is due and not acknowledged, for the year or for the stage it is at. */
  sweepDue(withinDays = REMINDED_DAYS, from: Date | CalendarDay = new Date(), timezone?: string): DueOccasion[] {
    return this.upcoming(withinDays, from, timezone).flatMap((occ) => {
      const standing = this.standingOf(occ);
      if (standing === 'later' || standing === 'never' || standing === 'own' || standing === 'acknowledged') return [];
      const isAcknowledged = typeof this.stateOf({ occasionId: occ.id, year: occ.targetYear, stage: standing })?.acked_at === 'number';
      return isAcknowledged ? [] : [{ ...occ, cadenceStage: standing }];
    });
  }

  private dueOf(reminders: string): readonly DueOccasion[] {
    const names = new Set(reminders.split(','));
    return this.sweepDue().filter((due) => names.has(reminderName(due)));
  }

  readonly areStillSo = (reminders: string, saidAt: number): boolean => {
    if (this.disposed) return false;
    const zone = this.timeZone();
    // It was said in how many days they are
    return dayIn(zone, saidAt) === dayIn(zone, Date.now()) && this.dueOf(reminders).length > 0;
  };

  readonly given = (reminders: string): void => {
    if (this.disposed) return;
    this.noteGiven(this.dueOf(reminders).map(({ id, targetYear, cadenceStage }) => ({ occasionId: id, year: targetYear, stage: cadenceStage })));
  };

  /**
   * Hands on what the user was not told of yet: at once, and from then on at eight each morning. A timer stands still while
   * the computer is asleep, so the clock is looked at each minute, and what came in between is there after waking up.
   */
  startLooking(onDue: OnDue): void {
    if (this.disposed) return;
    this.look(onDue, Date.now(), true);
    const goOn = (): void => {
      this.nextLook = setTimeout(() => {
        this.look(onDue);
        goOn();
      }, MINUTE_MS - Date.now() % MINUTE_MS);
      unrefTimer(this.nextLook);
    };
    clearTimeout(this.nextLook);
    goOn();
  }

  look(onDue: OnDue, now = Date.now(), isStart = false): void {
    try {
      const zone = this.timeZone();
      const day = dayIn(zone, now);
      // The apps say in how many days a date is
      if (this.day !== undefined && this.day !== day) this.notice.changed();
      this.day = day;
      const isMorning = new Date(clockTime(now, zone)).getUTCHours() >= MORNING && this.morningOf !== day;
      if (!isMorning && !isStart) return;
      const due = this.sweepDue(REMINDED_DAYS, new Date(now))
        .filter(({ id, targetYear, cadenceStage }) => this.stateOf({ occasionId: id, year: targetYear, stage: cadenceStage }) === null);
      if (due.length > 0) onDue(due, due.map(reminderName).join(','));
      if (isMorning) this.morningOf = day;
    } catch {
      // The database can be busy, or closing. It is looked at again in a minute.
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
    this.chats.ofCall(input.sessionId);
    if (!this.get(input.occasionId)) throw new Error(DELETED_DATE);
    const item = input.item.trim();
    if (!item) throw new Error('Gift item cannot be empty');
    const gift: GiftRow = {
      id: `gift_${randomUUID().slice(0, 10)}`,
      occasion_id: input.occasionId,
      year: input.year,
      item,
      price_usd: input.priceUsd ?? null,
      notes: input.notes || null,
      created_at: Date.now(),
    };
    this.db.query(
      'INSERT INTO mod_occasion_gifts (id, occasion_id, year, item, price_usd, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(gift.id, gift.occasion_id, gift.year, gift.item, gift.price_usd, gift.notes, gift.created_at);
    this.notice.changed();
    return giftOf(gift);
  }

  /** What isn't given stays as it is. */
  editGift(id: string, patch: {
    readonly year?: number | undefined;
    readonly item?: string | undefined;
    /** `null` takes the price out. */
    readonly priceUsd?: number | null | undefined;
    readonly notes?: string | undefined;
    readonly sessionId?: string | undefined;
  }): OccasionGiftRecord {
    this.assertNotDisposed();
    this.chats.ofCall(patch.sessionId);
    const before = this.db.query<GiftRow, [string]>('SELECT * FROM mod_occasion_gifts WHERE id = ?').get(id);
    if (!before) throw new Error(DELETED_GIFT);
    const item = patch.item?.trim() ?? before.item;
    if (!item) throw new Error('Gift item cannot be empty');
    const gift: GiftRow = {
      ...before,
      year: patch.year ?? before.year,
      item,
      price_usd: patch.priceUsd === undefined ? before.price_usd : patch.priceUsd,
      notes: patch.notes === undefined ? before.notes : patch.notes || null,
    };
    this.db.query('UPDATE mod_occasion_gifts SET year = ?, item = ?, price_usd = ?, notes = ? WHERE id = ?')
      .run(gift.year, gift.item, gift.price_usd, gift.notes, id);
    this.notice.changed();
    return giftOf(gift);
  }

  deleteGift(id: string, sessionId?: string): boolean {
    this.assertNotDisposed();
    this.chats.ofCall(sessionId);
    const deleted = this.db.query('DELETE FROM mod_occasion_gifts WHERE id = ?').run(id).changes > 0;
    if (deleted) this.notice.changed();
    return deleted;
  }

  listGifts(occasionId: string): OccasionGiftRecord[] {
    return this.db.query<GiftRow, [string]>(
      'SELECT * FROM mod_occasion_gifts WHERE occasion_id = ? ORDER BY year DESC, created_at DESC',
    ).all(occasionId).map(giftOf);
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
    this.chats.ofCall(input.sessionId);
    const { start, end } = planTimes(input.startIso, input.endIso);
    const title = input.title.trim();
    if (!title) throw new Error('Plan title cannot be empty');
    const plan: PlanRow = {
      id: `plan_${randomUUID().slice(0, 10)}`,
      title,
      start_iso: start,
      end_iso: end,
      destination: input.destination?.trim() || null,
      notes: input.notes || null,
      created_at: Date.now(),
    };
    this.db.query(
      'INSERT INTO mod_occasion_plans (id, title, start_iso, end_iso, destination, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(plan.id, plan.title, plan.start_iso, plan.end_iso, plan.destination, plan.notes, plan.created_at);
    this.notice.changed();
    return planOf(plan);
  }

  /** What isn't given stays as it is. */
  editPlan(id: string, patch: {
    readonly title?: string | undefined;
    readonly startIso?: string | undefined;
    /** `null` takes the end out. */
    readonly endIso?: string | null | undefined;
    readonly destination?: string | undefined;
    readonly notes?: string | undefined;
    readonly sessionId?: string | undefined;
  }): AmbientPlanRecord {
    this.assertNotDisposed();
    this.chats.ofCall(patch.sessionId);
    const before = this.db.query<PlanRow, [string]>('SELECT * FROM mod_occasion_plans WHERE id = ?').get(id);
    if (!before) throw new Error(DELETED_PLAN);
    const { start, end } = planTimes(patch.startIso ?? before.start_iso, patch.endIso === undefined ? before.end_iso : patch.endIso);
    const title = patch.title?.trim() ?? before.title;
    if (!title) throw new Error('Plan title cannot be empty');
    const plan: PlanRow = {
      ...before,
      title,
      start_iso: start,
      end_iso: end,
      destination: patch.destination === undefined ? before.destination : patch.destination.trim() || null,
      notes: patch.notes === undefined ? before.notes : patch.notes || null,
    };
    this.db.query('UPDATE mod_occasion_plans SET title = ?, start_iso = ?, end_iso = ?, destination = ?, notes = ? WHERE id = ?')
      .run(plan.title, plan.start_iso, plan.end_iso, plan.destination, plan.notes, id);
    this.notice.changed();
    return planOf(plan);
  }

  deletePlan(id: string, sessionId?: string): boolean {
    this.assertNotDisposed();
    this.chats.ofCall(sessionId);
    const deleted = this.db.query('DELETE FROM mod_occasion_plans WHERE id = ?').run(id).changes > 0;
    if (deleted) this.notice.changed();
    return deleted;
  }

  listPlans(): AmbientPlanRecord[] {
    return this.db.query<PlanRow, []>('SELECT * FROM mod_occasion_plans ORDER BY start_iso ASC').all().map(planOf);
  }

  async classifyOccasion(
    title: string,
    notes = '',
    kind?: OccasionRecord['kind'],
  ): Promise<{
    readonly subjectAttribution: OccasionSubjectAttribution;
    readonly actionKind: OccasionActionKind;
  }> {
    this.assertNotDisposed();
    let subjectAttribution = inferSubjectAttribution(title, this.options?.getOwnerNames?.() ?? []);
    let actionKind: OccasionActionKind = defaultActionKindForKind(kind);
    const port = this.options?.judgmentPort?.();
    if (port) {
      subjectAttribution = await this.judgeSubject(port, title, notes);
      this.assertNotDisposed();
      try {
        const i = await occasionInterestBattery.run(
          port,
          toJudge(title, notes),
          { site: 'mod-occasions.interest', signal: this.disposeController.signal },
        );
        if (i.readings.action_kind.outcome === 'act') actionKind = i.readings.action_kind.choice;
      } catch { /* fallback to deterministic */ }
      this.assertNotDisposed();
    }
    return { subjectAttribution, actionKind };
  }

  /**
   * Whose date it is by the decision model, and by the title alone where the model isn't sure or gives no answer. How long
   * it may take is set with the model.
   */
  private async judgeSubject(
    port: JudgmentPort,
    title: string,
    notes: string,
  ): Promise<OccasionSubjectAttribution> {
    const ownerNames = this.options?.getOwnerNames?.() ?? [];
    try {
      const { readings: { subject } } = await occasionSubjectBattery.run(
        port,
        { ownerNames: [...ownerNames], ...toJudge(title, notes) },
        { site: 'mod-occasions.subject', signal: this.disposeController.signal },
      );
      if (subject.outcome === 'act') return subject.choice;
    } catch { /* fallback to deterministic */ }
    return inferSubjectAttribution(title, ownerNames);
  }

  delete(id: string, sessionId?: string): boolean {
    this.assertNotDisposed();
    this.chats.ofCall(sessionId);
    const runTx = this.db.transaction((): boolean => {
      const deleted = this.db.query('DELETE FROM mod_occasions WHERE id = ?').run(id).changes > 0;
      if (deleted) {
        this.db.query('DELETE FROM mod_occasion_acks WHERE occasion_id = ?').run(id);
        this.db.query('DELETE FROM mod_occasion_dispatches WHERE occasion_id = ?').run(id);
        this.db.query('DELETE FROM mod_occasion_gifts WHERE occasion_id = ?').run(id);
        this.db.query('DELETE FROM mod_occasion_set_subjects WHERE occasion_id = ?').run(id);
        this.db.query('DELETE FROM mod_occasion_unchosen_reminders WHERE occasion_id = ?').run(id);
      }
      return deleted;
    });
    const wasThere = runTx.immediate();
    if (wasThere) this.notice.changed();
    return wasThere;
  }
}

export function createOccasionsModule(
  db: Database,
  options?: {
    readonly getOwnerNames?: (() => readonly string[]) | undefined;
    readonly getTimeZone?: (() => string | undefined) | undefined;
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
    readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
    readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
    readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
    /** Called after dates, plans or gift ideas changed, once for all that happens in one go. */
    readonly onChanged?: (() => void) | undefined;
    /** Tells the user outside the apps of what is due, and says to `OutsideReminders` which of it has arrived. */
    readonly onDue?: OnDue | undefined;
    readonly onOutsideReminders?: ((reminders: OutsideReminders) => void) | undefined;
    /** Resolves when somebody can be told. */
    readonly whenStarted?: (() => Promise<void>) | undefined;
  },
): GoodVibesModule {
  let store: OccasionStore | null = null;
  let disposed = false;
  let generation = 0;
  return defineModule({
    manifest: {
      id: 'mod-occasions',
      name: 'Important Dates & Occasions',
      version: '4.7.2',
      kind: 'tool-pack',
      description: 'Track birthdays, anniversaries, gift history, ambient travel plans, owner-subject attribution, and per-year acks',
      capabilities: [
        'occasions.save', 'occasions.edit', 'occasions.classify', 'occasions.list', 'occasions.upcoming', 'occasions.sweepDue',
        'occasions.ack', 'occasions.shown', 'occasions.gifts.add', 'occasions.gifts.edit', 'occasions.gifts.list', 'occasions.gifts.delete',
        'occasions.plans.save', 'occasions.plans.edit', 'occasions.plans.list', 'occasions.plans.delete', 'occasions.delete',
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
        'mod_occasion_unchosen_reminders',
      ]);
      disposed = false;
      generation += 1;
      const gen = generation;
      store?.dispose();
      const st = new OccasionStore(db, options);
      store = st;
      const assertActive = (): OccasionStore => {
        if (disposed || gen !== generation || store !== st) {
          throw new Error(SWITCHED_OFF);
        }
        return st;
      };
      options?.onOutsideReminders?.(st);
      const onDue = options?.onDue;
      if (onDue) void Promise.resolve(options.whenStarted?.()).then(() => st.startLooking(onDue), () => {});
      const { chats } = st;
      ctx.registerRpc({
        method: 'occasions.save',
        riskClass: 'admin',
        description: 'Save a date that comes every year',
        inputSchema: z.object({
          title: z.string().trim().min(1),
          kind: z.enum(['birthday', 'anniversary', 'holiday', 'other']).optional(),
          month: z.number().int().min(1).max(12),
          day: z.number().int().min(1).max(31),
          year: z.number().int().min(1900).max(2100).optional(),
          notes: z.string().optional(),
          actionKind: z.enum(['gift-giving', 'remember-only', 'neither']).optional(),
          subjectAttribution: z.enum(['owner', 'other', 'unattributed']).optional(),
          recipientName: z.string().max(512).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const active = assertActive();
          const sessionId = chats.ofCall(p.sessionId);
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
          title: z.string().trim().min(1).optional(),
          kind: z.enum(['birthday', 'anniversary', 'holiday', 'other']).optional(),
          month: z.number().int().min(1).max(12).optional(),
          day: z.number().int().min(1).max(31).optional(),
          year: z.number().int().min(1900).max(2100).optional(),
          notes: z.string().optional(),
          actionKind: z.enum(['gift-giving', 'remember-only', 'neither']).optional(),
          subjectAttribution: z.enum(['owner', 'other', 'unattributed']).optional(),
          recipientName: z.string().max(512).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const active = assertActive();
          const sessionId = chats.ofCall(p.sessionId);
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
          title: z.string().min(1),
          notes: z.string().optional(),
          kind: z.enum(['birthday', 'anniversary', 'holiday', 'other']).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const active = assertActive();
          chats.ofCall(p.sessionId);
          const classified = await active.classifyOccasion(p.title, p.notes ?? '', p.kind);
          assertActive();
          return classified;
        },
      });
      ctx.registerRpc({
        method: 'occasions.list',
        riskClass: 'read',
        description: 'List all occasions',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).max(256).optional() }).optional(),
        handler: async (p) => {
          const active = assertActive();
          chats.ofCall(p?.sessionId);
          return { occasions: active.list() };
        },
      });
      ctx.registerRpc({
        method: 'occasions.upcoming',
        riskClass: 'read',
        description: 'List upcoming occasions within N days',
        inputSchema: z.object({
          withinDays: z.number().int().min(0).max(366).optional(),
          fromIso: z.string().trim().max(128).refine(isValidStrictIso, 'Invalid ISO date').optional(),
          timezone: z.string().trim().min(1).max(128).refine(isTimeZone, 'Invalid IANA timezone').optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }).optional(),
        handler: async (p) => {
          const active = assertActive();
          chats.ofCall(p?.sessionId);
          return {
            upcoming: active.upcoming(p?.withinDays ?? 30, parseFrom(p?.fromIso), p?.timezone),
          };
        },
      });
      ctx.registerRpc({
        method: 'occasions.sweepDue',
        riskClass: 'read',
        description: 'Return the dates whose reminder is due and not acknowledged yet. An own date of the user is among them only when a reminder was chosen for it',
        inputSchema: z.object({
          withinDays: z.number().int().min(0).max(366).optional(),
          fromIso: z.string().trim().max(128).refine(isValidStrictIso, 'Invalid ISO date').optional(),
          timezone: z.string().trim().min(1).max(128).refine(isTimeZone, 'Invalid IANA timezone').optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }).optional(),
        handler: async (p) => {
          const active = assertActive();
          chats.ofCall(p?.sessionId);
          return {
            due: active.sweepDue(p?.withinDays, parseFrom(p?.fromIso), p?.timezone),
          };
        },
      });
      ctx.registerRpc({
        method: 'occasions.ack',
        riskClass: 'admin',
        description: 'Acknowledge the reminder of a date at one stage, or without a stage all its reminders in that calendar year',
        inputSchema: z.object({
          occasionId: z.string().min(1).max(128),
          year: z.number().int().min(2000).max(2200),
          stage: z.enum(REMINDER_STAGES).optional(),
          note: z.string().max(16_384).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async ({ occasionId, year, stage, note, sessionId: from }) => {
          const active = assertActive();
          const sessionId = chats.ofCall(from);
          return stage === undefined
            ? active.acknowledge(occasionId, year, note, sessionId)
            : active.acknowledgeReminder({ occasionId, year, stage }, sessionId);
        },
      });
      ctx.registerRpc({
        method: 'occasions.shown',
        riskClass: 'write',
        description: 'Say that an app shows these reminders, so that they are not brought up again elsewhere',
        inputSchema: z.object({
          reminders: z.array(z.object({
            occasionId: z.string().min(1).max(128),
            year: z.number().int().min(2000).max(2200),
            stage: z.enum(REMINDER_STAGES),
          })).max(1_000),
        }),
        handler: async ({ reminders }) => {
          assertActive().noteGiven(reminders);
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'occasions.gifts.add',
        riskClass: 'admin',
        description: 'Record a gift given for an occasion',
        inputSchema: z.object({
          occasionId: z.string().min(1).max(128),
          year: GiftYearSchema,
          item: z.string().trim().min(1),
          priceUsd: z.number().nonnegative().optional(),
          notes: z.string().optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const active = assertActive();
          const sessionId = chats.ofCall(p.sessionId);
          return active.recordGift({ ...p, ...(sessionId !== undefined ? { sessionId } : {}) });
        },
      });
      ctx.registerRpc({
        method: 'occasions.gifts.edit',
        riskClass: 'admin',
        description: 'Change a gift recorded for an occasion. What isn\'t given stays; `priceUsd: null` and empty notes take out what was there',
        inputSchema: z.object({
          id: z.string().min(1).max(128),
          year: GiftYearSchema.optional(),
          item: z.string().trim().min(1).optional(),
          priceUsd: z.number().nonnegative().nullable().optional(),
          notes: z.string().optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async ({ id, ...patch }) => {
          const active = assertActive();
          const sessionId = chats.ofCall(patch.sessionId);
          return active.editGift(id, { ...patch, ...(sessionId !== undefined ? { sessionId } : {}) });
        },
      });
      ctx.registerRpc({
        method: 'occasions.gifts.delete',
        riskClass: 'admin',
        description: 'Delete a gift recorded for an occasion',
        inputSchema: z.object({
          id: z.string().min(1).max(128),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const active = assertActive();
          return { deleted: active.deleteGift(p.id, chats.ofCall(p.sessionId)) };
        },
      });
      ctx.registerRpc({
        method: 'occasions.gifts.list',
        riskClass: 'read',
        description: 'List past gifts recorded for an occasion',
        inputSchema: z.object({
          occasionId: z.string().min(1).max(128),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const active = assertActive();
          chats.ofCall(p.sessionId);
          return { gifts: active.listGifts(p.occasionId) };
        },
      });
      ctx.registerRpc({
        method: 'occasions.plans.save',
        riskClass: 'admin',
        description: 'Save an ambient travel or personal event plan',
        inputSchema: z.object({
          title: z.string().trim().min(1),
          startIso: z.string().trim().min(1).max(128),
          endIso: z.string().trim().min(1).max(128).optional(),
          destination: z.string().optional(),
          notes: z.string().optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const active = assertActive();
          const sessionId = chats.ofCall(p.sessionId);
          return active.savePlan({ ...p, ...(sessionId !== undefined ? { sessionId } : {}) });
        },
      });
      ctx.registerRpc({
        method: 'occasions.plans.edit',
        riskClass: 'admin',
        description: 'Change a saved travel or personal plan. What isn\'t given stays; `endIso: null`, an empty destination and empty notes take out what was there',
        inputSchema: z.object({
          id: z.string().min(1).max(128),
          title: z.string().trim().min(1).optional(),
          startIso: z.string().trim().min(1).max(128).optional(),
          endIso: z.string().trim().min(1).max(128).nullable().optional(),
          destination: z.string().optional(),
          notes: z.string().optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async ({ id, ...patch }) => {
          const active = assertActive();
          const sessionId = chats.ofCall(patch.sessionId);
          return active.editPlan(id, { ...patch, ...(sessionId !== undefined ? { sessionId } : {}) });
        },
      });
      ctx.registerRpc({
        method: 'occasions.plans.list',
        riskClass: 'read',
        description: 'List saved travel and personal plans',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).max(256).optional() }).optional(),
        handler: async (p) => {
          const active = assertActive();
          chats.ofCall(p?.sessionId);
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
          const sessionId = chats.ofCall(p.sessionId);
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
          const sessionId = chats.ofCall(p.sessionId);
          return { deleted: active.delete(p.id, sessionId) };
        },
      });
      ctx.registerTool?.({
        name: 'occasions_upcoming',
        description: 'List the birthdays, anniversaries, holidays and other dates of the next days (`withinDays`, 30 without it), each with the stage its reminder is at and the notes saved for it. Those without a reminder are listed too, with the reason.',
        riskClass: 'read',
        inputSchema: z.object({ withinDays: z.number().int().min(0).max(366).optional() }),
        activityLabel: () => 'Checking upcoming occasions',
        execute: async (input, toolCtx) => {
          const active = assertActive();
          const { refusal } = chats.ofTool(toolCtx?.sessionId);
          if (refusal !== undefined) return { output: refusal, isError: true };
          const { withinDays = 30 } = input as { withinDays?: number };
          const { output, count } = active.listForAgent(withinDays);
          return { output, detail: count === 1 ? '1 date' : `${count} dates` };
        },
      });
      ctx.registerTool?.({
        name: 'occasions_save',
        description: 'Save a recurring birthday, anniversary, or important occasion.',
        riskClass: 'write',
        inputSchema: z.object({
          title: z.string().min(1),
          kind: z.enum(['birthday', 'anniversary', 'holiday', 'other']).optional(),
          month: z.number().int().min(1).max(12),
          day: z.number().int().min(1).max(31),
          notes: z.string().optional(),
        }),
        activityLabel: (i) => `Saving occasion ${(i as { title?: string }).title ?? ''}`,
        execute: async (input, toolCtx) => {
          const active = assertActive();
          const from = chats.ofTool(toolCtx?.sessionId);
          if (from.refusal !== undefined) return { output: from.refusal, isError: true };
          const p = input as { title: string; kind?: OccasionRecord['kind']; month: number; day: number; notes?: string };
          const saved = await active.saveClassified({ ...p, sessionId: from.sessionId });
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
