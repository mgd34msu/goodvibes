import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { homedir, userInfo } from 'node:os';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import type { ExposureTracker } from '@goodvibes/policy';
import { redactExportText, redactLocalText } from '@goodvibes/redaction';
import { postalAddressBattery, profilePersonLineBattery } from './batteries.ts';

export * from './batteries.ts';

export type OwnerNoteSection = 'preferences' | 'relationships' | 'routines' | 'work' | 'addresses' | 'general';
export type OwnerDisclosurePolicy = 'open' | 'closed';

export interface OwnerProfile {
  readonly displayName: string;
  readonly email?: string | undefined;
  readonly phone?: string | undefined;
  readonly timezone?: string | undefined;
  readonly aliases: readonly string[];
  readonly updatedAt: number;
}

export interface OwnerProfileNote {
  readonly id: string;
  readonly section: OwnerNoteSection;
  readonly text: string;
  readonly disclosure: OwnerDisclosurePolicy;
  readonly provenance?: string | undefined;
  readonly deletedAt?: number | undefined;
  readonly createdAt: number;
}

const POSTAL_ADDRESS_RE = /\b\d{1,6}\s+[A-Za-z0-9.\s]+?\s+(?:st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|ct|court|way|pl|place|pkwy|parkway|cir|circle|hwy|highway|terrace)\b/i;

export class OwnerProfileStore {
  constructor(
    private readonly db: Database,
    private readonly options?: {
      readonly exposure?: ExposureTracker | undefined;
      readonly isSessionExposed?: ((sessionId: string) => boolean) | undefined;
      readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
      readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
      readonly getExtraSecrets?: (() => readonly string[]) | undefined;
    },
  ) {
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
      CREATE TABLE IF NOT EXISTS mod_owner_profile_notes (
        id TEXT PRIMARY KEY,
        section TEXT NOT NULL,
        text TEXT NOT NULL,
        disclosure TEXT NOT NULL DEFAULT 'closed',
        provenance TEXT,
        deleted_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_owner_notes_section ON mod_owner_profile_notes(section, created_at DESC);
    `);
  }

  private isExposedSession(sessionId: string): boolean {
    return Boolean(
      this.options?.exposure?.isExposed(sessionId)
      || this.options?.isSessionExposed?.(sessionId)
      || this.options?.isNonOwnerSession?.(sessionId),
    );
  }

  private assertNotExposed(sessionId?: string): void {
    if (sessionId && this.isExposedSession(sessionId)) {
      throw new Error(`Refused owner profile write from externally exposed session "${sessionId}" (prompt-injection protection).`);
    }
    if (!sessionId && this.options?.exposure?.hasAnyExposed()) {
      throw new Error('Refused owner profile write without sessionId while an active session has untrusted exposure — specify a clean sessionId or clear exposure first.');
    }
  }

  private extraSecrets(): readonly string[] | undefined {
    return this.options?.getExtraSecrets?.();
  }

  update(input: {
    readonly displayName: string;
    readonly email?: string | undefined;
    readonly phone?: string | undefined;
    readonly timezone?: string | undefined;
    readonly aliases?: readonly string[] | undefined;
    readonly sessionId?: string | undefined;
  }): OwnerProfile {
    this.assertNotExposed(input.sessionId);
    const extra = this.extraSecrets();
    const displayName = redactLocalText(input.displayName.trim(), extra);
    if (!displayName) throw new Error('displayName cannot be empty');
    const email = input.email?.trim() ? redactLocalText(input.email.trim(), extra) : undefined;
    const phone = input.phone?.trim() ? redactLocalText(input.phone.trim(), extra) : undefined;
    const timezone = input.timezone?.trim() ? redactLocalText(input.timezone.trim(), extra) : undefined;
    const aliases = [...new Set((input.aliases ?? []).map((a) => redactLocalText(a.trim(), extra)).filter(Boolean))];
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

  ownerNames(): string[] {
    const p = this.get();
    if (!p) return [];
    return [p.displayName, ...p.aliases].filter(Boolean);
  }

  addNote(input: {
    readonly section: OwnerNoteSection;
    readonly text: string;
    readonly disclosure?: OwnerDisclosurePolicy | undefined;
    readonly provenance?: string | undefined;
    readonly sessionId?: string | undefined;
  }): OwnerProfileNote {
    this.assertNotExposed(input.sessionId);
    const extra = this.extraSecrets();
    const id = `onote_${randomUUID().slice(0, 10)}`;
    const text = redactLocalText(input.text.trim(), extra);
    if (!text) throw new Error('Owner note text cannot be empty');
    const isAddress = input.section === 'addresses' || POSTAL_ADDRESS_RE.test(text);
    const defaultDisclosure: OwnerDisclosurePolicy = input.section === 'preferences' ? 'open' : 'closed';
    // Postal addresses and `addresses` section notes are ALWAYS forced to `closed` disclosure (cannot be overridden to `open`).
    // All non-preference sections (`relationships`, `routines`, `work`, `general`, `addresses`) default to `closed`.
    const disclosure: OwnerDisclosurePolicy = isAddress ? 'closed' : (input.disclosure ?? defaultDisclosure);
    const provenance = input.provenance ? redactLocalText(input.provenance.trim(), extra) : undefined;
    const createdAt = Date.now();
    this.db.query(
      'INSERT INTO mod_owner_profile_notes (id, section, text, disclosure, provenance, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, input.section, text, disclosure, provenance ?? null, createdAt);
    return { id, section: input.section, text, disclosure, ...(provenance ? { provenance } : {}), createdAt };
  }

  listNotes(options?: { readonly section?: OwnerNoteSection | undefined; readonly includeDeleted?: boolean | undefined }): OwnerProfileNote[] {
    const rows = this.db.query<
      { id: string; section: string; text: string; disclosure: string; provenance: string | null; deleted_at: number | null; created_at: number },
      [string | null, string | null]
    >(
      `SELECT * FROM mod_owner_profile_notes
       WHERE (? IS NULL OR section = ?) ${options?.includeDeleted ? '' : 'AND deleted_at IS NULL'}
       ORDER BY created_at DESC, rowid DESC LIMIT 200`,
    ).all(options?.section ?? null, options?.section ?? null);
    return rows.map((r) => ({
      id: r.id,
      section: r.section as OwnerNoteSection,
      text: r.text,
      disclosure: r.disclosure as OwnerDisclosurePolicy,
      ...(r.provenance ? { provenance: r.provenance } : {}),
      ...(r.deleted_at !== null ? { deletedAt: r.deleted_at } : {}),
      createdAt: r.created_at,
    }));
  }

  /** Soft-delete the most recent note (or a specific note by ID) for instant `owner.undo`. */
  undoNote(noteId?: string, sessionId?: string): { readonly undoneId: string | null } {
    this.assertNotExposed(sessionId);
    const targetId = noteId
      ?? this.db.query<{ id: string }, []>(
        'SELECT id FROM mod_owner_profile_notes WHERE deleted_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1',
      ).get()?.id;
    if (!targetId) return { undoneId: null };
    const changed = this.db.query('UPDATE mod_owner_profile_notes SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL')
      .run(Date.now(), targetId).changes;
    return { undoneId: changed > 0 ? targetId : null };
  }

  /**
   * Build a prompt context block respecting `open` vs `closed` disclosure:
   * - By default (including bulk system prompt injection on clean owner turns), emits ONLY
   *   open-tier fields (`timezone` and `open` preference notes) — NEVER bulk-injecting closed-tier
   *   contact PII (`displayName`, `email`, `phone`) or closed notes so a mid-turn untrusted tool read
   *   cannot exfiltrate owner PII from the system prompt.
   * - Explicit `includeIdentity: true` / `includeClosedNotes: true` are honored ONLY when
   *   `disclosure === 'open'` (never on exposed/closed sessions) for direct admin inspection.
   */
  buildOwnerContextBlock(options?: {
    readonly disclosure?: OwnerDisclosurePolicy | undefined;
    readonly includeClosedNotes?: boolean | undefined;
    readonly includeIdentity?: boolean | undefined;
  }): string {
    const policy = options?.disclosure ?? 'open';
    const includeIdentity = policy === 'open' && Boolean(options?.includeIdentity);
    const profile = this.get();
    const lines: string[] = [];
    if (profile) {
      if (includeIdentity) {
        lines.push(`Owner: ${profile.displayName}`);
      }
      if (profile.timezone) lines.push(`Timezone: ${profile.timezone}`);
      if (includeIdentity) {
        if (profile.email) lines.push(`Email: ${profile.email}`);
        if (profile.phone) lines.push(`Phone: ${profile.phone}`);
      }
    }
    const notes = this.listNotes();
    for (const n of notes) {
      if (n.disclosure === 'closed' && !(policy === 'open' && options?.includeClosedNotes)) {
        continue;
      }
      lines.push(`[${n.section}] ${n.text}`);
    }
    return lines.join('\n');
  }

  /**
   * Session-aware owner context block that dynamically downgrades to `closed` disclosure
   * whenever `sessionId` is externally exposed (preventing stale mid-session prompt leaks).
   */
  buildContextBlockForSession(
    sessionId?: string,
    options?: {
      readonly disclosure?: OwnerDisclosurePolicy | undefined;
      readonly includeClosedNotes?: boolean | undefined;
      readonly includeIdentity?: boolean | undefined;
    },
  ): string {
    if (sessionId && this.options?.isNonOwnerSession?.(sessionId)) {
      return '';
    }
    const exposed = sessionId
      ? this.isExposedSession(sessionId)
      : Boolean(this.options?.exposure?.hasAnyExposed());
    return this.buildOwnerContextBlock({
      disclosure: exposed ? 'closed' : (options?.disclosure ?? 'open'),
      includeClosedNotes: exposed ? false : options?.includeClosedNotes,
      includeIdentity: exposed ? false : options?.includeIdentity,
    });
  }

  /**
   * Classify a candidate note with System One batteries (when configured) and add it,
   * forcing `closed` disclosure if either regex or `postalAddressBattery` detects a postal address.
   */
  async addNoteClassified(input: {
    readonly section: OwnerNoteSection;
    readonly text: string;
    readonly disclosure?: OwnerDisclosurePolicy | undefined;
    readonly provenance?: string | undefined;
    readonly sessionId?: string | undefined;
  }): Promise<OwnerProfileNote & { readonly classification?: { readonly isProfileFact: boolean; readonly isPostalAddress: boolean } | undefined }> {
    this.assertNotExposed(input.sessionId);
    const classification = this.options?.judgmentPort?.()
      ? await this.classifyNoteCandidate(input.text)
      : undefined;
    const effectiveDisclosure: OwnerDisclosurePolicy | undefined = classification?.isPostalAddress
      ? 'closed'
      : input.disclosure;
    const note = this.addNote({
      ...input,
      ...(effectiveDisclosure !== undefined ? { disclosure: effectiveDisclosure } : {}),
    });
    return {
      ...note,
      ...(classification ? { classification } : {}),
    };
  }

  async classifyNoteCandidate(text: string): Promise<{ readonly isProfileFact: boolean; readonly isPostalAddress: boolean }> {
    const safeText = redactLocalText(text, this.extraSecrets());
    let isPostalAddress = POSTAL_ADDRESS_RE.test(safeText);
    let isProfileFact = safeText.trim().length >= 8;
    const port = this.options?.judgmentPort?.();
    if (port) {
      try {
        const p = await profilePersonLineBattery.run(port, { line: safeText }, { site: 'mod-owner-profile.person-line' });
        if (p.readings.is_profile_fact.outcome === 'act') isProfileFact = p.readings.is_profile_fact.verdict === 'yes';
        const a = await postalAddressBattery.run(port, { text: safeText }, { site: 'mod-owner-profile.postal-address' });
        if (a.readings.is_postal_address.outcome === 'act') isPostalAddress = isPostalAddress || a.readings.is_postal_address.verdict === 'yes';
      } catch { /* fallback */ }
    }
    return { isProfileFact, isPostalAddress };
  }

  exportMaskValues(): string[] {
    const p = this.get();
    const base = p ? [p.displayName, ...(p.email ? [p.email] : []), ...(p.phone ? [p.phone] : []), ...p.aliases] : [];
    const closedNotes = this.db
      .query<{ text: string }, []>(
        "SELECT text FROM mod_owner_profile_notes WHERE deleted_at IS NULL AND disclosure = 'closed'",
      )
      .all()
      .map((r) => r.text);
    return [...new Set([...base, ...closedNotes])].filter((v) => v.length >= 2);
  }

  anonymizeForExport(text: string): string {
    let osUser: string | undefined;
    try { osUser = userInfo().username; } catch { /* ignore */ }
    const extra = this.extraSecrets();
    return redactExportText(text, {
      homeDirectory: homedir(),
      ...(osUser ? { userName: osUser } : {}),
      profileValues: this.exportMaskValues(),
      ...(extra ? { secretValues: extra } : {}),
    });
  }
}

export function createOwnerProfileModule(
  db: Database,
  onStoreReady?: (store: OwnerProfileStore | null) => void,
  options?: {
    readonly exposure?: ExposureTracker | undefined;
    readonly isSessionExposed?: ((sessionId: string) => boolean) | undefined;
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
    readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
    readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  },
): GoodVibesModule {
  let store: OwnerProfileStore | null = null;
  const getStore = (): OwnerProfileStore => {
    if (!store) store = new OwnerProfileStore(db, options);
    return store;
  };
  return defineModule({
    manifest: {
      id: 'mod-owner-profile',
      name: 'Owner Profile & Export Masking',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Store operator identity, sectioned notes with undo & open/closed disclosure, untrusted-turn write guard, and export masking',
      capabilities: ['owner.get', 'owner.update', 'owner.notes.add', 'owner.notes.list', 'owner.notes.classify', 'owner.undo', 'owner.contextBlock', 'owner.anonymize'],
    },
    setup(ctx) {
      onStoreReady?.(getStore());
      ctx.registerRpc({
        method: 'owner.get',
        riskClass: 'admin',
        description: 'Read owner profile',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ profile: getStore().get() }),
      });
      ctx.registerRpc({
        method: 'owner.update',
        riskClass: 'admin',
        description: 'Update owner profile (refuses writes from externally exposed sessions)',
        inputSchema: z.object({
          displayName: z.string().trim().min(1),
          email: z.string().optional(),
          phone: z.string().optional(),
          timezone: z.string().optional(),
          aliases: z.array(z.string()).optional(),
          sessionId: z.string().optional(),
        }),
        handler: async (p) => getStore().update(p),
      });
      ctx.registerRpc({
        method: 'owner.notes.add',
        riskClass: 'admin',
        description: 'Add a sectioned owner profile note (postal addresses auto-classified as closed disclosure)',
        inputSchema: z.object({
          section: z.enum(['preferences', 'relationships', 'routines', 'work', 'addresses', 'general']).default('general'),
          text: z.string().min(1),
          disclosure: z.enum(['open', 'closed']).optional(),
          provenance: z.string().optional(),
          sessionId: z.string().optional(),
        }),
        handler: async (p) => getStore().addNoteClassified({ ...p, section: p.section ?? 'general' }),
      });
      ctx.registerRpc({
        method: 'owner.notes.classify',
        riskClass: 'admin',
        description: 'Classify a candidate note using profilePersonLineBattery and postalAddressBattery',
        inputSchema: z.object({ text: z.string().min(1) }),
        handler: async (p) => getStore().classifyNoteCandidate(p.text),
      });
      ctx.registerRpc({
        method: 'owner.notes.list',
        riskClass: 'admin',
        description: 'List active sectioned owner profile notes',
        inputSchema: z.object({
          section: z.enum(['preferences', 'relationships', 'routines', 'work', 'addresses', 'general']).optional(),
          includeDeleted: z.boolean().optional(),
        }).optional(),
        handler: async (p) => ({ notes: getStore().listNotes(p) }),
      });
      ctx.registerRpc({
        method: 'owner.undo',
        riskClass: 'admin',
        description: 'Undo (soft-delete) the most recent owner profile note or a specific note by ID',
        inputSchema: z.object({ noteId: z.string().optional(), sessionId: z.string().optional() }).optional(),
        handler: async (p) => getStore().undoNote(p?.noteId, p?.sessionId),
      });
      ctx.registerRpc({
        method: 'owner.contextBlock',
        riskClass: 'admin',
        description: 'Build an owner prompt context block respecting open/closed disclosure and live session exposure',
        inputSchema: z.object({
          disclosure: z.enum(['open', 'closed']).optional(),
          includeClosedNotes: z.boolean().optional(),
          includeIdentity: z.boolean().optional(),
          sessionId: z.string().optional(),
        }).optional(),
        handler: async (p) => ({
          block: getStore().buildContextBlockForSession(p?.sessionId, {
            disclosure: p?.disclosure,
            includeClosedNotes: p?.includeClosedNotes,
            includeIdentity: p?.includeIdentity,
          }),
        }),
      });
      ctx.registerRpc({
        method: 'owner.anonymize',
        riskClass: 'admin',
        description: 'Anonymize text using export-tier owner profile masking',
        inputSchema: z.object({ text: z.string() }),
        handler: async (p) => ({ anonymized: getStore().anonymizeForExport(p.text) }),
      });
    },
    dispose() {
      onStoreReady?.(null);
      store = null;
    },
  });
}
