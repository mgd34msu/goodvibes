import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { chatsOf, defineModule, type GoodVibesModule, MOD_TEMPLATES_DDL, RefusedError, WEBSOCKET_MAX_MESSAGE_CHARS } from '@goodvibes/contracts';
import { textsInHead } from '@goodvibes/contracts/front-matter';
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
  /** The names of the templates that take it in and would find no other by its name. Only in a list, and missing when there are none. */
  readonly neededBy?: readonly string[] | undefined;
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

/** Nobody nests templates so deep. Without an end, a row of thousands would fail the list of all templates too. */
const MAX_TEMPLATE_INCLUDE_DEPTH = 100;
const MAX_TEMPLATE_ID_CHARS = 128;
const MAX_TEMPLATE_PROJECT_ID_CHARS = 256;
/** The most that is listed at once; what follows is asked for with an `offset`. */
const MAX_LIST_LIMIT = 500;
const DEFAULT_LIST_LIMIT = 200;
/** No more is listed at once when the texts come to so much, so that very long ones have room in an answer too. */
const MAX_LIST_CHARS = 4 * 1024 * 1024;

/** A few templates that take each other in many times can become longer than any memory: what no message can hold is given up. */
function checkLength(chars: number): void {
  if (chars > WEBSOCKET_MAX_MESSAGE_CHARS) {
    throw new Error('Filled in, the template is too long to be sent. Take in fewer templates or shorter texts.');
  }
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

/** `{{name}}`, which can be several words and in any script. No repeated group: over a long text the pattern would find nothing at all. */
const IN_BRACES = String.raw`\{\{\s*([\p{L}\p{M}\p{N}_.-](?:[\p{L}\p{M}\p{N}_.'’ -]*[\p{L}\p{M}\p{N}_.'’-])?)\s*\}\}`;
/** `${name:-what stands there when nothing is given}`. */
const WITH_DEFAULT = String.raw`\$\{([\p{L}_][\p{L}\p{M}\p{N}_-]*):-([^}{]*)\}`;

export function extractTemplateVariables(body: string): string[] {
  const { body: text } = parseTemplateFrontmatter(body);
  const names = [IN_BRACES, WITH_DEFAULT].flatMap((form) => Array.from(text.matchAll(new RegExp(form, 'gu')), ([, name = '']) => name.normalize()));
  return [...new Set(names)];
}

/** The text of a template by its name. */
type ResolveTemplate = (name: string) => string | null | undefined;

export interface RenderTemplateOptions {
  readonly resolveTemplate?: ResolveTemplate | undefined;
  readonly rootName?: string | undefined;
}

/** Takes in another template by its name. */
const TEMPLATE_INCLUDE_RE = /\{\{\s*template:([^}{]+)\}\}/g;

const TEMPLATE_TOKEN_RE = new RegExp(
  String.raw`${IN_BRACES}|\$\{@:(\d+)\}|\$\{(\d+):-([^}{]*)\}|${WITH_DEFAULT}|\$([@*])|\$(\d+)`,
  'gu',
);

/**
 * The text without its head and with the templates it takes in, and those that they take in; the values are not in it yet.
 * One that is taken in several times is put together once and stays in `whole`. `open` are those that are being put together,
 * the last of them this one.
 */
function composeTemplateBody(raw: string, resolveTemplate: ResolveTemplate, open: Set<string>, whole = new Map<string, string>()): string {
  const taker = [...open].at(-1);
  const { body } = parseTemplateFrontmatter(raw);
  let chars = body.length;
  return body.replace(TEMPLATE_INCLUDE_RE, (match, taken: string) => {
    const name = taken.trim();
    if (open.has(name)) throw new Error(`Circular template include detected: "${name}"`);
    let text = whole.get(name);
    if (text === undefined) {
      const found = resolveTemplate(name);
      if (found === null || found === undefined) throw new Error(`There is no template "${name}"${taker === undefined ? '' : `, which "${taker}" takes in`}.`);
      if (open.size > MAX_TEMPLATE_INCLUDE_DEPTH) {
        throw new Error(`The templates take each other in more than ${MAX_TEMPLATE_INCLUDE_DEPTH} deep. Put some of them together.`);
      }
      open.add(name);
      text = composeTemplateBody(found, resolveTemplate, open, whole);
      open.delete(name);
      whole.set(name, text);
    }
    chars += text.length - match.length;
    checkLength(chars);
    return text;
  });
}

export function renderTemplateBody(
  body: string,
  values: Readonly<Record<string, string>>,
  options?: RenderTemplateOptions,
): string {
  const composed = composeTemplateBody(body, options?.resolveTemplate ?? (() => null), new Set(options?.rootName ? [options.rootName] : []));

  // The same letter can be written in two ways, such as an umlaut.
  const given = new Map(Object.entries(values).map(([name, value]) => [name.normalize(), value]));
  const positional: string[] = [];
  for (let value = given.get('1'); value !== undefined; value = given.get(String(positional.length + 1))) positional.push(value);
  let allArgs = given.get('@');
  // Without any of these, `$5` is an amount and `$@` a part of a script.
  const isPositional = allArgs !== undefined || positional.length > 0;
  // A number in braces is a name that the apps ask for, so what is given for it doesn't make `$5` a missing one.
  const inBraces = new Set(positional.length > 0 ? Array.from(composed.matchAll(new RegExp(IN_BRACES, 'gu')), ([, name]) => name) : []);
  const isMissingEmpty = allArgs !== undefined || positional.some((_, i) => !inBraces.has(String(i + 1)));
  let renderedChars = composed.length;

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
        replacement = given.get(braceKey.normalize()) ?? full;
      } else if (posDefaultIdx !== undefined) {
        replacement = given.get(posDefaultIdx) || (posFallback ?? '');
      } else if (varDefaultKey !== undefined) {
        replacement = given.get(varDefaultKey.normalize()) || (varFallback ?? '');
      } else if (posIdx !== undefined) {
        replacement = given.get(posIdx) ?? (isMissingEmpty ? '' : full);
      } else if (isPositional && sliceStartRaw !== undefined) {
        replacement = positional.slice(Math.max(1, Number(sliceStartRaw)) - 1).join(' ');
      } else if (isPositional && allMarker !== undefined) {
        allArgs ??= positional.join(' ');
        replacement = allArgs;
      }
      renderedChars += replacement.length - full.length;
      checkLength(renderedChars);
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

  /** What is to be filled in, also in the templates it takes in. Each of those is looked at once, however often it is taken in. */
  private variablesOf(name: string, body: string, projectId: string | undefined): string[] {
    const seen = new Set([name]);
    const withTaken = (raw: string, depth: number): string => parseTemplateFrontmatter(raw).body.replace(TEMPLATE_INCLUDE_RE, (_match, taken: string) => {
      const included = taken.trim();
      if (depth === MAX_TEMPLATE_INCLUDE_DEPTH || seen.has(included)) return '';
      seen.add(included);
      return withTaken(this.load(included, projectId) ?? '', depth + 1);
    });
    return extractTemplateVariables(withTaken(body, 0));
  }

  /** The names of the templates that take in another one and would find nothing in its place, by the id of that one. */
  private takersById(): ReadonlyMap<string, ReadonlySet<string>> {
    const named = this.db.query<{ id: string; project_id: string }, [string]>('SELECT id, project_id FROM mod_templates WHERE name = ?');
    const byName = new Map<string, ReadonlyArray<{ readonly id: string; readonly project_id: string }>>();
    const takers = new Map<string, Set<string>>();
    for (const taker of this.db.query<{ id: string; name: string; project_id: string; body: string }, []>(
      "SELECT id, name, project_id, body FROM mod_templates WHERE instr(body, 'template:') > 0",
    ).all()) {
      const { body } = parseTemplateFrontmatter(taker.body);
      for (const name of new Set(Array.from(body.matchAll(TEMPLATE_INCLUDE_RE), ([, taken = '']) => taken.trim()))) {
        const all = byName.get(name) ?? named.all(name);
        byName.set(name, all);
        const ofAll = all.filter((one) => one.project_id === '');
        // One for all projects is also used in those that have their own by this name
        const own = taker.project_id === '' ? all.filter((one) => one.project_id !== '') : all.filter((one) => one.project_id === taker.project_id);
        // Each of them has the other one in its place
        if (taker.project_id !== '' && ofAll.length > 0 && own.length > 0) continue;
        for (const { id } of ofAll.length > 0 ? ofAll : own) {
          if (id === taker.id) continue;
          const ofThis = takers.get(id);
          if (ofThis) ofThis.add(taker.name);
          else takers.set(id, new Set([taker.name]));
        }
      }
    }
    return takers;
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
    // Put in order without their texts, which would take ten times as long
    const listed = this.db.query<{ at: number }, Array<string | number>>(
      `SELECT rowid AS at FROM mod_templates ${whereSql} ORDER BY updated_at DESC, rowid DESC LIMIT ? OFFSET ?`,
    ).all(...params, limit, opts?.offset ?? 0);
    const rowAt = this.db.query<RawTemplateRow, [number]>('SELECT id, name, scope, project_id, body, updated_at FROM mod_templates WHERE rowid = ?');
    const rows: RawTemplateRow[] = [];
    let chars = 0;
    for (const { at } of listed) {
      const row = rowAt.get(at)!;
      rows.push(row);
      chars += row.body.length;
      if (chars > MAX_LIST_CHARS) break;
    }
    const projectTemplateNames = [...new Set(rows.filter((r) => r.scope === 'project').map((r) => r.name))];
    const globalNames = new Set<string>();
    if (projectTemplateNames.length > 0) {
      const placeholders = projectTemplateNames.map(() => '?').join(', ');
      const globals = this.db.query<{ name: string }, string[]>(
        `SELECT name FROM mod_templates WHERE scope = 'global' AND project_id = '' AND name IN (${placeholders})`,
      ).all(...projectTemplateNames);
      for (const g of globals) globalNames.add(g.name);
    }
    const takers = this.takersById();
    return {
      templates: rows.map((r) => {
        const neededBy = takers.get(r.id);
        return { ...this.rowToRecord(r, globalNames), ...(neededBy ? { neededBy: [...neededBy] } : {}) };
      }),
      total,
    };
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
      version: '4.7.1',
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
          throw new Error('The templates were switched off meanwhile, or GoodVibes stopped.');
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
          name: z.string().trim().min(1),
          body: z.string().min(1),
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
          nameOrId: z.string().min(1),
          values: z.record(z.string(), z.string()),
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
