import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { chatsOf, defineModule, type GoodVibesModule, MOD_TEMPLATES_DDL, RefusedError } from '@goodvibes/contracts';
import { textsInHead } from '@goodvibes/contracts/file-head';
import { rebuildTableSafely, runSchemaMigrations, type SchemaMigrationSpec } from '@goodvibes/kernel';

const MOD_TEMPLATES_V2_REBUILD_SQL = `
  CREATE TABLE mod_templates_migrated (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'global',
    project_id TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(scope, project_id, name)
  );
`;

const MOD_TEMPLATES_V2_INDEX_SQL =
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_mod_templates_scope_project_name ON mod_templates(scope, project_id, name)';

const MOD_TEMPLATES_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_templates_v1_baseline',
    checksumSource: `${MOD_TEMPLATES_DDL}\n-- additive-v1:scope,project_id`,
    up(db: Database): void {
      db.exec(MOD_TEMPLATES_DDL);
      const cols = new Set(
        db.query<{ name: string }, []>('PRAGMA table_info(mod_templates)').all().map((c) => c.name),
      );
      if (!cols.has('scope')) {
        db.exec("ALTER TABLE mod_templates ADD COLUMN scope TEXT NOT NULL DEFAULT 'global'");
      }
      if (!cols.has('project_id')) {
        db.exec("ALTER TABLE mod_templates ADD COLUMN project_id TEXT NOT NULL DEFAULT ''");
      }
    },
  },
  {
    version: 2,
    name: 'mod_templates_v2_composite_unique',
    disableForeignKeys: true,
    checksumSource: `${MOD_TEMPLATES_V2_REBUILD_SQL}\n${MOD_TEMPLATES_V2_INDEX_SQL}`,
    up(db: Database): void {
      // Self-heal legacy single-column UNIQUE(name) constraint (e.g. from earlier import-v3) so project templates can shadow global templates
      const indexes = db.query<{ name: string; unique: number }, []>('PRAGMA index_list(mod_templates)').all();
      let hasLegacyUniqueNameOnly = false;
      for (const idx of indexes) {
        if (idx.unique !== 1) continue;
        const escapedName = idx.name.replace(/"/g, '""');
        const idxCols = db.query<{ name: string | null }, []>(`PRAGMA index_info("${escapedName}")`).all();
        if (idxCols.length === 1 && idxCols[0]?.name === 'name') {
          hasLegacyUniqueNameOnly = true;
          break;
        }
      }
      if (hasLegacyUniqueNameOnly) {
        rebuildTableSafely(db, {
          tableName: 'mod_templates',
          tempTableName: 'mod_templates_migrated',
          createTempSql: MOD_TEMPLATES_V2_REBUILD_SQL,
          copySql: `
            INSERT INTO mod_templates_migrated (id, name, scope, project_id, body, updated_at)
              SELECT id, name, COALESCE(NULLIF(scope, ''), 'global'), COALESCE(project_id, ''), body, updated_at
              FROM mod_templates;
          `,
          recreateIndexesSql: MOD_TEMPLATES_V2_INDEX_SQL,
        });
        return;
      }
      db.exec(MOD_TEMPLATES_V2_INDEX_SQL);
    },
  },
];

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

/** Which of the saved ones to list. */
export interface TemplatesWanted {
  readonly scope?: TemplateScope | undefined;
  /** Only this one's, beside those of all projects. */
  readonly projectId?: string | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
}

export interface ParsedTemplateFrontmatter {
  readonly description?: string | undefined;
  readonly argumentHint?: string | undefined;
  readonly body: string;
}

export interface TemplateStoreOptions {
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
}

const MAX_TEMPLATE_INCLUDE_DEPTH = 3;
const MAX_TEMPLATE_EXPANSIONS = 64;
const MAX_TEMPLATE_OUTPUT_CHARS = 262_144;
const MAX_TEMPLATE_NAME_CHARS = 128;
const MAX_TEMPLATE_ID_CHARS = 128;
const MAX_TEMPLATE_PROJECT_ID_CHARS = 256;
const MAX_STORED_TEMPLATES = 2_000;
const MAX_POSITIONAL_ARGS = 256;
const MAX_LIST_LIMIT = 500;
const DEFAULT_LIST_LIMIT = 200;

function joinBoundedArgs(items: readonly string[], startIdx: number, maxChars: number): string {
  let total = 0;
  const end = items.length;
  for (let i = startIdx; i < end; i += 1) {
    total += items[i]!.length + (i > startIdx ? 1 : 0);
    if (total > maxChars) {
      throw new Error(`Rendered template output exceeds maximum size (${maxChars} chars)`);
    }
  }
  return startIdx === 0 ? items.join(' ') : items.slice(startIdx).join(' ');
}

/**
 * Strip optional YAML frontmatter (`description`, `argument-hint`) and return metadata + body.
 */
export function parseTemplateFrontmatter(raw: string): ParsedTemplateFrontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) return { body: raw };
  const texts = textsInHead(match[1]!);
  const description = texts.get('description');
  const argumentHint = texts.get('argument-hint');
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
  const braceRe = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = braceRe.exec(stripped)) !== null) {
    const token = m[1]!;
    if (!token || token.startsWith('template:')) continue;
    vars.add(token);
  }
  const defaultRe = /\$\{([A-Za-z_][A-Za-z0-9_-]*):-([^}{]*)\}/g;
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

/** Takes in another template by its name. */
const TEMPLATE_INCLUDE_RE = /\{\{\s*template:([^}{]+)\}\}/g;

const TEMPLATE_TOKEN_RE =
  /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}|\$\{@:(\d+)\}|\$\{(\d+):-([^}{]*)\}|\$\{([A-Za-z_][A-Za-z0-9_-]*):-([^}{]*)\}|\$([@*])|\$(\d+)/g;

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
  return stripped.replace(TEMPLATE_INCLUDE_RE, (match, refName: string) => {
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
  const rawMaxDepth = options?.maxDepth !== undefined && Number.isFinite(options.maxDepth)
    ? Math.floor(options.maxDepth)
    : MAX_TEMPLATE_INCLUDE_DEPTH;
  const maxDepth = Math.max(1, Math.min(rawMaxDepth, MAX_TEMPLATE_INCLUDE_DEPTH));
  const visiting = new Set<string>(options?.rootName ? [options.rootName] : []);
  const budget: ComposeTemplateBudget = {
    expansions: 0,
    maxExpansions: MAX_TEMPLATE_EXPANSIONS,
    outputChars: 0,
    maxOutputChars: MAX_TEMPLATE_OUTPUT_CHARS,
  };
  const composed = composeTemplateBody(body, options?.resolveTemplate, 0, maxDepth, visiting, budget);

  // Collect positional argument references lazily without allocating joined strings unless used
  const positional: string[] = [];
  for (
    let idx = 1;
    idx <= MAX_POSITIONAL_ARGS && Object.prototype.hasOwnProperty.call(values, String(idx));
    idx += 1
  ) {
    positional.push(values[String(idx)]!);
  }
  const hasExplicitAllArgs = Object.prototype.hasOwnProperty.call(values, '@');
  let cachedAllArgs: string | undefined;
  const getAllArgs = (): string => {
    if (cachedAllArgs === undefined) {
      if (hasExplicitAllArgs) {
        const rawAll = values['@']!;
        if (rawAll.length > MAX_TEMPLATE_OUTPUT_CHARS) {
          throw new Error(`Rendered template output exceeds maximum size (${MAX_TEMPLATE_OUTPUT_CHARS} chars)`);
        }
        cachedAllArgs = rawAll;
      } else {
        cachedAllArgs = joinBoundedArgs(positional, 0, MAX_TEMPLATE_OUTPUT_CHARS);
      }
    }
    return cachedAllArgs;
  };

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
        replacement = joinBoundedArgs(positional, start, MAX_TEMPLATE_OUTPUT_CHARS);
      } else if (posDefaultIdx !== undefined) {
        const val = Object.prototype.hasOwnProperty.call(values, posDefaultIdx) ? values[posDefaultIdx] : undefined;
        replacement = val !== undefined && val.length > 0 ? val : (posFallback ?? '');
      } else if (varDefaultKey !== undefined) {
        const val = Object.prototype.hasOwnProperty.call(values, varDefaultKey) ? values[varDefaultKey] : undefined;
        replacement = val !== undefined && val.length > 0 ? val : (varFallback ?? '');
      } else if (allMarker !== undefined) {
        replacement = getAllArgs();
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
  /** Called when a template comes, changes or goes. */
  onListChanged: (() => void) | undefined;
  /** Which chats may use the templates. */
  readonly chats: ReturnType<typeof chatsOf>;

  constructor(
    private readonly db: Database,
    options?: TemplateStoreOptions,
  ) {
    this.ensureSchema();
    this.chats = chatsOf({ ...options, isKnownSession: options?.isKnownSession ?? ((id) => this.isKnownInDb(id)) }, 'your templates');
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

  private ensureSchema(): void {
    runSchemaMigrations(this.db, 'mod-templates', MOD_TEMPLATES_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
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
      variables: this.variablesOf(r.name, r.body, scope === 'project' ? r.project_id : undefined),
      updatedAt: r.updated_at,
    };
  }

  /** What is to be filled in, also in the templates it takes in. */
  private variablesOf(name: string, body: string, projectId: string | undefined): string[] {
    try {
      return extractTemplateVariables(composeTemplateBody(body, (included) => this.load(included, projectId), 0, MAX_TEMPLATE_INCLUDE_DEPTH, new Set([name]), {
        expansions: 0, maxExpansions: MAX_TEMPLATE_EXPANSIONS, outputChars: 0, maxOutputChars: MAX_TEMPLATE_OUTPUT_CHARS,
      }));
    } catch {
      // It takes itself in or becomes too long, which is said when it is used.
      return extractTemplateVariables(body);
    }
  }

  /** The templates that take one in go on doing so when it has got another name. */
  private followName(from: string, { id, name, projectId }: { readonly id: string; readonly name: string; readonly projectId: string }): void {
    // A name with one of these can't be taken in
    if (/[{}]/.test(name)) return;
    // In a project that has one of its own by either name, that one is meant
    const takers = this.db.query<{ id: string; body: string }, [string, string, string, string, string, string]>(`
      SELECT id, body FROM mod_templates AS taker
      WHERE id != ? AND instr(body, 'template:') > 0 AND (? = '' OR project_id = ?)
        AND NOT EXISTS (
          SELECT 1 FROM mod_templates AS own
          WHERE own.project_id = taker.project_id AND own.project_id != ? AND own.name IN (?, ?)
        )
    `).all(id, projectId, projectId, projectId, from, name);
    for (const taker of takers) {
      const body = taker.body.replace(TEMPLATE_INCLUDE_RE, (whole, taken: string) => (taken.trim() === from ? `{{template:${name}}}` : whole));
      if (body !== taker.body) this.db.query('UPDATE mod_templates SET body = ?, updated_at = updated_at + 1 WHERE id = ?').run(body, taker.id);
    }
  }

  /** Refuses to replace another text than the one that is known, unless it is told to. */
  save(input: {
    /** The one that is changed. */
    readonly id?: string | undefined;
    readonly name: string;
    readonly body: string;
    readonly scope?: TemplateScope | undefined;
    readonly projectId?: string | undefined;
    readonly sessionId?: string | undefined;
    /** Another template that has this name goes. */
    readonly replace?: boolean | undefined;
    /** The `updatedAt` it had when it was opened. */
    readonly updatedAt?: number | undefined;
  }): TemplateRecord {
    this.chats.ofCall(input.sessionId);
    const name = input.name.trim();
    if (!name) throw new Error('Template name cannot be empty');
    if (name.length > MAX_TEMPLATE_NAME_CHARS) {
      throw new Error(`Template name exceeds maximum length (${MAX_TEMPLATE_NAME_CHARS} chars)`);
    }
    if (input.body.length > MAX_TEMPLATE_OUTPUT_CHARS) {
      throw new Error(`Template body exceeds maximum size (${MAX_TEMPLATE_OUTPUT_CHARS} chars)`);
    }
    const scope: TemplateScope = input.scope ?? (input.projectId ? 'project' : 'global');
    const projectId = scope === 'project' ? (input.projectId?.trim() || 'default') : '';
    if (projectId.length > MAX_TEMPLATE_PROJECT_ID_CHARS) {
      throw new Error(`Template projectId exceeds maximum length (${MAX_TEMPLATE_PROJECT_ID_CHARS} chars)`);
    }
    const requestedId = input.id?.trim();
    if (requestedId && requestedId.length > MAX_TEMPLATE_ID_CHARS) {
      throw new Error(`Template id exceeds maximum length (${MAX_TEMPLATE_ID_CHARS} chars)`);
    }

    const named = this.db.query<RawTemplateRow, [string, string, string]>(
      'SELECT id, name, scope, project_id, body, updated_at FROM mod_templates WHERE scope = ? AND project_id = ? AND name = ?',
    ).get(scope, projectId, name);
    const id = requestedId || named?.id || `tpl_${randomUUID().slice(0, 10)}`;
    const before = named?.id === id
      ? named
      : this.db.query<RawTemplateRow, [string]>('SELECT id, name, scope, project_id, body, updated_at FROM mod_templates WHERE id = ?').get(id);
    if (before && (before.scope !== scope || before.project_id !== projectId)) {
      throw new Error(
        `Refused cross-scope template update for "${id}": template belongs to scope="${before.scope}" projectId="${before.project_id}"`,
      );
    }
    // Saved a second time after the answer to the first was lost, nothing is replaced
    const isSame = before?.name === name && before.body === input.body;
    if (named && !input.replace && (requestedId ? named.id !== id : !isSame)) {
      throw new RefusedError('NAME_TAKEN', `There is already a template named "${name}".`);
    }
    if (before && !isSame && input.updatedAt !== undefined && input.updatedAt !== before.updated_at) {
      throw new RefusedError('CHANGED_SINCE', `The template "${before.name}" was changed after you opened it.`);
    }
    if (!before) {
      const count = this.db.query<{ cnt: number }, []>('SELECT COUNT(*) AS cnt FROM mod_templates').get()?.cnt ?? 0;
      if (count >= MAX_STORED_TEMPLATES) {
        throw new Error(`Maximum template limit (${MAX_STORED_TEMPLATES}) reached`);
      }
    }
    // Always a later one, since it says whether a template was changed
    const updatedAt = Math.max(Date.now(), (before?.updated_at ?? 0) + 1);
    this.db.transaction(() => {
      if (named && named.id !== id) this.db.query('DELETE FROM mod_templates WHERE id = ?').run(named.id);
      this.db.query(`
        INSERT INTO mod_templates (id, name, scope, project_id, body, updated_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          body = excluded.body,
          updated_at = excluded.updated_at
      `).run(id, name, scope, projectId, input.body, updatedAt);
      if (before && before.name !== name) this.followName(before.name, { id, name, projectId });
    })();
    this.onListChanged?.();

    const globalExists = scope === 'project' && Boolean(
      this.db.query<{ id: string }, [string]>(
        "SELECT id FROM mod_templates WHERE scope = 'global' AND project_id = '' AND name = ?",
      ).get(name),
    );
    const meta = parseTemplateFrontmatter(input.body);
    return {
      id,
      name,
      scope,
      ...(scope === 'project' ? { projectId, shadowsGlobal: globalExists } : {}),
      ...(meta.description ? { description: meta.description } : {}),
      ...(meta.argumentHint ? { argumentHint: meta.argumentHint } : {}),
      body: input.body,
      variables: this.variablesOf(name, input.body, scope === 'project' ? projectId : undefined),
      updatedAt,
    };
  }

  list(opts?: TemplatesWanted): TemplateRecord[] {
    return this.page(opts).templates;
  }

  /** Those that were changed last first. */
  page(opts?: TemplatesWanted): { readonly templates: TemplateRecord[]; readonly total: number } {
    const requestedProjectId = opts?.projectId?.trim() || undefined;
    const rawLimit = opts?.limit ?? DEFAULT_LIST_LIMIT;
    const limit = Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(Number.isFinite(rawLimit) ? rawLimit : DEFAULT_LIST_LIMIT)));
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts?.scope) {
      clauses.push('scope = ?');
      params.push(opts.scope);
    }
    if (requestedProjectId !== undefined) {
      clauses.push("(scope != 'project' OR project_id = ?)");
      params.push(requestedProjectId);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const total = this.db.query<{ cnt: number }, Array<string | number>>(`SELECT COUNT(*) AS cnt FROM mod_templates ${whereSql}`).get(...params)?.cnt ?? 0;
    const rows = this.db.query<RawTemplateRow, Array<string | number>>(
      `SELECT id, name, scope, project_id, body, updated_at FROM mod_templates ${whereSql} ORDER BY updated_at DESC, rowid DESC LIMIT ? OFFSET ?`,
    ).all(...params, limit, opts?.offset ?? 0);
    const projectTemplateNames = [...new Set(rows.filter((r) => r.scope === 'project').map((r) => r.name))];
    const globalNames = new Set<string>();
    if (projectTemplateNames.length > 0) {
      const placeholders = projectTemplateNames.map(() => '?').join(', ');
      const globals = this.db.query<{ name: string }, string[]>(
        `SELECT name FROM mod_templates WHERE scope = 'global' AND project_id = '' AND name IN (${placeholders})`,
      ).all(...projectTemplateNames);
      for (const g of globals) globalNames.add(g.name);
    }
    return { templates: rows.map((r) => this.rowToRecord(r, globalNames)), total };
  }

  /**
   * Resolve a template body by name with project-over-global shadowing.
   * When `projectId` is omitted, ONLY global templates are resolved so a `'default'` project
   * template can never silently hijack global `{{template:...}}` includes.
   */
  load(name: string, projectId?: string): string | null {
    const trimmed = name.trim();
    if (!trimmed) return null;
    const trimmedProjectId = projectId?.trim();
    if (trimmedProjectId) {
      const proj = this.db.query<{ body: string }, [string, string]>(
        "SELECT body FROM mod_templates WHERE scope = 'project' AND project_id = ? AND name = ?",
      ).get(trimmedProjectId, trimmed);
      if (proj) return proj.body;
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
    const requestedProjectId = opts?.projectId?.trim() || undefined;
    const rawById = this.db.query<{ name: string; body: string; scope: string; project_id: string }, [string]>(
      'SELECT name, body, scope, project_id FROM mod_templates WHERE id = ?',
    ).get(nameOrId);
    // Enforce project scope on ID lookup: a project-scoped template can only be rendered by ID
    // when the caller supplies the matching `projectId`.
    const byId = rawById
      ? rawById.scope === 'project'
        ? (requestedProjectId !== undefined && rawById.project_id === requestedProjectId ? rawById : undefined)
        : rawById
      : undefined;
    const effectiveProjectId = requestedProjectId;
    const body = byId?.body ?? this.load(nameOrId, effectiveProjectId);
    if (body === null) throw new Error(`Unknown template: ${nameOrId}`);
    const rootName = byId?.name ?? nameOrId.trim();
    return renderTemplateBody(body, values, {
      resolveTemplate: (refName) => this.load(refName, effectiveProjectId),
      maxDepth: MAX_TEMPLATE_INCLUDE_DEPTH,
      rootName,
    });
  }

  delete(
    id: string,
    opts?: { readonly projectId?: string | undefined; readonly sessionId?: string | undefined },
  ): boolean {
    this.chats.ofCall(opts?.sessionId);
    const requestedProjectId = opts?.projectId?.trim() || undefined;
    const { changes } = requestedProjectId === undefined
      ? this.db.query('DELETE FROM mod_templates WHERE id = ?').run(id)
      : this.db.query("DELETE FROM mod_templates WHERE id = ? AND scope = 'project' AND project_id = ?").run(id, requestedProjectId);
    if (changes > 0) this.onListChanged?.();
    return changes > 0;
  }
}

export function createTemplatesModule(
  db: Database,
  options?: TemplateStoreOptions,
): GoodVibesModule {
  let store: TemplateStore | null = null;
  let disposed = false;
  let generation = 0;
  const getStore = (): TemplateStore => {
    if (!store) store = new TemplateStore(db, options);
    return store;
  };
  return defineModule({
    manifest: {
      id: 'mod-templates',
      name: 'Prompt Templates',
      version: '4.4.0',
      kind: 'tool-pack',
      description: 'Scoped prompt & workflow templates with YAML frontmatter, recursive inline composition, and safe variable/positional interpolation',
      capabilities: ['templates.save', 'templates.list', 'templates.render', 'templates.delete'],
    },
    setup(ctx) {
      disposed = false;
      generation += 1;
      const gen = generation;
      const ns = ctx.getStorageNamespace?.();
      ns?.registerOwnedTables(['mod_templates']);
      const activeStore = getStore();
      activeStore.onListChanged = () => ctx.listChanged?.('templates');
      const assertActive = (): TemplateStore => {
        if (disposed || gen !== generation || !store) {
          throw new Error('Templates module disposed');
        }
        return activeStore;
      };
      const { chats } = activeStore;
      ctx.registerRpc({
        method: 'templates.save',
        riskClass: 'write',
        description: 'Save a global or project-scoped prompt template, or change the one with this id. A name that another one has is refused, unless replace puts this one in its place; with the updatedAt it was read with, one that was changed since is refused too',
        inputSchema: z.object({
          id: z.string().trim().min(1).max(MAX_TEMPLATE_ID_CHARS).optional(),
          replace: z.boolean().optional(),
          updatedAt: z.number().int().optional(),
          name: z.string().trim().min(1).max(MAX_TEMPLATE_NAME_CHARS),
          body: z.string().min(1).max(MAX_TEMPLATE_OUTPUT_CHARS),
          scope: z.enum(['global', 'project']).optional(),
          projectId: z.string().trim().min(1).max(MAX_TEMPLATE_PROJECT_ID_CHARS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sessionId = chats.ofCall(p.sessionId);
          return assertActive().save({ ...p, ...(sessionId !== undefined ? { sessionId } : {}) });
        },
      });
      ctx.registerRpc({
        method: 'templates.list',
        riskClass: 'read',
        description: 'List saved templates with scope and shadowing metadata, the ones that were changed last first, and how many there are',
        inputSchema: z.object({
          scope: z.enum(['global', 'project']).optional(),
          projectId: z.string().trim().min(1).max(MAX_TEMPLATE_PROJECT_ID_CHARS).optional(),
          limit: z.number().int().min(1).max(MAX_LIST_LIMIT).optional(),
          offset: z.number().int().min(0).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }).optional(),
        handler: async (p) => {
          chats.ofCall(p?.sessionId);
          return assertActive().page(p);
        },
      });
      ctx.registerRpc({
        method: 'templates.render',
        riskClass: 'read',
        description: 'Render a template with named variables, positional arguments, and recursive inline template composition',
        inputSchema: z.object({
          nameOrId: z.string().min(1).max(MAX_TEMPLATE_NAME_CHARS),
          values: z.record(z.string().max(128), z.string().max(MAX_TEMPLATE_OUTPUT_CHARS)),
          projectId: z.string().trim().min(1).max(MAX_TEMPLATE_PROJECT_ID_CHARS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          chats.ofCall(p.sessionId);
          return { rendered: assertActive().render(p.nameOrId, p.values, { projectId: p.projectId }) };
        },
      });
      ctx.registerRpc({
        method: 'templates.delete',
        riskClass: 'write',
        description: 'Delete a template',
        inputSchema: z.object({
          id: z.string().min(1).max(MAX_TEMPLATE_ID_CHARS),
          projectId: z.string().trim().min(1).max(MAX_TEMPLATE_PROJECT_ID_CHARS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sessionId = chats.ofCall(p.sessionId);
          return {
            deleted: assertActive().delete(p.id, {
              ...(p.projectId !== undefined ? { projectId: p.projectId } : {}),
              ...(sessionId !== undefined ? { sessionId } : {}),
            }),
          };
        },
      });
    },
    dispose() {
      disposed = true;
      generation += 1;
      store = null;
    },
  });
}
