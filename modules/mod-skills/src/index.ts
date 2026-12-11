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
      found.push(skill);
    }
    return found;
  }

  list(): DiscoveredSkill[] {
    return [...this.skills.values()];
  }

  read(id: string): { skill: DiscoveredSkill; content: string } {
    const skill = this.skills.get(id);
    if (!skill) throw new Error(`Unknown skill: ${id}`);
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

export function createSkillsModule(registry = new SkillRegistry()): GoodVibesModule {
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
      ctx.registerRpc({
        method: 'skills.discover',
        riskClass: 'read',
        description: 'Scan a directory for SKILL.md packages',
        inputSchema: z.object({ rootDir: z.string().min(1) }),
        handler: async (p) => ({ skills: registry.discoverInRoot(p.rootDir) }),
      });
      ctx.registerRpc({
        method: 'skills.list',
        riskClass: 'read',
        description: 'List discovered skills',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ skills: registry.list() }),
      });
      ctx.registerRpc({
        method: 'skills.read',
        riskClass: 'read',
        description: 'Read a skill instruction file',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => registry.read(p.id),
      });
    },
    dispose() {
      registry.clear();
    },
  });
}
