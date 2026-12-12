import type { Database } from 'bun:sqlite';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { assertWithinWorkspace } from '@goodvibes/sandbox';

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

function assertNoSecretLiteralsInSkill(body: string): void {
  if (redactLocalText(body) !== body) {
    throw new Error('Refused saving skill containing raw credential or secret literals (use requiresEnv instead).');
  }
}

function sanitizeSkillId(raw: string, fallback: string): string {
  const clean = raw.trim().replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^-+|-+$/g, '');
  return clean.length > 0 ? clean : fallback;
}

export class SkillRegistry {
  private readonly skills = new Map<string, DiscoveredSkill>();
  private readonly db?: Database | undefined;
  private readonly secretResolver?: ((key: string) => string | undefined) | undefined;

  constructor(db?: Database, options?: { readonly secretResolver?: ((key: string) => string | undefined) | undefined }) {
    this.db = db;
    this.secretResolver = options?.secretResolver;
    if (db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS mod_skills (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          description TEXT NOT NULL,
          body TEXT NOT NULL,
          source_path TEXT,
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
      this.ensureAdditiveColumns();
      this.loadFromDb();
    }
  }

  private ensureAdditiveColumns(): void {
    if (!this.db) return;
    const cols = new Set(this.db.query<{ name: string }, []>('PRAGMA table_info(mod_skills)').all().map((c) => c.name));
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
      if (this.skills.has(r.id)) continue;
      this.skills.set(r.id, {
        id: r.id,
        name: r.name,
        description: r.description,
        path: r.source_path ?? `db://mod_skills/${r.id}`,
        rootDir: '',
        inlineContent: r.body,
        enabled: r.enabled !== 0,
        reviewState: (r.review_state as SkillReviewState | null) ?? 'approved',
        triggers: parseArr(r.triggers_json),
        tags: parseArr(r.tags_json),
        requiresEnv: parseArr(r.requires_env_json),
        requiresCommands: parseArr(r.requires_cmds_json),
        sourceTier: 'db',
      });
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
      // Enforce secret-literal guard on disk-discovered skills as well as DB upserts
      if (redactLocalText(raw) !== raw) continue;

      const fm = parseSkillFrontmatter(raw);
      const id = sanitizeSkillId(fm.name ?? fallbackName, fallbackName);
      // Higher-precedence roots win within a multi-root discovery pass while allowing subsequent refreshes and re-discovery after delete
      if (seenIds?.has(id)) continue;
      seenIds?.add(id);

      const existing = this.skills.get(id);
      const skill: DiscoveredSkill = {
        id,
        name: fm.name ?? fallbackName,
        description: fm.description ?? `Skill from ${fallbackName}`,
        path: safePath,
        rootDir: canonicalRoot,
        enabled: existing?.enabled ?? true,
        reviewState: existing?.reviewState ?? 'approved',
        triggers: fm.triggers,
        tags: fm.tags,
        requiresEnv: fm.requiresEnv,
        requiresCommands: fm.requiresCommands,
        sourceTier,
      };
      this.skills.set(id, skill);
      this.db?.query(
        `INSERT INTO mod_skills
         (id, name, description, body, source_path, updated_at, enabled, review_state, triggers_json, tags_json, requires_env_json, requires_cmds_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           body = excluded.body,
           source_path = excluded.source_path,
           updated_at = excluded.updated_at,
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
    assertNoSecretLiteralsInSkill(input.body);
    const fm = parseSkillFrontmatter(input.body);
    const id = sanitizeSkillId(fm.name ?? input.name, input.name);
    const name = fm.name ?? input.name.trim();
    const description = fm.description ?? input.description?.trim() ?? `Skill ${name}`;
    const enabled = input.enabled ?? true;
    const reviewState = input.reviewState ?? 'approved';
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
       (id, name, description, body, source_path, updated_at, enabled, review_state, triggers_json, tags_json, requires_env_json, requires_cmds_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         body = excluded.body,
         source_path = excluded.source_path,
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
      Date.now(),
      enabled ? 1 : 0,
      reviewState,
      JSON.stringify(skill.triggers),
      JSON.stringify(skill.tags),
      JSON.stringify(skill.requiresEnv),
      JSON.stringify(skill.requiresCommands),
    );
    return skill;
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
    return updated;
  }

  deleteSkill(id: string): boolean {
    const mem = this.skills.delete(id);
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
    const missingEnv = skill.requiresEnv.filter((k) => !env[k]?.trim() && !this.secretResolver?.(k)?.trim());
    const missingCommands = skill.requiresCommands.filter((c) => !whichFn(c));
    return {
      id: skill.id,
      ready: skill.enabled && skill.reviewState === 'approved' && missingEnv.length === 0 && missingCommands.length === 0,
      missingEnv,
      missingCommands,
    };
  }

  recordBundle(input: { readonly id?: string | undefined; readonly name: string; readonly sha256: string; readonly sourceUrl?: string | undefined }): SkillBundleRecord {
    const id = input.id?.trim() || `sbun_${sanitizeSkillId(input.name, 'bundle')}`;
    const installedAt = Date.now();
    this.db?.query(
      'INSERT OR REPLACE INTO mod_skill_bundles (id, name, sha256, source_url, installed_at) VALUES (?, ?, ?, ?, ?)',
    ).run(id, input.name.trim(), input.sha256.trim().toLowerCase(), input.sourceUrl ?? null, installedAt);
    return {
      id,
      name: input.name.trim(),
      sha256: input.sha256.trim().toLowerCase(),
      ...(input.sourceUrl ? { sourceUrl: input.sourceUrl } : {}),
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

  list(options?: { readonly onlyEnabled?: boolean | undefined }): DiscoveredSkill[] {
    this.loadFromDb();
    const all = [...this.skills.values()];
    return options?.onlyEnabled ? all.filter((s) => s.enabled && s.reviewState === 'approved') : all;
  }

  read(id: string): { skill: DiscoveredSkill; content: string } {
    this.loadFromDb();
    const skill = this.skills.get(id);
    if (!skill) throw new Error(`Unknown skill: ${id}`);
    if (skill.inlineContent !== undefined && !skill.rootDir) {
      return { skill, content: skill.inlineContent };
    }
    const safePath = assertWithinWorkspace(skill.rootDir, skill.path);
    const st = lstatSync(safePath);
    if (!st.isFile() || st.size > MAX_SKILL_BYTES) {
      throw new Error(`Skill file "${id}" is not a readable regular file within size limit`);
    }
    return { skill, content: readFileSync(safePath, 'utf8') };
  }

  clear(): void {
    this.skills.clear();
  }
}

export function createSkillsModule(
  registryOrDb?: SkillRegistry | Database,
  options?: { readonly secretResolver?: ((key: string) => string | undefined) | undefined },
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
      capabilities: ['skills.discover', 'skills.list', 'skills.read', 'skills.upsert', 'skills.governance', 'skills.readiness', 'skills.delete', 'skills.bundles.list'],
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
        method: 'skills.list',
        riskClass: 'read',
        description: 'List discovered skills',
        inputSchema: z.object({ onlyEnabled: z.boolean().optional() }).optional(),
        handler: async (p) => ({ skills: reg.list(p) }),
      });
      ctx.registerRpc({
        method: 'skills.read',
        riskClass: 'read',
        description: 'Read a skill instruction file',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => reg.read(p.id),
      });
      ctx.registerRpc({
        method: 'skills.upsert',
        riskClass: 'write',
        description: 'Create or update a DB-backed skill (blocks raw secret literals)',
        inputSchema: z.object({
          name: z.string().min(1),
          description: z.string().optional(),
          body: z.string().min(1),
          reviewState: z.enum(['draft', 'approved', 'rejected']).optional(),
          enabled: z.boolean().optional(),
        }),
        handler: async (p) => reg.upsertSkill(p),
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
        riskClass: 'read',
        description: 'Check whether a skill required environment variables and host commands are satisfied',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => reg.checkReadiness(p.id),
      });
      ctx.registerRpc({
        method: 'skills.delete',
        riskClass: 'write',
        description: 'Delete a skill by ID',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: reg.deleteSkill(p.id) }),
      });
      ctx.registerRpc({
        method: 'skills.bundles.list',
        riskClass: 'read',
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
        execute: async () => {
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
        execute: async (i) => {
          const { skill, content } = reg.read((i as { id: string }).id);
          return { output: content, detail: skill.name };
        },
      });
    },
    dispose() {
      registry?.clear();
    },
  });
}
