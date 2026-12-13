import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';

export type TemplateScope = 'global' | 'project';

export interface TemplateRecord {
  readonly id: string;
  readonly name: string;
  readonly scope: TemplateScope;
  readonly projectId?: string | undefined;
  readonly shadowsGlobal?: boolean | undefined;
  readonly description?: string | undefined;
  readonly argumentHint?: string | undefined;
  readonly body: string;
  readonly variables: readonly string[];
  readonly updatedAt: number;
}

export interface ParsedTemplateFrontmatter {
  readonly description?: string | undefined;
  readonly argumentHint?: string | undefined;
  readonly body: string;
}

const MAX_TEMPLATE_INCLUDE_DEPTH = 3;
const MAX_TEMPLATE_EXPANSIONS = 64;
const MAX_TEMPLATE_OUTPUT_CHARS = 262_144;

/**
 * Strip optional YAML frontmatter (`description`, `argument-hint`) and return metadata + body.
 */
export function parseTemplateFrontmatter(raw: string): ParsedTemplateFrontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) return { body: raw };
  let description: string | undefined;
  let argumentHint: string | undefined;
  for (const line of match[1]!.split(/\r?\n/)) {
    const descMatch = /^description\s*:\s*(.+)$/.exec(line.trim());
    if (descMatch) description = descMatch[1]!.trim().replace(/^["']|["']$/g, '');
    const hintMatch = /^argument-hint\s*:\s*(.+)$/.exec(line.trim());
    if (hintMatch) argumentHint = hintMatch[1]!.trim().replace(/^["']|["']$/g, '');
  }
  return {
    ...(description ? { description } : {}),
    ...(argumentHint ? { argumentHint } : {}),
    body: match[2] ?? '',
  };
}

/**
 * Parse CLI/slash-command template arguments (`key=value` and positional tokens) into a binding record.
 */
export function parseTemplateArgs(args: readonly string[]): Record<string, string> {
  const result: Record<string, string> = Object.create(null) as Record<string, string>;
  let positionalIndex = 1;
  const positionalTokens: string[] = [];

  for (const arg of args) {
    const eqIdx = arg.indexOf('=');
    if (eqIdx > 0) {
      const key = arg.slice(0, eqIdx);
      const value = arg.slice(eqIdx + 1);
      if (key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
        result[key] = value;
      }
    } else {
      result[String(positionalIndex)] = arg;
      positionalTokens.push(arg);
      positionalIndex += 1;
    }
  }
  if (positionalTokens.length > 0) {
    result['@'] = positionalTokens.join(' ');
  }
  return result;
}

export function extractTemplateVariables(body: string): string[] {
  const stripped = parseTemplateFrontmatter(body).body;
  const vars = new Set<string>();
  const braceRe = /\{\{\s*([^}]+?)\s*\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = braceRe.exec(stripped)) !== null) {
    const token = m[1]!.trim();
    if (!token || token.startsWith('template:')) continue;
    if (/^[a-zA-Z0-9_.-]+$/.test(token)) {
      vars.add(token);
    }
  }
  const defaultRe = /\$\{([A-Za-z_][A-Za-z0-9_-]*):-[^}]*\}/g;
  while ((m = defaultRe.exec(stripped)) !== null) {
    vars.add(m[1]!);
  }
  return [...vars];
}

export interface RenderTemplateOptions {
  readonly resolveTemplate?: ((name: string) => string | null | undefined) | undefined;
  readonly maxDepth?: number | undefined;
  readonly rootName?: string | undefined;
}

interface ComposeTemplateBudget {
  expansions: number;
  readonly maxExpansions: number;
  outputChars: number;
  readonly maxOutputChars: number;
}

const TEMPLATE_TOKEN_RE =
  /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}|\$\{@:(\d+)\}|\$\{(\d+):-([^}]*)\}|\$\{([A-Za-z_][A-Za-z0-9_-]*):-([^}]*)\}|\$([@*])|\$(\d+)/g;

function composeTemplateBody(
  body: string,
  resolveTemplate: ((name: string) => string | null | undefined) | undefined,
  depth: number,
  maxDepth: number,
  visiting: Set<string>,
  budget: ComposeTemplateBudget,
): string {
  // 1. Strip optional YAML frontmatter before expanding body (recursive calls receive already-stripped body)
  const stripped = depth === 0 ? parseTemplateFrontmatter(body).body : body;
  if (depth === 0) {
    budget.outputChars = stripped.length;
    if (budget.outputChars > budget.maxOutputChars) {
      throw new Error(`Expanded template output exceeds maximum size (${budget.maxOutputChars} chars)`);
    }
  }

  // 2. Recursive `{{template:name}}` inline composition (bounded to maxDepth, cycle-checked, expansion & size budgeted, WITHOUT substituting values)
  if (!resolveTemplate || depth >= maxDepth) return stripped;
  return stripped.replace(/\{\{\s*template:([^}]+)\}\}/g, (match, refName: string) => {
    const trimmed = refName.trim();
    if (visiting.has(trimmed)) {
      throw new Error(`Circular template include detected: "${trimmed}"`);
    }
    const refContent = resolveTemplate(trimmed);
    if (refContent === null || refContent === undefined) return `{{template:${refName}}}`;
    budget.expansions += 1;
    if (budget.expansions > budget.maxExpansions) {
      throw new Error(`Template include expansion limit exceeded (max ${budget.maxExpansions})`);
    }
    const refStripped = parseTemplateFrontmatter(refContent).body;
    budget.outputChars += refStripped.length - match.length;
    if (budget.outputChars > budget.maxOutputChars) {
      throw new Error(`Expanded template output exceeds maximum size (${budget.maxOutputChars} chars)`);
    }
    visiting.add(trimmed);
    try {
      return composeTemplateBody(refStripped, resolveTemplate, depth + 1, maxDepth, visiting, budget);
    } finally {
      visiting.delete(trimmed);
    }
  });
}

export function renderTemplateBody(
  body: string,
  values: Readonly<Record<string, string>>,
  options?: RenderTemplateOptions,
): string {
  const maxDepth = Math.max(1, Math.min(options?.maxDepth ?? MAX_TEMPLATE_INCLUDE_DEPTH, MAX_TEMPLATE_INCLUDE_DEPTH));
  const visiting = new Set<string>(options?.rootName ? [options.rootName] : []);
  const budget: ComposeTemplateBudget = {
    expansions: 0,
    maxExpansions: MAX_TEMPLATE_EXPANSIONS,
    outputChars: 0,
    maxOutputChars: MAX_TEMPLATE_OUTPUT_CHARS,
  };
  const composed = composeTemplateBody(body, options?.resolveTemplate, 0, maxDepth, visiting, budget);

  // Build positional & all-args bindings once
  const positional: string[] = [];
  for (let idx = 1; Object.prototype.hasOwnProperty.call(values, String(idx)); idx += 1) {
    positional.push(values[String(idx)]!);
  }
  const allArgs = Object.prototype.hasOwnProperty.call(values, '@')
    ? values['@']!
    : positional.join(' ');

  let renderedChars = composed.length;
  if (renderedChars > MAX_TEMPLATE_OUTPUT_CHARS) {
    throw new Error(`Rendered template output exceeds maximum size (${MAX_TEMPLATE_OUTPUT_CHARS} chars)`);
  }

  // Single-pass token substitution over the composed body so substituted values are never re-parsed
  return composed.replace(
    TEMPLATE_TOKEN_RE,
    (
      full: string,
      braceKey: string | undefined,
      sliceStartRaw: string | undefined,
      posDefaultIdx: string | undefined,
      posFallback: string | undefined,
      varDefaultKey: string | undefined,
      varFallback: string | undefined,
      allMarker: string | undefined,
      posIdx: string | undefined,
    ) => {
      let replacement = full;
      if (braceKey !== undefined) {
        replacement = Object.prototype.hasOwnProperty.call(values, braceKey) ? values[braceKey]! : full;
      } else if (sliceStartRaw !== undefined) {
        const start = Math.max(1, Number(sliceStartRaw)) - 1;
        replacement = positional.slice(start).join(' ');
      } else if (posDefaultIdx !== undefined) {
        const val = Object.prototype.hasOwnProperty.call(values, posDefaultIdx) ? values[posDefaultIdx] : undefined;
        replacement = val !== undefined && val.length > 0 ? val : (posFallback ?? '');
      } else if (varDefaultKey !== undefined) {
        const val = Object.prototype.hasOwnProperty.call(values, varDefaultKey) ? values[varDefaultKey] : undefined;
        replacement = val !== undefined && val.length > 0 ? val : (varFallback ?? '');
      } else if (allMarker !== undefined) {
        replacement = allArgs;
      } else if (posIdx !== undefined) {
        replacement = Object.prototype.hasOwnProperty.call(values, posIdx) ? values[posIdx]! : '';
      }
      renderedChars += replacement.length - full.length;
      if (renderedChars > MAX_TEMPLATE_OUTPUT_CHARS) {
        throw new Error(`Rendered template output exceeds maximum size (${MAX_TEMPLATE_OUTPUT_CHARS} chars)`);
      }
      return replacement;
    },
  );
}

interface RawTemplateRow {
  readonly id: string;
  readonly name: string;
  readonly scope: string;
  readonly project_id: string;
  readonly body: string;
  readonly updated_at: number;
}

export class TemplateStore {
  constructor(private readonly db: Database) {
    this.ensureSchema();
  }

  private ensureSchema(): void {
    const tableInfo = this.db.query<{ name: string }, []>('PRAGMA table_info(mod_templates)').all();
    if (tableInfo.length === 0) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS mod_templates (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          scope TEXT NOT NULL DEFAULT 'global',
          project_id TEXT NOT NULL DEFAULT '',
          body TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(scope, project_id, name)
        );
      `);
      return;
    }
    const cols = new Set(tableInfo.map((c) => c.name));
    if (!cols.has('scope') || !cols.has('project_id')) {
      // Migrate legacy single-scope UNIQUE(name) table to scoped UNIQUE(scope, project_id, name)
      this.db.transaction(() => {
        this.db.exec(`
          CREATE TABLE mod_templates_v2 (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            scope TEXT NOT NULL DEFAULT 'global',
            project_id TEXT NOT NULL DEFAULT '',
            body TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            UNIQUE(scope, project_id, name)
          );
          INSERT INTO mod_templates_v2 (id, name, scope, project_id, body, updated_at)
          SELECT id, name, 'global', '', body, updated_at FROM mod_templates;
          DROP TABLE mod_templates;
          ALTER TABLE mod_templates_v2 RENAME TO mod_templates;
        `);
      })();
    }
  }

  private rowToRecord(r: RawTemplateRow, globalNames: ReadonlySet<string>): TemplateRecord {
    const scope: TemplateScope = r.scope === 'project' ? 'project' : 'global';
    const meta = parseTemplateFrontmatter(r.body);
    return {
      id: r.id,
      name: r.name,
      scope,
      ...(scope === 'project' && r.project_id ? { projectId: r.project_id } : {}),
      ...(scope === 'project' ? { shadowsGlobal: globalNames.has(r.name) } : {}),
      ...(meta.description ? { description: meta.description } : {}),
      ...(meta.argumentHint ? { argumentHint: meta.argumentHint } : {}),
      body: r.body,
      variables: extractTemplateVariables(r.body),
      updatedAt: r.updated_at,
    };
  }

  save(input: {
    readonly id?: string | undefined;
    readonly name: string;
    readonly body: string;
    readonly scope?: TemplateScope | undefined;
    readonly projectId?: string | undefined;
  }): TemplateRecord {
    const name = redactLocalText(input.name.trim());
    if (!name) throw new Error('Template name cannot be empty');
    if (input.body.length > MAX_TEMPLATE_OUTPUT_CHARS) {
      throw new Error(`Template body exceeds maximum size (${MAX_TEMPLATE_OUTPUT_CHARS} chars)`);
    }
    const safeBody = redactLocalText(input.body);
    if (safeBody.length > MAX_TEMPLATE_OUTPUT_CHARS) {
      throw new Error(`Template body exceeds maximum size (${MAX_TEMPLATE_OUTPUT_CHARS} chars)`);
    }
    const scope: TemplateScope = input.scope ?? (input.projectId ? 'project' : 'global');
    const projectId = scope === 'project' ? (input.projectId?.trim() || 'default') : '';
    const requestedId = input.id?.trim();

    const existingByScopeName = this.db.query<{ id: string }, [string, string, string]>(
      'SELECT id FROM mod_templates WHERE scope = ? AND project_id = ? AND name = ?',
    ).get(scope, projectId, name);
    if (requestedId && existingByScopeName && existingByScopeName.id !== requestedId) {
      throw new Error(`Template name "${name}" is already owned by template "${existingByScopeName.id}"`);
    }

    const id = requestedId || existingByScopeName?.id || `tpl_${randomUUID().slice(0, 10)}`;
    const updatedAt = Date.now();
    this.db.query(`
      INSERT INTO mod_templates (id, name, scope, project_id, body, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        scope = excluded.scope,
        project_id = excluded.project_id,
        body = excluded.body,
        updated_at = excluded.updated_at
    `).run(id, name, scope, projectId, safeBody, updatedAt);

    const globalExists = scope === 'project' && Boolean(
      this.db.query<{ id: string }, [string]>(
        "SELECT id FROM mod_templates WHERE scope = 'global' AND project_id = '' AND name = ?",
      ).get(name),
    );
    const meta = parseTemplateFrontmatter(safeBody);
    return {
      id,
      name,
      scope,
      ...(scope === 'project' ? { projectId, shadowsGlobal: globalExists } : {}),
      ...(meta.description ? { description: meta.description } : {}),
      ...(meta.argumentHint ? { argumentHint: meta.argumentHint } : {}),
      body: safeBody,
      variables: extractTemplateVariables(safeBody),
      updatedAt,
    };
  }

  list(opts?: { readonly scope?: TemplateScope | undefined; readonly projectId?: string | undefined }): TemplateRecord[] {
    const allRows = this.db.query<RawTemplateRow, []>(
      'SELECT id, name, scope, project_id, body, updated_at FROM mod_templates ORDER BY updated_at DESC, rowid DESC',
    ).all();
    const globalNames = new Set(allRows.filter((r) => r.scope === 'global').map((r) => r.name));
    const filtered = allRows.filter((r) => {
      if (opts?.scope && r.scope !== opts.scope) return false;
      if (opts?.projectId !== undefined) {
        if (r.scope === 'project' && r.project_id !== opts.projectId) return false;
      }
      return true;
    });
    return filtered.map((r) => this.rowToRecord(r, globalNames));
  }

  /**
   * Resolve a template body by name with project-over-global shadowing.
   */
  load(name: string, projectId?: string): string | null {
    const trimmed = name.trim();
    if (!trimmed) return null;
    if (projectId !== undefined) {
      const proj = this.db.query<{ body: string }, [string, string]>(
        "SELECT body FROM mod_templates WHERE scope = 'project' AND project_id = ? AND name = ?",
      ).get(projectId, trimmed);
      if (proj) return proj.body;
    } else {
      const defaultProj = this.db.query<{ body: string }, [string]>(
        "SELECT body FROM mod_templates WHERE scope = 'project' AND project_id = 'default' AND name = ?",
      ).get(trimmed);
      if (defaultProj) return defaultProj.body;
    }
    const globalRow = this.db.query<{ body: string }, [string]>(
      "SELECT body FROM mod_templates WHERE scope = 'global' AND project_id = '' AND name = ?",
    ).get(trimmed);
    return globalRow ? globalRow.body : null;
  }

  render(
    nameOrId: string,
    values: Readonly<Record<string, string>>,
    opts?: { readonly projectId?: string | undefined },
  ): string {
    const byId = this.db.query<{ name: string; body: string; scope: string; project_id: string }, [string]>(
      'SELECT name, body, scope, project_id FROM mod_templates WHERE id = ?',
    ).get(nameOrId);
    const effectiveProjectId = opts?.projectId ?? (byId?.scope === 'project' ? byId.project_id : undefined);
    const body = byId?.body ?? this.load(nameOrId, effectiveProjectId);
    if (body === null) throw new Error(`Unknown template: ${nameOrId}`);
    const rootName = byId?.name ?? nameOrId.trim();
    return renderTemplateBody(body, values, {
      resolveTemplate: (refName) => this.load(refName, effectiveProjectId),
      maxDepth: MAX_TEMPLATE_INCLUDE_DEPTH,
      rootName,
    });
  }

  delete(id: string): boolean {
    return this.db.query('DELETE FROM mod_templates WHERE id = ?').run(id).changes > 0;
  }
}

export function createTemplatesModule(db: Database): GoodVibesModule {
  let store: TemplateStore | null = null;
  let disposed = false;
  let generation = 0;
  const getStore = (): TemplateStore => {
    if (!store) store = new TemplateStore(db);
    return store;
  };
  return defineModule({
    manifest: {
      id: 'mod-templates',
      name: 'Prompt Templates',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Scoped prompt & workflow templates with YAML frontmatter, recursive inline composition, and safe variable/positional interpolation',
      capabilities: ['templates.save', 'templates.list', 'templates.render', 'templates.delete'],
    },
    setup(ctx) {
      disposed = false;
      generation += 1;
      const gen = generation;
      const activeStore = getStore();
      const assertActive = (): TemplateStore => {
        if (disposed || gen !== generation || !store) {
          throw new Error('Templates module disposed');
        }
        return activeStore;
      };
      ctx.registerRpc({
        method: 'templates.save',
        riskClass: 'write',
        description: 'Save a global or project-scoped prompt template',
        inputSchema: z.object({
          id: z.string().trim().min(1).optional(),
          name: z.string().trim().min(1),
          body: z.string().min(1).max(MAX_TEMPLATE_OUTPUT_CHARS),
          scope: z.enum(['global', 'project']).optional(),
          projectId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => assertActive().save(p),
      });
      ctx.registerRpc({
        method: 'templates.list',
        riskClass: 'read',
        description: 'List saved templates with scope and shadowing metadata',
        inputSchema: z.object({
          scope: z.enum(['global', 'project']).optional(),
          projectId: z.string().trim().min(1).optional(),
        }).optional(),
        handler: async (p) => ({ templates: assertActive().list(p) }),
      });
      ctx.registerRpc({
        method: 'templates.render',
        riskClass: 'read',
        description: 'Render a template with named variables, positional arguments, and recursive inline template composition',
        inputSchema: z.object({
          nameOrId: z.string().min(1),
          values: z.record(z.string(), z.string()),
          projectId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => ({ rendered: assertActive().render(p.nameOrId, p.values, { projectId: p.projectId }) }),
      });
      ctx.registerRpc({
        method: 'templates.delete',
        riskClass: 'write',
        description: 'Delete a template',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: assertActive().delete(p.id) }),
      });
    },
    dispose() {
      disposed = true;
      generation += 1;
      store = null;
    },
  });
}
