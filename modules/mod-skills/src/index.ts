import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  readdirSync,
  readSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { defineModule, fileSizeText, firstChars, type GoodVibesModule, ledFromChannel, shortTitle, skillLabel } from '@goodvibes/contracts';
import { LONGEST_SKILL_BYTES, textsInHead, withoutRemark } from '@goodvibes/contracts/front-matter';
import { SKILLS_CHANGE_TAG, SKILLS_HEADING } from '@goodvibes/contracts/message-notes';
import { runSchemaMigrations, runStatements } from '@goodvibes/kernel';
import { FORGET_SKILL_TEXTS_SQL, MOD_SKILLS_MIGRATIONS } from './migrations.ts';
import { formerSkillIdOf, skillIdOf } from './skill-id.ts';
import { missingNeeds, needsProblem, type MissingNeeds } from './skill-needs.ts';
import { MOD_SKILLS_OWNED_TABLES, publishSkillsCatalogEvent } from './events.ts';
import { readSkillFile, readSkillText, type CopiedFolder } from './skill-files.ts';
import { projectOfSkillsFolder } from './skill-project.ts';
import { isStillThere, NoSkillError, skillFileOf, whyLeftOut, type LeftOutSkill } from './skipped-skills.ts';
import { wireSkillAutoCurator } from './auto-curator.ts';
export * from './auto-curator.ts';
import {
  assertSafeWorkspaceDir,
  assertWithinWorkspace,
  doInSteps,
  FORBIDDEN_SYSTEM_PREFIXES,
  FORBIDDEN_SYSTEM_ROOTS,
  openInPlace,
  Pace,
  realPath,
  resolvePathThroughSymlinks,
  safeRegexOrWhy,
  type SafeRegex,
} from '@goodvibes/sandbox';

export class SkillNotRewritableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkillNotRewritableError';
  }
}

export type SkillReviewState = 'draft' | 'approved' | 'rejected';

/** The plugin is gone. When it is installed again its skills are there as it brings them, also while this module is switched off. */
export function forgetSkillChoices(db: Database, plugin: string): void {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mod_skill_choices'").get()) return;
  db.query('DELETE FROM mod_skill_choices WHERE plugin = ?').run(plugin);
}

export interface DiscoveredSkill {
  readonly id: string;
  /** The folder of the only project that has it; absent for a skill of every project. */
  readonly project?: string | undefined;
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly rootDir: string;
  readonly inlineContent?: string | undefined;
  readonly enabled: boolean;
  readonly reviewState: SkillReviewState;
  readonly triggers: readonly string[];
  readonly tags: readonly string[];
  readonly requiresEnv: readonly string[];
  readonly requiresCommands: readonly string[];
  readonly sourceTier?: 'workspace' | 'user' | 'builtin' | 'db' | undefined;
}

export interface SkillReadinessReport extends MissingNeeds {
  readonly id: string;
  readonly ready: boolean;
  readonly blockedReason?: string | undefined;
}

export interface SkillBundleRecord {
  readonly id: string;
  readonly name: string;
  readonly sha256: string;
  readonly sourceUrl?: string | undefined;
  readonly installedAt: number;
}

export const DEFAULT_SKILL_READ_MAX_BYTES = 32 * 1024;
export const MAX_SKILL_READ_CAP_BYTES = 128 * 1024;

const DEFAULT_INDEX_MAX_CHARS = 4_096;
const DEFAULT_INDEX_MAX_DESCRIPTION_CHARS = 160;
const DEFAULT_INDEX_MAX_TRIGGER_HINTS = 5;
const SAFE_REGEX_CACHE_LIMIT = 512;

export interface DiscoverRootsOptions {
  readonly projectRoot?: string | undefined;
  readonly projectRoots?: readonly string[] | undefined;
  readonly dataDir?: string | undefined;
  readonly extraRoots?: readonly string[] | undefined;
}

export interface SkillDiscoveryRoot {
  readonly dir: string;
  readonly tier: 'workspace' | 'user' | 'builtin';
  readonly projectRoot?: string | undefined;
  readonly dataDir?: string | undefined;
}

export interface MatchTriggeredSkillsOptions {
  /** Only what sessions of the project in this folder get. */
  readonly project?: string | undefined;
  readonly includeUnapproved?: boolean | undefined;
}

export interface TriggeredSkillMatch {
  readonly skill: DiscoveredSkill;
  readonly matchedTriggers: readonly string[];
}

export interface BuildAvailableSkillsIndexOptions {
  readonly maxChars?: number | undefined;
  readonly maxDescriptionChars?: number | undefined;
  readonly maxTriggerHints?: number | undefined;
}

export interface SkillIndexSnapshot {
  readonly ids: readonly string[];
  readonly count: number;
  readonly renderedIndex: string;
}

export interface SkillsIndexDelta {
  readonly added: readonly DiscoveredSkill[];
  readonly removed: readonly DiscoveredSkill[];
  readonly updated: readonly DiscoveredSkill[];
  readonly renderedDelta: string;
}

export interface TruncatedSkillContent {
  readonly content: string;
  readonly truncated: boolean;
  readonly totalBytes: number;
  readonly returnedBytes: number;
  readonly capBytes: number;
}

export type SkillLedgerAction = 'create' | 'update' | 'delete' | 'discover' | 'pre-rollback' | 'rollback';

export interface SkillLedgerEntry {
  readonly entryId: string;
  readonly seq: number;
  readonly skillId: string;
  readonly action: SkillLedgerAction;
  readonly prevSha256: string | null;
  readonly nextSha256: string | null;
  readonly sourceTier: DiscoveredSkill['sourceTier'] | null;
  readonly sourcePath: string | null;
  readonly actor: string;
  readonly reason?: string | undefined;
  readonly rollbackOfEntryId?: string | undefined;
  readonly createdAt: number;
}

/** A change in the history of one skill. */
export interface SkillHistoryEntry extends SkillLedgerEntry {
  /** What going back to before it does to the skill there is now. Missing where that can't be done. */
  readonly goingBack?: 'restores' | 'deletes' | undefined;
}

export interface SkillRollbackResult {
  readonly rolledBackEntryId: string;
  /** Missing with the next one when there was no skill before that change. Then it is deleted for good, with its history. */
  readonly preRollbackEntry?: SkillLedgerEntry | undefined;
  readonly rollbackEntry?: SkillLedgerEntry | undefined;
  readonly skill: DiscoveredSkill | null;
  readonly restoredSha256: string | null;
}

/**
 * Resolve standard skill discovery roots in precedence order (first root wins):
 * 1. `<projectRoot>/.goodvibes/skills` and `<projectRoot>/.agents/skills` (workspace) for every configured project root
 * 2. `<dataDir>/skills` (user)
 * 3. Explicit `extraRoots` (user)
 */
export function discoverRoots(opts: DiscoverRootsOptions = {}): SkillDiscoveryRoot[] {
  const candidates: SkillDiscoveryRoot[] = [];
  const seen = new Set<string>();
  const push = (
    rawDir: string | undefined,
    tier: SkillDiscoveryRoot['tier'],
    projectRoot?: string | undefined,
    dataDir?: string | undefined,
  ): void => {
    const trimmed = rawDir?.trim();
    if (!trimmed) return;
    const resolved = resolve(trimmed);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    candidates.push({
      dir: resolved,
      tier,
      ...(projectRoot ? { projectRoot } : {}),
      ...(dataDir ? { dataDir } : {}),
    });
  };

  const projectRootList: string[] = [];
  const seenProjectRoots = new Set<string>();
  const addProjectRoot = (rawProj: string | undefined): void => {
    const trimmed = rawProj?.trim();
    if (!trimmed) return;
    const resolvedProj = resolve(trimmed);
    if (seenProjectRoots.has(resolvedProj)) return;
    seenProjectRoots.add(resolvedProj);
    projectRootList.push(resolvedProj);
  };
  // Explicit primary projectRoot (if provided) always takes first precedence.
  addProjectRoot(opts.projectRoot);
  // Sort multi-project roots deterministically by canonical resolved path so project.upsert
  // (which orders DB rows by updated_at DESC) can never flip colliding skill winners or
  // demote approved workspace skills back to draft.
  const sortedProjectRoots = [...(opts.projectRoots ?? [])]
    .map((r) => r.trim())
    .filter((r) => r.length > 0)
    .map((r) => resolve(r))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const proj of sortedProjectRoots) {
    addProjectRoot(proj);
  }
  for (const proj of projectRootList) {
    push(join(proj, '.goodvibes', 'skills'), 'workspace', proj);
    push(join(proj, '.agents', 'skills'), 'workspace', proj);
  }
  if (opts.dataDir?.trim()) {
    const resolvedDataDir = resolve(opts.dataDir.trim());
    push(join(resolvedDataDir, 'skills'), 'user', undefined, resolvedDataDir);
  }
  for (const extra of opts.extraRoots ?? []) {
    push(extra, 'user');
  }
  return candidates;
}

function diskTierPrecedence(tier: DiscoveredSkill['sourceTier'] | undefined): number {
  if (tier === 'workspace') return 3;
  if (tier === 'user') return 2;
  if (tier === 'builtin') return 1;
  return 0;
}

function stripInlineContentFromSkill(skill: DiscoveredSkill): DiscoveredSkill {
  if (skill.inlineContent === undefined) return skill;
  const { inlineContent: _omitted, ...rest } = skill;
  return rest;
}

/** The compiled patterns of triggers, and of those that can't be used, why. */
const triggerRegexCache = new Map<string, SafeRegex | string>();

interface RegexTrigger {
  readonly pattern: string;
  readonly ignoreCase: boolean;
  readonly multiline: boolean;
  readonly dotAll: boolean;
}

function parseRegexTrigger(trigger: string): RegexTrigger | null {
  const slashMatch = /^\/(.+)\/([ims]*)$/.exec(trigger);
  if (slashMatch) {
    const flags = slashMatch[2] ?? '';
    return {
      pattern: slashMatch[1]!,
      ignoreCase: flags.includes('i'),
      multiline: flags.includes('m'),
      dotAll: flags.includes('s'),
    };
  }
  const prefixMatch = /^(?:regex|re):(.+)$/i.exec(trigger);
  if (prefixMatch) {
    const pattern = prefixMatch[1]!.trim();
    if (!pattern) return null;
    return { pattern, ignoreCase: true, multiline: false, dotAll: false };
  }
  return null;
}

function compiledTrigger({ pattern, ...flags }: RegexTrigger): SafeRegex | string {
  const cacheKey = `${flags.ignoreCase ? 'i' : ''}${flags.multiline ? 'm' : ''}${flags.dotAll ? 's' : ''}:${pattern}`;
  const known = triggerRegexCache.get(cacheKey);
  if (known !== undefined) return known;
  const compiled = safeRegexOrWhy(pattern, flags);
  if (triggerRegexCache.size >= SAFE_REGEX_CACHE_LIMIT) {
    const oldest = triggerRegexCache.keys().next().value;
    if (oldest !== undefined) triggerRegexCache.delete(oldest);
  }
  triggerRegexCache.set(cacheKey, compiled);
  return compiled;
}

/** Why a skill isn't brought up by some of its triggers. */
export function triggerProblem({ triggers }: Pick<DiscoveredSkill, 'triggers'>): string | undefined {
  const problems = triggers.flatMap((trigger) => {
    const regex = parseRegexTrigger(trigger.trim());
    const compiled = regex && compiledTrigger(regex);
    return typeof compiled === 'string' ? [`Its trigger "${shortTitle(trigger, 80)}" can't be used: ${compiled}.`] : [];
  });
  return problems.length > 0 ? problems.join(' ') : undefined;
}

/**
 * The skills that a text brings up, the ones with the most matches first. A trigger is a piece of text in any case, or a
 * pattern (`/pattern/flags` or `regex:pattern`). Everything else goes on while it looks through a long text.
 * Only matches enabled & approved skills unless `opts.includeUnapproved` is true.
 */
export async function matchTriggeredSkills(
  prompt: string,
  skills: readonly DiscoveredSkill[],
  opts?: MatchTriggeredSkillsOptions,
): Promise<TriggeredSkillMatch[]> {
  if (!prompt.trim()) return [];
  const lowerPrompt = prompt.toLowerCase();
  const includeUnapproved = opts?.includeUnapproved === true;
  const pace = new Pace();

  const matches: TriggeredSkillMatch[] = [];
  for (const skill of skills) {
    if (!includeUnapproved && (!skill.enabled || skill.reviewState !== 'approved')) continue;
    if (skill.triggers.length === 0) continue;

    const matched: string[] = [];
    for (const trigger of new Set(skill.triggers.map((raw) => raw.trim()))) {
      if (!trigger) continue;
      const regex = parseRegexTrigger(trigger);
      const compiled = regex && compiledTrigger(regex);
      const isHit = compiled === null
        ? lowerPrompt.includes(trigger.toLowerCase())
        : typeof compiled !== 'string' && await doInSteps(compiled.testSteps(prompt));
      if (isHit) matched.push(trigger);
      if (pace.isDue()) await pace.rest();
    }
    if (matched.length > 0) {
      matches.push({
        skill: stripInlineContentFromSkill(skill),
        matchedTriggers: matched,
      });
    }
  }

  return matches.sort((a, b) => (b.matchedTriggers.length - a.matchedTriggers.length) || a.skill.id.localeCompare(b.skill.id));
}

/** So many skills are described to the agent with a message; of more it gets the names. */
const DESCRIBED_WITH_A_MESSAGE = 16;

function triggeredSkillsText(matches: readonly TriggeredSkillMatch[]): string {
  if (matches.length === 0) return '';
  const lines = matches.slice(0, DESCRIBED_WITH_A_MESSAGE).map(
    ({ skill, matchedTriggers }) => `- **${skill.name}** (id: \`${skill.id}\`, matched: ${matchedTriggers.join(', ')}): ${skill.description}`,
  );
  const others = matches.slice(DESCRIBED_WITH_A_MESSAGE).map(({ skill }) => `\`${skill.id}\``);
  if (others.length > 0) lines.push(`- ${others.length} more by their id: ${others.join(', ')}`);
  return `${SKILLS_HEADING}\n${lines.join('\n')}`;
}

function sanitizeIndexField(raw: string, maxLen: number): string {
  let stripped = raw;
  let prev: string;
  do {
    prev = stripped;
    stripped = stripped.replace(/<\/?(?:available_skills|skills_delta)[^>]*>/gi, '');
  } while (stripped !== prev);
  const clean = stripped
    .replace(/[<>]/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (clean.length <= maxLen) return clean;
  if (maxLen <= 1) return clean.slice(0, Math.max(0, maxLen));
  return `${firstChars(clean, maxLen - 1).trimEnd()}…`;
}

function formatSkillIndexLine(skill: DiscoveredSkill, maxDescChars: number, maxTriggers: number): string {
  const id = sanitizeIndexField(skill.id, 64);
  const name = sanitizeIndexField(skill.name, 64);
  const desc = sanitizeIndexField(skill.description, maxDescChars);
  const label = name.toLowerCase() === id.toLowerCase() ? id : `${id} (${name})`;
  let line = `- ${label}: ${desc}`;
  if (maxTriggers > 0 && skill.triggers.length > 0) {
    const hints = skill.triggers
      .slice(0, maxTriggers)
      .map((t) => sanitizeIndexField(t, 40))
      .filter(Boolean);
    if (hints.length > 0) {
      line += ` [triggers: ${hints.join(', ')}]`;
    }
  }
  return line;
}

/**
 * Render a concise Tier-1 progressive-disclosure `<available_skills>` prompt block
 * containing only `id`/`name`, clipped `description`, and trigger hints (never full bodies).
 */
export function buildAvailableSkillsIndex(
  skills: readonly DiscoveredSkill[],
  opts?: BuildAvailableSkillsIndexOptions,
): string {
  const active = skills
    .filter((s) => s.enabled && s.reviewState === 'approved')
    .sort((a, b) => a.id.localeCompare(b.id));
  if (active.length === 0) return '';

  const maxChars = Math.max(64, Math.floor(opts?.maxChars ?? DEFAULT_INDEX_MAX_CHARS));
  const maxDescChars = Math.max(16, Math.floor(opts?.maxDescriptionChars ?? DEFAULT_INDEX_MAX_DESCRIPTION_CHARS));
  const maxTriggers = Math.max(0, Math.floor(opts?.maxTriggerHints ?? DEFAULT_INDEX_MAX_TRIGGER_HINTS));

  const header = '<available_skills>\nUse `skills_read` with a skill id to load full instructions.\n';
  const footer = '\n</available_skills>';
  const minWrapperLen = header.length + footer.length;
  if (maxChars <= minWrapperLen) {
    const compact = `<available_skills>\n(${active.length} skills)\n</available_skills>`;
    return firstChars(compact, maxChars);
  }

  const lines: string[] = [];
  let bodyLen = 0;
  let omitted = 0;
  const maxBodyLen = maxChars - minWrapperLen;

  for (let i = 0; i < active.length; i += 1) {
    const line = formatSkillIndexLine(active[i]!, maxDescChars, maxTriggers);
    const remainingAfter = active.length - i - 1;
    const suffixReserve = remainingAfter > 0 ? `\n... (+${remainingAfter} more skills; call skills_list)`.length : 0;
    const additionLen = (lines.length > 0 ? 1 : 0) + line.length;
    if (bodyLen + additionLen + suffixReserve <= maxBodyLen) {
      lines.push(line);
      bodyLen += additionLen;
    } else {
      omitted = active.length - i;
      break;
    }
  }

  if (omitted > 0) {
    const note = `... (+${omitted} more skills; call skills_list)`;
    const sep = lines.length > 0 ? 1 : 0;
    if (bodyLen + sep + note.length <= maxBodyLen) {
      lines.push(note);
    } else if (lines.length === 0) {
      lines.push(firstChars(note, maxBodyLen));
    }
  }

  const rendered = `${header}${lines.join('\n')}${footer}`;
  return firstChars(rendered, maxChars);
}

function skillTier1Fingerprint(skill: DiscoveredSkill): string {
  return JSON.stringify([skill.name, skill.description, [...skill.triggers]]);
}

/**
 * Tracks a turn-1 pinned Tier-1 `<available_skills>` index and emits compact per-turn
 * `<skills_delta>` notes when skills are added, approved, updated, disabled, or removed
 * mid-session so provider prompt caches stay warm.
 */
export class SkillsIndexDeltaTracker {
  private pinned = new Map<string, { readonly skill: DiscoveredSkill; readonly fingerprint: string }>();
  /** `pinned` before the last change that was told. */
  private pinnedBefore = this.pinned;
  private readonly indexOptions: BuildAvailableSkillsIndexOptions;

  constructor(opts?: BuildAvailableSkillsIndexOptions) {
    this.indexOptions = opts ?? {};
  }

  private normalizeActive(skills: readonly DiscoveredSkill[]): DiscoveredSkill[] {
    return skills
      .filter((s) => s.enabled && s.reviewState === 'approved')
      .map(stripInlineContentFromSkill)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  snapshot(skills: readonly DiscoveredSkill[]): SkillIndexSnapshot {
    const active = this.normalizeActive(skills);
    this.pinned = new Map(
      active.map((skill) => [skill.id, { skill, fingerprint: skillTier1Fingerprint(skill) }]),
    );
    return {
      ids: active.map((s) => s.id),
      count: active.length,
      renderedIndex: buildAvailableSkillsIndex(active, this.indexOptions),
    };
  }

  /** The last change did not get there after all: the next `diff` has it again. */
  takeBack(): void {
    this.pinned = this.pinnedBefore;
  }

  diff(
    skills: readonly DiscoveredSkill[],
    opts?: { readonly advance?: boolean | undefined; readonly maxChars?: number | undefined },
  ): SkillsIndexDelta {
    const active = this.normalizeActive(skills);
    const nextMap = new Map<string, { readonly skill: DiscoveredSkill; readonly fingerprint: string }>();
    const added: DiscoveredSkill[] = [];
    const updated: DiscoveredSkill[] = [];
    const removed: DiscoveredSkill[] = [];

    for (const skill of active) {
      const fp = skillTier1Fingerprint(skill);
      nextMap.set(skill.id, { skill, fingerprint: fp });
      const prev = this.pinned.get(skill.id);
      if (!prev) {
        added.push(skill);
      } else if (prev.fingerprint !== fp) {
        updated.push(skill);
      }
    }

    for (const [id, entry] of this.pinned.entries()) {
      if (!nextMap.has(id)) {
        removed.push(entry.skill);
      }
    }
    removed.sort((a, b) => a.id.localeCompare(b.id));

    if (opts?.advance !== false) {
      if (added.length > 0 || removed.length > 0 || updated.length > 0) this.pinnedBefore = this.pinned;
      this.pinned = nextMap;
    }

    if (added.length === 0 && removed.length === 0 && updated.length === 0) {
      return { added, removed, updated, renderedDelta: '' };
    }

    const maxDesc = Math.max(16, Math.floor(this.indexOptions.maxDescriptionChars ?? DEFAULT_INDEX_MAX_DESCRIPTION_CHARS));
    const maxTriggers = Math.max(0, Math.floor(this.indexOptions.maxTriggerHints ?? DEFAULT_INDEX_MAX_TRIGGER_HINTS));
    const maxChars = Math.max(64, Math.floor(opts?.maxChars ?? this.indexOptions.maxChars ?? DEFAULT_INDEX_MAX_CHARS));

    const deltaLines: string[] = [];
    for (const s of added) {
      deltaLines.push(`+ ${formatSkillIndexLine(s, maxDesc, maxTriggers).slice(2)}`);
    }
    for (const s of updated) {
      deltaLines.push(`~ ${formatSkillIndexLine(s, maxDesc, maxTriggers).slice(2)}`);
    }
    for (const s of removed) {
      deltaLines.push(`- ${sanitizeIndexField(s.id, 64)}`);
    }

    const header = `<${SKILLS_CHANGE_TAG}>\n`;
    const footer = `\n</${SKILLS_CHANGE_TAG}>`;
    const maxBodyLen = Math.max(0, maxChars - header.length - footer.length);
    const fitted: string[] = [];
    let bodyLen = 0;
    for (let i = 0; i < deltaLines.length; i += 1) {
      const line = deltaLines[i]!;
      const remainingAfter = deltaLines.length - i - 1;
      const reserve = remainingAfter > 0 ? `\n... (+${remainingAfter} more changes)`.length : 0;
      const addLen = (fitted.length > 0 ? 1 : 0) + line.length;
      if (bodyLen + addLen + reserve <= maxBodyLen) {
        fitted.push(line);
        bodyLen += addLen;
      } else {
        const omitted = deltaLines.length - i;
        const note = `... (+${omitted} more changes)`;
        const sep = fitted.length > 0 ? 1 : 0;
        if (bodyLen + sep + note.length <= maxBodyLen) {
          fitted.push(note);
        }
        break;
      }
    }
    const rendered = `${header}${fitted.join('\n')}${footer}`;
    return {
      added,
      removed,
      updated,
      renderedDelta: firstChars(rendered, maxChars),
    };
  }

  getPinnedIds(): string[] {
    return [...this.pinned.keys()].sort();
  }

  reset(): void {
    this.pinned.clear();
  }
}

function sliceUtf8Bytes(buf: Buffer, maxBytes: number): string {
  if (buf.byteLength <= maxBytes) return buf.toString('utf8');
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buf[end]! & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

/**
 * Truncate skill body output to a bounded UTF-8 byte cap (default 32 KiB, hard ceiling 128 KiB)
 * without splitting multi-byte UTF-8 sequences, appending an explicit truncation notice.
 */
export function truncateSkillContentUtf8(
  content: string,
  maxBytes: number = DEFAULT_SKILL_READ_MAX_BYTES,
): TruncatedSkillContent {
  const capBytes = Math.max(1, Math.min(Math.floor(maxBytes), MAX_SKILL_READ_CAP_BYTES));
  const buf = Buffer.from(content, 'utf8');
  const totalBytes = buf.byteLength;
  if (totalBytes <= capBytes) {
    return {
      content,
      truncated: false,
      totalBytes,
      returnedBytes: totalBytes,
      capBytes,
    };
  }
  const makeNotice = (shownBytes: number): string =>
    `\n\n[Truncated skill content: showing ${shownBytes} of ${totalBytes} bytes (cap ${capBytes} bytes).]`;
  const worstCaseNoticeBytes = Buffer.byteLength(makeNotice(totalBytes), 'utf8');
  if (capBytes <= worstCaseNoticeBytes) {
    const sliced = sliceUtf8Bytes(buf, capBytes);
    const returnedBytes = Buffer.byteLength(sliced, 'utf8');
    return {
      content: `${sliced}${makeNotice(returnedBytes)}`,
      truncated: true,
      totalBytes,
      returnedBytes,
      capBytes,
    };
  }
  const bodyBudget = capBytes - worstCaseNoticeBytes;
  const sliced = sliceUtf8Bytes(buf, bodyBudget);
  const returnedBytes = Buffer.byteLength(sliced, 'utf8');
  return {
    content: `${sliced}${makeNotice(returnedBytes)}`,
    truncated: true,
    totalBytes,
    returnedBytes,
    capBytes,
  };
}

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * The changes of the skills (`mod_skill_ledger`) and their texts, each stored once under its hash (`mod_skill_blobs`).
 * Without a database they are kept in memory.
 */
export class SkillLedger {
  private readonly db?: Database | undefined;
  private readonly memBlobs = new Map<string, string>();
  private readonly memEntries: SkillLedgerEntry[] = [];
  private memSeq = 0;

  constructor(db?: Database) {
    this.db = db;
    if (db) {
      runStatements(db, `
        CREATE TABLE IF NOT EXISTS mod_skill_blobs (
          sha256 TEXT PRIMARY KEY,
          content TEXT NOT NULL,
          byte_length INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS mod_skill_ledger (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          entry_id TEXT NOT NULL UNIQUE,
          skill_id TEXT NOT NULL,
          action TEXT NOT NULL,
          prev_sha256 TEXT,
          next_sha256 TEXT,
          source_tier TEXT,
          source_path TEXT,
          actor TEXT NOT NULL DEFAULT 'system',
          reason TEXT,
          rollback_of_entry_id TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_mod_skill_ledger_skill_id ON mod_skill_ledger(skill_id, seq DESC);
      `);
    }
  }

  putBlob(content: string): string {
    const digest = sha256Hex(content);
    const byteLength = Buffer.byteLength(content, 'utf8');
    const now = Date.now();
    if (this.db) {
      this.db.query(
        'INSERT OR IGNORE INTO mod_skill_blobs (sha256, content, byte_length, created_at) VALUES (?, ?, ?, ?)',
      ).run(digest, content, byteLength, now);
    } else if (!this.memBlobs.has(digest)) {
      this.memBlobs.set(digest, content);
    }
    return digest;
  }

  hasBlob(sha256: string): boolean {
    const norm = sha256.trim().toLowerCase();
    if (this.db) {
      const row = this.db.query<{ sha256: string }, [string]>(
        'SELECT sha256 FROM mod_skill_blobs WHERE sha256 = ?',
      ).get(norm);
      return Boolean(row);
    }
    return this.memBlobs.has(norm);
  }

  /**
   * Retrieve a content-addressed blob and verify its SHA-256 digest fail-closed.
   */
  getBlob(sha256: string): string | null {
    const norm = sha256.trim().toLowerCase();
    let content: string | null = null;
    if (this.db) {
      const row = this.db.query<{ content: string }, [string]>(
        'SELECT content FROM mod_skill_blobs WHERE sha256 = ?',
      ).get(norm);
      content = row ? row.content : null;
    } else {
      content = this.memBlobs.get(norm) ?? null;
    }
    if (content === null) return null;
    const actual = sha256Hex(content);
    if (actual !== norm) {
      throw new Error(`Skill ledger blob integrity check failed for sha256=${norm} (actual=${actual})`);
    }
    return content;
  }

  record(input: {
    readonly skillId: string;
    readonly action: SkillLedgerAction;
    readonly prevContent: string | null;
    readonly nextContent: string | null;
    readonly sourceTier?: DiscoveredSkill['sourceTier'] | null | undefined;
    readonly sourcePath?: string | null | undefined;
    readonly actor?: string | undefined;
    readonly reason?: string | undefined;
    readonly rollbackOfEntryId?: string | undefined;
  }): SkillLedgerEntry {
    const prevSha256 = input.prevContent !== null ? this.putBlob(input.prevContent) : null;
    const nextSha256 = input.nextContent !== null ? this.putBlob(input.nextContent) : null;
    const entryId = `sled_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const createdAt = Date.now();
    const actor = input.actor?.trim() || 'system';
    const reason = input.reason?.trim() || undefined;
    const sourceTier = input.sourceTier ?? null;
    const sourcePath = input.sourcePath ?? null;
    const rollbackOfEntryId = input.rollbackOfEntryId?.trim() || undefined;

    if (this.db) {
      const res = this.db.query(
        `INSERT INTO mod_skill_ledger
         (entry_id, skill_id, action, prev_sha256, next_sha256, source_tier, source_path, actor, reason, rollback_of_entry_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        entryId,
        input.skillId,
        input.action,
        prevSha256,
        nextSha256,
        sourceTier,
        sourcePath,
        actor,
        reason ?? null,
        rollbackOfEntryId ?? null,
        createdAt,
      );
      const seq = Number(res.lastInsertRowid);
      return {
        entryId,
        seq,
        skillId: input.skillId,
        action: input.action,
        prevSha256,
        nextSha256,
        sourceTier,
        sourcePath,
        actor,
        ...(reason ? { reason } : {}),
        ...(rollbackOfEntryId ? { rollbackOfEntryId } : {}),
        createdAt,
      };
    }

    this.memSeq += 1;
    const entry: SkillLedgerEntry = {
      entryId,
      seq: this.memSeq,
      skillId: input.skillId,
      action: input.action,
      prevSha256,
      nextSha256,
      sourceTier,
      sourcePath,
      actor,
      ...(reason ? { reason } : {}),
      ...(rollbackOfEntryId ? { rollbackOfEntryId } : {}),
      createdAt,
    };
    this.memEntries.push(entry);
    return entry;
  }

  private rowToEntry(r: {
    entry_id: string;
    seq: number;
    skill_id: string;
    action: string;
    prev_sha256: string | null;
    next_sha256: string | null;
    source_tier: string | null;
    source_path: string | null;
    actor: string;
    reason: string | null;
    rollback_of_entry_id: string | null;
    created_at: number;
  }): SkillLedgerEntry {
    return {
      entryId: r.entry_id,
      seq: r.seq,
      skillId: r.skill_id,
      action: r.action as SkillLedgerAction,
      prevSha256: r.prev_sha256,
      nextSha256: r.next_sha256,
      sourceTier: (r.source_tier as DiscoveredSkill['sourceTier'] | null) ?? null,
      sourcePath: r.source_path,
      actor: r.actor,
      ...(r.reason ? { reason: r.reason } : {}),
      ...(r.rollback_of_entry_id ? { rollbackOfEntryId: r.rollback_of_entry_id } : {}),
      createdAt: r.created_at,
    };
  }

  getEntry(entryId: string): SkillLedgerEntry | null {
    const trimmed = entryId.trim();
    if (!trimmed) return null;
    if (this.db) {
      const row = this.db.query<
        {
          entry_id: string; seq: number; skill_id: string; action: string;
          prev_sha256: string | null; next_sha256: string | null;
          source_tier: string | null; source_path: string | null;
          actor: string; reason: string | null; rollback_of_entry_id: string | null; created_at: number;
        },
        [string]
      >('SELECT * FROM mod_skill_ledger WHERE entry_id = ?').get(trimmed);
      return row ? this.rowToEntry(row) : null;
    }
    return this.memEntries.find((e) => e.entryId === trimmed) ?? null;
  }

  count(skillId?: string): number {
    if (!this.db) return skillId ? this.memEntries.filter((e) => e.skillId === skillId).length : this.memEntries.length;
    const row = skillId
      ? this.db.query<{ total: number }, [string]>('SELECT COUNT(*) AS total FROM mod_skill_ledger WHERE skill_id = ?').get(skillId)
      : this.db.query<{ total: number }, []>('SELECT COUNT(*) AS total FROM mod_skill_ledger').get();
    return row?.total ?? 0;
  }

  /** The newest first. A limit of -1 gives all of them. */
  list(opts?: { readonly skillId?: string | undefined; readonly limit?: number | undefined; readonly offset?: number | undefined }): SkillLedgerEntry[] {
    const { limit = 100, offset = 0 } = opts ?? {};
    const skillId = opts?.skillId?.trim();
    if (this.db) {
      const rows = skillId
        ? this.db.query<
            {
              entry_id: string; seq: number; skill_id: string; action: string;
              prev_sha256: string | null; next_sha256: string | null;
              source_tier: string | null; source_path: string | null;
              actor: string; reason: string | null; rollback_of_entry_id: string | null; created_at: number;
            },
            [string, number, number]
          >('SELECT * FROM mod_skill_ledger WHERE skill_id = ? ORDER BY seq DESC LIMIT ? OFFSET ?').all(skillId, limit, offset)
        : this.db.query<
            {
              entry_id: string; seq: number; skill_id: string; action: string;
              prev_sha256: string | null; next_sha256: string | null;
              source_tier: string | null; source_path: string | null;
              actor: string; reason: string | null; rollback_of_entry_id: string | null; created_at: number;
            },
            [number, number]
          >('SELECT * FROM mod_skill_ledger ORDER BY seq DESC LIMIT ? OFFSET ?').all(limit, offset);
      return rows.map((r) => this.rowToEntry(r));
    }
    const newest = (skillId ? this.memEntries.filter((e) => e.skillId === skillId) : this.memEntries).toReversed();
    return limit < 0 ? newest : newest.slice(offset, offset + limit);
  }

  exportJsonl(opts?: { readonly skillId?: string | undefined }): string {
    const skillId = opts?.skillId?.trim();
    const entries = this.db
      ? (skillId
          ? this.db.query<
              {
                entry_id: string; seq: number; skill_id: string; action: string;
                prev_sha256: string | null; next_sha256: string | null;
                source_tier: string | null; source_path: string | null;
                actor: string; reason: string | null; rollback_of_entry_id: string | null; created_at: number;
              },
              [string]
            >('SELECT * FROM mod_skill_ledger WHERE skill_id = ? ORDER BY seq ASC').all(skillId)
          : this.db.query<
              {
                entry_id: string; seq: number; skill_id: string; action: string;
                prev_sha256: string | null; next_sha256: string | null;
                source_tier: string | null; source_path: string | null;
                actor: string; reason: string | null; rollback_of_entry_id: string | null; created_at: number;
              },
              []
            >('SELECT * FROM mod_skill_ledger ORDER BY seq ASC').all()
        ).map((r) => this.rowToEntry(r))
      : (skillId ? this.memEntries.filter((e) => e.skillId === skillId) : [...this.memEntries]);
    return entries.map((e) => JSON.stringify(e)).join('\n');
  }

  /** Gives the entries of a skill another ID. */
  rename({ id, path }: Pick<DiscoveredSkill, 'id' | 'path'>, newId: string, newPath: string): void {
    this.db?.query('UPDATE mod_skill_ledger SET skill_id = ?, source_path = ? WHERE skill_id = ? AND source_path = ?').run(newId, newPath, id, path);
    this.memEntries.forEach((entry, at) => {
      if (entry.skillId === id && entry.sourcePath === path) this.memEntries[at] = { ...entry, skillId: newId, sourcePath: newPath };
    });
  }

  /** Deletes these entries for good, and their texts. */
  forget(entries: readonly SkillLedgerEntry[]): void {
    const gone = new Set(entries.map(({ entryId }) => entryId));
    if (!this.db) {
      this.memEntries.splice(0, this.memEntries.length, ...this.memEntries.filter(({ entryId }) => !gone.has(entryId)));
      this.forgetTexts();
      return;
    }
    const { db } = this;
    db.transaction(() => {
      db.query('DELETE FROM mod_skill_ledger WHERE entry_id IN (SELECT value FROM json_each(?))').run(JSON.stringify([...gone]));
      this.forgetTexts();
    })();
  }

  /** Deletes the texts that no entry needs. Of a skill file only those before and after its last change are kept. */
  forgetTexts(): void {
    if (this.db) {
      this.db.exec(FORGET_SKILL_TEXTS_SQL);
      return;
    }
    const lastOfFile = new Map(this.memEntries.filter(({ sourceTier }) => sourceTier && sourceTier !== 'db').map((entry) => [`${entry.skillId}\n${entry.sourcePath}`, entry]));
    const needed = new Set([...this.memEntries.filter(({ sourceTier }) => !sourceTier || sourceTier === 'db'), ...lastOfFile.values()]
      .flatMap(({ prevSha256, nextSha256 }) => [prevSha256, nextSha256]));
    for (const sha256 of [...this.memBlobs.keys()]) if (!needed.has(sha256)) this.memBlobs.delete(sha256);
  }
}

function stripMatchedQuotes(val: string): string {
  if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
    return val.slice(1, -1);
  }
  return val;
}

/** What the head of a skill says about it. A list stands in one line, `[a, b]`, or has a line `- a` for each item. */
export function parseSkillFrontmatter(rawContent: string): {
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly triggers: readonly string[];
  readonly tags: readonly string[];
  readonly requiresEnv: readonly string[];
  readonly requiresCommands: readonly string[];
} {
  const content = rawContent.replace(/^\uFEFF/, '');
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!m) return { triggers: [], tags: [], requiresEnv: [], requiresCommands: [] };

  const texts = textsInHead(m[1]!);
  const name = texts.get('name');
  const description = texts.get('description');
  const lists = new Map<string, string[]>([
    ['triggers', []],
    ['tags', []],
    ['requires_env', []],
    ['requires_commands', []],
  ]);
  let activeList: string[] | undefined;

  const normalizeKey = (k: string): string => {
    const lower = k.toLowerCase().replace(/-/g, '_');
    if (lower === 'requiresenv') return 'requires_env';
    if (lower === 'requirescommands') return 'requires_commands';
    return lower;
  };

  for (const rawLine of m[1]!.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    const listItem = /^\s*-\s+(.+)$/.exec(line);
    if (listItem && activeList) {
      const item = listItem[1]!.trim();
      // An item can begin with the sign of a remark itself, such as the name of a channel
      const val = stripMatchedQuotes(item.startsWith('#') ? item : withoutRemark(item));
      if (val) activeList.push(val);
      continue;
    }
    activeList = undefined;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = normalizeKey(line.slice(0, colon).trim());
    const rawVal = withoutRemark(line.slice(colon + 1).trim());

    const targetList = lists.get(key);
    if (targetList) {
      if (!rawVal) {
        activeList = targetList;
      } else if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
        // A comma between quotes belongs to the item, as in the pattern "/a{1,3}/".
        for (const [item] of rawVal.slice(1, -1).matchAll(/\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^,]+)/g)) {
          const clean = stripMatchedQuotes(item.trim());
          if (clean) targetList.push(clean);
        }
      } else {
        targetList.push(stripMatchedQuotes(rawVal));
      }
    }
  }

  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    triggers: lists.get('triggers')!,
    tags: lists.get('tags')!,
    requiresEnv: lists.get('requires_env')!,
    requiresCommands: lists.get('requires_commands')!,
  };
}

function checkBundleSourceUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('The address the skills came from is not an address on the web.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('The address the skills came from has to begin with https:// or http://.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('The address the skills came from has a name or a password in it. Leave it out.');
  }
  return parsed.href;
}

function normalizeSkillDirPath(p: string): string {
  const resolved = resolve(p);
  return resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
}

function escapesSkillRelativePath(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel);
}

function isForbiddenSkillSystemPath(rawPath: string): boolean {
  const lexNorm = normalizeSkillDirPath(rawPath);
  const realNorm = normalizeSkillDirPath(resolvePathThroughSymlinks(rawPath));
  for (const candidate of [lexNorm, realNorm]) {
    if (
      FORBIDDEN_SYSTEM_ROOTS.has(candidate)
      || FORBIDDEN_SYSTEM_PREFIXES.some((prefix) => candidate.startsWith(prefix))
    ) {
      return true;
    }
  }
  return false;
}

/** The first link on the way from a folder to something in it, the folder itself included. */
function firstLinkOn(baseDir: string, targetPath: string): string | undefined {
  const baseNorm = normalizeSkillDirPath(baseDir);
  const rel = relative(baseNorm, normalizeSkillDirPath(targetPath));
  if (escapesSkillRelativePath(rel)) return undefined;
  let cursor = baseNorm;
  if (lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) return cursor;
  for (const seg of rel.split(sep).filter(Boolean)) {
    cursor = join(cursor, seg);
    const st = lstatSync(cursor, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) return cursor;
    // The rest isn't there yet
    if (!st) break;
  }
  return undefined;
}

function hasExistingSymlinkSegmentFrom(baseDir: string, targetPath: string): boolean {
  try {
    return firstLinkOn(baseDir, targetPath) !== undefined;
  } catch {
    return false;
  }
}

function isSafeTrustedUserDataDir(
  candidateDataDir: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const trimmed = candidateDataDir.trim();
  if (!trimmed) return false;
  if (isDisallowedV3SkillsDataDir(trimmed, env)) return false;
  const lexNorm = normalizeSkillDirPath(trimmed);
  if (isForbiddenSkillSystemPath(lexNorm)) return false;
  const skillsLex = normalizeSkillDirPath(join(lexNorm, 'skills'));
  if (isDisallowedV3SkillsDataDir(skillsLex, env)) return false;
  if (isForbiddenSkillSystemPath(skillsLex)) return false;
  const effectiveHome = env['HOME']?.trim() || homedir();
  if (effectiveHome) {
    const v3Base = normalizeSkillDirPath(join(effectiveHome, '.goodvibes'));
    const v3BaseReal = normalizeSkillDirPath(resolvePathThroughSymlinks(v3Base));
    for (const root of new Set([v3Base, v3BaseReal])) {
      const rel = relative(root, lexNorm);
      if (rel === '' || !escapesSkillRelativePath(rel)) {
        if (hasExistingSymlinkSegmentFrom(root, skillsLex)) {
          return false;
        }
      }
    }
  }
  try {
    const st = lstatSync(lexNorm);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  } catch {
    // Non-existent dataDir may still be registered before creation; parent symlink/system checks still apply via resolvePathThroughSymlinks
  }
  try {
    const skillsSt = lstatSync(skillsLex);
    if (skillsSt.isSymbolicLink() || !skillsSt.isDirectory()) return false;
  } catch {
    // skills subdir may not exist yet
  }
  return true;
}

function isDisallowedV3SkillsDataDir(
  candidateDataDir: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const effectiveHome = env['HOME']?.trim() || homedir();
  if (!effectiveHome) return false;
  const v3Base = join(effectiveHome, '.goodvibes');
  const v3BaseReal = resolvePathThroughSymlinks(v3Base);
  const v4Base = join(v3Base, 'v4');
  const nextBase = join(v3Base, 'next');
  const v3Roots = new Set<string>([
    normalizeSkillDirPath(v3Base),
    normalizeSkillDirPath(v3BaseReal),
  ]);
  const allowedSubRoots = new Set<string>([
    normalizeSkillDirPath(v4Base),
    normalizeSkillDirPath(join(v3BaseReal, 'v4')),
    normalizeSkillDirPath(nextBase),
    normalizeSkillDirPath(join(v3BaseReal, 'next')),
  ]);
  const isEqualOrInside = (target: string, ancestor: string): boolean => {
    const rel = relative(ancestor, target);
    return rel === '' || !escapesSkillRelativePath(rel);
  };
  const candidates = [
    normalizeSkillDirPath(candidateDataDir),
    normalizeSkillDirPath(resolvePathThroughSymlinks(candidateDataDir)),
  ];
  const isInV3 = (c: string): boolean => [...v3Roots].some((r) => isEqualOrInside(c, r));
  const isInAllowed = (c: string): boolean => [...allowedSubRoots].some((r) => isEqualOrInside(c, r));
  return candidates.some((c) => isInV3(c) && !isInAllowed(c));
}

function assertNoSymlinkSegments(baseDir: string, targetPath: string, label: string): void {
  const baseNorm = normalizeSkillDirPath(baseDir);
  const targetNorm = normalizeSkillDirPath(targetPath);
  const rel = relative(baseNorm, targetNorm);
  if (escapesSkillRelativePath(rel)) {
    throw new Error(`Path "${targetPath}" escapes ${label} root "${baseNorm}"`);
  }
  if (!rel) return;
  const segments = rel.split(sep).filter(Boolean);
  let cursor = baseNorm;
  for (const seg of segments) {
    cursor = join(cursor, seg);
    const st = lstatSync(cursor);
    if (st.isSymbolicLink()) {
      throw new Error(`Refused symlink segment "${seg}" in ${label} "${targetPath}"`);
    }
  }
}

/** `filePath` is a real path. */
function readRegularFileNoFollowBounded(filePath: string, maxBytes: number): string {
  const fd = openInPlace(filePath);
  try {
    const st = fstatSync(fd);
    const tooLarge = (): Error => new NoSkillError(`It is larger than ${fileSizeText(maxBytes)}, the most the text of a skill can have.`);
    if (!st.isFile()) throw new NoSkillError('It is not a regular file.');
    if (st.size > maxBytes) throw tooLarge();
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, Math.max(1024, maxBytes + 1));
    const buf = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const remaining = maxBytes + 1 - total;
      const toRead = Math.min(chunkSize, remaining);
      const bytesRead = readSync(fd, buf, 0, toRead, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) throw tooLarge();
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

const NOT_FROM_THERE = 'Skills in folders of the system or of GoodVibes 3 are not used.';

/**
 * Where something in the folder for the person's own skills really is. They can have put links there, to a folder of skills
 * they keep elsewhere for example. The places of the system and those of version 3 stay closed.
 */
function followedPath(canonicalRoot: string, targetPath: string): string {
  const path = normalizeSkillDirPath(resolve(canonicalRoot, targetPath));
  const rel = relative(canonicalRoot, path);
  if (!rel || escapesSkillRelativePath(rel)) {
    throw new Error(`Path "${targetPath}" escapes trusted user skills root "${canonicalRoot}"`);
  }
  const real = normalizeSkillDirPath(realPath(path));
  if (real !== path && (isForbiddenSkillSystemPath(real) || isDisallowedV3SkillsDataDir(real))) {
    throw new NoSkillError(`It leads to ${real}. ${NOT_FROM_THERE}`);
  }
  return real;
}

function inferWorkspaceProjectRoot(rootDir: string, explicitProjectRoot?: string | undefined): string {
  if (explicitProjectRoot?.trim()) {
    const resolved = normalizeSkillDirPath(explicitProjectRoot);
    try {
      return normalizeSkillDirPath(resolvePathThroughSymlinks(resolved));
    } catch {
      return resolved;
    }
  }
  const norm = normalizeSkillDirPath(rootDir);
  if (basename(norm) === 'skills') {
    const parent = dirname(norm);
    const parentName = basename(parent);
    if (parentName === '.goodvibes' || parentName === '.agents') {
      const candidate = normalizeSkillDirPath(dirname(parent));
      try {
        return normalizeSkillDirPath(resolvePathThroughSymlinks(candidate));
      } catch {
        return candidate;
      }
    }
  }
  return norm;
}

function isSkillPathEqualOrInside(ancestor: string, target: string): boolean {
  if (ancestor === target) return true;
  const rel = relative(ancestor, target);
  return rel === '' || (!escapesSkillRelativePath(rel));
}

/** Two projects can each have a skill with the same id. */
function skillKey(id: string, project = ''): string {
  return project ? `${project}\n${id}` : id;
}

const noSuchSkill = (id: string): Error => new Error(`There is no skill "${id}".`);

/** False for a skill that came from a file which is gone, or over a link that is gone or leads nowhere now. */
function hasItsFile(skill: DiscoveredSkill): boolean {
  return skill.path.startsWith('db://') || !skill.rootDir || existsSync(skill.path);
}

export class SkillRegistry {
  private readonly skills = new Map<string, DiscoveredSkill>();
  private readonly diskBodies = new Map<string, string>();
  /** What the last look into each folder for skills left out. */
  private readonly leftOut = new Map<string, { readonly project: string | undefined; readonly entries: readonly LeftOutSkill[] }>();
  /** The folders of skills that came with a plugin, by their ID. They are told at every start. */
  private readonly pluginFolders = new Map<string, string>();
  /** The skills that plugins bring along, by ID: the plugin, and how it brings them. */
  private readonly broughtAlong = new Map<string, {
    readonly plugin: string; readonly enabled: boolean; readonly reviewState: SkillReviewState;
    /** Of its text. */
    readonly sha256: string;
  }>();
  private readonly trustedUserDataDirs = new Set<string>();
  private readonly preCheckerWorkspaceSkills = new Set<string>();
  private readonly db?: Database | undefined;
  private isWorkspaceTrusted?: ((rootPath: string) => boolean) | undefined;
  private readonly getProjectRoots: () => readonly string[];
  readonly ledger: SkillLedger;
  /** Called when a skill comes, changes or goes. Not when a look through the folders finds what is known. */
  onListChanged: (() => void) | undefined;
  get database(): Database | undefined { return this.db; }

  constructor(
    db?: Database,
    options?: {
      readonly dataDir?: string | undefined;
      readonly isWorkspaceTrusted?: ((rootPath: string) => boolean) | undefined;
      readonly getProjectRoots?: (() => readonly string[]) | undefined;
    },
  ) {
    this.db = db;
    this.getProjectRoots = options?.getProjectRoots ?? (() => []);
    this.isWorkspaceTrusted = options?.isWorkspaceTrusted;
    this.registerTrustedUserDataDir(options?.dataDir);
    this.ledger = new SkillLedger(db);
    if (db) {
      runSchemaMigrations(db, 'mod-skills', MOD_SKILLS_MIGRATIONS, {
        allowBaselineChecksumAdoption: true,
      });
      this.loadFromDb();
    }
  }

  /**
   * Attach or replace the workspace trust checker (used by the daemon after module setup)
   * and reconcile any newly discovered workspace skills from boot prior to checker attachment.
   */
  setWorkspaceTrustChecker(checker: ((rootPath: string) => boolean) | undefined): void {
    this.isWorkspaceTrusted = checker;
    if (!checker || this.preCheckerWorkspaceSkills.size === 0) {
      return;
    }
    for (const key of this.preCheckerWorkspaceSkills) {
      const skill = this.skills.get(key);
      if (!skill || skill.sourceTier !== 'workspace' || skill.reviewState !== 'approved') continue;
      if (!checker(inferWorkspaceProjectRoot(skill.rootDir))) this.setReviewState(skill, 'draft');
    }
    this.preCheckerWorkspaceSkills.clear();
  }

  private setReviewState(skill: DiscoveredSkill, reviewState: SkillReviewState): void {
    this.skills.set(skillKey(skill.id, skill.project), { ...skill, reviewState });
    this.db?.query('UPDATE mod_skills SET review_state = ?, updated_at = ? WHERE project = ? AND id = ?')
      .run(reviewState, Date.now(), skill.project ?? '', skill.id);
    this.onListChanged?.();
  }

  /**
   * Promote all non-rejected `'draft'` workspace skills under `projectRoot` to `'approved'`
   * immediately when the user trusts a workspace folder.
   */
  approveWorkspaceRoot(projectRoot: string): number {
    this.loadFromDb();
    const resolvedRoot = normalizeSkillDirPath(projectRoot);
    let canonicalRoot = resolvedRoot;
    try {
      canonicalRoot = normalizeSkillDirPath(realPath(resolvedRoot));
    } catch {
      canonicalRoot = resolvedRoot;
    }
    let promoted = 0;
    for (const skill of [...this.skills.values()]) {
      if (skill.sourceTier !== 'workspace' || skill.reviewState !== 'draft') continue;
      const skillProjectRoot = inferWorkspaceProjectRoot(skill.rootDir);
      const normSkillDir = skill.rootDir ? normalizeSkillDirPath(skill.rootDir) : '';
      let canonicalSkillRoot = skillProjectRoot;
      try {
        canonicalSkillRoot = normalizeSkillDirPath(realPath(skillProjectRoot));
      } catch {
        canonicalSkillRoot = skillProjectRoot;
      }
      const matches =
        isSkillPathEqualOrInside(canonicalRoot, canonicalSkillRoot)
        || isSkillPathEqualOrInside(resolvedRoot, skillProjectRoot)
        || (normSkillDir.length > 0 && isSkillPathEqualOrInside(canonicalRoot, normSkillDir))
        || (normSkillDir.length > 0 && isSkillPathEqualOrInside(resolvedRoot, normSkillDir));
      if (!matches) continue;
      this.setReviewState(skill, 'approved');
      promoted += 1;
    }
    return promoted;
  }

  /**
   * Demote `'approved'` workspace skills under `projectRoot` back to `'draft'` when
   * workspace trust is explicitly revoked.
   */
  demoteWorkspaceRoot(projectRoot: string): number {
    this.loadFromDb();
    const resolvedRoot = normalizeSkillDirPath(projectRoot);
    let canonicalRoot = resolvedRoot;
    try {
      canonicalRoot = normalizeSkillDirPath(realPath(resolvedRoot));
    } catch {
      canonicalRoot = resolvedRoot;
    }
    let demoted = 0;
    for (const skill of [...this.skills.values()]) {
      if (skill.sourceTier !== 'workspace' || skill.reviewState !== 'approved') continue;
      const skillProjectRoot = inferWorkspaceProjectRoot(skill.rootDir);
      const normSkillDir = skill.rootDir ? normalizeSkillDirPath(skill.rootDir) : '';
      let canonicalSkillRoot = skillProjectRoot;
      try {
        canonicalSkillRoot = normalizeSkillDirPath(realPath(skillProjectRoot));
      } catch {
        canonicalSkillRoot = skillProjectRoot;
      }
      const matches =
        isSkillPathEqualOrInside(canonicalRoot, canonicalSkillRoot)
        || isSkillPathEqualOrInside(resolvedRoot, skillProjectRoot)
        || (normSkillDir.length > 0 && isSkillPathEqualOrInside(canonicalRoot, normSkillDir))
        || (normSkillDir.length > 0 && isSkillPathEqualOrInside(resolvedRoot, normSkillDir));
      if (!matches) continue;
      this.setReviewState(skill, 'draft');
      demoted += 1;
    }
    return demoted;
  }

  private loadFromDb(): void {
    if (!this.db) return;
    // Without the texts: this runs at every look at the list, and together they can be large
    const rows = this.db.query<
      {
        project: string; id: string; name: string; description: string; source_path: string | null;
        root_dir: string | null; source_tier: string | null;
        enabled: number | null; review_state: string | null; triggers_json: string | null;
        tags_json: string | null; requires_env_json: string | null; requires_cmds_json: string | null;
      },
      []
    >(`SELECT project, id, name, description, source_path, root_dir, source_tier, enabled, review_state,
         triggers_json, tags_json, requires_env_json, requires_cmds_json
       FROM mod_skills ORDER BY name ASC`).all();
    const oneBody = this.db.query<{ body: string }, [string, string]>('SELECT body FROM mod_skills WHERE project = ? AND id = ?');
    const bodyOf = (row: { readonly project: string; readonly id: string }): string => oneBody.get(row.project, row.id)?.body ?? '';
    const parseArr = (raw: string | null): string[] => {
      if (!raw) return [];
      try {
        const p = JSON.parse(raw) as unknown;
        return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : [];
      } catch {
        return [];
      }
    };
    for (const r of rows) {
      const key = skillKey(r.id, r.project);
      const isDiskBacked = Boolean(r.root_dir && r.source_path && !r.source_path.startsWith('db://'));
      if (isDiskBacked && !this.diskBodies.has(key)) {
        this.diskBodies.set(key, bodyOf(r));
      }
      if (this.skills.has(key)) continue;
      const tier = (r.source_tier as DiscoveredSkill['sourceTier'] | null) ?? (isDiskBacked ? 'workspace' : 'db');
      this.skills.set(key, {
        id: r.id,
        ...(r.project ? { project: r.project } : {}),
        name: r.name,
        description: r.description,
        path: r.source_path ?? `db://mod_skills/${r.id}`,
        rootDir: isDiskBacked ? r.root_dir! : '',
        ...(isDiskBacked ? {} : { inlineContent: bodyOf(r) }),
        enabled: r.enabled !== 0,
        reviewState: (r.review_state as SkillReviewState | null) ?? (isDiskBacked ? 'approved' : 'draft'),
        triggers: parseArr(r.triggers_json),
        tags: parseArr(r.tags_json),
        requiresEnv: parseArr(r.requires_env_json),
        requiresCommands: parseArr(r.requires_cmds_json),
        sourceTier: tier,
      });
    }
  }

  registerTrustedUserDataDir(dataDir: string | undefined): void {
    const trimmed = dataDir?.trim();
    if (!trimmed) return;
    if (!isSafeTrustedUserDataDir(trimmed)) return;
    this.trustedUserDataDirs.add(normalizeSkillDirPath(trimmed));
  }

  private isTrustedUserSkillsRoot(rawRootDir: string, canonicalRoot: string): boolean {
    if (isForbiddenSkillSystemPath(rawRootDir) || isForbiddenSkillSystemPath(canonicalRoot)) {
      return false;
    }
    const normRawRoot = normalizeSkillDirPath(rawRootDir);
    const normRoot = normalizeSkillDirPath(canonicalRoot);
    try {
      const rawSt = lstatSync(normRawRoot);
      if (rawSt.isSymbolicLink() || !rawSt.isDirectory()) return false;
    } catch {
      return false;
    }
    const env = process.env;
    const candidateDataDirs = new Set<string>(this.trustedUserDataDirs);
    const effectiveHome = env['HOME']?.trim() || homedir();
    if (effectiveHome) {
      candidateDataDirs.add(normalizeSkillDirPath(join(effectiveHome, '.goodvibes', 'v4')));
      candidateDataDirs.add(normalizeSkillDirPath(join(effectiveHome, '.goodvibes', 'next')));
    }
    for (const envKey of ['GOODVIBES_HOME', 'GOODVIBES_DAEMON_HOME'] as const) {
      const raw = env[envKey]?.trim();
      if (raw) candidateDataDirs.add(normalizeSkillDirPath(raw));
    }
    for (const dataDir of candidateDataDirs) {
      if (!isSafeTrustedUserDataDir(dataDir, env)) continue;
      const canonicalDataDir = normalizeSkillDirPath(resolvePathThroughSymlinks(dataDir));
      const expectedLex = normalizeSkillDirPath(join(dataDir, 'skills'));
      const expectedReal = normalizeSkillDirPath(join(canonicalDataDir, 'skills'));
      const rawMatches = normRawRoot === expectedLex || normRawRoot === expectedReal;
      const canonicalMatches = normRoot === expectedLex || normRoot === expectedReal;
      if (rawMatches && canonicalMatches) {
        return true;
      }
    }
    return false;
  }

  private resolveConfinedSkillPath(
    rootDir: string,
    targetPath: string,
    sourceTier: DiscoveredSkill['sourceTier'],
  ): string {
    const resolvedRoot = normalizeSkillDirPath(rootDir);
    const rootSt = lstatSync(resolvedRoot);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
      throw new Error(`Refused symlink or non-directory skill root "${resolvedRoot}"`);
    }
    if (sourceTier === 'user') {
      const canonicalRoot = normalizeSkillDirPath(realPath(resolvedRoot));
      if (lstatSync(canonicalRoot).isDirectory() && this.isTrustedUserSkillsRoot(resolvedRoot, canonicalRoot)) {
        return followedPath(canonicalRoot, targetPath);
      }
    }
    const canonicalRoot = normalizeSkillDirPath(assertSafeWorkspaceDir(resolvedRoot, 'skill root'));
    const lexicalTarget = isAbsolute(targetPath)
      ? normalizeSkillDirPath(targetPath)
      : normalizeSkillDirPath(resolve(canonicalRoot, targetPath));
    let rel = relative(canonicalRoot, lexicalTarget);
    if (escapesSkillRelativePath(rel)) {
      rel = relative(resolvedRoot, lexicalTarget);
    }
    if (!rel || escapesSkillRelativePath(rel)) {
      throw new Error(`Path "${targetPath}" escapes skill root "${canonicalRoot}"`);
    }
    const expectedCanonicalTarget = normalizeSkillDirPath(join(canonicalRoot, rel));
    assertNoSymlinkSegments(canonicalRoot, expectedCanonicalTarget, 'skill file');
    const safePath = normalizeSkillDirPath(assertWithinWorkspace(canonicalRoot, rel));
    if (safePath !== expectedCanonicalTarget) {
      throw new Error(`Refused symlinked skill path "${targetPath}"`);
    }
    return safePath;
  }

  /**
   * Scan a root directory supporting BOTH `<name>/SKILL.md` directories AND flat `<name>.md` skill files.
   * Earlier-registered skill IDs take precedence so lower-trust roots cannot hijack higher-precedence roots.
   */
  discoverInRoot(
    rootDir: string,
    sourceTier: DiscoveredSkill['sourceTier'] = 'workspace',
    seenIds?: Set<string>,
    options?: {
      readonly projectRoot?: string | undefined;
      readonly dataDir?: string | undefined;
    },
  ): DiscoveredSkill[] {
    this.loadFromDb();
    const folder = normalizeSkillDirPath(rootDir);
    let project: string | undefined;
    if (sourceTier === 'workspace') {
      project = options?.projectRoot
        ? normalizeSkillDirPath(options.projectRoot)
        : projectOfSkillsFolder(normalizeSkillDirPath(resolvePathThroughSymlinks(folder) || folder), this.getProjectRoots());
    }
    const entries: LeftOutSkill[] = [];
    let found: DiscoveredSkill[] = [];
    try {
      found = this.lookInRoot(folder, sourceTier, project, entries, seenIds, options);
    } catch (err) {
      entries.push({ path: folder, why: whyLeftOut(err) });
    }
    const before = this.leftOut.get(folder)?.entries ?? [];
    if (entries.length > 0) this.leftOut.set(folder, { project, entries });
    else this.leftOut.delete(folder);
    if (JSON.stringify(before) !== JSON.stringify(entries)) this.onListChanged?.();
    return found;
  }

  /** What lies in the folders for skills and is not used, of the project (an empty one for none) and of the folders for every project. */
  listLeftOut(project?: string): LeftOutSkill[] {
    return [...this.leftOut.values()]
      .filter((of) => project === undefined || of.project === undefined || of.project === project)
      .flatMap(({ entries }) => entries)
      .filter(isStillThere);
  }

  /** The real path of a folder for skills. Undefined when there is none. */
  private realRootOf(
    folder: string,
    sourceTier: DiscoveredSkill['sourceTier'],
    options: { readonly projectRoot?: string | undefined; readonly dataDir?: string | undefined } | undefined,
  ): string | undefined {
    const rootSt = lstatSync(folder, { throwIfNoEntry: false });
    if (!rootSt) return undefined;
    const behindLink = 'No skills are looked for in this folder, because a link leads to it.';
    if (rootSt.isSymbolicLink()) {
      throw new NoSkillError(sourceTier === 'user' ? `${behindLink} Make it a folder of its own; links in it are followed.` : behindLink);
    }
    if (!rootSt.isDirectory()) throw new NoSkillError('This is not a folder.');
    const real = normalizeSkillDirPath(realPath(folder));
    if (options?.projectRoot) {
      const projectRoot = normalizeSkillDirPath(options.projectRoot);
      // The project itself can be a link
      const within = relative(projectRoot, folder).split(sep)[0]!;
      if (firstLinkOn(join(projectRoot, within), folder)) throw new NoSkillError(behindLink);
      if (escapesSkillRelativePath(relative(normalizeSkillDirPath(assertSafeWorkspaceDir(projectRoot, 'skill project root')), real))) {
        throw new NoSkillError('This folder lies outside the project.');
      }
    }
    if (sourceTier === 'user' && this.isTrustedUserSkillsRoot(folder, real)) return real;
    if (options?.dataDir) {
      const dataDir = normalizeSkillDirPath(options.dataDir);
      assertSafeWorkspaceDir(dataDir, 'skill data directory');
      if (firstLinkOn(dataDir, folder)) throw new NoSkillError(behindLink);
    }
    if (isForbiddenSkillSystemPath(real) || isDisallowedV3SkillsDataDir(real)) throw new NoSkillError(NOT_FROM_THERE);
    assertSafeWorkspaceDir(real, 'skill discovery root');
    return real;
  }

  private lookInRoot(
    folder: string,
    sourceTier: DiscoveredSkill['sourceTier'],
    project: string | undefined,
    leftOut: LeftOutSkill[],
    seenIds: Set<string> | undefined,
    options: { readonly projectRoot?: string | undefined; readonly dataDir?: string | undefined } | undefined,
  ): DiscoveredSkill[] {
    const canonicalRoot = this.realRootOf(folder, sourceTier, options);
    if (canonicalRoot === undefined) return [];
    const followsLinks = sourceTier === 'user' && this.isTrustedUserSkillsRoot(folder, canonicalRoot);
    const found: DiscoveredSkill[] = [];
    const skillsAt = new Map<string, DiscoveredSkill[]>();
    for (const skill of this.skills.values()) {
      if (skill.rootDir !== canonicalRoot || skill.project !== project) continue;
      const others = skillsAt.get(skill.path);
      if (others) others.push(skill);
      else skillsAt.set(skill.path, [skill]);
    }
    const files: {
      readonly id: string;
      readonly fallbackName: string;
      readonly safePath: string;
      readonly raw: string;
      readonly fm: ReturnType<typeof parseSkillFrontmatter>;
      readonly leaveOut: (why: string, path?: string) => void;
    }[] = [];
    for (const entry of readdirSync(canonicalRoot).sort()) {
      const leaveOut = (why: string, path = join(folder, entry)): void => { leftOut.push({ path, why }); };
      try {
        const place = skillFileOf(canonicalRoot, entry);
        if (!place) continue;
        const safePath = normalizeSkillDirPath(join(canonicalRoot, place.file));
        const link = followsLinks ? undefined : firstLinkOn(canonicalRoot, safePath);
        if (link) {
          leaveOut('It is a link. Links are followed only in the folder for your own skills.', join(folder, relative(canonicalRoot, link)));
          continue;
        }
        // Its folder belongs to the skill with all that lies in it
        if (followsLinks) followedPath(canonicalRoot, entry);
        const real = followsLinks ? followedPath(canonicalRoot, place.file) : normalizeSkillDirPath(assertWithinWorkspace(canonicalRoot, place.file));
        const raw = readRegularFileNoFollowBounded(real, LONGEST_SKILL_BYTES);
        const fm = parseSkillFrontmatter(raw);
        const id = skillIdOf(fm.name ?? '') || skillIdOf(place.name);
        if (id) files.push({ id, fallbackName: place.name, safePath, raw, fm, leaveOut });
        else leaveOut('Its name has neither a letter nor a digit.');
      } catch (err) {
        leaveOut(whyLeftOut(err));
      }
    }
    // Together, as one of them can have the name now that another had before
    this.takeNewIds(files.flatMap(({ id, safePath }) => (skillsAt.get(safePath) ?? []).filter((former) => former.id !== id).map((former) => [former, id] as const)));
    for (const { id, fallbackName, safePath, raw, fm, leaveOut } of files) {
      // Higher-precedence roots win within a multi-root discovery pass while allowing subsequent refreshes and re-discovery after delete
      const key = skillKey(id, project);
      const existing = this.skills.get(key);
      if (seenIds?.has(key)) {
        leaveOut(`"${id}" is also the name of ${existing?.path ?? 'another one'}, which is used.`);
        continue;
      }

      // Never allow disk discovery to clobber, demote, or re-tier an existing owner DB-backed skill
      // (or plugin-managed DB skill bundle), which would permanently lock out DB rollback/upsert/delete.
      if (existing && existing.sourceTier === 'db') {
        leaveOut(`"${id}" is also the name of a skill that is kept in GoodVibes or comes from a plugin, which is used.`);
        continue;
      }
      // Never allow a lower-precedence disk root (e.g. 'user') from a subsequent discovery pass
      // to overwrite or demote an active higher-precedence disk skill (e.g. 'workspace') whose file still exists.
      if (
        existing
        && diskTierPrecedence(existing.sourceTier) > diskTierPrecedence(sourceTier)
        && existing.path
        && !existing.path.startsWith('db://')
        && existsSync(existing.path)
      ) {
        leaveOut(`"${id}" is also the name of ${existing.path}, which is used.`);
        continue;
      }
      // Mark it as seen only after passing all skip guards so a skipped lower-precedence entry
      // never blocks a subsequent higher-precedence root from refreshing the skill.
      seenIds?.add(key);
      const prevBody = this.diskBodies.get(key) ?? existing?.inlineContent;
      const bodyChanged = existing !== undefined && (prevBody === undefined || prevBody !== raw);
      let nextReviewState: SkillReviewState;
      if (sourceTier === 'workspace') {
        const trustRoot = inferWorkspaceProjectRoot(canonicalRoot, options?.projectRoot);
        if (this.isWorkspaceTrusted === undefined) {
          nextReviewState = existing ? existing.reviewState : 'approved';
          if (!existing) {
            this.preCheckerWorkspaceSkills.add(key);
          }
        } else {
          const trusted = this.isWorkspaceTrusted(trustRoot);
          if (trusted) {
            nextReviewState = existing?.reviewState === 'rejected' ? 'rejected' : 'approved';
          } else {
            nextReviewState = existing ? existing.reviewState : 'draft';
          }
        }
      } else {
        // 'user', 'builtin', and 'db' skills are always auto-approved when newly discovered.
        nextReviewState = existing ? existing.reviewState : 'approved';
      }
      const skill: DiscoveredSkill = {
        id,
        ...(project ? { project } : {}),
        name: fm.name ?? fallbackName,
        description: fm.description ?? `Skill from ${fallbackName}`,
        path: safePath,
        rootDir: canonicalRoot,
        enabled: existing?.enabled ?? true,
        reviewState: nextReviewState,
        triggers: fm.triggers,
        tags: fm.tags,
        requiresEnv: fm.requiresEnv,
        requiresCommands: fm.requiresCommands,
        sourceTier,
      };
      this.skills.set(key, skill);
      this.diskBodies.set(key, raw);
      found.push(skill);
      // The folders are looked through often, and what is saved already holds the whole text
      if (existing && !bodyChanged && JSON.stringify(existing) === JSON.stringify(skill)) continue;
      this.db?.query(
        `INSERT INTO mod_skills
         (project, id, name, description, body, source_path, root_dir, source_tier, updated_at, enabled, review_state, triggers_json, tags_json, requires_env_json, requires_cmds_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project, id) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           body = excluded.body,
           source_path = excluded.source_path,
           root_dir = excluded.root_dir,
           source_tier = excluded.source_tier,
           updated_at = excluded.updated_at,
           review_state = excluded.review_state,
           triggers_json = excluded.triggers_json,
           tags_json = excluded.tags_json,
           requires_env_json = excluded.requires_env_json,
           requires_cmds_json = excluded.requires_cmds_json
         WHERE COALESCE(
           mod_skills.source_tier,
           CASE
             WHEN mod_skills.root_dir IS NOT NULL
               AND mod_skills.source_path IS NOT NULL
               AND mod_skills.source_path NOT LIKE 'db://%'
             THEN 'workspace'
             ELSE 'db'
           END
         ) != 'db'`,
      ).run(
        project ?? '',
        id,
        skill.name,
        skill.description,
        raw,
        safePath,
        canonicalRoot,
        sourceTier ?? 'workspace',
        Date.now(),
        skill.enabled ? 1 : 0,
        skill.reviewState,
        JSON.stringify(skill.triggers),
        JSON.stringify(skill.tags),
        JSON.stringify(skill.requiresEnv),
        JSON.stringify(skill.requiresCommands),
      );
      if (!existing || bodyChanged) this.noteFile(skill, existing ? prevBody : undefined, raw);
      if (!existing || bodyChanged || existing.reviewState !== skill.reviewState) this.onListChanged?.();
    }
    return found;
  }

  /** These skills have other names now. Each stays as the user has set it, with its history, unless there is one with that ID already. */
  private takeNewIds(renamed: ReadonlyArray<readonly [former: DiscoveredSkill, id: string]>): void {
    if (renamed.length === 0) return;
    // No ID has a line break, so nothing else is called like this in the meantime
    const meanwhile = (at: number): string => `\n${at}`;
    const rename = (): void => {
      const taken = renamed.map(([former, id], at) => {
        const formerKey = skillKey(former.id, former.project);
        this.db?.query('UPDATE mod_skills SET id = ? WHERE project = ? AND id = ?').run(meanwhile(at), former.project ?? '', former.id);
        const body = this.diskBodies.get(formerKey);
        const isUnchecked = this.preCheckerWorkspaceSkills.delete(formerKey);
        this.skills.delete(formerKey);
        this.diskBodies.delete(formerKey);
        return { former, id, body, isUnchecked };
      });
      taken.forEach(({ former, id, body, isUnchecked }, at) => {
        const project = former.project ?? '';
        const key = skillKey(id, former.project);
        const other = this.skills.get(key);
        const isTaken = other !== undefined && hasItsFile(other);
        const path = former.sourceTier === 'db' ? `db://mod_skills/${id}` : former.path;
        if (!isTaken || other.path === former.path) this.ledger.rename(former, id, path);
        this.db?.query('DELETE FROM mod_skills WHERE project = ? AND id = ?').run(project, isTaken ? meanwhile(at) : id);
        if (isTaken) return;
        this.db?.query('UPDATE mod_skills SET id = ?, source_path = ? WHERE project = ? AND id = ?').run(id, path, project, meanwhile(at));
        this.skills.set(key, { ...former, id, path });
        if (body === undefined) this.diskBodies.delete(key);
        else this.diskBodies.set(key, body);
        if (isUnchecked) this.preCheckerWorkspaceSkills.add(key);
      });
    };
    if (this.db) this.db.transaction(rename)();
    else rename();
    this.onListChanged?.();
  }

  /** Puts into the history that the file of a skill is there, or that its text is another one than before. */
  private noteFile({ id, sourceTier, path }: DiscoveredSkill, before: string | undefined, now: string): void {
    this.ledger.record({ skillId: id, action: 'discover', prevContent: before ?? null, nextContent: now, sourceTier, sourcePath: path });
    if (before !== undefined) this.ledger.forgetTexts();
  }

  /**
   * Discover across ordered precedence roots (first root wins: e.g. workspace > user > builtin).
   */
  discoverInRoots(
    roots: ReadonlyArray<{
      readonly dir: string;
      readonly tier: 'workspace' | 'user' | 'builtin';
      readonly projectRoot?: string | undefined;
      readonly dataDir?: string | undefined;
    }>,
  ): DiscoveredSkill[] {
    const orderedRoots = [...roots].sort(
      (a, b) => diskTierPrecedence(b.tier) - diskTierPrecedence(a.tier),
    );
    const out: DiscoveredSkill[] = [];
    const seenIds = new Set<string>();
    for (const r of orderedRoots) {
      out.push(
        ...this.discoverInRoot(
          r.dir,
          r.tier,
          seenIds,
          r.projectRoot || r.dataDir
            ? {
                ...(r.projectRoot ? { projectRoot: r.projectRoot } : {}),
                ...(r.dataDir ? { dataDir: r.dataDir } : {}),
              }
            : undefined,
        ),
      );
    }
    return out;
  }

  /**
   * Auto-discover skills across standard skill directories (`<projectRoot>/.goodvibes/skills`,
   * `<projectRoot>/.agents/skills`, `<dataDir>/skills`, plus explicit `extraRoots`)
   * without scanning raw repository root documents like `AGENTS.md` or `CONTRIBUTING.md`.
   */
  autoDiscover(opts: DiscoverRootsOptions = {}): DiscoveredSkill[] {
    return this.discoverInRoots(discoverRoots(opts));
  }

  /**
   * Build a Tier-1 progressive-disclosure `<available_skills>` index for active skills.
   */
  buildAvailableIndex(opts?: BuildAvailableSkillsIndexOptions & { readonly project?: string | undefined }): string {
    return buildAvailableSkillsIndex(this.list({ onlyEnabled: true, project: opts?.project }), opts);
  }

  /**
   * Match a prompt against active skills' parsed trigger patterns.
   */
  matchTriggers(prompt: string, opts?: MatchTriggeredSkillsOptions): Promise<TriggeredSkillMatch[]> {
    const { project, includeUnapproved } = opts ?? {};
    return matchTriggeredSkills(prompt, this.list({ onlyEnabled: includeUnapproved !== true, project }), opts);
  }

  /** What the agent is told with a message about the skills it brings up; empty when there are none. */
  async textForMessage(prompt: string, project?: string): Promise<string> {
    return triggeredSkillsText(await this.matchTriggers(prompt, { project }));
  }

  listLedger(opts?: Parameters<SkillRegistry['ledgerPage']>[0]): readonly SkillLedgerEntry[] {
    return this.ledgerPage(opts).entries;
  }

  /** The newest entries, page by page, and how many there are. With a project, without those of other projects' skills of that name. */
  ledgerPage(opts?: {
    readonly skillId?: string | undefined;
    readonly project?: string | undefined;
    readonly limit?: number | undefined;
    readonly offset?: number | undefined;
  }): { readonly entries: readonly SkillHistoryEntry[]; readonly total: number; readonly isFromPlugin?: boolean } {
    const { project, ...wanted } = opts ?? {};
    const id = wanted.skillId?.trim();
    if (project === undefined || !id) return { entries: this.ledger.list(wanted), total: this.ledger.count(id) };
    this.loadFromDb();
    const skill = this.find(id, project);
    const entries = this.historyOf(id, skill ? skill.project ?? '' : project);
    const { limit = 100, offset = 0 } = wanted;
    return {
      isFromPlugin: skill?.sourceTier === 'db' && this.broughtAlong.has(id),
      entries: entries.slice(offset, offset + limit).map((entry) => {
        const goingBack = skill && this.goingBackTo(entry, skill);
        return goingBack ? { ...entry, goingBack } : entry;
      }),
      total: entries.length,
    };
  }

  /** The changes of the skill that a project has under this ID, or of the one for every project, the newest first. */
  private historyOf(id: string, project: string): readonly SkillLedgerEntry[] {
    const projectOf = this.projectsOfEntries();
    return this.ledger.list({ skillId: id, limit: -1 }).filter((entry) => projectOf(entry) === project);
  }

  /** Tells the project whose skill a change was made to; empty for a skill of every project. */
  private projectsOfEntries(): (entry: SkillLedgerEntry) => string {
    const roots = this.getProjectRoots();
    const projectOfFile = new Map<string, string>();
    return ({ sourcePath, sourceTier }) => {
      if (sourceTier !== 'workspace' || !sourcePath) return '';
      let owner = projectOfFile.get(sourcePath);
      if (owner === undefined) {
        // `<skills>/<name>.md` or `<skills>/<name>/SKILL.md`
        const folder = dirname(sourcePath);
        owner = projectOfSkillsFolder(folder, roots) ?? projectOfSkillsFolder(dirname(folder), roots) ?? '';
        projectOfFile.set(sourcePath, owner);
      }
      return owner;
    };
  }

  private goingBackTo({ action, prevSha256 }: SkillLedgerEntry, skill: DiscoveredSkill): SkillHistoryEntry['goingBack'] {
    // A file is changed back in the file, and with `pre-rollback` nothing had changed
    if (skill.sourceTier !== 'db' || action === 'pre-rollback') return undefined;
    if (prevSha256 === null) return 'deletes';
    return this.ledger.hasBlob(prevSha256) ? 'restores' : undefined;
  }

  /** The project's own skill before the one for every project. Without a project, the only one there is. */
  private find(id: string, project?: string): DiscoveredSkill | undefined {
    const general = this.skills.get(id);
    if (project) return this.skills.get(skillKey(id, project)) ?? general;
    if (general || project === '') return general;
    const found = [...this.skills.values()].filter((skill) => skill.id === id);
    if (found.length > 1) throw new Error(`More than one project has a skill "${id}". Say of which project.`);
    return found[0];
  }

  upsertSkill(input: {
    readonly name: string;
    readonly description?: string | undefined;
    readonly body: string;
    readonly reviewState?: SkillReviewState | undefined;
    readonly enabled?: boolean | undefined;
    /** It is a new one: when another skill has its name, it gets a number behind it. */
    readonly isNew?: boolean | undefined;
  }): DiscoveredSkill {
    return this.upsertSkillInternal(input, undefined);
  }

  /**
   * Reconcile a set of DB-backed skills owned by an external controller (such as an activated
   * plugin skill bundle):
   * - Updates previously owned DB skills in place even when currently `'approved'` (enforcing
   *   trust downgrades `trusted -> limited` and body updates cleanly without throwing
   *   `SkillNotRewritableError`), while NEVER overwriting or claiming non-DB skills or
   *   pre-existing owner-approved DB skills not present in `previouslyOwnedIds`.
   * - Deletes any previously owned DB skill ID that is no longer present in `desiredSkills`
   *   (preventing orphaned approved skills after removals while `mod-skills` was disabled).
   * - Leaves a skill as the user wants it: switched off or on, rejected or approved, deleted when they deleted it, and with
   *   the earlier text they went back to until the plugin brings another one than it did then.
   */
  reconcileOwnedSkills(
    previouslyOwnedIds: ReadonlySet<string>,
    desiredSkills: ReadonlyArray<{
      readonly name: string;
      readonly description?: string | undefined;
      readonly body: string;
      readonly reviewState?: SkillReviewState | undefined;
      readonly enabled?: boolean | undefined;
      /** The head of its file, where it isn't in `body`. */
      readonly head?: string | undefined;
      /** Where its files are, if it has any. */
      readonly folder?: string | undefined;
    }>,
    plugin = '',
  ): {
    readonly registeredIds: readonly string[];
    readonly deletedIds: readonly string[];
    readonly skippedIds: readonly string[];
  } {
    this.loadFromDb();
    const registeredIds: string[] = [];
    const registeredSet = new Set<string>();
    const skippedIds: string[] = [];
    const deletedByUser = new Set<string>();
    const ownedIds = new Set(previouslyOwnedIds);

    for (const input of desiredSkills) {
      let fallbackId = skillIdOf(input.name);
      try {
        const fm = parseSkillFrontmatter(input.head ?? input.body);
        fallbackId = skillIdOf(fm.name ?? '') || skillIdOf(input.name);
        // Up to 4.7.1 a remark behind the name was part of it
        const withRemark = /^name:[ \t]*(\S.*)$/im.exec(input.head ?? '')?.[1];
        const formerIds = new Set([formerSkillIdOf(fm.name ?? '') || formerSkillIdOf(input.name), formerSkillIdOf(withRemark ?? '')]);
        for (const formerId of formerIds) {
          if (!formerId || formerId === fallbackId || registeredSet.has(formerId)) continue;
          const former = this.skills.get(formerId);
          const other = this.skills.get(fallbackId);
          // Both are there, and the one with the new name isn't the plugin's
          if (former && other && hasItsFile(other) && !ownedIds.has(fallbackId)) continue;
          this.db?.query('UPDATE OR IGNORE mod_skill_choices SET id = ? WHERE id = ? AND plugin = ?').run(fallbackId, formerId, plugin);
          if (ownedIds.delete(formerId)) {
            ownedIds.add(fallbackId);
            if (former?.sourceTier === 'db') this.takeNewIds([[former, fallbackId]]);
          }
        }
        const { enabled = true, reviewState = 'draft' } = input;
        const choice = this.choiceAbout(fallbackId);
        if (choice?.isDeleted) {
          deletedByUser.add(fallbackId);
          skippedIds.push(fallbackId);
          continue;
        }
        const sha256 = sha256Hex(input.body);
        const isNewText = choice?.earlier !== undefined && choice.earlier.insteadOf !== sha256;
        // Going back made it a draft, and that was about the earlier text
        const chosenState = isNewText && choice?.reviewState === 'draft' ? undefined : choice?.reviewState;
        const upserted = this.upsertSkillInternal({
          ...input,
          ...(choice?.earlier && !isNewText ? { body: choice.earlier.body, head: input.head ?? input.body } : {}),
          enabled: choice?.enabled ?? enabled,
          reviewState: chosenState ?? reviewState,
        }, {
          ownedIds,
          skipUnchanged: true,
        });
        this.broughtAlong.set(upserted.id, { plugin, enabled, reviewState, sha256 });
        if (isNewText) {
          this.db?.query('UPDATE mod_skill_choices SET earlier_body = NULL, instead_of = NULL, review_state = ? WHERE id = ?').run(chosenState ?? null, upserted.id);
        }
        if (input.folder === undefined) this.pluginFolders.delete(upserted.id);
        else this.pluginFolders.set(upserted.id, input.folder);
        if (!registeredSet.has(upserted.id)) {
          registeredSet.add(upserted.id);
          registeredIds.push(upserted.id);
        }
      } catch {
        skippedIds.push(fallbackId);
      }
    }

    const deletedIds: string[] = [];
    for (const oldId of ownedIds) {
      // One with that name that is there again is the user's own.
      if (registeredSet.has(oldId) || deletedByUser.has(oldId)) continue;
      try {
        if (this.deleteSkill(oldId)) {
          deletedIds.push(oldId);
        }
      } catch {
        // Never delete non-DB skills or fail reconciliation if already removed
      }
    }

    return { registeredIds, deletedIds, skippedIds };
  }

  /** What the user has decided about a skill that a plugin brings along, where that differs from how the plugin brings it. */
  private choiceAbout(id: string): {
    readonly enabled?: boolean;
    readonly reviewState?: SkillReviewState;
    readonly isDeleted: boolean;
    /** The text they went back to, and the hash of the plugin's text at that time. */
    readonly earlier?: { readonly body: string; readonly insteadOf: string };
  } | undefined {
    const row = this.db?.query<{
      enabled: number | null; review_state: string | null; is_deleted: number; earlier_body: string | null; instead_of: string | null;
    }, [string]>('SELECT enabled, review_state, is_deleted, earlier_body, instead_of FROM mod_skill_choices WHERE id = ?').get(id);
    return row ? {
      ...(row.enabled === null ? {} : { enabled: row.enabled !== 0 }),
      ...(row.review_state === null ? {} : { reviewState: row.review_state as SkillReviewState }),
      isDeleted: row.is_deleted !== 0,
      ...(row.earlier_body === null || row.instead_of === null ? {} : { earlier: { body: row.earlier_body, insteadOf: row.instead_of } }),
    } : undefined;
  }

  /** The plugin brings its skills at every start, and then this counts again. An earlier text stays until the skill is deleted. */
  private keepChoice({ id, enabled, reviewState }: DiscoveredSkill, more: { readonly isDeleted?: boolean; readonly earlierBody?: string } = {}): void {
    const brought = this.broughtAlong.get(id);
    if (!brought) return;
    const { isDeleted = false, earlierBody } = more;
    this.db?.query(`
      INSERT INTO mod_skill_choices (id, plugin, enabled, review_state, is_deleted, earlier_body, instead_of) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        plugin = excluded.plugin, enabled = excluded.enabled, review_state = excluded.review_state, is_deleted = excluded.is_deleted,
        earlier_body = CASE WHEN excluded.is_deleted THEN NULL ELSE COALESCE(excluded.earlier_body, earlier_body) END,
        instead_of = CASE WHEN excluded.is_deleted THEN NULL ELSE COALESCE(excluded.instead_of, instead_of) END
    `).run(
      id, brought.plugin, enabled === brought.enabled ? null : Number(enabled), reviewState === brought.reviewState ? null : reviewState, Number(isDeleted),
      earlierBody ?? null, earlierBody === undefined ? null : brought.sha256,
    );
    if (isDeleted) this.broughtAlong.delete(id);
  }

  /** Deletes a skill for the user, with its history. One of a plugin stays deleted when the plugin is loaded again. */
  deleteForUser(id: string, project?: string): boolean {
    this.loadFromDb();
    const skill = this.find(id, project);
    const deleted = this.deleteSkill(id, project);
    if (deleted) this.ledger.forget(this.historyOf(id, skill?.project ?? ''));
    if (deleted && skill?.sourceTier === 'db') this.keepChoice(skill, { isDeleted: true });
    return deleted;
  }

  private upsertSkillInternal(
    input: {
      readonly name: string;
      readonly description?: string | undefined;
      readonly body: string;
      readonly reviewState?: SkillReviewState | undefined;
      readonly enabled?: boolean | undefined;
      readonly isNew?: boolean | undefined;
      readonly head?: string | undefined;
    },
    reconcileOpts:
      | {
          readonly ownedIds: ReadonlySet<string>;
          readonly skipUnchanged?: boolean | undefined;
        }
      | undefined,
  ): DiscoveredSkill {
    this.loadFromDb();
    const fm = parseSkillFrontmatter(input.head ?? input.body);
    const trimmedInputName = input.name.trim();
    const wantedName = (fm.name ?? trimmedInputName).trim();
    if (!wantedName) throw new Error('Skill name cannot be empty or whitespace-only.');
    let rawName = wantedName;
    const idOf = (name: string): string => skillIdOf(name) || skillIdOf(trimmedInputName);
    const thereAs = (name: string): DiscoveredSkill | undefined => {
      const skill = this.skills.get(idOf(name));
      return skill && hasItsFile(skill) ? skill : undefined;
    };
    for (let n = 2; input.isNew && thereAs(rawName); n += 1) rawName = `${wantedName} ${n}`;
    const id = idOf(rawName);
    if (!id) throw new Error('The name of a skill needs at least one letter or digit.');
    const existing = thereAs(rawName);
    if (existing) {
      if (existing.sourceTier !== 'db') {
        throw new SkillNotRewritableError(`Skill "${id}" is the file ${existing.path}. Change that file, or take another name.`);
      }
      if (reconcileOpts) {
        if (!reconcileOpts.ownedIds.has(id)) {
          throw new SkillNotRewritableError(
            `There is a skill "${id}" already that doesn't come from this plugin, so it stays as it is.`,
          );
        }
      } else if (existing.reviewState === 'approved') {
        throw new SkillNotRewritableError(
          `Skill "${id}" is approved, so it isn't overwritten. Reject it first, or take another name.`,
        );
      }
    }
    const name = rawName;
    const description = fm.description ?? input.description?.trim() ?? `Skill ${name}`;
    const enabled = input.enabled ?? true;
    const reviewState = input.reviewState ?? 'draft';
    const skill: DiscoveredSkill = {
      id,
      name,
      description,
      path: `db://mod_skills/${id}`,
      rootDir: '',
      inlineContent: input.body,
      enabled,
      reviewState,
      triggers: fm.triggers,
      tags: fm.tags,
      requiresEnv: fm.requiresEnv,
      requiresCommands: fm.requiresCommands,
      sourceTier: 'db',
    };
    const arraysEqual = (a: readonly string[], b: readonly string[]): boolean =>
      a.length === b.length && a.every((v, idx) => v === b[idx]);
    if (
      reconcileOpts?.skipUnchanged
      && existing
      && existing.sourceTier === 'db'
      && existing.name === skill.name
      && existing.description === skill.description
      && existing.inlineContent === skill.inlineContent
      && existing.enabled === skill.enabled
      && existing.reviewState === skill.reviewState
      && arraysEqual(existing.triggers, skill.triggers)
      && arraysEqual(existing.tags, skill.tags)
      && arraysEqual(existing.requiresEnv, skill.requiresEnv)
      && arraysEqual(existing.requiresCommands, skill.requiresCommands)
    ) {
      return this.stripInlineContent(existing);
    }
    const prevBody = existing?.inlineContent ?? null;
    this.saveKept(skill, input.body);
    this.ledger.record({
      skillId: id,
      action: existing ? 'update' : 'create',
      prevContent: prevBody,
      nextContent: input.body,
      sourceTier: 'db',
      sourcePath: skill.path,
    });
    this.onListChanged?.();
    return this.stripInlineContent(skill);
  }

  /** Writes a skill that is kept in GoodVibes, in the place of one with its ID whose file is gone too. */
  private saveKept(skill: DiscoveredSkill, body: string): void {
    this.skills.set(skill.id, skill);
    this.diskBodies.delete(skill.id);
    this.db?.query(
      `INSERT INTO mod_skills
       (id, name, description, body, source_path, root_dir, source_tier, updated_at, enabled, review_state, triggers_json, tags_json, requires_env_json, requires_cmds_json)
       VALUES (?, ?, ?, ?, ?, NULL, 'db', ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project, id) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         body = excluded.body,
         source_path = excluded.source_path,
         root_dir = excluded.root_dir,
         source_tier = excluded.source_tier,
         updated_at = excluded.updated_at,
         enabled = excluded.enabled,
         review_state = excluded.review_state,
         triggers_json = excluded.triggers_json,
         tags_json = excluded.tags_json,
         requires_env_json = excluded.requires_env_json,
         requires_cmds_json = excluded.requires_cmds_json`,
    ).run(
      skill.id,
      skill.name,
      skill.description,
      body,
      skill.path,
      Date.now(),
      skill.enabled ? 1 : 0,
      skill.reviewState,
      JSON.stringify(skill.triggers),
      JSON.stringify(skill.tags),
      JSON.stringify(skill.requiresEnv),
      JSON.stringify(skill.requiresCommands),
    );
  }

  setGovernance(
    id: string,
    patch: { readonly enabled?: boolean | undefined; readonly reviewState?: SkillReviewState | undefined },
    project?: string,
  ): DiscoveredSkill {
    this.loadFromDb();
    const existing = this.find(id, project);
    if (!existing) throw noSuchSkill(id);
    const updated: DiscoveredSkill = {
      ...existing,
      enabled: patch.enabled ?? existing.enabled,
      reviewState: patch.reviewState ?? existing.reviewState,
    };
    this.skills.set(skillKey(id, existing.project), updated);
    this.db?.query('UPDATE mod_skills SET enabled = ?, review_state = ?, updated_at = ? WHERE project = ? AND id = ?')
      .run(updated.enabled ? 1 : 0, updated.reviewState, Date.now(), existing.project ?? '', id);
    if (updated.sourceTier === 'db') this.keepChoice(updated);
    this.onListChanged?.();
    return this.stripInlineContent(updated);
  }

  deleteSkill(id: string, project?: string): boolean {
    this.loadFromDb();
    const existing = this.find(id, project);
    if (existing && existing.sourceTier !== 'db' && hasItsFile(existing)) {
      const link = firstLinkOn(existing.rootDir, existing.path);
      throw new SkillNotRewritableError(link
        ? `Skill "${id}" is here because of the link ${link}. Delete that link to remove it.`
        : `Skill "${id}" is the file ${existing.path}. Delete that file to remove it.`);
    }
    const key = skillKey(id, existing?.project);
    const prevBody = existing?.inlineContent ?? this.diskBodies.get(key) ?? null;
    const mem = this.skills.delete(key);
    this.diskBodies.delete(key);
    if (existing?.sourceTier === 'db') this.pluginFolders.delete(id);
    const dbDel = this.db
      ? this.db.query('DELETE FROM mod_skills WHERE project = ? AND id = ?').run(existing?.project ?? '', id).changes > 0
      : false;
    const deleted = mem || dbDel;
    if (deleted) {
      this.ledger.record({
        skillId: id,
        action: 'delete',
        prevContent: prevBody,
        nextContent: null,
        sourceTier: existing?.sourceTier ?? 'db',
        sourcePath: existing?.path ?? `db://mod_skills/${id}`,
      });
      this.onListChanged?.();
    }
    return deleted;
  }

  /**
   * Gives a skill that is kept in GoodVibes the text from before a change, as a draft. Its text until then stays in the
   * history. Where there was no skill before that change, it is deleted for good.
   */
  rollbackSkill(
    entryId: string,
    opts?: { readonly actor?: string | undefined; readonly reason?: string | undefined },
  ): SkillRollbackResult {
    this.loadFromDb();
    const entry = this.ledger.getEntry(entryId);
    if (!entry) {
      throw new Error(`Unknown skill ledger entry: ${entryId}`);
    }
    const project = this.projectsOfEntries()(entry);
    const there = this.find(entry.skillId, project);
    if (project || (there && there.sourceTier !== 'db' && hasItsFile(there))) {
      throw new SkillNotRewritableError(
        `Skill "${entry.skillId}" is ${there ? `the file ${there.path}` : 'a file'}. GoodVibes doesn't change it back; do that in the file.`,
      );
    }
    const current = there?.sourceTier === 'db' ? there : undefined;

    if (entry.prevSha256 === null) {
      if (!current) throw noSuchSkill(entry.skillId);
      this.deleteForUser(entry.skillId, '');
      return { rolledBackEntryId: entry.entryId, skill: null, restoredSha256: null };
    }

    const priorContent = this.ledger.getBlob(entry.prevSha256);
    if (priorContent === null) throw new Error(`The text that skill "${entry.skillId}" had before this change isn't stored any more.`);
    const restoredFm = parseSkillFrontmatter(priorContent);
    const name = restoredFm.name ?? current?.name ?? entry.skillId;
    // The text of a plugin's skill is stored without the head of its file
    const isFromPlugin = current !== undefined && this.broughtAlong.has(current.id);
    const { triggers, tags, requiresEnv, requiresCommands } = isFromPlugin ? current : restoredFm;

    const currentContent = current?.inlineContent ?? null;
    const actor = opts?.actor?.trim() || 'admin';
    const reason = opts?.reason?.trim();

    // Write pre-rollback safety record BEFORE mutating skill state
    const preRollbackEntry = this.ledger.record({
      skillId: entry.skillId,
      action: 'pre-rollback',
      prevContent: currentContent,
      nextContent: currentContent,
      sourceTier: 'db',
      sourcePath: current?.path ?? `db://mod_skills/${entry.skillId}`,
      actor,
      reason: reason ? `Pre-rollback safety snapshot: ${reason}` : `Pre-rollback safety snapshot before reverting ${entry.entryId}`,
      rollbackOfEntryId: entry.entryId,
    });

    const skill: DiscoveredSkill = {
      id: entry.skillId,
      name,
      description: restoredFm.description ?? current?.description ?? `Skill ${name}`,
      path: `db://mod_skills/${entry.skillId}`,
      rootDir: '',
      inlineContent: priorContent,
      enabled: current?.enabled ?? true,
      reviewState: 'draft',
      triggers,
      tags,
      requiresEnv,
      requiresCommands,
      sourceTier: 'db',
    };
    this.saveKept(skill, priorContent);
    this.keepChoice(skill, { earlierBody: priorContent });

    const rollbackEntry = this.ledger.record({
      skillId: entry.skillId,
      action: 'rollback',
      prevContent: currentContent,
      nextContent: priorContent,
      sourceTier: 'db',
      sourcePath: `db://mod_skills/${entry.skillId}`,
      actor,
      ...(reason ? { reason } : {}),
      rollbackOfEntryId: entry.entryId,
    });
    this.onListChanged?.();

    return {
      rolledBackEntryId: entry.entryId,
      preRollbackEntry,
      rollbackEntry,
      skill: this.stripInlineContent(skill),
      restoredSha256: entry.prevSha256,
    };
  }

  /** Whether commands have here what a skill says it needs. For one that isn't used, nothing is looked for. */
  checkReadiness(id: string, project?: string, env?: Readonly<Record<string, string | undefined>>): SkillReadinessReport {
    this.loadFromDb();
    const skill = this.find(id, project);
    if (!skill) throw noSuchSkill(id);
    if (!skill.enabled || skill.reviewState !== 'approved') {
      return { id: skill.id, ready: false, missingEnv: [], missingCommands: [], withheldEnv: [], blockedReason: 'unapproved_or_disabled' };
    }
    const missing = this.missingFor(skill, env);
    return { id: skill.id, ready: needsProblem(missing) === undefined, ...missing };
  }

  /** What a skill needs and doesn't have here, in sentences. Undefined when it has everything or isn't used. */
  needsProblemOf(skill: DiscoveredSkill): string | undefined {
    return skill.enabled && skill.reviewState === 'approved' ? needsProblem(this.missingFor(skill)) : undefined;
  }

  private missingFor(skill: DiscoveredSkill, env?: Readonly<Record<string, string | undefined>>): MissingNeeds {
    if (skill.requiresEnv.length === 0 && skill.requiresCommands.length === 0) return { missingEnv: [], missingCommands: [], withheldEnv: [] };
    let folder: string | undefined;
    try {
      folder = this.folderOf(skill);
    } catch {
      // Reading the skill says what is wrong with its folder
    }
    return missingNeeds(skill, folder, env);
  }

  recordBundle(input: { readonly id?: string | undefined; readonly name: string; readonly sha256: string; readonly sourceUrl?: string | undefined }): SkillBundleRecord {
    const name = input.name.trim();
    const sourceUrl = input.sourceUrl !== undefined ? checkBundleSourceUrl(input.sourceUrl) : undefined;
    const id = input.id?.trim() || `sbun_${skillIdOf(name) || 'bundle'}`;
    const installedAt = Date.now();
    this.db?.query(
      'INSERT OR REPLACE INTO mod_skill_bundles (id, name, sha256, source_url, installed_at) VALUES (?, ?, ?, ?, ?)',
    ).run(id, name, input.sha256.trim().toLowerCase(), sourceUrl ?? null, installedAt);
    return {
      id,
      name,
      sha256: input.sha256.trim().toLowerCase(),
      ...(sourceUrl ? { sourceUrl } : {}),
      installedAt,
    };
  }

  listBundles(): SkillBundleRecord[] {
    if (!this.db) return [];
    return this.db.query<
      { id: string; name: string; sha256: string; source_url: string | null; installed_at: number },
      []
    >('SELECT * FROM mod_skill_bundles ORDER BY installed_at DESC').all().map((r) => ({
      id: r.id,
      name: r.name,
      sha256: r.sha256,
      ...(r.source_url ? { sourceUrl: r.source_url } : {}),
      installedAt: r.installed_at,
    }));
  }

  private stripInlineContent(skill: DiscoveredSkill): DiscoveredSkill {
    if (skill.inlineContent === undefined) return skill;
    const { inlineContent: _omitted, ...rest } = skill;
    return rest;
  }

  /**
   * The skills whose file is there. With a project (an empty one for none), the project's own and those for every
   * project; of those a session can use (`onlyEnabled`) its own takes the place of a general one with the same id.
   */
  list(options?: { readonly onlyEnabled?: boolean | undefined; readonly project?: string | undefined }): DiscoveredSkill[] {
    this.loadFromDb();
    const { onlyEnabled, project } = options ?? {};
    const listed = [...this.skills.values()].filter((skill) =>
      (project === undefined || !skill.project || skill.project === project)
      && (!onlyEnabled || (skill.enabled && skill.reviewState === 'approved'))
      && hasItsFile(skill));
    if (!onlyEnabled || !project) return listed.map((s) => this.stripInlineContent(s));
    const own = new Set(listed.filter((skill) => skill.project).map((skill) => skill.id));
    return listed.filter((skill) => skill.project || !own.has(skill.id)).map((s) => this.stripInlineContent(s));
  }

  read(
    id: string,
    options?: { readonly allowUnapproved?: boolean | undefined; readonly project?: string | undefined },
  ): { skill: DiscoveredSkill; content: string } {
    this.loadFromDb();
    const project = options?.project;
    const offered = project && !options?.allowUnapproved
      ? this.list({ onlyEnabled: true, project }).find((s) => s.id === id)
      : undefined;
    const skill = this.find(id, offered ? offered.project ?? '' : project);
    if (!skill) throw noSuchSkill(id);
    if (!hasItsFile(skill)) throw new Error(`The file of skill "${id}" is gone: ${skill.path}`);
    // Enforce governance on read so disabled, draft, or rejected skills cannot be bypassed by ID
    if (!options?.allowUnapproved && (!skill.enabled || skill.reviewState !== 'approved')) {
      throw new Error(
        `Skill "${id}" is ${!skill.enabled ? 'disabled' : `not approved${skill.reviewState === 'rejected' ? '; it was rejected' : ''}`}. That is changed in the library, under Skills.`,
      );
    }
    if (skill.inlineContent !== undefined && !skill.rootDir) {
      return { skill: this.stripInlineContent(skill), content: skill.inlineContent };
    }
    let content: string;
    try {
      content = readRegularFileNoFollowBounded(this.resolveConfinedSkillPath(skill.rootDir, skill.path, skill.sourceTier), LONGEST_SKILL_BYTES);
    } catch (err) {
      throw new Error(`Skill "${id}" can't be used now. Its file is ${skill.path}. ${whyLeftOut(err)}`);
    }
    const key = skillKey(id, skill.project);
    const before = this.diskBodies.get(key);
    if (before !== content) {
      this.diskBodies.set(key, content);
      this.db?.query('UPDATE mod_skills SET body = ?, updated_at = ? WHERE project = ? AND id = ?')
        .run(content, Date.now(), skill.project ?? '', id);
      this.noteFile(skill, before, content);
      this.onListChanged?.();
    }
    return { skill: this.stripInlineContent(skill), content };
  }

  /** The real path of the folder that a skill has for itself, with its files. A `SKILL.md` right in the skills folder has the other skills beside it. */
  folderOf(skill: DiscoveredSkill): string | undefined {
    if (skill.sourceTier === 'db') {
      const folder = this.pluginFolders.get(skill.id);
      return folder !== undefined && existsSync(folder) ? realPath(folder) : undefined;
    }
    const folder = dirname(skill.path);
    if (basename(skill.path) !== 'SKILL.md' || folder === normalizeSkillDirPath(skill.rootDir)) return undefined;
    return this.resolveConfinedSkillPath(skill.rootDir, folder, skill.sourceTier);
  }

  clear(): void {
    this.skills.clear();
    this.diskBodies.clear();
    this.leftOut.clear();
    this.pluginFolders.clear();
  }
}

/** The folder of a project; empty for the skills of every project. */
const SkillProjectSchema = z.string().max(4096).optional();

export function createSkillsModule(
  registryOrDb?: SkillRegistry | Database,
  options?: {
    readonly db?: Database | undefined;
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
    readonly isSessionExposed?: ((sessionId: string) => boolean) | undefined;
    readonly isSessionTainted?: ((sessionId: string) => boolean) | undefined;
    readonly textOfReply?: ((sessionId: string, turnId: string) => string) | undefined;
    readonly lacksFullRights?: (() => boolean) | undefined;
    readonly projectRoot?: string | undefined;
    readonly projectRoots?: readonly string[] | undefined;
    readonly getProjectRoots?: (() => readonly string[]) | undefined;
    readonly dataDir?: string | undefined;
    readonly maxReadBytes?: number | undefined;
    readonly isWorkspaceTrusted?: ((rootPath: string) => boolean) | undefined;
    /** The folder of the project a session belongs to. */
    readonly projectOf?: ((sessionId: string) => string | undefined) | undefined;
    /** The project folder meant with a folder the user works in, such as a worktree. */
    readonly projectFor?: ((folder: string) => string) | undefined;
    readonly onProposalsChanged?: (() => void) | undefined;
    /** Puts a copy of a skill's folder where the commands of a session find it. */
    readonly folderForCommands?: ((sessionId: string, skillId: string, folder: string, signal?: AbortSignal) => Promise<CopiedFolder>) | undefined;
  },
): GoodVibesModule {
  let registry: SkillRegistry | undefined = registryOrDb instanceof SkillRegistry ? registryOrDb : undefined;
  let disposeCurator: (() => void) | undefined;
  const db = registryOrDb && !(registryOrDb instanceof SkillRegistry) ? registryOrDb : undefined;
  const effectiveDb = db ?? registry?.database ?? options?.db;
  const defaultMaxReadBytes = Math.max(
    1,
    Math.min(Math.floor(options?.maxReadBytes ?? DEFAULT_SKILL_READ_MAX_BYTES), MAX_SKILL_READ_CAP_BYTES),
  );
  const getRegistry = (): SkillRegistry => {
    registry ??= new SkillRegistry(effectiveDb, options);
    return registry;
  };
  /** What a session gets: the skills of its project, or only those for every project when it has none. */
  const projectOf = (sessionId: string | undefined): string | undefined =>
    options?.projectOf ? options.projectOf(sessionId ?? '') ?? '' : undefined;
  const projectFor = (folder: string | undefined): string | undefined =>
    folder ? options?.projectFor?.(folder) ?? folder : folder;
  return defineModule({
    manifest: {
      id: 'mod-skills',
      name: 'Skills Library',
      version: '4.7.1',
      kind: 'tool-pack',
      description: 'Progressive-disclosure SKILL.md library with multi-root auto-discovery, trigger matching, cache-safe index deltas, secret-literal guard, readiness probes, governance, rollback ledger, and bundles',
      capabilities: [
        'skills.discover', 'skills.discoverRoots', 'skills.list', 'skills.read', 'skills.upsert',
        'skills.governance', 'skills.readiness', 'skills.delete',
        'skills.availableIndex', 'skills.matchTriggers',
        'skills.ledger', 'skills.rollback',
        'skills.bundles.record', 'skills.bundles.list',
        'skills.proposals.list', 'skills.promoteProposal', 'skills.rejectProposal',
      ],
    },
    setup(ctx) {
      ctx.getStorageNamespace?.()?.registerOwnedTables(MOD_SKILLS_OWNED_TABLES);
      const reg = getRegistry();
      reg.onListChanged = () => ctx.listChanged?.('skills');
      reg.registerTrustedUserDataDir(options?.dataDir);
      const emitCatalog = (action: string): void => { publishSkillsCatalogEvent(ctx, action, reg.list({ onlyEnabled: true }).length); };
      disposeCurator?.();
      disposeCurator = wireSkillAutoCurator(ctx, {
        db: effectiveDb,
        getRegistry: () => reg,
        onCatalogMutated: emitCatalog,
        options: {
          isNonOwnerSession: options?.isNonOwnerSession,
          isSessionExposed: options?.isSessionExposed,
          isSessionTainted: options?.isSessionTainted,
          textOfReply: options?.textOfReply,
          lacksFullRights: options?.lacksFullRights,
          onChanged: options?.onProposalsChanged,
        },
      }).dispose;
      ctx.registerRpc({
        method: 'skills.discover',
        riskClass: 'admin',
        description: 'Auto-discover skills across standard roots (.goodvibes/skills, .agents/skills, <dataDir>/skills, extraRoots) or scan an explicit custom rootDir',
        inputSchema: z.object({
          rootDir: z.string().min(1).optional(),
          projectRoot: z.string().min(1).optional(),
          projectRoots: z.array(z.string().min(1)).optional(),
          dataDir: z.string().min(1).optional(),
          extraRoots: z.array(z.string().min(1)).optional(),
        }).optional(),
        handler: async (p) => {
          const hasExplicitAutoOpts = Boolean(
            p?.projectRoot
            || (p?.projectRoots && p.projectRoots.length > 0)
            || p?.dataDir
            || (p?.extraRoots && p.extraRoots.length > 0),
          );
          if (p?.rootDir && !hasExplicitAutoOpts) {
            const skills = reg.discoverInRoot(p.rootDir); emitCatalog('discover'); return { skills };
          }
          const hasLiveProjectRoots = typeof options?.getProjectRoots === 'function';
          const projectRoot = projectFor(p?.projectRoot) ?? (p?.projectRoots || hasLiveProjectRoots ? undefined : options?.projectRoot);
          const projectRoots = p?.projectRoots ?? (p?.projectRoot ? undefined : (hasLiveProjectRoots ? options.getProjectRoots!() : options?.projectRoots));
          const dataDir = p?.dataDir ?? options?.dataDir;
          const extraRoots = p?.extraRoots;
          const roots = discoverRoots({ projectRoot, projectRoots, dataDir, extraRoots });
          const explicitResolved = p?.rootDir ? resolve(p.rootDir) : undefined;
          const skills = explicitResolved
            ? reg.discoverInRoots([{ dir: explicitResolved, tier: 'workspace' }, ...roots.filter((r) => r.dir !== explicitResolved)])
            : reg.discoverInRoots(roots);
          emitCatalog('discover');
          return { skills };
        },
      });
      ctx.registerRpc({
        method: 'skills.discoverRoots',
        riskClass: 'admin',
        description: 'Discover skills across ordered precedence roots (workspace > user > builtin)',
        inputSchema: z.object({
          roots: z.array(z.object({
            dir: z.string().min(1),
            tier: z.enum(['workspace', 'user', 'builtin']),
          })).min(1),
        }),
        handler: async (p) => { const skills = reg.discoverInRoots(p.roots); emitCatalog('discoverRoots'); return { skills }; },
      });
      ctx.registerRpc({
        method: 'skills.list',
        riskClass: 'admin',
        description: 'List the skills, and what lies in the folders for skills and is left out, with the reason',
        inputSchema: z.object({
          onlyEnabled: z.boolean().optional(),
          project: SkillProjectSchema.describe('Only the skills of the project in this folder and those for every project'),
        }).optional(),
        handler: async (p) => ({
          skills: reg.list({ onlyEnabled: p?.onlyEnabled, project: projectFor(p?.project) }).map((skill) => {
            const problem = [triggerProblem(skill), reg.needsProblemOf(skill)].filter(Boolean).join(' ');
            return problem ? { ...skill, problem } : skill;
          }),
          leftOut: reg.listLeftOut(projectFor(p?.project)),
        }),
      });
      ctx.registerRpc({
        method: 'skills.availableIndex',
        riskClass: 'admin',
        description: 'Render the concise Tier-1 <available_skills> progressive-disclosure index for active skills',
        inputSchema: z.object({
          maxChars: z.number().int().min(64).max(65_536).optional(),
          maxDescriptionChars: z.number().int().min(16).max(512).optional(),
          maxTriggerHints: z.number().int().min(0).max(32).optional(),
          project: SkillProjectSchema,
        }).optional(),
        handler: async (p) => {
          const active = reg.list({ onlyEnabled: true, project: projectFor(p?.project) });
          return {
            index: buildAvailableSkillsIndex(active, p),
            count: active.length,
          };
        },
      });
      ctx.registerRpc({
        method: 'skills.matchTriggers',
        riskClass: 'admin',
        description: 'Match a prompt against the triggers of enabled and approved skills. With maxMatches, leftOut names the others',
        inputSchema: z.object({
          prompt: z.string(),
          maxMatches: z.number().int().min(1).optional(),
          project: SkillProjectSchema,
        }),
        handler: async (p) => {
          const matches = await reg.matchTriggers(p.prompt, { project: projectFor(p.project) });
          const { maxMatches: most = matches.length } = p;
          return {
            matches: matches.slice(0, most),
            ...(matches.length > most ? { leftOut: matches.slice(most).map(({ skill: { id, name } }) => ({ id, name })) } : {}),
          };
        },
      });
      ctx.registerRpc({
        method: 'skills.read',
        riskClass: 'admin',
        description: 'Read a skill instruction file',
        inputSchema: z.object({
          id: z.string().min(1),
          project: SkillProjectSchema,
          maxReadBytes: z.number().int().min(1).max(MAX_SKILL_READ_CAP_BYTES).optional(),
          allowUnapproved: z.boolean().optional(),
        }),
        handler: async (p) => {
          const res = reg.read(p.id, { allowUnapproved: p.allowUnapproved, project: projectFor(p.project) });
          if (p.maxReadBytes !== undefined) {
            const capped = truncateSkillContentUtf8(res.content, p.maxReadBytes);
            return {
              skill: res.skill,
              content: capped.content,
              truncated: capped.truncated,
              totalBytes: capped.totalBytes,
            };
          }
          return res;
        },
      });
      ctx.registerRpc({
        method: 'skills.upsert',
        riskClass: 'admin',
        description: 'Create or update a DB-backed skill (defaults to approved review state)',
        inputSchema: z.object({
          name: z.string().trim().min(1),
          description: z.string().optional(),
          body: z.string().min(1),
          enabled: z.boolean().optional(),
          reviewState: z.enum(['draft', 'approved', 'rejected']).optional(),
        }),
        handler: async (p) => { const res = reg.upsertSkill({ ...p, reviewState: p.reviewState ?? 'approved' }); emitCatalog('upsert'); return res; },
      });
      ctx.registerRpc({
        method: 'skills.governance',
        riskClass: 'admin',
        description: 'Update skill enabled flag or review state',
        inputSchema: z.object({
          id: z.string().min(1),
          project: SkillProjectSchema,
          enabled: z.boolean().optional(),
          reviewState: z.enum(['draft', 'approved', 'rejected']).optional(),
        }),
        handler: async (p) => { const res = reg.setGovernance(p.id, { enabled: p.enabled, reviewState: p.reviewState }, projectFor(p.project)); emitCatalog('governance'); return res; },
      });
      ctx.registerRpc({
        method: 'skills.readiness',
        riskClass: 'admin',
        description: 'Check whether a skill required environment variables and host commands are satisfied',
        inputSchema: z.object({ id: z.string().min(1), project: SkillProjectSchema }),
        handler: async (p) => reg.checkReadiness(p.id, projectFor(p.project)),
      });
      ctx.registerRpc({
        method: 'skills.delete',
        riskClass: 'admin',
        description: 'Delete a DB-backed skill, or one whose file is gone, by ID, with its history',
        inputSchema: z.object({ id: z.string().min(1), project: SkillProjectSchema }),
        handler: async (p) => { const deleted = reg.deleteForUser(p.id, projectFor(p.project)); if (deleted) emitCatalog('delete'); return { deleted }; },
      });
      ctx.registerRpc({
        method: 'skills.ledger',
        riskClass: 'admin',
        description: 'List content-addressed skill audit & rollback ledger entries',
        inputSchema: z.object({
          skillId: z.string().min(1).optional(),
          project: SkillProjectSchema,
          limit: z.number().int().min(1).max(1000).optional(),
          offset: z.number().int().min(0).optional(),
          format: z.enum(['json', 'jsonl']).optional(),
        }).optional(),
        handler: async (p) => {
          const page = reg.ledgerPage({ skillId: p?.skillId, project: projectFor(p?.project), limit: p?.limit, offset: p?.offset });
          return p?.format === 'jsonl' ? { ...page, jsonl: reg.ledger.exportJsonl({ skillId: p.skillId }) } : page;
        },
      });
      ctx.registerRpc({
        method: 'skills.rollback',
        riskClass: 'admin',
        description: 'Gives a skill kept in GoodVibes the text from before a change, as a draft, or deletes it when it wasn\'t there before',
        inputSchema: z.object({
          entryId: z.string().min(1),
          actor: z.string().min(1).optional(),
          reason: z.string().max(500).optional(),
        }),
        handler: async (p) => { const res = reg.rollbackSkill(p.entryId, { actor: p.actor, reason: p.reason }); emitCatalog(res.skill ? 'rollback' : 'delete'); return res; },
      });
      ctx.registerRpc({
        method: 'skills.bundles.record',
        riskClass: 'admin',
        description: 'Record an installed skill bundle digest in the bundles ledger',
        inputSchema: z.object({
          id: z.string().min(1).optional(),
          name: z.string().min(1),
          sha256: z.string().min(1),
          sourceUrl: z.string().url().optional(),
        }),
        handler: async (p) => reg.recordBundle(p),
      });
      ctx.registerRpc({
        method: 'skills.bundles.list',
        riskClass: 'admin',
        description: 'List installed skill bundles',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ bundles: reg.listBundles() }),
      });
      ctx.registerTool?.({
        name: 'skills_list',
        description: 'List available SKILL.md instruction packages.',
        riskClass: 'read',
        inputSchema: z.object({}),
        activityLabel: () => 'Listing available skills',
        execute: async (_i, toolCtx) => {
          if (options?.isNonOwnerSession?.(toolCtx?.sessionId ?? '')) {
            return { output: ledFromChannel('your skills'), isError: true };
          }
          const skills = reg.list({ onlyEnabled: true, project: projectOf(toolCtx?.sessionId) });
          return { output: skills.map((s) => `- ${s.id}: ${s.description}`).join('\n') || '(no skills)', detail: `${skills.length} skills` };
        },
      });
      ctx.registerTool?.({
        name: 'skills_read',
        description: 'Read the instructions of a skill by ID, or with `file` one of the files that belong to it. A long text comes in parts (32 KiB by default, up to 128 KiB each), and `from` reads on.',
        riskClass: 'read',
        inputSchema: z.object({
          id: z.string().min(1),
          file: z.string().min(1).optional().describe('Path in the folder of the skill, such as "references/guide.md"'),
          from: z.number().int().min(0).optional().describe('The byte to read on from, as the part before said it'),
          maxReadBytes: z.number().int().min(1).max(MAX_SKILL_READ_CAP_BYTES).optional(),
        }),
        activityLabel: (i) => {
          const { id = '', file } = i as { readonly id?: string; readonly file?: string };
          return skillLabel(id, file);
        },
        execute: async (i, toolCtx) => {
          const sessionId = toolCtx?.sessionId ?? '';
          if (options?.isNonOwnerSession?.(sessionId)) {
            return { output: ledFromChannel('your skills'), isError: true };
          }
          const { id, file, from = 0, maxReadBytes } = i as {
            readonly id: string; readonly file?: string | undefined; readonly from?: number | undefined; readonly maxReadBytes?: number | undefined;
          };
          const { skill, content } = reg.read(id, { project: projectOf(toolCtx?.sessionId) });
          const maxBytes = maxReadBytes !== undefined
            ? Math.max(1, Math.min(Math.floor(maxReadBytes), MAX_SKILL_READ_CAP_BYTES))
            : defaultMaxReadBytes;
          const path = reg.folderOf(skill);
          const folder = path === undefined ? undefined : {
            path,
            signal: toolCtx?.signal,
            forCommands: async () => (sessionId ? options?.folderForCommands?.(sessionId, skill.id, path, toolCtx?.signal) : undefined),
          };
          if (file !== undefined) return readSkillFile(skill.name, file, folder, { from, maxBytes });
          const answer = await readSkillText(skill.name, content, folder, { from, maxBytes });
          const problem = from === 0 ? reg.needsProblemOf(skill) : undefined;
          return problem === undefined ? answer : { ...answer, output: `${answer.output}\n\n[${problem}]` };
        },
      });
    },
    dispose() {
      disposeCurator?.();
      disposeCurator = undefined;
      registry?.clear();
      if (!(registryOrDb instanceof SkillRegistry)) {
        registry = undefined;
      }
    },
  });
}
