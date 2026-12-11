import { Database } from 'bun:sqlite';
import { homedir, userInfo } from 'node:os';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactExportText, redactLocalText } from '@goodvibes/redaction';

export interface OwnerProfile {
  readonly displayName: string;
  readonly email?: string | undefined;
  readonly phone?: string | undefined;
  readonly timezone?: string | undefined;
  readonly aliases: readonly string[];
  readonly updatedAt: number;
}

export class OwnerProfileStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_owner_profile (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        display_name TEXT NOT NULL,
        email TEXT,
        phone TEXT,
        timezone TEXT,
        aliases_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  update(input: {
    readonly displayName: string;
    readonly email?: string | undefined;
    readonly phone?: string | undefined;
    readonly timezone?: string | undefined;
    readonly aliases?: readonly string[] | undefined;
  }): OwnerProfile {
    const displayName = redactLocalText(input.displayName.trim());
    if (!displayName) throw new Error('displayName cannot be empty');
    const email = input.email?.trim() ? redactLocalText(input.email.trim()) : undefined;
    const phone = input.phone?.trim() ? redactLocalText(input.phone.trim()) : undefined;
    const timezone = input.timezone?.trim() ? redactLocalText(input.timezone.trim()) : undefined;
    const aliases = [...new Set((input.aliases ?? []).map((a) => redactLocalText(a.trim())).filter(Boolean))];
    const updatedAt = Date.now();
    this.db.query(`
      INSERT INTO mod_owner_profile (id, display_name, email, phone, timezone, aliases_json, updated_at)
      VALUES (1, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        display_name = excluded.display_name,
        email = excluded.email,
        phone = excluded.phone,
        timezone = excluded.timezone,
        aliases_json = excluded.aliases_json,
        updated_at = excluded.updated_at
    `).run(displayName, email ?? null, phone ?? null, timezone ?? null, JSON.stringify(aliases), updatedAt);
    return {
      displayName,
      ...(email !== undefined ? { email } : {}),
      ...(phone !== undefined ? { phone } : {}),
      ...(timezone !== undefined ? { timezone } : {}),
      aliases,
      updatedAt,
    };
  }

  get(): OwnerProfile | null {
    const r = this.db.query<
      { display_name: string; email: string | null; phone: string | null; timezone: string | null; aliases_json: string; updated_at: number },
      []
    >('SELECT * FROM mod_owner_profile WHERE id = 1').get();
    if (!r) return null;
    return {
      displayName: r.display_name,
      ...(r.email ? { email: r.email } : {}),
      ...(r.phone ? { phone: r.phone } : {}),
      ...(r.timezone ? { timezone: r.timezone } : {}),
      aliases: JSON.parse(r.aliases_json) as string[],
      updatedAt: r.updated_at,
    };
  }

  exportMaskValues(): string[] {
    const p = this.get();
    if (!p) return [];
    return [p.displayName, ...(p.email ? [p.email] : []), ...(p.phone ? [p.phone] : []), ...p.aliases].filter((v) => v.length >= 2);
  }

  anonymizeForExport(text: string): string {
    let osUser: string | undefined;
    try { osUser = userInfo().username; } catch { /* ignore */ }
    return redactExportText(text, {
      homeDirectory: homedir(),
      ...(osUser ? { userName: osUser } : {}),
      profileValues: this.exportMaskValues(),
    });
  }
}

export function createOwnerProfileModule(
  db: Database,
  onStoreReady?: (store: OwnerProfileStore | null) => void,
): GoodVibesModule {
  let store: OwnerProfileStore | null = null;
  const getStore = (): OwnerProfileStore => {
    if (!store) store = new OwnerProfileStore(db);
    return store;
  };
  return defineModule({
    manifest: {
      id: 'mod-owner-profile',
      name: 'Owner Profile & Export Masking',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Store operator identity locally and anonymize it automatically in export-tier bundles',
      capabilities: ['owner.get', 'owner.update', 'owner.anonymize'],
    },
    setup(ctx) {
      onStoreReady?.(getStore());
      ctx.registerRpc({
        method: 'owner.get',
        riskClass: 'read',
        description: 'Read owner profile',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ profile: getStore().get() }),
      });
      ctx.registerRpc({
        method: 'owner.update',
        riskClass: 'write',
        description: 'Update owner profile',
        inputSchema: z.object({
          displayName: z.string().trim().min(1),
          email: z.string().optional(),
          phone: z.string().optional(),
          timezone: z.string().optional(),
          aliases: z.array(z.string()).optional(),
        }),
        handler: async (p) => getStore().update(p),
      });
      ctx.registerRpc({
        method: 'owner.anonymize',
        riskClass: 'read',
        description: 'Anonymize text using export-tier owner profile masking',
        inputSchema: z.object({ text: z.string() }),
        handler: async (p) => ({ anonymized: getStore().anonymizeForExport(p.text) }),
      });
    },
    dispose() {
      onStoreReady?.(null);
    },
  });
}
