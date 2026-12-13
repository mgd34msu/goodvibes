import type { Database } from 'bun:sqlite';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { classifyCredentialScope } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import { assertWithinWorkspace } from '@goodvibes/sandbox';

export class SkillNotRewritableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkillNotRewritableError';
  }
}

export type SkillReviewState = 'draft' | 'approved' | 'rejected';

export interface DiscoveredSkill {
  readonly id: string;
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

export interface SkillReadinessReport {
  readonly id: string;
  readonly ready: boolean;
  readonly missingEnv: readonly string[];
  readonly missingCommands: readonly string[];
  readonly blockedReason?: string | undefined;
}

export interface SkillBundleRecord {
  readonly id: string;
  readonly name: string;
  readonly sha256: string;
  readonly sourceUrl?: string | undefined;
  readonly installedAt: number;
}

const MAX_SKILL_BYTES = 512 * 1024;

function stripMatchedQuotes(val: string): string {
  if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
    return val.slice(1, -1);
  }
  return val;
}

/**
 * Two-tier lightweight YAML frontmatter parser supporting scalars, flow lists (`[a, b]`),
 * and multi-line `- item` YAML lists for progressive disclosure.
 */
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

  let name: string | undefined;
  let description: string | undefined;
  const lists: Record<string, string[]> = {
    triggers: [],
    tags: [],
    requires_env: [],
    requires_commands: [],
  };
  let activeListKey: string | null = null;

  const normalizeKey = (k: string): string => {
    const lower = k.toLowerCase().replace(/-/g, '_');
    if (lower === 'requiresenv') return 'requires_env';
    if (lower === 'requirescommands') return 'requires_commands';
    return lower;
  };

  for (const rawLine of m[1]!.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    const listItem = /^\s*-\s+(.+)$/.exec(line);
    if (listItem && activeListKey && lists[activeListKey]) {
      const val = stripMatchedQuotes(listItem[1]!.trim());
      if (val) lists[activeListKey]!.push(val);
      continue;
    }
    activeListKey = null;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = normalizeKey(line.slice(0, colon).trim());
    const rawVal = line.slice(colon + 1).trim();

    if (key in lists) {
      if (!rawVal) {
        activeListKey = key;
      } else if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
        const inner = rawVal.slice(1, -1);
        for (const item of inner.split(',')) {
          const clean = stripMatchedQuotes(item.trim());
          if (clean) lists[key]!.push(clean);
        }
      } else {
        lists[key]!.push(stripMatchedQuotes(rawVal));
      }
      continue;
    }

    if (!rawVal || rawVal === '|' || rawVal === '>' || rawVal === '|-' || rawVal === '>-') continue;
    const v = stripMatchedQuotes(rawVal);
    if (key === 'name' && v) name = v;
    if (key === 'description' && v) description = v;
  }

  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    triggers: lists['triggers']!,
    tags: lists['tags']!,
    requiresEnv: lists['requires_env']!,
    requiresCommands: lists['requires_commands']!,
  };
}

function assertNoSecretLiteralsInSkill(body: string, extraSecrets?: readonly string[]): void {
  if (redactLocalText(body, extraSecrets) !== body) {
    throw new Error('Refused saving or reading skill containing raw credential or secret literals (use requiresEnv instead).');
  }
}

const SAFE_SKILL_COMMAND_RE = /^[a-zA-Z0-9._-]+$/;

const SKILL_SECRET_ENV_KEY_RE =
  /(?:^|_)(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASS|CREDENTIAL|CREDS|AUTH|COOKIE|SESSION|PRIVATE|CERT|PEM|DSN|WEBHOOK|APIKEY)(?:$|_)/i;

const BLOCKED_SKILL_ENV_KEYS = new Set([
  'DATABASE_URL',
  'REDIS_URL',
  'MONGO_URI',
  'MONGODB_URI',
  'CONNECTION_STRING',
  'POSTGRES_URL',
  'MYSQL_URL',
]);

/**
 * Strict allowlist for `skills.readiness` secret/env checks (P1-2 #2 & R36 P2-3):
 * Prevents probing existence of internal encrypted vault keys (`payments.card.*`, `email.account.*`,
 * `calendar.account.*`, `mcp.*`, `GOODVIBES_*`, `OTEL_*`), secret-patterned env/vault keys
 * (`STRIPE_SECRET_KEY`, `DATABASE_URL`, `NPM_TOKEN`, `JWT_SECRET`, `CUSTOM_API_KEY`, etc.),
 * and ALL `daemon-needed` credentials registered in `@goodvibes/policy`.
 */
export function isAllowedSkillEnvKey(rawKey: string): boolean {
  const trimmed = rawKey.trim();
  if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(trimmed)) return false;
  if (trimmed.startsWith('GOODVIBES_') || trimmed.startsWith('OTEL_')) return false;
  if (BLOCKED_SKILL_ENV_KEYS.has(trimmed) || SKILL_SECRET_ENV_KEY_RE.test(trimmed)) return false;
  if (
    classifyCredentialScope(trimmed)?.scope === 'daemon-needed'
    || classifyCredentialScope(trimmed.toLowerCase())?.scope === 'daemon-needed'
  ) {
    return false;
  }
  return true;
}

function sanitizeBundleSourceUrl(rawUrl: string, extra?: readonly string[]): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Refused skill bundle sourceUrl: invalid URL.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Refused skill bundle sourceUrl: unsupported URL scheme "${parsed.protocol}" (only http: and https: are allowed).`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Refused skill bundle sourceUrl: embedded URL credentials are not allowed.');
  }
  const safeBase = redactLocalText(`${parsed.origin}${parsed.pathname}`, extra);
  const rawSearch = parsed.search;
  if (rawSearch.length > 1) {
    const maskedParts = rawSearch.slice(1).split('&').map((part) => {
      const eqIdx = part.indexOf('=');
      if (eqIdx === -1) return 'REDACTED';
      const key = part.slice(0, eqIdx);
      const safeKey = key ? redactLocalText(key, extra) : '';
      return safeKey ? `${safeKey}=REDACTED` : 'REDACTED';
    });
    return `${safeBase}?${maskedParts.join('&')}`;
  }
  return safeBase;
}

function sanitizeSkillId(raw: string, fallback: string): string {
  const clean = raw.trim().replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^-+|-+$/g, '');
  return clean.length > 0 ? clean : fallback;
}

export class SkillRegistry {
  private readonly skills = new Map<string, DiscoveredSkill>();
  private readonly diskBodies = new Map<string, string>();
  private readonly db?: Database | undefined;
  private readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  private readonly getExtraSecrets?: (() => readonly string[]) | undefined;

  constructor(
    db?: Database,
    options?: {
      readonly secretResolver?: ((key: string) => string | undefined) | undefined;
      readonly getExtraSecrets?: (() => readonly string[]) | undefined;
    },
  ) {
    this.db = db;
    this.secretResolver = options?.secretResolver;
    this.getExtraSecrets = options?.getExtraSecrets;
    if (db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS mod_skills (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT NOT NULL,
          body TEXT NOT NULL,
          source_path TEXT,
          root_dir TEXT,
          source_tier TEXT,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS mod_skill_bundles (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          sha256 TEXT NOT NULL,
          source_url TEXT,
          installed_at INTEGER NOT NULL
        );
      `);
      this.migrateLegacyUniqueNameConstraint();
      this.ensureAdditiveColumns();
      this.loadFromDb();
    }
  }

  /** Migrate legacy databases that had `name TEXT NOT NULL UNIQUE` so different IDs with the same display name never crash. */
  private migrateLegacyUniqueNameConstraint(): void {
    if (!this.db) return;
    const tbl = this.db.query<{ sql: string | null }, []>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'mod_skills'",
    ).get();
    if (!tbl?.sql || !/\bname\s+TEXT\s+NOT\s+NULL\s+UNIQUE\b/i.test(tbl.sql)) return;
    this.ensureAdditiveColumns();
    this.db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE mod_skills_v2 (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        body TEXT NOT NULL,
        source_path TEXT,
        root_dir TEXT,
        source_tier TEXT,
        updated_at INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        review_state TEXT NOT NULL DEFAULT 'approved',
        triggers_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        requires_env_json TEXT NOT NULL DEFAULT '[]',
        requires_cmds_json TEXT NOT NULL DEFAULT '[]'
      );
      INSERT INTO mod_skills_v2
        (id, name, description, body, source_path, root_dir, source_tier, updated_at, enabled, review_state, triggers_json, tags_json, requires_env_json, requires_cmds_json)
      SELECT id, name, description, body, source_path, root_dir, source_tier, updated_at, enabled, review_state, triggers_json, tags_json, requires_env_json, requires_cmds_json
      FROM mod_skills;
      DROP TABLE mod_skills;
      ALTER TABLE mod_skills_v2 RENAME TO mod_skills;
      COMMIT;
    `);
  }

  private ensureAdditiveColumns(): void {
    if (!this.db) return;
    const cols = new Set(this.db.query<{ name: string }, []>('PRAGMA table_info(mod_skills)').all().map((c) => c.name));
    if (!cols.has('root_dir')) this.db.exec('ALTER TABLE mod_skills ADD COLUMN root_dir TEXT');
    if (!cols.has('source_tier')) this.db.exec('ALTER TABLE mod_skills ADD COLUMN source_tier TEXT');
    if (!cols.has('enabled')) this.db.exec('ALTER TABLE mod_skills ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1');
    if (!cols.has('review_state')) this.db.exec("ALTER TABLE mod_skills ADD COLUMN review_state TEXT NOT NULL DEFAULT 'approved'");
    if (!cols.has('triggers_json')) this.db.exec("ALTER TABLE mod_skills ADD COLUMN triggers_json TEXT NOT NULL DEFAULT '[]'");
    if (!cols.has('tags_json')) this.db.exec("ALTER TABLE mod_skills ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'");
    if (!cols.has('requires_env_json')) this.db.exec("ALTER TABLE mod_skills ADD COLUMN requires_env_json TEXT NOT NULL DEFAULT '[]'");
    if (!cols.has('requires_cmds_json')) this.db.exec("ALTER TABLE mod_skills ADD COLUMN requires_cmds_json TEXT NOT NULL DEFAULT '[]'");
  }

  private loadFromDb(): void {
    if (!this.db) return;
    const rows = this.db.query<
      {
        id: string; name: string; description: string; body: string; source_path: string | null;
        root_dir: string | null; source_tier: string | null;
        enabled: number | null; review_state: string | null; triggers_json: string | null;
        tags_json: string | null; requires_env_json: string | null; requires_cmds_json: string | null;
      },
      []
    >('SELECT * FROM mod_skills ORDER BY name ASC').all();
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
      const isDiskBacked = Boolean(r.root_dir && r.source_path && !r.source_path.startsWith('db://'));
      if (isDiskBacked && !this.diskBodies.has(r.id)) {
        this.diskBodies.set(r.id, r.body);
      }
      if (this.skills.has(r.id)) continue;
      const tier = (r.source_tier as DiscoveredSkill['sourceTier'] | null) ?? (isDiskBacked ? 'workspace' : 'db');
      this.skills.set(r.id, {
        id: r.id,
        name: r.name,
        description: r.description,
        path: r.source_path ?? `db://mod_skills/${r.id}`,
        rootDir: isDiskBacked ? r.root_dir! : '',
        ...(isDiskBacked ? {} : { inlineContent: r.body }),
        enabled: r.enabled !== 0,
        reviewState: (r.review_state as SkillReviewState | null) ?? 'approved',
        triggers: parseArr(r.triggers_json),
        tags: parseArr(r.tags_json),
        requiresEnv: parseArr(r.requires_env_json),
        requiresCommands: parseArr(r.requires_cmds_json),
        sourceTier: tier,
      });
      if (isDiskBacked) {
        this.diskBodies.set(r.id, r.body);
      }
    }
  }

  /**
   * Scan a root directory supporting BOTH `<name>/SKILL.md` directories AND flat `<name>.md` skill files.
   * Earlier-registered skill IDs take precedence so lower-trust roots cannot hijack higher-precedence roots.
   */
  discoverInRoot(
    rootDir: string,
    sourceTier: DiscoveredSkill['sourceTier'] = 'workspace',
    seenIds?: Set<string>,
  ): DiscoveredSkill[] {
    this.loadFromDb();
    if (!existsSync(rootDir)) return [];
    let canonicalRoot: string;
    try {
      canonicalRoot = realpathSync(resolve(rootDir));
      if (!lstatSync(canonicalRoot).isDirectory()) return [];
    } catch {
      return [];
    }
    let entries: string[];
    try {
      entries = readdirSync(canonicalRoot).sort();
    } catch {
      return [];
    }

    const found: DiscoveredSkill[] = [];
    for (const entry of entries) {
      const sub = join(canonicalRoot, entry);
      let subStat: ReturnType<typeof lstatSync>;
      try { subStat = lstatSync(sub); } catch { continue; }

      let relSkillPath: string;
      let fallbackName: string;
      if (subStat.isDirectory()) {
        relSkillPath = join(entry, 'SKILL.md');
        fallbackName = basename(sub);
      } else if (subStat.isFile() && entry.endsWith('.md') && entry.toLowerCase() !== 'readme.md') {
        relSkillPath = entry;
        fallbackName = entry.replace(/\.md$/i, '');
      } else {
        continue;
      }

      let safePath: string;
      try {
        safePath = assertWithinWorkspace(canonicalRoot, relSkillPath);
        const fileStat = lstatSync(safePath);
        if (!fileStat.isFile() || fileStat.size > MAX_SKILL_BYTES) continue;
      } catch {
        continue;
      }

      let raw: string;
      try {
        raw = readFileSync(safePath, 'utf8');
      } catch {
        continue;
      }
      // Enforce secret-literal guard on disk-discovered skills (content + filename) as well as DB upserts
      const extra = this.getExtraSecrets?.();
      if (redactLocalText(raw, extra) !== raw || redactLocalText(fallbackName, extra) !== fallbackName) continue;

      const fm = parseSkillFrontmatter(raw);
      const id = sanitizeSkillId(fm.name ?? fallbackName, fallbackName);
      // Higher-precedence roots win within a multi-root discovery pass while allowing subsequent refreshes and re-discovery after delete
      if (seenIds?.has(id)) continue;
      seenIds?.add(id);

      const existing = this.skills.get(id);
      const prevBody = this.diskBodies.get(id) ?? existing?.inlineContent;
      const sourceChanged = Boolean(existing && (existing.sourceTier !== sourceTier || existing.path !== safePath));
      const bodyChanged = existing !== undefined && (prevBody === undefined || prevBody !== raw);
      const defaultReviewState: SkillReviewState = sourceTier === 'builtin' ? 'approved' : 'draft';
      const nextReviewState: SkillReviewState = !existing
        ? defaultReviewState
        : sourceTier !== 'builtin' && (bodyChanged || sourceChanged) && existing.reviewState === 'approved'
          ? 'draft'
          : existing.reviewState;
      const skill: DiscoveredSkill = {
        id,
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
      this.skills.set(id, skill);
      this.diskBodies.set(id, raw);
      this.db?.query(
        `INSERT INTO mod_skills
         (id, name, description, body, source_path, root_dir, source_tier, updated_at, enabled, review_state, triggers_json, tags_json, requires_env_json, requires_cmds_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           body = excluded.body,
           source_path = excluded.source_path,
           root_dir = excluded.root_dir,
           source_tier = excluded.source_tier,
           updated_at = excluded.updated_at,
           review_state = CASE
             WHEN excluded.source_tier != 'builtin'
               AND (
                 excluded.body IS NOT mod_skills.body
                 OR excluded.source_path IS NOT mod_skills.source_path
                 OR excluded.source_tier IS NOT COALESCE(
                   mod_skills.source_tier,
                   CASE
                     WHEN mod_skills.root_dir IS NOT NULL
                       AND mod_skills.source_path IS NOT NULL
                       AND mod_skills.source_path NOT LIKE 'db://%'
                     THEN 'workspace'
                     ELSE 'db'
                   END
                 )
               )
               AND mod_skills.review_state = 'approved'
             THEN 'draft'
             ELSE mod_skills.review_state
           END,
           triggers_json = excluded.triggers_json,
           tags_json = excluded.tags_json,
           requires_env_json = excluded.requires_env_json,
           requires_cmds_json = excluded.requires_cmds_json`,
      ).run(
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
      found.push(skill);
    }
    return found;
  }

  /**
   * Discover across ordered precedence roots (first root wins: e.g. workspace > user > builtin).
   */
  discoverInRoots(roots: ReadonlyArray<{ readonly dir: string; readonly tier: 'workspace' | 'user' | 'builtin' }>): DiscoveredSkill[] {
    const out: DiscoveredSkill[] = [];
    const seenIds = new Set<string>();
    for (const r of roots) {
      out.push(...this.discoverInRoot(r.dir, r.tier, seenIds));
    }
    return out;
  }

  upsertSkill(input: {
    readonly name: string;
    readonly description?: string | undefined;
    readonly body: string;
    readonly reviewState?: SkillReviewState | undefined;
    readonly enabled?: boolean | undefined;
  }): DiscoveredSkill {
    this.loadFromDb();
    const extra = this.getExtraSecrets?.();
    assertNoSecretLiteralsInSkill(input.name, extra);
    if (input.description !== undefined) {
      assertNoSecretLiteralsInSkill(input.description, extra);
    }
    assertNoSecretLiteralsInSkill(input.body, extra);
    const fm = parseSkillFrontmatter(input.body);
    const id = sanitizeSkillId(fm.name ?? input.name, input.name);
    const existing = this.skills.get(id);
    if (existing) {
      if (existing.sourceTier !== 'db') {
        throw new SkillNotRewritableError(
          `Refused overwriting non-DB skill "${id}" (sourceTier="${existing.sourceTier ?? 'unknown'}") via upsert.`,
        );
      }
      if (existing.reviewState === 'approved') {
        throw new SkillNotRewritableError(
          `Refused overwriting approved skill "${id}" via upsert; demote via admin governance first.`,
        );
      }
    }
    const name = fm.name ?? input.name.trim();
    const description = fm.description ?? input.description?.trim() ?? `Skill ${name}`;
    assertNoSecretLiteralsInSkill(name, extra);
    assertNoSecretLiteralsInSkill(description, extra);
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
    this.skills.set(id, skill);
    this.db?.query(
      `INSERT INTO mod_skills
       (id, name, description, body, source_path, root_dir, source_tier, updated_at, enabled, review_state, triggers_json, tags_json, requires_env_json, requires_cmds_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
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
      id,
      name,
      description,
      input.body,
      skill.path,
      null,
      'db',
      Date.now(),
      enabled ? 1 : 0,
      reviewState,
      JSON.stringify(skill.triggers),
      JSON.stringify(skill.tags),
      JSON.stringify(skill.requiresEnv),
      JSON.stringify(skill.requiresCommands),
    );
    return this.stripInlineContent(skill);
  }

  setGovernance(id: string, patch: { readonly enabled?: boolean | undefined; readonly reviewState?: SkillReviewState | undefined }): DiscoveredSkill {
    this.loadFromDb();
    const existing = this.skills.get(id);
    if (!existing) throw new Error(`Unknown skill: ${id}`);
    const updated: DiscoveredSkill = {
      ...existing,
      enabled: patch.enabled ?? existing.enabled,
      reviewState: patch.reviewState ?? existing.reviewState,
    };
    this.skills.set(id, updated);
    this.db?.query('UPDATE mod_skills SET enabled = ?, review_state = ?, updated_at = ? WHERE id = ?')
      .run(updated.enabled ? 1 : 0, updated.reviewState, Date.now(), id);
    return this.stripInlineContent(updated);
  }

  deleteSkill(id: string): boolean {
    this.loadFromDb();
    const existing = this.skills.get(id);
    if (existing && existing.sourceTier !== 'db') {
      throw new SkillNotRewritableError(
        `Refused deleting non-DB skill "${id}" (sourceTier="${existing.sourceTier ?? 'unknown'}") via delete.`,
      );
    }
    const mem = this.skills.delete(id);
    this.diskBodies.delete(id);
    const dbDel = this.db ? this.db.query('DELETE FROM mod_skills WHERE id = ?').run(id).changes > 0 : false;
    return mem || dbDel;
  }

  checkReadiness(
    id: string,
    env: Readonly<Record<string, string | undefined>> = process.env,
    whichFn: (cmd: string) => string | null = (c) => Bun.which(c),
  ): SkillReadinessReport {
    this.loadFromDb();
    const skill = this.skills.get(id);
    if (!skill) throw new Error(`Unknown skill: ${id}`);
    if (!skill.enabled || skill.reviewState !== 'approved') {
      return {
        id: skill.id,
        ready: false,
        missingEnv: [],
        missingCommands: [],
        blockedReason: 'unapproved_or_disabled',
      };
    }
    const missingEnv = skill.requiresEnv.filter((k) => {
      if (!isAllowedSkillEnvKey(k)) return true;
      return !env[k]?.trim() && !this.secretResolver?.(k)?.trim();
    });
    const missingCommands = skill.requiresCommands.filter((c) => {
      if (!SAFE_SKILL_COMMAND_RE.test(c) || c === '.' || c === '..') return true;
      return !whichFn(c);
    });
    return {
      id: skill.id,
      ready: missingEnv.length === 0 && missingCommands.length === 0,
      missingEnv,
      missingCommands,
    };
  }

  recordBundle(input: { readonly id?: string | undefined; readonly name: string; readonly sha256: string; readonly sourceUrl?: string | undefined }): SkillBundleRecord {
    const extra = this.getExtraSecrets?.();
    const safeName = redactLocalText(input.name.trim(), extra);
    const safeSourceUrl = input.sourceUrl !== undefined ? sanitizeBundleSourceUrl(input.sourceUrl, extra) : undefined;
    const id = input.id?.trim() ? redactLocalText(input.id.trim(), extra) : `sbun_${sanitizeSkillId(safeName, 'bundle')}`;
    const installedAt = Date.now();
    this.db?.query(
      'INSERT OR REPLACE INTO mod_skill_bundles (id, name, sha256, source_url, installed_at) VALUES (?, ?, ?, ?, ?)',
    ).run(id, safeName, input.sha256.trim().toLowerCase(), safeSourceUrl ?? null, installedAt);
    return {
      id,
      name: safeName,
      sha256: input.sha256.trim().toLowerCase(),
      ...(safeSourceUrl ? { sourceUrl: safeSourceUrl } : {}),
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

  list(options?: { readonly onlyEnabled?: boolean | undefined }): DiscoveredSkill[] {
    this.loadFromDb();
    const all = [...this.skills.values()];
    const filtered = options?.onlyEnabled ? all.filter((s) => s.enabled && s.reviewState === 'approved') : all;
    return filtered.map((s) => this.stripInlineContent(s));
  }

  read(id: string, options?: { readonly allowUnapproved?: boolean | undefined }): { skill: DiscoveredSkill; content: string } {
    this.loadFromDb();
    const skill = this.skills.get(id);
    if (!skill) throw new Error(`Unknown skill: ${id}`);
    // P1-8 #1: Enforce governance on read so disabled, draft, or rejected skills cannot be bypassed by ID
    if (!options?.allowUnapproved && (!skill.enabled || skill.reviewState !== 'approved')) {
      throw new Error(
        `Refused reading skill "${id}": skill is ${!skill.enabled ? 'disabled' : `not approved (reviewState="${skill.reviewState}")`}.`,
      );
    }
    const extra = this.getExtraSecrets?.();
    assertNoSecretLiteralsInSkill(skill.name, extra);
    assertNoSecretLiteralsInSkill(skill.description, extra);
    if (skill.inlineContent !== undefined && !skill.rootDir) {
      assertNoSecretLiteralsInSkill(skill.inlineContent, extra);
      return { skill: this.stripInlineContent(skill), content: skill.inlineContent };
    }
    const safePath = assertWithinWorkspace(skill.rootDir, skill.path);
    const st = lstatSync(safePath);
    if (!st.isFile() || st.size > MAX_SKILL_BYTES) {
      throw new Error(`Skill file "${id}" is not a readable regular file within size limit`);
    }
    const content = readFileSync(safePath, 'utf8');
    // R36 P1-1: Close post-approval disk-file tampering TOCTOU for non-builtin disk-backed skills
    if (skill.sourceTier !== 'builtin' && !options?.allowUnapproved) {
      const expectedBody = this.diskBodies.get(id);
      if (expectedBody === undefined || content !== expectedBody) {
        const downgraded: DiscoveredSkill = { ...skill, reviewState: 'draft' };
        this.skills.set(id, downgraded);
        this.db?.query('UPDATE mod_skills SET review_state = ?, updated_at = ? WHERE id = ?').run('draft', Date.now(), id);
        assertNoSecretLiteralsInSkill(content, extra);
        throw new Error(
          `Refused reading skill "${id}": on-disk content changed after approval; re-discover and re-approve required.`,
        );
      }
    }
    // P1-8 #2: Re-check secret literals on live disk read to close post-discovery TOCTOU bypass
    assertNoSecretLiteralsInSkill(content, extra);
    return { skill: this.stripInlineContent(skill), content };
  }

  clear(): void {
    this.skills.clear();
    this.diskBodies.clear();
  }
}

export function createSkillsModule(
  registryOrDb?: SkillRegistry | Database,
  options?: {
    readonly secretResolver?: ((key: string) => string | undefined) | undefined;
    readonly getExtraSecrets?: (() => readonly string[]) | undefined;
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  },
): GoodVibesModule {
  let registry: SkillRegistry | undefined = registryOrDb instanceof SkillRegistry ? registryOrDb : undefined;
  const db = registryOrDb && !(registryOrDb instanceof SkillRegistry) ? registryOrDb : undefined;
  const getRegistry = (): SkillRegistry => {
    registry ??= new SkillRegistry(db, options);
    return registry;
  };
  return defineModule({
    manifest: {
      id: 'mod-skills',
      name: 'Skills Library',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Progressive-disclosure SKILL.md library with multi-root precedence, secret-literal guard, readiness probes, governance, and bundles',
      capabilities: [
        'skills.discover', 'skills.discoverRoots', 'skills.list', 'skills.read', 'skills.upsert',
        'skills.governance', 'skills.readiness', 'skills.delete',
        'skills.bundles.record', 'skills.bundles.list',
      ],
    },
    setup(ctx) {
      const reg = getRegistry();
      ctx.registerRpc({
        method: 'skills.discover',
        riskClass: 'admin',
        description: 'Scan an operator-specified directory for SKILL.md directories and flat .md skill files',
        inputSchema: z.object({ rootDir: z.string().min(1) }),
        handler: async (p) => ({ skills: reg.discoverInRoot(p.rootDir) }),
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
        handler: async (p) => ({ skills: reg.discoverInRoots(p.roots) }),
      });
      ctx.registerRpc({
        method: 'skills.list',
        riskClass: 'admin',
        description: 'List discovered skills',
        inputSchema: z.object({ onlyEnabled: z.boolean().optional() }).optional(),
        handler: async (p) => ({ skills: reg.list(p) }),
      });
      ctx.registerRpc({
        method: 'skills.read',
        riskClass: 'admin',
        description: 'Read a skill instruction file',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => reg.read(p.id),
      });
      ctx.registerRpc({
        method: 'skills.upsert',
        riskClass: 'admin',
        description: 'Create or update a DB-backed skill in draft review state (requires admin governance approval before reading)',
        inputSchema: z.object({
          name: z.string().min(1),
          description: z.string().optional(),
          body: z.string().min(1),
          enabled: z.boolean().optional(),
        }),
        handler: async (p) => reg.upsertSkill({ ...p, reviewState: 'draft' }),
      });
      ctx.registerRpc({
        method: 'skills.governance',
        riskClass: 'admin',
        description: 'Update skill enabled flag or review state',
        inputSchema: z.object({
          id: z.string().min(1),
          enabled: z.boolean().optional(),
          reviewState: z.enum(['draft', 'approved', 'rejected']).optional(),
        }),
        handler: async (p) => reg.setGovernance(p.id, { enabled: p.enabled, reviewState: p.reviewState }),
      });
      ctx.registerRpc({
        method: 'skills.readiness',
        riskClass: 'admin',
        description: 'Check whether a skill required environment variables and host commands are satisfied',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => reg.checkReadiness(p.id),
      });
      ctx.registerRpc({
        method: 'skills.delete',
        riskClass: 'admin',
        description: 'Delete a DB-backed skill by ID',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: reg.deleteSkill(p.id) }),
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
            return {
              output: 'Refused skills_list: non-owner / peer-exposed session cannot read private owner skills.',
              isError: true,
            };
          }
          const skills = reg.list({ onlyEnabled: true });
          return { output: skills.map((s) => `- ${s.id}: ${s.description}`).join('\n') || '(no skills)', detail: `${skills.length} skills` };
        },
      });
      ctx.registerTool?.({
        name: 'skills_read',
        description: 'Read the full instruction body of a skill by ID.',
        riskClass: 'read',
        inputSchema: z.object({ id: z.string().min(1) }),
        activityLabel: (i) => `Reading skill ${(i as { id?: string }).id ?? ''}`,
        execute: async (i, toolCtx) => {
          if (options?.isNonOwnerSession?.(toolCtx?.sessionId ?? '')) {
            return {
              output: 'Refused skills_read: non-owner / peer-exposed session cannot read private owner skills.',
              isError: true,
            };
          }
          const { skill, content } = reg.read((i as { id: string }).id);
          return { output: content, detail: skill.name };
        },
      });
    },
    dispose() {
      registry?.clear();
      if (!(registryOrDb instanceof SkillRegistry)) {
        registry = undefined;
      }
    },
  });
}
