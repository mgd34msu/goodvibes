import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';

export interface TemplateRecord {
  readonly id: string;
  readonly name: string;
  readonly body: string;
  readonly variables: readonly string[];
  readonly updatedAt: number;
}

export function extractTemplateVariables(body: string): string[] {
  const vars = new Set<string>();
  const re = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    vars.add(m[1]!);
  }
  return [...vars];
}

export function renderTemplateBody(body: string, values: Readonly<Record<string, string>>): string {
  return body.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (full, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key) ? values[key]! : full,
  );
}

export class TemplateStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        body TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  save(input: { readonly id?: string | undefined; readonly name: string; readonly body: string }): TemplateRecord {
    const name = input.name.trim();
    if (!name) throw new Error('Template name cannot be empty');
    const requestedId = input.id?.trim();
    const existingByName = this.db.query<{ id: string }, [string]>('SELECT id FROM mod_templates WHERE name = ?').get(name);
    if (requestedId && existingByName && existingByName.id !== requestedId) {
      throw new Error(`Template name "${name}" is already owned by template "${existingByName.id}"`);
    }
    const id = requestedId || existingByName?.id || `tpl_${randomUUID().slice(0, 10)}`;
    const updatedAt = Date.now();
    this.db.query(`
      INSERT INTO mod_templates (id, name, body, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, body = excluded.body, updated_at = excluded.updated_at
    `).run(id, name, input.body, updatedAt);
    return { id, name, body: input.body, variables: extractTemplateVariables(input.body), updatedAt };
  }

  list(): TemplateRecord[] {
    return this.db.query<{ id: string; name: string; body: string; updated_at: number }, []>(
      'SELECT * FROM mod_templates ORDER BY updated_at DESC',
    ).all().map((r) => ({
      id: r.id,
      name: r.name,
      body: r.body,
      variables: extractTemplateVariables(r.body),
      updatedAt: r.updated_at,
    }));
  }

  render(nameOrId: string, values: Readonly<Record<string, string>>): string {
    const byId = this.db.query<{ body: string }, [string]>('SELECT body FROM mod_templates WHERE id = ?').get(nameOrId);
    const row = byId ?? this.db.query<{ body: string }, [string]>('SELECT body FROM mod_templates WHERE name = ?').get(nameOrId);
    if (!row) throw new Error(`Unknown template: ${nameOrId}`);
    return renderTemplateBody(row.body, values);
  }

  delete(id: string): boolean {
    return this.db.query('DELETE FROM mod_templates WHERE id = ?').run(id).changes > 0;
  }
}

export function createTemplatesModule(db: Database): GoodVibesModule {
  let store: TemplateStore | null = null;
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
      description: 'Reusable prompt & workflow templates with safe variable interpolation',
      capabilities: ['templates.save', 'templates.list', 'templates.render', 'templates.delete'],
    },
    setup(ctx) {
      getStore();
      ctx.registerRpc({
        method: 'templates.save',
        riskClass: 'write',
        description: 'Save a prompt template',
        inputSchema: z.object({ id: z.string().trim().min(1).optional(), name: z.string().trim().min(1), body: z.string().min(1) }),
        handler: async (p) => getStore().save(p),
      });
      ctx.registerRpc({
        method: 'templates.list',
        riskClass: 'read',
        description: 'List saved templates',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ templates: getStore().list() }),
      });
      ctx.registerRpc({
        method: 'templates.render',
        riskClass: 'read',
        description: 'Render a template with string variable bindings',
        inputSchema: z.object({ nameOrId: z.string().min(1), values: z.record(z.string(), z.string()) }),
        handler: async (p) => ({ rendered: getStore().render(p.nameOrId, p.values) }),
      });
      ctx.registerRpc({
        method: 'templates.delete',
        riskClass: 'write',
        description: 'Delete a template',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: getStore().delete(p.id) }),
      });
    },
  });
}
