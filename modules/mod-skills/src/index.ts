import type { Database } from 'bun:sqlite';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { assertWithinWorkspace } from '@goodvibes/sandbox';

export interface DiscoveredSkill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly rootDir: string;
  readonly inlineContent?: string | undefined;
}

const MAX_SKILL_BYTES = 512 * 1024;

function stripMatchedQuotes(val: string): string {
  if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
    return val.slice(1, -1);
  }
  return val;
}

function parseFrontmatter(rawContent: string): { name?: string; description?: string } {
  const content = rawContent.replace(/^\uFEFF/, '');
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!m) return {};
  const meta: { name?: string; description?: string } = {};
  for (const line of m[1]!.split('\n')) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const k = line.slice(0, colon).trim().toLowerCase();
    const rawVal = line.slice(colon + 1).trim();
    if (!rawVal || rawVal === '|' || rawVal === '>' || rawVal === '|-' || rawVal === '>-') continue;
    const v = stripMatchedQuotes(rawVal);
    if (k === 'name' && v) meta.name = v;
    if (k === 'description' && v) meta.description = v;
  }
  return meta;
}

function sanitizeSkillId(raw: string, fallback: string): string {
  const clean = raw.trim().replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^-+|-+$/g, '');
  return clean.length > 0 ? clean : fallback;
}

export class SkillRegistry {
  private readonly skills = new Map<string, DiscoveredSkill>();
  private readonly db?: Database | undefined;

  constructor(db?: Database) {
    this.db = db;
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
      `);
      this.loadFromDb();
    }
  }

  private loadFromDb(): void {
    if (!this.db) return;
    const rows = this.db.query<
      { id: string; name: string; description: string; body: string; source_path: string | null },
      []
    >('SELECT id, name, description, body, source_path FROM mod_skills ORDER BY name ASC').all();
    for (const r of rows) {
      if (this.skills.has(r.id)) continue;
      this.skills.set(r.id, {
        id: r.id,
        name: r.name,
        description: r.description,
        path: r.source_path ?? `db://mod_skills/${r.id}`,
        rootDir: '',
        inlineContent: r.body,
      });
    }
  }

  discoverInRoot(rootDir: string): DiscoveredSkill[] {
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
      if (!subStat.isDirectory()) continue;

      let safePath: string;
      try {
        safePath = assertWithinWorkspace(canonicalRoot, join(entry, 'SKILL.md'));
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

      const fm = parseFrontmatter(raw);
      const id = sanitizeSkillId(fm.name ?? basename(sub), basename(sub));
      // Do not allow later untrusted roots to hijack an already-registered skill ID
      if (this.skills.has(id)) continue;

      const skill: DiscoveredSkill = {
        id,
        name: fm.name ?? basename(sub),
        description: fm.description ?? `Skill from ${basename(sub)}`,
        path: safePath,
        rootDir: canonicalRoot,
      };
      this.skills.set(id, skill);
      this.db?.query(
        'INSERT OR REPLACE INTO mod_skills (id, name, description, body, source_path, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(id, skill.name, skill.description, raw, safePath, Date.now());
      found.push(skill);
    }
    return found;
  }

  list(): DiscoveredSkill[] {
    this.loadFromDb();
    return [...this.skills.values()];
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

export function createSkillsModule(registryOrDb?: SkillRegistry | Database): GoodVibesModule {
  let registry: SkillRegistry | undefined = registryOrDb instanceof SkillRegistry ? registryOrDb : undefined;
  const db = registryOrDb && !(registryOrDb instanceof SkillRegistry) ? registryOrDb : undefined;
  const getRegistry = (): SkillRegistry => {
    registry ??= new SkillRegistry(db);
    return registry;
  };
  return defineModule({
    manifest: {
      id: 'mod-skills',
      name: 'Skills Library',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Discover, index, and read workspace & user SKILL.md instruction packages',
      capabilities: ['skills.discover', 'skills.list', 'skills.read'],
    },
    setup(ctx) {
      const reg = getRegistry();
      ctx.registerRpc({
        method: 'skills.discover',
        riskClass: 'read',
        description: 'Scan a directory for SKILL.md packages',
        inputSchema: z.object({ rootDir: z.string().min(1) }),
        handler: async (p) => ({ skills: reg.discoverInRoot(p.rootDir) }),
      });
      ctx.registerRpc({
        method: 'skills.list',
        riskClass: 'read',
        description: 'List discovered skills',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ skills: reg.list() }),
      });
      ctx.registerRpc({
        method: 'skills.read',
        riskClass: 'read',
        description: 'Read a skill instruction file',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => reg.read(p.id),
      });
      ctx.registerTool?.({
        name: 'skills_list',
        description: 'List available SKILL.md instruction packages.',
        riskClass: 'read',
        inputSchema: z.object({}),
        activityLabel: () => 'Listing available skills',
        execute: async () => {
          const skills = reg.list();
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
