/**
 * RFC 3501 / RFC 6154 / RFC 2177 IMAP protocol helpers lifted from v3 `platform/email/imap-*.ts`:
 * - Special-use mailbox discovery (`\Drafts`, `\Archive`, `\Trash`, `\Sent`)
 * - `SELECT` metadata (`UIDVALIDITY`, `UIDNEXT`, `EXISTS`)
 * - `UID FETCH` flags + envelope + BODYSTRUCTURE parsing
 * - Safe Trash-first deletion guard (never permanently expunges without `\Trash`)
 * - `APPEND` draft command formatting & `IDLE` notification detection
 */

export interface SpecialUseMailboxes {
  readonly drafts?: string | undefined;
  readonly archive?: string | undefined;
  readonly trash?: string | undefined;
  readonly sent?: string | undefined;
  readonly junk?: string | undefined;
}

export interface ImapSelectMetadata {
  readonly exists: number;
  readonly uidValidity?: number | undefined;
  readonly uidNext?: number | undefined;
}

export interface ImapUidFetchMetadata {
  readonly uid: number;
  readonly flags: readonly string[];
  readonly bodyStructure?: string | undefined;
  readonly messageId?: string | undefined;
  readonly inReplyTo?: string | undefined;
  readonly references?: string | undefined;
}

export function quoteImapString(value: string, label = 'argument'): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Invalid control character in IMAP ${label}`);
  }
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Parse RFC 6154 `LIST` responses (`* LIST (\HasNoChildren \Drafts) "/" "[Gmail]/Drafts"`).
 */
export function parseSpecialUseMailboxes(listLines: readonly string[]): SpecialUseMailboxes {
  let drafts: string | undefined;
  let archive: string | undefined;
  let trash: string | undefined;
  let sent: string | undefined;
  let junk: string | undefined;

  for (const line of listLines) {
    const m = /^\*\s+LIST\s+\(([^)]*)\)\s+(?:"[^"]*"|NIL)\s+(.+)$/i.exec(line.trim());
    if (!m) continue;
    const attrs = m[1]!.toLowerCase().split(/\s+/).filter(Boolean);
    if (attrs.includes('\\noselect') || attrs.includes('\\nonexistent')) continue;
    const rawName = m[2]!.trim();
    const mailbox = rawName.startsWith('"') && rawName.endsWith('"')
      ? rawName.slice(1, -1).replace(/\\(["\\])/g, '$1')
      : rawName;

    if (attrs.includes('\\drafts')) drafts ??= mailbox;
    if (attrs.includes('\\archive')) archive ??= mailbox;
    if (attrs.includes('\\trash')) trash ??= mailbox;
    if (attrs.includes('\\sent')) sent ??= mailbox;
    if (attrs.includes('\\junk')) junk ??= mailbox;
  }

  return {
    ...(drafts ? { drafts } : {}),
    ...(archive ? { archive } : {}),
    ...(trash ? { trash } : {}),
    ...(sent ? { sent } : {}),
    ...(junk ? { junk } : {}),
  };
}

export function parseImapSelectMetadata(lines: readonly string[]): ImapSelectMetadata {
  let exists = 0;
  let uidValidity: number | undefined;
  let uidNext: number | undefined;

  for (const line of lines) {
    const ex = /^\*\s+(\d+)\s+EXISTS\b/i.exec(line);
    if (ex) exists = Number.parseInt(ex[1]!, 10);
    const uv = /\[UIDVALIDITY\s+(\d+)\]/i.exec(line);
    if (uv) uidValidity = Number.parseInt(uv[1]!, 10);
    const un = /\[UIDNEXT\s+(\d+)\]/i.exec(line);
    if (un) uidNext = Number.parseInt(un[1]!, 10);
  }

  return {
    exists,
    ...(uidValidity !== undefined ? { uidValidity } : {}),
    ...(uidNext !== undefined ? { uidNext } : {}),
  };
}

export function parseImapFlags(fetchLine: string): string[] {
  const m = /FLAGS\s+\(([^)]*)\)/i.exec(fetchLine);
  if (!m) return [];
  return m[1]!.trim().split(/\s+/).filter(Boolean);
}

export function parseImapBodyStructure(fetchLine: string): string | undefined {
  const bsIdx = fetchLine.toUpperCase().indexOf('BODYSTRUCTURE ');
  if (bsIdx === -1) return undefined;
  const start = fetchLine.indexOf('(', bsIdx);
  if (start === -1) return undefined;
  let depth = 0;
  let inQuote = false;
  for (let i = start; i < fetchLine.length; i++) {
    const ch = fetchLine[i]!;
    if (ch === '\\' && inQuote) { i += 1; continue; }
    if (ch === '"') { inQuote = !inQuote; continue; }
    if (!inQuote) {
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          return fetchLine.slice(start, i + 1);
        }
      }
    }
  }
  return undefined;
}

/**
 * Parse a `UID FETCH` response block extracting UID, FLAGS, and raw BODYSTRUCTURE slice.
 */
export function parseImapUidFetchLine(line: string): ImapUidFetchMetadata | null {
  const uidMatch = /\bUID\s+(\d+)\b/i.exec(line);
  if (!uidMatch) return null;
  const uid = Number.parseInt(uidMatch[1]!, 10);
  const flags = parseImapFlags(line);
  const bodyStructure = parseImapBodyStructure(line);
  return {
    uid,
    flags,
    ...(bodyStructure ? { bodyStructure } : {}),
  };
}

/**
 * Build an RFC 3501 `APPEND` header line for saving an RFC 5322 draft to the server's `\Drafts` folder.
 */
export function buildImapAppendHeader(tag: string, mailbox: string, rawMessage: string, flags: readonly string[] = ['\\Draft', '\\Seen']): {
  readonly commandLine: string;
  readonly byteLength: number;
} {
  const byteLength = Buffer.byteLength(rawMessage, 'utf8');
  const flagList = flags.length > 0 ? ` (${flags.join(' ')})` : '';
  return {
    commandLine: `${tag} APPEND ${quoteImapString(mailbox, 'mailbox')}${flagList} {${byteLength}}`,
    byteLength,
  };
}

/**
 * Safe delete policy lifted from v3: NEVER permanently expunge mail when no `\Trash` mailbox exists.
 */
export function resolveSafeTrashMailbox(specialUse: SpecialUseMailboxes): string {
  if (!specialUse.trash) {
    throw new Error('Refused permanent email deletion: server does not advertise a \\Trash special-use mailbox.');
  }
  return specialUse.trash;
}

/**
 * Detect RFC 2177 IDLE untagged mailbox change notifications (`* N EXISTS`, `* N RECENT`, `* N EXPUNGE`).
 */
export function parseImapIdleNotice(line: string): { readonly kind: 'exists' | 'recent' | 'expunge'; readonly count: number } | null {
  const m = /^\*\s+(\d+)\s+(EXISTS|RECENT|EXPUNGE)\b/i.exec(line.trim());
  if (!m) return null;
  return {
    kind: m[2]!.toLowerCase() as 'exists' | 'recent' | 'expunge',
    count: Number.parseInt(m[1]!, 10),
  };
}
